/**
 * The results of runs as GitHub commit statuses, for workflows with
 * `commitStatus: true`. `commit_results` has what each run says for each
 * context, and `commit_statuses` what GitHub is to show for it: both are
 * written in the transaction of the change that caused them. One sender
 * posts the rows of `commit_statuses` that are due. Descriptions are fixed
 * phrases: no log text or reason leaves the master, as a repository may be
 * public.
 */
import type { EngineClock } from '../node/engine.js'
import {
  isTerminal,
  type Graph,
  type GraphWorkflow,
  type StageState,
} from '../pipeline/graph.js'
import type { MasterDatabase } from './database.js'
import { githubApiName, GitHubRefused, type GitHub } from './github.js'
import { newestGraph } from './graphs.js'

type Row = Record<string, unknown>

/** What GitHub shows beside a commit. */
export type CommitState = 'pending' | 'success' | 'failure' | 'error'
interface Result {
  context: string
  state: CommitState
  description: string
}

interface Answer {
  status?: number
  waitMs?: number | undefined
  credentials?: true
}

/** Why a run ended that a newer one of its concurrency group replaced. */
export const REPLACED = 'Cancelled by a newer run in its concurrency group'
/** Why a run ended that passed its workflow timeout. */
export const TIMED_OUT = 'The run passed its workflow timeout'
/** The context of a run that ended before its stages existed. */
export const SETUP_CONTEXT = 'mason/setup'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
/** GitHub's limits for what makes content: one request at a time, a second apart, under 500 an hour. */
const GAP_MS = SECOND_MS
export const HOURLY_POSTS = 450
const POST_MS = 15 * SECOND_MS
/** The wait after a request that failed; it doubles up to the longest. */
const FIRST_WAIT_MS = 10 * SECOND_MS
const LONGEST_WAIT_MS = 10 * MINUTE_MS
/** How often a connection that cannot post is looked at again. */
const NO_ACCESS_MS = MINUTE_MS
/** A status is given up this long after its last change. */
const GIVE_UP_MS = DAY_MS
/** A commit's rows stay this long after their last change. */
const KEEP_MS = 7 * DAY_MS

/** `45 s`, `4 min` or `1 h 5 min`. */
function duration(ms: number): string {
  if (ms < MINUTE_MS) return `${Math.max(0, Math.round(ms / SECOND_MS))} s`
  const minutes = Math.round(ms / MINUTE_MS)
  if (minutes < 60) return `${minutes} min`
  const rest = minutes % 60
  return `${Math.floor(minutes / 60)} h${rest === 0 ? '' : ` ${rest} min`}`
}

/** Whether a run has ended. */
const ended = (status: unknown): boolean =>
  status !== 'queued' && status !== 'running'

/** What was sent, to tell whether GitHub shows a row already. */
const fingerprint = (row: Row): string =>
  JSON.stringify([row.state, row.description, row.run])

export interface CommitStatusOptions {
  master: MasterDatabase
  github: Pick<GitHub, 'postStatus' | 'kind'>
  /** The host's public address, which a status links to; no link without one. */
  origin: () => string | undefined
  log: (line: string) => void
  clock?: EngineClock
}

export class CommitStatuses {
  private readonly master: MasterDatabase
  private readonly clock: EngineClock
  private stopped = true
  private timer: unknown
  private sending: Promise<void> | undefined
  private readonly abort = new AbortController()
  /** When each request of the last hour was made, oldest first. */
  private posts: number[] = []
  /** When the last request ended. */
  private last = Number.NEGATIVE_INFINITY
  /** The requests that failed since one succeeded, and until when none is made. */
  private failures = 0
  private until = Number.NEGATIVE_INFINITY
  private refused: number | undefined

  constructor(private readonly options: CommitStatusOptions) {
    this.master = options.master
    this.clock = options.clock ?? {
      now: this.master.now,
      setTimeout: (run, ms): NodeJS.Timeout => setTimeout(run, ms).unref(),
      clearTimeout: (handle): void => clearTimeout(handle as NodeJS.Timeout),
    }
  }
  private get db(): MasterDatabase['db'] {
    return this.master.db
  }

  // ── What runs say ─────────────────────────────────────────────────────

  /**
   * Writes what a run says now. The caller's transaction holds the change
   * that caused it; a run that says nothing new writes nothing.
   */
  record(id: string): void {
    const job = this.db
      .prepare(
        'SELECT id,project_id,workflow,branch,requested_commit,commit_sha,trigger,status,created,reason,cancel,graph_key FROM jobs WHERE id=?',
      )
      .get(id)
    const commit = job?.commit_sha ?? job?.requested_commit
    if (job == null || commit == null) return
    const project = this.db
      .prepare('SELECT repository FROM projects WHERE id=?')
      .get(Number(job.project_id))
    if (githubApiName(String(project?.repository)) == null) return
    this.master.transaction(() => {
      this.write(job, String(commit), this.results(job, String(commit)))
    })
  }

  private results(job: Row, commit: string): Result[] {
    const graph =
      job.graph_key == null
        ? undefined
        : this.db
            .prepare('SELECT graph FROM graphs WHERE key=?')
            .get(String(job.graph_key))
    const workflow =
      graph == null
        ? undefined
        : (JSON.parse(String(graph.graph)) as Graph).workflows.find(
            (entry) => entry.name === job.workflow,
          )
    const stages = this.db
      .prepare(
        "SELECT name,status,started,finished FROM job_stages WHERE job_id=? AND name<>'@setup'",
      )
      .all(String(job.id))
    if (stages.length > 0)
      return [
        ...this.setupPassed(job, commit),
        ...(workflow?.commitStatus === true
          ? stageResults(job, workflow, stages)
          : []),
      ]
    if (!ended(job.status)) return []
    const replaced = job.reason === REPLACED
    // A run its triggers leave out ends cancelled though nobody cancelled it.
    const leftOut = job.status === 'cancelled' && job.cancel === 0 && !replaced
    if (graph != null && (workflow?.commitStatus !== true || leftOut))
      return this.setupPassed(job, commit)
    if (graph == null && !this.expected(job)) return []
    if (job.status === 'cancelled' && this.othersHaveStages(job, commit))
      return []
    return [
      {
        context: SETUP_CONTEXT,
        state: 'error',
        description: replaced
          ? 'Stopped: a newer push replaced this run'
          : job.status === 'cancelled'
            ? 'Cancelled'
            : graph == null
              ? 'Setup failed'
              : 'The run could not start',
      },
    ]
  }

  /** A setup that worked says so only where an earlier one of the commit did not. */
  private setupPassed(job: Row, commit: string): Result[] {
    return this.db
      .prepare(
        'SELECT 1 FROM commit_results WHERE project_id=? AND commit_sha=? AND context=? LIMIT 1',
      )
      .get(Number(job.project_id), commit, SETUP_CONTEXT) == null
      ? []
      : [
          {
            context: SETUP_CONTEXT,
            state: 'success',
            description: 'Setup passed',
          },
        ]
  }

  /**
   * Whether a run whose setup recorded no graph would have shown results,
   * by the newest graph of its branch, else of the default branch: a push's
   * setup of `build` stands for every workflow that pushes start.
   */
  private expected(job: Row): boolean {
    const project = Number(job.project_id)
    const newest =
      newestGraph(this.master, project, String(job.branch)) ??
      newestGraph(
        this.master,
        project,
        String(
          this.db
            .prepare('SELECT default_branch FROM projects WHERE id=?')
            .get(project)?.default_branch,
        ),
      )
    const any = job.trigger === 'push' && job.workflow === 'build'
    return (
      newest?.workflows.some(
        (workflow) =>
          workflow.commitStatus === true &&
          (any || workflow.name === job.workflow),
      ) === true
    )
  }

  private othersHaveStages(job: Row, commit: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT 1 FROM commit_results WHERE project_id=? AND commit_sha=? AND context<>? AND run<>? LIMIT 1',
        )
        .get(Number(job.project_id), commit, SETUP_CONTEXT, String(job.id)) !=
      null
    )
  }

  /** Writes a run's results, and what GitHub is to show for those that changed: as many statements for any number of stages. */
  private write(job: Row, commit: string, results: Result[]): void {
    if (results.length === 0) return
    const project = Number(job.project_id)
    const run = String(job.id)
    const now = this.clock.now()
    const said = new Map(
      this.db
        .prepare(
          'SELECT context,run,state,description FROM commit_results WHERE project_id=? AND commit_sha=? AND run=?',
        )
        .all(project, commit, run)
        .map((row) => [String(row.context), fingerprint(row)]),
    )
    const changed = results.filter(
      (result) => said.get(result.context) !== fingerprint({ ...result, run }),
    )
    if (changed.length === 0) return
    this.db
      .prepare(
        "INSERT INTO commit_results(project_id,commit_sha,context,run,created,state,description,changed_at) SELECT ?,?,value->>'context',?,?,value->>'state',value->>'description',? FROM json_each(?) WHERE true ON CONFLICT(project_id,commit_sha,context,run) DO UPDATE SET state=excluded.state,description=excluded.description,changed_at=excluded.changed_at",
      )
      .run(
        project,
        commit,
        run,
        Number(job.created),
        now,
        JSON.stringify(changed),
      )
    // The newest run that has or awaits a result; an `error` only when every run ended so.
    const shown = this.db
      .prepare(
        "SELECT context,run,state,description FROM (SELECT *,ROW_NUMBER() OVER (PARTITION BY context ORDER BY state='error', created DESC, run DESC) AS place FROM commit_results WHERE project_id=? AND commit_sha=? AND context IN (SELECT value FROM json_each(?))) WHERE place=1",
      )
      .all(
        project,
        commit,
        JSON.stringify(changed.map((result) => result.context)),
      )
    const rows = new Map(
      this.db
        .prepare(
          'SELECT context,run,state,description,posted FROM commit_statuses WHERE project_id=? AND commit_sha=?',
        )
        .all(project, commit)
        .map((row) => [String(row.context), row]),
    )
    const due = shown.flatMap((status) => {
      const row = rows.get(String(status.context))
      if (row != null && fingerprint(row) === fingerprint(status)) return []
      // GitHub may show it already, when what came between was never sent.
      const next = row?.posted === fingerprint(status) ? null : now
      return [{ ...status, next }]
    })
    if (due.length === 0) return
    this.db
      .prepare(
        "INSERT INTO commit_statuses(project_id,commit_sha,context,run,state,description,next_attempt,changed_at) SELECT ?,?,value->>'context',value->>'run',value->>'state',value->>'description',value->>'next',? FROM json_each(?) WHERE true ON CONFLICT(project_id,commit_sha,context) DO UPDATE SET run=excluded.run,state=excluded.state,description=excluded.description,attempts=0,next_attempt=CASE WHEN excluded.next_attempt IS NULL THEN NULL ELSE COALESCE(commit_statuses.next_attempt,excluded.next_attempt) END,changed_at=excluded.changed_at",
      )
      .run(project, commit, now, JSON.stringify(due))
    this.wake()
  }

  /** The hourly cleanup: a commit's rows go 7 days after the last of them changed. */
  cleanup(now = this.clock.now()): void {
    this.master.transaction(() => {
      // The results say which commits are old, so they go last.
      for (const table of ['commit_statuses', 'commit_results'])
        this.db
          .prepare(
            `DELETE FROM ${table} WHERE (project_id,commit_sha) IN (SELECT project_id,commit_sha FROM commit_results GROUP BY project_id,commit_sha HAVING MAX(changed_at)<?)`,
          )
          .run(now - KEEP_MS)
    })
  }

  // ── The sender ────────────────────────────────────────────────────────

  start(): void {
    this.stopped = false
    this.wake()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.clock.clearTimeout(this.timer)
    this.timer = undefined
    this.abort.abort()
    await this.sending
  }

  /** Looks for a due row soon, after the caller's transaction; a wait under way goes on. */
  private wake(): void {
    if (this.timer == null && this.sending == null) this.sleep(0)
  }

  private sleep(ms: number): void {
    if (this.stopped) return
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined
      this.sending = this.pass()
        .catch((error: unknown) => {
          this.options.log(
            `Sending commit statuses failed: ${(error as Error).message}`,
          )
          return LONGEST_WAIT_MS
        })
        .then((next) => {
          this.sending = undefined
          if (next != null) this.sleep(next)
        })
    }, ms)
  }

  /** Settles once the request under way, if any, has ended; for tests. */
  async settled(): Promise<void> {
    await this.sending
  }

  /** Makes at most one request; answers how long until the next pass, or nothing while no row is due. */
  private async pass(): Promise<number | undefined> {
    const now = this.clock.now()
    this.db
      .prepare(
        'UPDATE commit_statuses SET next_attempt=NULL WHERE next_attempt<=? AND changed_at<=?',
      )
      .run(now - GIVE_UP_MS, now - GIVE_UP_MS)
    const row = this.db.prepare(NEXT_ROW).get()
    if (row == null) return undefined
    this.posts = this.posts.filter((at) => at > now - HOUR_MS)
    const wait = Math.max(
      this.until - now,
      this.last + GAP_MS - now,
      this.posts.length < HOURLY_POSTS
        ? 0
        : this.posts[this.posts.length - HOURLY_POSTS]! + HOUR_MS - now,
    )
    if (wait > 0) return wait
    if (!this.access()) return NO_ACCESS_MS
    this.posts.push(now)
    const answer = await this.post(row)
    this.last = this.clock.now()
    // A stopped master leaves the row due for the next one.
    if (this.stopped) return undefined
    this.settle(row, answer)
    return Math.max(GAP_MS, this.until - this.last)
  }

  /** An SSH key reaches git alone, and no connection reaches nothing. */
  private access(): boolean {
    const kind = this.options.github.kind()
    return kind === 'token' || kind === 'app'
  }

  /** GitHub's answer, or none when it could not be reached; `credentials` when it refused those before the status was sent. */
  private async post(row: Row): Promise<Answer> {
    const origin = this.options.origin()
    const ending = new AbortController()
    const timer = this.clock.setTimeout(() => {
      ending.abort()
    }, POST_MS)
    try {
      return await this.options.github.postStatus(
        String(row.repository),
        String(row.commit_sha),
        {
          state: row.state as CommitState,
          context: String(row.context),
          description: String(row.description),
          ...(origin == null
            ? {}
            : { target_url: `${origin}/runs/${String(row.run)}` }),
        },
        AbortSignal.any([ending.signal, this.abort.signal]),
      )
    } catch (error) {
      return error instanceof GitHubRefused
        ? { status: error.status, credentials: true }
        : {}
    } finally {
      this.clock.clearTimeout(timer)
    }
  }

  private settle(row: Row, { status, waitMs, credentials }: Answer): void {
    const key = [
      Number(row.project_id),
      String(row.commit_sha),
      String(row.context),
    ] as const
    if (status === 201) {
      this.failures = 0
      this.refused = undefined
      // A change made meanwhile is still to be sent.
      this.db
        .prepare(
          'UPDATE commit_statuses SET posted=?,attempts=0,next_attempt=CASE WHEN run=? AND state=? AND description=? THEN NULL ELSE COALESCE(next_attempt,changed_at) END WHERE project_id=? AND commit_sha=? AND context=?',
        )
        .run(
          fingerprint(row),
          String(row.run),
          String(row.state),
          String(row.description),
          ...key,
        )
      return
    }
    // A limit says when it ends; any other 401, 403 or 404 is a refusal.
    if (status === 401 || status === 404 || (status === 403 && waitMs == null))
      this.refused = status
    const again =
      status == null ||
      credentials === true ||
      status >= 500 ||
      [401, 403, 408, 429].includes(status)
    if (!again) {
      // GitHub does not take this one: a later change is another.
      this.db
        .prepare(
          'UPDATE commit_statuses SET attempts=attempts+1,next_attempt=CASE WHEN run=? AND state=? AND description=? THEN NULL ELSE next_attempt END WHERE project_id=? AND commit_sha=? AND context=?',
        )
        .run(
          String(row.run),
          String(row.state),
          String(row.description),
          ...key,
        )
      return
    }
    // It may have arrived when no answer came: what GitHub shows is unknown.
    this.db
      .prepare(
        'UPDATE commit_statuses SET posted=NULL,attempts=attempts+1,next_attempt=COALESCE(next_attempt,changed_at) WHERE project_id=? AND commit_sha=? AND context=?',
      )
      .run(...key)
    if (this.failures === 0)
      this.options.log(
        `GitHub took no commit status (${status == null ? 'no answer' : `status ${status}`}): Mason tries again`,
      )
    this.until =
      this.last +
      Math.max(
        Math.min(FIRST_WAIT_MS * 2 ** this.failures, LONGEST_WAIT_MS),
        Math.min(waitMs ?? 0, DAY_MS),
      )
    this.failures++
  }

  /** Why results are not shown on GitHub, for the master's notices. */
  notices(): string[] {
    const start = 'Check results are not shown on GitHub: '
    const end = 'Use a token or app that may write commit statuses'
    if (!this.access())
      return this.db.prepare('SELECT 1 FROM commit_statuses LIMIT 1').get() ==
        null
        ? []
        : [
            `${start}${this.options.github.kind() === 'ssh' ? 'the GitHub connection is an SSH key' : 'there is no GitHub connection'}. ${end}`,
          ]
    return this.refused == null
      ? []
      : [`${start}GitHub answered ${this.refused}. ${end}`]
  }
}

/** The status due longest, by the partial index `commit_statuses_due`: sent rows are not read. */
export const NEXT_ROW =
  'SELECT s.*,p.repository FROM commit_statuses s JOIN projects p ON p.id=s.project_id WHERE s.next_attempt IS NOT NULL ORDER BY s.next_attempt LIMIT 1'

/** What a run with stages says: one context for each, its post stages left out. */
function stageResults(
  job: Row,
  workflow: GraphWorkflow,
  rows: Row[],
): Result[] {
  const byName = new Map(rows.map((row) => [String(row.name), row]))
  return workflow.stages.flatMap((stage) => {
    const row = byName.get(stage.name)
    if (row == null) return []
    const waited = stage.needs.every((need) =>
      isTerminal(byName.get(need)?.status as StageState | undefined),
    )
    return [
      {
        context: `mason/${stage.name}`,
        ...stageResult(job, row, waited, workflow.timeout * 1000),
      },
    ]
  })
}

/** A stage's state and phrase; `waited` when only a machine was missing. */
function stageResult(
  job: Row,
  row: Row,
  waited: boolean,
  limitMs: number,
): Omit<Result, 'context'> {
  const took =
    row.started == null || row.finished == null
      ? undefined
      : duration(Number(row.finished) - Number(row.started))
  const phrase = (text: string, join: string): string =>
    took == null ? text : `${text} ${join} ${took}`
  switch (row.status) {
    case 'succeeded':
      return { state: 'success', description: phrase('Passed', 'in') }
    case 'failed':
      return { state: 'failure', description: phrase('Failed', 'after') }
    case 'unstable':
      return { state: 'failure', description: phrase('Unstable', 'after') }
    case 'timed_out':
      return { state: 'failure', description: phrase('Timed out', 'after') }
    case 'interrupted':
      return { state: 'error', description: phrase('Interrupted', 'after') }
  }
  // Waiting, running, cancelled or skipped.
  if (!ended(job.status) && row.finished == null)
    return { state: 'pending', description: 'Waiting or running' }
  if (job.reason === REPLACED)
    return {
      state: 'error',
      description: 'Stopped: a newer push replaced this run',
    }
  if (job.reason === TIMED_OUT)
    return {
      state: 'error',
      description:
        row.started == null && waited
          ? `No machine came free in ${duration(limitMs)}`
          : 'Stopped: the run passed its time limit',
    }
  return {
    state: 'error',
    description: row.status === 'skipped' ? 'Skipped' : 'Cancelled',
  }
}
