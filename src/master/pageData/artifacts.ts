import type { DatabaseSync } from 'node:sqlite'
import type { Viewer } from './viewer.js'
import { isGlob, matches } from '../rules.js'
import { downloadOnly } from '../../validation.js'
import type {
  ArtifactRun,
  ArtifactRunDetail,
  ArtifactsList,
  PublishedBuild,
  SavedArtifact,
} from '../../shared/api/artifacts.js'
import type { BranchItem, ProjectRunRow } from '../../shared/api/projects.js'

export interface ArtifactsFilter {
  project?: string
  run?: string
  branch?: string
}

export interface ArtifactsSource {
  db: DatabaseSync
  viewer: Viewer
  now: number
  appVisible: (appId: number) => boolean
  /** Where a run's artifacts are served: this host, or the host's origin from the master. */
  artifactBase: string
  /** For a scoped key: whether its scopes cover a project's branch; without it, every one. */
  covers?: (target: { project: string; branch: string }) => boolean
}

/**
 * The first `limit` of `rows` that `keep` passes, reading no further; the
 * query reads every row (`LIMIT -1`) only when there is a `keep`.
 */
export function firstKept<T>(
  rows: Iterable<T>,
  limit: number,
  keep?: (row: T) => boolean,
): T[] {
  const out: T[] = []
  for (const row of rows) {
    if (keep != null && !keep(row)) continue
    out.push(row)
    if (out.length === limit) break
  }
  return out
}

/**
 * From runs' commits, newest run first, each commit once, from its newest
 * run on a branch `keep` passes: the 30 newest.
 */
export function newestCommits<T extends { sha: string; branch: string }>(
  runs: Iterable<T>,
  keep: (branch: string) => boolean,
): T[] {
  const seen = new Set<string>()
  return firstKept(runs, 30, (run) => {
    if (seen.has(run.sha) || !keep(run.branch)) return false
    seen.add(run.sha)
    return true
  })
}

interface RunRow {
  id: string
  number: number
  workflow: string
  branch: string
  status: string
  commit_sha: string | null
  description: string | null
  created: number
  started: number | null
  finished: number | null
  slug: string
  name: string
}

/** A run's saved artifacts, each with where it downloads and, for a report, its viewer. */
function savedArtifacts(source: ArtifactsSource, run: string): SavedArtifact[] {
  const rows = source.db
    .prepare(
      'SELECT name,stage,kind,size,created_at FROM run_artifacts WHERE job_id=? AND deleting=0 ORDER BY stage,name',
    )
    .all(run) as Array<{
    name: string
    stage: string
    kind: string
    size: number
    created_at: number
  }>
  const base = `${source.artifactBase}/runs/${encodeURIComponent(run)}/artifacts/`
  return rows.map((row) => ({
    name: row.name,
    stage: row.stage,
    kind: row.kind,
    size: Number(row.size),
    created: Number(row.created_at),
    url: base + encodeURIComponent(row.name),
    ...(row.kind === 'report'
      ? { viewUrl: `${base + encodeURIComponent(row.name)}/view` }
      : {}),
  }))
}

/** A run's published builds the viewer may see; one published before builds named their run is found by its commit and branch. */
function runBuilds(
  source: ArtifactsSource,
  run: RunRow,
): Array<{
  id: number
  app_id: number
  name: string
  platform: string
  version: string
  build_number: string
  size: number
  variant: string
  format: string
}> {
  return (
    source.db
      .prepare(
        "SELECT b.id,b.app_id,a.name,b.platform,b.version,b.build_number,b.size,b.variant,b.format FROM builds b JOIN apps a ON a.id=b.app_id WHERE (b.run=? OR (b.run IS NULL AND b.commit_hash=? AND b.branch=?)) AND b.state='ready' AND b.deleted_at IS NULL ORDER BY b.app_id,b.platform,b.variant<>'',b.variant",
      )
      .all(run.id, run.commit_sha ?? '', run.branch) as Array<{
      id: number
      app_id: number
      name: string
      platform: string
      version: string
      build_number: string
      size: number
      variant: string
      format: string
    }>
  ).filter((build) => source.appVisible(build.app_id))
}

/** A run as the Artifacts pages show it. */
function artifactRun(run: RunRow): ArtifactRun {
  return {
    id: run.id,
    number: Number(run.number),
    workflow: run.workflow,
    branch: run.branch,
    status: run.status,
    project: { slug: run.slug, name: run.name },
    commit: run.commit_sha,
    description: run.description,
    created: Number(run.created),
    started: run.started == null ? null : Number(run.started),
    finished: run.finished == null ? null : Number(run.finished),
  }
}

/** A published build as the Artifacts pages and the API show it. */
function publishedBuild(
  build: ReturnType<typeof runBuilds>[number],
): PublishedBuild {
  const only = downloadOnly(build)
  return {
    id: Number(build.id),
    appId: Number(build.app_id),
    app: build.name,
    platform: build.platform,
    version: build.version,
    buildNumber: build.build_number,
    size: Number(build.size),
    variant: build.variant,
    format: build.format,
    ...(only == null ? {} : { downloadOnly: only }),
  }
}

/**
 * One run's Artifacts page: its stages, test results, the builds it
 * published that the viewer may see, and its saved artifacts; undefined for
 * no such run.
 */
export function artifactRunData(
  source: ArtifactsSource,
  id: string,
): ArtifactRunDetail | undefined {
  const run = source.db.prepare(`${runSelect} WHERE j.id=?`).get(id) as
    | RunRow
    | undefined
  if (run == null) return undefined
  const stages = source.db
    .prepare(
      "SELECT name,status,kind,started,finished FROM job_stages WHERE job_id=? AND name NOT LIKE '@%' ORDER BY position",
    )
    .all(run.id) as Array<{
    name: string
    status: string
    kind: string
    started: number | null
    finished: number | null
  }>
  const tests = (
    source.db
      .prepare(
        'SELECT stage,summary FROM run_tests WHERE job_id=? ORDER BY stage,attempt',
      )
      .all(run.id) as Array<{ stage: string; summary: string }>
  ).map((row) => {
    const summary = JSON.parse(row.summary) as {
      passed: number
      failed: number
      skipped: number
    }
    return {
      stage: row.stage,
      passed: Number(summary.passed),
      failed: Number(summary.failed),
      skipped: Number(summary.skipped),
    }
  })
  return {
    run: artifactRun(run),
    stages: stages.map((stage) => ({
      name: stage.name,
      status: stage.status,
      kind: stage.kind,
      started: stage.started == null ? null : Number(stage.started),
      finished: stage.finished == null ? null : Number(stage.finished),
    })),
    tests,
    builds: runBuilds(source, run).map(publishedBuild),
    artifacts: savedArtifacts(source, run.id),
    artifactOrigin: source.artifactBase,
  }
}

const runSelect =
  'SELECT j.id,j.number,j.workflow,j.branch,j.status,j.commit_sha,j.description,j.created,j.started,j.finished,p.slug,p.name FROM jobs j JOIN projects p ON p.id=j.project_id'

/**
 * The latest 50 runs, newest first, of every project or one, on every branch
 * or one: each with its status, its published builds' numbers and its saved
 * artifacts.
 */
export function artifactsListData(
  source: ArtifactsSource,
  filter: { project?: string; branch?: string },
): ArtifactsList {
  const { db, covers } = source
  // A scoped key's runs and branches are only those its scopes cover.
  const run =
    covers == null
      ? undefined
      : (row: RunRow): boolean =>
          covers({ project: row.slug, branch: row.branch })
  const runs = firstKept(
    db
      .prepare(
        `${runSelect} WHERE p.enabled=1 AND j.workflow NOT LIKE '@%' AND (? IS NULL OR p.slug=?) AND (? IS NULL OR j.branch=?) ORDER BY j.created DESC LIMIT ?`,
      )
      .iterate(
        filter.project ?? null,
        filter.project ?? null,
        filter.branch ?? null,
        filter.branch ?? null,
        run == null ? 50 : -1,
      ) as Iterable<RunRow>,
    50,
    run,
  )
  const counts = db.prepare(
    'SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS size FROM run_artifacts WHERE job_id=? AND deleting=0',
  )
  const project =
    filter.project == null
      ? undefined
      : (db
          .prepare('SELECT slug,name FROM projects WHERE slug=?')
          .get(filter.project) as { slug: string; name: string } | undefined)
  return {
    ...(filter.project == null
      ? {}
      : {
          project: {
            slug: filter.project,
            name: project?.name ?? filter.project,
          },
        }),
    ...(filter.branch == null ? {} : { branch: filter.branch }),
    projects: db
      .prepare(
        'SELECT slug,name FROM projects WHERE enabled=1 ORDER BY position,id',
      )
      .all() as Array<{ slug: string; name: string }>,
    branches:
      filter.project == null
        ? []
        : firstKept(
            db
              .prepare(
                "SELECT j.branch FROM jobs j JOIN projects p ON p.id=j.project_id WHERE p.slug=? AND j.workflow NOT LIKE '@%' GROUP BY j.branch ORDER BY MAX(j.created) DESC LIMIT ?",
              )
              .iterate(filter.project, covers == null ? 100 : -1) as Iterable<{
              branch: string
            }>,
            100,
            covers == null
              ? undefined
              : (row): boolean =>
                  covers({ project: filter.project!, branch: row.branch }),
          ).map((row) => row.branch),
    runs: runs.map((run) => {
      const saved = counts.get(run.id) as { count: number; size: number }
      const builds = runBuilds(source, run)
      return {
        ...artifactRun(run),
        buildNumbers: [...new Set(builds.map((build) => build.build_number))],
        builds: builds.length,
        artifacts: { count: Number(saved.count), size: Number(saved.size) },
      }
    }),
  }
}

/**
 * Whether the run's own workflow (`workflow`, its `jobs.workflow`) has a
 * stage, in `stages` or `post`, whose list (`publishes`, or `publishes` and
 * `buildNumbers`) holds the app ID bound to each `?` (one per part and
 * list): `graph` is the run's recorded graph as JSON.
 */
const listsApp = (graph: string, workflow: string, lists: string[]): string =>
  `(${['stages', 'post']
    .flatMap((part) =>
      lists.map(
        (list) =>
          `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${graph}) THEN ${graph} END,'$.workflows') w, json_each(w.value,'$.${part}') s, json_each(s.value,'$.${list}') pub WHERE json_extract(w.value,'$.name')=${workflow} AND pub.value=?)`,
      ),
    )
    .join(' OR ')})`

/**
 * The condition on `jobs j` that its run builds an app ID: its workflow
 * publishes it, or the run was requested for it (`jobs.app_id`) and its
 * workflow publishes or numbers it. A run that failed the app ID check, or
 * whose workflow publishes and numbers nothing, is left out. The master
 * reads its `graph_apps` index; the host's copy keeps each graph on the run,
 * `jobs.graph`.
 */
function publishing(
  db: DatabaseSync,
  project: string,
  app: string,
): { where: string; args: string[] } {
  const keyed =
    db
      .prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='graph_key'")
      .get() != null
  const id = '(SELECT id FROM projects WHERE slug=?)'
  return keyed
    ? {
        where: ` AND (j.graph_key IN (SELECT ga.graph_key FROM graph_apps ga WHERE ga.project_id=${id} AND ga.app=? AND ga.kind='publishes') OR (j.app_id=? AND j.graph_key IN (SELECT ga.graph_key FROM graph_apps ga WHERE ga.project_id=${id} AND ga.app=?)))`,
        args: [project, app, app, project, app],
      }
    : {
        where: ` AND (${listsApp('j.graph', 'j.workflow', ['publishes'])} OR (j.app_id=? AND ${listsApp('j.graph', 'j.workflow', ['publishes', 'buildNumbers'])}))`,
        args: [app, app, app, app, app, app, app],
      }
}

export type { BranchItem, ProjectRunRow }

/**
 * A project's branches and runs for its Runs and builds tab. The branches
 * its build's push trigger names come first, in its order, a glob standing
 * for the branches with runs it matches; then every other branch with runs,
 * most recently run first. The runs are the latest 50 of one branch or all,
 * each with its published version and the app build number it reserved,
 * else its published ones. With `app`, only the runs whose workflow
 * publishes that app ID count, and only the branches that have one.
 */
export function projectRunsData(
  source: ArtifactsSource & {
    /** The app build number a run reserved. */
    reserved?: (run: string) => string | undefined
  },
  project: string,
  options: {
    branch?: string
    pinned: string[]
    app?: string
    /** The most runs answered: 50 by default. */
    limit?: number
  },
): { branches: BranchItem[]; runs: ProjectRunRow[]; more: boolean } {
  const { db } = source
  const app =
    options.app == null ? undefined : publishing(db, project, options.app)
  const filter = app?.where ?? ''
  const appArgs = app?.args ?? []
  // A scoped key's branches and runs are only those its scopes cover.
  const covered =
    source.covers == null
      ? undefined
      : (row: { branch: string }): boolean =>
          source.covers!({ project, branch: row.branch })
  const latest = firstKept(
    db
      .prepare(
        `SELECT j.branch,MAX(j.created) AS at FROM jobs j JOIN projects p ON p.id=j.project_id WHERE p.slug=? AND j.workflow NOT LIKE '@%'${filter} GROUP BY j.branch ORDER BY at DESC,j.branch LIMIT ?`,
      )
      .iterate(project, ...appArgs, covered == null ? 200 : -1) as Iterable<{
      branch: string
      at: number
    }>,
    200,
    covered,
  ).map((row) => ({ branch: row.branch, at: Number(row.at) }))
  const branches: BranchItem[] = []
  const add = (branch: string, pinned: boolean, at?: number): void => {
    if (covered?.({ branch }) === false) return
    if (branches.some((entry) => entry.branch === branch)) return
    branches.push({ branch, pinned, ...(at == null ? {} : { at }) })
  }
  for (const pattern of options.pinned)
    if (!isGlob(pattern)) {
      const at = latest.find((entry) => entry.branch === pattern)?.at
      // An app ID's page lists only the branches that ran a workflow publishing it.
      if (at != null || options.app == null) add(pattern, true, at)
    } else
      for (const entry of latest)
        if (matches(pattern, entry.branch)) add(entry.branch, true, entry.at)
  for (const entry of latest) add(entry.branch, false, entry.at)
  const limit = options.limit ?? 50
  // One more than asked, to know whether older runs are left.
  const rows = firstKept(
    db
      .prepare(
        `${runSelect} WHERE p.slug=? AND j.workflow NOT LIKE '@%' AND (? IS NULL OR j.branch=?)${filter} ORDER BY j.created DESC LIMIT ?`,
      )
      .iterate(
        project,
        options.branch ?? null,
        options.branch ?? null,
        ...appArgs,
        covered == null ? limit + 1 : -1,
      ) as Iterable<RunRow>,
    limit + 1,
    covered,
  )
  const runs = rows.slice(0, limit).map((run) => {
    const builds = runBuilds(source, run)
    const versions = [...new Set(builds.map((build) => build.version))]
    const numbers = [...new Set(builds.map((build) => build.build_number))]
    return {
      id: run.id,
      number: run.number,
      workflow: run.workflow,
      branch: run.branch,
      status: run.status,
      at: run.started ?? run.created,
      version: versions.join(', '),
      buildNumber: source.reserved?.(run.id) ?? numbers.join(', '),
    }
  })
  return { branches, runs, more: rows.length > limit }
}

/**
 * The branches with a run publishing an app ID, each with when its latest
 * such run was made: one grouped query, every branch, for the branch list
 * of the Request run sheet. On the master it starts from the app ID's
 * `graph_apps` rows and reaches each graph's runs through `jobs_graph`
 * (`CROSS JOIN` keeps that order), so it visits only the runs whose graph
 * lists the app ID, never every run the project keeps; `publishing`'s two
 * arms are its `kind` condition.
 */
export function builtBranches(
  db: DatabaseSync,
  project: string,
  app: string,
): Map<string, number> {
  const keyed =
    db
      .prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='graph_key'")
      .get() != null
  const rows = (
    keyed
      ? db
          .prepare(
            `SELECT j.branch,MAX(j.created) AS at FROM graph_apps ga CROSS JOIN jobs j ON j.graph_key=ga.graph_key WHERE ga.project_id=(SELECT id FROM projects WHERE slug=?) AND ga.app=? AND (ga.kind='publishes' OR j.app_id=ga.app) AND j.workflow NOT LIKE '@%' GROUP BY j.branch`,
          )
          .all(project, app)
      : ((): unknown[] => {
          const { where, args } = publishing(db, project, app)
          return db
            .prepare(
              `SELECT j.branch,MAX(j.created) AS at FROM jobs j JOIN projects p ON p.id=j.project_id WHERE p.slug=? AND j.workflow NOT LIKE '@%'${where} GROUP BY j.branch`,
            )
            .all(project, ...args)
        })()
  ) as Array<{ branch: string; at: number }>
  return new Map(rows.map((row) => [row.branch, Number(row.at)]))
}
