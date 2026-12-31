import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import { UPDATE_REQUEST } from '../node/service.js'
import { releasePlatform } from '../release/install.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { version } from '../version.js'
import { clusterCheck, formatCheck, type NodeCheck } from './clusterCheck.js'
import { nodeViews } from './reads.js'
import type { Master } from './runtime.js'
import type { UpdateState } from './updates.js'

/** A release many minor versions after the one these nodes run. */
const NEXT = `${version.split('.')[0]}.99.0`

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'skew-'))

/** Stores NEXT, a tarball with only the entry points, and makes it current. */
async function release(master: Master, dir: string): Promise<void> {
  const name = `mason-${NEXT}-${releasePlatform()}`
  const files = path.join(dir, 'release')
  for (const file of [
    'bin/mason',
    'bin/masond',
    'bin/mason-engine',
    'lib/cli.js',
  ]) {
    mkdirSync(path.dirname(path.join(dir, name, file)), { recursive: true })
    writeFileSync(path.join(dir, name, file), '#!/bin/sh\n', { mode: 0o755 })
  }
  mkdirSync(files)
  execFileSync('tar', [
    '-czf',
    path.join(files, `${name}.tar.gz`),
    '-C',
    dir,
    name,
  ])
  writeFileSync(path.join(files, 'install.sh'), '#!/bin/sh\n')
  writeFileSync(
    path.join(files, 'SHA256SUMS'),
    [`${name}.tar.gz`, 'install.sh']
      .map(
        (file) =>
          `${createHash('sha256')
            .update(readFileSync(path.join(files, file)))
            .digest('hex')}  ${file}\n`,
      )
      .join(''),
  )
  await master.releases.add(files)
  master.releases.setCurrent(NEXT)
}

/** Starts a run of one stage, which lasts until `gate` exists. */
async function hold(c: Cluster, gate: string): Promise<string> {
  const repo = c.repo('fixtures/skew')
  repo.commit({
    'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', run: build })
}
export async function build(ctx: Stage) {
  await ctx.sh("while [ ! -e '${gate}' ]; do sleep 0.05; done")
}
`,
  })
  c.master.master!.saveProject({ role: 'admin', label: 'test' }, 'skew', {
    repository: repo.url,
    rules: [{ pattern: 'master', mode: 'request' }],
  })
  return await request(c)
}

async function request(c: Cluster): Promise<string> {
  const created = await c.api('POST', '/api/v2/runs', { project: 'skew' })
  assert.equal(created.status, 202, created.text)
  return created.json.id
}

const stage = (c: Cluster, run: string): string | undefined =>
  (
    c.master
      .master!.database.db.prepare(
        "SELECT status FROM job_stages WHERE job_id=? AND name='build'",
      )
      .get(run) as { status: string } | undefined
  )?.status

const reach = async (
  c: Cluster,
  run: string,
  status: string,
): Promise<void> => {
  await c.until(() => stage(c, run) === status, 60_000, `the stage ${status}`)
}

const checked = async (c: Cluster, name: string): Promise<NodeCheck> =>
  (await clusterCheck(c.master.master!)).nodes.find(
    (node) => node.name === name,
  )!

/**
 * The host's updater installed NEXT and restarted it: it links again on
 * that version, and syncs. Until it has, the check shows it as updating.
 * This process runs one version, so the link is told so.
 */
async function comeBack(c: Cluster, name: string): Promise<void> {
  const { registry, database } = c.master.master!
  const fingerprint = c.fingerprint(name)
  rmSync(path.join(c.hosts.get(name)!.dir, UPDATE_REQUEST))
  registry.link(fingerprint)!.close()
  const link = await c.until(
    () => registry.link(fingerprint),
    20_000,
    'the host to link again',
  )
  link.peer!.version = NEXT
  database.db
    .prepare('UPDATE nodes SET version=? WHERE fingerprint=?')
    .run(NEXT, fingerprint)
  const host = c.hosts.get(name)!
  await c.until(
    () => host.status().sync?.online,
    20_000,
    'the host to sync again',
  )
}

describe('Nodes many versions apart', function () {
  this.timeout(180_000)
  let c: Cluster | undefined
  afterEach(async () => {
    await c?.close()
    c = undefined
  })

  it('busy worker: it stays linked and in the mesh, is not sent the release, and gets it once idle', async () => {
    const dir = root()
    const gate = path.join(dir, 'gate')
    const prefix = path.join(dir, 'app')
    let restarts = 0
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [
        {
          name: 'w',
          type: 'linux',
          workerOptions: {
            install: {
              kind: 'user',
              appRoot: path.join(prefix, version),
              prefix,
              bindir: path.join(dir, 'bin'),
            },
            restart: (): void => {
              restarts++
            },
          },
        },
      ],
    })
    const master = c.master.master!
    const fingerprint = c.fingerprint('w')
    const run = await hold(c, gate)
    await reach(c, run, 'running')
    await release(master, dir)
    const link = master.registry.link(fingerprint)
    await master.updates.tick()
    await master.updates.tick()
    assert.equal(master.updates.state(fingerprint), undefined)
    assert.equal(master.registry.link(fingerprint), link)
    const member = master.mesh
      .status()
      .members.find(
        (entry) => entry.name === master.registry.get(fingerprint)!.meshName,
      )
    assert.equal(member?.version, version)
    // The mesh list a member is pushed names it, whatever is current.
    assert.deepEqual(
      master.mesh
        .peers()
        .map((peer) => peer.name)
        .includes(member!.name),
      true,
    )
    writeFileSync(gate, '')
    await reach(c, run, 'succeeded')
    await c.until(
      () => {
        void master.updates.tick()
        return master.updates.state(fingerprint)?.status === 'installed'
      },
      30_000,
      'the worker to take the release',
    )
    assert.equal(readlinkSync(path.join(prefix, 'current')), NEXT)
    await c.until(() => restarts === 1, 5000, 'its restart')
  })

  it('shared computer: the host waits for the worker’s stage, then the worker takes none until the host is back', async () => {
    const dir = root()
    const gate = path.join(dir, 'gate')
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [{ name: 'w', type: 'linux' }],
    })
    const host = await c.startHost('h', { updaterExists: () => true })
    const asked = (): boolean => existsSync(path.join(host.dir, UPDATE_REQUEST))
    const master = c.master.master!
    const fingerprint = c.fingerprint('h')
    // Its updater would restart the worker too.
    master.registry.link(fingerprint)!.peer!.version = '2.17.0'
    const first = await hold(c, gate)
    await reach(c, first, 'running')
    await release(master, dir)
    await master.updates.tick()
    assert(!asked())
    assert.equal(master.updates.state(fingerprint), undefined)
    assert.equal(master.updates.waitsFor(fingerprint), 'w')
    writeFileSync(gate, '')
    await reach(c, first, 'succeeded')
    await master.updates.tick()
    assert(asked())
    assert(master.updates.holds(c.fingerprint('w')))
    // Its next run finds the worker held, and unsent the release.
    const second = await request(c)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await master.updates.tick()
    assert(!master.scheduler.busy(c.fingerprint('w')))
    assert.equal(master.updates.state(c.fingerprint('w')), undefined)
    await comeBack(c, 'h')
    // The worker's own update comes next; without one it takes the stage.
    const push = master.updates.push.bind(master.updates)
    master.updates.push = async (): Promise<UpdateState> => ({
      version: NEXT,
      status: 'failed',
      at: 0,
    })
    await master.updates.tick()
    master.updates.push = push
    assert.equal(master.updates.state(fingerprint)?.status, 'installed')
    assert(!master.updates.holds(c.fingerprint('w')))
    await reach(c, second, 'succeeded')
  })

  it('hand-installed host: it writes the request, shows as updating, and is installed when it links again', async () => {
    const dir = root()
    c = await cluster(path.join(dir, 'cluster'), { workers: [] })
    const host = await c.startHost('h', { updaterExists: () => true })
    const master = c.master.master!
    const fingerprint = c.fingerprint('h')
    await release(master, dir)
    await master.updates.tick()
    const request = JSON.parse(
      readFileSync(path.join(host.dir, UPDATE_REQUEST), 'utf8'),
    ) as { version: string }
    assert.equal(request.version, NEXT)
    const report = await clusterCheck(master)
    assert.deepEqual(report.nodes[0]!.problems, [])
    assert.equal(report.nodes[0]!.updating, NEXT)
    assert.match(
      formatCheck(report),
      new RegExp(`… host {3}h .*updating to ${NEXT}`),
    )
    const listed = (await c.api('GET', '/api/v2/nodes')).json as Array<{
      update?: { status: string; version: string }
    }>
    assert.equal(listed[0]!.update?.status, 'sending')
    await comeBack(c, 'h')
    await master.updates.tick()
    assert.equal(master.updates.state(fingerprint)?.status, 'installed')
    assert.equal((await checked(c, 'h')).updating, undefined)
  })

  it('hand-installed host without an updater: the check gives the command that adds one', async () => {
    const dir = root()
    c = await cluster(path.join(dir, 'cluster'), { workers: [] })
    const host = await c.startHost('h', { updaterExists: () => false })
    const master = c.master.master!
    await release(master, dir)
    await master.updates.tick()
    const problem = (await checked(c, 'h')).problems.find((line) =>
      line.startsWith('could not update'),
    )
    assert.match(
      problem!,
      /^could not update to \S+: This node updates only by hand: its service has no updater\. Run this on it once: sudo masond host --install /,
    )
    assert(problem!.includes(` --data ${host.dir}`))
    // The nodes list shows it too, and scans the stored releases once for all.
    const current = master.releases.current.bind(master.releases)
    let reads = 0
    master.releases.current = (): string | undefined => {
      reads++
      return current()
    }
    const list = master.registry.list.bind(master.registry)
    master.registry.list = (): ReturnType<typeof list> =>
      Array.from({ length: 20 }, () => list()[0]!)
    try {
      const views = nodeViews(master) as Array<{
        update?: { status: string }
      }>
      assert.equal(views.length, 20)
      assert(views.every((view) => view.update?.status === 'failed'))
      assert.equal(reads, 1)
    } finally {
      master.registry.list = list
      master.releases.current = current
    }
  })
})
