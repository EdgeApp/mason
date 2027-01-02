import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import type { Graph, GraphWorkflow } from '../pipeline/graph.js'
import { SchedulerHarness } from '../test/schedulerHarness.js'
import { BuildNumbers } from './buildNumbers.js'
import { REPLACED } from './commitStatuses.js'
import { MasterDatabase } from './database.js'
import { Jobs } from './jobs.js'
import { Mirrors } from './mirrors.js'
import { Poller } from './poller.js'
import { Projects, type Project } from './projects.js'
import { MAX_SOURCES, Pushes, type PushResult } from './pushes.js'
import { Retention } from './retention.js'
import { localOperator } from './roles.js'
import type { SchedulerOptions } from './scheduler.js'

const commit = (n: number): string => n.toString(16).padStart(40, 'c')

/** A mirror whose commits are maps of file to text; `throws` fails every read. */
class FakeMirrors {
  readonly commits = new Map<string, Record<string, string>>()
  throws = false
  hang = false
  reads = 0
  async ensure(): Promise<string | undefined> {
    if (this.hang) await new Promise(() => undefined)
    return undefined
  }
  /** Entries other than regular files, by commit: a path and its mode. */
  readonly special = new Map<string, Record<string, string>>()
  async tree(
    _project: string,
    _repository: string,
    at: string,
    dir: string,
  ): Promise<Array<{ mode: string; name: string }> | undefined> {
    const prefix = dir === '' ? '' : `${dir}/`
    const entries = new Map<string, string>()
    for (const file of Object.keys(this.commits.get(at) ?? {}))
      if (file.startsWith(prefix)) {
        const [name, ...rest] = file.slice(prefix.length).split('/')
        entries.set(name!, rest.length === 0 ? '100644' : '040000')
      }
    for (const [file, mode] of Object.entries(this.special.get(at) ?? {}))
      if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
        entries.set(file.slice(prefix.length), mode)
    if (dir !== '' && entries.size === 0) return undefined
    return [...entries].map(([name, mode]) => ({ mode, name }))
  }
  async file(
    _project: string,
    _repository: string,
    at: string,
    file: string,
    maxBytes: number,
  ): Promise<{ blob: string; text?: string } | undefined> {
    this.reads++
    if (this.throws) throw new Error('git show failed: maxBuffer exceeded')
    const text = this.commits.get(at)?.[file]
    if (text == null) return undefined
    const blob = createHash('sha1').update(text).digest('hex')
    return Buffer.byteLength(text) > maxBytes ? { blob } : { blob, text }
  }
}

const computed = `import { B } from './ci/b.ts'
export function setup(m) {
  m.workflow('build', { triggers: [{ push: true, branches: B }] }, () => {})
}
`
const graph = (branches: string[]): Graph =>
  ({
    apiVersion: 1,
    format: 'pipeline',
    workflows: [{ name: 'build', triggers: [{ push: true, branches }] }],
    buildNumbers: {},
    warnings: [],
  }) as unknown as Graph

function setup(): {
  master: MasterDatabase
  projects: Projects
  mirrors: FakeMirrors
  pushes: Pushes
  project: () => Project
} {
  const master = new MasterDatabase(new DatabaseSync(':memory:'))
  const projects = new Projects(master)
  projects.save(localOperator, 'p', {
    repository: 'https://github.com/a/b',
    format: 'pipeline',
  })
  projects.setRules(localOperator, 'p', [{ pattern: '**', mode: 'automatic' }])
  const mirrors = new FakeMirrors()
  const pushes = new Pushes({
    master,
    jobs: new Jobs(master, projects),
    mirrors,
    fetchMs: 100,
  })
  return { master, projects, mirrors, pushes, project: () => projects.get('p') }
}

describe('Push decisions', () => {
  it('M1 records whether a branch’s build runs when a device is registered, even when its sources cannot be hashed', async () => {
    const { master, mirrors, pushes, project } = setup()
    mirrors.commits.set(commit(1), {
      'Masonfile.ts': 'export function setup(m) {}\n',
    })
    mirrors.commits.set(commit(2), {
      'Masonfile.ts': `import { readFile } from 'node:fs/promises'\nexport function setup(m) {}\n`,
    })
    const recorded = async (at: string, built: Graph): Promise<unknown> => {
      pushes.remember(project(), 'main', at, built)
      await pushes.settled()
      return master.db
        .prepare(
          "SELECT device_registered FROM automatic_branches WHERE branch='main'",
        )
        .get()?.device_registered
    }
    const device = graph(['main'])
    device.workflows[0]!.triggers.push({ deviceRegistered: true })
    assert.equal(typeof (await recorded(commit(1), device)), 'number')
    assert.equal(await recorded(commit(1), graph(['main'])), null)
    // A Masonfile that imports node: keeps no push triggers, but the flag.
    assert.equal(typeof (await recorded(commit(2), device)), 'number')
    assert.equal(
      master.db.prepare('SELECT 1 FROM push_triggers').get(),
      undefined,
    )
  })

  it('M1 leaves a push to setup when the mirror fails or does not answer in time, never taking it for no Masonfile', async () => {
    const { mirrors, pushes, project } = setup()
    mirrors.throws = true
    const failed = await pushes.schedule(project(), 'a', commit(1))
    assert.equal(failed.status, 'scheduled')
    assert.equal(failed.by, 'setup')
    mirrors.throws = false
    mirrors.hang = true
    const started = Date.now()
    const slow = await pushes.schedule(project(), 'b', commit(2))
    assert.equal(slow.by, 'setup')
    assert.equal(slow.status, 'scheduled')
    assert(Date.now() - started < 5000)
  })

  it('M1 decides a skipped push again once the project looks for its Masonfile elsewhere', async () => {
    const { mirrors, projects, pushes, project } = setup()
    mirrors.commits.set(commit(1), {
      'tools/Masonfile.ts': `export function setup(m) { m.stage('a', { run: a }) }\nexport async function a() {}`,
    })
    assert.deepEqual(await pushes.schedule(project(), 'main', commit(1)), {
      status: 'ignored',
      reason: `${commit(1).slice(0, 12)} has no Masonfile`,
      by: 'none',
    })
    // The same commit is not read again while nothing changed.
    const reads = mirrors.reads
    assert.equal(
      (await pushes.schedule(project(), 'main', commit(1))).by,
      undefined,
    )
    assert.equal(mirrors.reads, reads)
    projects.save(localOperator, 'p', { entrypoint: 'tools/Masonfile.ts' })
    const found = await pushes.schedule(project(), 'main', commit(1))
    assert.equal(found.status, 'scheduled')
    assert.equal(found.by, 'source')
  })

  it('M1 leaves a missing Masonfile to setup where a node could still find it: another case, or through a symlink or submodule', async () => {
    const { mirrors, projects, pushes, project } = setup()
    const masonfile = `export function setup(m) { m.stage('a', { run: a }) }\nexport async function a() {}`
    // A Mac's file system ignores case.
    mirrors.commits.set(commit(1), { 'masonfile.ts': masonfile })
    const lower = await pushes.schedule(project(), 'a', commit(1))
    assert.equal(lower.by, 'setup')
    assert.equal(lower.status, 'scheduled')
    projects.save(localOperator, 'p', { entrypoint: 'ci/Masonfile.ts' })
    // A symlinked directory, or a submodule, on the way.
    mirrors.commits.set(commit(2), { 'real/Masonfile.ts': masonfile })
    mirrors.special.set(commit(2), { ci: '120000' })
    assert.equal((await pushes.schedule(project(), 'b', commit(2))).by, 'setup')
    mirrors.special.set(commit(2), { ci: '160000' })
    assert.equal((await pushes.schedule(project(), 'c', commit(2))).by, 'setup')
    // A directory of another case.
    mirrors.commits.set(commit(3), { 'CI/Masonfile.ts': masonfile })
    assert.equal((await pushes.schedule(project(), 'd', commit(3))).by, 'setup')
    // Truly absent, or a directory that lacks it: no Masonfile.
    mirrors.commits.set(commit(4), { 'ci/other.ts': '', 'README.md': '' })
    assert.equal((await pushes.schedule(project(), 'e', commit(4))).by, 'none')
    mirrors.commits.set(commit(5), { 'README.md': '' })
    assert.equal((await pushes.schedule(project(), 'f', commit(5))).by, 'none')
  })

  it('M1 a Masonfile too large to read here is left to setup', async () => {
    const { mirrors, pushes, project } = setup()
    mirrors.commits.set(commit(1), {
      'Masonfile.ts': `// ${'x'.repeat(300 * 1024)}\nexport function setup(m) { m.workflow('build', { triggers: [{ push: true, branches: [] }] }, () => {}) }`,
    })
    assert.equal(
      (await pushes.schedule(project(), 'main', commit(1))).by,
      'setup',
    )
  })

  it('M1 the cache key follows imports of imports and deleted imports, and is never kept for packages, large files or too many files', async () => {
    const { master, mirrors, pushes, project } = setup()
    const cached = (): unknown =>
      master.db.prepare('SELECT sources FROM push_triggers').get()?.sources
    // Each scheduled run ends at once, so the branch is never busy.
    const schedule = async (n: number): Promise<PushResult> => {
      const result = await pushes.schedule(project(), 'feature/a', commit(n))
      master.db.prepare("UPDATE jobs SET status='failed'").run()
      return result
    }
    const remember = async (at: string): Promise<void> => {
      pushes.remember(project(), 'feature/a', at, graph(['main']))
      await pushes.settled()
    }
    const decide = async (
      n: number,
      files: Record<string, string>,
    ): Promise<PushResult> => {
      mirrors.commits.set(commit(n), files)
      return await schedule(n)
    }
    const base = {
      'Masonfile.ts': computed,
      'ci/b.ts': `import { names } from './names.ts'\nexport const B = names\n`,
      'ci/names.ts': `export const names = ['main']\n`,
    }
    mirrors.commits.set(commit(1), base)
    await remember(commit(1))
    assert.equal(typeof cached(), 'string')
    // Unchanged sources decide from the cache.
    assert.equal((await decide(2, { ...base, 'x.txt': 'x' })).by, 'cache')
    // A changed import of an import does not.
    assert.equal(
      (
        await decide(3, {
          ...base,
          'ci/names.ts': `export const names = ['main', 'feature/**']\n`,
        })
      ).by,
      'setup',
    )
    await remember(commit(1))
    // Nor does a deleted import, which may be reached another way: nothing is kept for it.
    const deleted: Record<string, string> = { ...base }
    delete deleted['ci/names.ts']
    assert.equal((await decide(4, deleted)).by, 'setup')
    await remember(commit(4))
    assert.equal(cached(), undefined)
    await remember(commit(1))
    // A package's code is not in the hashed files: nothing is kept.
    for (const [n, files] of [
      [
        5,
        { ...base, 'ci/b.ts': `import x from 'lodash'\nexport const B = x\n` },
      ],
      [
        6,
        {
          ...base,
          'ci/b.ts': `import x from '#branches'\nexport const B = x\n`,
        },
      ],
      [7, { ...base, 'ci/b.ts': `export const B = require(name)\n` }],
      [8, { ...base, 'ci/names.ts': `// ${'n'.repeat(300 * 1024)}\n` }],
      [9, { ...base, 'ci/b.ts': `import x from '../../outside.ts'\n` }],
    ] as const) {
      mirrors.commits.set(commit(n), files)
      await remember(commit(n))
      assert.equal(cached(), undefined, `commit ${n}`)
      assert.equal((await schedule(n)).by, 'setup')
      await remember(commit(1))
    }
    // Nor for a built-in that reads files, or code that reaches the process.
    for (const [n, b] of [
      [
        10,
        `import { readFileSync } from 'node:fs'\nexport const B = [String(readFileSync('x'))]\n`,
      ],
      [12, `export const B = [process.env.X ?? 'main']\n`],
      [13, `export const B = (await import('./names.ts')).names\n`],
    ] as const) {
      mirrors.commits.set(commit(n), { ...base, 'ci/b.ts': b })
      await remember(commit(n))
      assert.equal(cached(), undefined, `commit ${n}`)
    }
    // A JSON import is hashed like any file.
    mirrors.commits.set(commit(14), {
      ...base,
      'ci/b.ts': `import names from './names.json' with { type: 'json' }\nexport const B = names\n`,
      'ci/names.json': '["main"]',
    })
    await remember(commit(14))
    assert.equal(typeof cached(), 'string')
    // More files than the cap: nothing is kept.
    const chain: Record<string, string> = {
      'Masonfile.ts': computed,
      'ci/b.ts': `import './f0.ts'\nexport const B = ['main']\n`,
    }
    for (let i = 0; i < MAX_SOURCES; i++)
      chain[`ci/f${i}.ts`] = `import './f${i + 1}.ts'\n`
    mirrors.commits.set(commit(11), chain)
    await remember(commit(11))
    assert.equal(cached(), undefined)
  })

  it('M1 the mirror reads only regular files: a symlink or a submodule throws, a path through a symlinked directory is missing', async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'mirror-'),
    )
    const work = path.join(root, 'work')
    mkdirSync(path.join(work, 'ci'), { recursive: true })
    mkdirSync(path.join(work, 'shared-real'))
    const git = (...args: string[]): string =>
      execFileSync('git', args, {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        },
      }).trim()
    git('init', '-q', '-b', 'main')
    writeFileSync(path.join(work, 'ci', 'Masonfile.ts'), 'export const a = 1\n')
    writeFileSync(
      path.join(work, 'shared-real', 'x.ts'),
      'export const x = 1\n',
    )
    symlinkSync('ci/Masonfile.ts', path.join(work, 'Masonfile.ts'))
    symlinkSync('shared-real', path.join(work, 'shared'))
    git('add', '-A')
    git(
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${'1'.repeat(40)},vendor`,
    )
    git('commit', '-q', '-m', 'Links')
    const head = git('rev-parse', 'HEAD')
    const mirrors = new Mirrors(path.join(root, 'mirrors'), async () => ({
      url: work,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    }))
    const repository = 'https://github.com/a/links'
    await mirrors.ensure('p', repository, { commit: head })
    const read = (file: string): Promise<unknown> =>
      mirrors.file('p', repository, head, file, 1024)
    assert.deepEqual(await read('ci/Masonfile.ts'), {
      blob: git('rev-parse', 'HEAD:ci/Masonfile.ts'),
      text: 'export const a = 1',
    })
    // Over the limit: the blob, not the text.
    assert.deepEqual(
      await mirrors.file('p', repository, head, 'ci/Masonfile.ts', 4),
      {
        blob: git('rev-parse', 'HEAD:ci/Masonfile.ts'),
      },
    )
    await assert.rejects(read('Masonfile.ts'), /not a regular file/)
    await assert.rejects(read('vendor'), /not a regular file/)
    await assert.rejects(read('shared'), /not a regular file/)
    assert.equal(await read('shared/x.ts'), undefined)
    assert.equal(await read('none.ts'), undefined)
    const modes = Object.fromEntries(
      (await mirrors.tree('p', repository, head, ''))!.map((entry) => [
        entry.name,
        entry.mode,
      ]),
    )
    assert.deepEqual(modes, {
      'Masonfile.ts': '120000',
      ci: '040000',
      shared: '120000',
      'shared-real': '040000',
      vendor: '160000',
    })
    assert.deepEqual(await mirrors.tree('p', repository, head, 'ci'), [
      { mode: '100644', name: 'Masonfile.ts' },
    ])
    assert.equal(
      await mirrors.tree('p', repository, head, 'nothing'),
      undefined,
    )
  })

  it('M1 logs a push decided in the background that fails, naming it', async () => {
    const { master, projects, mirrors } = setup()
    const lines: string[] = []
    const pushes = new Pushes({
      master,
      jobs: Object.assign(Object.create(new Jobs(master, projects)) as Jobs, {
        automatic: (): never => {
          throw new Error('The queue is full')
        },
      }),
      mirrors,
      log: (line): void => {
        lines.push(line)
      },
    })
    mirrors.commits.set(commit(1), {
      'Masonfile.ts': `export function setup(m) { m.stage('a', { run: a }) }\nexport async function a() {}`,
    })
    await pushes.later(projects.get('p'), 'main', commit(1))
    assert.deepEqual(lines, [
      `Deciding the push of p main at ${commit(1).slice(0, 12)} failed: The queue is full`,
    ])
  })

  it('M1 the poll decides each push on its own, so one slow repository holds up no other', async () => {
    const master = new MasterDatabase(new DatabaseSync(':memory:'))
    const projects = new Projects(master)
    for (const slug of ['slow', 'quick']) {
      projects.save(localOperator, slug, {
        repository: `https://github.com/a/${slug}`,
      })
      projects.setRules(localOperator, slug, [
        { pattern: 'main', mode: 'automatic' },
      ])
    }
    const called: string[] = []
    let release: () => void = () => undefined
    const poller = new Poller(
      master,
      projects,
      {
        later: async (project): Promise<void> => {
          called.push(project.slug)
          if (project.slug === 'slow')
            await new Promise<void>((resolve) => (release = resolve))
        },
        decided: (): boolean => false,
        cached: (): undefined => undefined,
        latest: (): undefined => undefined,
      },
      async () => new Map([['main', commit(1)]]),
    )
    const polling = poller.poll()
    const deadline = Date.now() + 5000
    while (!called.includes('quick') && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(called, ['slow', 'quick'])
    release()
    await polling
  })
})

type Flow = Partial<GraphWorkflow> & { name: string }
const DAY = 24 * 3600_000
/** A workflow on every push whose newer run replaces the older one. */
const CHECKS: Flow = {
  name: 'checks',
  triggers: [{ push: true }],
  concurrency: { group: 'branch', cancelPrevious: true },
}
/** A `build` that no push starts, as Mason's own. */
const BUILD: Flow = { name: 'build', triggers: [{ request: true }] }
const [C1, C2, C3] = [commit(1), commit(2), commit(3)]

/**
 * The real pushes, poller and scheduler over a database in memory, with one
 * fake worker: the test ends each setup and each stage itself.
 */
class PushRig {
  readonly h: SchedulerHarness
  projects!: Projects
  jobs!: Jobs
  pushes!: Pushes
  readonly heads = new Map<string, string>()
  readonly poller: Poller
  /** What a setup of each commit records, `flows` unless one is set. */
  readonly at = new Map<string, Flow[]>()
  /** The runs that have a stash. */
  readonly stashed = new Set<string>()

  constructor(
    public flows: Flow[] = [BUILD, CHECKS],
    mirrors?: FakeMirrors,
  ) {
    this.h = new SchedulerHarness({
      parts: (master): Partial<SchedulerOptions> => {
        this.projects = new Projects(master)
        this.projects.setRules(localOperator, 'app', [
          { pattern: '**', mode: 'automatic' },
        ])
        this.jobs = new Jobs(master, this.projects)
        this.pushes = new Pushes({
          master,
          jobs: this.jobs,
          ...(mirrors == null ? {} : { mirrors, fetchMs: 100 }),
        })
        return {
          projects: this.projects,
          jobs: this.jobs,
          pushes: this.pushes,
          buildNumbers: new BuildNumbers(master),
          stashes: this.stashes,
          mirrors: {
            ensure: async (
              _project: string,
              _repository: string,
              ref?: { commit?: string },
            ): Promise<string> => ref?.commit ?? commit(99),
            file: async (): Promise<undefined> => undefined,
          } as unknown as SchedulerOptions['mirrors'],
        }
      },
    })
    this.h.clock = 100 * DAY
    this.h.worker({ name: 'worker', slots: 1000 })
    this.poller = new Poller(
      this.h.master,
      this.projects,
      this.pushes,
      async () => this.heads,
    )
  }

  get stashes(): SchedulerOptions['stashes'] {
    return {
      list: (id: string): unknown[] =>
        this.stashed.has(id) ? [{ name: 'out' }] : [],
      remove: (id: string): void => {
        this.stashed.delete(id)
      },
    } as unknown as SchedulerOptions['stashes']
  }

  project(): Project {
    return this.projects.get('app')
  }

  async pass(): Promise<void> {
    await this.pushes.settled()
    for (let n = 0; n < 3; n++) {
      await this.h.pass()
      // The worker reports each stage it was told to cancel.
      for (const row of this.h.db
        .prepare(
          "SELECT s.job_id,s.name FROM job_stages s JOIN jobs j ON j.id=s.job_id WHERE s.status='running' AND j.cancel=1",
        )
        .all())
        this.h.stageDone(String(row.job_id), String(row.name), {
          status: 'cancelled',
        })
    }
    await this.pushes.settled()
  }

  /** A webhook's delivery, and the passes after it. */
  async deliver(at: string, branch = 'master'): Promise<PushResult> {
    this.h.clock += 1000
    const result = await this.pushes.schedule(this.project(), branch, at)
    await this.pass()
    return result
  }

  /** A poll that reads `at` as the branch's head. */
  async poll(at: string, branch = 'master'): Promise<void> {
    this.h.clock += 1000
    this.heads.set(branch, at)
    await this.poller.poll()
    await this.pass()
  }

  /** A requested run; its commit is its own. */
  async request(workflow = 'build', branch = 'master'): Promise<string> {
    this.h.clock += 1000
    const { id } = this.jobs.create(this.project(), branch, 'request', {
      workflow,
      commit: commit(98),
    })
    await this.pass()
    return id
  }

  /** The newest run of a workflow at a commit. */
  run(at: string, workflow = 'checks'): { id: string; status: string } {
    const row = this.h.db
      .prepare(
        'SELECT id,status FROM jobs WHERE requested_commit=? AND workflow=? ORDER BY number DESC LIMIT 1',
      )
      .get(at, workflow)
    assert(row != null, `no ${workflow} run of ${at}`)
    return { id: String(row.id), status: String(row.status) }
  }

  /** Every run at a commit, by workflow and number: `<workflow> <status>`. */
  runs(at: string): string[] {
    return this.h.db
      .prepare(
        'SELECT workflow,status FROM jobs WHERE requested_commit=? ORDER BY workflow,number',
      )
      .all(at)
      .map((row) => `${String(row.workflow)} ${String(row.status)}`)
  }

  reason(at: string, workflow = 'checks'): string | undefined {
    const row = this.h.db
      .prepare('SELECT reason FROM jobs WHERE id=?')
      .get(this.run(at, workflow).id)
    return row?.reason == null ? undefined : String(row.reason)
  }

  /** The branch's row. */
  branch(branch = 'master'): Record<string, unknown> {
    return this.h.db
      .prepare('SELECT * FROM automatic_branches WHERE branch=?')
      .get(branch)!
  }

  /** A run's setup ends with the commit's graph. */
  async setup(at: string, workflow = 'checks'): Promise<void> {
    await this.setupOf(this.run(at, workflow).id, this.at.get(at))
  }

  async setupOf(
    id: string,
    flows: Flow[] = this.flows,
    pass = true,
  ): Promise<void> {
    this.h.setupDone(id, {
      status: 'succeeded',
      value: JSON.parse(
        JSON.stringify({
          apiVersion: 1,
          format: 'pipeline',
          buildNumbers: {},
          warnings: [],
          workflows: flows.map((flow) => ({
            triggers: [{ request: true }],
            params: {},
            env: {},
            timeout: 3600,
            concurrency: { group: 'branch', cancelPrevious: false },
            keep: { stashes: 3 },
            failFast: false,
            post: [],
            stages: [this.h.stage({ name: 'work', on: 'linux' })],
            ...flow,
          })),
        }),
      ) as never,
    })
    if (pass) await this.pass()
  }

  /** A run's only stage ends. */
  async end(
    at: string,
    status: 'succeeded' | 'failed' = 'succeeded',
    workflow = 'checks',
  ): Promise<void> {
    this.h.clock += 1000
    this.h.stageDone(this.run(at, workflow).id, 'work', { status })
    await this.pass()
  }

  /** A push whose `build` setup ends, and then its `checks`' setup: its stage runs. */
  async running(at: string, branch = 'master'): Promise<void> {
    await this.deliver(at, branch)
    await this.setup(at, 'build')
    await this.setup(at)
    assert.equal(this.run(at).status, 'running')
  }
}

describe('A new push ends the old run (U4)', () => {
  const only = ['build cancelled', 'checks succeeded']
  const replaced = ['build cancelled', 'checks cancelled']

  it('whether the older run is queued, in its own setup or running', async () => {
    for (const state of ['queued', 'setup', 'running']) {
      const rig = new PushRig()
      await rig.running(C3, 'develop')
      if (state === 'running') await rig.running(C1)
      else {
        await rig.deliver(C1)
        if (state === 'queued') rig.h.nodes[0]!.slots = 1
        await rig.setup(C1, 'build')
      }
      assert.equal(
        rig.h.row(rig.run(C1).id, '@setup').status,
        { queued: 'queued', setup: 'running', running: 'succeeded' }[state],
      )
      rig.h.nodes[0]!.slots = 1000
      assert.equal((await rig.deliver(C2)).status, 'scheduled', state)
      await rig.setup(C2, 'build')
      await rig.setup(C2)
      assert.deepEqual(rig.runs(C1), replaced, state)
      assert.equal(rig.reason(C1), REPLACED, state)
      await rig.end(C2)
      assert.deepEqual(rig.runs(C2), only, state)
      // Another branch's run is no part of it.
      assert.equal(rig.run(C3).status, 'running', state)
    }
  })

  it('in the older push’s `build` setup, and three in a row', async () => {
    const rig = new PushRig()
    // The default branch's graph judges a branch without one.
    await rig.running(commit(7))
    await rig.end(commit(7))
    for (const at of [C1, C2, C3])
      assert.equal((await rig.deliver(at, 'paul/x')).status, 'scheduled')
    for (const at of [C1, C2, C3]) await rig.setup(at, 'build')
    for (const at of [C1, C2, C3])
      if (rig.run(at).status === 'running' || rig.run(at).status === 'queued')
        await rig.setup(at)
    await rig.end(C3)
    assert.deepEqual(rig.runs(C1), replaced)
    assert.deepEqual(rig.runs(C2), replaced)
    assert.deepEqual(rig.runs(C3), only)
  })

  it('two polls and two deliveries of the commit whose run is active leave one run', async () => {
    const rig = new PushRig()
    await rig.running(commit(7))
    await rig.end(commit(7))
    const again = async (): Promise<void> => {
      for (let n = 0; n < 2; n++) {
        await rig.poll(C1)
        assert.equal((await rig.deliver(C1)).status, 'unchanged')
      }
      assert(rig.pushes.decided(rig.project(), 'master', C1))
    }
    await rig.deliver(C1)
    await again()
    await rig.setup(C1, 'build')
    await again()
    await rig.setup(C1)
    await again()
    assert.deepEqual(rig.runs(C1), ['build cancelled', 'checks running'])
    await rig.end(C1)
    await again()
    assert.deepEqual(rig.runs(C1), only)
  })

  it('a `build` with the push trigger and `cancelPrevious`: one run of each commit, and the newer one finishes', async () => {
    const rig = new PushRig([{ ...CHECKS, name: 'build' }])
    await rig.poll(C1)
    await rig.setup(C1, 'build')
    await rig.deliver(C2)
    await rig.setup(C2, 'build')
    await rig.poll(C2)
    await rig.end(C2, 'succeeded', 'build')
    await rig.poll(C2)
    assert.deepEqual(rig.runs(C1), ['build cancelled'])
    assert.deepEqual(rig.runs(C2), ['build succeeded'])
    assert.equal(rig.branch().last_successful_commit, C2)
  })

  it('a late poll or delivery of the older commit changes nothing', async () => {
    const rig = new PushRig()
    await rig.running(C1)
    await rig.running(C2)
    // The poll read c1 before c2's webhook, and records it now.
    await rig.poll(C1)
    assert.equal(rig.branch().observed_commit, C2)
    assert.equal((await rig.deliver(C1)).status, 'unchanged')
    assert.equal(rig.branch().observed_commit, C2)
    await rig.end(C2)
    await rig.poll(C2)
    assert.deepEqual(rig.runs(C1), replaced)
    assert.deepEqual(rig.runs(C2), only)
  })

  it('on a default branch whose group is its commit every push is checked, also beside a release build', async () => {
    const own = (at: string): Flow[] => [
      BUILD,
      { ...CHECKS, concurrency: { group: at, cancelPrevious: true } },
    ]
    const rig = new PushRig()
    for (const at of [C1, C2, C3]) rig.at.set(at, own(at))
    await rig.running(C1)
    const release = await rig.request()
    await rig.setupOf(release)
    await rig.deliver(C2)
    await rig.deliver(C3)
    for (const at of [C2, C3]) await rig.setup(at, 'build')
    // c3's run begins while c2's is in its setup.
    await rig.setup(C3)
    await rig.setup(C2)
    for (const at of [C1, C2, C3]) {
      await rig.end(at)
      assert.deepEqual(rig.runs(at), only)
    }
    assert.equal(rig.h.row(release, 'work').status, 'running')
  })

  it('a custom group leaves alone another branch’s run that is in setup', async () => {
    const rig = new PushRig()
    rig.at.set(C2, [
      BUILD,
      { ...CHECKS, concurrency: { group: 'mine', cancelPrevious: true } },
    ])
    await rig.deliver(C1, 'paul/x')
    await rig.setup(C1, 'build')
    await rig.deliver(C2)
    await rig.setup(C2, 'build')
    await rig.setup(C2)
    assert.deepEqual(rig.runs(C2), ['build cancelled', 'checks running'])
    await rig.setup(C1)
    await rig.end(C1)
    await rig.end(C2)
    assert.deepEqual(rig.runs(C1), only)
    assert.deepEqual(rig.runs(C2), only)
  })

  it('an older run that begins after a newer one of its group ends as replaced, also when that one is over', async () => {
    for (const group of ['branch', 'workflow', 'project', 'mine'])
      for (const over of [false, true]) {
        const rig = new PushRig([
          BUILD,
          { ...CHECKS, concurrency: { group, cancelPrevious: true } },
        ])
        await rig.running(commit(7))
        await rig.end(commit(7))
        await rig.deliver(C1)
        await rig.deliver(C2)
        // c2's setups end first.
        await rig.setup(C2, 'build')
        if (group === 'mine') {
          await rig.setup(C1, 'build')
          await rig.setup(C2)
          assert.equal(
            rig.h.row(rig.run(C1).id, '@setup').status,
            'running',
            'its group is not known',
          )
          if (over) await rig.end(C2)
          await rig.setup(C1)
        } else {
          await rig.setup(C2)
          if (over) await rig.end(C2)
          await rig.setup(C1, 'build')
          await rig.setup(C1)
        }
        assert.deepEqual(rig.runs(C1), replaced, `${group} ${over}`)
        assert.equal(rig.reason(C1), REPLACED)
        if (!over) await rig.end(C2)
        assert.deepEqual(rig.runs(C2), only, `${group} ${over}`)
      }
  })

  it('without `cancelPrevious` on every push workflow a push waits, as does a project’s first', async () => {
    const plain: Flow = { name: 'lint', triggers: [{ push: true }] }
    for (const flows of [
      [BUILD, CHECKS, plain],
      [BUILD, plain],
    ]) {
      const rig = new PushRig(flows)
      await rig.deliver(C1)
      // No graph yet: the first push's setup holds the second.
      assert.equal((await rig.deliver(C2)).status, 'unchanged')
      assert.deepEqual(rig.runs(C2), [])
      await rig.setup(C1, 'build')
      const release = await rig.request()
      assert.equal((await rig.deliver(C3)).status, 'unchanged')
      assert.deepEqual(rig.runs(C3), [])
      assert.equal(rig.branch().observed_commit, C3)
      rig.h.scheduler.cancel(release)
      for (const flow of flows)
        if (flow !== BUILD) rig.h.scheduler.cancel(rig.run(C1, flow.name).id)
      await rig.pass()
      assert.deepEqual(rig.runs(C2), [])
      assert.equal(rig.runs(C3).length, 1, 'the newest held one starts')
    }
  })

  it('a branch put back to a commit whose checks were replaced is checked at it', async () => {
    const rig = new PushRig()
    await rig.running(C1)
    await rig.running(C2)
    await rig.poll(C1)
    assert.equal(rig.run(C2).status, 'running', 'not while the newer one runs')
    await rig.end(C2, 'failed')
    await rig.poll(C1)
    await rig.end(C1)
    assert.deepEqual(rig.runs(C1), [
      'build cancelled',
      'build cancelled',
      'checks cancelled',
      'checks succeeded',
    ])
    // Its checks have passed now: it is not checked a third time.
    await rig.running(C3)
    await rig.end(C3)
    await rig.poll(C1)
    assert.equal(rig.runs(C1).length, 4)
  })

  it('without `cancelPrevious`, a branch put back to the running commit does not build the one between', async () => {
    const rig = new PushRig([{ name: 'build', triggers: [{ push: true }] }])
    await rig.deliver(C1)
    await rig.setup(C1, 'build')
    await rig.deliver(C2)
    await rig.deliver(C1)
    assert.equal(rig.branch().observed_commit, C1)
    await rig.end(C1, 'succeeded', 'build')
    await rig.poll(C1)
    assert.deepEqual(rig.runs(C1), ['build succeeded'])
    assert.deepEqual(rig.runs(C2), [])
  })

  it('the poll tries a failed `build` again alone, and never failed checks', async () => {
    const rig = new PushRig([{ ...CHECKS, name: 'build' }, CHECKS])
    await rig.deliver(C1)
    await rig.setup(C1, 'build')
    await rig.setup(C1)
    await rig.end(C1, 'failed')
    await rig.end(C1, 'failed', 'build')
    await rig.poll(C1)
    assert.deepEqual(rig.runs(C1), [
      'build failed',
      'build running',
      'checks failed',
    ])
    const checks = new PushRig()
    await checks.running(C1)
    await checks.end(C1, 'failed')
    await checks.poll(C1)
    await checks.poll(C1)
    assert.deepEqual(checks.runs(C1), ['build cancelled', 'checks failed'])
  })

  it('a push skipped from its source after an earlier tried commit is decided once, with its reason', async () => {
    const mirrors = new FakeMirrors()
    const source = (branches: string): string =>
      `export function setup(m) {
  m.workflow('build', { triggers: [{ request: true }] }, () => {})
  m.workflow('checks', { triggers: [{ push: true, branches: ['${branches}'] }], concurrency: { group: 'branch', cancelPrevious: true } }, () => {})
}
`
    mirrors.commits.set(C1, { 'Masonfile.ts': source('**') })
    mirrors.commits.set(C2, { 'Masonfile.ts': source('main') })
    const rig = new PushRig([BUILD, CHECKS], mirrors)
    await rig.running(C1)
    await rig.end(C1)
    await rig.poll(C2)
    const first = { ...rig.branch() }
    assert.match(String(first.skipped_reason), /branches/)
    const reads = mirrors.reads
    await rig.poll(C2)
    assert.equal(mirrors.reads, reads, 'not read again')
    assert.deepEqual(rig.runs(C2), [])
    assert.equal(rig.branch().skipped_key, first.skipped_key)
  })

  it('an older setup that ends last does not undo what the newer push decided', async () => {
    const rig = new PushRig()
    await rig.running(commit(7))
    await rig.end(commit(7))
    await rig.deliver(C1)
    await rig.deliver(C2)
    await rig.setup(C2, 'build')
    const decided = rig.branch().skipped_key
    await rig.setup(C1, 'build')
    assert.equal(rig.branch().skipped_key, decided)
    assert(rig.pushes.decided(rig.project(), 'master', C2))
  })

  it('an older run finishing last does not become the branch’s last success', async () => {
    const rig = new PushRig()
    for (const at of [C1, C2])
      rig.at.set(at, [
        BUILD,
        { ...CHECKS, concurrency: { group: at, cancelPrevious: true } },
      ])
    await rig.running(C1)
    await rig.running(C2)
    await rig.end(C2)
    await rig.end(C1)
    assert.deepEqual(rig.runs(C1), only)
    assert.equal(rig.branch().last_successful_commit, C2)
  })

  it('two pushes in one millisecond keep their order', async () => {
    const rig = new PushRig()
    await rig.running(commit(7))
    await rig.end(commit(7))
    for (const at of [C1, C2, C3])
      await rig.pushes.schedule(rig.project(), 'master', at)
    const created = [C1, C2, C3].map((at) =>
      Number(
        rig.h.db
          .prepare('SELECT created FROM jobs WHERE id=?')
          .get(rig.run(at, 'build').id)!.created,
      ),
    )
    assert(created[0]! < created[1]! && created[1]! < created[2]!)
  })
})

describe('Records that pushes leave (U9)', () => {
  it('300 branches’ setup runs go after a day; releases, checks and decisions stay, and a pass parses only new graphs', async function () {
    this.timeout(60_000)
    const rig = new PushRig([
      { ...BUILD, keep: { runs: 2, stashes: 1 } },
      { ...CHECKS, keep: { stashes: 1 } },
    ])
    const { db } = rig.h
    const release = await rig.request()
    await rig.setupOf(release)
    rig.stashed.add(release)
    rig.h.stageDone(release, 'work', { status: 'succeeded' })
    const waiting = (where: string): string[] =>
      db
        .prepare(
          `SELECT s.job_id FROM job_stages s JOIN jobs j ON j.id=s.job_id WHERE s.status='running' AND ${where}`,
        )
        .all()
        .map((row) => String(row.job_id))
    // No more runs wait at once than the queue takes.
    for (let n = 0; n < 300; ) {
      for (const last = n + 50; n < last; n++) {
        rig.h.clock += 10
        await rig.pushes.schedule(rig.project(), `paul/b${n}`, commit(1000 + n))
      }
      await rig.pass()
      for (const id of waiting("s.name='@setup'"))
        await rig.setupOf(id, undefined, false)
      await rig.pass()
      for (const id of waiting("s.name='@setup'"))
        await rig.setupOf(id, undefined, false)
      await rig.pass()
      for (const id of waiting("s.name='work'"))
        rig.h.stageDone(id, 'work', { status: 'succeeded' })
      await rig.pass()
    }
    const count = (where: string): number =>
      Number(db.prepare(`SELECT COUNT(*) n FROM jobs WHERE ${where}`).get()!.n)
    assert.equal(
      count("workflow='build' AND trigger='push' AND status='cancelled'"),
      300,
    )
    assert.equal(count("workflow='checks' AND status='succeeded'"), 300)

    const parse = JSON.parse
    const parsed = (): number => {
      let graphs = 0
      JSON.parse = (text: string, ...rest): unknown => {
        if (text.includes('"workflows"')) graphs++
        return parse(text, ...rest)
      }
      try {
        rig.h.scheduler.schedules()
      } finally {
        JSON.parse = parse
      }
      return graphs
    }
    parsed()
    assert.equal(parsed(), 0, 'known graphs are not parsed again')
    await rig.running(C1, 'paul/b0')
    assert.equal(parsed(), 1, 'a new push’s graph is seen at the next pass')
    await rig.end(C1)

    const retention = new Retention(rig.h.master, rig.h.scheduler, rig.stashes)
    retention.cleanup(rig.h.clock + DAY - 60_000)
    assert.equal(
      count("workflow='build' AND trigger='push'"),
      301,
      'not yet a day old',
    )
    retention.cleanup(rig.h.clock + DAY + 60_000)
    assert.equal(count("workflow='build' AND trigger='push'"), 0)
    assert.equal(count("workflow='checks'"), 301)
    assert.equal(count(`id='${release}'`), 1)
    assert(rig.stashed.has(release), 'the release keeps its stashes')
    for (let n = 1; n < 300; n++)
      assert(rig.pushes.decided(rig.project(), `paul/b${n}`, commit(1000 + n)))
  })

  it('a graph no run names goes after 30 days, but not the newest of a branch with a schedule', async () => {
    const rig = new PushRig()
    rig.at.set(C2, [
      { ...BUILD, triggers: [{ schedule: '0 4 * * *' }] },
      CHECKS,
    ])
    for (const [at, branch] of [
      [C1, 'paul/x'],
      [C2, 'master'],
    ] as const) {
      await rig.deliver(at, branch)
      await rig.setup(at, 'build')
      rig.h.scheduler.cancel(rig.run(at).id)
      rig.h.scheduler.removeRun(rig.run(at).id)
    }
    const retention = new Retention(rig.h.master, rig.h.scheduler, rig.stashes)
    const graphs = (): unknown[] =>
      rig.h.db
        .prepare('SELECT branch FROM graphs ORDER BY branch')
        .all()
        .map((row) => row.branch)
    retention.cleanup(rig.h.clock + 29 * DAY)
    assert.deepEqual(graphs(), ['master', 'paul/x'])
    assert.equal(retention.cleanup(rig.h.clock + 31 * DAY).graphs, 1)
    assert.deepEqual(graphs(), ['master'])
  })

  it('the cleanup, the placement order and the search for a newer run read as often, and by an index, for 60 as for 2', async () => {
    const counts = []
    for (const size of [2, 60]) {
      const h = new SchedulerHarness()
      const stages = [{ name: 'low', priority: -50 }, { name: 'plain' }]
      for (let n = 0; n < size; n++) h.run(stages)
      const graph = h.db.prepare('SELECT graph FROM graphs LIMIT 1').get()!
        .graph as string
      for (let n = 0; n < size; n++)
        h.db
          .prepare(
            "INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,1,?,'c0ffee','build',?,0)",
          )
          .run(
            `old-${n}`,
            `b${n}`,
            n % 2 === 0
              ? graph
              : graph.replace('{"request":{}}', '{"schedule":"0 4 * * *"}'),
          )
      const prepare = h.db.prepare.bind(h.db)
      const read = (run: () => void): string[] => {
        const sql: string[] = []
        h.db.prepare = (text): ReturnType<typeof prepare> => {
          sql.push(text)
          return prepare(text)
        }
        run()
        h.db.prepare = prepare
        return sql
      }
      const scheduler = h.scheduler as unknown as {
        inOrder: (jobs: unknown[]) => unknown[]
        newerInGroup: (
          job: unknown,
          workflow: unknown,
          group: string,
        ) => boolean
      }
      const jobs = h.db.prepare('SELECT * FROM jobs ORDER BY created').all()
      scheduler.inOrder(jobs)
      const order = read(() => {
        assert.equal(scheduler.inOrder(jobs).length, size)
      })
      const newer = read(() => {
        const workflow = { concurrency: { group: 'branch' } }
        assert(scheduler.newerInGroup(jobs[0], workflow, 'branch:b'))
        assert(!scheduler.newerInGroup(jobs.at(-1), workflow, 'branch:b'))
      })
      for (const sql of newer)
        assert.match(
          JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all()),
          /SEARCH jobs USING INDEX jobs_queue \(status=\? AND created>\?\)/,
        )
      const retention = new Retention(h.master, h.scheduler, {
        list: () => [],
      } as never)
      const cleanup = read(() => {
        assert.equal(retention.cleanup(40 * DAY).graphs, size / 2)
      })
      assert.equal(
        prepare("SELECT COUNT(*) n FROM graphs WHERE key LIKE 'old-%'").get()!
          .n,
        size / 2,
      )
      counts.push([order.length, newer.length, cleanup.length])
    }
    assert.deepEqual(counts[1], counts[0])
  })
})
