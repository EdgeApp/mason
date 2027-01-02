import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import type { GraphWorkflow } from '../pipeline/graph.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeClock } from '../test/fakeClock.js'
import {
  CommitStatuses,
  HOURLY_POSTS,
  NEXT_ROW,
  REPLACED,
  TIMED_OUT,
} from './commitStatuses.js'
import { MasterDatabase } from './database.js'
import { GitHub, type GitHubConnection } from './github.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const TOKEN = 'ghp_made_up_token'
const C1 = '1'.repeat(40)
const C2 = '2'.repeat(40)

interface Posted {
  at: number
  commit: string
  context: string
  state: string
  description: string
  url?: string
}
type Answer = number | { status: number; headers: Record<string, string> }
/** A run for the database: its stages' states, or none while it has no stages. */
interface RunSpec {
  id: string
  created?: number
  branch?: string
  commit?: string
  workflow?: string
  trigger?: string
  status?: string
  reason?: string
  cancel?: number
  /** The workflows its setup recorded; `null` when it recorded none. */
  graph?: Array<Partial<GraphWorkflow> & { name: string }> | null
  stages?: Record<string, string | { status: string; took?: number }>
}

const checks = {
  name: 'checks',
  commitStatus: true as const,
  timeout: 24 * 3600,
}

/** Commit statuses over a database in memory, a clock that the test moves and a GitHub that answers as told. */
class Rig {
  readonly clock = new FakeClock()
  readonly db = new DatabaseSync(':memory:')
  readonly master: MasterDatabase
  readonly posted: Posted[] = []
  readonly requests: string[] = []
  readonly logs: string[] = []
  readonly authorizations = new Set<string>()
  connection: GitHubConnection | undefined = { kind: 'token', token: TOKEN }
  origin: string | undefined = 'https://mason.example.com'
  /** What GitHub answers; `hang` never does, and a thrown error is a network's. */
  answer: (post: Posted) => Answer | 'hang' = (): Answer => 201
  statuses: CommitStatuses
  private github: GitHub

  constructor(repository = 'https://github.com/example/app.git') {
    this.clock.time = 10 * DAY
    this.master = new MasterDatabase(this.db, () => this.clock.time)
    this.db
      .prepare(
        "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'app','App',?,'pipeline',3600,0)",
      )
      .run(repository)
    this.github = new GitHub(
      (): GitHubConnection | undefined => this.connection,
      {
        fetch: async (url, init): Promise<Response> =>
          await this.fetch(String(url), init!),
      },
      () => this.clock.time,
    )
    this.statuses = this.boot()
  }

  /** A master that starts, over what the last one left. */
  boot(): CommitStatuses {
    this.statuses = new CommitStatuses({
      master: this.master,
      github: this.github,
      origin: (): string | undefined => this.origin,
      log: (line): void => {
        this.logs.push(line)
      },
      clock: this.clock,
    })
    this.statuses.start()
    return this.statuses
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    this.requests.push(url)
    this.authorizations.add(
      (init.headers as Record<string, string>).authorization ?? 'app',
    )
    if (url.endsWith('/access_tokens')) {
      const answer = this.appAnswer()
      return new Response(JSON.stringify({ token: 'ghs_made_up' }), {
        status: answer,
      })
    }
    const body = JSON.parse(String(init.body)) as Record<string, string>
    const post: Posted = {
      at: this.clock.time,
      commit: url.split('/').at(-1)!,
      context: body.context!,
      state: body.state!,
      description: body.description!,
      ...(body.target_url == null ? {} : { url: body.target_url }),
    }
    assert.match(
      url,
      /^https:\/\/api\.github\.com\/repos\/example\/app\/statuses\/[0-9a-f]{40}$/,
    )
    const answer = this.answer(post)
    if (answer === 'hang')
      return await new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => {
          reject(new Error('aborted'))
        })
      })
    const { status, headers } =
      typeof answer === 'number' ? { status: answer, headers: {} } : answer
    if (status === 201) this.posted.push(post)
    return new Response('{}', { status, headers })
  }
  appAnswer: () => number = () => 201

  /** Lets `ms` pass, with every request made in it answered. */
  async advance(ms: number): Promise<void> {
    const end = this.clock.time + ms
    for (;;) {
      await this.statuses.settled()
      const [next] = this.clock.pending()
      if (next == null || this.clock.time + next > end) break
      this.clock.advance(next)
    }
    this.clock.advance(end - this.clock.time)
  }

  graph(
    key: string,
    branch: string,
    workflows: RunSpec['graph'],
    commit = C1,
  ): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES(?,1,?,?,?,?,?)',
      )
      .run(
        key,
        branch,
        commit,
        'build',
        JSON.stringify({ workflows }),
        this.clock.time,
      )
  }

  /** Writes a run as the scheduler would leave it, and records what it says. */
  run(spec: RunSpec): void {
    const {
      id,
      branch = 'master',
      commit = C1,
      workflow = 'checks',
      trigger = 'push',
      status = 'running',
      graph = [checks],
      stages = {},
    } = spec
    const old = this.db.prepare('SELECT created FROM jobs WHERE id=?').get(id)
    const created = spec.created ?? Number(old?.created ?? this.clock.time)
    this.db.prepare('DELETE FROM jobs WHERE id=?').run(id)
    if (graph != null)
      this.graph(
        `graph-${id}`,
        branch,
        graph.map((entry) => ({
          stages: Object.keys(stages)
            .filter((name) => name !== 'after')
            .map((name) => ({ name, needs: name === 'late' ? ['lint'] : [] })),
          ...entry,
        })) as never,
        commit,
      )
    this.db
      .prepare(
        "INSERT INTO jobs(id,project_id,workflow,number,branch,requested_commit,commit_sha,trigger,status,created,request,reason,cancel,graph_key) VALUES(?,1,?,(SELECT COALESCE(MAX(number),0)+1 FROM jobs),?,?,?,?,?,?,'{}',?,?,?)",
      )
      .run(
        id,
        workflow,
        branch,
        commit,
        graph == null ? null : commit,
        trigger,
        status,
        created,
        spec.reason ?? null,
        spec.cancel ?? 0,
        graph == null ? null : `graph-${id}`,
      )
    for (const [name, value] of Object.entries(stages)) {
      const entry = typeof value === 'string' ? { status: value } : value
      const ended = !['queued', 'running'].includes(entry.status)
      this.db
        .prepare(
          "INSERT INTO job_stages(job_id,name,position,kind,status,started,finished,reason) VALUES(?,?,0,'stage',?,?,?,'secret reason')",
        )
        .run(
          id,
          name,
          entry.status,
          'took' in entry ? 0 : null,
          ended ? (entry.took ?? 0) : null,
        )
    }
    this.statuses.record(id)
  }

  /** What GitHub is to show for a commit: each context's state, its run and phrase. */
  shown(commit = C1): Record<string, string> {
    return Object.fromEntries(
      this.db
        .prepare(
          'SELECT context,state,run,description FROM commit_statuses WHERE commit_sha=? ORDER BY context',
        )
        .all(commit)
        .map((row) => [
          String(row.context),
          `${String(row.state)} ${String(row.run)}: ${String(row.description)}`,
        ]),
    )
  }
  due(): number {
    return Number(
      this.db
        .prepare(
          'SELECT COUNT(*) n FROM commit_statuses WHERE next_attempt IS NOT NULL',
        )
        .get()!.n,
    )
  }
}

describe('What runs say of their commit (U2)', () => {
  it('gives each stage one context, its state and a fixed phrase, never a reason', () => {
    const r = new Rig()
    const states: Array<[string, { status: string; took?: number }, string]> = [
      ['queued', { status: 'queued' }, 'pending a: Waiting or running'],
      ['running', { status: 'running' }, 'pending a: Waiting or running'],
      [
        'approval',
        { status: 'awaiting_approval' },
        'pending a: Waiting or running',
      ],
      [
        'passed',
        { status: 'succeeded', took: 4 * MINUTE },
        'success a: Passed in 4 min',
      ],
      [
        'quick',
        { status: 'succeeded', took: 1400 },
        'success a: Passed in 1 s',
      ],
      ['approved', { status: 'succeeded' }, 'success a: Passed'],
      [
        'failed',
        { status: 'failed', took: HOUR },
        'failure a: Failed after 1 h',
      ],
      [
        'unstable',
        { status: 'unstable', took: 65 * MINUTE },
        'failure a: Unstable after 1 h 5 min',
      ],
      [
        'slow',
        { status: 'timed_out', took: 60 * MINUTE },
        'failure a: Timed out after 1 h',
      ],
      [
        'lost',
        { status: 'interrupted', took: 30 * SECOND },
        'error a: Interrupted after 30 s',
      ],
      ['skipped', { status: 'skipped' }, 'error a: Skipped'],
      [
        'cancelled',
        { status: 'cancelled', took: MINUTE },
        'error a: Cancelled',
      ],
    ]
    for (const [name, state] of states) {
      // An approval waits without an end, as the scheduler leaves it.
      r.run({ id: 'a', commit: C2, stages: { [name]: state } })
      if (state.status === 'awaiting_approval') {
        r.db.exec('UPDATE job_stages SET finished=NULL')
        r.db.exec('DELETE FROM commit_results; DELETE FROM commit_statuses')
        r.statuses.record('a')
      }
    }
    assert.deepEqual(
      r.shown(C2),
      Object.fromEntries(
        states
          .slice(2)
          .map(([name, , text]) => [`mason/${name}`, text])
          .sort(([a], [b]) => (a! < b! ? -1 : 1)),
      ),
    )
    r.run({ id: 'b', stages: { queued: 'queued', running: 'running' } })
    assert.deepEqual(r.shown(), {
      'mason/queued': 'pending b: Waiting or running',
      'mason/running': 'pending b: Waiting or running',
    })
    assert(
      !JSON.stringify(
        r.db.prepare('SELECT * FROM commit_results').all(),
      ).includes('secret'),
    )
  })

  it('says why a whole run ended: replaced, out of time without a machine, or stopped by its failed pass', () => {
    const r = new Rig()
    const end = (id: string, more: Partial<RunSpec>): void =>
      r.run({
        id,
        commit: C1,
        stages: {
          lint: { status: 'cancelled', took: 9 },
          late: 'cancelled',
          unit: 'cancelled',
        },
        ...more,
      })
    end('a', { status: 'cancelled', cancel: 1, reason: REPLACED })
    assert.equal(
      r.shown()['mason/unit'],
      'error a: Stopped: a newer push replaced this run',
    )
    end('b', { status: 'timed_out', cancel: 1, reason: TIMED_OUT })
    assert.equal(
      r.shown()['mason/unit'],
      'error b: No machine came free in 24 h',
    )
    assert.equal(
      r.shown()['mason/lint'],
      'error b: Stopped: the run passed its time limit',
    )
    r.run({
      id: 'c',
      status: 'timed_out',
      cancel: 1,
      reason: TIMED_OUT,
      stages: { lint: 'running', late: 'skipped' },
    })
    assert.equal(
      r.shown()['mason/late'],
      'error c: Stopped: the run passed its time limit',
      'what it needed had not ended',
    )
    // A stage whose worker has not reported when its run ended waits no more.
    r.run({ id: 'd', status: 'failed', stages: { lint: 'running' } })
    assert.equal(r.shown()['mason/lint'], 'error d: Cancelled')
  })

  it('leaves out post stages, workflows without the option, and repositories that are not on GitHub', () => {
    const r = new Rig()
    r.run({ id: 'a', stages: { lint: 'queued', after: 'queued' } })
    assert.deepEqual(Object.keys(r.shown()), ['mason/lint'])
    r.run({
      id: 'b',
      commit: C2,
      graph: [{ name: 'checks' }],
      stages: { lint: { status: 'failed', took: 1 } },
    })
    r.run({
      id: 'c',
      commit: C2,
      graph: [{ name: 'checks' }],
      status: 'failed',
    })
    r.run({ id: 'd', commit: C2, graph: null, status: 'queued' })
    assert.deepEqual(r.shown(C2), {})
    r.statuses.record('no such run')
    const other = new Rig('https://git.example.com/example/app.git')
    other.run({ id: 'a', stages: { lint: 'queued' } })
    assert.deepEqual(other.shown(), {})
  })

  it('a failed setup is `mason/setup`, by its branch’s newest graph, else the default branch’s, until a later setup of the commit passes', () => {
    const r = new Rig()
    const build = (id: string, more: Partial<RunSpec> = {}): void =>
      r.run({ id, workflow: 'build', graph: null, status: 'failed', ...more })
    // A project that shows nothing, and one whose first setup fails.
    build('a')
    assert.deepEqual(r.shown(), {})
    r.graph('m', 'master', [{ name: 'build' }, checks])
    build('b', { branch: 'paul/new' })
    assert.deepEqual(r.shown(), { 'mason/setup': 'error b: Setup failed' })
    // A branch whose own graph has no such workflow shows none.
    r.graph('old', 'paul/old', [{ name: 'build' }], C2)
    build('c', { branch: 'paul/old', commit: C2 })
    assert.deepEqual(r.shown(C2), {})
    // A requested run of a workflow stands for that one alone.
    build('d', { commit: C2, trigger: 'request' })
    assert.deepEqual(r.shown(C2), {})
    r.run({
      id: 'e',
      commit: C2,
      graph: null,
      status: 'failed',
      trigger: 'request',
    })
    assert.deepEqual(r.shown(C2), { 'mason/setup': 'error e: Setup failed' })
    // The next setup of the commit passes: the push's own run ends, as build has no push trigger.
    build('f', { graph: [{ name: 'build' }, checks], status: 'cancelled' })
    assert.deepEqual(r.shown(), { 'mason/setup': 'success f: Setup passed' })
    // A commit whose setups all passed has no such context.
    r.run({ id: 'g', commit: '3'.repeat(40), stages: { lint: 'queued' } })
    assert.deepEqual(Object.keys(r.shown('3'.repeat(40))), ['mason/lint'])
  })

  it('a run that ends between its setup and its stages says so', () => {
    const r = new Rig()
    r.run({ id: 'a', status: 'failed' })
    assert.deepEqual(r.shown(), {
      'mason/setup': 'error a: The run could not start',
    })
    r.run({ id: 'b', commit: C2, status: 'cancelled', cancel: 1 })
    assert.deepEqual(r.shown(C2), { 'mason/setup': 'error b: Cancelled' })
    // One that its own push trigger leaves out was never to run.
    const c3 = '3'.repeat(40)
    r.run({ id: 'c', commit: c3, status: 'cancelled' })
    assert.deepEqual(r.shown(c3), {})
  })

  it('on two branches’ commit, the newest run with a result shows, and a replaced or cancelled one gives the context back', () => {
    const passed = { status: 'succeeded', took: MINUTE }
    for (const [reason, phrase] of [
      [REPLACED, 'Stopped: a newer push replaced this run'],
      ['Cancelled', 'Cancelled'],
    ] as const) {
      const stopped = { status: 'cancelled', cancel: 1, reason }
      // The older one finished before.
      const r = new Rig()
      r.run({ id: 'old', created: 1, stages: { lint: passed } })
      r.run({ id: 'new', created: 2, stages: { lint: 'running' } })
      assert.equal(r.shown()['mason/lint'], 'pending new: Waiting or running')
      r.run({
        id: 'new',
        created: 2,
        ...stopped,
        stages: { lint: 'cancelled' },
      })
      assert.equal(r.shown()['mason/lint'], 'success old: Passed in 1 min')
      // Still running, and finished after.
      const s = new Rig()
      s.run({ id: 'old', created: 1, stages: { lint: 'running' } })
      s.run({ id: 'new', created: 2, stages: { lint: 'running' } })
      s.run({
        id: 'new',
        created: 2,
        ...stopped,
        stages: { lint: 'cancelled' },
      })
      assert.equal(s.shown()['mason/lint'], 'pending old: Waiting or running')
      s.run({
        id: 'old',
        created: 1,
        stages: { lint: { status: 'failed', took: MINUTE } },
      })
      assert.equal(s.shown()['mason/lint'], 'failure old: Failed after 1 min')
      // Ended before its stages existed: nothing of it shows beside a run with stages.
      const t = new Rig()
      t.run({ id: 'old', created: 1, stages: { lint: 'running' } })
      t.run({ id: 'new', created: 2, ...stopped })
      assert.deepEqual(Object.keys(t.shown()), ['mason/lint'])
      // And when no run of the commit has any: it does, until one has.
      const u = new Rig()
      u.run({ id: 'new', created: 2, ...stopped })
      assert.deepEqual(u.shown(), { 'mason/setup': `error new: ${phrase}` })
      u.run({ id: 'old', created: 1, stages: { lint: 'running' } })
      assert.deepEqual(u.shown(), {
        'mason/lint': 'pending old: Waiting or running',
        'mason/setup': 'success old: Setup passed',
      })
      // Every run ended so: the newest one's.
      const v = new Rig()
      v.run({
        id: 'old',
        created: 1,
        ...stopped,
        stages: { lint: 'cancelled' },
      })
      v.run({ id: 'new', created: 2, ...stopped, stages: { lint: 'skipped' } })
      assert.match(v.shown()['mason/lint']!, /^error new: /)
    }
  })

  it('a newer run’s result replaces the older ones, and an older run never replaces it', () => {
    const r = new Rig()
    const failed = { status: 'failed', took: MINUTE }
    r.run({ id: 'a', created: 1, stages: { lint: failed } })
    r.run({
      id: 'b',
      created: 2,
      trigger: 'restart',
      stages: { lint: 'queued' },
    })
    assert.match(r.shown()['mason/lint']!, /^pending b/)
    r.run({ id: 'b', created: 2, stages: { lint: failed } })
    r.run({
      id: 'a',
      created: 1,
      stages: { lint: { status: 'succeeded', took: MINUTE } },
    })
    assert.match(r.shown()['mason/lint']!, /^failure b/)
  })

  it('a commit’s rows go 7 days after its last change', () => {
    const r = new Rig()
    r.run({ id: 'a', stages: { lint: 'queued', unit: 'queued' } })
    r.run({ id: 'b', commit: C2, stages: { lint: 'queued' } })
    r.clock.time += 5 * DAY
    r.run({
      id: 'a',
      stages: { lint: { status: 'succeeded', took: 1 }, unit: 'queued' },
    })
    r.clock.time += 2 * DAY + 1
    r.statuses.cleanup()
    assert.deepEqual(Object.keys(r.shown()), ['mason/lint', 'mason/unit'])
    assert.deepEqual(r.shown(C2), {})
    r.statuses.cleanup(r.clock.time + 5 * DAY)
    for (const table of ['commit_results', 'commit_statuses'])
      assert.equal(r.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n, 0)
  })
})

describe('The queries of commit statuses', () => {
  const queries = (r: Rig, run: () => void): number => {
    const prepare = r.db.prepare.bind(r.db)
    let count = 0
    r.db.prepare = (sql): ReturnType<typeof prepare> => {
      count++
      return prepare(sql)
    }
    try {
      run()
    } finally {
      r.db.prepare = prepare
    }
    return count
  }

  it('are as many for 200 stages, and 200 commits, as for 2', () => {
    const counts = [2, 200].map((size) => {
      const r = new Rig()
      const stages = Object.fromEntries(
        Array.from({ length: size }, (_, n) => [`s${n}`, 'queued']),
      )
      const first = queries(r, () => {
        r.run({ id: 'a', stages })
      })
      const rig = first - size
      r.db
        .prepare("UPDATE job_stages SET status='succeeded' WHERE name='s0'")
        .run()
      const one = queries(r, () => {
        r.statuses.record('a')
      })
      assert.match(r.shown()['mason/s0']!, /^success a/)
      const same = queries(r, () => {
        r.statuses.record('a')
      })
      for (let n = 0; n < size; n++)
        r.run({
          id: `c${n}`,
          commit: String(n).padStart(40, 'c'),
          stages: { lint: 'queued' },
        })
      const old = queries(r, () => {
        r.statuses.cleanup(r.clock.time + 8 * DAY)
      })
      assert.equal(
        r.db.prepare('SELECT COUNT(*) n FROM commit_statuses').get()!.n,
        0,
      )
      return { rig, one, same, old }
    })
    assert.deepEqual(counts[1], counts[0])
  })
})

describe('Sending commit statuses (U3)', () => {
  /** A rig with `n` rows due, one commit each. */
  const waiting = (n: number): Rig => {
    const r = new Rig()
    for (let i = 0; i < n; i++)
      r.run({
        id: `run-${i}`,
        commit: i.toString(16).padStart(40, '0'),
        stages: { lint: 'queued' },
      })
    return r
  }

  it('posts each state once, with its run’s address, a second apart; a state overtaken is never sent', async () => {
    const r = new Rig()
    r.run({ id: 'a', stages: { lint: 'queued', unit: 'queued' } })
    await r.advance(5 * SECOND)
    assert.deepEqual(r.posted, [
      {
        at: 10 * DAY,
        commit: C1,
        context: 'mason/lint',
        state: 'pending',
        description: 'Waiting or running',
        url: 'https://mason.example.com/runs/a',
      },
      {
        ...r.posted[1]!,
        at: 10 * DAY + SECOND,
        context: 'mason/unit',
      },
    ])
    assert.equal(r.clock.pending().length, 0, 'nothing waits once all is sent')
    r.posted.length = 0
    r.origin = undefined
    r.run({ id: 'b', commit: C2, stages: { lint: 'queued' } })
    r.run({
      id: 'b',
      commit: C2,
      stages: { lint: { status: 'succeeded', took: MINUTE } },
    })
    await r.advance(5 * SECOND)
    assert.deepEqual(
      r.posted.map(({ state, url }) => [state, url]),
      [['success', undefined]],
    )
    // What GitHub shows already is not sent again, when what came between was not sent.
    r.run({ id: 'z', commit: C2, stages: { lint: 'queued' } })
    r.run({
      id: 'z',
      commit: C2,
      status: 'cancelled',
      cancel: 1,
      stages: { lint: 'cancelled' },
    })
    assert.match(r.shown(C2)['mason/lint']!, /^success b/)
    assert.equal(r.due(), 0)
  })

  it('a change while a request is under way is sent after it', async () => {
    const r = new Rig()
    r.answer = (post): number => {
      if (post.state === 'pending')
        r.run({
          id: 'a',
          stages: { lint: { status: 'failed', took: MINUTE } },
        })
      return 201
    }
    r.run({ id: 'a', stages: { lint: 'queued' } })
    await r.advance(5 * SECOND)
    assert.deepEqual(
      r.posted.map(({ state }) => state),
      ['pending', 'failure'],
    )
    // So is one whose older state GitHub did not take.
    r.answer = (post): number => {
      if (post.state !== 'pending') return 201
      r.run({ id: 'b', commit: C2, stages: { lint: 'skipped' } })
      return 422
    }
    r.run({ id: 'b', commit: C2, stages: { lint: 'queued' } })
    await r.advance(5 * SECOND)
    assert.equal(r.posted.at(-1)!.state, 'error')
    assert.equal(r.due(), 0)
  })

  it('makes at most 450 requests an hour', async () => {
    const r = waiting(500)
    await r.advance(HOUR - 1)
    assert.equal(r.posted.length, HOURLY_POSTS)
    for (let i = 1; i < r.posted.length; i++)
      assert(r.posted[i]!.at - r.posted[i - 1]!.at >= SECOND)
    await r.advance(MINUTE)
    assert.equal(r.posted.length, 500)
    const at = r.posted.map((post) => post.at)
    for (let i = HOURLY_POSTS; i < at.length; i++)
      assert(at[i]! - at[i - HOURLY_POSTS]! >= HOUR)
  })

  it('after no answer, a 5xx, 401, 403 or 429 nothing is sent until the wait is over, then one request tries', async () => {
    const offline = (): never => {
      throw new TypeError('fetch failed')
    }
    for (const answer of [
      offline,
      (): Answer => 500,
      (): Answer => 401,
      (): Answer => 403,
      (): Answer => 429,
    ]) {
      const r = waiting(500)
      const tries: number[] = []
      r.answer = (post): Answer => {
        tries.push((post.at - 10 * DAY) / SECOND)
        return answer()
      }
      await r.advance(HOUR)
      // 10 s, doubling up to 10 min.
      assert.deepEqual(
        tries,
        [0, 10, 30, 70, 150, 310, 630, 1230, 1830, 2430, 3030],
      )
      assert.equal(r.logs.length, 1, 'one line for all of them')
      // The one that succeeds lets the others follow.
      r.answer = (): Answer => 201
      await r.advance(2 * MINUTE)
      assert(r.posted.length > 60)
      assert.equal(r.posted[0]!.at, 10 * DAY + 3630 * SECOND)
      // The next failure waits 10 s again.
      r.answer = (): Answer => 500
      const from = r.requests.length
      await r.advance(10 * SECOND)
      assert.equal(r.requests.length, from + 1)
    }
  })

  it('waits as long as GitHub’s limits say, when that is longer', async () => {
    const reset = (10 * DAY) / SECOND + 1800
    for (const [answer, wait] of [
      [{ status: 403, headers: { 'retry-after': '120' } }, 120],
      [{ status: 429, headers: { 'retry-after': '5' } }, 10],
      [
        {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(reset),
          },
        },
        1800,
      ],
      // Requests are left, so the reset says nothing.
      [
        {
          status: 429,
          headers: {
            'x-ratelimit-remaining': '7',
            'x-ratelimit-reset': String(reset),
          },
        },
        10,
      ],
      // No more than a day, whatever it says.
      [{ status: 503, headers: { 'retry-after': '99999999' } }, DAY / SECOND],
    ] as Array<[Answer, number]>) {
      const r = waiting(2)
      r.answer = (): Answer => answer
      await r.advance(0)
      r.answer = (): Answer => 201
      await r.advance(wait * SECOND - 1)
      assert.equal(r.requests.length, 1)
      assert.deepEqual(r.statuses.notices(), [], 'a limit is no refusal')
      // After a day the rows are given up; one that changed since is sent.
      r.run({
        id: 'run-0',
        commit: '0'.repeat(40),
        stages: { lint: { status: 'succeeded', took: 1 } },
      })
      await r.advance(1)
      assert.equal(r.requests.length, 2)
    }
  })

  it('gives a row up 24 hours after its last change, and at once on a 404 or 422', async () => {
    const r = waiting(1)
    r.answer = (): Answer => 500
    await r.advance(DAY + 10 * MINUTE)
    assert.equal(r.due(), 0)
    assert.equal(r.clock.pending().length, 0)
    const tries = r.requests.length
    await r.advance(DAY)
    assert.equal(r.requests.length, tries)
    // A later change is another one.
    r.answer = (): Answer => 201
    r.run({
      id: 'run-0',
      commit: '0'.repeat(40),
      stages: { lint: { status: 'succeeded', took: 1 } },
    })
    await r.advance(SECOND)
    assert.equal(r.posted.length, 1)
    for (const status of [404, 422]) {
      const s = waiting(3)
      s.answer = (): Answer => (s.requests.length === 1 ? status : 201)
      await s.advance(3 * SECOND)
      assert.equal(s.requests.length, 3, 'the others do not wait for it')
      assert.equal(s.posted.length, 2)
      assert.equal(s.due(), 0)
    }
  })

  it('a request that hangs ends after 15 seconds, and is tried again', async () => {
    const r = waiting(1)
    r.answer = (): 'hang' => 'hang'
    r.clock.advance(0)
    const ends = r.statuses.settled()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.requests.length, 1)
    r.clock.advance(15 * SECOND)
    await ends
    r.answer = (): Answer => 201
    await r.advance(10 * SECOND - 1)
    assert.equal(r.posted.length, 0)
    await r.advance(1)
    assert.equal(r.posted.length, 1)
  })

  it('rows wait through a restart, also one whose request was under way', async () => {
    const r = waiting(2)
    r.answer = (): 'hang' => 'hang'
    r.clock.advance(0)
    await new Promise((resolve) => setImmediate(resolve))
    await r.statuses.stop()
    await r.advance(HOUR)
    assert.equal(r.requests.length, 1)
    assert.equal(r.due(), 2)
    r.answer = (): Answer => 201
    r.boot()
    await r.advance(2 * SECOND)
    assert.equal(r.posted.length, 2)
  })

  it('the next row is found by the index of what is due alone', () => {
    const r = waiting(1)
    const plan = (sql: string, ...values: number[]): string =>
      r.db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...values)
        .map((row) => String(row.detail))
        .join('\n')
    assert.match(plan(NEXT_ROW), /^SEARCH s USING INDEX commit_statuses_due/)
    assert.doesNotMatch(plan(NEXT_ROW), /TEMP B-TREE/)
    assert.match(
      plan(
        'UPDATE commit_statuses SET next_attempt=NULL WHERE next_attempt<=? AND changed_at<=?',
        0,
        0,
      ),
      /SEARCH commit_statuses USING INDEX commit_statuses_due/,
    )
  })

  it('an SSH key, or no connection, posts nothing and has one notice, until a token does', async () => {
    const r = new Rig()
    r.connection = { kind: 'ssh', privateKey: 'k', publicKey: 'k' }
    assert.deepEqual(r.statuses.notices(), [], 'no result is missing yet')
    r.run({ id: 'a', stages: { lint: 'queued' } })
    await r.advance(HOUR)
    assert.deepEqual(r.requests, [])
    assert.deepEqual(r.statuses.notices(), [
      'Check results are not shown on GitHub: the GitHub connection is an SSH key. Use a token or app that may write commit statuses',
    ])
    r.connection = undefined
    assert.deepEqual(r.statuses.notices(), [
      'Check results are not shown on GitHub: there is no GitHub connection. Use a token or app that may write commit statuses',
    ])
    r.connection = { kind: 'token', token: TOKEN }
    await r.advance(MINUTE)
    assert.equal(r.posted.length, 1)
    assert.deepEqual(r.statuses.notices(), [])
  })

  it('a refusal has one notice with GitHub’s status, which goes when a post succeeds; no line names the token', async () => {
    for (const status of [401, 403, 404]) {
      const r = waiting(3)
      r.answer = (): Answer => status
      await r.advance(HOUR)
      assert.deepEqual(r.statuses.notices(), [
        `Check results are not shown on GitHub: GitHub answered ${status}. Use a token or app that may write commit statuses`,
      ])
      r.answer = (): Answer => 201
      r.run({ id: 'next', commit: C2, stages: { lint: 'queued' } })
      await r.advance(HOUR)
      assert.deepEqual(r.statuses.notices(), [])
      assert.deepEqual([...r.authorizations], [`Bearer ${TOKEN}`])
      assert(!r.logs.join('\n').includes(TOKEN))
    }
  })

  it('an app posts with its installation’s token, asks for a new one after a 401, and its refusal is a notice', async () => {
    const r = new Rig()
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    r.connection = {
      kind: 'app',
      appId: 1,
      installationId: 2,
      privateKey: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    }
    r.appAnswer = (): number => 404
    r.run({ id: 'a', stages: { lint: 'queued' } })
    await r.advance(0)
    assert.match(r.statuses.notices()[0]!, /GitHub answered 404/)
    r.appAnswer = (): number => 201
    r.answer = (): Answer => 401
    // An app that is away is tried again, unlike a repository that is.
    const asked = (): number =>
      r.requests.filter((url) => url.endsWith('/access_tokens')).length
    await r.advance(10 * SECOND)
    assert.equal(asked(), 2)
    r.answer = (): Answer => 201
    await r.advance(20 * SECOND)
    assert.equal(asked(), 3)
    assert.equal(r.posted.length, 1)
    assert(r.authorizations.has('Bearer ghs_made_up'))
    assert.deepEqual(r.statuses.notices(), [])
  })
})

describe('GitHub’s statuses of a cluster’s runs', function () {
  this.timeout(60_000)
  let c: Cluster
  const posts: Array<Record<string, string>> = []
  before(async () => {
    c = await cluster(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'statuses-'),
      ),
      {
        workers: [{ name: 'alpha', type: 'linux', slots: 2 }],
        masterOptions: {
          github: {
            fetch: async (url, init) => {
              if (String(url).endsWith('/user')) return new Response('{}')
              posts.push({
                ...(JSON.parse(String(init!.body)) as Record<string, string>),
                commit: String(url).split('/').at(-1)!,
              })
              return new Response('{}', { status: 201 })
            },
          },
        },
      },
    )
  })
  after(async () => {
    await c?.close()
  })

  it('a push’s stages are pending, then have their results; approvals, cancels and failed setups show too', async () => {
    const master = c.master.master!
    await master.settings.set(
      { role: 'admin', label: 'test' } as never,
      'github',
      { kind: 'token', token: TOKEN },
    )
    const repo = c.repo('example/app')
    const masonfile = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { triggers: [{ request: true }] }, (w) => { w.stage('b', { on: 'linux', run: good }) })
  m.workflow('checks', { triggers: [{ push: true }], commitStatus: true, failFast: false }, (w) => {
    w.stage('good', { on: 'linux', needs: [], run: good })
    w.stage('bad', { on: 'linux', needs: [], run: bad })
    w.approval('gate', { needs: [] })
    w.stage('never', { on: 'nowhere', needs: [], run: good })
  })
}
export async function good(ctx: Stage) {}
export async function bad(ctx: Stage) { throw new Error('private words') }
`
    const commit = repo.commit({ 'Masonfile.ts': masonfile })
    master.saveProject({ role: 'admin', label: 'test' } as never, 'app', {
      repository: repo.url,
      format: 'pipeline',
      rules: [{ pattern: '**', mode: 'automatic' }],
    })
    await master.poller.poll()
    const last = (context: string, sha = commit): string | undefined => {
      const post = posts.findLast(
        (entry) => entry.context === context && entry.commit === sha,
      )
      return post == null ? undefined : `${post.state}: ${post.description}`
    }
    await c.until(
      () =>
        last('mason/good')?.startsWith('success: Passed in ') &&
        last('mason/bad')?.startsWith('failure: Failed after '),
      30_000,
      'the results',
    )
    await c.until(() => last('mason/gate'), 10_000, 'the approval')
    assert.equal(last('mason/gate'), 'pending: Waiting or running')
    const run = master.database.db
      .prepare("SELECT id FROM jobs WHERE workflow='checks'")
      .get() as { id: string }
    master.scheduler.approve(
      { role: 'admin', label: 'test' } as never,
      run.id,
      'gate',
      { approve: true },
    )
    await c.until(
      () => last('mason/gate')?.startsWith('success'),
      10_000,
      'the approval’s result',
    )
    master.scheduler.cancel(run.id)
    await c.until(
      () => last('mason/never') === 'error: Cancelled',
      10_000,
      'the cancelled stage',
    )
    // The push's own build run ended without one, and nothing private went out.
    assert.equal(last('mason/b'), undefined)
    assert.equal(last('mason/setup'), undefined)
    assert(!JSON.stringify(posts).includes('private words'))
    assert.deepEqual(
      master.notices().filter((line) => /GitHub/.test(line)),
      [],
    )
    const broken = repo.commit({
      'Masonfile.ts': "export function setup() { throw new Error('no') }",
    })
    await c.until(
      () =>
        master.run(run.id) != null &&
        !['running'].includes(
          (master.run(run.id) as { status: string }).status,
        ),
      10_000,
      'the run to end',
    )
    await master.poller.poll()
    await c.until(
      () => last('mason/setup', broken) === 'error: Setup failed',
      30_000,
      'the failed setup',
    )
  })
})
