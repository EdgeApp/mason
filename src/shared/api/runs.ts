import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  type Cleaner,
} from 'cleaners'
import { asNullable } from './artifacts.js'

/**
 * `GET /api/v2/runs/:id?include=graph,steps,history,details`, both nodes:
 * everything the run page draws, in one request.
 */
export const runPath = (id: string, include: RunInclude[]): string =>
  `/api/v2/runs/${encodeURIComponent(id)}?include=${include.join(',')}`

/** The parts a run page asks for beside the run itself. */
export const runIncludes = ['graph', 'steps', 'history', 'details'] as const
export type RunInclude = (typeof runIncludes)[number]

/**
 * A parameter a workflow or an approval takes: `choice` (one of `choices`),
 * `boolean`, `number` (within `min` and `max`), `text` (any text) or
 * `string` (one line, matching `pattern`).
 */
export interface ParamSpec {
  type: string
  choices?: string[]
  default?: unknown
  description?: string
  min?: number
  max?: number
  pattern?: string
}

/** A workflow of the run's recorded Masonfile, for the Request run sheet. */
export interface WorkflowSpec {
  name: string
  params: Record<string, ParamSpec>
}

/** A stage of a run's recorded graph. */
export interface LayoutStage {
  name: string
  kind: 'stage' | 'approval' | 'script'
  group?: string
  needs: string[]
  matrix?: Record<string, string | number | boolean>
}

/** A run's graph as its stages and post stages, from the graph its setup recorded. */
export interface RunGraph {
  stages: LayoutStage[]
  post: LayoutStage[]
  /** Who may decide each approval, by stage name. */
  approvals: Record<
    string,
    { roles: string[]; message?: string; params: Record<string, ParamSpec> }
  >
  params: Record<string, ParamSpec>
  /** Every workflow the recorded Masonfile declares, with its parameters. */
  workflows?: WorkflowSpec[]
}

/** One bubble of the drawn pipeline graph. */
export interface Bubble {
  /** The stage's full name; `@start` and `@end` for the ends, `@setup` for setup. */
  name: string
  label: string
  kind: 'start' | 'setup' | 'end' | 'stage' | 'approval' | 'post'
  col: number
  row: number
  status: string
  /** The parallel member a row belongs to, on that row's first bubble. */
  rowLabel?: string
  /** For a queued stage: the stages it still waits for. */
  waitingFor: string[]
  needs: string[]
  dependents: string[]
  node?: string
  took?: number
}

export interface Rail {
  from: string
  to: string
}

/** The pipeline graph laid out in columns and rows. */
export interface Layout {
  bubbles: Bubble[]
  rails: Rail[]
  cols: number
  rows: number
}

/** A step of a stage, with where its lines are in the stage's log. */
export interface RunStep {
  stage: string
  attempt: number
  id: number
  kind: string
  title: string
  status: string
  ms: number | null
  logStart: number | null
  logEnd: number | null
  /** The section step it ran in, if any. */
  parent: number | null
}

/** One stage of the run. */
export interface RunPageStage {
  name: string
  kind: string
  status: string
  attempt: number
  started: number | null
  finished: number | null
  /** The node it ran on, by name. */
  node?: string
  /** Why it waits for a node, or why it ended as it did. */
  reason?: string
}

/** A run of the same branch and workflow, newest first. */
export interface RunHistoryEntry {
  id: string
  number: number
  status: string
  created: number
  stages: Array<{ name: string; status: string }>
}

/** What the run page shows beyond its stages. */
export interface RunDetails {
  trigger: string
  /** Who requested the run, as the pages name them. */
  requestedBy: string
  /** The app build number the run reserved. */
  buildNumber: string | null
  params: Record<string, unknown>
  /** The project's repository. */
  repository?: string
  /** The nodes its stages ran on, by name. */
  nodes: string[]
}

/** A run's saved artifact. */
export interface RunArtifact {
  stage: string
  name: string
  kind: string
  size: number
  url: string
}

/** What `GET /api/v2/runs/:id?include=…` answers: the run, and the parts asked for. */
export interface RunPage {
  id: string
  number: number
  workflow: string
  branch: string
  commit: string | null
  status: string
  created: number
  started: number | null
  finished: number | null
  description: string | null
  reason: string | null
  /** The app ID the run was requested for (`m.app`); unset when the Masonfile decided. */
  appId?: string
  /** The project, with its app IDs in the project's order. */
  project: {
    slug: string
    name: string
    apps: Array<{ bundleId: string; name: string }>
  }
  stages: RunPageStage[]
  /** The run's setup (`@setup`): where it ran, how it went and why it waits. */
  setup?: RunPageStage
  /** Saved artifacts, each with where it downloads (the host's origin, on the master). */
  artifacts: RunArtifact[]
  /** `include=graph`: the recorded graph and its layout with the stages' states. */
  graph?: RunGraph
  layout?: Layout
  /** `include=steps`: every stage's steps, with their log offsets. */
  steps?: RunStep[]
  /** `include=history`: the branch's last runs of the workflow. */
  history?: RunHistoryEntry[]
  /** `include=details`. */
  details?: RunDetails
}

const asRecord =
  <T>(cleaner: Cleaner<T>): Cleaner<Record<string, T>> =>
  (raw) => {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
      throw new TypeError('Expected an object')
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [key, cleaner(value)]),
    )
  }

export const asParamSpec = asObject<ParamSpec>({
  type: asString,
  choices: asOptional(asArray(asString)),
  default: asUnknown,
  description: asOptional(asString),
  min: asOptional(asNumber),
  max: asOptional(asNumber),
  pattern: asOptional(asString),
})

const asMatrixValue: Cleaner<string | number | boolean> = (raw) => {
  if (
    typeof raw !== 'string' &&
    typeof raw !== 'number' &&
    typeof raw !== 'boolean'
  )
    throw new TypeError('Expected a string, number or boolean')
  return raw
}

export const asLayoutStage = asObject<LayoutStage>({
  name: asString,
  kind: asValue('stage', 'approval', 'script'),
  group: asOptional(asString),
  needs: asArray(asString),
  matrix: asOptional(asRecord(asMatrixValue)),
})

export const asRunGraph = asObject<RunGraph>({
  stages: asArray(asLayoutStage),
  post: asArray(asLayoutStage),
  approvals: asRecord(
    asObject({
      roles: asArray(asString),
      message: asOptional(asString),
      params: asRecord(asParamSpec),
    }),
  ),
  params: asRecord(asParamSpec),
  workflows: asOptional(
    asArray(
      asObject<WorkflowSpec>({ name: asString, params: asRecord(asParamSpec) }),
    ),
  ),
})

export const asLayout = asObject<Layout>({
  bubbles: asArray(
    asObject<Bubble>({
      name: asString,
      label: asString,
      kind: asValue('start', 'setup', 'end', 'stage', 'approval', 'post'),
      col: asNumber,
      row: asNumber,
      status: asString,
      rowLabel: asOptional(asString),
      waitingFor: asArray(asString),
      needs: asArray(asString),
      dependents: asArray(asString),
      node: asOptional(asString),
      took: asOptional(asNumber),
    }),
  ),
  rails: asArray(asObject({ from: asString, to: asString })),
  cols: asNumber,
  rows: asNumber,
})

export const asRunStep = asObject<RunStep>({
  stage: asString,
  attempt: asNumber,
  id: asNumber,
  kind: asString,
  title: asString,
  status: asString,
  ms: asNullable(asNumber),
  logStart: asNullable(asNumber),
  logEnd: asNullable(asNumber),
  parent: asNullable(asNumber),
})

export const asRunPageStage = asObject<RunPageStage>({
  name: asString,
  kind: asString,
  status: asString,
  attempt: asNumber,
  started: asNullable(asNumber),
  finished: asNullable(asNumber),
  node: asOptional(asString),
  reason: asOptional(asString),
})

export const asRunPage = asObject<RunPage>({
  id: asString,
  number: asNumber,
  workflow: asString,
  branch: asString,
  commit: asNullable(asString),
  status: asString,
  created: asNumber,
  started: asNullable(asNumber),
  finished: asNullable(asNumber),
  description: asNullable(asString),
  reason: asNullable(asString),
  appId: asOptional(asString),
  project: asObject({
    slug: asString,
    name: asString,
    apps: asArray(asObject({ bundleId: asString, name: asString })),
  }),
  stages: asArray(asRunPageStage),
  setup: asOptional(asRunPageStage),
  artifacts: asArray(
    asObject<RunArtifact>({
      stage: asString,
      name: asString,
      kind: asString,
      size: asNumber,
      url: asString,
    }),
  ),
  graph: asOptional(asRunGraph),
  layout: asOptional(asLayout),
  steps: asOptional(asArray(asRunStep)),
  history: asOptional(
    asArray(
      asObject<RunHistoryEntry>({
        id: asString,
        number: asNumber,
        status: asString,
        created: asNumber,
        stages: asArray(asObject({ name: asString, status: asString })),
      }),
    ),
  ),
  details: asOptional(
    asObject<RunDetails>({
      trigger: asString,
      requestedBy: asString,
      buildNumber: asNullable(asString),
      params: asRecord(asUnknown),
      repository: asOptional(asString),
      nodes: asArray(asString),
    }),
  ),
})

export { asRecord }

/** Lines of a run's log one request asks for. */
export const LOG_PAGE_LINES = 500

/** Which log: the whole run's, a stage's, or one step's lines of a stage's. */
export interface LogTarget {
  stage?: string | undefined
  step?: number | undefined
}

/**
 * `GET /api/v2/runs/:id/logs`, both nodes (the host forwards it): with
 * `from` (a line number) or `last`, a page of lines as JSON; without
 * either, the whole log as text to download (`plain` strips its escapes).
 */
export function runLogsPath(
  id: string,
  target: LogTarget,
  page?: { from: number } | { last: true } | { plain: true },
): string {
  const query = new URLSearchParams()
  if (page != null && 'plain' in page) query.set('plain', '1')
  if (target.stage != null) query.set('stage', target.stage)
  if (target.stage != null && target.step != null)
    query.set('step', String(target.step))
  if (page != null && 'from' in page) query.set('from', String(page.from))
  if (page != null && 'last' in page) query.set('last', '1')
  if (page != null && !('plain' in page))
    query.set('count', String(LOG_PAGE_LINES))
  const text = query.toString()
  return `/api/v2/runs/${encodeURIComponent(id)}/logs${text === '' ? '' : `?${text}`}`
}

/** A page of a run's log, by line number. */
export interface RunLogPage {
  /** The number of the log's first line: 1, or where a step's lines start in its stage's. */
  start: number
  /** The lines the log holds. */
  total: number
  /** The number of the first line returned. */
  first: number
  /** The lines, each ending in a newline but perhaps the log's last. */
  text: string
  /** The stage log's bytes up to the end of the text. */
  end: number
}

export const asRunLogPage = asObject<RunLogPage>({
  start: asNumber,
  total: asNumber,
  first: asNumber,
  text: asString,
  end: asNumber,
})

/** `POST /api/v2/runs` (request) and `/restart` answer the new run; `/approve` the run. */
export interface RunCreated {
  id: string
  number: number
  /** The app ID the run was requested for, when it was. */
  appId?: string
}

export const asRunCreated = asObject<RunCreated>({
  id: asString,
  number: asNumber,
  appId: asOptional(asString),
})

/** `POST /api/v2/runs/:id/cancel`: whether the run was still running. */
export const asCancelled = asObject({ cancelled: asBoolean })

/** A run action's path: `/api/v2/runs` for a request, else the run's action. */
export const runActionPath = (
  id: string,
  action: 'cancel' | 'restart' | 'approve',
): string => `/api/v2/runs/${encodeURIComponent(id)}/${action}`
