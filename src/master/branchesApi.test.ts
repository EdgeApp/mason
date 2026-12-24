import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { baseEnvironment } from '../builder/config.js'
import {
  asProjectBranches,
  projectBranchesPath,
} from '../shared/api/projects.js'
import { cluster, FakeRepo, type Cluster } from '../test/cluster.js'
import {
  BRANCHES_FETCH_MS,
  BRANCHES_STALE_MS,
  MirrorUnavailable,
  Mirrors,
  type MirrorClock,
  type Remote,
} from './mirrors.js'
import { builtBranches } from './pageData/artifacts.js'
import { localOperator } from './roles.js'
import { migrateMaster } from './schema.js'

// Answers are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const ALPHA = 'com.example.alpha'
const BETA = 'com.example.beta'

/** The `build` workflow publishes alpha from the master's own worker. */
const masonfile = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { triggers: [{ request: true }] }, (w) => {
    w.stage('android', { on: 'master', publishes: ['${ALPHA}'], run: nothing })
  })
}
export async function nothing(ctx: Stage) {
  ctx.log.info('nothing to build')
}
`

/** Seconds since the epoch, `days` before a fixed day, so committer dates order the branches. */
const daysAgo = (days: number): number => 1_797_000_000 - days * 86_400

/**
 * Makes each branch a root commit dated `at` (committer date, in seconds)
 * in the repository's work tree with one `git fast-import`, and pushes every
 * branch to its bare repository.
 */
function datedBranches(
  repo: FakeRepo,
  branches: Array<[name: string, at: number]>,
): void {
  const stream = branches
    .map(
      ([name, at]) =>
        `commit refs/heads/${name}\ncommitter Fixture <fixture@example.invalid> ${at} +0000\ndata 3\n${name.slice(0, 3).padEnd(3, '.')}\n\n`,
    )
    .join('')
  execFileSync('git', ['fast-import', '--quiet', '--force'], {
    cwd: repo.work,
    input: stream,
    env: {
      ...baseEnvironment(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  repo.git('push', '-q', '--force', repo.bare, 'refs/heads/*:refs/heads/*')
}

/**
 * A run on `branch` whose recorded graph publishes `app`: a `graphs` row and
 * a succeeded `jobs` row pointing at it, as `host/syncPages.test.ts` seeds
 * runs.
 */
let seeded = 0
function seedBuilt(
  db: DatabaseSync,
  project: string,
  branch: string,
  app: string,
): void {
  const id = Number(
    (
      db.prepare('SELECT id FROM projects WHERE slug=?').get(project) as {
        id: number
      }
    ).id,
  )
  const n = ++seeded
  const graph = {
    workflows: [
      { name: 'build', stages: [{ name: 'android', publishes: [app] }] },
    ],
  }
  db.prepare(
    "INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,?,?,?,'build',?,?)",
  ).run(
    `seeded-${n}`,
    id,
    branch,
    'b'.repeat(40),
    JSON.stringify(graph),
    Date.now(),
  )
  // The `?app=` match reads the graph's index, which storeGraph writes.
  db.prepare(
    "INSERT INTO graph_apps(project_id,graph_key,app,kind) VALUES(?,?,?,'publishes')",
  ).run(id, `seeded-${n}`, app)
  db.prepare(
    "INSERT INTO jobs(id,project_id,workflow,number,branch,trigger,status,created,request,graph_key) VALUES(?,?,'build',?,?,'request','succeeded',?,'{}',?)",
  ).run(`seeded-${n}`, id, 10_000 + n, branch, Date.now(), `seeded-${n}`)
}

/** A clock whose time moves only when a test advances it. */
function fakeClock(): MirrorClock & { advance: (ms: number) => Promise<void> } {
  let now = 1_000_000
  const waiting: Array<{ at: number; resolve: () => void }> = []
  return {
    now: () => now,
    after: async (ms): Promise<void> =>
      await new Promise<void>((resolve) =>
        waiting.push({ at: now + ms, resolve }),
      ),
    advance: async (ms): Promise<void> => {
      now += ms
      for (const entry of waiting.filter((item) => item.at <= now)) {
        waiting.splice(waiting.indexOf(entry), 1)
        entry.resolve()
      }
      await settle()
    },
  }
}

/** Lets pending promise callbacks and child-process events run. */
const settle = async (): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, 20))

describe('the master’s mirror lists a repository’s branches', function () {
  this.timeout(60_000)
  let root: string
  let repo: FakeRepo
  /** What the resolver does: answer the bare repository, never answer, or fail. */
  let mode: 'answer' | 'hang' | 'fail' = 'answer'
  let calls = 0
  const remote = async (): Promise<Remote> => {
    calls++
    if (mode === 'hang') return await new Promise<Remote>(() => undefined)
    if (mode === 'fail') throw new Error('No such repository')
    return {
      url: repo.bare,
      env: { ...baseEnvironment(), GIT_CONFIG_NOSYSTEM: '1' },
    }
  }

  before(() => {
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'mirror-branches-'),
    )
    repo = new FakeRepo(root, 'fixtures/mirror')
    datedBranches(repo, [
      ['b-oldest', daysAgo(30)],
      ['a-newest', daysAgo(1)],
      ['c-middle', daysAgo(10)],
    ])
  })

  it('fetches a new mirror first, then lists its branches by committer date, newest first', async () => {
    mode = 'answer'
    const mirrors = new Mirrors(path.join(root, 'real'), remote)
    assert.equal(mirrors.lastBranches('p', repo.url), undefined)
    const branches = await mirrors.branches('p', repo.url)
    assert.deepEqual(branches, [
      { name: 'a-newest', at: daysAgo(1) },
      { name: 'c-middle', at: daysAgo(10) },
      { name: 'b-oldest', at: daysAgo(30) },
    ])
    assert.deepEqual(mirrors.lastBranches('p', repo.url), branches)
  })

  it('refreshes in the background once a minute, an ensure counting, shared by concurrent reads', async () => {
    mode = 'answer'
    const clock = fakeClock()
    const mirrors = new Mirrors(path.join(root, 'clock'), remote, clock)
    calls = 0
    await mirrors.branches('p', repo.url)
    assert.equal(calls, 1, 'the first fetch')
    await clock.advance(BRANCHES_STALE_MS)
    await mirrors.branches('p', repo.url)
    await settle()
    assert.equal(calls, 1, 'a minute old is not stale yet')

    datedBranches(repo, [['d-new', daysAgo(0)]])
    await clock.advance(1)
    await Promise.all([
      mirrors.branches('p', repo.url),
      mirrors.branches('p', repo.url),
      mirrors.branches('p', repo.url),
    ])
    const listed = await until(async () =>
      (await mirrors.branches('p', repo.url)).some(
        (branch) => branch.name === 'd-new',
      ),
    )
    assert(listed)
    assert.equal(calls, 2, 'one refresh for every read')

    // An ensure's fetch counts as one.
    await clock.advance(BRANCHES_STALE_MS + 1)
    await mirrors.ensure('p', repo.url)
    assert.equal(calls, 3)
    await mirrors.branches('p', repo.url)
    await settle()
    assert.equal(calls, 3, 'no refresh right after an ensure')

    // A refresh queued behind an ensure skips its fetch once that lands.
    await clock.advance(BRANCHES_STALE_MS + 1)
    const ensured = mirrors.ensure('p', repo.url)
    await mirrors.branches('p', repo.url)
    await ensured
    await settle()
    assert.equal(calls, 4, 'the ensure fetched; the queued refresh did not')
  })

  it('answers from the refs as they stand while a fetch never ends, and gives the fetch 20 seconds', async () => {
    mode = 'answer'
    const clock = fakeClock()
    const mirrors = new Mirrors(path.join(root, 'hang'), remote, clock)
    const first = await mirrors.branches('p', repo.url)
    mode = 'hang'
    calls = 0
    await clock.advance(BRANCHES_STALE_MS + 1)
    assert.deepEqual(await mirrors.branches('p', repo.url), first)
    assert.deepEqual(await mirrors.branches('p', repo.url), first)
    await settle()
    assert.equal(calls, 1, 'the second read shares the hung refresh')
    await clock.advance(BRANCHES_FETCH_MS - 1)
    await mirrors.branches('p', repo.url)
    assert.equal(calls, 1, 'still within its 20 seconds')
    await clock.advance(1)
    // The hung refresh gave up: the next read starts another.
    await mirrors.branches('p', repo.url)
    await settle()
    assert.equal(calls, 2)
  })

  it('refuses with MirrorUnavailable when a new mirror’s remote fails or does not answer within 20 seconds, leaving no mirror', async () => {
    const clock = fakeClock()
    const mirrors = new Mirrors(path.join(root, 'unavailable'), remote, clock)
    mode = 'fail'
    await assert.rejects(
      mirrors.branches('p', repo.url),
      (error: unknown) =>
        error instanceof MirrorUnavailable &&
        /cannot fetch fixtures\/mirror: No such repository/.test(error.message),
    )
    assert(!existsSync(mirrors.dir('p', repo.url)))

    mode = 'hang'
    const refused = [
      mirrors.branches('p', repo.url),
      mirrors.branches('p', repo.url),
    ].map(
      async (read) =>
        await assert.rejects(
          read,
          (error: unknown) => error instanceof MirrorUnavailable,
        ),
    )
    await settle()
    await clock.advance(BRANCHES_FETCH_MS)
    await Promise.all(refused)
    assert(!existsSync(mirrors.dir('p', repo.url)))

    // Once it can fetch, the mirror is made.
    mode = 'answer'
    assert.equal((await mirrors.branches('p', repo.url)).length, 4)
  })

  it('lets a first clone slower than 20 seconds run on, refusing meanwhile, and a later read finds its mirror', async () => {
    const clock = fakeClock()
    const gate = path.join(root, 'slow-gate')
    const script = path.join(root, 'slow-upload-pack.sh')
    // An upload-pack that waits for the test before it answers.
    writeFileSync(
      script,
      `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\nexec git upload-pack "$1"\n`,
      { mode: 0o755 },
    )
    let resolved = 0
    const mirrors = new Mirrors(
      path.join(root, 'slow'),
      async (): Promise<Remote> => {
        resolved++
        return {
          url: `ext::${script} ${repo.bare}`,
          env: extEnvironment(),
        }
      },
      clock,
    )
    const dir = mirrors.dir('p', repo.url)
    const first = assert.rejects(
      mirrors.branches('p', repo.url),
      (error: unknown) =>
        error instanceof MirrorUnavailable &&
        /still fetching fixtures\/mirror/.test(error.message),
    )
    await until(async () => gitRunningIn(dir, 'fetch'))
    await clock.advance(BRANCHES_FETCH_MS)
    await first
    assert(gitRunningIn(dir, 'fetch'), 'the clone runs on')
    assert(existsSync(dir), 'its mirror is kept')

    // A read while it runs waits on the same clone, and lists what it made.
    const later = mirrors.branches('p', repo.url)
    await settle()
    writeFileSync(gate, '')
    assert.equal((await later).length, 4)
    assert.equal(resolved, 1, 'one clone for both reads')
  })

  it('waits for the first clone an ensure is making, never reading the half-made mirror, and removes one whose clone fails', async () => {
    const clock = fakeClock()
    const gate = path.join(root, 'ensure-gate')
    const script = path.join(root, 'ensure-upload-pack.sh')
    writeFileSync(
      script,
      `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\nexec git upload-pack "$1"\n`,
      { mode: 0o755 },
    )
    let url = `ext::${script} ${repo.bare}`
    const mirrors = new Mirrors(
      path.join(root, 'ensuring'),
      async (): Promise<Remote> => ({ url, env: extEnvironment() }),
      clock,
    )
    const dir = mirrors.dir('p', repo.url)
    const ensured = mirrors.ensure('p', repo.url, { branch: 'a-newest' })
    await until(async () => gitRunningIn(dir, 'fetch'))
    // The mirror exists but holds no branch yet: a read waits, then refuses.
    const first = assert.rejects(
      mirrors.branches('p', repo.url),
      (error: unknown) =>
        error instanceof MirrorUnavailable &&
        /still fetching fixtures\/mirror/.test(error.message),
    )
    await settle()
    await clock.advance(BRANCHES_FETCH_MS)
    await first
    assert.equal(mirrors.lastBranches('p', repo.url), undefined)
    const later = mirrors.branches('p', repo.url)
    await settle()
    writeFileSync(gate, '')
    assert.match((await ensured) ?? '', /^[0-9a-f]{40}$/)
    assert.equal((await later).length, 4)

    // An ensure whose first clone fails leaves no mirror for a read to list.
    url = path.join(root, 'no-such-repository.git')
    const other = new Mirrors(
      path.join(root, 'ensure-fails'),
      async (): Promise<Remote> => ({ url, env: extEnvironment() }),
      clock,
    )
    await assert.rejects(other.ensure('p', repo.url))
    assert(!existsSync(other.dir('p', repo.url)))
  })

  it('never reads a parent directory’s repository for a mirror directory that is not one', async () => {
    const outer = path.join(root, 'outer')
    execFileSync('git', ['init', '--quiet', '-b', 'outer-branch', outer])
    execFileSync('git', [
      '-C',
      outer,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'outer',
    ])
    mode = 'fail'
    const mirrors = new Mirrors(outer, remote)
    mkdirSync(mirrors.dir('p', repo.url), { recursive: true })
    await assert.rejects(
      mirrors.branches('p', repo.url),
      /not a git repository/,
    )
    mode = 'answer'
  })

  it('lists a mirror kept from before a restart and refreshes it behind the read', async () => {
    mode = 'answer'
    const dir = path.join(root, 'restart')
    await new Mirrors(dir, remote).ensure('p', repo.url)
    calls = 0
    const restarted = new Mirrors(dir, remote, fakeClock())
    assert.equal((await restarted.branches('p', repo.url)).length, 4)
    await settle()
    assert.equal(calls, 1)
  })

  it('reads the refs once between two fetches, and again after each fetch', async () => {
    mode = 'answer'
    const clock = fakeClock()
    const mirrors = new Mirrors(path.join(root, 'generation'), remote, clock)
    const listings = countListings(mirrors)
    const first = await mirrors.branches('p', repo.url)
    assert.equal(listings(), 1)
    assert.deepEqual(await mirrors.branches('p', repo.url), first)
    assert.deepEqual(await mirrors.branches('p', repo.url), first)
    assert.equal(listings(), 1, 'no fetch since: the kept list answers')

    // An ensure's fetch, as a refresh's, moves the refs: the next read lists them.
    datedBranches(repo, [['e-generation', daysAgo(0)]])
    await mirrors.ensure('p', repo.url)
    const after = await mirrors.branches('p', repo.url)
    assert.equal(listings(), 2)
    assert(after.some((branch) => branch.name === 'e-generation'))
    assert.deepEqual(mirrors.lastBranches('p', repo.url), after)
    await mirrors.branches('p', repo.url)
    assert.equal(listings(), 2)
  })

  it('names a branch by its own name when a tag shares it', async () => {
    mode = 'answer'
    datedBranches(repo, [['twin', daysAgo(2)]])
    repo.git('tag', 'twin', 'refs/heads/twin')
    repo.git('push', '-q', repo.bare, 'refs/tags/twin:refs/tags/twin')
    const mirrors = new Mirrors(path.join(root, 'twin'), remote)
    const names = (await mirrors.branches('p', repo.url)).map(
      (branch) => branch.name,
    )
    assert(names.includes('twin'), names.join(', '))
    assert(!names.some((name) => name.startsWith('heads/')), names.join(', '))
  })

  it('stops a refresh’s git and its helpers when its 20 seconds run out, and lets another fetch in only once they have exited', async () => {
    const clock = fakeClock()
    const marker = path.join(root, 'outlived')
    const script = path.join(root, 'stubborn-upload-pack.sh')
    // A transport that never answers, and outlives the terminate signal by a second, then writes.
    // It says when it has set its trap: a new script can take a moment to start.
    writeFileSync(
      script,
      `#!/bin/sh\ntrap 'sleep 1; echo > "${marker}"; exit 1' TERM\necho > "${marker}.started"\nwhile :; do sleep 0.05; done\n`,
      { mode: 0o755 },
    )
    let hangNext = false
    /** Whether the helper had written when each later fetch was let in. */
    const outlivedAtFetch: boolean[] = []
    const mirrors = new Mirrors(
      path.join(root, 'stopped'),
      async (): Promise<Remote> => {
        if (hangNext) {
          hangNext = false
          return { url: `ext::${script}`, env: extEnvironment() }
        }
        outlivedAtFetch.push(existsSync(marker))
        return {
          url: repo.bare,
          env: { ...baseEnvironment(), GIT_CONFIG_NOSYSTEM: '1' },
        }
      },
      clock,
    )
    const dir = mirrors.dir('p', repo.url)
    await mirrors.branches('p', repo.url)
    outlivedAtFetch.length = 0

    hangNext = true
    await clock.advance(BRANCHES_STALE_MS + 1)
    await mirrors.branches('p', repo.url)
    await until(async () => existsSync(`${marker}.started`))
    // An ensure queued behind the hung refresh.
    const ensured = mirrors.ensure('p', repo.url)
    await settle()
    assert.deepEqual(outlivedAtFetch, [], 'the ensure waits its turn')
    await clock.advance(BRANCHES_FETCH_MS)
    await ensured
    assert.deepEqual(
      outlivedAtFetch,
      [true],
      'the ensure fetched only after the stopped helper exited',
    )
    assert(!gitRunningIn(dir), 'no git is left in the mirror')
    assert(existsSync(dir), 'a mirror that existed is kept')
  })
})

/** Lets git run an `ext::` remote, a script standing in for the transport. */
function extEnvironment(): NodeJS.ProcessEnv {
  return {
    ...baseEnvironment(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'protocol.ext.allow',
    GIT_CONFIG_VALUE_0: 'always',
  }
}

/** Counts the mirror's `for-each-ref` reads from here on. */
function countListings(mirrors: Mirrors): () => number {
  let count = 0
  // The git runner is private; the test wraps it to count the listings.
  const target = mirrors as unknown as {
    git: (dir: string, args: string[], ...rest: unknown[]) => Promise<string>
  }
  const git = target.git.bind(mirrors)
  target.git = async (dir, args, ...rest): Promise<string> => {
    if (args[0] === 'for-each-ref') count++
    return await git(dir, args, ...rest)
  }
  return () => count
}

/**
 * Whether a git process works in `dir` (its `-C` argument), or with
 * `command`, one running that git command there. A new mirror runs `init`
 * and `config` before its fetch: a git seen then may be gone a moment later,
 * with the fetch not yet started.
 */
function gitRunningIn(dir: string, command?: string): boolean {
  const pattern =
    command == null ? `git -C ${dir} ` : `git -C ${dir} --git-dir=. ${command} `
  try {
    return execFileSync('pgrep', ['-f', pattern]).length > 0
  } catch {
    return false
  }
}

/** Polls an async check until it is truthy. */
async function until<T>(check: () => Promise<T>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out')
    await settle()
  }
}

describe('GET /api/v2/projects/:slug/branches', function () {
  this.timeout(300_000)
  let c: Cluster
  const keys: Record<string, string> = {}
  const list = async (
    slug: string,
    query: { app?: string; workflow?: string } = {},
    key?: string,
  ): Promise<Json> => {
    const reply = await c.api(
      'GET',
      projectBranchesPath(slug, query),
      undefined,
      key,
    )
    assert.equal(reply.status, 200, reply.text)
    return asProjectBranches(reply.json)
  }
  const names = (answer: Json): string[] =>
    (answer.branches as Json[]).map((branch) => String(branch.name))
  const groups = (answer: Json): string[] =>
    (answer.branches as Json[]).map(
      (branch) => `${String(branch.group)}:${String(branch.name)}`,
    )

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'branches-api-'),
    )
    c = await cluster(path.join(root, 'cluster'), { coWorker: true })
    const master = c.master.master!
    const repo = c.repo('fixtures/fixture')
    repo.commit({ 'Masonfile.ts': masonfile }, 'master', 'Fixture Masonfile')
    datedBranches(repo, [
      ['feature/a', daysAgo(5)],
      ['feature/b', daysAgo(3)],
      ['feature/c', daysAgo(1)],
      ['release', daysAgo(2)],
      ['scratch/x', daysAgo(0)],
    ])
    master.saveProject(localOperator, 'fixture', {
      name: 'Fixture',
      repository: repo.url,
      rules: [
        { pattern: 'master', mode: 'request' },
        { pattern: 'feature/**', mode: 'request' },
        { pattern: 'release', mode: 'request' },
      ],
      apps: [
        { bundleId: ALPHA, name: 'Alpha', platforms: ['android'] },
        { bundleId: BETA, name: 'Beta', platforms: ['android'] },
      ],
    })
    keys.feature = master.keys.create(localOperator, {
      name: 'feature',
      role: 'developer',
      projects: ['fixture'],
      branches: ['feature/*'],
    }).token
    keys.reader = master.keys.create(localOperator, {
      name: 'reader',
      role: 'developer',
      permissions: ['projects.read'],
    }).token
  })
  after(async () => {
    await c?.close()
  })

  it('lists the branches a rule allows by committer date, every one other without an app ID', async () => {
    const answer = await list('fixture')
    assert.deepEqual(names(answer), [
      'master',
      'feature/c',
      'release',
      'feature/b',
      'feature/a',
    ])
    assert(answer.branches.every((branch: Json) => branch.group === 'other'))
    assert.deepEqual(answer.excluded, [])
    assert.equal(answer.mapAt, undefined)
    assert.equal(answer.more, false)
    assert.equal(answer.branches[1].at, daysAgo(1))
  })

  it('keeps a branch-scoped key to its branches, and lists none for a key that may not request', async () => {
    assert.deepEqual(names(await list('fixture', {}, keys.feature)), [
      'feature/c',
      'feature/b',
      'feature/a',
    ])
    assert.deepEqual(names(await list('fixture', {}, keys.reader)), [])
  })

  it('puts the branches with a run publishing the app ID first, a real run’s included', async () => {
    const master = c.master.master!
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'fixture',
      branch: 'master',
      workflow: 'build',
    })
    assert.equal(created.status, 202, created.text)
    const id = String(created.json.id)
    const run = await c.until(
      () => {
        const value = master.run(id) as Json
        return ['succeeded', 'failed', 'cancelled', 'unstable'].includes(
          value.status,
        )
          ? value
          : undefined
      },
      120_000,
      'the build on master',
    )
    assert.equal(run.status, 'succeeded', master.scheduler.logs(id))
    seedBuilt(master.database.db, 'fixture', 'feature/a', ALPHA)
    seedBuilt(master.database.db, 'fixture', 'feature/b', BETA)
    assert.deepEqual(groups(await list('fixture', { app: ALPHA })), [
      'built:master',
      'built:feature/a',
      'other:feature/c',
      'other:release',
      'other:feature/b',
    ])
    // The run was build's first, so its setup probed every allowed branch
    // with master's Masonfile, which builds only alpha: for beta each one
    // would fail the setup check, feature/b's beta build included.
    const beta = await list('fixture', { app: BETA })
    assert.deepEqual(groups(beta), [])
    assert.deepEqual(beta.excluded, [
      'master',
      'feature/c',
      'release',
      'feature/b',
      'feature/a',
    ])
    assert.equal(typeof beta.mapAt, 'number')
    // A workflow with no map yet lists as before the map: built first, nothing excluded.
    const release = await list('fixture', { app: BETA, workflow: 'release' })
    assert.deepEqual(groups(release), [
      'built:feature/b',
      'other:master',
      'other:feature/c',
      'other:release',
      'other:feature/a',
    ])
    assert.deepEqual(release.excluded, [])
    assert.equal(release.mapAt, undefined)
  })

  it('hides the branches the map excludes, naming them in excluded, lists allowed ones as other and unchecked ones last', async () => {
    const master = c.master.master!
    const db = master.database.db
    // Master also built beta, through another workflow.
    seedBuilt(db, 'fixture', 'master', BETA)
    db.prepare(
      "UPDATE app_branches SET checked=?,allowed=?,created=? WHERE workflow='build' AND project_id=(SELECT id FROM projects WHERE slug='fixture')",
    ).run(
      JSON.stringify(['master', 'feature/a', 'feature/b', 'release']),
      JSON.stringify({
        [ALPHA]: ['master', 'feature/a', 'release'],
        [BETA]: ['feature/b'],
      }),
      1_797_000_000_000,
    )
    const alpha = await list('fixture', { app: ALPHA })
    assert.deepEqual(groups(alpha), [
      'built:master',
      'built:feature/a',
      'other:release',
      'unchecked:feature/c',
    ])
    assert.deepEqual(alpha.excluded, ['feature/b'])
    assert.equal(alpha.mapAt, 1_797_000_000_000)
    const beta = await list('fixture', { app: BETA, workflow: 'build' })
    assert.deepEqual(groups(beta), ['built:feature/b', 'unchecked:feature/c'])
    assert.deepEqual(beta.excluded, ['master', 'release', 'feature/a'])
    // Without an app ID the map changes nothing.
    const any = await list('fixture')
    assert(any.branches.every((branch: Json) => branch.group === 'other'))
    assert.equal(any.branches.length, 5)
    assert.deepEqual(any.excluded, [])
    assert.equal(any.mapAt, undefined)
    // A branch-scoped key sees only its branches, excluded ones included.
    const scoped = await list('fixture', { app: ALPHA }, keys.feature)
    assert.deepEqual(groups(scoped), ['built:feature/a', 'unchecked:feature/c'])
    assert.deepEqual(scoped.excluded, ['feature/b'])
  })

  it('finds every built branch with one grouped query, past 200 branches', async () => {
    const master = c.master.master!
    const repo = c.repo('fixtures/many')
    const many = Array.from({ length: 250 }, (_, n): [string, number] => [
      `b/${String(n).padStart(3, '0')}`,
      daysAgo(n),
    ])
    datedBranches(repo, many)
    master.saveProject(localOperator, 'many', {
      name: 'Many',
      repository: repo.url,
      rules: [{ pattern: '**', mode: 'request' }],
      apps: [
        { bundleId: 'com.example.many', name: 'Many', platforms: ['android'] },
      ],
    })
    for (const [branch] of many)
      seedBuilt(master.database.db, 'many', branch, 'com.example.many')
    const db = master.database.db
    const prepare = db.prepare.bind(db)
    let grouped = 0
    db.prepare = ((sql: string) => {
      if (/GROUP BY j\.branch/.test(sql)) grouped++
      return prepare(sql)
    }) as typeof db.prepare
    try {
      const answer = await list('many', { app: 'com.example.many' })
      assert.equal(answer.branches.length, 250)
      assert(answer.branches.every((branch: Json) => branch.group === 'built'))
      assert.deepEqual(
        names(answer),
        many.map(([name]) => name),
      )
      assert.equal(grouped, 1)
    } finally {
      db.prepare = prepare
    }
  })

  it('cuts the list at 2,000 branches and says so', async () => {
    const master = c.master.master!
    const repo = c.repo('fixtures/huge')
    datedBranches(
      repo,
      Array.from({ length: 2001 }, (_, n): [string, number] => [
        `h/${n}`,
        daysAgo(n),
      ]),
    )
    master.saveProject(localOperator, 'huge', {
      name: 'Huge',
      repository: repo.url,
      rules: [{ pattern: '**', mode: 'request' }],
    })
    const answer = await list('huge')
    assert.equal(answer.branches.length, 2000)
    assert.equal(answer.more, true)
    assert.equal(answer.branches[0].name, 'h/0')
    // The excluded list has the same cap.
    master.saveProject(localOperator, 'huge', {
      name: 'Huge',
      repository: repo.url,
      rules: [{ pattern: '**', mode: 'request' }],
      apps: [
        { bundleId: 'com.example.huge', name: 'Huge', platforms: ['android'] },
      ],
    })
    master.database.db
      .prepare(
        "INSERT INTO app_branches(project_id,workflow,branch,commit_sha,created,checked,allowed) SELECT id,'build','h/0','c',1,?,'{}' FROM projects WHERE slug='huge'",
      )
      .run(JSON.stringify(Array.from({ length: 2001 }, (_, n) => `h/${n}`)))
    const excluded = await list('huge', { app: 'com.example.huge' })
    assert.equal(excluded.branches.length, 0)
    assert.equal(excluded.excluded.length, 2000)
    assert.equal(excluded.more, true)
  })

  it('answers 404 for an unknown project or app ID, and 503 when a new mirror cannot be fetched', async () => {
    const master = c.master.master!
    let reply = await c.api('GET', projectBranchesPath('nowhere'))
    assert.equal(reply.status, 404, reply.text)
    reply = await c.api(
      'GET',
      projectBranchesPath('fixture', { app: 'com.example.unknown' }),
    )
    assert.equal(reply.status, 404, reply.text)
    assert.match(reply.json.error, /not an app ID of fixture/)
    master.saveProject(localOperator, 'ghost', {
      name: 'Ghost',
      repository: 'https://github.com/fixtures/ghost.git',
      rules: [{ pattern: '**', mode: 'request' }],
    })
    // A key that may not request gets none without the mirror being touched.
    assert.deepEqual(names(await list('ghost', {}, keys.reader)), [])
    assert(
      !existsSync(
        master.mirrors.dir('ghost', 'https://github.com/fixtures/ghost.git'),
      ),
    )
    reply = await c.api('GET', projectBranchesPath('ghost'))
    assert.equal(reply.status, 503, reply.text)
    assert.match(reply.json.error, /cannot fetch fixtures\/ghost/)
  })
})

describe('builtBranches on the master', () => {
  /** A master database with project 1, `p`, and one run per row: branch, workflow, graph, app ID, when. */
  function seeded(
    runs: Array<[string, string, string, string | null, number]>,
    apps: Array<[graph: string, app: string, kind: 'publishes' | 'numbers']>,
  ): DatabaseSync {
    const db = new DatabaseSync(':memory:')
    migrateMaster(db)
    db.exec(
      "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'p','P','https://example.test/p.git','pipeline',3600,0)",
    )
    for (const graph of new Set(runs.map((run) => run[2])))
      db.prepare(
        "INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,1,'b',?,'build','{}',0)",
      ).run(graph, 'b'.repeat(40))
    for (const [graph, app, kind] of apps)
      db.prepare(
        'INSERT INTO graph_apps(project_id,graph_key,app,kind) VALUES(1,?,?,?)',
      ).run(graph, app, kind)
    runs.forEach(([branch, workflow, graph, app, created], n) =>
      db
        .prepare(
          "INSERT INTO jobs(id,project_id,workflow,number,branch,trigger,status,created,request,graph_key,app_id) VALUES(?,1,?,?,?,'request','succeeded',?,'{}',?,?)",
        )
        .run(`r${n}`, workflow, n + 1, branch, created, graph, app),
    )
    return db
  }

  it('lists a branch whose run publishes the app ID, or was requested for it and numbers it, with its latest such run', () => {
    const db = seeded(
      [
        ['main', 'build', 'g-pub', null, 10],
        ['main', 'build', 'g-pub', null, 30],
        ['asked', 'build', 'g-num', ALPHA, 20],
        ['unasked', 'build', 'g-num', null, 40],
        ['other-app', 'build', 'g-other', null, 50],
        ['setup', '@setup', 'g-pub', null, 60],
      ],
      [
        ['g-pub', ALPHA, 'publishes'],
        ['g-num', ALPHA, 'numbers'],
        ['g-other', BETA, 'publishes'],
      ],
    )
    assert.deepEqual([...builtBranches(db, 'p', ALPHA)].sort(), [
      ['asked', 20],
      ['main', 30],
    ])
    assert.deepEqual([...builtBranches(db, 'nope', ALPHA)], [])
  })

  it('starts from the app ID’s graph_apps rows and finds their runs by jobs_graph, scanning no project’s runs', () => {
    const db = seeded([], [])
    const prepare = db.prepare.bind(db)
    const statements: string[] = []
    db.prepare = (sql: string): StatementSync => {
      statements.push(sql)
      return prepare(sql)
    }
    builtBranches(db, 'p', ALPHA)
    const query = statements.find((sql) => sql.includes('GROUP BY'))!
    const plan = prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all('p', ALPHA)
      .map((row) => String(row.detail))
    assert.match(plan[0]!, /^SEARCH ga USING COVERING INDEX/, plan.join('\n'))
    assert(
      plan.some((detail) => /SEARCH j USING INDEX jobs_graph/.test(detail)),
      plan.join('\n'),
    )
    assert(!plan.some((detail) => /SCAN j\b/.test(detail)), plan.join('\n'))
  })
})
