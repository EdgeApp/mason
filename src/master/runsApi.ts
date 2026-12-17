import { existsSync, readFileSync, statSync } from 'node:fs'
import express, { Router } from 'express'
import { lineAt, plainLog } from './logText.js'
import { AUTOMATIC_POLL_MS } from '../builder/automatic.js'
import { branchName } from '../builder/config.js'
import { actorOf, apiErrors, authenticate, json, NotFound } from './api.js'
import { BranchRefused, IdempotencyConflict, QueueFull } from './jobs.js'
import { ProjectNotFound } from './projects.js'
import {
  fileLines,
  lineCount,
  lineNumber,
  MAX_PAGE_LINES,
  newlineBefore,
} from './live.js'
import { allow, allowRole, covers, type Target } from './permissions.js'
import type { Master } from './runtime.js'
import { isGlob } from './rules.js'
import { GraphError, ParamsError, RunRefused } from './scheduler.js'

/** A job in the fields the builder's v1 job API returns, plus `stages`. */
export function v1Job(
  master: Master,
  id: string,
): Record<string, unknown> | undefined {
  const job = master.jobs.job(id)
  if (job == null) return undefined
  const row = master.database.db
    .prepare('SELECT description,reason FROM jobs WHERE id=?')
    .get(id)!
  return {
    id: job.id,
    app: job.app,
    branch: job.branch,
    status: job.status,
    created: job.created,
    ...(job.started == null ? {} : { started: job.started }),
    ...(job.finished == null ? {} : { finished: job.finished }),
    ...(job.commit_sha == null ? {} : { commit_sha: job.commit_sha }),
    ...(job.requested_commit == null
      ? {}
      : { requested_commit: job.requested_commit }),
    automatic: job.automatic,
    ...(job.exit_code == null ? {} : { exit_code: job.exit_code }),
    ...(job.result === undefined ? {} : { result: job.result }),
    cancel: job.cancel,
    quarantine: 0,
    ...(job.client_ip == null ? {} : { client_ip: job.client_ip }),
    project: job.project,
    workflow: job.workflow,
    number: job.number,
    ...(row.description == null
      ? {}
      : { description: String(row.description) }),
    ...(row.reason == null ? {} : { reason: String(row.reason) }),
    stages: master.scheduler.stageViews(id).map((stage) => ({
      name: stage.name,
      status: stage.display,
      ...(stage.workerName == null ? {} : { worker: stage.workerName }),
    })),
  }
}

/** A queue entry as the builder's `/api/queue` returns it, plus `stages`. */
function queueEntry(master: Master, id: string): Record<string, unknown> {
  const job = v1Job(master, id)!
  return {
    ...job,
    started: job.started ?? null,
    finished: job.finished ?? null,
    commit_sha: job.commit_sha ?? null,
    requested_commit: job.requested_commit ?? null,
    exit_code: job.exit_code ?? null,
    cleanup_error: null,
    quarantine_reason: null,
    client_ip: job.client_ip ?? null,
    client_name: null,
    trigger: job.automatic === 1 ? 'poll' : 'api',
  }
}

function buildSettings(master: Master, slug: string): Record<string, unknown> {
  const project = master.projects.get(slug)
  const automatic = project.rules
    .filter((rule) => rule.mode === 'automatic' && !isGlob(rule.pattern))
    .map((rule) => rule.pattern)
  const branches = master.database.db
    .prepare(
      'SELECT * FROM automatic_branches WHERE project_id=? ORDER BY branch',
    )
    .all(project.id)
    .map((row) => ({
      app: project.slug,
      branch: String(row.branch),
      enabled: automatic.includes(String(row.branch)),
      ...(row.last_successful_commit == null
        ? {}
        : { lastSuccessfulCommit: String(row.last_successful_commit) }),
      ...(row.last_attempted_commit == null
        ? {}
        : { lastAttemptedCommit: String(row.last_attempted_commit) }),
      ...(row.last_job_id == null
        ? {}
        : { lastJobId: String(row.last_job_id) }),
      ...(row.last_checked == null
        ? {}
        : { lastChecked: Number(row.last_checked) }),
      ...(row.observed_commit == null
        ? {}
        : { observedCommit: String(row.observed_commit) }),
      ...(row.poll_error == null ? {} : { pollError: String(row.poll_error) }),
      ...(row.waiting_commit == null
        ? {}
        : {
            waitingCommit: String(row.waiting_commit),
            waitingSince: Number(row.waiting_since),
          }),
      ...(row.skipped_commit == null
        ? {}
        : {
            skippedCommit: String(row.skipped_commit),
            skippedReason: String(row.skipped_reason),
          }),
      attempts: 0,
    }))
  return {
    defaultBranch: project.defaultBranch,
    automaticBranches: automatic,
    branches,
    pollIntervalMs: AUTOMATIC_POLL_MS,
  }
}

const refused = (error: unknown): boolean =>
  error instanceof BranchRefused ||
  error instanceof QueueFull ||
  error instanceof IdempotencyConflict ||
  error instanceof ParamsError ||
  error instanceof GraphError ||
  error instanceof RunRefused

const errors: express.ErrorRequestHandler = (error, req, res, next) => {
  if (refused(error))
    return void res.status(400).json({ error: (error as Error).message })
  if (error instanceof ProjectNotFound)
    return apiErrors(new NotFound(error.message), req, res, next)
  apiErrors(error, req, res, next)
}

/** The project and branch of a run, for a key's scopes. */
export function runTarget(master: Master, id: string): Target {
  const row = master.database.db
    .prepare(
      'SELECT p.slug,j.branch FROM jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=?',
    )
    .get(id) as { slug: string; branch: string } | undefined
  if (row == null) throw new NotFound('Run not found')
  return { project: row.slug, branch: row.branch }
}

/** A run's log: the whole run's, one stage's, or one step's lines, numbered from where they start. */
export function runLog(
  master: Master,
  id: string,
  options: { stage?: string; step?: number } = {},
): { text: string; first: number } | undefined {
  if (master.jobs.job(id) == null) return undefined
  if (options.stage == null)
    return { text: master.scheduler.logs(id) ?? '', first: 1 }
  const file = master.scheduler.logFile(id, options.stage)
  const content = existsSync(file) ? readFileSync(file) : Buffer.alloc(0)
  if (options.step == null) return { text: content.toString('utf8'), first: 1 }
  const step = master.database.db
    .prepare(
      'SELECT log_start,log_end FROM job_steps WHERE job_id=? AND stage=? AND id=? ORDER BY attempt DESC LIMIT 1',
    )
    .get(id, options.stage, options.step) as
    | { log_start: number | null; log_end: number | null }
    | undefined
  if (step == null) throw new NotFound('No such step')
  const start = Math.min(step.log_start ?? 0, content.length)
  const end = Math.min(step.log_end ?? content.length, content.length)
  return {
    text: content.subarray(start, end).toString('utf8'),
    first: lineAt(content, start),
  }
}

/** Lines a run's page asks for at once. */
export const PAGE_LINES = 500

/** A page's lines of a run's log: a stage's, a step's, or the whole run's. */
export interface PageLines {
  /** The number of the log's first line: 1, or where a step's lines start in its stage's. */
  start: number
  /** The lines the log holds. */
  total: number
  /** The number of the first line returned. */
  first: number
  /** The lines, each ending in a newline but perhaps the log's last. */
  text: string
  /** The stage log's bytes up to the end of the text, so a live page follows on from there. */
  end: number
}

/**
 * Lines of a run's log by number, for a page that draws only those in view:
 * `count` from line `from`, or the last `count` with `last`. A stage's log,
 * one step's part of it, or the whole run's, its stages' logs one after
 * another.
 */
export async function runLines(
  master: Master,
  id: string,
  options: {
    stage?: string
    step?: number
    from?: number
    last?: boolean
    count?: number
  },
): Promise<PageLines | undefined> {
  if (master.jobs.job(id) == null) return undefined
  const count = Math.max(
    1,
    Math.min(options.count ?? PAGE_LINES, MAX_PAGE_LINES),
  )
  const pick = (start: number, total: number): number =>
    options.last === true
      ? Math.max(start, start + total - count)
      : Math.min(Math.max(options.from ?? start, start), start + total)
  if (options.stage == null) {
    // The whole run's log: each stage's lines, numbered on from the last.
    const files = master.scheduler.logFiles(id)
    const totals = await Promise.all(
      files.map(async (file) => await lineCount(file)),
    )
    const total = totals.reduce((sum, lines) => sum + lines, 0)
    const first = pick(1, total)
    let text = ''
    let want = count
    let base = 1
    for (const [index, file] of files.entries()) {
      const lines = totals[index]!
      if (want > 0 && first + count - want < base + lines) {
        const from = first + count - want
        const part = await fileLines(file, from - base + 1, want)
        const got =
          part.text === ''
            ? 0
            : part.text.split('\n').length - (part.text.endsWith('\n') ? 1 : 0)
        text +=
          part.text.endsWith('\n') || part.text === ''
            ? part.text
            : part.text + '\n'
        want -= got
        // Cut short by the byte limit: the next part would not follow on.
        if (got < Math.min(want + got, base + lines - from)) break
      }
      base += lines
    }
    return { start: 1, total, first, text, end: 0 }
  }
  const file = master.scheduler.logFile(id, options.stage)
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
  // A stage that has written nothing yet (an approval, one still queued) has no lines.
  if (size === 0 && options.step == null)
    return { start: 1, total: 0, first: 1, text: '', end: 0 }
  if (options.step == null) {
    const total = await lineCount(file, size)
    const first = pick(1, total)
    const part = await fileLines(file, first, count)
    return { start: 1, total, first, text: part.text, end: part.end }
  }
  const step = master.database.db
    .prepare(
      'SELECT log_start,log_end FROM job_steps WHERE job_id=? AND stage=? AND id=? ORDER BY attempt DESC LIMIT 1',
    )
    .get(id, options.stage, options.step) as
    | { log_start: number | null; log_end: number | null }
    | undefined
  if (step == null) throw new NotFound('No such step')
  const from = Math.min(step.log_start ?? 0, size)
  const to = Math.min(step.log_end ?? size, size)
  const start = await lineNumber(file, from)
  const total =
    to <= from
      ? 0
      : (await lineNumber(file, to)) - start + (newlineBefore(file, to) ? 0 : 1)
  const first = pick(start, total)
  const part = await fileLines(file, first, count, { from, to })
  return { start, total, first, text: part.text, end: part.end }
}

/** The v1 job API on the master (paths and fields unchanged) and `/api/v2/runs`. */
export function runsApi(master: Master): Router {
  const router = Router()
  const auth = authenticate(master)
  router.use(
    ['/api/jobs', '/api/queue', '/api/apps', '/api/v2/runs', '/api/v2/queue'],
    express.json({ limit: '16kb', strict: true }),
    auth,
  )

  router.post(
    '/api/jobs',
    json((req, res) => {
      const job = master.jobs.request(
        actorOf(res),
        req.body,
        req.socket.remoteAddress?.replace(/^::ffff:/, ''),
      )
      master.scheduler.poke()
      master.database.audit(actorOf(res), 'run.request', job.id)
      res.status(202)
      return v1Job(master, job.id)
    }),
  )
  router.get(
    '/api/jobs/:id',
    json((req, res) => {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.read')
      allow(actorOf(res), 'runs.read', runTarget(master, id))
      const job = v1Job(master, id)
      if (job == null) throw new NotFound('Job not found')
      return job
    }),
  )
  router.get('/api/jobs/:id/log', (req, res, next) => {
    try {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.read')
      allow(actorOf(res), 'runs.read', runTarget(master, id))
      const text = master.scheduler.logs(id)
      if (text == null) throw new NotFound('Build log not found')
      res.type('text/plain').send(text)
    } catch (error) {
      next(error)
    }
  })
  router.get('/api/jobs/:id/logs', (req, res, next) => {
    try {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.read')
      allow(actorOf(res), 'runs.read', runTarget(master, id))
      const text = master.scheduler.logs(id)
      if (text == null) throw new NotFound('Build log not found')
      res.set('X-Mason-Log-Capture', 'full')
      res.attachment(`mason-build-${String(req.params.id)}.log`)
      res.type('text/plain').send(text)
    } catch (error) {
      next(error)
    }
  })
  router.post('/api/jobs/:id/cancel', (req, res, next) => {
    try {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.request')
      allow(actorOf(res), 'runs.request', runTarget(master, id))
      if (!master.scheduler.cancel(id)) {
        res.status(409).json({ error: 'Job is not active' })
        return
      }
      master.database.audit(actorOf(res), 'run.cancel', id)
      res.json({ cancelled: true })
    } catch (error) {
      next(error)
    }
  })
  router.get(
    '/api/queue',
    json((_req, res) => {
      const actor = actorOf(res)
      allowRole(actor, 'runs.read')
      return master.jobs
        .pending()
        .filter((job) => covers(actor, runTarget(master, job.id)))
        .map((job) => queueEntry(master, job.id))
    }),
  )
  router.get(
    '/api/apps',
    json((_req, res) => {
      const actor = actorOf(res)
      allowRole(actor, 'apps.read')
      return master.projects
        .list()
        .filter((project) => covers(actor, { project: project.slug }))
        .map((project) => ({
          slug: project.slug,
          name: project.name,
          enabled: project.enabled,
          platforms: [...new Set(project.apps.flatMap((app) => app.platforms))],
          ...buildSettings(master, project.slug),
        }))
    }),
  )
  router.get(
    '/api/apps/:slug/build-settings',
    json((req, res) => {
      allow(actorOf(res), 'apps.read', { project: String(req.params.slug) })
      return buildSettings(master, String(req.params.slug))
    }),
  )
  router.put(
    '/api/apps/:slug/build-settings',
    json((req, res) => {
      const actor = actorOf(res)
      const slug = String(req.params.slug)
      allowRole(actor, 'projects.change')
      allow(actor, 'projects.change', { project: slug })
      const body = (req.body ?? {}) as {
        defaultBranch?: unknown
        automaticBranches?: unknown
      }
      const project = master.projects.get(slug)
      const automatic = Array.isArray(body.automaticBranches)
        ? body.automaticBranches.map(branchName)
        : undefined
      if (automatic != null && automatic.length > 20)
        throw new BranchRefused('At most 20 automatic branches')
      if (body.defaultBranch != null)
        master.projects.save(actor, slug, {
          defaultBranch: branchName(body.defaultBranch),
        })
      if (automatic != null)
        master.projects.setRules(actor, slug, [
          ...automatic.map((pattern) => ({ pattern, mode: 'automatic' })),
          ...project.rules.filter(
            (rule) =>
              isGlob(rule.pattern) ||
              (rule.mode === 'request' && !automatic.includes(rule.pattern)),
          ),
        ])
      return buildSettings(master, slug)
    }),
  )

  router.get(
    '/api/v2/runs',
    json((req, res) => {
      const actor = actorOf(res)
      allowRole(actor, 'runs.read')
      return master.runs(req.query).filter((run) =>
        covers(actor, {
          project: (run as { project: string }).project,
          branch: (run as { branch: string }).branch,
        }),
      )
    }),
  )
  router.post(
    '/api/v2/runs',
    json(async (req, res) => {
      const actor = actorOf(res)
      allowRole(actor, 'runs.request')
      const body = (req.body ?? {}) as {
        project?: unknown
        app?: unknown
        branch?: unknown
        workflow?: unknown
        params?: unknown
        commit?: unknown
        appId?: unknown
      }
      // A number or a blank is no app ID at all: say so, not "<blank> is not one".
      if (
        body.appId != null &&
        (typeof body.appId !== 'string' || body.appId.trim() === '')
      )
        throw new RunRefused('appId must be an app ID')
      const project = master.projects.resolve(
        String(body.project ?? body.app ?? ''),
      )
      if (project == null) throw new RunRefused('Unknown project')
      const branch =
        body.branch == null ? project.defaultBranch : branchName(body.branch)
      allow(actor, 'runs.request', { project: project.slug, branch })
      const job = await master.scheduler.request(actor, {
        project: project.slug,
        branch,
        ...(typeof body.workflow === 'string'
          ? { workflow: body.workflow }
          : {}),
        ...(body.params === undefined ? {} : { params: body.params }),
        ...(typeof body.commit === 'string' ? { commit: body.commit } : {}),
        ...(typeof body.appId === 'string' ? { appId: body.appId } : {}),
      })
      master.database.audit(actor, 'run.request', job.id)
      res.status(202)
      return master.run(job.id)
    }),
  )
  router.get(
    '/api/v2/runs/:id',
    json((req, res) => {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.read')
      allow(actorOf(res), 'runs.read', runTarget(master, id))
      return master.run(id)
    }),
  )
  router.post(
    '/api/v2/runs/:id/cancel',
    json((req, res) => {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.request')
      allow(actorOf(res), 'runs.request', runTarget(master, id))
      const cancelled = master.scheduler.cancel(id)
      if (cancelled) master.database.audit(actorOf(res), 'run.cancel', id)
      return { cancelled }
    }),
  )
  router.post(
    '/api/v2/runs/:id/restart',
    json((req, res) => {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.request')
      allow(actorOf(res), 'runs.request', runTarget(master, id))
      const stage = (req.body as { stage?: unknown } | null)?.stage
      if (typeof stage !== 'string')
        throw new RunRefused('Name the stage to restart from')
      const job = master.scheduler.restart(
        actorOf(res),
        String(req.params.id),
        stage,
      )
      master.database.audit(actorOf(res), 'run.restart', job.id)
      res.status(201)
      return master.run(job.id)
    }),
  )
  router.post(
    '/api/v2/runs/:id/approve',
    json((req, res) => {
      const body = (req.body ?? {}) as {
        stage?: unknown
        approve?: unknown
        params?: unknown
      }
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.approve')
      allow(actorOf(res), 'runs.approve', runTarget(master, id))
      if (typeof body.stage !== 'string')
        throw new RunRefused('Name the approval')
      master.scheduler.approve(
        actorOf(res),
        String(req.params.id),
        body.stage,
        {
          approve: body.approve !== false,
          ...(body.params === undefined ? {} : { params: body.params }),
        },
      )
      master.database.audit(actorOf(res), 'run.approve', `${id}/${body.stage}`)
      return master.run(id)
    }),
  )
  router.get('/api/v2/runs/:id/logs', (req, res, next) => {
    try {
      const id = String(req.params.id)
      allowRole(actorOf(res), 'runs.read')
      allow(actorOf(res), 'runs.read', runTarget(master, id))
      // A page's lines, by number (?from=, or ?last=1), as JSON: a page
      // draws only the lines in view of a log that can be tens of megabytes.
      if (req.query.from != null || req.query.last != null) {
        const number = (name: string): number | undefined => {
          const value = Number(req.query[name])
          return Number.isSafeInteger(value) ? value : undefined
        }
        const stage = req.query.stage
        const step = number('step')
        const from = number('from')
        const count = number('count')
        runLines(master, id, {
          ...(typeof stage === 'string' ? { stage } : {}),
          ...(typeof stage === 'string' && step != null ? { step } : {}),
          ...(from == null ? {} : { from }),
          ...(req.query.last === '1' ? { last: true } : {}),
          ...(count == null ? {} : { count }),
        })
          .then((lines) => {
            if (lines == null) throw new NotFound('Run not found')
            res.json(lines)
          })
          .catch(next)
        return
      }
      const text = runLog(master, id, {
        ...(typeof req.query.stage === 'string'
          ? { stage: req.query.stage }
          : {}),
        ...(typeof req.query.step === 'string'
          ? { step: Number(req.query.step) }
          : {}),
      })
      if (text == null) throw new NotFound('Run not found')
      const plain = req.query.plain === '1'
      res.set(
        'Content-Disposition',
        `attachment; filename="run-${id}${typeof req.query.stage === 'string' ? '-' + req.query.stage.replace(/[^A-Za-z0-9._-]/g, '_') : ''}${plain ? '' : '.ansi'}.log"`,
      )
      res.type('text/plain').send(plain ? plainLog(text.text) : text.text)
    } catch (error) {
      next(error)
    }
  })
  router.use(
    ['/api/jobs', '/api/queue', '/api/apps', '/api/v2/runs', '/api/v2/queue'],
    errors,
  )
  return router
}
