import assert from 'node:assert/strict'
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import { controlRequest } from '../node/control.js'
import { nodeMain } from '../node/main.js'
import { platformOs, osVersion } from '../worker/baseInventory.js'
import { checkoutEnvironment } from '../worker/checkout.js'
import { Journal } from '../worker/journal.js'
import { Link } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import type { ArtifactContext } from '../worker/artifacts.js'
import { WorkerRuntime } from '../worker/stage.js'
import { cronMatches, parseCron } from './triggers.js'
import { localOperator } from './roles.js'
import { seedLegacySecrets, seedSecret } from '../test/secrets.js'
import { resolveSecrets } from '../pipeline/variants.js'
import { removePrivateDir, secretFilesPaths } from '../pipeline/stage.js'
import type { LegacySecrets } from './secrets.js'
import {
  busyStagesSql,
  graphApps,
  HOLD_MS,
  stageConfigs,
  walkOn,
} from './scheduler.js'
import { backfillGraphApps, migrateMaster } from './schema.js'
import {
  SchedulerHarness,
  type HarnessStage,
} from '../test/schedulerHarness.js'
import { unitPools, type UnitPools } from '../test/unitPools.js'
import type { PoolAnswer } from './cloud/pools.js'
import { IN_PROCESS } from './nodes.js'
import type { Graph, GraphStage } from '../pipeline/graph.js'
import type { MirrorBranch } from './mirrors.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'scheduler-'),
  )

const terminal = [
  'succeeded',
  'unstable',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]

async function finished(c: Cluster, id: string, ms = 60000): Promise<Json> {
  return await c
    .until(
      () => {
        const run = c.master.master!.run(id) as Json
        return terminal.includes(run?.status) ? run : undefined
      },
      ms,
      `run ${id} to finish`,
    )
    .catch((error: Error) => {
      // Where it stood, so a timeout says which stage waited and why.
      const run = c.master.master!.run(id) as Json
      throw new Error(
        `${error.message}: ${JSON.stringify(
          (run?.stages ?? []).map((entry: Json) => [
            entry.name,
            entry.status,
            entry.reason ?? null,
          ]),
        )}`,
      )
    })
}

function stage(run: Json, name: string): Json {
  return run.stages.find((entry: Json) => entry.name === name)
}

/**
 * Serves a cluster's stashes 64 KiB every `chunkMs` (2 ms), calling `during`
 * once the first megabyte of a stash read from its start is out, and
 * flipping a byte of the first `corrupt` reads; records each read's offset.
 */
function slowStashes(
  c: Cluster,
  during: () => void = () => undefined,
  { chunkMs = 2, corrupt = 0 }: { chunkMs?: number; corrupt?: number } = {},
): { offsets: number[]; restore: () => void } {
  const stashes = c.master.master!.stashes
  const open = stashes.open.bind(stashes)
  const offsets: number[] = []
  let fired = false
  stashes.open = ((job: string, name: unknown, offset = 0) => {
    const file = open(job, name, offset)
    if (file == null) return file
    offsets.push(offset)
    const flip = offsets.length <= corrupt
    return (async function* (): AsyncGenerator<Buffer> {
      let sent = 0
      for await (const chunk of file) {
        const bytes = Buffer.from(chunk as Buffer)
        if (flip && sent === 0) bytes[0] = bytes[0]! ^ 0xff
        yield bytes
        sent += (chunk as Buffer).length
        if (!fired && offset === 0 && sent >= 1024 * 1024) {
          fired = true
          during()
        }
        await new Promise((resolve) => setTimeout(resolve, chunkMs))
      }
    })() as unknown as ReturnType<typeof open>
  }) as typeof stashes.open
  return {
    offsets,
    restore: (): void => {
      stashes.open = open
    },
  }
}

/** A stage that stashes 4 MiB of random bytes, and one on another node that unstashes them. */
const resumeMasonfile = `
import type { Setup, Stage } from '@mason/types'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('make', { on: 'linux', run: make })
  m.stage('use', { on: 'mac', run: use })
}
const digest = (ctx: Stage) => createHash('sha256').update(readFileSync(join(ctx.workspace, 'big.bin'))).digest('hex')
export async function make(ctx: Stage) {
  await ctx.fs.write('big.bin', randomBytes(4 * 1024 * 1024))
  await ctx.stash('big', 'big.bin')
  return digest(ctx)
}
export async function use(ctx: Stage) {
  await ctx.unstash('big')
  return digest(ctx)
}
`

describe('Scheduler, workers and stashes', function () {
  this.timeout(120000)
  let c: Cluster

  before(async () => {
    c = await cluster(root(), {
      workers: [
        { name: 'alpha', type: 'linux', slots: 2 },
        { name: 'beta', type: 'mac', labels: ['signing'], setup: false },
      ],
    })
  })
  after(async () => {
    await c?.close()
  })

  async function project(
    slug: string,
    files: Record<string, string>,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const repo = c.repo(`fixtures/${slug}`)
    const commit = repo.commit(files)
    const { secrets, ...rest } = extra as {
      secrets?: Partial<LegacySecrets>
    }
    c.master.master!.saveProject({ role: 'admin', label: 'test' }, slug, {
      repository: repo.url,
      format: 'pipeline',
      rules: [
        { pattern: 'master', mode: 'request' },
        { pattern: 'feature/**', mode: 'request' },
      ],
      apps: [
        { bundleId: `app.example.${slug}`, name: slug, platforms: ['ios'] },
      ],
      ...rest,
    })
    if (secrets != null)
      seedLegacySecrets(c.master.master!.database.db, slug, secrets)
    return commit
  }

  it('U7.1/U7.3/U7.9 runs setup without secrets, then stages on matching workers with only their secrets and a stash between them', async () => {
    await project(
      'stages',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  console.log('setup env', JSON.stringify(process.env))
  m.apiVersion(1)
  m.stage('compile', { on: 'linux', secrets: ['API_TOKEN'], run: compile })
  m.stage('package', { on: { type: 'mac', labels: ['signing'] }, run: pack })
}
export async function compile(ctx: Stage) {
  await ctx.fs.write('dist/app.txt', 'built with ' + ctx.secret('API_TOKEN').length + ' characters')
  await ctx.stash('dist', 'dist/**')
  console.log('token is', ctx.secret('API_TOKEN'))
  return { node: ctx.node.name }
}
export async function pack(ctx: Stage) {
  await ctx.unstash('dist')
  let secret = ''
  try { ctx.secret('API_TOKEN') } catch (error) { secret = (error as Error).message }
  return { node: ctx.node.name, dist: await ctx.fs.read('dist/app.txt'), secret, env: Object.keys(process.env).includes('API_TOKEN') }
}
`,
      },
      {
        secrets: {
          env: [{ name: 'API_TOKEN', value: 'tok-123456', secret: true }],
          files: [],
        },
      },
    )
    const created = await c.api('POST', '/api/jobs', {
      app: 'stages',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const run = await finished(c, created.json.id)
    assert.equal(run.status, 'succeeded', JSON.stringify(run))
    assert.equal(stage(run, '@setup').status, 'succeeded')
    assert.deepEqual(stage(run, 'compile').output, { node: 'alpha' })
    assert.deepEqual(stage(run, 'package').output, {
      node: 'beta',
      dist: 'built with 10 characters',
      secret: 'Stage package did not declare the secret API_TOKEN',
      env: false,
    })
    const logs = await c.api('GET', `/api/jobs/${created.json.id}/logs`)
    assert.equal(logs.status, 200)
    assert.match(logs.text, /── Setup, attempt 1, on (alpha|beta) ──/)
    assert.match(logs.text, /── Stage compile, attempt 1, on alpha ──/)
    assert.match(logs.text, /── Stage package, attempt 1, on beta ──/)
    assert.match(logs.text, /token is \[redacted\]/)
    assert(!logs.text.includes('tok-123456'))
    const job = await c.api('GET', `/api/jobs/${created.json.id}`)
    for (const field of [
      'id',
      'app',
      'branch',
      'status',
      'created',
      'started',
      'finished',
      'commit_sha',
      'automatic',
      'cancel',
      'quarantine',
    ])
      assert(field in job.json, field)
    assert.deepEqual(
      job.json.stages
        .map((entry: Json) => [entry.name, entry.status, entry.worker])
        .slice(1),
      [
        ['compile', 'succeeded', 'alpha'],
        ['package', 'succeeded', 'beta'],
      ],
    )
  })

  async function request(
    slug: string,
    body: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await c.api('POST', '/api/v2/runs', {
      project: slug,
      ...body,
    })
    assert.equal(created.status, 202, created.text)
    return created.json.id
  }
  const sleep = async (ms: number): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  }
  const db = (): Cluster['master']['databases'] extends Map<string, infer D>
    ? D
    : never => c.master.master!.database.db as never
  const stageRow = (id: string, name: string): Json =>
    db()
      .prepare('SELECT * FROM job_stages WHERE job_id=? AND name=?')
      .get(id, name)
  async function running(
    id: string,
    name: string,
    text?: string,
  ): Promise<void> {
    await c.until(
      () =>
        stageRow(id, name)?.status === 'running' &&
        (text == null ||
          (c.master.master!.scheduler.logs(id) ?? '').includes(text)),
      30000,
      `${name} to run`,
    )
  }

  it('U7.1 fails a job whose setup fails with the setup log, and refuses a cycle', async () => {
    await project('broken', {
      'Masonfile.ts': `export function setup() { throw new Error('setup exploded') }\n`,
    })
    const broken = await finished(c, await request('broken'))
    assert.equal(broken.status, 'failed')
    assert.match(broken.reason, /setup exploded/)
    assert.match(
      c.master.master!.scheduler.logs(broken.id)!,
      /Error: setup exploded/,
    )
    await project('cycle', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('a', { on: 'linux', run: work, needs: [{ name: 'b', kind: 'stage' }] })
  m.stage('b', { on: 'linux', run: work })
}
export async function work(ctx: Stage) {}
`,
    })
    const cycle = await finished(c, await request('cycle'))
    assert.equal(cycle.status, 'failed')
    assert.match(cycle.reason, /cycle: a → b → a/)
  })

  it('U7.2 runs setup only on nodes labelled setup, which a Masonfile cannot ask for', async () => {
    await project('reserved', {
      'Masonfile.ts': `
import type { Setup } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('sign', { on: { labels: ['setup'] }, run: sign })
}
export function sign() { return null }
`,
    })
    const refused = await finished(c, await request('reserved'))
    assert.equal(refused.status, 'failed')
    assert.match(
      String(refused.reason),
      /the label setup is reserved for the nodes that run setup/,
    )
    // Every setup so far ran on alpha: beta, the signing node, is not labelled setup.
    const setups = db()
      .prepare(
        "SELECT DISTINCT worker FROM job_stages WHERE name='@setup' AND worker IS NOT NULL",
      )
      .all()
      .map((row) => row.worker)
    assert.deepEqual(setups, [c.fingerprint('alpha')])
    // With no node for setup connected, a run's setup waits and says why.
    const registry = c.master.master!.registry
    const alpha = c.fingerprint('alpha')
    const labels = registry.get(alpha)!.labels
    await registry.assign(alpha, { labels: [] })
    try {
      const waiting = await request('reserved')
      await c.until(
        () =>
          /No connected node is labelled setup/.test(
            String(stageRow(waiting, '@setup')?.reason ?? ''),
          ),
        10000,
        'the setup reason',
      )
      assert.equal(stageRow(waiting, '@setup').status, 'queued')
      c.master.master!.scheduler.cancel(waiting)
      await finished(c, waiting)
    } finally {
      await registry.assign(alpha, { labels })
    }
  })

  it('U7.2 gives a worker with no slots neither setup nor a stage until it has slots again', async () => {
    await project('disabled', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('signed', { on: { labels: ['signing'] }, run: sign })
}
export function sign(ctx: Stage) { return ctx.node.name }
`,
    })
    const registry = c.master.master!.registry
    const alpha = c.fingerprint('alpha')
    const beta = c.fingerprint('beta')
    // Alpha, the only node for setup, is disabled: setup waits and says why.
    await registry.assign(alpha, { slots: 0 })
    let id: string
    try {
      id = await request('disabled')
      await c.until(
        () =>
          stageRow(id, '@setup')?.reason ===
          'Every connected node labelled setup is disabled (0 slots): give one a slot to run setup',
        10000,
        'the setup reason',
      )
      assert.equal(stageRow(id, '@setup').status, 'queued')
      // Beta, the only signing node, is disabled before setup can run.
      await registry.assign(beta, { slots: 0 })
    } finally {
      await registry.assign(alpha, { slots: 2 })
    }
    try {
      await c.until(
        () => stageRow(id, '@setup')?.status === 'succeeded',
        30000,
        'setup',
      )
      await sleep(1500)
      assert.equal(stageRow(id, 'signed').status, 'queued')
      assert.equal(stageRow(id, 'signed').worker, null)
    } finally {
      await registry.assign(beta, { slots: 1 })
    }
    const run = await finished(c, id)
    assert.equal(run.status, 'succeeded')
    assert.equal(stageRow(id, 'signed').output, '"beta"')
  })

  it('U7.2 assigns by type, labels and slots, and never to a quarantined worker', async () => {
    await project('placement', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.parallel('group', {
    one: { on: 'linux', run: nap },
    two: { on: 'linux', run: nap },
    signed: { on: { labels: ['signing'] }, run: nap },
  })
  m.stage('elsewhere', { needs: [], on: { arch: '${process.arch === 'arm64' ? 'x64' : 'arm64'}' }, run: nap })
}
export async function nap(ctx: Stage) { await ctx.sleep('1s'); return ctx.node.name }
`,
    })
    const id = await request('placement')
    await c.until(
      () => stageRow(id, 'group/signed')?.status === 'succeeded',
      30000,
      'signed',
    )
    await c.until(
      () => stageRow(id, 'group/two')?.status === 'succeeded',
      30000,
      'two',
    )
    await c.until(
      () => stageRow(id, 'group/one')?.status === 'succeeded',
      30000,
      'one',
    )
    const one = stageRow(id, 'group/one')
    const two = stageRow(id, 'group/two')
    assert.equal(one.output, '"alpha"')
    assert.equal(two.output, '"alpha"')
    assert(
      one.started < two.finished && two.started < one.finished,
      'two slots run side by side',
    )
    assert.equal(stageRow(id, 'group/signed').output, '"beta"')
    assert.equal(stageRow(id, 'elsewhere').status, 'queued')
    c.master.master!.scheduler.cancel(id)
    const run = await finished(c, id)
    assert.equal(run.status, 'cancelled')
    assert.equal(stage(run, 'elsewhere').status, 'cancelled')

    const alpha = c.workers.get('alpha')!.worker!
    alpha.journal.setQuarantine('Build processes remain')
    await c.drop('alpha', 0)
    await c.until(
      () =>
        db()
          .prepare(
            'SELECT quarantine FROM worker_inventory WHERE fingerprint=?',
          )
          .get(c.fingerprint('alpha'))?.quarantine,
      5000,
      'quarantine',
    )
    const blocked = await request('placement')
    await sleep(1500)
    assert.equal(stageRow(blocked, 'group/one').status, 'queued')
    alpha.recover()
    await c.drop('alpha', 0)
    await c.until(
      () => stageRow(blocked, 'group/one')?.status === 'succeeded',
      30000,
      'recovered',
    )
    c.master.master!.scheduler.cancel(blocked)
    await finished(c, blocked)
  })

  it('U7.4/U7.6/U7.24 replays logs, steps and the result exactly once after a link drop', async () => {
    await project('replay', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('talk', { on: 'mac', run: talk })
}
export async function talk(ctx: Stage) {
  for (let i = 1; i <= 20; i++) {
    await ctx.log.section('step ' + i, async () => { console.log('line ' + i) })
    await ctx.sleep('1s').catch(() => {})
    if (i === 3) await new Promise((r) => setTimeout(r, 1))
  }
  return 'done'
}
`,
    })
    const id = await request('replay')
    await running(id, 'talk', 'line 3')
    let disconnected = ''
    await c.drop('beta', 2500, async () => {
      disconnected = (c.master.master!.run(id) as Json).stages.find(
        (entry: Json) => entry.name === 'talk',
      ).display
    })
    assert.equal(disconnected, 'running (disconnected)')
    const run = await finished(c, id, 90000)
    assert.equal(run.status, 'succeeded')
    const log = c.master.master!.scheduler.logs(id)!
    for (let i = 1; i <= 20; i++)
      assert.equal(log.split(`line ${i}\n`).length - 1, 1, `line ${i}`)
    const talk = stage(run, 'talk')
    assert.equal(talk.attempt, 1)
    assert.equal(talk.steps.length, 20)
    assert.deepEqual(
      talk.steps.map((step: Json) => [step.id, step.title, step.status]),
      Array.from({ length: 20 }, (_, i) => [
        i + 1,
        `step ${i + 1}`,
        'succeeded',
      ]),
    )
    assert(talk.steps.every((step: Json) => typeof step.ms === 'number'))
    const api = await c.api('GET', `/api/v2/runs/${id}`)
    assert.deepEqual(
      api.json.stages.find((entry: Json) => entry.name === 'talk').steps,
      talk.steps,
    )
  })

  it('U7.6 marks a stage interrupted when its worker says nothing by the timeout, and never assigns it twice', async () => {
    await c.startWorker({ name: 'gamma', type: 'silent' })
    await project('silence', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('wait', { on: 'silent', timeout: '2s', run: wait })
}
export async function wait(ctx: Stage) { console.log('waiting'); await ctx.sleep('10s') }
`,
    })
    const id = await request('silence')
    await running(id, 'wait', 'waiting')
    await c.stopWorker('gamma')
    const run = await finished(c, id)
    assert.equal(run.status, 'interrupted')
    assert.equal(stage(run, 'wait').status, 'interrupted')
    assert.equal(stage(run, 'wait').attempt, 1)
    assert.match(
      c.master.master!.scheduler.logs(id)!,
      /No word from the worker by the stage timeout/,
    )
  })

  it('U7.5 cancels queued, preparing, running and disconnected stages', async () => {
    await project('cancels', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export async function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { where: { type: 'string', default: 'linux' }, slowSetup: { type: 'boolean', default: false } } }, () => {})
  if (m.params.slowSetup === true) await new Promise((r) => setTimeout(r, 20000))
  if (m.params.where === 'nowhere') m.stage('lost', { on: 'nowhere', run: work })
  else m.stage('work', { on: m.params.where === 'mac' ? 'mac' : 'linux', run: work })
}
export async function work(ctx: Stage) { console.log('working'); await ctx.sh('sleep 30') }
`,
    })
    const queued = await request('cancels', { params: { where: 'nowhere' } })
    await c.until(
      () => stageRow(queued, 'lost')?.status === 'queued',
      30000,
      'queued',
    )
    c.master.master!.scheduler.cancel(queued)
    assert.equal((await finished(c, queued)).status, 'cancelled')

    const preparing = await request('cancels', { params: { slowSetup: true } })
    await running(preparing, '@setup')
    c.master.master!.scheduler.cancel(preparing)
    const prep = await finished(c, preparing)
    assert.equal(prep.status, 'cancelled')

    const live = await request('cancels', { params: { where: 'linux' } })
    await running(live, 'work', 'working')
    const started = Date.now()
    c.master.master!.scheduler.cancel(live)
    const cancelled = await finished(c, live)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(stage(cancelled, 'work').status, 'cancelled')
    assert(Date.now() - started < 15000)

    const away = await request('cancels', { params: { where: 'mac' } })
    await running(away, 'work', 'working')
    await c.drop('beta', 500, async () => {
      c.master.master!.scheduler.cancel(away)
    })
    const gone = await finished(c, away)
    assert.equal(gone.status, 'cancelled')
    assert.equal(stage(gone, 'work').status, 'cancelled')
  })

  it('U23 ends the stages of a worker whose machine is gone: interrupted, or cancelled when a cancel waited, and a late report changes nothing', async () => {
    await project('vanish', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('work', { on: 'mac', run: work })
}
export async function work(ctx: Stage) { console.log('working'); await ctx.sh('sleep 30') }
`,
    })
    for (const cancel of [false, true]) {
      const id = await request('vanish')
      await running(id, 'work', 'working')
      await c.drop('beta', 500, async () => {
        if (cancel) c.master.master!.scheduler.cancel(id)
        c.master.master!.scheduler.workerGone(
          c.fingerprint('beta'),
          'Its machine stopped',
        )
        assert.equal(
          c.master.master!.scheduler.busy(c.fingerprint('beta')),
          false,
        )
      })
      const done = await finished(c, id)
      const expected = cancel ? 'cancelled' : 'interrupted'
      assert.equal(stage(done, 'work').status, expected)
      assert.equal(stage(done, 'work').reason, 'Its machine stopped')
    }
  })

  it('U7.8 stashes stay within the run and its limit, and a token of another stage is refused', async () => {
    await project('stashing', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('make', { on: 'linux', run: make })
  m.stage('hold', { on: 'linux', run: hold })
}
export async function make(ctx: Stage) {
  await ctx.fs.write('out/a.txt', 'a')
  await ctx.fs.write('out/a.map', 'map')
  await ctx.stash('out', 'out/**', { exclude: ['*.map'] })
  let none = ''
  try { await ctx.stash('empty', 'nothing/**') } catch (error) { none = (error as Error).message }
  return none
}
export async function hold(ctx: Stage) {
  await ctx.unstash('out', { into: 'copy' })
  const files = await ctx.fs.glob('copy/**')
  let missing = ''
  try { await ctx.unstash('ghost') } catch (error) { missing = (error as Error).message }
  console.log('holding')
  await ctx.sleep('2s')
  return { files, missing }
}
`,
    })
    const id = await request('stashing')
    await running(id, 'hold', 'holding')
    const row = stageRow(id, 'hold')
    const alphaLink = c.workers.get('alpha')!.links!.current()!
    const refusal = async (params: Record<string, unknown>): Promise<string> =>
      await new Promise((resolve) => {
        const stream = alphaLink.openStream('stash.get', params)
        stream.on('abort', resolve)
        stream.on('end', () => {
          resolve('ended')
        })
      })
    assert.match(
      await refusal({
        key: `${id}/hold/1`,
        token: 'f'.repeat(48),
        name: 'out',
      }),
      /not assigned to this worker/,
    )
    assert.match(
      await refusal({ key: `${id}/make/1`, token: row.token, name: 'out' }),
      /not assigned to this worker/,
    )
    assert.match(
      await refusal({ key: `${id}/hold/1`, token: row.token, name: 'ghost' }),
      /No such stash/,
    )
    const run = await finished(c, id)
    assert.equal(run.status, 'succeeded')
    assert.equal(stage(run, 'make').output, 'Stash empty matched no files')
    assert.deepEqual(stage(run, 'hold').output, {
      files: ['copy/out/a.txt'],
      missing: 'Stash ghost: No such stash in this run',
    })
    assert.deepEqual(
      c.master.master!.stashes.list(id).map((entry) => entry.name),
      ['out'],
    )
    await c.until(
      () => !existsSync(path.join(c.workers.get('alpha')!.dir, 'stashes', id)),
      5000,
      'worker stash removal',
    )

    const small = await cluster(root(), {
      workers: [{ name: 'tiny', type: 'linux' }],
      masterOptions: { stashLimit: 64 * 1024 },
    })
    try {
      const repo = small.repo('fixtures/big')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
import { randomBytes } from 'node:crypto'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('big', { on: 'linux', run: big })
}
export async function big(ctx: Stage) {
  await ctx.fs.write('big.bin', randomBytes(256 * 1024))
  await ctx.stash('big', 'big.bin')
}
`,
      })
      small.master.master!.saveProject(
        { role: 'admin', label: 'test' },
        'big',
        {
          repository: repo.url,
          rules: [{ pattern: 'master', mode: 'request' }],
        },
      )
      const created = await small.api('POST', '/api/v2/runs', {
        project: 'big',
      })
      const bigRun = await small.until(() => {
        const r = small.master.master!.run(created.json.id) as Json
        return terminal.includes(r.status) ? r : undefined
      }, 60000)
      assert.equal(bigRun.status, 'failed')
      assert.match(stage(bigRun, 'big').reason, /stashes are over 0 MiB/)
    } finally {
      await small.close()
    }
  })

  it('U7.9 keeps the v1 job API: queue entries, apps, build settings, log and cancel', async () => {
    await project('compat', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('lost', { on: 'nowhere', run: work })
}
export async function work(ctx: Stage) {}
`,
    })
    const created = await c.api('POST', '/api/jobs', {
      app: 'app.example.compat',
      idempotencyKey: 'k1',
    })
    assert.equal(created.status, 202)
    const again = await c.api('POST', '/api/jobs', {
      app: 'app.example.compat',
      idempotencyKey: 'k1',
    })
    assert.equal(again.json.id, created.json.id)
    assert.equal(
      (await c.api('POST', '/api/jobs', { app: 'compat', branch: 'nope' }))
        .status,
      400,
    )
    await c.until(
      () => stageRow(created.json.id, 'lost')?.status === 'queued',
      30000,
      'queued',
    )
    const queue = await c.api('GET', '/api/queue')
    const entry = queue.json.find((item: Json) => item.id === created.json.id)
    assert.deepEqual(
      Object.keys(entry).sort(),
      [
        'app',
        'automatic',
        'branch',
        'cancel',
        'cleanup_error',
        'client_ip',
        'client_name',
        'commit_sha',
        'created',
        'exit_code',
        'finished',
        'id',
        'number',
        'project',
        'quarantine',
        'quarantine_reason',
        'requested_commit',
        'stages',
        'started',
        'status',
        'trigger',
        'workflow',
      ].sort(),
    )
    assert.equal(entry.trigger, 'api')
    assert.equal(entry.finished, null)
    assert.deepEqual(
      entry.stages.map((item: Json) => [item.name, item.status]),
      [
        ['@setup', 'succeeded'],
        ['lost', 'queued'],
      ],
    )
    const apps = await c.api('GET', '/api/apps')
    const compat = apps.json.find((app: Json) => app.slug === 'compat')
    assert.deepEqual(
      [compat.defaultBranch, compat.automaticBranches, compat.pollIntervalMs],
      ['master', [], 300000],
    )
    const put = await c.api('PUT', '/api/apps/compat/build-settings', {
      defaultBranch: 'master',
      automaticBranches: ['master'],
    })
    assert.deepEqual(put.json.automaticBranches, ['master'])
    assert.deepEqual(
      c.master
        .master!.projects.get('compat')
        .rules.map((rule) => [rule.pattern, rule.mode]),
      [
        ['master', 'automatic'],
        ['feature/**', 'request'],
      ],
    )
    assert.equal(
      (await c.api('GET', '/api/apps/compat/build-settings')).json
        .defaultBranch,
      'master',
    )
    assert.deepEqual(
      (await c.api('POST', `/api/jobs/${created.json.id}/cancel`)).json,
      { cancelled: true },
    )
    await finished(c, created.json.id)
    assert.equal(
      (await c.api('POST', `/api/jobs/${created.json.id}/cancel`)).status,
      409,
    )
    const log = await c.api('GET', `/api/jobs/${created.json.id}/log`)
    assert.match(log.text, /── Setup, attempt 1/)
    assert.equal(
      (await c.api('GET', '/api/jobs/00000000-0000-0000-0000-000000000000'))
        .status,
      404,
    )
    assert.equal(
      (
        await c.api(
          'GET',
          '/api/jobs/00000000-0000-0000-0000-000000000000/logs',
        )
      ).status,
      404,
    )
  })

  it('U7.10 runs sequences in order within and side by side across, and failFast stops the others', async () => {
    await project('sequences', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { fail: { type: 'boolean', default: false }, failFast: { type: 'boolean', default: true } } }, () => {})
  m.parallel('build', {
    ios: [
      { name: 'compile', on: 'linux', run: slow },
      { name: 'sign', on: 'linux', run: quick },
    ],
    android: [
      { name: 'compile', on: 'linux', run: quick },
      { name: 'sign', on: 'linux', run: m.params.fail === true ? fail : quick },
      { name: 'upload', on: 'linux', run: quick },
    ],
  }, { failFast: m.params.failFast !== false })
}
export async function slow(ctx: Stage) { await ctx.sleep(ctx.run.params.fail === true && ctx.run.params.failFast !== false ? '20s' : '2s') }
export async function quick(ctx: Stage) {}
export async function fail(ctx: Stage) { throw new Error('signing failed') }
`,
    })
    const ok = await finished(
      c,
      await request('sequences', { params: { fail: false } }),
    )
    assert.equal(ok.status, 'succeeded')
    const at = (name: string, field: 'started' | 'finished'): number =>
      stage(ok, name)[field]
    assert(
      at('build/ios/sign', 'started') >= at('build/ios/compile', 'finished'),
    )
    assert(
      at('build/android/sign', 'started') >=
        at('build/android/compile', 'finished'),
    )
    assert(
      at('build/android/compile', 'started') <
        at('build/ios/compile', 'finished'),
      'sequences run side by side',
    )

    const failing = await finished(
      c,
      await request('sequences', { params: { fail: true } }),
    )
    assert.equal(failing.status, 'failed')
    assert.equal(stage(failing, 'build/android/sign').status, 'failed')
    assert.equal(stage(failing, 'build/android/upload').status, 'skipped')
    assert.equal(stage(failing, 'build/ios/compile').status, 'cancelled')
    assert(
      ['cancelled', 'skipped'].includes(
        stage(failing, 'build/ios/sign').status,
      ),
    )

    const soft = await finished(
      c,
      await request('sequences', { params: { fail: true, failFast: false } }),
      90000,
    )
    assert.equal(soft.status, 'failed')
    assert.equal(stage(soft, 'build/ios/compile').status, 'succeeded')
    assert.equal(stage(soft, 'build/ios/sign').status, 'succeeded')
    assert.equal(stage(soft, 'build/android/upload').status, 'skipped')
  })

  it('U7.11 enforces activityTimeout on the worker while the master is away; output resets the clock', async () => {
    await project('silent', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { chatty: { type: 'boolean', default: false } } }, () => {})
  m.stage('quiet', { on: 'mac', activityTimeout: '1s', run: m.params.chatty === true ? chatty : quiet })
}
export async function quiet(ctx: Stage) { console.log('begin'); await ctx.sleep('5s') }
export async function chatty(ctx: Stage) {
  for (let i = 0; i < 6; i++) { console.log('tick ' + i); await new Promise((r) => setTimeout(r, 400)) }
}
`,
    })
    const quiet = await request('silent', { params: { chatty: false } })
    await running(quiet, 'quiet', 'begin')
    await c.drop('beta', 2500)
    const timedOut = await finished(c, quiet)
    assert.equal(stage(timedOut, 'quiet').status, 'timed_out')
    assert.match(c.master.master!.scheduler.logs(quiet)!, /No output for 1 s/)
    const chatty = await finished(
      c,
      await request('silent', { params: { chatty: true } }),
    )
    assert.equal(chatty.status, 'succeeded')
  })

  it('U7.12 shares custom workspace paths by name, locks them, and keeps them inside their roots', async () => {
    const outside = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'roots-'),
    )
    await project('workspaces', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { path: { type: 'string', default: 'shared' }, pair: { type: 'boolean', default: false } } }, () => {})
  const space = { path: String(m.params.path ?? 'shared'), mode: 'reuse' as const }
  if (m.params.pair === true)
    m.parallel('pair', {
      first: { on: 'linux', workspace: space, run: write },
      second: { on: 'linux', workspace: space, run: write },
    })
  else m.stage('read', { on: 'linux', workspace: space, run: read })
}
export async function write(ctx: Stage) {
  const start = Date.now()
  await ctx.fs.write('marker-' + ctx.stage.name.split('/').pop(), ctx.run.branch)
  await ctx.sleep('1s')
  return { start, end: Date.now() }
}
export async function read(ctx: Stage) {
  return (await ctx.fs.glob('marker-*')).length + ':' + ctx.workspace
}
`,
    })
    const pair = await finished(
      c,
      await request('workspaces', { params: { pair: true } }),
    )
    assert.equal(pair.status, 'succeeded')
    const first = stage(pair, 'pair/first').output
    const second = stage(pair, 'pair/second').output
    assert(
      first.end <= second.start || second.end <= first.start,
      'one waits for the other',
    )
    assert.match(
      c.master.master!.scheduler.logs(pair.id)!,
      /Waiting for another stage to finish with/,
    )
    c.repo('fixtures/workspaces').commit({}, 'feature/other')
    const read = await finished(
      c,
      await request('workspaces', {
        branch: 'feature/other',
        params: { pair: false },
      }),
    )
    assert.match(stage(read, 'read').output, /^2:.*workspaces\/shared$/)
    const absolute = await finished(
      c,
      await request('workspaces', {
        params: { path: path.join(outside, 'abs') },
      }),
    )
    assert.equal(absolute.status, 'failed')
    assert.match(
      stage(absolute, 'read').reason,
      /is not under one of this node's workspace roots/,
    )
    await c.master.master!.registry.assign(c.fingerprint('alpha'), {
      workspaceRoots: [outside],
    })
    const allowed = await finished(
      c,
      await request('workspaces', {
        params: { path: path.join(outside, 'abs') },
      }),
    )
    assert.equal(allowed.status, 'succeeded', JSON.stringify(allowed))
    assert.equal(
      stage(allowed, 'read').output,
      `0:${path.join(outside, 'abs')}`,
    )
    const escape = await finished(
      c,
      await request('workspaces', { params: { path: '../up' } }),
    )
    assert.equal(escape.status, 'failed')
    assert.match(escape.reason, /cannot contain \.\./)
    const { symlinkSync, mkdirSync } = await import('node:fs')
    mkdirSync(path.join(c.workers.get('alpha')!.dir, 'workspaces'), {
      recursive: true,
    })
    symlinkSync(
      outside,
      path.join(c.workers.get('alpha')!.dir, 'workspaces', 'link'),
    )
    const linked = await finished(
      c,
      await request('workspaces', { params: { path: 'link/inner' } }),
    )
    assert.equal(linked.status, 'failed')
    assert.match(stage(linked, 'read').reason, /outside the workspace/)
    // Giving a node a type sends it that type's software to reconcile.
    const alpha = c.workers.get('alpha')!.worker!
    const reconciled: unknown[] = []
    const original = alpha.reconcileType.bind(alpha)
    alpha.reconcileType = async (type): Promise<void> => {
      reconciled.push(type)
    }
    const types = c.master.master!.settings.value('nodeTypes')
    const before = c.master.master!.registry.get(c.fingerprint('alpha'))!.type
    await c.master.master!.settings.set(localOperator, 'nodeTypes', {
      ...types,
      retyped: {},
    })
    reconciled.length = 0
    await c.master.master!.registry.assign(c.fingerprint('alpha'), {
      type: 'retyped',
    })
    await c.until(() => reconciled.length > 0, 5000, 'the type to reach alpha')
    await c.master.master!.registry.assign(c.fingerprint('alpha'), {
      type: before,
    })
    await c.master.master!.settings.set(localOperator, 'nodeTypes', types ?? {})
    alpha.reconcileType = original
  })

  it('U7.13 the stages of a run share each sequence’s number, and app IDs in a sequence’s apps take theirs from it', async () => {
    await project(
      'shared-numbers',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber('app', { format: 'N', apps: ['app.example.one', 'app.example.two'] })
  m.stage('one', { on: 'linux', publishes: ['app.example.one'], run: number })
  m.stage('two', { on: 'linux', publishes: ['app.example.two'], buildNumbers: ['app'], run: number })
  m.stage('other', { on: 'linux', buildNumbers: ['other'], run: other })
}
export async function number(ctx: Stage) {
  return ctx.getBuildNumber(ctx.stage.name === 'one' ? 'app.example.one' : 'app.example.two') + '/' + (ctx.stage.name === 'two' ? ctx.getBuildNumber('app') : '')
}
export async function other(ctx: Stage) { return ctx.getBuildNumber('other') }
`,
      },
      {
        apps: ['one', 'two'].map((name) => ({
          bundleId: `app.example.${name}`,
          name,
          platforms: ['android'],
        })),
      },
    )
    const first = await finished(c, await request('shared-numbers'))
    const second = await finished(c, await request('shared-numbers'))
    assert.deepEqual(
      ['one', 'two', 'other'].map((name) => stage(first, name).output),
      ['1/', '1/1', '1'],
    )
    // The next run takes the next number, for every app of the sequence at once.
    assert.deepEqual(
      ['one', 'two', 'other'].map((name) => stage(second, name).output),
      ['2/', '2/2', '2'],
    )
  })

  it('U7.13 a block per branch: master runs hold three numbers, other branches one, and every stage reads its run’s N', async () => {
    await project(
      'blocks',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber('app.example.blocks', { format: 'N', block: m.branch === 'master' ? 3 : 1 })
  m.stage('build', { on: 'linux', publishes: ['app.example.blocks'], run: number })
  m.stage('again', { on: 'linux', buildNumbers: ['app.example.blocks'], run: number })
}
export async function number(ctx: Stage) {
  return ctx.getBuildNumber('app.example.blocks')
}
`,
      },
      {
        apps: [
          {
            bundleId: 'app.example.blocks',
            name: 'blocks',
            platforms: ['android'],
          },
        ],
      },
    )
    c.repo('fixtures/blocks').commit({ 'feature.txt': 'x\n' }, 'feature/x')
    const runs = []
    for (const branch of ['master', 'master', 'feature/x', 'master'])
      runs.push(await finished(c, await request('blocks', { branch })))
    assert.deepEqual(
      runs.map((run) => [
        stage(run, 'build').output,
        stage(run, 'again').output,
      ]),
      [
        ['1', '1'],
        ['4', '4'],
        ['7', '7'],
        ['8', '8'],
      ],
    )
    // Each run's reservation records its block.
    const db = c.master.master!.database.db
    assert.deepEqual(
      db
        .prepare(
          'SELECT value, block FROM build_number_reservations WHERE reservation IN (?,?) ORDER BY value',
        )
        .all(runs[1]!.id, runs[2]!.id)
        .map((row) => ({ ...row })),
      [
        { value: '4', block: 3 },
        { value: '7', block: 1 },
      ],
    )
  })

  it('U7.13 restarts from a stage, reusing what does not depend on it, with new build numbers', async () => {
    const flag = path.join(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'flag-'),
      ),
      'pass',
    )
    await project('restart', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
import { existsSync } from 'node:fs'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('prepare', { on: 'linux', run: prepare })
  m.stage('build', { on: 'linux', publishes: ['app.example.restart'], run: build })
  m.stage('ship', { on: 'linux', run: ship })
}
export async function prepare(ctx: Stage) {
  await ctx.fs.write('p.txt', 'prepared ' + Date.now())
  await ctx.stash('p', 'p.txt')
  return await ctx.fs.read('p.txt')
}
export async function build(ctx: Stage) {
  await ctx.unstash('p', { into: 'in' })
  if (!existsSync(${JSON.stringify(flag)})) throw new Error('not yet')
  return { number: ctx.getBuildNumber('app.example.restart'), prepared: await ctx.fs.read('in/p.txt') }
}
export async function ship(ctx: Stage) { return 'shipped' }
`,
    })
    const first = await finished(c, await request('restart'))
    assert.equal(first.status, 'failed')
    assert.equal(stage(first, 'ship').status, 'skipped')
    const firstNumber = c.master
      .master!.database.db.prepare(
        'SELECT value FROM build_number_reservations WHERE reservation=?',
      )
      .get(first.id)!.value
    const { writeFileSync } = await import('node:fs')
    writeFileSync(flag, 'yes')
    const restarted = await c.api('POST', `/api/v2/runs/${first.id}/restart`, {
      stage: 'build',
    })
    assert.equal(restarted.status, 201, restarted.text)
    const second = await finished(c, restarted.json.id)
    assert.equal(second.status, 'succeeded')
    assert.equal(second.restartOf, first.id)
    assert.equal(stage(second, 'prepare').reused, true)
    assert.equal(
      stage(second, 'prepare').output,
      stage(first, 'prepare').output,
    )
    assert.equal(
      stage(second, '@setup'),
      undefined,
      'the original graph is reused',
    )
    const built = stage(second, 'build').output
    assert.equal(built.prepared, stage(first, 'prepare').output)
    assert.notEqual(built.number, firstNumber)
    assert(Number(built.number) > Number(firstNumber))
    assert.equal(stage(second, 'ship').output, 'shipped')
    c.master.master!.stashes.remove(first.id)
    const refused = await c.api('POST', `/api/v2/runs/${first.id}/restart`, {
      stage: 'build',
    })
    assert.equal(refused.status, 400)
    assert.match(refused.json.error, /stashes .* have expired/)
    assert.equal(
      (
        await c.api('POST', `/api/v2/runs/${first.id}/restart`, {
          stage: 'nope',
        })
      ).status,
      400,
    )
    assert.equal(
      (await c.api('POST', `/api/v2/runs/${first.id}/restart`, {})).status,
      400,
    )
  })

  it('U7.33 a run carries an app ID to its Masonfile: m.app, ctx.run.app, the check before the graph is stored, its own graph key, restarts, and the v1 app unchanged', async () => {
    const A = 'app.example.appids-a'
    const B = 'app.example.appids-b'
    const commit = await project(
      'appids',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  console.log('setup app ' + String(m.app))
  m.stage('build', { on: 'linux', publishes: ['${A}'], run: report })
  m.workflow('numbered', { triggers: [{ request: true }] }, (w) => {
    w.stage('one', { on: 'linux', run: report })
    w.post({ always: { on: 'linux', buildNumbers: ['${B}'], run: report } })
  })
  m.workflow('release', { triggers: [{ request: true }] }, (w) => {
    w.stage('ship', { on: 'linux', run: slow })
  })
}
export async function report(ctx: Stage) { return ctx.run.app ?? 'none' }
export async function slow(ctx: Stage) { await ctx.sleep('1s'); return ctx.run.app ?? 'none' }
`,
      },
      {
        apps: [A, B].map((bundleId) => ({
          bundleId,
          name: bundleId,
          platforms: ['android'],
        })),
      },
    )
    const master = c.master.master!
    const database = master.database.db
    const setupLog = async (id: string): Promise<string> =>
      (await c.api('GET', `/api/jobs/${id}/logs`)).text
    const appRows = (key: unknown): unknown[] =>
      database
        .prepare(
          'SELECT app,kind FROM graph_apps WHERE graph_key=? ORDER BY app,kind',
        )
        .all(String(key))
        .map((row) => ({ ...row }))
    // An app ID the project does not list is refused.
    const refused = await c.api('POST', '/api/v2/runs', {
      project: 'appids',
      appId: 'app.example.nope',
    })
    assert.equal(refused.status, 400)
    assert.equal(
      refused.json.error,
      'app.example.nope is not an app ID of appids',
    )
    for (const appId of [7, '', ' ']) {
      const malformed = await c.api('POST', '/api/v2/runs', {
        project: 'appids',
        appId,
      })
      assert.equal(malformed.status, 400, JSON.stringify(appId))
      assert.equal(malformed.json.error, 'appId must be an app ID')
    }

    // Without appId: as today, and the graph key it always had.
    const plain = await finished(c, await request('appids'))
    assert.equal(plain.status, 'succeeded', JSON.stringify(plain))
    assert.equal(plain.appId, undefined)
    assert.equal(stage(plain, 'build').output, 'none')
    assert.match(await setupLog(plain.id), /setup app undefined/)
    const plainRow = database
      .prepare('SELECT project_id,graph_key FROM jobs WHERE id=?')
      .get(plain.id)!
    assert.equal(
      plainRow.graph_key,
      createHash('sha256')
        .update(
          JSON.stringify([
            Number(plainRow.project_id),
            commit,
            'build',
            'master',
            'request',
            '{}',
          ]),
        )
        .digest('hex'),
    )
    assert.deepEqual(appRows(plainRow.graph_key), [
      { app: A, kind: 'publishes' },
    ])
    // The workflow's first run probed the branches through its worker: build
    // on master builds A, and m.app's read evaluated it for each app ID.
    const probed = database
      .prepare(
        "SELECT branch,checked,allowed FROM app_branches WHERE project_id=? AND workflow='build'",
      )
      .get(Number(plainRow.project_id))!
    assert.equal(probed.branch, 'master')
    assert.deepEqual(JSON.parse(String(probed.checked)), ['master'])
    assert.deepEqual(JSON.parse(String(probed.allowed)), {
      [A]: ['master'],
      [B]: [],
    })
    assert.match(await setupLog(plain.id), /Branch probe: 1 of 1 branches/)

    // With the app ID the workflow builds: m.app, ctx.run.app, its own graph.
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'appids',
      appId: A,
    })
    assert.equal(created.status, 202, created.text)
    assert.equal(created.json.appId, A)
    assert.equal(created.json.app, 'appids')
    const built = await finished(c, created.json.id)
    assert.equal(built.status, 'succeeded', JSON.stringify(built))
    assert.equal(built.appId, A)
    assert.equal(stage(built, '@setup').status, 'succeeded', 'its own setup')
    assert.equal(stage(built, 'build').output, A)
    assert.match(await setupLog(built.id), new RegExp(`setup app ${A}`))
    const builtKey = database
      .prepare('SELECT graph_key FROM jobs WHERE id=?')
      .get(built.id)!.graph_key
    assert.notEqual(builtKey, plainRow.graph_key)
    assert.deepEqual(appRows(builtKey), [{ app: A, kind: 'publishes' }])
    const v2 = await c.api('GET', `/api/v2/runs/${built.id}`)
    assert.equal(v2.json.appId, A)
    assert.equal(v2.json.app, 'appids')
    const v1 = await c.api('GET', `/api/jobs/${built.id}`)
    assert.equal(v1.json.app, 'appids')
    assert(!('appId' in v1.json))

    // A restart keeps the app ID and reuses its graph.
    const restarted = await c.api('POST', `/api/v2/runs/${built.id}/restart`, {
      stage: 'build',
    })
    assert.equal(restarted.status, 201, restarted.text)
    assert.equal(restarted.json.appId, A)
    const again = await finished(c, restarted.json.id)
    assert.equal(again.status, 'succeeded')
    assert.equal(stage(again, 'build').output, A)
    assert.equal(
      database.prepare('SELECT app_id FROM jobs WHERE id=?').get(again.id)!
        .app_id,
      A,
    )

    // Another app ID on the same commit, workflow, branch and params runs its
    // own setup and fails the check, storing no graph.
    const graphs = (): number =>
      Number(database.prepare('SELECT COUNT(*) n FROM graphs').get()!.n)
    const rows = (): number =>
      Number(database.prepare('SELECT COUNT(*) n FROM graph_apps').get()!.n)
    const [graphsBefore, rowsBefore] = [graphs(), rows()]
    const failures = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await finished(c, await request('appids', { appId: B }))
      assert.equal(failed.status, 'failed')
      assert.equal(failed.reason, `build on master does not build ${B}`)
      assert.equal(stage(failed, '@setup').status, 'succeeded', 'setup ran')
      assert.equal(stage(failed, 'build'), undefined, 'no stage ran')
      assert.match(
        await setupLog(failed.id),
        new RegExp(`build on master does not build ${B}`),
      )
      assert.equal(
        database
          .prepare('SELECT graph_key FROM jobs WHERE id=?')
          .get(failed.id)!.graph_key,
        null,
      )
      failures.push(failed)
    }
    assert.equal(graphs(), graphsBefore)
    assert.equal(rows(), rowsBefore)
    const noGraph = await c.api(
      'POST',
      `/api/v2/runs/${failures[0]!.id}/restart`,
      { stage: 'build' },
    )
    assert.equal(noGraph.status, 400)
    assert.equal(noGraph.json.error, 'The run’s graph is no longer kept')

    // A post stage's buildNumbers counts; the other app ID fails.
    const numbered = await finished(
      c,
      await request('appids', { workflow: 'numbered', appId: B }),
    )
    assert.equal(numbered.status, 'succeeded', JSON.stringify(numbered))
    assert.equal(stage(numbered, 'post/always').output, B)
    assert.deepEqual(
      appRows(
        database
          .prepare('SELECT graph_key FROM jobs WHERE id=?')
          .get(numbered.id)!.graph_key,
      ),
      [{ app: B, kind: 'numbers' }],
    )
    const unnumbered = await finished(
      c,
      await request('appids', { workflow: 'numbered', appId: A }),
    )
    assert.equal(unnumbered.status, 'failed')
    assert.equal(unnumbered.reason, `numbered on master does not build ${A}`)

    // A workflow that publishes and numbers nothing runs any app ID; the v1
    // queue keeps app as the project.
    const releaseId = await request('appids', {
      workflow: 'release',
      appId: B,
    })
    const queue = (await c.api('GET', '/api/queue')).json as Json[]
    const queued = queue.find((entry) => entry.id === releaseId)
    assert(queued != null, 'the release is still in the queue')
    assert.equal(queued.app, 'appids')
    assert(!('appId' in queued))
    const release = await finished(c, releaseId)
    assert.equal(release.status, 'succeeded', JSON.stringify(release))
    assert.equal(stage(release, 'ship').output, B)
    const releaseKey = database
      .prepare('SELECT graph_key FROM jobs WHERE id=?')
      .get(releaseId)!.graph_key
    assert.notEqual(releaseKey, null)
    assert.deepEqual(appRows(releaseKey), [])

    // Pruning a graph removes its rows; removing the project removes the rest.
    const numberedKey = database
      .prepare('SELECT graph_key FROM jobs WHERE id=?')
      .get(numbered.id)!.graph_key
    database
      .prepare('UPDATE jobs SET graph_key=NULL WHERE graph_key=?')
      .run(String(numberedKey))
    database
      .prepare('UPDATE graphs SET created=0 WHERE key=?')
      .run(String(numberedKey))
    master.retention.cleanup()
    assert.equal(
      database
        .prepare('SELECT 1 FROM graphs WHERE key=?')
        .get(String(numberedKey)),
      undefined,
    )
    assert.deepEqual(appRows(numberedKey), [])
    const projectId = Number(plainRow.project_id)
    assert(
      Number(
        database
          .prepare('SELECT COUNT(*) n FROM graph_apps WHERE project_id=?')
          .get(projectId)!.n,
      ) > 0,
    )
    master.projects.remove(localOperator, 'appids')
    assert.equal(
      Number(
        database
          .prepare('SELECT COUNT(*) n FROM graph_apps WHERE project_id=?')
          .get(projectId)!.n,
      ),
      0,
    )
  })

  it('U7.37 an after run keeps the app ID of the run it follows where its workflow builds it or lists none', async () => {
    const A = 'app.example.chained-a'
    const B = 'app.example.chained-b'
    await project(
      'chained',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', publishes: ['${A}'], run: report })
  m.workflow('deploy', { triggers: [{ after: { workflow: 'build' } }] }, (w) => {
    w.stage('ship', { on: 'linux', run: report })
  })
  m.workflow('deploy-beta', { triggers: [{ after: { workflow: 'build' } }] }, (w) => {
    w.stage('beta', { on: 'linux', publishes: ['${B}'], run: report })
  })
}
export async function report(ctx: Stage) { return ctx.run.app ?? 'none' }
`,
      },
      {
        apps: [
          { bundleId: A, name: A, platforms: ['android'] },
          { bundleId: B, name: B, platforms: ['android'] },
        ],
      },
    )
    const deploys = (): Json[] =>
      c.master.master!.runs({
        project: 'chained',
        workflow: 'deploy',
      }) as Json[]
    const betas = (): Json[] =>
      c.master.master!.runs({
        project: 'chained',
        workflow: 'deploy-beta',
      }) as Json[]
    const built = await finished(c, await request('chained', { appId: A }))
    assert.equal(built.status, 'succeeded', JSON.stringify(built))
    const chained = await c.until(() => deploys()[0], 30000, 'deploy')
    assert.equal(chained.trigger, 'after')
    const deploy = await finished(c, chained.id)
    assert.equal(deploy.status, 'succeeded', JSON.stringify(deploy))
    assert.equal(deploy.appId, A)
    assert.equal(stage(deploy, 'ship').output, A)
    // A follow-on that builds only another app ID starts with none.
    const betaRun = await c.until(() => betas()[0], 30000, 'deploy-beta')
    const beta = await finished(c, betaRun.id)
    assert.equal(beta.status, 'succeeded', JSON.stringify(beta))
    assert.equal(beta.appId, undefined)
    assert.equal(stage(beta, 'beta').output, 'none')

    // A run with no app ID starts a chain with none.
    await finished(c, await request('chained'))
    const plain = await c.until(
      () => (deploys().length === 2 ? deploys()[0] : undefined),
      30000,
      'second deploy',
    )
    const second = await finished(c, plain.id)
    assert.equal(second.appId, undefined)
    assert.equal(stage(second, 'ship').output, 'none')
    const secondBeta = await c.until(
      () => (betas().length === 2 ? betas()[0] : undefined),
      30000,
      'second deploy-beta',
    )
    assert.equal((await finished(c, secondBeta.id)).status, 'succeeded')
  })

  it('U7.38 schedules and the request parameter check follow a graph without an app ID, not a newer one an app ID recorded, its runs pruned or not', async () => {
    const A = 'app.example.scoped-a'
    await project(
      'scoped',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', publishes: ['${A}'], run: quick })
  if (m.app == null)
    m.workflow('nightly', { triggers: [{ schedule: '0 3 * * *', branches: ['master'] }] }, (w) => {
      w.stage('n', { on: 'linux', run: quick })
    })
  m.workflow('tuned', { triggers: [{ request: true }], params: m.app == null ? { level: { type: 'string', default: 'x' } } : {} }, (w) => {
    w.stage('t', { on: 'linux', run: quick })
  })
}
export async function quick(ctx: Stage) {}
`,
      },
      { apps: [{ bundleId: A, name: A, platforms: ['android'] }] },
    )
    const runs = (workflow: string): Json[] =>
      c.master.master!.runs({ project: 'scoped', workflow }) as Json[]
    // The unscoped graphs first, then newer ones recorded for A.
    for (const body of [
      {},
      { workflow: 'tuned' },
      { appId: A },
      { workflow: 'tuned', appId: A },
    ]) {
      const run = await finished(c, await request('scoped', body))
      assert.equal(run.status, 'succeeded', JSON.stringify(run))
    }

    const scheduler = c.master.master!.scheduler
    ;(scheduler.options as { timeZone?: string }).timeZone = 'UTC'
    scheduler.schedules(Date.UTC(2026, 9, 21, 3, 0, 0))
    assert.equal(runs('nightly').length, 1, 'the unscoped graph’s schedule')
    for (const run of runs('nightly')) await finished(c, run.id)

    // A request without an app ID is checked against the graph that declares level.
    const plain = await c.api('POST', '/api/v2/runs', {
      project: 'scoped',
      workflow: 'tuned',
      params: { level: 'y' },
    })
    assert.equal(plain.status, 202, plain.text)
    await finished(c, plain.json.id)
    // One for A is checked against A's graph, which declares none.
    const scoped = await c.api('POST', '/api/v2/runs', {
      project: 'scoped',
      workflow: 'tuned',
      appId: A,
      params: { level: 'y' },
    })
    assert.equal(scoped.status, 400, scoped.text)

    // A's graphs stay A's once retention prunes their runs: kept as the
    // newest graphs with no run pointing at them, they still never stand
    // for the branch or for a request without an app ID.
    const db = c.master.master!.database.db
    db.prepare(
      'UPDATE graphs SET created=created+86400000 WHERE key IN (SELECT graph_key FROM jobs WHERE app_id=?)',
    ).run(A)
    db.prepare('UPDATE jobs SET graph_key=NULL WHERE app_id=?').run(A)
    scheduler.schedules(Date.UTC(2026, 9, 22, 3, 0, 0))
    assert.equal(
      runs('nightly').length,
      2,
      'the unscoped graph’s schedule, the pruned runs’ graphs newer',
    )
    for (const run of runs('nightly')) await finished(c, run.id)
    const again = await c.api('POST', '/api/v2/runs', {
      project: 'scoped',
      workflow: 'tuned',
      params: { level: 'z' },
    })
    assert.equal(again.status, 202, again.text)
    await finished(c, again.json.id)
  })

  it('U7.34 a FakeRepo commit made with a date carries it as its committer date', () => {
    const repo = c.repo('fixtures/dated')
    const at = new Date('2026-01-02T03:04:05Z')
    repo.commit({ 'a.txt': 'a\n' }, 'master', 'Dated', at)
    assert.equal(
      repo.git('log', '-1', '--format=%ct %at'),
      `${at.getTime() / 1000} ${at.getTime() / 1000}`,
    )
    repo.commit({ 'b.txt': 'b\n' })
    assert(Number(repo.git('log', '-1', '--format=%ct')) > at.getTime() / 1000)
  })

  it('U7.14 survives a master restart mid-run: running stages report in, approvals keep waiting, nothing is assigned twice', async () => {
    await project('resilient', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { approve: { type: 'boolean', default: false } } }, () => {})
  if (m.params.approve === true) {
    m.approval('ok')
    m.stage('after', { on: 'linux', run: quick })
    return
  }
  m.stage('long', { on: 'mac', run: long })
  m.stage('next', { on: 'linux', run: quick })
}
export async function long(ctx: Stage) { console.log('long start'); await ctx.sleep('3s'); console.log('long end'); return 'long' }
export async function quick(ctx: Stage) { return 'quick' }
`,
    })
    c.repo('fixtures/resilient').commit({}, 'feature/approve')
    const waiting = await request('resilient', {
      branch: 'feature/approve',
      params: { approve: true },
    })
    await c.until(
      () => stageRow(waiting, 'ok')?.status === 'awaiting_approval',
      30000,
      'approval',
    )
    const id = await request('resilient', { params: { approve: false } })
    await running(id, 'long', 'long start')
    await c.restartMaster()
    const run = await finished(c, id)
    assert.equal(run.status, 'succeeded')
    assert.equal(stage(run, 'long').attempt, 1)
    assert.equal(stage(run, 'next').attempt, 1)
    assert.equal(
      c.master.master!.scheduler.logs(id)!.split('long end').length - 1,
      1,
    )
    assert.equal(stageRow(waiting, 'ok').status, 'awaiting_approval')
    const approved = await c.api('POST', `/api/v2/runs/${waiting}/approve`, {
      stage: 'ok',
    })
    assert.equal(approved.status, 200, approved.text)
    assert.equal((await finished(c, waiting)).status, 'succeeded')
  })

  it('U7.15 checks out only through the master: incremental, shallow, submodules and LFS, with no credentials', async () => {
    const sub = c.repo('fixtures/sub')
    sub.commit({ 'file.txt': 'from the submodule' })
    const lfsContent = Buffer.from('large file contents\n'.repeat(500))
    const oid = createHash('sha256').update(lfsContent).digest('hex')
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
      if (req.url?.endsWith('/objects/batch')) {
        res.setHeader('Content-Type', 'application/vnd.git-lfs+json')
        res.end(
          JSON.stringify({
            objects: [
              {
                oid,
                size: lfsContent.length,
                actions: {
                  download: {
                    href: `http://127.0.0.1:${(server.address() as AddressInfo).port}/objects/${oid}`,
                  },
                },
              },
            ],
          }),
        )
      } else if (req.url === `/objects/${oid}`) res.end(lfsContent)
      else res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const main = c.repo('fixtures/checkout')
      main.lfs = {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo.git/info/lfs`,
        headers: { Authorization: 'Basic master-only' },
      }
      main.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { shallow: { type: 'boolean', default: false } } }, () => {})
  if (m.params.shallow === true)
    m.stage('shallow', { on: 'linux', checkout: { depth: 1 }, workspace: { path: 'shallow-' + m.commit.slice(0, 8), mode: 'clean' }, run: shallow })
  else m.stage('look', { on: 'linux', checkout: { submodules: true, lfs: true }, run: look })
}
export async function look(ctx: Stage) {
  const ext = await ctx.sh('git fetch "ext::sh -c true" master', { allowFailure: true, quiet: true })
  return {
    sub: await ctx.fs.read('lib/sub/file.txt'),
    lfs: (await ctx.fs.read('asset.bin')).length,
    leaks: Object.keys(process.env).filter((name) => /SSH_AUTH_SOCK|ASKPASS|TOKEN|GIT_CONFIG/.test(name)),
    ext: ext.stderr.trim(),
  }
}
export async function shallow(ctx: Stage) {
  return (await ctx.sh('git rev-list --count HEAD', { quiet: true })).stdout.trim()
}
`,
        'big.txt': randomBytes(512 * 1024).toString('hex'),
        '.gitattributes': 'asset.bin filter=lfs diff=lfs merge=lfs -text\n',
        'asset.bin': `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${lfsContent.length}\n`,
      })
      main.git(
        '-c',
        'protocol.file.allow=always',
        'submodule',
        '--quiet',
        'add',
        sub.bare,
        'lib/sub',
      )
      main.git('config', '-f', '.gitmodules', 'submodule.lib/sub.url', sub.url)
      main.commit({}, 'master', 'Add the submodule')
      c.master.master!.saveProject(
        { role: 'admin', label: 'test' },
        'checkout',
        {
          repository: main.url,
          repositories: [sub.url],
          rules: [{ pattern: 'master', mode: 'request' }],
        },
      )
      let bytes = 0
      const mirrors = c.master.master!.mirrors
      const original = mirrors.uploadPack.bind(mirrors)
      mirrors.uploadPack = (
        project,
        repository,
        protocol,
      ): ReturnType<typeof original> => {
        const child = original(project, repository, protocol)
        child.stdout!.on('data', (chunk: Buffer) => {
          bytes += chunk.length
        })
        return child
      }
      try {
        const first = await finished(c, await request('checkout'))
        assert.equal(
          first.status,
          'succeeded',
          c.master.master!.scheduler.logs(first.id),
        )
        const look = stage(first, 'look').output
        assert.equal(look.sub, 'from the submodule')
        assert.equal(
          look.lfs,
          lfsContent.length,
          c.master.master!.scheduler.logs(first.id),
        )
        assert.deepEqual(look.leaks, [])
        assert.match(look.ext, /transport 'ext' not allowed/)
        assert.deepEqual(seen, [
          'POST /repo.git/info/lfs/objects/batch Basic master-only',
          `GET /objects/${oid} undefined`,
        ])
        const firstBytes = bytes
        assert(firstBytes > 512 * 1024, `first fetch ${firstBytes}`)
        main.commit({ 'small.txt': 'a small change' })
        bytes = 0
        const second = await finished(c, await request('checkout'))
        assert.equal(second.status, 'succeeded')
        assert(
          bytes < firstBytes / 10,
          `incremental fetch ${bytes} of ${firstBytes}`,
        )
        const shallowRun = await finished(
          c,
          await request('checkout', { params: { shallow: true } }),
        )
        assert.equal(stage(shallowRun, 'shallow').output, '1')
      } finally {
        mirrors.uploadPack = original
      }
      const helper = spawnSync(
        'git',
        ['config', '--get-all', 'credential.helper'],
        { env: checkoutEnvironment(), encoding: 'utf8' },
      )
      assert.equal(helper.stdout.trim(), '')
      assert.equal(checkoutEnvironment().SSH_AUTH_SOCK, undefined)
    } finally {
      server.close()
    }
  })

  it('U7.15 fetches a damaged checkout afresh in the same run', async () => {
    const repo = c.repo('fixtures/damaged')
    const masonfile = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', workspace: 'reuse', run: build })
}
export async function build(ctx: Stage) {
  const before = (await ctx.fs.glob('installed.txt')).length
  await ctx.fs.write('installed.txt', 'by an earlier run')
  return { before, text: await ctx.fs.read('a.txt') }
}
`
    await project('damaged', { 'Masonfile.ts': masonfile, 'a.txt': 'one' })
    const first = await finished(c, await request('damaged'))
    assert.equal(first.status, 'succeeded')
    // As a power cut leaves them: every loose object and the ref empty.
    const checkouts = path.join(c.workers.get('alpha')!.dir, 'checkouts')
    const damaged = readdirSync(checkouts)
      .map((slot) => path.join(checkouts, slot, 'damaged', '.git'))
      .filter((dir) => existsSync(dir))
    assert.equal(damaged.length, 2, 'the setup checkout and the stage checkout')
    for (const dir of damaged) {
      const objects = path.join(dir, 'objects')
      const files = readdirSync(objects)
        .filter((name) => name.length === 2)
        .flatMap((name) =>
          readdirSync(path.join(objects, name)).map((rest) =>
            path.join(objects, name, rest),
          ),
        )
      assert(files.length > 2)
      for (const file of [...files, path.join(dir, 'refs/mason/checkout')]) {
        chmodSync(file, 0o600)
        writeFileSync(file, '')
      }
    }
    repo.commit({ 'a.txt': 'two' })
    const second = await finished(c, await request('damaged'))
    const scheduler = c.master.master!.scheduler
    assert.equal(second.status, 'succeeded', scheduler.logs(second.id)!)
    assert.deepEqual(stage(second, 'build').output, { before: 1, text: 'two' })
    assert.equal(
      scheduler
        .logs(second.id)!
        .split(/The checkout is damaged \(\d+ files are empty, /).length - 1,
      2,
      'setup and the stage each say so once',
    )
    const third = await finished(c, await request('damaged'))
    assert.equal(third.status, 'succeeded')
    assert.doesNotMatch(scheduler.logs(third.id)!, /damage/)
  })

  it('U7.15 a checkout ends with its stage, cancelled or out of time, and looks for no damage then', async () => {
    const other = c.repo('fixtures/slow')
    other.commit({ 'a.txt': 'one' })
    await project(
      'slowly',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { how: { type: 'string', default: '' } } }, () => {})
  if (m.params.how === 'own') m.stage('fetch', { on: 'linux', timeout: '3s', run: nothing })
  else m.stage('fetch', { on: 'linux', checkout: false, timeout: m.params.how === 'late' ? '4s' : '1h', run: fetch })
}
export async function nothing(ctx: Stage) {}
export async function fetch(ctx: Stage) {
  console.log('fetching the other repository')
  await ctx.checkout({ repository: '${other.url}', path: 'other' })
}
`,
      },
      { repositories: [other.url] },
    )
    const mirrors = c.master.master!.mirrors
    const original = mirrors.uploadPack.bind(mirrors)
    const stalled: ChildProcess[] = []
    try {
      for (const how of ['cancel', 'late', 'own']) {
        // The stage's fetch gets no answer. Setup's own is served, and is
        // none at all once its checkout has the commit.
        mirrors.uploadPack = (
          ...args: Parameters<typeof original>
        ): ChildProcess => {
          if (how !== 'own' && args[1] !== other.url) return original(...args)
          const child = spawn('sh', ['-c', 'cat > /dev/null'], {
            stdio: 'pipe',
          })
          stalled.push(child)
          return child
        }
        const count = stalled.length
        const id = await request('slowly', { params: { how } })
        await c.until(() => stalled.length > count, 30000, `${how}: the fetch`)
        if (how === 'cancel') c.master.master!.scheduler.cancel(id)
        const run = await finished(c, id)
        assert.equal(
          stage(run, 'fetch').status,
          how === 'cancel' ? 'cancelled' : 'timed_out',
        )
        const child = stalled.at(-1)!
        await c.until(
          () => child.exitCode != null || child.signalCode != null,
          10000,
          `${how}: the fetch ends with its stage`,
        )
        assert.equal(stalled.length, count + 1, `${how}: nothing fetched again`)
        assert.doesNotMatch(
          c.master.master!.scheduler.logs(id)!,
          /Looking for damage/,
        )
      }
      // The master's answer comes only after the stage has ended.
      let fetches = 0
      mirrors.uploadPack = (
        ...args: Parameters<typeof original>
      ): ChildProcess => {
        if (args[1] === other.url) fetches++
        return original(...args)
      }
      const ensure = mirrors.ensure.bind(mirrors)
      let id = ''
      let answer = (): void => undefined
      const asked = new Promise<void>((resolve) => {
        mirrors.ensure = async (
          ...args: Parameters<typeof ensure>
        ): ReturnType<typeof ensure> => {
          // The master fetches every listed repository before setup, too.
          if (args[1] === other.url && stageRow(id, 'fetch') != null) {
            resolve()
            await new Promise<void>((go) => (answer = go))
          }
          return await ensure(...args)
        }
      })
      try {
        id = await request('slowly', { params: { how: 'asking' } })
        await asked
        c.master.master!.scheduler.cancel(id)
        const run = await finished(c, id)
        assert.equal(run.status, 'cancelled')
        answer()
        await sleep(1000)
        assert.equal(fetches, 0, 'nothing is fetched')
      } finally {
        mirrors.ensure = ensure
      }
    } finally {
      mirrors.uploadPack = original
      for (const child of stalled) child.kill('SIGKILL')
    }
  })

  it('U7.16 serves only upload-pack, for listed repositories, to the worker running a stage; tags are pushed by the master only when allowed', async () => {
    const repo = c.repo('fixtures/refusals')
    await project('refusals', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('tag', { on: 'mac', run: tag })
  m.stage('hold', { on: 'mac', run: hold })
}
export async function tag(ctx: Stage) {
  try { await ctx.git.tag('v-' + ctx.run.number, { push: true, message: 'Release' }) } catch (error) { return (error as Error).message }
  return 'pushed'
}
export async function hold(ctx: Stage) { console.log('holding'); await ctx.sleep('3s') }
`,
    })
    const id = await request('refusals')
    await running(id, 'hold', 'holding')
    const row = stageRow(id, 'hold')
    const key = `${id}/hold/1`
    const open = async (
      node: string,
      params: Record<string, unknown>,
    ): Promise<string> =>
      await new Promise((resolve) => {
        const stream = c.workers
          .get(node)!
          .links!.current()!
          .openStream('git.upload-pack', params)
        stream.on('abort', resolve)
        stream.on('data', () => {
          resolve('served')
          stream.abort('enough')
        })
      })
    assert.match(
      await open('beta', {
        key,
        token: row.token,
        service: 'git-receive-pack',
        repository: repo.url,
      }),
      /Only git-upload-pack is served/,
    )
    assert.match(
      await open('beta', {
        key,
        token: row.token,
        service: 'git-upload-pack',
        repository: 'https://github.com/someone/else.git',
      }),
      /not one this project lists/,
    )
    assert.match(
      await open('alpha', {
        key,
        token: row.token,
        service: 'git-upload-pack',
        repository: repo.url,
      }),
      /not assigned to this worker/,
    )
    assert.equal(
      await open('beta', {
        key,
        token: row.token,
        service: 'git-upload-pack',
        repository: repo.url,
      }),
      'served',
    )
    const refused = await finished(c, id)
    assert.equal(
      stage(refused, 'tag').output,
      'This project does not allow tag pushes',
    )
    assert.equal(repo.git('ls-remote', '--tags', repo.bare), '')
    c.master.master!.saveProject({ role: 'admin', label: 'test' }, 'refusals', {
      tagPushes: true,
    })
    const pushed = await finished(c, await request('refusals'))
    assert.equal(stage(pushed, 'tag').output, 'pushed')
    assert.match(repo.git('ls-remote', '--tags', repo.bare), /refs\/tags\/v-2/)
  })

  it('polls a project as soon as an automatic rule is saved', async () => {
    await project('eager', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('one', { on: 'linux', run: one })
}
export async function one(ctx: Stage) { return ctx.run.trigger }
`,
    })
    c.master.master!.projects.setRules(
      { role: 'admin', label: 'test' },
      'eager',
      [{ pattern: 'master', mode: 'automatic' }],
    )
    const pushed = await c.until(
      () => (c.master.master!.runs({ project: 'eager' }) as Json[])[0],
      10000,
      'the push run',
    )
    assert.equal(pushed.trigger, 'push')
    assert.equal(stage(await finished(c, pushed.id), 'one').output, 'push')
  })

  it('U7.17 caches graphs by commit, workflow, branch, trigger and parameters', async () => {
    await project('cache', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { n: { type: 'number', default: 1 } } }, () => {})
  m.stage('one', { on: 'linux', run: one })
}
export async function one(ctx: Stage) { return ctx.run.params.n }
`,
    })
    const a = await finished(c, await request('cache', { params: { n: 1 } }))
    const b = await finished(c, await request('cache', { params: { n: 1 } }))
    const other = await finished(
      c,
      await request('cache', { params: { n: 2 } }),
    )
    assert.notEqual(stage(a, '@setup'), undefined)
    assert.equal(stage(b, '@setup'), undefined)
    assert.notEqual(stage(other, '@setup'), undefined)
    assert.equal(stage(other, 'one').output, 2)
    c.repo('fixtures/cache').commit({ 'x.txt': 'new commit' })
    const moved = await finished(
      c,
      await request('cache', { params: { n: 1 } }),
    )
    assert.notEqual(stage(moved, '@setup'), undefined)
  })

  it('M1 decides pushes from the Masonfile’s literal branches with no node, under the master’s rules; a request still builds', async () => {
    const literal = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { triggers: [{ push: true, branches: ['master', 'release/*'] }, { request: true }] }, (w) => {
    w.stage('one', { on: 'linux', run: one })
  })
  m.workflow('docs', { triggers: [{ push: true, branches: ['docs/**'] }] }, (w) => {
    w.stage('d', { on: 'linux', run: one })
  })
}
export async function one(ctx: Stage) { return ctx.run.workflow }
`
    const first = await project(
      'pushed',
      { 'Masonfile.ts': literal },
      {
        rules: [
          { pattern: 'master', mode: 'automatic' },
          { pattern: 'feature/**', mode: 'automatic' },
          { pattern: 'release/*', mode: 'automatic' },
          { pattern: 'docs/**', mode: 'automatic' },
          { pattern: 'manual/*', mode: 'request' },
        ],
      },
    )
    // Saving the project polled it: master's head builds.
    const master = c.master.master!
    const masterRun = await c.until(
      () => (master.runs({ project: 'pushed' }) as Json[])[0],
      10000,
      'the master push',
    )
    assert.equal(masterRun.requested_commit, first)
    assert.equal((await finished(c, masterRun.id)).status, 'succeeded')
    const repo = c.repo('fixtures/pushed')
    const schedule = async (branch: string, commit: string): Promise<Json> =>
      await master.pushes.schedule(
        master.projects.get('pushed'),
        branch,
        commit,
      )
    const setups = (): number =>
      Number(
        db()
          .prepare(
            "SELECT COUNT(*) n FROM job_stages s JOIN jobs j ON j.id=s.job_id JOIN projects p ON p.id=j.project_id WHERE p.slug='pushed' AND s.name='@setup'",
          )
          .get()!.n,
      )
    const before = setups()
    const feature = repo.commit({ 'a.txt': 'a' }, 'feature/x')
    assert.deepEqual(await schedule('feature/x', feature), {
      status: 'ignored',
      reason: "feature/x is not in the push trigger's branches",
      by: 'source',
    })
    // The same head is not read again, and no run or setup was made for it.
    assert.deepEqual(await schedule('feature/x', feature), {
      status: 'ignored',
      reason: "feature/x is not in the push trigger's branches",
    })
    assert.equal(
      master.runs({ project: 'pushed', branch: 'feature/x' }).length,
      0,
    )
    assert.equal(setups(), before)
    assert.equal(
      db()
        .prepare(
          "SELECT skipped_commit FROM automatic_branches WHERE branch='feature/x'",
        )
        .get()!.skipped_commit,
      feature,
    )
    const settings = (await c.api('GET', '/api/apps/pushed/build-settings'))
      .json
    assert.deepEqual(
      settings.branches
        .filter((entry: Json) => entry.branch === 'feature/x')
        .map((entry: Json) => [entry.skippedCommit, entry.skippedReason]),
      [[feature, "feature/x is not in the push trigger's branches"]],
    )
    // A changed head the poll left for a later poll is listed, waiting its turn.
    db()
      .prepare(
        "UPDATE automatic_branches SET waiting_commit=?,waiting_since=5 WHERE branch='feature/x'",
      )
      .run(feature)
    assert.deepEqual(
      (await c.api('GET', '/api/apps/pushed/build-settings')).json.branches
        .filter((entry: Json) => entry.branch === 'feature/x')
        .map((entry: Json) => [entry.waitingCommit, entry.waitingSince]),
      [[feature, 5]],
    )
    db()
      .prepare(
        "UPDATE automatic_branches SET waiting_commit=NULL,waiting_since=NULL WHERE branch='feature/x'",
      )
      .run()
    // A commit with no Masonfile builds nothing either.
    const bare = repo.commit({ 'Masonfile.ts': null }, 'feature/none')
    repo.git('checkout', '-q', 'master')
    assert.deepEqual(await schedule('feature/none', bare), {
      status: 'ignored',
      reason: `${bare.slice(0, 12)} has no Masonfile`,
      by: 'none',
    })
    // The master's rule is the ceiling: a branch the Masonfile names but no automatic rule allows.
    assert.deepEqual(await schedule('manual/1', feature), { status: 'ignored' })
    // A glob of the list, and another workflow's push trigger, build.
    const release = repo.commit({ 'r.txt': 'r' }, 'release/1')
    const releasePush = await schedule('release/1', release)
    assert.equal(releasePush.status, 'scheduled')
    assert.equal(releasePush.by, 'source')
    assert.equal((await finished(c, releasePush.job)).status, 'succeeded')
    const docs = repo.commit({ 'd.txt': 'd' }, 'docs/guide')
    const docsPush = await schedule('docs/guide', docs)
    assert.equal(docsPush.status, 'scheduled')
    const carrier = await finished(c, docsPush.job)
    assert.equal(carrier.status, 'cancelled')
    assert.equal(
      carrier.reason,
      "Not built: docs/guide is not in the push trigger's branches",
    )
    const docsRun = await c.until(
      () => (master.runs({ project: 'pushed', workflow: 'docs' }) as Json[])[0],
      30000,
      'the docs run',
    )
    assert.equal((await finished(c, docsRun.id)).status, 'succeeded')
    // A requested run of a branch the push trigger leaves out builds.
    const requested = await finished(
      c,
      await request('pushed', { branch: 'feature/x' }),
    )
    assert.equal(requested.status, 'succeeded')
    assert.equal(stage(requested, 'one').output, 'build')
    // A push that arrives while its branch is busy is decided when the run ends.
    const busy = repo.commit({ 'b.txt': 'b' }, 'feature/x')
    db()
      .prepare(
        "UPDATE automatic_branches SET observed_commit=? WHERE branch='feature/x'",
      )
      .run(busy)
    assert.deepEqual(
      await master.pushes.since(master.projects.get('pushed'), 'feature/x'),
      {
        status: 'ignored',
        reason: "feature/x is not in the push trigger's branches",
        by: 'source',
      },
    )
    assert.deepEqual(
      await master.pushes.since(master.projects.get('pushed'), 'master'),
      { status: 'unchanged' },
    )
    // Without a branches list every automatic branch builds, as before.
    repo.commit(
      {
        'Masonfile.ts': literal.replace(
          ", branches: ['master', 'release/*']",
          '',
        ),
      },
      'feature/all',
    )
    const all = await schedule('feature/all', repo.git('rev-parse', 'HEAD'))
    assert.equal(all.status, 'scheduled')
    assert.equal((await finished(c, all.job)).status, 'succeeded')
    for (const run of master.runs({ project: 'pushed' }) as Json[])
      await finished(c, run.id)
  })

  it('M1 decides a computed push list from the triggers the branch’s last setup recorded, until its Masonfile or an import changes', async () => {
    const masonfile = `
import type { Setup, Stage } from '@mason/types'
import { BRANCHES } from './ci/branches.ts'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { triggers: [{ push: true, branches: BRANCHES }, { request: true }] }, (w) => {
    w.stage('one', { on: 'linux', run: one })
  })
}
export async function one(ctx: Stage) { return 'built' }
`
    await project('computed', {
      'Masonfile.ts': masonfile,
      'ci/branches.ts': `export const BRANCHES = ['master']\n`,
    })
    const master = c.master.master!
    const repo = c.repo('fixtures/computed')
    master.projects.setRules({ role: 'admin', label: 'test' }, 'computed', [
      { pattern: '**', mode: 'automatic' },
    ])
    const push = async (
      branch: string,
      files: Record<string, string>,
    ): Promise<Json> => {
      const commit = repo.commit(files, branch)
      const result = await master.pushes.schedule(
        master.projects.get('computed'),
        branch,
        commit,
      )
      if (result.job != null) await finished(c, result.job)
      await master.pushes.settled()
      return result
    }
    // The poll the rule started builds master; setup fills the cache.
    const polled = await c.until(
      () => (master.runs({ project: 'computed' }) as Json[])[0],
      10000,
      'the master push',
    )
    await finished(c, polled.id)
    await master.pushes.settled()
    // A requested run's setup records nothing for pushes: it may declare build differently.
    repo.commit({ 'a.txt': '0' }, 'feature/a')
    await finished(c, await request('computed', { branch: 'feature/a' }))
    await master.pushes.settled()
    assert.equal(
      db()
        .prepare("SELECT 1 FROM push_triggers WHERE branch='feature/a'")
        .get(),
      undefined,
    )
    // A new branch has no cache: setup decides, once, and does not build it.
    const firstFeature = await push('feature/a', { 'a.txt': '1' })
    assert.equal(firstFeature.by, 'setup')
    const carrier = master.run(firstFeature.job) as Json
    assert.equal(carrier.status, 'cancelled')
    assert.match(
      carrier.reason,
      /^Not built: feature\/a is not in the push trigger's branches$/,
    )
    assert.deepEqual(
      carrier.stages.map((entry: Json) => entry.name),
      ['@setup'],
    )
    // The commit setup did not build is decided: it is not tried again.
    const head = String(
      db()
        .prepare('SELECT requested_commit FROM jobs WHERE id=?')
        .get(firstFeature.job)!.requested_commit,
    )
    const computedProject = master.projects.get('computed')
    assert.equal(
      master.pushes.decided(computedProject, 'feature/a', head),
      true,
    )
    assert.deepEqual(
      await master.pushes.schedule(computedProject, 'feature/a', head),
      {
        status: 'ignored',
        reason: "feature/a is not in the push trigger's branches",
      },
    )
    const later = await push('feature/a', { 'a.txt': '2' })
    assert.deepEqual(later, {
      status: 'ignored',
      reason: "feature/a is not in the push trigger's branches",
      by: 'cache',
    })
    assert.equal(
      master.runs({ project: 'computed', branch: 'feature/a' }).length,
      2,
    )
    // master's later pushes build from the cache.
    const cachedMaster = await push('master', { 'm.txt': '1' })
    assert.equal(cachedMaster.by, 'cache')
    assert.equal(cachedMaster.status, 'scheduled')
    // A changed import makes setup decide again, and the new list builds.
    const changed = await push('feature/a', {
      'ci/branches.ts': `export const BRANCHES = ['master', 'feature/**']\n`,
    })
    assert.equal(changed.by, 'setup')
    assert.equal(stage(master.run(changed.job) as Json, 'one').output, 'built')
    assert.equal((await push('feature/a', { 'a.txt': '3' })).by, 'cache')
    // So does a changed Masonfile.
    const edited = await push('feature/a', {
      'Masonfile.ts': masonfile.replace("'built'", "'edited'"),
    })
    assert.equal(edited.by, 'setup')
    assert.equal(edited.status, 'scheduled')
  })

  it('U7.18 starts schedule, after and deviceRegistered workflows only where rules and triggers allow; requests need a role', async () => {
    const body = (name: string): string =>
      `w.stage('${name}', { on: 'linux', run: quick })`
    await project('timers', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { fail: { type: 'boolean', default: false } } }, () => {})
  m.stage('build', { on: 'linux', run: m.params.fail === true ? fail : quick })
  m.workflow('nightly', { triggers: [{ schedule: '0 3 * * *', branches: ['master'] }] }, (w) => { ${body('n')} })
  m.workflow('deploy', { triggers: [{ after: { workflow: 'build' } }] }, (w) => { ${body('d')} })
  m.workflow('audit', { triggers: [{ after: { workflow: 'build', status: 'completed' } }] }, (w) => { ${body('a')} })
  m.workflow('devices', { triggers: [{ deviceRegistered: true }] }, (w) => { ${body('r')} })
}
export async function quick(ctx: Stage) { return ctx.run.workflow }
export async function fail(ctx: Stage) { throw new Error('no') }
`,
    })
    await project('bystander', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('b', { on: 'linux', run: quick })
  m.workflow('follow', { triggers: [{ after: { workflow: 'build', status: 'completed' } }] }, (w) => { w.stage('f', { on: 'linux', run: quick }) })
}
export async function quick(ctx: Stage) {}
`,
    })
    const runs = (slug: string, workflow?: string): Json[] =>
      c.master.master!.runs({
        project: slug,
        ...(workflow == null ? {} : { workflow }),
      }) as Json[]
    const build = await finished(c, await request('timers'))
    assert.equal(build.status, 'succeeded')
    const deploy = await c.until(
      () => runs('timers', 'deploy')[0],
      30000,
      'deploy',
    )
    const audit = await c.until(
      () => runs('timers', 'audit')[0],
      30000,
      'audit',
    )
    assert.equal(deploy.trigger, 'after')
    assert.equal(deploy.requested_commit, build.commit_sha)
    assert.equal((await finished(c, deploy.id)).status, 'succeeded')
    await finished(c, audit.id)
    const failed = await finished(
      c,
      await request('timers', { params: { fail: true } }),
    )
    assert.equal(failed.status, 'failed')
    await c.until(
      () => runs('timers', 'audit').length === 2,
      30000,
      'second audit',
    )
    await sleep(500)
    assert.equal(runs('timers', 'deploy').length, 1)
    assert.equal(runs('bystander').length, 0)
    for (const run of runs('timers')) await finished(c, run.id)

    const scheduler = c.master.master!.scheduler
    ;(scheduler.options as { timeZone?: string }).timeZone =
      'America/Los_Angeles'
    const three = Date.UTC(2026, 9, 21, 10, 0, 0)
    scheduler.schedules(three)
    scheduler.schedules(three + 20000)
    scheduler.schedules(three + 60000)
    assert.equal(runs('timers', 'nightly').length, 1)
    assert.equal(runs('timers', 'nightly')[0].trigger, 'schedule')
    c.master.master!.projects.setRules(
      { role: 'admin', label: 'test' },
      'timers',
      [{ pattern: 'feature/**', mode: 'request' }],
    )
    scheduler.schedules(three + 86400000)
    assert.equal(runs('timers', 'nightly').length, 1, 'no rule, no schedule')
    c.master.master!.projects.setRules(
      { role: 'admin', label: 'test' },
      'timers',
      [{ pattern: 'master', mode: 'request' }],
    )
    const devices = scheduler.deviceRegistered()
    assert.deepEqual(
      devices.map((job) => [job.project, job.workflow]),
      [['timers', 'devices']],
    )
    await assert.rejects(
      scheduler.request(
        { role: 'tester', label: 'tester' },
        { project: 'timers' },
      ),
      /Not allowed for the tester role/,
    )
    for (const run of runs('timers')) await finished(c, run.id)
  })

  it('U7.19 runs one run per concurrency group, cancels the previous one when asked, and lets other groups run side by side', async () => {
    c.repo('fixtures/lanes')
    await project('lanes', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { ms: { type: 'number', default: 1500 } } }, () => {})
  m.stage('work', { on: 'linux', run: work })
  m.workflow('slow', { triggers: [{ request: true }], concurrency: { group: 'workflow' } }, (w) => { w.stage('work', { on: 'linux', run: work }) })
  m.workflow('replace', { triggers: [{ request: true }], params: { ms: { type: 'number', default: 10000 } }, concurrency: { group: 'workflow', cancelPrevious: true } }, (w) => { w.stage('work', { on: 'linux', run: work }) })
}
export async function work(ctx: Stage) { console.log('working'); await ctx.sleep(String(Math.max(1, Math.round(Number(ctx.run.params.ms ?? 1500) / 1000))) + 's') }
`,
    })
    c.repo('fixtures/lanes').commit({}, 'feature/lane')
    const first = await request('lanes', { workflow: 'slow' })
    const second = await request('lanes', { workflow: 'slow' })
    const [a, b] = [await finished(c, first), await finished(c, second)]
    assert.equal(b.status, 'succeeded')
    assert(b.started >= a.finished, 'the second waited for the first')
    const old = await request('lanes', { workflow: 'replace' })
    await running(old, 'work', 'working')
    const replacement = await request('lanes', {
      workflow: 'replace',
      params: { ms: 1000 },
    })
    const cancelled = await finished(c, old)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(stage(cancelled, 'work').status, 'cancelled')
    assert.equal((await finished(c, replacement)).status, 'succeeded')
    const main = await request('lanes', { params: { ms: 2000 } })
    const lane = await request('lanes', {
      branch: 'feature/lane',
      params: { ms: 2000 },
    })
    const [x, y] = [await finished(c, main), await finished(c, lane)]
    assert(
      x.started < y.finished && y.started < x.finished,
      `branches run side by side: ${JSON.stringify([x.started, x.finished, y.started, y.finished, x.stages, y.stages])}`,
    )
  })

  it('U7.20 times a whole run out and retries a stage only on the listed outcomes', async () => {
    await project('limits', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { failFast: false }, () => {})
  m.stage('flaky', { on: 'linux', retry: { attempts: 3, on: ['failed'] }, run: flaky })
  m.stage('never', { needs: [], on: 'linux', retry: { attempts: 3, on: ['timed_out'] }, run: never })
  m.workflow('stuck', { triggers: [{ request: true }], timeout: '2s' }, (w) => { w.stage('wait', { on: 'linux', run: wait }) })
}
export async function flaky(ctx: Stage) { if (ctx.stage.attempt < 3) throw new Error('try again'); return ctx.stage.attempt }
export async function never(ctx: Stage) { throw new Error('broken for good') }
export async function wait(ctx: Stage) { await ctx.sh('sleep 30') }
`,
    })
    const retried = await finished(c, await request('limits'))
    assert.equal(stage(retried, 'flaky').status, 'succeeded')
    assert.equal(stage(retried, 'flaky').attempt, 3)
    assert.equal(stage(retried, 'flaky').output, 3)
    assert.equal(stage(retried, 'never').status, 'failed')
    assert.equal(stage(retried, 'never').attempt, 1)
    assert.equal(retried.status, 'failed')
    const stuck = await finished(
      c,
      await request('limits', { workflow: 'stuck' }),
    )
    assert.equal(stuck.status, 'timed_out')
    assert.equal(stage(stuck, 'wait').status, 'cancelled')
  })

  it('U7.21 runs each post stage exactly when its condition holds', async () => {
    await project('posts', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { fail: { type: 'boolean', default: false }, slow: { type: 'boolean', default: false }, soft: { type: 'boolean', default: false } } }, () => {})
  m.stage('main', { on: 'linux', run: main })
  const post = { on: 'linux', run: note } as const
  m.post({ always: post, success: post, unstable: post, failure: post, aborted: post, fixed: post, regression: post })
}
export async function main(ctx: Stage) {
  if (ctx.run.params.slow === true) { console.log('slow'); await ctx.sleep('30s') }
  if (ctx.run.params.soft === true) ctx.unstable('soft')
  if (ctx.run.params.fail === true) throw new Error('main failed')
}
export async function note(ctx: Stage) { return ctx.stage.name }
`,
    })
    const ran = (run: Json): string[] =>
      run.stages
        .filter(
          (entry: Json) =>
            entry.name.startsWith('post/') && entry.status === 'succeeded',
        )
        .map((entry: Json) => entry.name.slice(5))
    const one = await finished(
      c,
      await request('posts', { params: { fail: true } }),
    )
    assert.equal(one.status, 'failed')
    assert.deepEqual(ran(one), ['always', 'failure'])
    const two = await finished(c, await request('posts'))
    assert.equal(two.status, 'succeeded')
    assert.deepEqual(ran(two), ['always', 'success', 'fixed'])
    const three = await finished(
      c,
      await request('posts', { params: { fail: true } }),
    )
    assert.deepEqual(ran(three), ['always', 'failure', 'regression'])
    const four = await finished(
      c,
      await request('posts', { params: { soft: true } }),
    )
    assert.equal(four.status, 'unstable')
    assert.deepEqual(ran(four), ['always', 'unstable'])
    const five = await request('posts', { params: { slow: true } })
    await running(five, 'main', 'slow')
    c.master.master!.scheduler.cancel(five)
    const aborted = await finished(c, five)
    assert.equal(aborted.status, 'cancelled')
    assert.deepEqual(ran(aborted), ['always', 'aborted'])
  })

  it('U7.22 lets only allowed roles approve, validates their parameters, and cancels on timeout or rejection', async () => {
    await project('gates', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { params: { quick: { type: 'boolean', default: false } } }, () => {})
  m.stage('build', { on: 'linux', run: quick })
  const ok = m.approval('ok', { roles: ['manager'], params: { notes: { type: 'text' } }, ...(m.params.quick === true ? { timeout: '1s' } : {}) })
  m.stage('upload', { needs: [ok], on: 'linux', run: upload })
}
export async function quick(ctx: Stage) {}
export async function upload(ctx: Stage) { return { notes: ctx.run.params.notes, output: await ctx.output('ok') } }
`,
    })
    const scheduler = c.master.master!.scheduler
    const id = await request('gates')
    await c.until(
      () => stageRow(id, 'ok')?.status === 'awaiting_approval',
      30000,
      'approval',
    )
    assert.throws(
      () =>
        scheduler.approve({ role: 'developer', label: 'dev' }, id, 'ok', {
          approve: true,
        }),
      /Only manager may decide/,
    )
    assert.throws(
      () =>
        scheduler.approve({ role: 'tester', label: 'tester' }, id, 'ok', {
          approve: true,
        }),
      /Only manager/,
    )
    assert.throws(
      () =>
        scheduler.approve({ role: 'manager', label: 'mgr' }, id, 'ok', {
          approve: true,
        }),
      /notes is required/,
    )
    scheduler.approve({ role: 'manager', label: 'mgr' }, id, 'ok', {
      approve: true,
      params: { notes: 'ship it' },
    })
    const approved = await finished(c, id)
    assert.equal(approved.status, 'succeeded')
    assert.deepEqual(stage(approved, 'upload').output, {
      notes: 'ship it',
      output: { approver: 'mgr', params: { notes: 'ship it' } },
    })
    assert.equal(stage(approved, 'ok').approval.decision.approver, 'mgr')
    assert.throws(
      () =>
        scheduler.approve({ role: 'manager', label: 'mgr' }, id, 'ok', {
          approve: true,
        }),
      /No approval is waiting/,
    )
    const timed = await finished(
      c,
      await request('gates', { params: { quick: true } }),
    )
    assert.equal(timed.status, 'cancelled')
    assert.equal(stage(timed, 'ok').status, 'cancelled')
    assert.equal(stage(timed, 'upload').status, 'cancelled')
    const rejected = await request('gates')
    await c.until(
      () => stageRow(rejected, 'ok')?.status === 'awaiting_approval',
      30000,
      'approval',
    )
    scheduler.approve({ role: 'admin', label: 'boss' }, rejected, 'ok', {
      approve: false,
    })
    const no = await finished(c, rejected)
    assert.equal(no.status, 'cancelled')
    assert.match(stage(no, 'ok').reason, /Rejected by boss/)
  })

  it('U7.23 removes runs and stashes beyond keep in the hourly cleanup, but not a run being restarted', async () => {
    await project('kept', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { keep: { runs: 1 } }, () => {})
  m.stage('one', { on: 'linux', run: quick })
  m.workflow('stashy', { triggers: [{ request: true }], keep: { stashes: 1 }, params: { wait: { type: 'boolean', default: false } } }, (w) => {
    w.stage('make', { on: 'linux', run: make })
    w.stage('use', { on: 'linux', run: use })
  })
}
export async function quick(ctx: Stage) {}
export async function make(ctx: Stage) { await ctx.fs.write('s.txt', 's'); await ctx.stash('s', 's.txt') }
export async function use(ctx: Stage) { await ctx.unstash('s'); console.log('using'); await ctx.sleep('2s') }
`,
    })
    const retention = c.master.master!.retention
    const older = await finished(c, await request('kept'))
    const newer = await finished(c, await request('kept'))
    const stashOld = await finished(
      c,
      await request('kept', { workflow: 'stashy' }),
    )
    const stashNew = await finished(
      c,
      await request('kept', { workflow: 'stashy' }),
    )
    const restarted = await c.api(
      'POST',
      `/api/v2/runs/${stashOld.id}/restart`,
      { stage: 'use' },
    )
    assert.equal(restarted.status, 201)
    await running(restarted.json.id, 'use', 'using')
    retention.cleanup()
    assert.equal(c.master.master!.run(older.id), undefined)
    assert.notEqual(c.master.master!.run(newer.id), undefined)
    assert.deepEqual(
      c.master.master!.stashes.list(stashOld.id).map((entry) => entry.name),
      ['s'],
      'a run being restarted keeps its stashes',
    )
    await finished(c, restarted.json.id)
    retention.cleanup()
    assert.deepEqual(c.master.master!.stashes.list(stashOld.id), [])
    assert.deepEqual(c.master.master!.stashes.list(stashNew.id), [])
    assert.deepEqual(
      c.master
        .master!.stashes.list(restarted.json.id)
        .map((entry) => entry.name),
      ['s'],
    )
    const cli = await c.api('GET', '/api/v2/runs?project=kept&workflow=build')
    assert.deepEqual(
      cli.json.map((run: Json) => run.id),
      [newer.id],
    )
  })

  it('U7.24 lists, filters and acts on runs through /api/v2/runs, refusing bad parameters with 400', async () => {
    const list = await c.api('GET', '/api/v2/runs?project=posts&status=failed')
    assert.equal(list.status, 200)
    assert(
      list.json.length >= 2 &&
        list.json.every(
          (run: Json) => run.status === 'failed' && run.project === 'posts',
        ),
    )
    assert(list.json[0].created >= list.json[1].created, 'newest first')
    const bad = await c.api('POST', '/api/v2/runs', {
      project: 'posts',
      params: { fail: 'yes' },
    })
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /fail must be true or false/)
    const unknown = await c.api('POST', '/api/v2/runs', {
      project: 'posts',
      params: { nope: 1 },
    })
    assert.equal(unknown.status, 400)
    assert.equal(
      (
        await c.api('POST', '/api/v2/runs', {
          project: 'posts',
          branch: 'nowhere',
        })
      ).status,
      400,
    )
    assert.equal(
      (await c.api('POST', '/api/v2/runs', { project: 'ghost' })).status,
      400,
    )
    const slow = await c.api('POST', '/api/v2/runs', {
      project: 'posts',
      params: { slow: true },
    })
    assert.equal(slow.status, 202)
    await running(slow.json.id, 'main', 'slow')
    assert.deepEqual(
      (await c.api('POST', `/api/v2/runs/${slow.json.id}/cancel`)).json,
      { cancelled: true },
    )
    assert.equal((await finished(c, slow.json.id)).status, 'cancelled')
    assert.equal((await c.api('GET', '/api/v2/runs/nope')).status, 404)
    const logs = await c.api('GET', `/api/v2/runs/${slow.json.id}/logs`)
    assert.match(logs.text, /slow/)
    const tester = c.master.master!.keys.create(
      { role: 'admin', label: 'test' },
      { role: 'tester', name: 'tester' },
    )
    assert.equal(
      (await c.api('GET', '/api/v2/runs', undefined, tester.token)).status,
      403,
    )
    assert.equal(
      (
        await c.api(
          'GET',
          `/api/jobs/${slow.json.id}/logs`,
          undefined,
          tester.token,
        )
      ).status,
      403,
    )
    assert.equal(
      (await c.api('POST', '/api/v2/runs/nope/approve', {})).status,
      404,
    )
    // A new commit that adds a parameter accepts it at once.
    const posts = c.repo('fixtures/posts')
    posts.commit({
      'Masonfile.ts': readFileSync(
        path.join(posts.work, 'Masonfile.ts'),
        'utf8',
      ).replace(
        "soft: { type: 'boolean', default: false }",
        "soft: { type: 'boolean', default: false }, extra: { type: 'boolean', default: false }",
      ),
    })
    const added = await c.api('POST', '/api/v2/runs', {
      project: 'posts',
      params: { extra: true },
    })
    assert.equal(added.status, 202, added.text)
    assert.equal((await finished(c, added.json.id)).status, 'succeeded')
    const again = await c.api('POST', '/api/v2/runs', {
      project: 'posts',
      params: { extra: 'no' },
    })
    assert.equal(again.status, 400, "the new commit's graph is known now")
  })

  it('U7.25 sets the run description through the master and looks up outputs of stages that finished later, waiting while the link is down', async () => {
    await project('outputs', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('later', { on: 'linux', run: later })
  m.stage('waiter', { needs: [], on: 'mac', run: waiter })
}
export async function later(ctx: Stage) { ctx.describe('z'.repeat(300)); await ctx.sleep('3s'); return 'late' }
export async function waiter(ctx: Stage) {
  console.log('asking')
  const value = await ctx.output('later')
  let ghost = ''
  try { await ctx.output('ghost') } catch (error) { ghost = (error as Error).message }
  ctx.describe('Final words')
  return { value, ghost }
}
`,
    })
    const id = await request('outputs')
    await running(id, 'waiter', 'asking')
    await c.drop('beta', 1500)
    const run = await finished(c, id)
    assert.equal(run.status, 'succeeded', JSON.stringify(run))
    assert.deepEqual(stage(run, 'waiter').output, {
      value: 'late',
      ghost: 'Unknown stage ghost',
    })
    assert.equal(run.description, 'Final words')
    const capped = await finished(c, await request('outputs'))
    assert(['Final words', 'z'.repeat(200)].includes(capped.description))
    assert(String(capped.description).length <= 200)
  })

  it('U6.7/U7.3 runs a script project as one build stage with every secret and file, as the builder did', async () => {
    const repo = c.repo('fixtures/script')
    repo.commit({
      'Masonfile.ts': `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const e = process.env
console.log('secret is', e.SCRIPT_SECRET)
writeFileSync(e.MASON_RESULT_FILE!, JSON.stringify({
  app: e.MASON_APP, branch: e.MASON_BRANCH, job: e.MASON_JOB_ID, platforms: e.MASON_PLATFORMS,
  plain: e.PLAIN, secret: (e.SCRIPT_SECRET ?? '').length, file: readFileSync(e.CONFIG_FILE!, 'utf8'),
  injected: existsSync('config/app.json'), commit: e.MASON_COMMIT?.length,
  added: existsSync('added.json') && readFileSync(e.ADDED_FILE!, 'utf8'),
}))
if (e.MASON_BRANCH === 'feature/fail') process.exit(3)
`,
    })
    repo.commit({}, 'feature/fail')
    c.master.master!.saveProject({ role: 'admin', label: 'test' }, 'script', {
      repository: repo.url,
      format: 'script',
      script: { platforms: ['ios', 'android'], on: 'linux' },
      rules: [
        { pattern: 'master', mode: 'request' },
        { pattern: 'feature/**', mode: 'request' },
      ],
    })
    seedLegacySecrets(c.master.master!.database.db, 'script', {
      env: [
        { name: 'PLAIN', value: 'visible', secret: false },
        { name: 'SCRIPT_SECRET', value: 'shh-secret-value', secret: true },
      ],
      files: [
        {
          destination: 'config/app.json',
          contents: Buffer.from('{"k":1}').toString('base64'),
          env: 'CONFIG_FILE',
        },
      ],
    })
    // A file added on the Secrets tab has no separate destination: it is injected at its name.
    seedSecret(c.master.master!.database.db, 'script', {
      name: 'added.json',
      kind: 'file',
      contents: Buffer.from('{"a":2}').toString('base64'),
      pathEnv: 'ADDED_FILE',
    })
    const created = await c.api('POST', '/api/jobs', {
      app: 'script',
      platforms: ['ios'],
    })
    const run = await finished(c, created.json.id)
    assert.equal(
      run.status,
      'succeeded',
      c.master.master!.scheduler.logs(run.id),
    )
    assert.deepEqual(stage(run, 'build').output, {
      app: 'script',
      branch: 'master',
      job: run.id,
      platforms: 'ios',
      plain: 'visible',
      secret: 16,
      file: '{"k":1}',
      injected: true,
      commit: 40,
      added: '{"a":2}',
    })
    assert.deepEqual(
      (await c.api('GET', `/api/jobs/${run.id}`)).json.result,
      stage(run, 'build').output,
    )
    assert.match(
      c.master.master!.scheduler.logs(run.id)!,
      /secret is \[redacted\]/,
    )
    const failed = await finished(
      c,
      (
        await c.api('POST', '/api/jobs', {
          app: 'script',
          branch: 'feature/fail',
        })
      ).json.id,
    )
    assert.equal(failed.status, 'failed')
    assert.equal(failed.exit_code, 3)
    assert.match(
      c.master.master!.scheduler.logs(failed.id)!,
      /Build execution did not complete successfully/,
    )
  })

  it('restores and saves caches, checks out another listed repository, tags locally, and stashes while the master is away', async () => {
    const other = c.repo('fixtures/other')
    other.commit({ 'README.md': 'the other repository' })
    await project(
      'extras',
      {
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('cached', { on: 'linux', cache: [{ key: 'deps', paths: ['deps'] }], run: cached })
  m.stage('extra', { on: 'linux', checkout: false, run: extra })
  m.stage('stasher', { on: 'mac', run: stasher })
  m.stage('reader', { on: 'linux', run: reader })
}
export async function cached(ctx: Stage) {
  let before = false
  try { before = (await ctx.fs.read('deps/a.txt')) === 'dep' } catch {}
  await ctx.fs.write('deps/a.txt', 'dep')
  await ctx.fs.write('manual/b.txt', 'manual')
  await ctx.cache.save('manual', ['manual'])
  const missing = await ctx.cache.restore('nothing-saved', ['x'])
  const restored = await ctx.cache.restore('manual', ['manual'])
  await ctx.git.tag('local-' + ctx.run.number)
  const tags = (await ctx.sh('git tag -l', { quiet: true })).stdout.trim()
  return { before, missing, restored, tags }
}
export async function extra(ctx: Stage) {
  await ctx.checkout({ repository: 'https://github.com/fixtures/other.git', path: 'other' })
  let refused = ''
  try { await ctx.checkout({ repository: 'https://github.com/fixtures/secret.git', path: 'secret' }) } catch (error) { refused = (error as Error).message }
  return { readme: await ctx.fs.read('other/README.md'), refused, empty: (await ctx.fs.glob('Masonfile.ts')).length }
}
export async function stasher(ctx: Stage) {
  console.log('stashing soon')
  await ctx.sleep('1s')
  await ctx.fs.write('late.txt', 'made while away')
  await ctx.stash('late', 'late.txt')
}
export async function reader(ctx: Stage) { await ctx.unstash('late'); return await ctx.fs.read('late.txt') }
`,
      },
      { repositories: [other.url] },
    )
    const first = await request('extras')
    await running(first, 'stasher', 'stashing soon')
    await c.drop('beta', 2500)
    const one = await finished(c, first)
    assert.equal(
      one.status,
      'succeeded',
      c.master.master!.scheduler.logs(first),
    )
    assert.deepEqual(stage(one, 'cached').output, {
      before: false,
      missing: false,
      restored: true,
      tags: 'local-1',
    })
    assert.deepEqual(stage(one, 'extra').output, {
      readme: 'the other repository',
      refused: 'That repository is not one this project lists',
      empty: 0,
    })
    assert.equal(stage(one, 'reader').output, 'made while away')
    const two = await finished(c, await request('extras'))
    assert.equal(
      stage(two, 'cached').output.before,
      true,
      'the cache was restored before the stage',
    )
  })

  it('U7.28 a stage with no checkout runs the Masonfile the master sends, or a shallow copy when it imports other files', async () => {
    await project('bare', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
import { join } from 'node:path'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('sign', { on: 'linux', checkout: false, run: sign })
}
// A comment that mentions import './nothing.ts' loads nothing.
export async function sign(ctx: Stage) {
  return { files: await ctx.fs.glob('**'), joined: join('a', 'b') }
}
`,
      'big.bin': 'not for the signer',
    })
    const bare = await finished(c, await request('bare'))
    assert.equal(
      bare.status,
      'succeeded',
      c.master.master!.scheduler.logs(bare.id),
    )
    assert.deepEqual(stage(bare, 'sign').output, { files: [], joined: 'a/b' })
    const bareLog = c.master.master!.scheduler.logs(bare.id)!
    assert.match(
      bareLog,
      /Running Masonfile\.ts from the master, with no checkout/,
    )
    assert.doesNotMatch(
      bareLog.split('── Stage sign')[1] ?? '',
      /Fetching [0-9a-f]{40} from the master/,
    )
    await project('helped', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
import { greet } from './helper.ts'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('sign', { on: 'linux', checkout: false, run: sign })
}
export async function sign(ctx: Stage) {
  return { greeting: greet(), files: await ctx.fs.glob('**') }
}
`,
      'helper.ts': `export function greet(): string { return 'hello' }\n`,
    })
    c.repo('fixtures/helped').commit({ 'later.txt': 'a second commit' })
    const helped = await finished(c, await request('helped'))
    assert.equal(
      helped.status,
      'succeeded',
      c.master.master!.scheduler.logs(helped.id),
    )
    assert.deepEqual(stage(helped, 'sign').output, {
      greeting: 'hello',
      files: [],
    })
    assert.match(
      c.master.master!.scheduler.logs(helped.id)!,
      /Masonfile\.ts imports \.\/helper\.ts: fetching the pinned commit alone/,
    )
    // Only the pinned commit, without its history.
    const worker = stageRow(helped.id, 'sign').worker as string
    const name = [...['alpha', 'beta']].find(
      (entry) => c.fingerprint(entry) === worker,
    )!
    const sources = path.join(c.workers.get(name)!.dir, 'sources')
    const copy = path.join(sources, readdirSync(sources)[0]!, 'helped')
    assert.equal(
      execFileSync(
        'git',
        ['-C', copy, 'rev-parse', '--is-shallow-repository'],
        {
          encoding: 'utf8',
        },
      ).trim(),
      'true',
    )
  })

  it('U7.29 resumes an unstash where it got to after a link drop, starts again with an older master, and asks for the Masonfile again', async () => {
    await project('resume', { 'Masonfile.ts': resumeMasonfile })
    let dropped: Promise<void> | undefined
    const slow = slowStashes(c, () => {
      dropped = c.drop('beta', 300)
    })
    try {
      const run = await finished(c, await request('resume'), 90000)
      await dropped
      const log = c.master.master!.scheduler.logs(run.id)!
      assert.equal(run.status, 'succeeded', log)
      assert.equal(stage(run, 'use').attempt, 1)
      assert.equal(stage(run, 'use').output, stage(run, 'make').output)
      assert.match(
        log,
        /The link to the master dropped while unstashing big at \d+ of \d+ bytes; resuming once it is back/,
      )
      // The second read starts where the first got to.
      assert.equal(slow.offsets.length, 2)
      assert.equal(slow.offsets[0], 0)
      assert(slow.offsets[1]! > 0, String(slow.offsets[1]))
    } finally {
      slow.restore()
    }

    // A master that predates stash.stat sends the whole stash again.
    const scheduler = c.master.master!.scheduler
    const methods = scheduler.methods.bind(scheduler)
    scheduler.methods = (): ReturnType<typeof methods> => {
      const table = methods()
      const get = table.streams!['stash.get']!
      return {
        ...table,
        requests: Object.fromEntries(
          Object.entries(table.requests!).filter(
            ([name]) => name !== 'stash.stat',
          ),
        ),
        streams: {
          ...table.streams,
          'stash.get': async (stream, params, link): Promise<void> => {
            await get(stream, { ...(params as Json), offset: undefined }, link)
          },
        },
      }
    }
    let again: Promise<void> | undefined
    const older = slowStashes(c, () => {
      again = c.drop('beta', 300)
    })
    try {
      await c.drop('beta', 0)
      const run = await finished(c, await request('resume'), 90000)
      await again
      const log = c.master.master!.scheduler.logs(run.id)!
      assert.equal(run.status, 'succeeded', log)
      assert.equal(stage(run, 'use').output, stage(run, 'make').output)
      assert.match(
        log,
        /The link to the master dropped while unstashing big; starting it again once it is back/,
      )
      assert.deepEqual(older.offsets, [0, 0])
    } finally {
      older.restore()
      scheduler.methods = methods
      await c.drop('beta', 0)
    }

    // The Masonfile of a stage with no checkout is asked for again after a drop.
    await project('bare-again', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('sign', { on: 'linux', checkout: false, run: sign })
}
export async function sign(ctx: Stage) { return 'signed' }
`,
    })
    const mirrors = c.master.master!.mirrors
    const show = mirrors.show.bind(mirrors)
    let asked = 0
    let relinked: Promise<void> | undefined
    mirrors.show = async (slug, ...rest): ReturnType<typeof show> => {
      if (slug === 'bare-again' && asked++ === 0) {
        relinked = c.drop('alpha', 300)
        await c.until(
          () => c.master.master!.registry.link(c.fingerprint('alpha')) == null,
          5000,
        )
      }
      return await show(slug, ...rest)
    }
    try {
      const run = await finished(c, await request('bare-again'), 90000)
      await relinked
      const log = c.master.master!.scheduler.logs(run.id)!
      assert.equal(run.status, 'succeeded', log)
      assert.equal(stage(run, 'sign').output, 'signed')
      assert.match(
        log,
        /The master is unreachable; waiting to fetch the Masonfile\n[^]*Running Masonfile\.ts from the master, with no checkout/,
      )
      assert.equal(asked, 2)
    } finally {
      mirrors.show = show
    }
  })

  it('U7.29 fetches a stash once for two stages of a run on one node, reads it again once when it does not match, and hashes each stash once', async () => {
    await project('twice', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('make', { on: 'mac', run: make })
  m.parallel('both', { one: { on: 'linux', run: use }, two: { on: 'linux', run: use } })
}
const digest = (ctx: Stage) => createHash('sha256').update(readFileSync(join(ctx.workspace, 'big.bin'))).digest('hex')
export async function make(ctx: Stage) {
  await ctx.fs.write('big.bin', randomBytes(4 * 1024 * 1024))
  await ctx.stash('big', 'big.bin')
  return digest(ctx)
}
export async function use(ctx: Stage) {
  await ctx.unstash('big')
  return digest(ctx)
}
`,
    })
    const stashes = c.master.master!.stashes
    const hashed = stashes.hashed
    // Slow enough that both stages ask while the first read is under way.
    const slow = slowStashes(c, undefined, { chunkMs: 30 })
    let id: string
    try {
      const run = await finished(c, await request('twice'), 90000)
      id = run.id
      const log = c.master.master!.scheduler.logs(run.id)!
      assert.equal(run.status, 'succeeded', log)
      assert.equal(stage(run, 'both/one').output, stage(run, 'make').output)
      assert.equal(stage(run, 'both/two').output, stage(run, 'make').output)
      assert.deepEqual(slow.offsets, [0])
    } finally {
      slow.restore()
    }
    // Hashed as it arrived; a changed file is read once for asks at once.
    assert.equal(stashes.hashed, hashed)
    const file = path.join(stashes.root, id, 'big.tar')
    utimesSync(file, new Date(), new Date(Date.now() + 5000))
    const [a, b] = await Promise.all([
      stashes.stat(id, 'big'),
      stashes.stat(id, 'big'),
    ])
    assert.deepEqual(a, b)
    assert.equal(stashes.hashed, hashed + 1)

    // A stash that does not match is read once more from the start.
    await project('resume', { 'Masonfile.ts': resumeMasonfile })
    const once = slowStashes(c, undefined, { corrupt: 1 })
    try {
      const run = await finished(c, await request('resume'), 90000)
      const log = c.master.master!.scheduler.logs(run.id)!
      assert.equal(run.status, 'succeeded', log)
      assert.equal(stage(run, 'use').output, stage(run, 'make').output)
      assert.match(
        log,
        /Stash big does not match the master's copy \(\d+ of \d+ bytes\); reading it again/,
      )
      assert.deepEqual(once.offsets, [0, 0])
    } finally {
      once.restore()
    }
    // Twice, and the stage fails.
    const always = slowStashes(c, undefined, { corrupt: 2 })
    try {
      const run = await finished(c, await request('resume'), 90000)
      assert.equal(run.status, 'failed')
      assert.match(
        stage(run, 'use').reason,
        /Stash big does not match the master's copy/,
      )
      assert.deepEqual(always.offsets, [0, 0])
    } finally {
      always.restore()
    }
  })

  it('answers the runs, nodes and recover commands', async () => {
    interface RunRow {
      project: string
      workflow: string
      number: number
      branch: string
      status: string
    }
    const failed = (await controlRequest(c.master.dir, 'runs.list', {
      project: 'script',
      status: 'failed',
    })) as RunRow[]
    assert.ok(
      failed.some(
        (run) =>
          run.project === 'script' &&
          run.workflow === 'build' &&
          run.number === 2 &&
          run.branch === 'feature/fail' &&
          run.status === 'failed',
      ),
      JSON.stringify(failed),
    )
    assert.ok(failed.every((run) => run.status === 'failed'))
    const latest = (await controlRequest(c.master.dir, 'runs.list', {
      project: 'script',
      limit: '1',
    })) as RunRow[]
    assert.equal(latest.length, 1)
    assert.equal(latest[0]!.project, 'script')
    const removed = (await controlRequest(c.master.dir, 'runs.cleanup')) as {
      runs: number
      stashes: number
      graphs: number
    }
    for (const count of [removed.runs, removed.stashes, removed.graphs])
      assert.ok(Number.isInteger(count) && count >= 0, JSON.stringify(removed))
    interface NodeView {
      name: string
      type: string
      labels: string[]
      slots: number
      workspaceRoots: string[]
    }
    const set = (await controlRequest(c.master.dir, 'nodes.set', {
      node: 'alpha',
      // Labels are replaced: a node that runs setup keeps that label.
      value: { slots: 3, labels: ['fast', 'setup'], type: 'linux' },
    })) as NodeView
    assert.equal(set.name, 'alpha')
    assert.equal(set.type, 'linux')
    assert.deepEqual(set.labels, ['fast', 'setup'])
    assert.equal(set.slots, 3)
    const named = (await controlRequest(c.master.dir, 'nodes.set', {
      node: 'alpha',
      value: {
        slots: 2,
        labels: ['fast', 'setup'],
        name: 'alpha',
        workspaceRoots: ['/tmp/x'],
      },
    })) as NodeView
    assert.deepEqual(named.workspaceRoots, ['/tmp/x'])
    assert.equal(named.slots, 2)
    await assert.rejects(
      controlRequest(c.master.dir, 'nodes.set', { node: 'nobody', value: {} }),
      /No such node/,
    )
    // `runs` is the mason CLI's now; masond only points there.
    const errors: string[] = []
    const io = {
      out: () => undefined,
      err: (line: string) => errors.push(line),
    } as never
    assert.equal(
      await nodeMain(['runs', 'what', '--data', c.master.dir], io),
      1,
    )
    assert.deepEqual(errors, [
      '`runs` is a mason command now: run `mason runs …`',
    ])
    c.workers.get('alpha')!.worker!.journal.setQuarantine('stuck')
    assert.equal(
      await controlRequest(c.workers.get('alpha')!.dir, 'recover'),
      null,
    )
    assert.equal(
      c.workers.get('alpha')!.worker!.journal.quarantine(),
      undefined,
    )
  })

  it('U7.26 each stage gets the variant of the latest config it lists, else the default; a name with no variant for a stage refuses the graph', async () => {
    await project('configs', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('plain', { on: 'linux', secrets: ['API_TOKEN', 'config.json'], run: show })
  m.stage('develop', { on: 'linux', configs: ['develop'], secrets: ['API_TOKEN', 'config.json'], run: show })
  m.stage('maestro', { on: 'linux', configs: ['develop', 'maestro'], secrets: ['API_TOKEN', 'config.json'], run: show })
}
export async function show(ctx: Stage) {
  // Unmasked forms of the values, to see which variant arrived.
  const file = await ctx.writeSecretFile('config.json', '.')
  return {
    token: ctx.secret('API_TOKEN').split('').reverse().join(''),
    env: (await ctx.sh('printf %s "$API_TOKEN" | rev')).stdout.trim(),
    file: (await ctx.fs.read('config.json')).split('').reverse().join(''),
    written: file.endsWith('/config.json'),
  }
}
`,
    })
    const db = c.master.master!.database.db
    for (const [configs, value] of [
      ['', 'tok-default'],
      ['develop', 'tok-develop'],
      ['maestro,beta', 'tok-maestro'],
    ] as const)
      seedSecret(db, 'configs', {
        name: 'API_TOKEN',
        kind: 'value',
        configs,
        value,
      })
    seedSecret(db, 'configs', {
      name: 'config.json',
      kind: 'file',
      contents: Buffer.from('{"v":"default"}').toString('base64'),
    })
    const created = await c.api('POST', '/api/jobs', {
      app: 'configs',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const run = await finished(c, created.json.id)
    assert.equal(run.status, 'succeeded', JSON.stringify(run))
    const reversed = (text: string): string => text.split('').reverse().join('')
    for (const [name, token] of [
      ['plain', 'tok-default'],
      ['develop', 'tok-develop'],
      ['maestro', 'tok-maestro'],
    ] as const)
      assert.deepEqual(stage(run, name).output, {
        token: reversed(token),
        env: reversed(token),
        file: reversed('{"v":"default"}'),
        written: true,
      })
    // A graph stored before stages had configs (the run reuses it by commit): every stage gets the default.
    db.prepare(
      "UPDATE graphs SET graph=json_remove(json_remove(json_remove(graph,'$.workflows[0].stages[0].configs'),'$.workflows[0].stages[1].configs'),'$.workflows[0].stages[2].configs') WHERE project_id=(SELECT id FROM projects WHERE slug='configs')",
    ).run()
    const old = await finished(
      c,
      (await c.api('POST', '/api/jobs', { app: 'configs', branch: 'master' }))
        .json.id,
    )
    assert.equal(old.status, 'succeeded', JSON.stringify(old))
    assert.equal(stage(old, 'maestro').output.token, reversed('tok-default'))
    // Without a default, a stage whose configs have no variant cannot declare the name.
    db.prepare(
      "DELETE FROM project_secrets WHERE name='API_TOKEN' AND configs=''",
    ).run()
    const refused = await c.api('POST', '/api/jobs', {
      app: 'configs',
      branch: 'master',
    })
    const failed = await finished(c, refused.json.id)
    assert.equal(failed.status, 'failed')
    assert.match(
      JSON.stringify(failed),
      /Stage plain declares secret API_TOKEN, which has no variant for configs \(none\) and no default/,
    )
  })

  it('U7.27 a dead worker’s secret files are cleaned before the next checkout, so the stage sees the new commit’s tracked file', async () => {
    await project('recover', {
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('read', { on: 'linux', workspace: { path: 'recover', mode: 'clean' }, run: read })
}
export async function read(ctx: Stage) {
  return await ctx.fs.read('google-services.json')
}
`,
      'google-services.json': 'placeholder from the new commit',
    })
    // On every worker: a dead stage wrote over the tracked file, and its
    // manifest kept the earlier commit's copy.
    const manifests: string[] = []
    for (const node of c.workers.values()) {
      const root = path.join(node.dir, 'workspaces')
      mkdirSync(path.join(root, 'recover'), { recursive: true })
      const dir = path.join(realpathSync(root), 'recover')
      writeFileSync(path.join(dir, 'google-services.json'), 'secret')
      // Where the worker's stage directories are: tmp/stage-<key>.
      const { manifest, originals } = secretFilesPaths(
        dir,
        path.join(node.dir, 'tmp', 'stage-any'),
      )
      mkdirSync(originals, { recursive: true })
      writeFileSync(`${originals}/1`, 'placeholder from the old commit')
      writeFileSync(
        manifest,
        JSON.stringify([
          {
            target: path.join(dir, 'google-services.json'),
            original: `${originals}/1`,
            mode: 0o644,
          },
        ]),
      )
      manifests.push(manifest)
    }
    const created = await c.api('POST', '/api/jobs', {
      app: 'recover',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const run = await finished(c, created.json.id)
    assert.equal(run.status, 'succeeded', JSON.stringify(run))
    assert.equal(stage(run, 'read').output, 'placeholder from the new commit')
    assert(manifests.some((manifest) => !existsSync(manifest)))
    // A list recovery cannot read is dropped once the clean checkout has
    // reset the tree, so it does not block the checkout's secret files.
    for (const manifest of manifests) writeFileSync(manifest, 'not json')
    const again = await finished(
      c,
      (await c.api('POST', '/api/jobs', { app: 'recover', branch: 'master' }))
        .json.id,
    )
    assert.equal(again.status, 'succeeded', JSON.stringify(again))
    assert.match(
      c.master.master!.scheduler.logs(again.id)!,
      /Could not read the secret files an earlier stage left/,
    )
    assert(manifests.some((manifest) => !existsSync(manifest)))
  })

  it('U7.26 a stage recorded before stages had configs gets the default variants', () => {
    const variants = [
      { name: 'A', configs: [] as string[] },
      { name: 'A', configs: ['develop'] },
    ]
    assert.equal(
      stageConfigs({ name: 'old' } as unknown as GraphStage).length,
      0,
    )
    assert.deepEqual(
      stageConfigs({ configs: ['develop'] } as unknown as GraphStage),
      ['develop'],
    )
    assert.equal(
      resolveSecrets(variants, ['A'], stageConfigs({} as GraphStage)).get('A'),
      variants[0],
    )
  })
})

describe('A stage whose master does not come back', function () {
  this.timeout(120000)
  it('U7.29 fails the unstash with the link error once the grace period passes', async () => {
    const c = await cluster(root(), {
      workers: [
        { name: 'maker', type: 'linux' },
        {
          name: 'user',
          type: 'mac',
          setup: false,
          workerOptions: { reconnectGraceMs: 300 },
        },
      ],
    })
    let dropped: Promise<void> | undefined
    const slow = slowStashes(c, () => {
      dropped = c.drop('user', 2000)
    })
    try {
      const repo = c.repo('fixtures/resume')
      repo.commit({ 'Masonfile.ts': resumeMasonfile })
      c.master.master!.saveProject({ role: 'admin', label: 'test' }, 'resume', {
        repository: repo.url,
        rules: [{ pattern: 'master', mode: 'request' }],
      })
      const created = await c.api('POST', '/api/v2/runs', {
        project: 'resume',
      })
      const run = await finished(c, created.json.id, 90000)
      await dropped
      assert.equal(run.status, 'failed')
      assert.match(
        stage(run, 'use').reason,
        /Link closed: the master did not reconnect within 300 ms/,
      )
      assert.deepEqual(slow.offsets, [0])
    } finally {
      slow.restore()
      await c.close()
    }
  })
})

describe('A master with its own worker', function () {
  this.timeout(120000)

  it('keeps the master’s stashes when its own worker forgets a finished run', async () => {
    const c = await cluster(root(), { coWorker: true })
    try {
      const repo = c.repo('fixtures/own')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('make', { on: 'master', run: make })
}
export async function make(ctx: Stage) { await ctx.fs.write('a.txt', 'a'); await ctx.stash('a', 'a.txt') }
`,
      })
      c.master.master!.saveProject({ role: 'admin', label: 'test' }, 'own', {
        repository: repo.url,
        rules: [{ pattern: 'master', mode: 'request' }],
      })
      const created = await c.api('POST', '/api/v2/runs', { project: 'own' })
      const run = await finished(c, created.json.id)
      assert.equal(
        run.status,
        'succeeded',
        c.master.master!.scheduler.logs(run.id),
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(
        existsSync(path.join(c.master.dir, 'stashes', run.id, 'a.tar')),
        true,
      )
      assert.equal(c.master.master!.stashes.kept(run.id, ['make']), true)
      assert.equal(
        existsSync(path.join(c.master.dir, 'worker', 'stashes', run.id)),
        false,
      )
    } finally {
      await c.close()
    }
  })
})

describe('Placement walks the on list, entry by entry', () => {
  const serving = (reason: string): { reason: string; serving: true } => ({
    reason,
    serving: true,
  })

  it('U2.1 takes the free node of the earliest entry, not the first by name', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'aaa', os: 'macos' })
    h.worker({ name: 'zzz', os: 'linux' })
    const id = h.run([
      { name: 'build', on: [{ os: 'linux' }, { os: 'macos' }] },
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), { status: 'running', worker: 'zzz' })
    assert.deepEqual(
      h.sent.map((entry) => [entry.worker, entry.method]),
      [['zzz', 'stage.run']],
    )
  })

  it('U2.2 within one entry a node with nothing to install wins, then the lower load, then the first name', async () => {
    const jq = { system: { apt: ['jq'], runtimes: [] } as never }
    const h = new SchedulerHarness()
    h.worker({ name: 'aaa', slots: 2, inventory: jq })
    h.worker({ name: 'bbb', slots: 2, inventory: jq })
    h.occupy('aaa')
    const first = h.run([
      { name: 'build', on: 'linux', tools: { apt: ['jq'] } },
    ])
    await h.pass()
    assert.deepEqual(h.row(first, 'build'), {
      status: 'running',
      worker: 'bbb',
    })
    // Both now carry one stage: the first by name takes the next.
    const second = h.run([{ name: 'build', on: 'linux' }])
    await h.pass()
    assert.deepEqual(h.row(second, 'build'), {
      status: 'running',
      worker: 'aaa',
    })
    // A node that has jq comes before one that must install it, whatever
    // their names and loads.
    const ready = new SchedulerHarness()
    ready.worker({ name: 'ccc', slots: 2, inventory: jq })
    ready.worker({ name: 'abc', slots: 2 })
    ready.occupy('ccc')
    const id = ready.run([
      { name: 'build', on: 'linux', tools: { apt: ['jq'] } },
    ])
    await ready.pass()
    assert.deepEqual(ready.row(id, 'build'), {
      status: 'running',
      worker: 'ccc',
    })
    assert.deepEqual(
      ready.sent.map((entry) => [entry.worker, entry.method]),
      [['ccc', 'stage.run']],
    )
    // With none that has it, one that must install it takes the stage.
    const install = new SchedulerHarness()
    install.worker({ name: 'ccc' })
    install.worker({ name: 'abc' })
    const other = install.run([
      { name: 'build', on: 'linux', tools: { apt: ['jq'] } },
    ])
    await install.pass()
    assert.deepEqual(install.row(other, 'build'), {
      status: 'preparing',
      worker: 'abc',
    })
    assert.deepEqual(
      install.sent.map((entry) => [entry.worker, entry.method, entry.params]),
      [['abc', 'tools.install', { tool: 'apt', packages: ['jq'] }]],
    )
  })

  const twoPools = (): {
    u: UnitPools
    h: SchedulerHarness
  } => {
    const u = unitPools([
      { name: 'one', type: 'one', provider: 'proxmox' },
      { name: 'two', type: 'two', provider: 'proxmox' },
    ])
    const h = new SchedulerHarness({
      cloud: {
        demand: (entry, start, owner): PoolAnswer | undefined =>
          u.pools.demand(entry, start, owner),
        starting: (entry, owner): boolean => u.pools.starting(entry, owner),
        makesMacs: (entry): boolean | undefined => u.pools.makesMacs(entry),
        draining: (): boolean => false,
      },
    })
    return { u, h }
  }

  it('U11 a worker held for its computer’s update takes no stage, though the pass saw it free', async () => {
    let held = true
    const h = new SchedulerHarness({ holds: (): boolean => held })
    h.worker({ name: 'w', os: 'linux' })
    const id = h.run([{ name: 'build', on: 'linux' }])
    await h.pass()
    assert.equal(h.row(id, 'build').status, 'queued')
    held = false
    await h.pass()
    assert.equal(h.row(id, 'build').status, 'running')
  })

  it('U2.10 a stage with a later entry’s machine starting starts none for an earlier entry', async () => {
    const { u, h } = twoPools()
    u.backOff('one', 'Backing off one')
    const id = h.run([{ name: 'build', on: ['one', 'two'] }])
    await h.pass()
    assert.deepEqual(u.created, ['two'])
    // two's machine is still being made when one's backoff ends.
    u.starting('two', `${id}/build`)
    ;(u.pools as unknown as { backoff: Map<string, unknown> }).backoff.delete(
      'one',
    )
    await h.pass()
    assert.deepEqual(u.created, ['two'])
    assert.deepEqual(h.row(id, 'build'), {
      status: 'queued',
      reason: 'Waiting for a two machine to start',
    })
    // Once it is made, one's pool may start a machine again.
    u.master.db
      .prepare("UPDATE cloud_machines SET state='ready' WHERE pool='two'")
      .run()
    await h.pass()
    assert.deepEqual(u.created, ['two', 'one'])
  })

  it('U2.10 a later entry’s machine starting for another stage does not stop an earlier entry starting one', async () => {
    const { u, h } = twoPools()
    // Another run's stage is having a two machine made.
    u.starting('two', '999/other')
    const id = h.run([{ name: 'build', on: ['one', 'two'] }])
    await h.pass()
    assert.deepEqual(u.created, ['one'])
    assert.deepEqual(h.row(id, 'build'), {
      status: 'queued',
      reason: 'Starting a one machine',
    })
    // So within one entry: a later pool making one for another stage.
    const within = unitPools([
      { name: 'pve-a', type: 'on-prem', provider: 'proxmox' },
      { name: 'pve-b', type: 'on-prem', provider: 'proxmox' },
    ])
    within.starting('pve-b', '999/other')
    assert.equal(within.pools.starting('on-prem', '1/build'), false)
    assert.equal(within.pools.starting('on-prem', '999/other'), true)
    const answer = within.pools.demand('on-prem', true, '1/build')
    assert.equal(answer?.pool, 'pve-a')
    assert.deepEqual(within.created, ['pve-a'])
    // Its own machine starting in pve-b: pve-a starts none.
    const own = unitPools([
      { name: 'pve-a', type: 'on-prem', provider: 'proxmox' },
      { name: 'pve-b', type: 'on-prem', provider: 'proxmox' },
    ])
    own.starting('pve-b', '1/build')
    assert.deepEqual(own.pools.demand('on-prem', true, '1/build'), {
      pool: 'pve-b',
      reason: 'Waiting for a pve-b machine to start',
      serving: true,
      skipped: [],
    })
    assert.deepEqual(own.created, [])
  })

  it('U2.3 waits on the first entry’s serving pool though a later entry has a free node', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'mac1', os: 'macos', type: 'mac' })
    h.worker({ name: 'linux1', os: 'linux', type: 'linux' })
    h.occupy('mac1')
    h.pools.mac = serving('Starting a mac machine')
    const id = h.run([
      { name: 'build', on: [{ type: 'mac' }, { type: 'linux' }] },
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), {
      status: 'queued',
      reason: 'Starting a mac machine',
    })
    assert.deepEqual(h.asked, ['mac'])
    // An unchanged reason is not written again.
    await h.pass()
    assert.deepEqual(h.asked, ['mac', 'mac'])
    assert.equal(h.row(id, 'build').reason, 'Starting a mac machine')
  })

  it('U2.4 passes a pool that cannot serve now to the next entry’s free node', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'mac1', os: 'macos', type: 'mac' })
    h.worker({ name: 'linux1', os: 'linux', type: 'linux' })
    h.occupy('mac1')
    h.pools.mac = {
      reason: 'The mac pool is backing off after provider errors',
      serving: false,
    }
    const id = h.run([
      { name: 'build', on: [{ type: 'mac' }, { type: 'linux' }] },
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), {
      status: 'running',
      worker: 'linux1',
    })
    assert.deepEqual(h.asked, ['mac'])
    // With no entry placing it, the first pool reason stands.
    const waiting = new SchedulerHarness()
    waiting.pools.mac = { reason: 'Backing off', serving: false }
    waiting.pools.linux = { reason: 'No installer', serving: false }
    const other = waiting.run([{ name: 'build', on: ['mac', 'linux'] }])
    await waiting.pass()
    assert.deepEqual(waiting.row(other, 'build'), {
      status: 'queued',
      reason: 'Backing off',
    })
    // An entry whose two pools refuse: the first pool's refusal, not the last's.
    const two = new SchedulerHarness()
    two.pools['on-prem'] = {
      pool: 'modelo',
      reason: 'The modelo pool is backing off',
      serving: false,
      skipped: [
        {
          pool: 'corona',
          reason: "The corona pool's VM host corona is offline",
        },
      ],
    }
    const refused = two.run([{ name: 'build', on: 'on-prem' }])
    await two.pass()
    assert.deepEqual(two.row(refused, 'build'), {
      status: 'queued',
      reason: "The corona pool's VM host corona is offline",
    })
  })

  it('U2.5 a node matching entries 0 and 2 is taken at entry 0', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'aaa', os: 'linux' })
    h.worker({ name: 'zzz', os: 'linux', labels: ['setup', 'fast'] })
    const on = [
      { labels: ['fast'] },
      { type: 'other' },
      { os: 'linux' as const },
    ]
    const id = h.run([{ name: 'build', on }])
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), { status: 'running', worker: 'zzz' })
    assert.deepEqual(h.asked, [])
    assert.ok(h.matches(on[0], 'zzz') && h.matches(on[2], 'zzz'))
    // The walk says which entry placed it.
    const free = (entry: unknown): string | undefined =>
      entry === on[0] || entry === on[2] ? 'zzz' : undefined
    assert.deepEqual(walkOn(h.stage({ name: 'build', on }), { free }), {
      worker: 'zzz',
      entry: 0,
    })
  })

  it('U2.6 string entries, master and no on behave as before', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'bbb', os: 'linux', type: 'linux' })
    h.worker({ name: 'aaa', os: 'linux', type: 'builder', slots: 2 })
    h.worker({ name: 'own', os: 'linux', type: 'linux', host: IN_PROCESS })
    const id = h.run([
      { name: 'typed', on: 'builder' },
      { name: 'listed', on: ['gone', 'linux'] },
      { name: 'master', on: 'master' },
      { name: 'any' },
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'typed'), { status: 'running', worker: 'aaa' })
    // `gone` has no node and no pool: the next entry's first free node by name.
    assert.deepEqual(h.row(id, 'listed'), { status: 'running', worker: 'bbb' })
    assert.deepEqual(h.row(id, 'master'), { status: 'running', worker: 'own' })
    // No `on`: the least loaded of any node, then by name; aaa has a slot left.
    assert.deepEqual(h.row(id, 'any'), { status: 'running', worker: 'aaa' })
    assert.deepEqual(h.asked, ['gone'])
    assert.equal(h.matches(undefined, 'bbb'), true)
    assert.equal(h.matches('master', 'bbb'), false)
    // A disabled worker and a VM host match no entry, not even none.
    const off = new SchedulerHarness()
    off.worker({ name: 'zero', slots: 0 })
    off.worker({ name: 'host', inventory: { stages: false } })
    assert.equal(off.matches(undefined, 'zero'), false)
    assert.equal(off.matches('linux', 'host'), false)
    // With no cloud, nothing is asked and the stage waits without a reason.
    const none = new SchedulerHarness({ cloud: false })
    const waiting = none.run([{ name: 'build', on: 'linux' }])
    await none.pass()
    assert.deepEqual(none.row(waiting, 'build'), { status: 'queued' })
  })

  it('U2.7 a stage needing Xcode never asks a pool for a non-macOS entry', async () => {
    const h = new SchedulerHarness()
    h.pools['linux-x86'] = serving('Starting a linux machine')
    h.pools.other = serving('Starting another machine')
    h.pools['macos-arm64'] = serving('Starting a mac machine')
    h.macs['linux-x86'] = false
    h.macs['macos-arm64'] = true
    const id = h.run([
      {
        name: 'pods',
        on: ['linux-x86', { os: 'linux', type: 'other' }, 'macos-arm64'],
        tools: { cocoapods: '1.16.2' },
      },
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'pods'), {
      status: 'queued',
      reason: 'Starting a mac machine',
    })
    assert.deepEqual(h.asked, ['macos-arm64'])
  })

  it('U2.8 xcodeUnplaceable and neverLaunches answer as before for a mixed list; setup picks as before', async () => {
    const on = [{ os: 'linux' as const }, { os: 'macos' as const }]
    const xcode = {
      version: '16.0',
      build: '16A242d',
      path: '/Applications/Xcode-16.0.app',
      beta: false,
    }
    // Every matching Mac has the Xcode, but it does not launch there.
    const broken = new SchedulerHarness()
    broken.worker({ name: 'linux1' })
    broken.worker({
      name: 'mac1',
      os: 'macos',
      inventory: {
        xcodes: [{ ...xcode, launches: false, launchError: 'it crashed' }],
      },
    })
    const a = broken.run([{ name: 'ios', on, tools: { xcode: '16.0' } }])
    await broken.pass()
    assert.deepEqual(broken.row(a, 'ios'), {
      status: 'failed',
      reason: 'Xcode 16.0 does not launch on mac1 (macOS 15.5): it crashed',
    })
    assert.deepEqual(broken.asked, [])
    // A Mac without it, and none to install: it fails, naming the spec.
    const missing = new SchedulerHarness()
    missing.worker({ name: 'linux1' })
    missing.worker({ name: 'mac1', os: 'macos' })
    const b = missing.run([{ name: 'ios', on, tools: { xcode: '16.0' } }])
    await missing.pass()
    assert.deepEqual(missing.row(b, 'ios'), {
      status: 'failed',
      reason:
        'No connected macOS node for this stage has or can install an Xcode matching 16.0',
    })
    // No Mac connected: it waits for one.
    const waiting = new SchedulerHarness()
    waiting.worker({ name: 'linux1' })
    const c = waiting.run([{ name: 'ios', on, tools: { xcode: '16.0' } }])
    await waiting.pass()
    assert.deepEqual(waiting.row(c, 'ios'), { status: 'queued' })
    // A busy Mac that has it: it waits for that Mac, which then takes it.
    const busy = new SchedulerHarness()
    busy.worker({ name: 'linux1' })
    busy.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    busy.occupy('mac1')
    const d = busy.run([{ name: 'ios', on, tools: { xcode: '16.0' } }])
    await busy.pass()
    assert.deepEqual(busy.row(d, 'ios'), { status: 'queued' })
    busy.db
      .prepare("UPDATE job_stages SET status='succeeded' WHERE job_id='run-1'")
      .run()
    await busy.pass()
    assert.deepEqual(busy.row(d, 'ios'), { status: 'running', worker: 'mac1' })
    // Setup: the least loaded node labelled setup, then by name.
    const setup = new SchedulerHarness()
    setup.worker({ name: 'aaa', labels: [] })
    setup.worker({ name: 'bbb', slots: 2 })
    setup.worker({ name: 'ccc', slots: 2 })
    setup.occupy('bbb')
    const e = setup.setupRun()
    for (let i = 0; i < 5 && setup.sent.length === 0; i++)
      await setup.scheduler.settle()
    assert.deepEqual(setup.row(e, '@setup'), {
      status: 'running',
      worker: 'ccc',
    })
    assert.deepEqual(
      setup.sent.map((entry) => [entry.worker, entry.method]),
      [['ccc', 'setup.run']],
    )
  })

  it('U3.8 with two pools of one type, the entry waits on the one that serves and passes to the next entry when neither can', async () => {
    const onPrem = (): UnitPools =>
      unitPools([
        {
          name: 'tart-mac',
          type: 'on-prem',
          provider: 'tart',
          image: 'macos-tahoe-base',
        },
        { name: 'pve-a', type: 'on-prem', provider: 'proxmox' },
        { name: 'pve-b', type: 'on-prem', provider: 'proxmox' },
      ])
    const harness = (u: UnitPools): SchedulerHarness => {
      const h = new SchedulerHarness({
        cloud: {
          demand: (entry): PoolAnswer | undefined => u.pools.demand(entry),
          makesMacs: (entry): boolean | undefined => u.pools.makesMacs(entry),
          draining: (): boolean => false,
        },
      })
      h.worker({ name: 'pve1', os: 'linux', type: 'on-prem' })
      h.worker({ name: 'bern', os: 'linux', type: 'cloud' })
      h.occupy('pve1')
      return h
    }
    const on = [
      { type: 'on-prem', os: 'linux' as const, arch: 'x64' as const },
      { type: 'cloud' },
    ]
    // U2.3: pve-a backs off, pve-b starts one, and the stage waits on it
    // though the next entry has a free node.
    const serving = onPrem()
    serving.backOff('pve-a', 'Backing off pve-a')
    const h = harness(serving)
    const id = h.run([{ name: 'build', on }])
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), {
      status: 'queued',
      reason: 'Starting a pve-b machine',
    })
    assert.deepEqual(serving.created, ['pve-b'])
    // U2.4: neither can serve now, so the next entry's free node takes it.
    const neither = onPrem()
    neither.backOff('pve-a', 'Backing off pve-a')
    neither.backOff('pve-b', 'Backing off pve-b')
    const passed = harness(neither)
    const other = passed.run([{ name: 'build', on }])
    await passed.pass()
    assert.deepEqual(passed.row(other, 'build'), {
      status: 'running',
      worker: 'bern',
    })
    assert.deepEqual(neither.created, [])
    // A stage needing Xcode asks only the type's Mac pool.
    const mac = onPrem()
    const xcode = harness(mac)
    const signed = xcode.run([
      { name: 'pods', on: 'on-prem', tools: { cocoapods: '1.16.2' } },
    ])
    await xcode.pass()
    assert.equal(
      xcode.row(signed, 'pods').reason,
      'Starting a tart-mac machine',
    )
    assert.deepEqual(mac.created, ['tart-mac'])
  })

  it('U2 a tester pool’s machine without builder runs a setup and no stage; a permanent node with its labels runs both', async () => {
    const asked: string[] = []
    const h = new SchedulerHarness({
      cloud: {
        demand: (): undefined => undefined,
        draining: (): boolean => false,
        testsOnly: (fingerprint): boolean => {
          asked.push(fingerprint)
          return pool.has(fingerprint)
        },
      },
    })
    const pool = new Set<string>()
    const labels = ['tester', 'setup']
    h.worker({ name: 'tests', os: 'linux', labels })
    // Paired while its pool was labelled builder, which it no longer is.
    h.worker({ name: 'was-builds', os: 'linux', labels: ['builder', 'setup'] })
    pool.add('fp-tests').add('fp-was-builds')
    const ids = [
      h.run([{ name: 'any' }]),
      h.run([{ name: 'typed', on: 'linux' }]),
      h.run([{ name: 'labelled', on: { labels: ['setup'] } }]),
    ]
    await h.pass()
    const names = ['any', 'typed', 'labelled']
    assert.deepEqual(
      ids.map((id, i) => h.row(id, names[i]!).status),
      ['queued', 'queued', 'queued'],
    )
    // One pass asks once for each worker, however many stages wait.
    assert.deepEqual(asked.sort(), ['fp-tests', 'fp-was-builds'])
    pool.delete('fp-tests')
    await h.pass()
    assert.deepEqual(h.row(ids[0]!, 'any'), {
      status: 'running',
      worker: 'tests',
    })
  })

  it('U2.9 one pass reads each connected worker’s inventory once and the busy stages once, however many stages wait', async () => {
    const apt = Array.from({ length: 1500 }, (_, i) => `package-${i}`)
    const harness = (stages: number): SchedulerHarness => {
      const h = new SchedulerHarness()
      for (let i = 0; i < 12; i++)
        h.worker({
          name: `linux${i}`,
          inventory: { system: { apt, runtimes: [] } as never },
        })
      for (let i = 0; i < 6; i++)
        h.worker({
          name: `mac${i}`,
          os: 'macos',
          type: 'mac',
          inventory: {
            xcodes: [
              {
                version: '16.0',
                build: '16A242d',
                path: '/Applications/Xcode-16.0.app',
                beta: false,
              },
            ],
          },
        })
      h.worker({ name: 'win0', os: 'windows' })
      h.worker({ name: 'win1', os: 'windows' })
      // A disconnected worker's inventory is not read.
      h.worker({ name: 'gone', connected: false })
      for (const node of h.nodes) if (node.name !== 'gone') h.occupy(node.name)
      const lists = [
        [{ os: 'linux' as const }, 'mac'],
        ['linux', { type: 'gpu' }, { os: 'macos' as const }],
        [{ os: 'macos' as const, labels: ['signing'] }, 'linux'],
        [{ type: 'windows' }, { arch: 'arm64' as const }],
      ]
      for (let run = 0; run < stages / 10; run++)
        h.run(
          Array.from({ length: 10 }, (_, i) =>
            i === 0
              ? { name: 'ios', on: ['mac', 'linux'], tools: { xcode: '16.0' } }
              : { name: `s${i}`, on: lists[i % lists.length] },
          ),
        )
      h.pools.gpu = { reason: 'Backing off', serving: false }
      return h
    }
    const count = async (
      h: SchedulerHarness,
    ): Promise<{ inventories: number; busy: number }> => {
      const counts = { inventories: 0, busy: 0 }
      const prepare = h.db.prepare.bind(h.db)
      h.db.prepare = ((sql: string) => {
        if (/FROM worker_inventory/.test(sql)) counts.inventories += 1
        if (/job_stages/.test(sql) && /'running','preparing'/.test(sql))
          counts.busy += 1
        return prepare(sql)
      }) as typeof h.db.prepare
      await h.pass()
      h.db.prepare = prepare
      return counts
    }
    const fifty = harness(50)
    assert.deepEqual(await count(fifty), { inventories: 20, busy: 1 })
    const waiting = fifty.db
      .prepare(
        "SELECT status, COUNT(*) n FROM job_stages WHERE name NOT LIKE 'busy-%' GROUP BY status",
      )
      .all()
      .map((row) => [row.status, row.n])
    assert.deepEqual(waiting, [['queued', 50]])
    assert.deepEqual(await count(harness(100)), { inventories: 20, busy: 1 })
    // The busy query finds the connected workers' stages by job_stages_worker.
    const plan = fifty.db
      .prepare(`EXPLAIN QUERY PLAN ${busyStagesSql(20)}`)
      .all(...Array.from({ length: 20 }, (_, i) => `fp-w${i}`))
      .map((row) => String(row.detail))
    assert.ok(
      plan.every((detail) => !/SCAN (s|j|job_stages|jobs)\b/.test(detail)),
      plan.join('\n'),
    )
    assert.ok(
      plan.some((detail) =>
        /SEARCH s USING INDEX job_stages_worker \(worker=\? AND status=\?\)/.test(
          detail,
        ),
      ),
      plan.join('\n'),
    )
    // Every stage running: no inventory read and no busy query.
    const running = new SchedulerHarness()
    for (let i = 0; i < 5; i++) running.worker({ name: `w${i}` })
    for (let i = 0; i < 5; i++) running.occupy(`w${i}`)
    assert.deepEqual(await count(running), { inventories: 0, busy: 0 })
  })
})

describe('Stage priority, and holds while signing is prepared', () => {
  const xcode = {
    version: '16.0',
    build: '16A242d',
    path: '/Applications/Xcode-16.0.app',
    beta: false,
  }
  /** A stage that can use the one Mac, though it does not need Xcode. */
  const compile = (extra: Partial<GraphStage> = {}): HarnessStage => ({
    name: 'android/compile',
    on: [{ os: 'linux', labels: ['android'] }, { os: 'macos' }],
    ...extra,
  })
  const archive = (extra: Partial<GraphStage> = {}): HarnessStage => ({
    name: 'ios/archive',
    on: { os: 'macos' },
    tools: { xcode: '16.0' },
    ...extra,
  })
  const signed = { apple: { distribution: 'appStore' as const } }

  /** Apple signing whose calls wait until the test settles them. */
  function apple(): {
    options: { signing: () => Promise<never>; service: never }
    calls: number
    resolve: () => void
    reject: (message: string) => void
  } {
    let settle: { resolve: (value: never) => void; reject: (e: Error) => void }
    const fake = {
      calls: 0,
      options: {
        signing: async (): Promise<never> =>
          await new Promise<never>((resolve, reject) => {
            fake.calls += 1
            settle = { resolve, reject }
          }),
        service: {} as never,
      },
      resolve: (): void => {
        settle.resolve({
          identity: { name: 'Apple Distribution: Test' },
          profiles: [],
        } as never)
      },
      reject: (message: string): void => {
        settle.reject(new Error(message))
      },
    }
    return fake
  }
  const settled = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve))
  }

  it('U4.2 places the higher priority first, though its position is later', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const id = h.run([
      compile(),
      { name: 'lint', on: 'other' },
      archive({ priority: 10 }),
    ])
    await h.pass()
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'running',
      worker: 'mac1',
    })
    assert.deepEqual(h.row(id, 'android/compile'), { status: 'queued' })
  })

  it('U5 a run whose waiting stages are all below 0 is placed after every other, on a node or a pool’s machine', async () => {
    const check = { name: 'check', on: 'linux', priority: -50 }
    const h = new SchedulerHarness()
    const older = h.run([check])
    const second = h.run([check])
    const later = h.run([{ name: 'app', on: 'linux' }])
    // No node yet: all three wait for the pool's machine.
    h.pools.linux = { reason: 'Waiting for a machine', serving: true }
    await h.pass()
    assert.equal(h.row(older, 'check').reason, 'Waiting for a machine')
    h.worker({ name: 'pool1', type: 'linux' })
    await h.pass()
    assert.equal(h.row(later, 'app').status, 'running')
    assert.equal(h.row(older, 'check').status, 'queued')
    // Of two alike the older goes first, and a running check is not stopped.
    h.stageDone(later, 'app', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(older, 'check').status, 'running')
    const latest = h.run([{ name: 'app', on: 'linux' }])
    await h.pass()
    assert.equal(h.row(older, 'check').status, 'running')
    assert.equal(h.row(latest, 'app').status, 'queued')
    h.stageDone(older, 'check', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(latest, 'app').status, 'running')
    assert.equal(h.row(second, 'check').status, 'queued')
  })

  it('U5 a run with one waiting stage at 0 keeps its age, until only stages below 0 wait', async () => {
    const h = new SchedulerHarness()
    const stages = [
      { name: 'low', on: 'linux', priority: -50 },
      { name: 'plain', on: 'linux' },
    ]
    const older = h.run(stages)
    const over = h.run(stages, { states: { plain: 'succeeded' } })
    const later = h.run([{ name: 'app', on: 'linux' }])
    h.worker({ name: 'linux1', slots: 3 })
    await h.pass()
    assert.equal(h.row(older, 'plain').status, 'running')
    assert.equal(h.row(older, 'low').status, 'running')
    assert.equal(h.row(later, 'app').status, 'running')
    assert.equal(h.row(over, 'low').status, 'queued')
  })

  const mac = (h: SchedulerHarness, name: string, slots = 1): void => {
    h.worker({ name, os: 'macos', slots, inventory: { xcodes: [xcode] } })
  }
  /** A Mac with these checks running on it, each in a run of its own, the last one started last. */
  const checking = (
    h: SchedulerHarness,
    name: string,
    count: number,
    extra: Partial<GraphStage> = { givesWay: true },
  ): string[] =>
    Array.from({ length: count }, () => {
      const id = h.run(
        [{ name: 'check', on: { os: 'macos' }, priority: -50, ...extra }],
        { states: { check: 'running' }, workers: { check: name } },
      )
      h.db
        .prepare(
          "UPDATE job_stages SET attempt=1,started=? WHERE job_id=? AND name='check'",
        )
        .run((h.clock += 1000), id)
      return id
    })
  const app: HarnessStage = { name: 'app', on: { os: 'macos' } }
  /** The stages the workers were asked to stop. */
  const stopped = (h: SchedulerHarness): string[] =>
    h.sent
      .filter(({ method }) => method === 'stage.cancel')
      .map(({ params }) => (params as { key: string }).key)

  it('U10 a stage that gives way is stopped for one that waits, and runs again from its start', async () => {
    const h = new SchedulerHarness()
    mac(h, 'mac1', 2)
    const [older, newer] = checking(h, 'mac1', 2) as [string, string]
    const build = h.run([app])
    for (let n = 0; n < 5; n++) await h.pass()
    // The one that started last, once, however many passes the build waits.
    assert.deepEqual(stopped(h), [`${newer}/check/1`])
    assert.equal(h.row(build, 'app').status, 'queued')
    assert.match(h.row(newer, 'check').reason!, /^Stopped for a build/)
    h.stageDone(newer, 'check', { status: 'cancelled' })
    assert.deepEqual(h.row(newer, 'check'), { status: 'queued' })
    await h.pass()
    assert.deepEqual(h.row(build, 'app'), { status: 'running', worker: 'mac1' })
    assert.equal(h.row(older, 'check').status, 'running')
    assert.equal(h.row(newer, 'check').status, 'queued')
    // The check that waits stops no other, and goes on when the build is done.
    await h.pass()
    assert.equal(stopped(h).length, 1)
    h.stageDone(build, 'app', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(newer, 'check').status, 'running')
    assert.ok(
      h.sent.some(
        ({ params }) => (params as { key?: string }).key === `${newer}/check/2`,
      ),
    )
    h.stageDone(newer, 'check', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(newer, 'check').status, 'succeeded')
    assert.equal(
      h.db.prepare('SELECT status FROM jobs WHERE id=?').get(newer)!.status,
      'succeeded',
    )
  })

  it('U10 each waiting stage stops one at most, and counts on a slot that is about to be free', async () => {
    const h = new SchedulerHarness()
    mac(h, 'mac1', 3)
    const [first, second, third] = checking(h, 'mac1', 3) as [
      string,
      string,
      string,
    ]
    h.run([app])
    h.run([app])
    await h.pass()
    await h.pass()
    assert.deepEqual(stopped(h), [`${third}/check/1`, `${second}/check/1`])
    assert.equal(h.row(first, 'check').reason, undefined)
    // A stage that ends for another reason frees a slot too.
    const other = new SchedulerHarness()
    mac(other, 'mac1', 2)
    checking(other, 'mac1', 1)
    const [ending] = checking(other, 'mac1', 1, {}) as [string]
    other.db
      .prepare('UPDATE job_stages SET cancel=1 WHERE job_id=?')
      .run(ending)
    other.run([app])
    await other.pass()
    assert.deepEqual(stopped(other), [])
  })

  it('U10 stops nothing that would not help', async () => {
    const quiet = async (
      what: string,
      stage: HarnessStage,
      prepare: (h: SchedulerHarness) => void = () => undefined,
      extra?: Partial<GraphStage>,
      expected = 0,
    ): Promise<void> => {
      const h = new SchedulerHarness()
      mac(h, 'mac1', 1)
      checking(h, 'mac1', 1, extra)
      prepare(h)
      h.run([stage])
      await h.pass()
      await h.pass()
      assert.equal(stopped(h).length, expected, what)
    }
    // What each of these lacks is all that differs from one that stops it.
    await quiet('nothing is missing', app, undefined, { givesWay: true }, 1)
    await quiet('it does not give way', app, undefined, {})
    await quiet('the one that waits is a check', { ...app, priority: -50 })
    await quiet('a Linux stage cannot run there', { name: 'app', on: 'linux' })
    await quiet('another Mac is free', app, (h) => {
      mac(h, 'mac2')
    })
    await quiet('its lock is taken', { ...app, lock: ['phone'] }, (h) => {
      h.db
        .prepare(
          "INSERT INTO resource_locks(project_id,name,job_id,stage) VALUES(1,'phone','other','x')",
        )
        .run()
    })
    await quiet('the Mac takes no stage', app, (h) => {
      h.scheduler.storeInventory('fp-mac1', {
        ...h.scheduler.inventoryOf('fp-mac1')!,
        quarantine: 'broken',
      })
    })
  })

  it('U10 a build that installs first gets a slot too, where nothing is to install if it can, and a check that installs is left alone', async () => {
    const needs = { ...app, tools: { node: '24' } }
    const one = new SchedulerHarness()
    mac(one, 'mac1')
    checking(one, 'mac1', 1)
    one.run([needs])
    await one.pass()
    assert.equal(stopped(one).length, 1)

    const two = new SchedulerHarness()
    two.worker({
      name: 'mac1',
      os: 'macos',
      inventory: {
        xcodes: [xcode],
        tools: { ...two.emptyTools, node: ['24.1.0'] },
      },
    })
    mac(two, 'mac2')
    const [has] = checking(two, 'mac1', 1) as [string]
    checking(two, 'mac2', 1)
    two.run([needs])
    await two.pass()
    assert.deepEqual(stopped(two), [`${has}/check/1`])

    const three = new SchedulerHarness()
    mac(three, 'mac1', 2)
    const [runs] = checking(three, 'mac1', 1) as [string]
    const [installs] = checking(three, 'mac1', 1) as [string]
    three.db
      .prepare("UPDATE job_stages SET status='preparing' WHERE job_id=?")
      .run(installs)
    three.run([app])
    await three.pass()
    assert.deepEqual(stopped(three), [`${runs}/check/1`])
  })

  it('U10 a setup that waits stops a check, but not a push’s setup one of its own project', async () => {
    for (const [trigger, project, expected] of [
      ['push', 1, 0],
      ['request', 1, 1],
      ['push', 2, 1],
    ] as const) {
      const h = new SchedulerHarness()
      mac(h, 'mac1')
      checking(h, 'mac1', 1)
      h.db.exec(
        "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(2,'other','Other','https://example.test/other.git','pipeline',3600,0)",
      )
      const id = h.setupRun()
      h.db
        .prepare('UPDATE jobs SET trigger=?,project_id=? WHERE id=?')
        .run(trigger, project, id)
      for (let n = 0; n < 4; n++) {
        await h.pass()
        await settled()
      }
      assert.equal(stopped(h).length, expected, `${trigger} ${project}`)
    }
  })

  it('U10 a stage asked to give way keeps the result it had, and ends with its run', async () => {
    const asked = async (): Promise<[SchedulerHarness, string]> => {
      const h = new SchedulerHarness()
      mac(h, 'mac1')
      const [check] = checking(h, 'mac1', 1) as [string]
      h.run([app])
      await h.pass()
      assert.equal(stopped(h).length, 1)
      return [h, check]
    }
    for (const status of ['succeeded', 'failed', 'timed_out'] as const) {
      const [h, check] = await asked()
      h.stageDone(check, 'check', { status })
      assert.equal(h.row(check, 'check').status, status)
    }
    // Its node lost meanwhile: it runs again all the same.
    const [lost, gone] = await asked()
    lost.scheduler.workerGone('fp-mac1', 'The machine stopped')
    assert.equal(lost.row(gone, 'check').status, 'queued')
    // The master restarted meanwhile: the stage's row alone says it gave way.
    const [before, mark] = await asked()
    const after = new SchedulerHarness()
    mac(after, 'mac1')
    const [kept] = checking(after, 'mac1', 1) as [string]
    after.db
      .prepare('UPDATE job_stages SET cancel=1,reason=? WHERE job_id=?')
      .run(before.row(mark, 'check').reason!, kept)
    after.stageDone(kept, 'check', { status: 'cancelled' })
    // Nothing else waits there, so it runs again at once.
    await after.pass()
    assert.equal(after.row(kept, 'check').status, 'running')
    assert.equal(
      after.db
        .prepare('SELECT attempt FROM job_stages WHERE job_id=?')
        .get(kept)!.attempt,
      2,
    )
    // Its run cancelled or replaced meanwhile.
    const [h, check] = await asked()
    h.scheduler.cancel(check)
    await h.pass()
    h.stageDone(check, 'check', { status: 'cancelled' })
    await h.pass()
    assert.equal(h.row(check, 'check').status, 'cancelled')
    assert.equal(
      h.db.prepare('SELECT status FROM jobs WHERE id=?').get(check)!.status,
      'cancelled',
    )
  })

  it('U5 a stage that waits for its lock longer than its own limit still runs and passes', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'linux1', slots: 2 })
    const stage = {
      name: 'mac',
      on: 'linux',
      lock: ['mac-checks'],
      timeout: 60,
    }
    const first = h.run([stage])
    const second = h.run([stage])
    await h.pass()
    assert.equal(h.row(first, 'mac').status, 'running')
    for (let n = 0; n < 5; n++) {
      h.clock += 20_000
      await h.pass()
      assert.equal(
        h.row(second, 'mac').reason,
        'Waiting for its locks: mac-checks',
      )
    }
    h.stageDone(first, 'mac', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(second, 'mac').status, 'running')
    h.clock += 50_000
    await h.pass()
    h.stageDone(second, 'mac', { status: 'succeeded' })
    await h.pass()
    assert.equal(h.row(second, 'mac').status, 'succeeded')
  })

  it('does not place a stage gathered in a pass that an approval timing out later in that pass cancelled', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'linux1' })
    const id = h.run(
      [
        { name: 'build', on: 'linux' },
        { name: 'gate', kind: 'approval' },
        { name: 'test', on: 'linux' },
      ],
      { states: { gate: 'awaiting_approval' } },
    )
    h.db
      .prepare(
        "UPDATE job_stages SET deadline=1 WHERE job_id=? AND name='gate'",
      )
      .run(id)
    await h.pass()
    assert.equal(h.row(id, 'build').status, 'cancelled')
    assert(!h.sent.some((entry) => entry.method === 'stage.run'))
  })

  it('a stage still running when its run fails is asked to stop and keeps its slot until it reports', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'linux1' })
    const failed = h.run([{ name: 'build', on: 'linux' }], {
      states: { build: 'running' },
      workers: { build: 'linux1' },
    })
    ;(
      h.scheduler as unknown as {
        finishJob: (id: string, status: string, reason?: string) => void
      }
    ).finishJob(failed, 'failed', 'The run has no graph')
    assert.equal(
      h.db
        .prepare(
          "SELECT cancel FROM job_stages WHERE job_id=? AND name='build'",
        )
        .get(failed)?.cancel,
      1,
    )
    const next = h.run([{ name: 'test', on: 'linux' }])
    await h.pass()
    assert.deepEqual(h.row(next, 'test'), { status: 'queued' })
    // The stage reports: its slot is free.
    h.db
      .prepare(
        "UPDATE job_stages SET status='cancelled' WHERE job_id=? AND name='build'",
      )
      .run(failed)
    await h.pass()
    assert.deepEqual(h.row(next, 'test'), {
      status: 'running',
      worker: 'linux1',
    })
  })

  it('U4.3 equal priorities keep position order, and a graph without priorities is 0', async () => {
    for (const priority of [0, undefined, 7]) {
      const h = new SchedulerHarness()
      h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
      const id = h.run([
        compile(priority == null ? {} : { priority }),
        { name: 'lint', on: 'other' },
        archive(priority == null ? {} : { priority }),
      ])
      await h.pass()
      assert.deepEqual(h.row(id, 'android/compile'), {
        status: 'running',
        worker: 'mac1',
      })
      assert.deepEqual(h.row(id, 'ios/archive'), { status: 'queued' })
    }
    // A negative priority goes after the default.
    const h = new SchedulerHarness()
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const id = h.run([compile({ priority: -1 }), archive()])
    await h.pass()
    assert.equal(h.row(id, 'ios/archive').worker, 'mac1')
  })

  it('U4.4 a stage whose signing is pending holds its Mac: the compile in the same pass does not take it', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const id = h.run([compile(), archive({ priority: 10, ...signed })])
    await h.pass()
    assert.equal(signing.calls, 1)
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'queued',
      reason: 'Waiting for its Apple signing',
    })
    assert.deepEqual(h.row(id, 'android/compile'), { status: 'queued' })
    assert.deepEqual(Object.fromEntries(h.scheduler.holds), {
      [`${id}/ios/archive`]: {
        worker: 'fp-mac1',
        job: id,
        stage: 'ios/archive',
        project: 1,
        until: h.clock + HOLD_MS,
      },
    })
    // Another pass while it is still pending: the hold keeps its first time.
    h.clock += 1000
    await h.pass()
    assert.equal(signing.calls, 1)
    assert.equal(
      h.scheduler.holds.get(`${id}/ios/archive`)!.until,
      h.clock - 1000 + HOLD_MS,
    )
    assert.deepEqual(h.row(id, 'android/compile'), { status: 'queued' })
    // Signed: the archive is placed on its Mac and the hold is gone.
    signing.resolve()
    await settled()
    await h.pass()
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'running',
      worker: 'mac1',
    })
    assert.equal(h.scheduler.holds.size, 0)
    const run = h.sent.find((entry) => entry.method === 'stage.run')!
    assert.equal(
      (run.params as { apple?: { identity: { name: string } } }).apple?.identity
        .name,
      'Apple Distribution: Test',
    )
  })

  /**
   * An older run whose compile waits on a gate, and a newer one whose
   * archive holds the one Mac while its signing is pending; then the gate
   * passes and the compile finds the Mac held.
   */
  async function held(): Promise<{
    h: SchedulerHarness
    signing: ReturnType<typeof apple>
    older: string
    newer: string
  }> {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'linux1', labels: ['setup', 'gate'] })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const older = h.run(
      [
        { name: 'gate', on: { labels: ['gate'] } },
        compile({ needs: ['gate'] }),
      ],
      { states: { gate: 'running' }, workers: { gate: 'linux1' } },
    )
    const newer = h.run([archive(signed)])
    await h.pass()
    assert.deepEqual(h.scheduler.holds.get(`${newer}/ios/archive`), {
      worker: 'fp-mac1',
      job: newer,
      stage: 'ios/archive',
      project: 1,
      until: h.clock + HOLD_MS,
    })
    h.db
      .prepare(
        "UPDATE job_stages SET status='succeeded',finished=1 WHERE job_id=? AND name='gate'",
      )
      .run(older)
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), { status: 'queued' })
    return { h, signing, older, newer }
  }

  it('U4.5 the hold is released when signing fails, and the Mac is free', async () => {
    const { h, signing, older, newer } = await held()
    signing.reject('No App Store profile')
    await settled()
    assert.equal(h.scheduler.holds.size, 0)
    assert(
      h
        .placement(newer, 'ios/archive')
        .includes('Released mac1: Apple signing failed'),
    )
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
  })

  it('U4.5 the hold is released when its run is cancelled, and the Mac is free', async () => {
    const { h, older, newer } = await held()
    assert.equal(h.scheduler.cancel(newer), true)
    assert.equal(h.row(newer, 'ios/archive').status, 'cancelled')
    assert.equal(h.scheduler.holds.size, 0)
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
  })

  it('U4.5 the hold is released when the worker’s link closes, and the Mac is free', async () => {
    const { h, older } = await held()
    h.linkClosed('linux1')
    assert.equal(h.scheduler.holds.size, 1)
    h.linkClosed('mac1')
    assert.equal(h.scheduler.holds.size, 0)
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
  })

  it('U4.5 the hold is released after 10 minutes, and the Mac is free', async () => {
    const { h, older, newer } = await held()
    h.clock += HOLD_MS - 1
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), { status: 'queued' })
    // Held, the Mac counts as in use for its pool (which refreshes its
    // last use), though no stage runs on it.
    assert.equal(h.scheduler.busy('fp-mac1'), false)
    assert.equal(h.scheduler.held('fp-mac1'), true)
    h.clock += 1
    assert.equal(h.scheduler.held('fp-mac1'), false)
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
    // The archive, still waiting for its signing, holds nothing busy.
    assert.deepEqual(h.row(newer, 'ios/archive'), { status: 'queued' })
    assert.equal(h.scheduler.holds.size, 0)
  })

  it('U4.5 the hold is released when its run times out, and the Mac is free', async () => {
    const { h, older, newer } = await held()
    h.db
      .prepare('UPDATE jobs SET deadline=? WHERE id=?')
      .run(h.clock - 1, newer)
    await h.pass()
    assert.equal(h.row(newer, 'ios/archive').status, 'cancelled')
    assert.equal(h.scheduler.holds.size, 0)
    await h.pass()
    assert.deepEqual(h.row(older, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
  })

  it('U4.6 a held stage whose walk now picks another worker moves its hold', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    h.worker({ name: 'mac2', os: 'macos', inventory: { xcodes: [xcode] } })
    const id = h.run([archive(signed)])
    await h.pass()
    assert.deepEqual(
      [...h.scheduler.holds.values()].map((held) => held.worker),
      ['fp-mac1'],
    )
    // mac1 takes other work: the walk now picks mac2, and the hold follows,
    // ending ten minutes from the first.
    h.occupy('mac1')
    h.clock += 1000
    await h.pass()
    assert.deepEqual(Object.fromEntries(h.scheduler.holds), {
      [`${id}/ios/archive`]: {
        worker: 'fp-mac2',
        job: id,
        stage: 'ios/archive',
        project: 1,
        until: h.clock - 1000 + HOLD_MS,
      },
    })
    assert.equal(signing.calls, 1)
  })

  it('U4.7 a second run’s stage cannot take a worker held for the first', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const first = h.run([archive(signed)])
    const second = h.run([compile({ priority: 100 })])
    await h.pass()
    assert.equal(
      h.scheduler.holds.get(`${first}/ios/archive`)?.worker,
      'fp-mac1',
    )
    assert.deepEqual(h.row(second, 'android/compile'), { status: 'queued' })
    // Setup, too, leaves a held worker alone: it takes zzz, though mac1 is first by name.
    h.worker({ name: 'zzz' })
    const setup = h.setupRun()
    for (
      let i = 0;
      i < 5 && !h.sent.some((entry) => entry.method === 'setup.run');
      i++
    )
      await h.scheduler.settle()
    assert.deepEqual(h.row(setup, '@setup'), {
      status: 'running',
      worker: 'zzz',
    })
    assert.equal(
      h.scheduler.holds.get(`${first}/ios/archive`)?.worker,
      'fp-mac1',
    )
  })

  it('a stage holds a worker ten minutes from its first hold, however often the hold expires', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    const id = h.run([archive(signed)])
    await h.pass()
    assert.equal(h.scheduler.holds.get(`${id}/ios/archive`)?.worker, 'fp-mac1')
    const newer = h.run([compile()])
    await h.pass()
    assert.deepEqual(h.row(newer, 'android/compile'), { status: 'queued' })
    // Ten minutes on, signing still pending: the hold ends and is not
    // taken again, so the newer run's compile takes the Mac.
    h.clock += HOLD_MS
    await h.pass()
    assert.equal(h.scheduler.holds.size, 0)
    assert.deepEqual(h.row(newer, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'queued',
      reason: 'Waiting for its Apple signing',
    })
    assert.equal(signing.calls, 1)
  })

  it('a hold takes one slot of a worker with two: another run’s stage takes the other', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({
      name: 'mac1',
      os: 'macos',
      slots: 2,
      inventory: { xcodes: [xcode] },
    })
    const id = h.run([archive(signed)])
    await h.pass()
    assert.equal(h.scheduler.holds.get(`${id}/ios/archive`)?.worker, 'fp-mac1')
    const newer = h.run([compile(), compile({ name: 'android/lint' })])
    await h.pass()
    assert.deepEqual(h.row(newer, 'android/compile'), {
      status: 'running',
      worker: 'mac1',
    })
    // The hold keeps the last slot: the second stage waits, saying why.
    assert.deepEqual(h.row(newer, 'android/lint'), { status: 'queued' })
    assert.match(
      h.placement(newer, 'android/lint').join('\n'),
      /mac1 held for ios\/archive/,
    )
  })

  it('two signing stages each hold a slot of a worker with two, and neither takes the other’s hold', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({
      name: 'mac1',
      os: 'macos',
      slots: 2,
      inventory: { xcodes: [xcode] },
    })
    const id = h.run([
      archive(signed),
      archive({ ...signed, name: 'ios/archive2' }),
    ])
    await h.pass()
    const holds = (): Record<string, string> =>
      Object.fromEntries(
        [...h.scheduler.holds].map(([key, held]) => [key, held.worker]),
      )
    assert.deepEqual(holds(), {
      [`${id}/ios/archive`]: 'fp-mac1',
      [`${id}/ios/archive2`]: 'fp-mac1',
    })
    // Later passes keep both holds, with no new line in either log.
    for (let i = 0; i < 3; i++) {
      h.clock += 1000
      await h.pass()
    }
    assert.deepEqual(holds(), {
      [`${id}/ios/archive`]: 'fp-mac1',
      [`${id}/ios/archive2`]: 'fp-mac1',
    })
    for (const name of ['ios/archive', 'ios/archive2'])
      assert.deepEqual(h.placement(id, name), [
        'Looking for a node: macos',
        'Holding mac1 while Apple signing is prepared',
      ])
    // The two holds take both slots: a third stage waits.
    const newer = h.run([compile()])
    await h.pass()
    assert.deepEqual(h.row(newer, 'android/compile'), { status: 'queued' })
  })

  it('a signed stage waiting for its locks keeps its signing and holds no Mac', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    h.db
      .prepare(
        "INSERT INTO resource_locks(project_id,name,job_id,stage) VALUES(1,'store','other','x')",
      )
      .run()
    const id = h.run([archive({ ...signed, lock: ['store'] })])
    await h.pass()
    assert.equal(h.scheduler.holds.size, 1)
    signing.resolve()
    await settled()
    await h.pass()
    assert.equal(h.scheduler.holds.size, 0)
    assert.equal(
      h.placement(id, 'ios/archive').at(-1),
      'Waiting for its locks: store',
    )
    // The run page's Waiting row says so too.
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'queued',
      reason: 'Waiting for its locks: store',
    })
    assert(
      h
        .placement(id, 'ios/archive')
        .includes('Released mac1: waiting for its locks'),
    )
    // Later passes neither hold the Mac nor prepare signing again.
    await h.pass()
    assert.equal(h.scheduler.holds.size, 0)
    assert.equal(signing.calls, 1)
    // The lock is free: it is placed with the signing it kept.
    h.db.prepare("DELETE FROM resource_locks WHERE job_id='other'").run()
    await h.pass()
    assert.deepEqual(h.row(id, 'ios/archive'), {
      status: 'running',
      worker: 'mac1',
    })
    const run = h.sent.find((entry) => entry.method === 'stage.run')!
    assert.equal(
      (run.params as { apple?: { identity: { name: string } } }).apple?.identity
        .name,
      'Apple Distribution: Test',
    )
  })

  it('a cancelled stage keeps no signing: neither one ready nor one prepared after it ended', async () => {
    const signing = apple()
    const h = new SchedulerHarness({ apple: signing.options })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    h.db
      .prepare(
        "INSERT INTO resource_locks(project_id,name,job_id,stage) VALUES(1,'store','other','x')",
      )
      .run()
    const prepared = (): string[] => [
      ...(
        h.scheduler as unknown as { signing: Map<string, unknown> }
      ).signing.keys(),
    ]
    // Ready, and waiting for its locks: cancelling the run forgets it.
    const ready = h.run([archive({ ...signed, lock: ['store'] })])
    await h.pass()
    signing.resolve()
    await settled()
    await h.pass()
    assert.deepEqual(prepared(), [`${ready}/ios/archive`])
    h.scheduler.cancel(ready)
    assert.deepEqual(prepared(), [])
    // Still pending when its run is cancelled: what Apple answers later is dropped.
    const pending = h.run([archive(signed)])
    await h.pass()
    assert.deepEqual(prepared(), [`${pending}/ios/archive`])
    h.scheduler.cancel(pending)
    assert.deepEqual(prepared(), [])
    signing.resolve()
    await settled()
    assert.deepEqual(prepared(), [])
    assert(!h.log(pending, 'ios/archive').join('\n').includes('Apple signing:'))
  })
})

describe('Placement log', () => {
  const xcode = {
    version: '16.0',
    build: '16A242d',
    path: '/Applications/Xcode-16.0.app',
    beta: false,
  }
  const settled = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve))
  }

  it('U5.1 writes Looking once and why each matching node is not free, nothing for an unchanged pass, and forgets the stage once placed', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'beer1' })
    h.worker({ name: 'beer2' })
    h.worker({ name: 'beer3', slots: 0 })
    h.worker({ name: 'lager1', inventory: { quarantine: 'disk full' } })
    h.worker({ name: 'lager2', connected: false })
    h.worker({ name: 'mac1', os: 'macos' })
    h.worker({ name: 'vmhost', inventory: { stages: false } })
    h.occupy('beer1')
    h.scheduler.holds.set('run-0/build/ios', {
      worker: 'fp-beer2',
      job: 'run-0',
      stage: 'build/ios',
      project: 1,
      until: h.clock + HOLD_MS,
    })
    const id = h.run([
      { name: 'build', on: [{ type: 'linux' }, { type: 'gpu', os: 'linux' }] },
    ])
    await h.pass()
    const first = [
      'Looking for a node: linux | gpu linux',
      'Entry 1 (linux): no free node — beer1 busy with App #1 busy-1; beer2 held for build/ios; beer3 disabled; lager1 quarantined: disk full; lager2 offline',
      'Entry 2: no node matches',
    ]
    assert.deepEqual(h.placement(id, 'build'), first)
    await h.pass()
    assert.deepEqual(h.placement(id, 'build'), first)
    assert.deepEqual(h.scheduler.placement.keys(), [`${id}/build`])
    // beer1 is free again: the stage goes there, and is forgotten.
    h.db
      .prepare("UPDATE job_stages SET status='succeeded' WHERE job_id='run-1'")
      .run()
    await h.pass()
    assert.deepEqual(h.placement(id, 'build').slice(3), [
      'Placed on beer1 (linux linux x64), entry 1 of 2',
    ])
    assert.deepEqual(h.scheduler.placement.keys(), [])
  })

  it('U5.1 names another project’s runs on a busy or held node only as another project’s', async () => {
    const h = new SchedulerHarness()
    h.db
      .prepare(
        "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(2,'secret','SecretClient','https://example.test/secret.git','pipeline',3600,0)",
      )
      .run()
    h.worker({ name: 'beer1' })
    h.worker({ name: 'beer2' })
    h.worker({ name: 'beer3' })
    h.occupy('beer1')
    h.occupy('beer2')
    h.db.prepare("UPDATE jobs SET project_id=2 WHERE id='run-1'").run()
    h.scheduler.holds.set('run-9/deploy-prod', {
      worker: 'fp-beer3',
      job: 'run-9',
      stage: 'deploy-prod',
      project: 2,
      until: h.clock + HOLD_MS,
    })
    const id = h.run([{ name: 'build', on: 'linux' }])
    await h.pass()
    assert.deepEqual(h.placement(id, 'build'), [
      'Looking for a node: linux',
      'Entry 1 (linux): no free node — beer1 busy (1 stage of another project); beer2 busy with App #2 busy-2; beer3 held for another run',
    ])
    assert(!h.log(id, 'build').join('\n').includes('SecretClient'))
  })

  it('U5.1 forgets a waiting stage that is cancelled, and every stage of a run that ends', async () => {
    const h = new SchedulerHarness()
    const id = h.run([
      { name: 'a', on: 'linux' },
      { name: 'b', on: 'linux' },
    ])
    const other = h.run([{ name: 'c', on: 'linux' }])
    await h.pass()
    assert.deepEqual(h.scheduler.placement.keys().sort(), [
      `${id}/a`,
      `${id}/b`,
      `${other}/c`,
    ])
    assert.deepEqual(h.placement(id, 'a'), [
      'Looking for a node: linux',
      'Entry 1: no node matches',
    ])
    h.scheduler.cancel(other)
    await h.pass()
    assert.deepEqual(h.scheduler.placement.keys().sort(), [
      `${id}/a`,
      `${id}/b`,
    ])
    h.db.prepare('UPDATE jobs SET deadline=? WHERE id=?').run(h.clock - 1, id)
    await h.pass()
    assert.deepEqual(h.scheduler.placement.keys(), [])
  })

  it('U5.2 names the pools skipped, then the machine started, from the walk’s pool answer', async () => {
    const h = new SchedulerHarness()
    h.pools['on-prem'] = {
      pool: 'corona',
      reason: 'Starting a corona machine',
      serving: true,
      skipped: [
        { pool: 'milk-tart-pool', reason: 'Its VM host milk is offline' },
      ],
      starting: 'proxmox on corona, 9000, 4c-8g-64d',
    }
    h.pools.cloud = { reason: 'Backing off', serving: false }
    const id = h.run([
      {
        name: 'build',
        on: [{ type: 'cloud' }, { type: 'on-prem', os: 'linux' }],
      },
    ])
    await h.pass()
    assert.deepEqual(h.placement(id, 'build'), [
      'Looking for a node: cloud | on-prem linux',
      'Entry 1: no node matches',
      'Skipping pool cloud: Backing off',
      'Entry 2: no node matches',
      'Skipping pool milk-tart-pool: Its VM host milk is offline',
      'Starting a corona machine (proxmox on corona, 9000, 4c-8g-64d)',
    ])
    assert.equal(h.row(id, 'build').reason, 'Starting a corona machine')
  })

  it('U5.3 and U5.6 falls back from one pool to the next, and relays a pool’s machine events to its waiting stages and setup only', async () => {
    let setupPool = 'corona'
    const h = new SchedulerHarness()
    const fake = h.scheduler.options.cloud!
    const cloud = {
      ...fake,
      setupDemand: (): PoolAnswer => ({
        pool: setupPool,
        reason: `Waiting for a ${setupPool} machine to start`,
        serving: true,
        skipped: [],
      }),
    }
    ;(h.scheduler.options as { cloud?: typeof cloud }).cloud = cloud
    h.pools['on-prem'] = { pool: 'corona', reason: 'Starting', serving: true }
    h.pools.cloud = { pool: 'do', reason: 'Starting', serving: true }
    const id = h.run([
      { name: 'linux', on: 'on-prem' },
      { name: 'cloudy', on: 'cloud' },
    ])
    const setup = h.setupRun()
    for (let i = 0; i < 5 && h.placement(setup, '@setup').length < 3; i++)
      await h.scheduler.settle()
    assert.deepEqual(h.placement(setup, '@setup'), [
      'Looking for a node: [setup]',
      'Entry 1: no node matches',
      'Waiting for corona: Waiting for a corona machine to start',
    ])
    h.scheduler.poolEvent({
      pool: 'corona',
      machine: 4,
      text: 'first boot started',
    })
    assert.equal(
      h.placement(id, 'linux').at(-1),
      'corona machine 4: first boot started',
    )
    assert.equal(
      h.placement(setup, '@setup').at(-1),
      'corona machine 4: first boot started',
    )
    assert(
      !h.placement(id, 'cloudy').some((line) => line.includes('machine 4')),
    )
    // corona fails: the stage now waits on modelo, falling back to it.
    h.pools['on-prem'] = {
      pool: 'modelo',
      reason: 'Starting a modelo machine',
      serving: true,
      skipped: [{ pool: 'corona', reason: 'first boot failed: EHOSTUNREACH' }],
    }
    setupPool = 'modelo'
    await h.pass()
    assert.equal(
      h.placement(id, 'linux').at(-1),
      'Falling back from corona to modelo: first boot failed: EHOSTUNREACH',
    )
    assert.equal(
      h.placement(setup, '@setup').at(-1),
      'Now waiting for modelo, not corona',
    )
    // Setup with no pool says why it waits.
    const plain = new SchedulerHarness({ cloud: false })
    const lone = plain.setupRun()
    for (let i = 0; i < 5 && plain.placement(lone, '@setup').length < 3; i++)
      await plain.scheduler.settle()
    assert.deepEqual(plain.placement(lone, '@setup'), [
      'Looking for a node: [setup]',
      'Entry 1: no node matches',
      "Waiting: No connected node is labelled setup, and no cloud pool's machines are: label a node or pool setup to run setup",
    ])
    // A setup node: it is placed there.
    plain.worker({ name: 'linux1' })
    for (
      let i = 0;
      i < 5 && !plain.sent.some((entry) => entry.method === 'setup.run');
      i++
    )
      await plain.scheduler.settle()
    assert.equal(
      plain.placement(lone, '@setup').at(-1),
      'Placed on linux1 (linux linux x64), entry 1 of 1',
    )
  })

  it('U5.7 writes the node a stage goes to, and holds while signing is prepared with each release', async () => {
    let reject: (error: Error) => void = () => undefined
    let calls = 0
    const h = new SchedulerHarness({
      apple: {
        signing: async (): Promise<never> =>
          await new Promise<never>((_resolve, fail) => {
            calls += 1
            reject = fail
          }),
        service: {} as never,
      },
    })
    h.worker({ name: 'mac1', os: 'macos', inventory: { xcodes: [xcode] } })
    h.worker({ name: 'mac2', os: 'macos', inventory: { xcodes: [xcode] } })
    const archive = {
      name: 'ios/archive',
      on: { os: 'macos' as const },
      tools: { xcode: '16.0' },
      apple: { distribution: 'appStore' as const },
    }
    const id = h.run([archive])
    await h.pass()
    assert.deepEqual(h.placement(id, 'ios/archive'), [
      'Looking for a node: macos',
      'Holding mac1 while Apple signing is prepared',
    ])
    // The hold moves when mac1 takes other work.
    h.occupy('mac1')
    await h.pass()
    assert.deepEqual(h.placement(id, 'ios/archive').slice(2), [
      'Released mac1: ios/archive now waits for mac2',
      'Holding mac2 while Apple signing is prepared',
    ])
    // The link closes (and a new one is up at once): the pass it starts holds mac2 again.
    h.linkClosed('mac2')
    await h.scheduler.settle()
    assert.deepEqual(h.placement(id, 'ios/archive').slice(-2), [
      'Released mac2: its link closed',
      'Holding mac2 while Apple signing is prepared',
    ])
    // Ten minutes pass.
    h.clock += HOLD_MS
    await h.pass()
    assert(
      h
        .placement(id, 'ios/archive')
        .includes('Released mac2: the 10-minute hold passed'),
    )
    // Signing fails: the stage fails and is forgotten.
    assert.equal(calls, 1)
    reject(new Error('No App Store profile'))
    await settled()
    await h.pass()
    assert.equal(h.row(id, 'ios/archive').status, 'failed')
    assert.deepEqual(h.scheduler.placement.keys(), [])
    // Cancelled with a hold: released with the stage's end.
    const next = h.run([archive])
    await h.pass()
    h.scheduler.cancel(next)
    await h.pass()
    assert(
      h
        .placement(next, 'ios/archive')
        .includes('Released mac2: the stage cancelled'),
      h.placement(next, 'ios/archive').join('\n'),
    )
  })

  it('U5.7 a stage whose tools are installed first is placed, and one that waits for its locks says so', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'linux1' })
    const id = h.run([
      { name: 'build', on: 'linux', tools: { apt: ['jq'] } },
      { name: 'one', on: 'linux', lock: ['seat'] },
    ])
    await h.pass()
    assert.deepEqual(h.placement(id, 'build'), [
      'Looking for a node: linux',
      'Placed on linux1 (linux linux x64), entry 1 of 1',
    ])
    assert.equal(h.row(id, 'build').status, 'preparing')
    // A lock another run holds keeps the next stage waiting, saying so.
    const h2 = new SchedulerHarness()
    h2.worker({ name: 'linux1' })
    h2.db
      .prepare(
        "INSERT INTO resource_locks(project_id,name,job_id,stage) VALUES(1,'seat','other','x')",
      )
      .run()
    const locked = h2.run([{ name: 'one', on: 'linux', lock: ['seat'] }])
    await h2.pass()
    assert.deepEqual(h2.placement(locked, 'one'), [
      'Looking for a node: linux',
      'Waiting for its locks: seat',
    ])
  })

  it('a queued stage shows only why it waits now: an attempt’s end or a pool it left is cleared', async () => {
    const h = new SchedulerHarness()
    h.worker({ name: 'linux1' })
    h.occupy('linux1')
    const id = h.run([{ name: 'build', on: 'linux' }])
    h.db
      .prepare(
        "UPDATE job_stages SET reason='exit 1' WHERE job_id=? AND name='build'",
      )
      .run(id)
    await h.pass()
    assert.deepEqual(h.row(id, 'build'), { status: 'queued' })
  })

  it('U5.1 names a free node that cannot run the stage, or waits for a checklist item', async () => {
    const h = new SchedulerHarness({
      masterChecklist: (): never[] => [
        {
          title: 'Apple asks a code for builds@example.com',
          blocks: ['apple'],
        } as never,
      ],
    })
    h.worker({ name: 'linux1', labels: ['setup', 'ios'] })
    h.worker({ name: 'mac1', os: 'macos', labels: ['ios'] })
    const id = h.run([
      { name: 'build', on: { labels: ['ios'] }, tools: { xcode: '16.0' } },
    ])
    await h.pass()
    assert.deepEqual(h.placement(id, 'build'), [
      'Looking for a node: [ios]',
      'Entry 1 ([ios]): no free node — linux1 cannot run it; mac1 waits for a manual step on the Nodes or Settings page',
    ])
    // The step's title, which names an account, stays out of the stage's log.
    assert(!h.log(id, 'build').join('\n').includes('builds@example.com'))
  })
})

describe('Worker journal and cron schedules', () => {
  it('U7.7 marks runs in progress at a restart interrupted, and refuses stages while quarantined', async () => {
    const dir = root()
    const db = new DatabaseSync(path.join(dir, 'worker.sqlite'))
    const journal = new Journal(db)
    journal.start('job/stage/1', 'stage', { token: 't' })
    journal.append('job/stage/1', 'log', 'hello\n')
    const runtime = new WorkerRuntime({
      dir,
      db,
      version: '1.0.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
    })
    await runtime.start()
    assert.deepEqual(runtime.journal.get('job/stage/1'), {
      key: 'job/stage/1',
      kind: 'stage',
      assignment: { token: 't' },
      status: 'finished',
      result: {
        status: 'interrupted',
        reason: 'The worker restarted while this ran',
      },
    })
    assert.deepEqual(
      runtime.journal.pending('job/stage/1').map((record) => record.data),
      ['hello\n'],
    )
    runtime.journal.setQuarantine('Build processes remain')
    assert.equal(runtime.inventory().quarantine, 'Build processes remain')
    assert.throws(
      () =>
        (runtime.methods().requests!['stage.run'] as (p: unknown) => unknown)({
          key: 'k',
          token: 't',
        }),
      /quarantined/,
    )
    runtime.recover()
    assert.equal(runtime.inventory().quarantine, undefined)
    assert.throws(
      () =>
        (runtime.methods().requests!['stage.run'] as (p: unknown) => unknown)(
          {},
        ),
      /Invalid assignment/,
    )
    assert.deepEqual(
      (runtime.methods().requests!['stage.cancel'] as (p: unknown) => unknown)({
        key: 'none',
      }),
      { known: false },
    )
    runtime.journal.reported('job/stage/1')
    runtime.journal.prune(Date.now() + 2 * 86400000)
    assert.equal(runtime.journal.get('job/stage/1'), undefined)
    await runtime.stop()
    db.close()
    assert.throws(
      () =>
        new Journal(
          Object.assign(new DatabaseSync(':memory:'), {}) as DatabaseSync,
        ).append('x', 'log', ''),
      /Unknown run/,
    )
  })

  it('U7.30 a restarted worker removes the private directories its stages left, and nothing else in tmp', async () => {
    const dir = root()
    const tmp = path.join(dir, 'tmp')
    const left = path.join(tmp, 'stage-run_2fbuild_2fios_2farchive_2f1')
    mkdirSync(path.join(left, 'apple', 'DerivedData', 'Build'), {
      recursive: true,
    })
    writeFileSync(path.join(left, 'ExportOptions.plist'), '<plist/>')
    mkdirSync(path.join(tmp, 'secret-files-0123456789abcdef'), {
      recursive: true,
    })
    mkdirSync(path.join(tmp, 'artifacts'), { recursive: true })
    const db = new DatabaseSync(path.join(dir, 'worker.sqlite'))
    const runtime = new WorkerRuntime({
      dir,
      db,
      version: '1.0.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
    })
    await runtime.start()
    assert.deepEqual(readdirSync(tmp).sort(), [
      'artifacts',
      'secret-files-0123456789abcdef',
    ])
    await runtime.stop()
    db.close()
  })

  it('U7.31 a stage’s end stops the tools its requests run in the worker, waits for them, and removes its directory', async () => {
    const dir = root()
    const db = new DatabaseSync(path.join(dir, 'worker.sqlite'))
    const signals: AbortSignal[] = []
    const runtime = new WorkerRuntime({
      dir,
      db,
      version: '1.0.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
      // A tool that runs until the stage ends, writing into the stage's directory.
      appleExec: async (
        _file,
        _args,
        options,
      ): Promise<{ code: number; output: string }> =>
        await new Promise((resolve) => {
          signals.push(options.signal!)
          options.signal!.addEventListener('abort', () => {
            setTimeout(() => resolve({ code: 143, output: '' }), 50)
          })
        }),
    })
    // The worker's own steps, as a stage's requests reach them.
    const worker = runtime as unknown as {
      appleExec(
        assignment: unknown,
      ): (
        file: string,
        args: string[],
        options: { cwd: string },
      ) => Promise<{ code: number }>
      releaseStage(key: string): Promise<void>
      stageDir(key: string): string
    }
    const key = 'run/build/ios/archive/1'
    const stageDir = worker.stageDir(key)
    mkdirSync(path.join(stageDir, 'apple'), { recursive: true })
    const exec = worker.appleExec({ key, env: {} })
    let settled = false
    const running = exec('/usr/bin/xcrun', ['xcodebuild'], { cwd: dir }).then(
      (result) => {
        settled = true
        return result
      },
    )
    assert.equal(signals.length, 1)
    assert.equal(signals[0]!.aborted, false)
    await worker.releaseStage(key)
    assert.equal(signals[0]!.aborted, true)
    assert.equal(settled, true, 'the stage waited for its tool')
    assert.equal((await running).code, 143)
    assert.equal(existsSync(stageDir), false)
    // Releasing again finds nothing left to stop.
    await worker.releaseStage(key)
    await runtime.stop()
    db.close()
  })

  describe('a tool’s log when the stage’s end stops the tool', () => {
    /** Runs an archive until its stage ends, with a host that refuses the first `away` tries. */
    const archived = async (
      away: number,
      keepLogMs: number,
      during: 'archive' | 'entitlements' | 'refusal' | 'stop' = 'archive',
    ): Promise<{ saves: string[]; said: string; own: boolean }> => {
      const dir = root()
      const db = new DatabaseSync(path.join(dir, 'worker.sqlite'))
      const saves: string[] = []
      let started!: () => void
      const archiving = new Promise<void>((resolve) => (started = resolve))
      const [a, b] = memoryPair()
      new Link(a, {
        localRole: 'master',
        peerRole: 'worker',
        dialer: true,
        methods: {
          requests: {
            // The master's answer about a capability never comes.
            'apple.entitlements': async (): Promise<never> => {
              if (during === 'refusal') throw new Error('No Apple account')
              started()
              return await new Promise<never>(() => undefined)
            },
          },
          streams: {
            'artifacts.save': (stream, params): void => {
              saves.push((params as { name: string }).name)
              const status = saves.length <= away ? 503 : 201
              stream.on('data', () => undefined)
              stream.once('end', () => {
                void stream
                  .write(Buffer.from(`{"status":${status}}\n{}`))
                  .then(() => stream.end())
              })
            },
          },
        },
      })
      const link = new Link(b, {
        localRole: 'worker',
        peerRole: 'master',
        dialer: false,
        methods: {},
      })
      const runtime = new WorkerRuntime({
        dir,
        db,
        version: '1.0.0',
        link: (): Link => link,
        assignment: (): undefined => undefined,
        keepLogMs,
        appleExec: async (
          _file,
          args,
          options,
        ): Promise<{ code: number; output: string }> => {
          if (!args.includes('archive')) return { code: 1, output: '' }
          if (during === 'entitlements' || during === 'refusal')
            return {
              code: 65,
              output:
                'Provisioning profile "P" doesn\'t include the com.apple.developer.nfc entitlement.',
            }
          options.onLine?.('the archive hangs')
          await new Promise<void>((resolve) => {
            options.signal!.addEventListener('abort', () => resolve())
            started()
          })
          return { code: 143, output: '' }
        },
      })
      const worker = runtime as unknown as {
        prepared: Map<string, unknown>
        service(
          assignment: unknown,
          dir: string,
          say: (text: string) => void,
          method: string,
          args: unknown[],
        ): Promise<unknown>
        releaseStage(key: string): Promise<void>
        artifactContext(
          assignment: unknown,
          dir: string,
          say: () => void,
        ): ArtifactContext
      }
      const key = 'run/build/ios/archive/1'
      const assignment = { key, token: 't', env: {}, uploads: { token: 'u' } }
      worker.prepared.set(key, {
        apple: {
          signing: {
            bundleIds: ['app.example.signed'],
            identity: { name: 'Apple Distribution: Example' },
            profiles: [],
          },
          keychain: 'keychain',
          exportOptions: 'ExportOptions.plist',
          profiles: [],
        },
      })
      const checkout = path.join(dir, 'checkout')
      mkdirSync(checkout)
      const said: string[] = []
      try {
        const own = worker.artifactContext(assignment, checkout, () => {})
        const step = worker.service(
          assignment,
          checkout,
          (text) => said.push(text),
          'apple.archive',
          [null, { project: 'App.xcodeproj', scheme: 'App' }],
        )
        const failed = assert.rejects(
          step,
          during === 'entitlements'
            ? /The stage has ended/
            : during === 'refusal'
              ? /No Apple account/
              : /xcodebuild archive failed/,
        )
        await Promise.race([archiving, failed])
        if (during === 'stop') await runtime.stop()
        await worker.releaseStage(key)
        // What the stage's log and its artifacts hold once it has ended.
        const result = {
          saves: [...saves],
          said: said.join(''),
          own: own.signal.aborted,
        }
        await failed
        return result
      } finally {
        link.close()
        await runtime.stop()
        db.close()
      }
    }

    it('U7.39 is saved before the stage has ended, also when the host is away at first; the stage’s own saves are over', async () => {
      const { saves, said, own } = await archived(1, 8000)
      assert.deepEqual(saves, ['xcodebuild-archive', 'xcodebuild-archive'])
      assert.match(said, /Saved artifact xcodebuild-archive/)
      assert.equal(own, true)
    })

    it('U7.39 is given up after its time while the host stays away, and the stage’s log says so', async () => {
      const { saves, said } = await archived(Infinity, 200)
      assert.deepEqual(saves, ['xcodebuild-archive'])
      assert.match(
        said,
        /The log xcodebuild-archive was not saved: The stage has ended/,
      )
    })

    it('U7.39 is saved too when the stage ends while the archive asks for a capability it failed for', async () => {
      const { saves, said } = await archived(1, 8000, 'entitlements')
      assert.deepEqual(saves, ['xcodebuild-archive', 'xcodebuild-archive'])
      assert.match(said, /Saved artifact xcodebuild-archive/)
    })

    it('U7.39 does not hold up the error when asking for a capability fails while the stage runs', async () => {
      const { saves } = await archived(Infinity, 8000, 'refusal')
      assert.deepEqual(saves, [])
    })

    it('U7.39 is not waited for when the worker stops, whose link is gone', async () => {
      const { said } = await archived(Infinity, 8000, 'stop')
      assert.match(
        said,
        /The log xcodebuild-archive was not saved: The worker is stopping/,
      )
    })

    it('U7.39 is not waited for when the archive runs no tool and saves no log', async () => {
      const dir = root()
      const db = new DatabaseSync(path.join(dir, 'worker.sqlite'))
      const runtime = new WorkerRuntime({
        dir,
        db,
        version: '1.0.0',
        link: (): undefined => undefined,
        assignment: (): undefined => undefined,
        keepLogMs: 60_000,
      })
      const worker = runtime as unknown as {
        stageTools(key: string): { archives: Set<Promise<unknown>> }
        releaseStage(key: string): Promise<void>
      }
      // An archive that waits for the master's answer about entitlements.
      worker.stageTools('key').archives.add(new Promise(() => undefined))
      await worker.releaseStage('key')
      await runtime.stop()
      db.close()
    })
  })

  it('U7.32 a private directory that will not go is logged, not thrown', async function () {
    if (process.getuid?.() === 0) this.skip()
    const dir = path.join(root(), 'stage-locked')
    const locked = path.join(dir, 'locked')
    mkdirSync(locked, { recursive: true })
    writeFileSync(path.join(locked, 'file'), 'x')
    chmodSync(locked, 0o500)
    const lines: string[] = []
    try {
      assert.equal(
        await removePrivateDir(dir, (text) => lines.push(text)),
        false,
      )
      assert.match(lines.join(''), /^Could not remove .*stage-locked: /)
    } finally {
      chmodSync(locked, 0o700)
    }
    assert.equal(await removePrivateDir(dir, (text) => lines.push(text)), true)
    assert.equal(existsSync(dir), false)
  })

  it('names the operating system of each platform', () => {
    assert.equal(platformOs('darwin'), 'macos')
    assert.equal(platformOs('win32'), 'windows')
    assert.equal(platformOs('linux'), 'linux')
    assert.match(osVersion('linux'), /\d/)
    assert.match(osVersion('darwin'), /^\d+\.\d+/)
  })

  it('matches cron entries in a time zone', () => {
    const tz = 'America/Los_Angeles'
    const at = (iso: string): number => Date.parse(iso)
    assert.equal(
      cronMatches(parseCron('0 3 * * *'), at('2026-10-21T10:00:00Z'), tz),
      true,
    )
    assert.equal(
      cronMatches(parseCron('0 3 * * *'), at('2026-10-21T03:00:00Z'), tz),
      false,
    )
    assert.equal(
      cronMatches(
        parseCron('*/15 9-17 * * mon-fri'),
        at('2026-10-21T16:45:00Z'),
        tz,
      ),
      true,
    )
    assert.equal(
      cronMatches(
        parseCron('*/15 9-17 * * mon-fri'),
        at('2026-10-24T16:45:00Z'),
        tz,
      ),
      false,
    )
    assert.equal(
      cronMatches(parseCron('0 0 1 jan *'), at('2027-01-01T08:00:00Z'), tz),
      true,
    )
    assert.equal(
      cronMatches(parseCron('0 12 13 * 5'), at('2026-11-13T20:00:00Z'), tz),
      true,
      'either day field',
    )
    assert.equal(
      cronMatches(parseCron('0 12 13 * 5'), at('2026-11-06T20:00:00Z'), tz),
      true,
      'a Friday',
    )
    assert.equal(
      cronMatches(parseCron('0 12 13 * 5'), at('2026-11-07T20:00:00Z'), tz),
      false,
    )
    assert.equal(
      cronMatches(parseCron('0 0 * * 7'), at('2026-10-25T07:00:00Z'), tz),
      true,
      '7 is Sunday',
    )
    assert.equal(
      cronMatches(parseCron('5,10 * * * *'), at('2026-10-21T10:10:00Z'), tz),
      true,
    )
    for (const bad of [
      '* * * *',
      '61 * * * *',
      '* * * * 8',
      'x * * * *',
      '*/0 * * * *',
      '5-1 * * * *',
    ])
      assert.throws(() => parseCron(bad), /cron|range|step|5-field/i, bad)
  })
})

describe('graph_apps: the schema step, its backfill and its index', () => {
  const graphOf = (workflows: unknown[]): Graph => ({
    apiVersion: 1,
    format: 'pipeline',
    workflows: workflows as Graph['workflows'],
    buildNumbers: {},
    warnings: [],
  })
  const stageOf = (
    name: string,
    publishes: string[] = [],
    buildNumbers: string[] = [],
  ): Record<string, unknown> => ({ name, publishes, buildNumbers })

  it('U7.35 the backfill fills from kept graphs inside SQLite the rows storeGraph would, skipping a graph that is not valid JSON', () => {
    const db = new DatabaseSync(':memory:', {
      enableForeignKeyConstraints: false,
    })
    migrateMaster(db)
    db.exec('PRAGMA foreign_keys=OFF')
    // Back to the schema before graph_apps, with graphs already kept.
    db.exec('DROP TABLE graph_apps')
    db.prepare("UPDATE meta SET value='55' WHERE key='master_schema'").run()
    const graphs: Array<[string, number, string, Graph | string]> = [
      [
        'k1',
        1,
        'build',
        graphOf([
          {
            name: 'build',
            stages: [stageOf('a', ['app.one']), stageOf('b', [], ['app.two'])],
            post: [stageOf('always', ['app.three'], ['app.one'])],
          },
          // Another workflow's stages are not the graph's own.
          { name: 'other', stages: [stageOf('c', ['app.nope'])], post: [] },
        ]),
      ],
      [
        'k2',
        2,
        'release',
        graphOf([
          { name: 'release', stages: [stageOf('ship')], post: [] },
          { name: 'build', stages: [stageOf('x', ['app.four'])], post: [] },
        ]),
      ],
      [
        'k3',
        2,
        'build',
        graphOf([
          { name: 'build', stages: [stageOf('x', ['app.four'])], post: [] },
        ]),
      ],
      ['k4', 1, 'build', '{"workflows": [not json'],
    ]
    const insert = db.prepare(
      "INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,?,'master','c',?,?,0)",
    )
    for (const [key, project, workflow, graph] of graphs)
      insert.run(
        key,
        project,
        workflow,
        typeof graph === 'string' ? graph : JSON.stringify(graph),
      )
    // The step reads no graph into JavaScript: it prepares no statement.
    const exec = db.exec.bind(db)
    const watched = new Proxy(db, {
      get(target, property): unknown {
        if (property === 'exec') return exec
        if (property === 'prepare')
          return (sql: string) => {
            if (/graph\b/.test(sql) && /FROM graphs/.test(sql))
              throw new Error(`read graph text: ${sql}`)
            return target.prepare(sql)
          }
        const value = Reflect.get(target, property) as unknown
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value
      },
    })
    migrateMaster(watched)
    const expected = graphs
      .filter(([, , , graph]) => typeof graph !== 'string')
      .flatMap(([key, project, workflow, graph]) =>
        graphApps(graph as Graph, workflow).map(([app, kind]) => ({
          project_id: project,
          graph_key: key,
          app,
          kind,
        })),
      )
    const order = (rows: Array<Record<string, unknown>>): string[] =>
      rows.map((row) => JSON.stringify(row)).sort()
    assert.deepEqual(
      order(
        db
          .prepare('SELECT project_id,graph_key,app,kind FROM graph_apps')
          .all()
          .map((row) => ({ ...row })),
      ),
      order(expected),
    )
    assert.deepEqual(
      order(expected.filter((row) => row.graph_key === 'k1')),
      order([
        { project_id: 1, graph_key: 'k1', app: 'app.one', kind: 'publishes' },
        { project_id: 1, graph_key: 'k1', app: 'app.two', kind: 'numbers' },
        { project_id: 1, graph_key: 'k1', app: 'app.three', kind: 'publishes' },
        { project_id: 1, graph_key: 'k1', app: 'app.one', kind: 'numbers' },
      ]),
    )
    assert.equal(expected.filter((row) => row.graph_key === 'k2').length, 0)
    // Running it again adds nothing.
    backfillGraphApps(db)
    assert.equal(
      Number(db.prepare('SELECT COUNT(*) n FROM graph_apps').get()!.n),
      expected.length,
    )
  })

  it('U7.36 a graph delete finds its graph_apps rows by the graph_apps_graph index', () => {
    const db = new DatabaseSync(':memory:')
    migrateMaster(db)
    const plan = db
      .prepare('EXPLAIN QUERY PLAN DELETE FROM graph_apps WHERE graph_key=?')
      .all('k')
      .map((row) => String(row.detail))
    assert(
      plan.some((detail) => detail.includes('graph_apps_graph')),
      plan.join('\n'),
    )
  })
})

describe('Setup branch probe: when a setup carries it, and the map the master keeps', () => {
  const ALPHA = 'com.example.alpha'
  const BETA = 'com.example.beta'
  const listing: MirrorBranch[] = [
    { name: 'feature/b', at: 4 },
    { name: 'develop', at: 3 },
    { name: 'wip/x', at: 2 },
    { name: 'master', at: 1 },
  ]
  /** The rules allow these, newest first: wip/x has no rule. */
  const allowedBranches = ['feature/b', 'develop', 'master']

  function probing(): {
    h: SchedulerHarness
    calls: { branches: number; last: number }
    mirror: {
      last: MirrorBranch[] | undefined
      branches: () => Promise<MirrorBranch[]>
    }
  } {
    const calls = { branches: 0, last: 0 }
    const mirror = {
      last: undefined as MirrorBranch[] | undefined,
      branches: async (): Promise<MirrorBranch[]> => {
        mirror.last = listing
        return listing
      },
    }
    const h = new SchedulerHarness({
      mirrors: {
        ensure: async (
          _project: string,
          _repository: string,
          want?: { commit?: string },
        ) => want?.commit ?? 'c0ffee',
        file: async () => undefined,
        branches: async () => {
          calls.branches += 1
          return await mirror.branches()
        },
        lastBranches: () => {
          calls.last += 1
          return mirror.last
        },
      } as never,
      project: {
        apps: [ALPHA, BETA].map((bundleId, id) => ({
          id,
          bundleId,
          name: bundleId,
          platforms: ['android'],
        })),
        rules: [
          { pattern: 'master', mode: 'automatic' },
          { pattern: 'develop', mode: 'request' },
          { pattern: 'feature/*', mode: 'request' },
        ] as never,
      },
    })
    h.worker({ name: 'w1', slots: 4 })
    return { h, calls, mirror }
  }

  /** The setup assignment the run's setup was sent, once it is sent. */
  async function sent(h: SchedulerHarness, id: string): Promise<Json> {
    const find = (): Json =>
      h.sent.find(
        (entry) =>
          entry.method === 'setup.run' && (entry.params as Json).job === id,
      )?.params
    for (let i = 0; i < 10 && find() == null; i++) await h.scheduler.settle()
    assert(find() != null, `run ${id}'s setup was sent`)
    return find()
  }

  const graph = (app: string): Graph =>
    ({
      apiVersion: 1,
      format: 'pipeline',
      buildNumbers: {},
      warnings: [],
      workflows: [
        {
          name: 'build',
          triggers: [{ request: true }],
          params: {},
          env: {},
          timeout: 3600,
          concurrency: { group: 'build', cancelPrevious: false },
          keep: { stashes: 10 },
          failFast: false,
          post: [],
          stages: [
            new SchedulerHarness().stage({
              name: 'build',
              on: 'linux',
              run: 'build',
              publishes: [app],
            }),
          ],
        },
      ],
    }) as unknown as Graph

  const map = (h: SchedulerHarness): Json => {
    const row = h.db
      .prepare(
        "SELECT branch,commit_sha,checked,allowed FROM app_branches WHERE project_id=1 AND workflow='build'",
      )
      .get()
    return row == null
      ? undefined
      : {
          branch: row.branch,
          commit: row.commit_sha,
          checked: JSON.parse(String(row.checked)),
          allowed: JSON.parse(String(row.allowed)),
        }
  }

  it("a workflow's first run carries the rule-allowed branches from prepare's listing and the app IDs; what it names beyond them is dropped", async () => {
    const { h, calls } = probing()
    const id = h.setupRun({ branch: 'feature/b', commit: 'c1' })
    const assignment = await sent(h, id)
    assert.deepEqual(assignment.probe, {
      branches: allowedBranches,
      apps: [ALPHA, BETA],
    })
    assert.equal(calls.branches, 1, "prepare's listing")
    assert.equal(calls.last, 0)
    h.setupDone(id, {
      status: 'succeeded',
      value: graph(ALPHA) as Json,
      probe: {
        checked: ['feature/b', 'develop', 'master', 'wip/x', 'evil', 'master'],
        allowed: {
          [ALPHA]: ['feature/b', 'master', 'evil', 'wip/x'],
          [BETA]: ['develop', 'nowhere'],
          'com.example.other': ['master'],
        },
      },
    })
    assert.deepEqual(map(h), {
      branch: 'feature/b',
      commit: 'c1',
      checked: allowedBranches,
      allowed: { [ALPHA]: ['feature/b', 'master'], [BETA]: ['develop'] },
    })
    // Another feature-branch run carries none while the map exists.
    const feature = h.setupRun({ branch: 'feature/b', commit: 'c1' })
    assert.equal((await sent(h, feature)).probe, undefined)
    const again = h.setupRun({ branch: 'develop', commit: 'c1' })
    assert.equal((await sent(h, again)).probe, undefined)
  })

  it('a default-branch run probes once per commit; its map replaces a feature-branch row, and a feature-branch map never replaces it', async () => {
    const { h } = probing()
    // Both are the workflow's first runs, so both carry a probe.
    const feature = h.setupRun({ branch: 'feature/b', commit: 'c1' })
    const master = h.setupRun({ branch: 'master', commit: 'c2' })
    assert.notEqual((await sent(h, feature)).probe, undefined)
    assert.notEqual((await sent(h, master)).probe, undefined)
    const found = (app: string, branches: string[]): Json => ({
      checked: allowedBranches,
      allowed: { [app]: branches },
    })
    h.setupDone(feature, {
      status: 'succeeded',
      value: graph(ALPHA) as Json,
      probe: found(ALPHA, ['feature/b']),
    })
    assert.equal(map(h).branch, 'feature/b')
    h.setupDone(master, {
      status: 'succeeded',
      value: graph(ALPHA) as Json,
      probe: found(ALPHA, ['master']),
    })
    assert.deepEqual(map(h), {
      branch: 'master',
      commit: 'c2',
      checked: allowedBranches,
      allowed: { [ALPHA]: ['master'], [BETA]: [] },
    })
    // A second default-branch run on the same commit carries none; a new commit does.
    const same = h.setupRun({ branch: 'master', commit: 'c2' })
    assert.equal((await sent(h, same)).probe, undefined)
    const next = h.setupRun({ branch: 'master', commit: 'c3' })
    assert.notEqual((await sent(h, next)).probe, undefined)
    // A feature-branch map, made while there was none, never replaces the default branch's.
    const late = h.setupRun({ branch: 'feature/b', commit: 'c4' })
    await sent(h, late)
    ;(h.scheduler as unknown as { probes: Map<string, unknown> }).probes.set(
      late,
      { branches: allowedBranches, apps: [ALPHA, BETA] },
    )
    h.setupDone(late, {
      status: 'succeeded',
      value: graph(ALPHA) as Json,
      probe: found(ALPHA, ['feature/b']),
    })
    assert.equal(map(h).branch, 'master')
    assert.deepEqual(map(h).allowed[ALPHA], ['master'])
    // A probe the setup was never sent is dropped, and a failed setup keeps no map.
    h.setupDone(same, {
      status: 'succeeded',
      value: graph(ALPHA) as Json,
      probe: found(ALPHA, ['develop']),
    })
    h.setupDone(next, {
      status: 'failed',
      reason: 'Setup failed',
      probe: found(ALPHA, ['develop']),
    })
    assert.deepEqual(map(h).allowed[ALPHA], ['master'])
    // Another workflow has its own map: its first run probes.
    const other = h.setupRun({ workflow: 'release', commit: 'c2' })
    assert.notEqual((await sent(h, other)).probe, undefined)
  })

  it("a setup whose job skipped prepare takes the mirror's last listing without a fetch, and carries none without one; setup never awaits", async () => {
    const { h, calls, mirror } = probing()
    const first = h.setupRun({ branch: 'master', commit: 'c1' })
    await sent(h, first)
    assert.equal(calls.branches, 1)
    h.setupDone(first, { status: 'failed', reason: 'Setup failed' })
    // From here a fetch fails the test.
    mirror.branches = async (): Promise<MirrorBranch[]> =>
      assert.fail('the setup fetched branches')
    mirror.last = [
      { name: 'develop', at: 9 },
      { name: 'master', at: 1 },
    ]
    assert.notEqual(
      (h.scheduler as unknown as { setup: () => unknown }).setup.constructor
        .name,
      'AsyncFunction',
    )
    // The commit is ensured, so the run goes straight to its setup, which
    // assigns it within the call.
    const second = h.setupRun({ branch: 'master', commit: 'c1' })
    const row = h.db.prepare('SELECT * FROM jobs WHERE id=?').get(second)
    const returned = (
      h.scheduler as unknown as { setup: (job: unknown) => unknown }
    ).setup(row)
    assert.equal(returned, undefined)
    const assignment = h.sent.find(
      (entry) =>
        entry.method === 'setup.run' && (entry.params as Json).job === second,
    )?.params as Json
    assert.deepEqual(assignment.probe, {
      branches: ['develop', 'master'],
      apps: [ALPHA, BETA],
    })
    assert.equal(calls.branches, 1, 'no fetch')
    assert(calls.last >= 1)
    h.setupDone(second, { status: 'failed', reason: 'Setup failed' })
    mirror.last = undefined
    const third = h.setupRun({ branch: 'master', commit: 'c1' })
    assert.equal((await sent(h, third)).probe, undefined)
    assert.equal(calls.branches, 1)
  })

  it('a workflow whose last setup on a branch listed no app ID lists no branches and probes no more there, until a setup there lists one', async () => {
    const { h, calls } = probing()
    const lists = (apps: string[]): Graph => {
      const value = JSON.parse(JSON.stringify(graph(ALPHA))) as Json
      value.workflows[0].stages[0].publishes = apps
      return value as Graph
    }
    const first = h.setupRun({ branch: 'master', commit: 'c1' })
    assert.notEqual((await sent(h, first)).probe, undefined, 'its first run')
    // The setup lists no app ID, so its probe reports nothing.
    h.setupDone(first, { status: 'succeeded', value: lists([]) as Json })
    assert.equal(map(h), undefined)
    const second = h.setupRun({ branch: 'master', commit: 'c2' })
    assert.equal((await sent(h, second)).probe, undefined)
    assert.equal(calls.branches, 1, 'prepare listed no branches for it')
    // Another branch has no setup of it yet: its first run there probes.
    const develop = h.setupRun({ branch: 'develop', commit: 'c3' })
    assert.notEqual((await sent(h, develop)).probe, undefined)
    h.setupDone(develop, { status: 'failed', reason: 'Setup failed' })
    // Once a setup on master lists one, the next run there probes.
    h.setupDone(second, { status: 'succeeded', value: lists([ALPHA]) as Json })
    const third = h.setupRun({ branch: 'master', commit: 'c4' })
    assert.notEqual((await sent(h, third)).probe, undefined)
  })

  it('a project with no app IDs, or a listing with no allowed branch, probes nothing', async () => {
    const plain = new SchedulerHarness()
    plain.worker({ name: 'w1' })
    const id = plain.setupRun()
    assert.equal((await sent(plain, id)).probe, undefined)
    const { h, mirror } = probing()
    mirror.branches = async (): Promise<MirrorBranch[]> => [
      { name: 'wip/x', at: 1 },
    ]
    const none = h.setupRun({ branch: 'master', commit: 'c1' })
    assert.equal((await sent(h, none)).probe, undefined)
  })
})
