import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PoolAnswer, PoolEvent } from './cloud/pools.js'
import {
  PlacementTracker,
  type EntryStep,
  type NodeState,
} from './placement.js'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import type {
  Json,
  NodeSelector,
  ParamValue,
  Role,
} from '../../types/mason/index.js'
import { bridge } from '../link/bridge.js'
import {
  LinkError,
  type Link,
  type MethodTable,
  type Stream,
} from '../link/link.js'
import type {
  SetupAssignment,
  SetupProbe,
  StageAssignment,
  StageSigning,
  RunReport,
} from '../pipeline/assignment.js'
import { signingPlatform } from '../apple/profiles.js'
import type { AppleService } from '../apple/service.js'
import {
  decide,
  evaluateWhen,
  isTerminal,
  postConditions,
  postRuns,
  runStatus,
  scriptGraph,
  validateGraph,
  validateParams,
  alternatives,
  GraphError,
  ParamsError,
  type Graph,
  type GraphStage,
  type GraphWorkflow,
  type StageState,
} from '../pipeline/graph.js'
import type { FullInventory } from '../worker/inventory.js'
import { missingTools, type InstallRequest } from '../worker/tools/index.js'
import { launchingXcode, selectXcode } from '../worker/tools/versions.js'
import type { ChecklistItem } from '../worker/system/reconcile.js'
import type { AppleXcode } from './apple/developerDownloads.js'
import type { NodeType } from './nodeTypes.js'
import type { Artifacts } from './artifacts.js'
import type { BuildNumbers } from './buildNumbers.js'
import { REPLACED, TIMED_OUT, type CommitStatuses } from './commitStatuses.js'
import type { MasterDatabase } from './database.js'
import { allowRole } from './permissions.js'
import { Forbidden, type Actor } from './roles.js'
import { pushedAgain, type Jobs, type JobView } from './jobs.js'
import type { MirrorBranch, Mirrors } from './mirrors.js'
import { IN_PROCESS, type NodeRecord, type NodeRegistry } from './nodes.js'
import type { Project, Projects } from './projects.js'
import type { Pushes } from './pushes.js'
import { pushAllows } from '../pipeline/pushTriggers.js'
import { matches, ruleFor } from './rules.js'
import type { Stashes } from './stash.js'
import { cronMatches, masterTimeZone, parseCron } from './triggers.js'
import { projectFiles, projectTools } from '../worker/tools/projectTools.js'
import { resolveSecrets, unresolvedSecret } from '../pipeline/variants.js'
import { storedVariants } from './secrets.js'
import { SETUP_LABEL } from '../pipeline/graph.js'

type Row = Record<string, unknown>

/** The largest Masonfile the master keeps a copy of for its hosts. */
export const MASONFILE_COPY_BYTES = 256 * 1024
/** How many commits' Masonfiles the master keeps per project. */
export const MASONFILE_COPIES = 50
/** What the copy of a Masonfile too large to keep says instead. */
export const masonfileTooLarge = (file: string): string =>
  `// ${file} is larger than ${MASONFILE_COPY_BYTES / 1024} KiB; Mason keeps no copy of it.\n`

/** The workflow name of a run that only reads the Masonfile (the add-project wizard). */
export const DISCOVER = '@discover'
/** The most branches a setup's branch probe evaluates. */
export const PROBE_BRANCHES = 500
export const SETUP = '@setup'
const terminalJob = [
  'succeeded',
  'unstable',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]
const anyJob = ['queued', 'running', ...terminalJob]
const failures = ['failed', 'timed_out', 'interrupted']
/** The reason of a running stage that was asked to stop for another: it is queued again, also after a restart of the master. */
const GAVE_WAY =
  'Stopped for a build that waits; it runs again when a slot is free'
/** Why a run ended whose workflow its trigger does not start. */
const noTrigger = (workflow: string, trigger: string): string =>
  `Workflow ${workflow} has no ${trigger} trigger`
/** How the run ends that only read a push's Masonfile, where `build` has no push trigger. */
export const SETUP_ONLY = noTrigger('build', 'push')
/** Extra time past a stage's own timeout before the master gives up on a silent worker. */
const GRACE_MS = 60_000

export class RunRefused extends Error {}

export interface StageView {
  name: string
  kind: string
  status: string
  /** `running (disconnected)` while the worker's link is down. */
  display: string
  attempt: number
  worker?: string
  workerName?: string
  started?: number
  finished?: number
  reason?: string
  output?: Json
  reused: boolean
  group?: string
  approval?: GraphStage['approval'] & { decision?: unknown }
  steps: Array<{
    id: number
    attempt: number
    kind: string
    title: string
    status: string
    ms?: number
  }>
}

export interface SchedulerOptions {
  master: MasterDatabase
  projects: Projects
  jobs: Jobs
  /** Decides the pushes that arrive while a branch is busy, and keeps the triggers each setup records. */
  pushes?: Pushes
  /** Records what each run says of its commit, for GitHub. */
  statuses?: Pick<CommitStatuses, 'record'>
  buildNumbers: BuildNumbers
  registry: NodeRegistry
  mirrors: Mirrors
  stashes: Stashes
  /** `<data>/logs`. */
  logs: string
  /** The run page URL, for `ctx.run.url`. */
  runUrl?: (job: string) => string
  timeZone?: string
  tickMs?: number
  /** How long past a stage's timeout the master waits for a silent worker. */
  graceMs?: number
  /** Whether a node type records an administrator's Android SDK licence acceptance. */
  androidLicencesAccepted?: (nodeType: string) => boolean
  /** A node type's definition: its Xcode default and whether betas are allowed. */
  nodeType?: (name: string) => NodeType | undefined
  /** Xcodes Apple offers to the master's signed-in Apple ID, for on-demand installs. */
  appleXcodes?: () => AppleXcode[]
  /** Manual steps on the master that block nodes (the Apple ID code). */
  masterChecklist?: () => ChecklistItem[]
  /** Publication: reservations and upload tokens at assignment, grants and queries from stages. */
  artifacts?: Artifacts
  /** Opens a stream to the host, which the master relays a stage's artifact requests to. */
  toHost?: (method: string, params: unknown) => Stream
  /** Apple signing: a signing stage's identity and profiles, and its TestFlight and notary calls. */
  apple?: {
    signing(project: Project, stage: GraphStage): Promise<StageSigning>
    service: AppleService
  }
  /** A node's inventory was stored, for what the master keeps of it. */
  inventoryStored?: (fingerprint: string) => void
  /**
   * Whether a worker takes no new stage because its computer's host is
   * being updated. Asked as each stage is placed: an update may begin after
   * the pass read its view of the workers.
   */
  holds?: (fingerprint: string) => boolean
  /** Cloud pools: a machine for a type no free node serves, and machines that are retiring. */
  cloud?: {
    /**
     * The pools matching a stage's entry, asked in order for a machine;
     * with `start` false, none starts one. `owner` is the stage asking,
     * `<job>/<stage>`: a machine started is started for it.
     */
    demand(
      entry: NodeSelector,
      start?: boolean,
      owner?: string,
    ): PoolAnswer | undefined
    /**
     * Whether a pool matching an entry has a machine creating or pairing
     * for the stage `owner` (`<job>/<stage>`).
     */
    starting?(entry: NodeSelector, owner?: string): boolean
    /** Whether the pools matching an entry make Macs; undefined when none does. */
    makesMacs?(entry: NodeSelector): boolean | undefined
    draining(fingerprint: string): boolean
    /** Whether a worker is a machine of a pool that makes test machines and runs no builds; it still runs setup. */
    testsOnly?(fingerprint: string): boolean
    /** A setup with no connected worker asks a pool for a machine. */
    setupDemand?(): PoolAnswer | undefined
  }
}

/**
 * A stage needs an Xcode when it has an `apple` option, asks for CocoaPods
 * or asks for macOS (every one of its selectors, when it lists several).
 */
export function needsXcode(stage: GraphStage): boolean {
  const choices = alternatives(stage.on)
  return (
    stage.tools?.xcode != null ||
    // CocoaPods compiles its native gems with the stage's Xcode.
    stage.tools?.cocoapods != null ||
    stage.apple != null ||
    (choices.length > 0 &&
      choices.every((on) => typeof on === 'object' && on.os === 'macos'))
  )
}

/**
 * The Xcode a stage asks for on a node of this type: its own `xcode` (with
 * the repository's `.xcode-version` filled in at setup), else the type's
 * default, else `latest`. `latest-beta` is `latest` unless the type allows
 * betas.
 */
export function xcodeSpec(
  stage: GraphStage,
  type: NodeType | undefined,
): string | undefined {
  if (!needsXcode(stage)) return undefined
  const spec = stage.tools?.xcode ?? type?.software.xcodeDefault ?? 'latest'
  return spec === 'latest-beta' && type?.software.allowBeta !== true
    ? 'latest'
    : spec
}

/** The `.xcode-version` file's version, applied to stages that need Xcode and name none. */
export function applyXcodeVersion(
  graph: Graph,
  file: string | undefined,
): string | undefined {
  if (file == null) return undefined
  const version = file.trim().split('\n')[0]!.trim()
  if (!/^[\w.<>= -]{1,40}$/.test(version))
    return `Ignoring .xcode-version: ${JSON.stringify(version.slice(0, 40))} is not an Xcode version`
  for (const workflow of graph.workflows)
    for (const stage of workflow.stages)
      if (needsXcode(stage) && stage.tools?.xcode == null)
        stage.tools = { ...stage.tools, xcode: version }
  return undefined
}

/**
 * The repository's pinned versions, for stages that set a tool to
 * `'project'`. Returns why the run cannot start when such a stage of the
 * workflow it runs has no usable pin.
 */
export function applyProjectTools(
  graph: Graph,
  found: RunReport['projectTools'],
  running: string,
): string | undefined {
  for (const workflow of graph.workflows)
    for (const stage of workflow.stages)
      for (const tool of projectTools) {
        const tools = stage.tools as Record<string, unknown> | undefined
        if (tools?.[tool] !== 'project') continue
        const pin = found?.[tool]
        const version =
          typeof pin?.version === 'string' &&
          /^[\w.<>= -]{1,64}$/.test(pin.version)
            ? pin.version
            : undefined
        if (version != null) stage.tools = { ...stage.tools, [tool]: version }
        else if (workflow.name === running)
          return pin == null
            ? `${stage.name}: tools.${tool} is 'project' but the repository has no ${projectFiles[tool]}`
            : `${stage.name}: tools.${tool} is 'project' but ${pin.file} cannot be used: ${pin.problem ?? `it names no ${tool} version`}`
      }
  return undefined
}

const hash = (value: string): string =>
  createHash('sha256').update(value).digest('hex')
const sortedParams = (params: Record<string, unknown>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(params).sort(([a], [b]) => a.localeCompare(b)),
    ),
  )

/**
 * The app IDs a graph's own workflow lists in a stage's (in `stages` or
 * `post`) `publishes` or `buildNumbers`, each with its `graph_apps` kind.
 */
export function graphApps(
  graph: Graph,
  workflow: string,
): Array<[string, 'publishes' | 'numbers']> {
  const found = graph.workflows.find((entry) => entry.name === workflow)
  const out = new Map<string, [string, 'publishes' | 'numbers']>()
  for (const stage of found == null ? [] : [...found.stages, ...found.post]) {
    for (const app of stage.publishes)
      out.set(`publishes:${app}`, [app, 'publishes'])
    for (const app of stage.buildNumbers)
      out.set(`numbers:${app}`, [app, 'numbers'])
  }
  return [...out.values()]
}

/** A worker's inventory row with the master's node record. */
interface WorkerSlot {
  node: NodeRecord
  inventory: FullInventory
  link: Link
  /** Tools the stage needs that this worker must install first. */
  missing: InstallRequest[]
  /** The Xcode chosen for the stage's `xcode` range. */
  developerDir?: string
}

interface Fit {
  missing: InstallRequest[]
  developerDir?: string
  /** The checklist item that keeps the stage off this node for now. */
  blocked?: string
}

/** A stage or setup in progress on a worker, from the active runs. */
export interface BusyStage {
  worker: string
  job: string
  stage: string
  number: number
  project: string
  /** The run's project's ID. */
  projectId: number
  /** When it started. */
  started: number
  /** Whether it runs; false while its tools are installed. */
  running: boolean
  /** Whether it was asked to stop: its slot is free once its worker reports. */
  ending: boolean
}

/** A connected worker as one scheduling pass sees it. */
interface ViewWorker {
  node: NodeRecord
  inventory: FullInventory
  draining: boolean
  /** Its stages and setups in progress. */
  load: number
}

/**
 * What one scheduling pass reads of the workers, once: each connected
 * worker's node, parsed inventory, draining state and load, and the stages
 * in progress. Every stage placed in the pass filters this view.
 */
interface PassView {
  workers: ViewWorker[]
  /** The connected workers, by fingerprint. */
  byFingerprint: Map<string, ViewWorker>
  /** The stages in progress, by their worker's fingerprint. */
  busy: Map<string, BusyStage[]>
  /** The workers whose link is down, as the node records read once. */
  offline: NodeRecord[]
  /** Whether a worker is a tester pool's machine that runs no builds, once asked. */
  testsOnly: Map<string, boolean>
  /** The slots about to be free that a waiting stage counts on, by worker. */
  promised: Map<string, number>
  /** Any worker's inventory, a disconnected one's read once when asked. */
  inventory(fingerprint: string): FullInventory | undefined
}

/**
 * The stages and setups in progress on the given connected workers, found
 * by `job_stages_worker`, so it never scans `job_stages`. Whatever their
 * run's state: a stage still running for a run that failed (its pass threw)
 * keeps its slot until its worker reports, as `busy()` counts it.
 */
export const busyStagesSql = (workers: number): string =>
  `SELECT s.worker worker, s.job_id job, s.name stage, j.number number, p.name project, j.project_id projectId, s.started started, s.status status, s.cancel ending
  FROM job_stages s CROSS JOIN jobs j CROSS JOIN projects p
  WHERE s.worker IN (${Array.from({ length: workers }, () => '?').join(',')})
    AND s.status IN ('running','preparing')
    AND j.id=s.job_id AND p.id=j.project_id`

/** How long a worker stays held while its stage's Apple signing is prepared. */
export const HOLD_MS = 10 * 60_000

/** A worker held for one stage of one run, until a time. */
export interface Hold {
  /** The held worker's fingerprint. */
  worker: string
  job: string
  stage: string
  /** The run's project's ID: another project's stage is not named. */
  project: number
  until: number
}

/**
 * Whether a run that has no graph yet will land in the concurrency group of
 * `job`, another run of its workflow. What a custom group's name will be,
 * or another workflow's group, is not known before.
 */
function sharesGroup(other: Row, job: Row, group: string): boolean {
  return (
    other.workflow === job.workflow &&
    (group === 'workflow' ||
      group === 'project' ||
      (group === 'branch' && other.branch === job.branch))
  )
}

/** The project's runs of these states that are newer than one, found by state and age. */
const newerRuns = (states: string[]): string =>
  `SELECT workflow,branch FROM jobs WHERE status IN ('${states.join("','")}') AND created>=? AND (created>? OR id>?) AND +project_id=?`

/** A stage's placement priority; graphs recorded before stages had one mean 0. */
export function stagePriority(stage: GraphStage): number {
  return stage.priority ?? 0
}

/** A stage's build configs; graphs recorded before stages had them have none. */
export function stageConfigs(stage: GraphStage): string[] {
  return (stage as { configs?: string[] }).configs ?? []
}

const noTools = {
  node: [],
  rust: [],
  java: [],
  python: [],
  go: [],
  ruby: [],
  android: [],
  cocoapods: [],
}

/**
 * A stage's installs in the order they run: CocoaPods last, after any Xcode
 * or runtime before it, carrying the stage's Xcode spec so its native gems
 * compile with that Xcode.
 */
export function orderInstalls(
  missing: InstallRequest[],
  xcode: string | undefined,
): InstallRequest[] {
  return [
    ...missing.filter((request) => request.tool !== 'cocoapods'),
    ...missing
      .filter((request) => request.tool === 'cocoapods')
      .map((request) => ({
        ...request,
        ...(xcode == null ? {} : { xcode }),
      })),
  ]
}

/**
 * Why a node cannot install the CocoaPods a stage asks for: a worker from
 * before CocoaPods installs reports no `cocoapods` in its inventory, and
 * would refuse the install, so the stage waits for an updated node.
 */
export function cocoapodsUnsupported(
  stage: GraphStage,
  inventory: { tools?: { cocoapods?: string[] } },
): string | undefined {
  return stage.tools?.cocoapods != null && inventory.tools?.cocoapods == null
    ? 'Update this worker to install CocoaPods'
    : undefined
}

/** Android SDK licences are accepted for the node's type by an administrator, or by the stage's Masonfile. */
export function acceptsAndroidLicences(
  stage: GraphStage,
  byNodeType: boolean,
): boolean {
  return byNodeType || stage.tools?.androidLicenses === 'accept'
}

/** Where a walk of a stage's `on` list put it: a free worker, or why it waits. */
export type Placement<W> =
  | { worker: W; entry: number; reason?: undefined }
  | { worker?: undefined; reason?: string }

/**
 * Places a stage by walking its `on` list in order; a stage with no `on` is
 * one entry that matches any node. For each entry, a free worker that
 * matches it (`free`) takes the stage. Else the pools matching that entry
 * (its type, system, architecture and labels) are asked: one serving it (starting, waiting for or full of machines) keeps
 * the stage waiting on it, so one machine, never one per selector. A pool
 * that cannot serve it now (its account gone, no installer, backing off,
 * the budget spent), or no pool, passes to the next entry. A stage that
 * needs Xcode never asks a pool for an entry, or a pool, that can only give
 * it another system. While a later entry's pool has a machine starting,
 * the earlier entries' pools start none: they serve only with what they
 * have, so one stage never starts machines for two entries. With no entry
 * placing it, the stage waits with the first pool reason seen, or none.
 */
export function walkOn<W>(
  stage: GraphStage,
  options: {
    free: (entry: NodeSelector | undefined, index: number) => W | undefined
    demand?: (entry: NodeSelector, start: boolean) => PoolAnswer | undefined
    makesMacs?: (entry: NodeSelector) => boolean | undefined
    /** Whether a pool matching an entry has a machine creating or pairing for this stage. */
    starting?: (entry: NodeSelector) => boolean
    /** Each entry passed with no free worker, and what its pools answered. */
    passed?: (
      index: number,
      entry: NodeSelector | undefined,
      answer: PoolAnswer | undefined,
    ) => void
  },
): Placement<W> {
  const xcode = needsXcode(stage)
  const entries = onEntries(stage)
  /** The selector an entry's pools are asked with, or none to ask. */
  const asking = (on: NodeSelector | undefined): NodeSelector | undefined => {
    if (on == null || options.demand == null) return undefined
    const selector = typeof on === 'string' ? { type: on } : on
    if (selector.type == null || selector.type === 'master') return undefined
    if (
      xcode &&
      ((selector.os != null && selector.os !== 'macos') ||
        options.makesMacs?.(selector) === false)
    )
      return undefined
    // A stage that needs Xcode asks only the entry's pools that make Macs.
    return xcode ? { ...selector, os: 'macos' } : selector
  }
  // The first entry whose pools have a machine starting, read once a walk
  // asks a pool: the entries before it start none.
  let startingAt: number | undefined
  const ask = (
    on: NodeSelector | undefined,
    index: number,
  ): PoolAnswer | undefined => {
    const selector = asking(on)
    if (selector == null) return undefined
    startingAt ??=
      options.starting == null
        ? -1
        : entries.findIndex((entry, at) => {
            if (at < index) return false
            const later = asking(entry)
            return later != null && options.starting!(later)
          })
    return options.demand!(selector, startingAt < 0 || index >= startingAt)
  }
  let first: string | undefined
  for (const [index, on] of entries.entries()) {
    const worker = options.free(on, index)
    if (worker != null) return { worker, entry: index }
    const answer = ask(on, index)
    options.passed?.(index, on, answer)
    if (answer == null) continue
    if (answer.serving) return { reason: answer.reason }
    // Pools are listed by preference: the first one's refusal is the one to fix.
    first ??= answer.skipped[0]?.reason ?? answer.reason
  }
  return first == null ? {} : { reason: first }
}

/** A stage's `on` list as the walk takes it: one entry for any node when it has none. */
export function onEntries(stage: GraphStage): Array<NodeSelector | undefined> {
  const entries: Array<NodeSelector | undefined> = [...alternatives(stage.on)]
  if (entries.length === 0) entries.push(undefined)
  return entries
}

/**
 * Why a stage that needs Xcode (or CocoaPods, which builds with it) fails at
 * once: connected macOS nodes match its selectors, yet none has or can
 * install its Xcode. Only Macs count, so a list that also names Linux, with
 * no Mac connected, waits for a Mac (a pool's) instead of failing.
 */
export function xcodeUnplaceable(
  stage: GraphStage,
  matchingMacs: number,
  fitting: number,
): string | undefined {
  if (!needsXcode(stage) || matchingMacs === 0 || fitting > 0) return undefined
  const spec = stage.tools?.xcode ?? 'its node type’s default'
  return `No connected macOS node for this stage has or can install an Xcode matching ${spec}${stage.tools?.cocoapods != null && stage.tools.xcode == null ? ', which CocoaPods builds with' : ''}`
}

/**
 * Why the Xcode a stage asks for can run on none of the nodes its selectors
 * match: every matching Mac has it, but it does not launch there. Only Macs
 * count, as in `fit`; a matching node that is not a Mac neither proves nor
 * disproves it. Nothing when no Xcode is asked for, or one may launch.
 */
export function xcodeNeverLaunches(
  nodes: Array<{
    name: string
    inventory: Pick<FullInventory, 'os' | 'osVersion' | 'xcodes'>
    spec: string | undefined
  }>,
): string | undefined {
  let reason: string | undefined
  for (const { name, inventory, spec } of nodes) {
    if (spec == null) return undefined
    if (inventory.os !== 'macos') continue
    const install = selectXcode(spec, inventory.xcodes ?? [])
    if (install?.launches !== false) return undefined
    reason ??= `Xcode ${install.version} does not launch on ${name} (macOS ${inventory.osVersion}): ${install.launchError ?? 'it does not start'}`
  }
  return reason
}

/**
 * A signing stage runs only on nodes with the project's signing label, when
 * the project sets one.
 */
export function withSigningLabel(
  stage: GraphStage,
  project: Project,
): GraphStage {
  const label = project.signingLabel
  if (stage.apple == null || label == null) return stage
  const labelled = (on: NodeSelector): NodeSelector =>
    on === 'master'
      ? on
      : typeof on === 'string'
        ? { type: on, labels: [label] }
        : { ...on, labels: [...new Set([...(on.labels ?? []), label])] }
  const on = stage.on
  if (on == null) return { ...stage, on: { labels: [label] } }
  return {
    ...stage,
    on: Array.isArray(on) ? on.map(labelled) : labelled(on),
  }
}

/**
 * The master's scheduler: resolves each job's commit, gets its validated
 * graph (from the cache or a secret-free setup run on any idle worker), and
 * assigns ready stages to workers whose inventory matches, recording every
 * transition in the database before it takes effect.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined
  private ticking: Promise<void> | undefined
  private again = false
  private readonly preparing = new Map<string, Promise<void>>()
  /** Signing prepared for a stage, by `<job>/<stage>`, until it is placed. */
  private readonly signing = new Map<
    string,
    | { state: 'pending' }
    | { state: 'ready'; signing: StageSigning }
    | { state: 'failed'; error: string }
  >()
  private readonly ensured = new Set<string>()
  /** The branches `prepare` listed for a run whose setup may probe them, by job. */
  private readonly listings = new Map<string, MirrorBranch[]>()
  /** The probe each running setup was sent, by job: its result may name only these. */
  private readonly probes = new Map<string, SetupProbe>()
  private lastSchedule = 0
  private stopped = false
  private readonly waiters = new Set<() => void>()
  /** System installs preparing stages asked each worker for: `xcode:<version>`, `simulators:<name>`. */
  private readonly requestedInstalls = new Map<string, Map<string, number>>()
  /**
   * Workers held for stages whose Apple signing is being prepared, by
   * `<job>/<stage>`: each hold takes one slot of its worker from every
   * other stage and setup until it is released or its time passes. A stage
   * holds one worker; a worker with several slots can carry several holds.
   */
  readonly holds = new Map<string, Hold>()
  /**
   * When each stage first held a worker, by `<job>/<stage>`: a stage holds
   * for `HOLD_MS` from then, however often its hold expires or moves.
   */
  private readonly firstHeld = new Map<string, number>()
  /** The current scheduling pass's view of the workers, once a stage needs it. */
  private passView: PassView | undefined
  private inPass = false
  /** Each project's graphs that its branches' newest rows name, by key: a graph's row never changes. */
  private readonly newest = new Map<number, Map<string, Graph>>()
  /** The stages' priorities of the workflows that active runs have, by graph key and workflow. */
  private priorities = new Map<string, Map<string, number>>()
  /** The stages that give way in those workflows, for the workflows that have some. */
  private giving = new Map<string, Set<string>>()
  /** The same for each active run, by its id. */
  private givers = new Map<string, Set<string>>()
  /** Writes each waiting stage's placement steps, and setup's, to its log. */
  readonly placement = new PlacementTracker((job, stage, text) => {
    this.appendLog(job, stage, text)
  })

  constructor(readonly options: SchedulerOptions) {
    options.registry.on('connected', (fingerprint: string, link: Link) => {
      if (this.stopped) return
      void this.connected(fingerprint, link)
        .catch(() => undefined)
        .finally(() => {
          this.poke()
        })
    })
    options.registry.on('disconnected', (fingerprint: string) => {
      // Links also close while the master shuts down, after its database.
      if (this.stopped) return
      this.db
        .prepare(
          "UPDATE job_stages SET disconnected=1 WHERE worker=? AND status='running'",
        )
        .run(fingerprint)
      for (const [key, held] of this.holds)
        if (held.worker === fingerprint) {
          this.holds.delete(key)
          this.releasedLine(held, 'its link closed')
        }
      this.poke()
    })
  }

  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }

  start(): void {
    this.stopped = false
    // After a restart no worker link is up yet; running stages wait for their workers to report.
    this.db
      .prepare("UPDATE job_stages SET disconnected=1 WHERE status='running'")
      .run()
    this.timer = setInterval(() => {
      this.poke()
    }, this.options.tickMs ?? 1000)
    this.timer.unref()
    this.poke()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
    await this.ticking
    await Promise.allSettled([...this.preparing.values()])
  }

  /** Runs a scheduling pass soon. */
  poke(): void {
    if (this.stopped) return
    if (this.ticking != null) {
      this.again = true
      return
    }
    this.ticking = this.tick()
      .catch(() => undefined)
      .finally(() => {
        this.ticking = undefined
        for (const wake of this.waiters) wake()
        if (this.again) {
          this.again = false
          this.poke()
        }
      })
  }

  /** Resolves after the next scheduling pass; for tests and the CLI. */
  async settle(): Promise<void> {
    if (this.stopped) return
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        this.waiters.delete(wake)
        resolve()
      }
      this.waiters.add(wake)
      this.poke()
    })
    await Promise.allSettled([...this.preparing.values()])
  }

  async tick(): Promise<void> {
    if (this.now() - this.lastSchedule >= 10_000) {
      this.lastSchedule = this.now()
      this.schedules()
    }
    const jobs = this.db
      .prepare(
        "SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created, id",
      )
      .all()
    this.inPass = true
    this.passView = undefined
    try {
      for (const job of this.inOrder(jobs)) {
        try {
          await this.advance(job)
        } catch (error) {
          this.finishJob(
            String(job.id),
            'failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
    } finally {
      this.inPass = false
      this.passView = undefined
    }
  }

  /**
   * The order runs are placed in: the oldest first, but one whose every
   * waiting stage has a priority below 0 after all the others.
   */
  private inOrder(jobs: Row[]): Row[] {
    const known = this.priorities
    const gave = this.giving
    this.priorities = new Map()
    this.giving = new Map()
    this.givers = new Map()
    const low = new Set<Row>()
    // The runs with stages on both sides of 0, which their waiting stages decide.
    const mixed = new Map<Row, Map<string, number>>()
    for (const job of jobs) {
      if (job.graph_key == null) continue
      const key = `${String(job.graph_key)} ${String(job.workflow)}`
      let priorities = this.priorities.get(key) ?? known.get(key)
      let giving = this.giving.get(key) ?? gave.get(key)
      if (priorities == null) {
        // An approval takes no machine.
        const stages = (this.workflowOf(job)?.workflow.stages ?? []).filter(
          (stage) => stage.kind !== 'approval',
        )
        priorities = new Map(
          stages.map((stage) => [stage.name, stagePriority(stage)]),
        )
        const names = stages
          .filter((stage) => stage.givesWay === true)
          .map((stage) => stage.name)
        if (names.length > 0) giving = new Set(names)
      }
      this.priorities.set(key, priorities)
      if (giving != null) {
        this.giving.set(key, giving)
        this.givers.set(String(job.id), giving)
      }
      const all = [...priorities.values()]
      if (!all.some((priority) => priority < 0)) continue
      if (all.every((priority) => priority < 0)) low.add(job)
      else mixed.set(job, priorities)
    }
    if (mixed.size > 0) {
      const begun = new Set(
        this.db
          .prepare(
            "SELECT job_id,name FROM job_stages WHERE job_id IN (SELECT value FROM json_each(?)) AND status<>'queued'",
          )
          .all(JSON.stringify([...mixed.keys()].map((job) => String(job.id))))
          .map((row) => `${String(row.job_id)} ${String(row.name)}`),
      )
      for (const [job, priorities] of mixed) {
        const waiting = [...priorities].filter(
          ([name]) => !begun.has(`${String(job.id)} ${name}`),
        )
        if (waiting.length > 0 && waiting.every(([, priority]) => priority < 0))
          low.add(job)
      }
    }
    return [...jobs.filter((job) => !low.has(job)), ...low]
  }

  // ── Jobs ──────────────────────────────────────────────────────────────

  private job(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id)
  }
  private project(row: Row): Project {
    const slug = this.db
      .prepare('SELECT slug FROM projects WHERE id=?')
      .get(Number(row.project_id))
    return this.options.projects.get(String(slug?.slug))
  }
  private stages(job: string): Row[] {
    return this.db
      .prepare(
        'SELECT * FROM job_stages WHERE job_id=? ORDER BY position, name',
      )
      .all(job)
  }
  private stage(job: string, name: string): Row | undefined {
    return this.db
      .prepare('SELECT * FROM job_stages WHERE job_id=? AND name=?')
      .get(job, name)
  }
  graph(key: string): Graph | undefined {
    const row = this.db.prepare('SELECT graph FROM graphs WHERE key=?').get(key)
    return row == null ? undefined : (JSON.parse(String(row.graph)) as Graph)
  }
  private workflowOf(
    job: Row,
  ): { graph: Graph; workflow: GraphWorkflow } | undefined {
    if (job.graph_key == null) return undefined
    const graph = this.graph(String(job.graph_key))
    const workflow = graph?.workflows.find(
      (entry) => entry.name === job.workflow,
    )
    return graph == null || workflow == null ? undefined : { graph, workflow }
  }
  /** The roles that may decide an approval stage, from its run's graph. */
  approvalRoles(id: string, name: string): Role[] | undefined {
    const job = this.job(id)
    return job == null
      ? undefined
      : this.workflowOf(job)?.workflow.stages.find(
          (entry) => entry.name === name,
        )?.approval?.roles
  }
  private params(job: Row): Record<string, ParamValue> {
    return JSON.parse(String(job.params)) as Record<string, ParamValue>
  }

  /**
   * A setup's graph key. A run's app ID is hashed in when it has one, so
   * each app ID gets its own setup and check; a run without one keeps the
   * key it always had.
   */
  private graphKey(job: Row, commit: string): string {
    return hash(
      JSON.stringify([
        Number(job.project_id),
        commit,
        job.workflow,
        job.branch,
        job.trigger === 'restart' ? 'request' : job.trigger,
        sortedParams(this.params(job)),
        ...(job.app_id == null ? [] : [String(job.app_id)]),
      ]),
    )
  }

  private async advance(job: Row): Promise<void> {
    const id = String(job.id)
    if (this.preparing.has(id)) return
    if (job.status === 'running') {
      this.run(job)
      return
    }
    if (job.cancel === 1) {
      this.cancelStage(id, SETUP)
      if (!this.active(id))
        this.finishJob(id, 'cancelled', 'Cancelled before it started')
      return
    }
    if (
      job.commit_sha == null ||
      !this.ensured.has(`${String(job.project_id)}:${String(job.commit_sha)}`)
    ) {
      this.preparing.set(
        id,
        this.prepare(job)
          .catch((error: unknown) => {
            this.finishJob(
              id,
              'failed',
              error instanceof Error ? error.message : String(error),
            )
          })
          .finally(() => {
            this.preparing.delete(id)
            this.poke()
          }),
      )
      return
    }
    if (job.graph_key == null) this.setup(job)
    else this.begin(job)
  }

  /**
   * Keeps the commit's Masonfile (at most MASONFILE_COPY_BYTES, the newest
   * MASONFILE_COPIES commits per project), once per project and commit, as
   * `stage.masonfile` reads it; the host shows this copy. A script project
   * has none, and a failed read is tried again by the next run of the commit.
   */
  private async keepMasonfile(project: Project, commit: string): Promise<void> {
    if (project.format === 'script') return
    const key = `${project.id}:${commit}`
    if (
      this.db.prepare('SELECT 1 FROM masonfiles WHERE key=?').get(key) != null
    )
      return
    try {
      for (const file of project.entrypoint == null
        ? ['Masonfile.ts', 'Masonfile.js']
        : [project.entrypoint]) {
        const found = await this.options.mirrors.file(
          project.slug,
          project.repository,
          commit,
          file,
          MASONFILE_COPY_BYTES,
        )
        if (found == null) continue
        const text = found.text ?? masonfileTooLarge(file)
        this.options.master.transaction(() => {
          this.db
            .prepare(
              'INSERT INTO masonfiles(key,project_id,commit_sha,file,text,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING',
            )
            .run(key, project.id, commit, file, text, this.options.master.now())
          this.options.master.change('masonfile', key)
          // Only the newest commits' copies are kept, here and on the host.
          for (const old of this.db
            .prepare(
              'SELECT key FROM masonfiles WHERE project_id=? ORDER BY created_at DESC, key DESC LIMIT -1 OFFSET ?',
            )
            .all(project.id, MASONFILE_COPIES) as Array<{ key: string }>) {
            this.db.prepare('DELETE FROM masonfiles WHERE key=?').run(old.key)
            this.options.master.change('masonfile', old.key, 'delete')
          }
        })
        return
      }
    } catch {
      // The run goes on; the next one on this commit reads it again.
    }
  }

  /** Pins the job's commit and makes sure the master's mirror holds it. */
  private async prepare(job: Row): Promise<void> {
    const project = this.project(job)
    const commit = await this.options.mirrors.ensure(
      project.slug,
      project.repository,
      job.commit_sha != null
        ? { commit: String(job.commit_sha) }
        : job.requested_commit != null
          ? { commit: String(job.requested_commit) }
          : { branch: String(job.branch) },
    )
    // Submodules and `ctx.checkout` fetch from mirrors of the other listed repositories.
    for (const repository of project.repositories)
      await this.options.mirrors.ensure(project.slug, repository)
    this.db
      .prepare('UPDATE jobs SET commit_sha=? WHERE id=?')
      .run(commit!, String(job.id))
    this.ensured.add(`${String(job.project_id)}:${commit!}`)
    // Kept on the side: the run does not wait for its Masonfile's copy.
    void this.keepMasonfile(project, commit!)
    if (job.graph_key != null) return
    if (project.format === 'script') {
      const graph = scriptGraph(project)
      const key = hash(
        JSON.stringify([
          'script',
          project.id,
          project.timeoutSeconds,
          project.script.on ?? null,
        ]),
      )
      this.storeGraph(key, job, commit!, graph)
      this.db
        .prepare('UPDATE jobs SET graph_key=? WHERE id=?')
        .run(key, String(job.id))
      return
    }
    const key = this.graphKey(job, commit!)
    const stored = this.graph(key)
    if (stored != null)
      this.options.master.transaction(() => {
        this.db
          .prepare('UPDATE jobs SET graph_key=? WHERE id=?')
          .run(key, String(job.id))
        // No setup runs, which would start them: another commit's may have replaced their runs.
        if (pushedAgain(job))
          this.pushWorkflows({ ...job, commit_sha: commit! }, stored)
      })
    // The setup, which never awaits, probes the branches listed here.
    else if (this.wantsProbe(job, project, commit!))
      try {
        this.listings.set(
          String(job.id),
          await this.options.mirrors.branches(project.slug, project.repository),
        )
      } catch {
        // No listing: the setup takes the mirror's last one, or probes nothing.
      }
  }

  /**
   * Whether a run's setup probes which branches build each app ID: on the
   * workflow's first run (the project has no map for it yet) unless its last
   * setup on the run's branch listed no app ID, or on a run on the default
   * branch whose commit the stored map is not from.
   */
  private wantsProbe(job: Row, project: Project, commit: string): boolean {
    if (
      project.format === 'script' ||
      job.workflow === DISCOVER ||
      project.apps.length === 0
    )
      return false
    const row = this.db
      .prepare(
        'SELECT branch,commit_sha FROM app_branches WHERE project_id=? AND workflow=?',
      )
      .get(project.id, String(job.workflow))
    if (row == null) {
      // A workflow whose last setup on this branch listed no app ID has no
      // map to make (its probe finds nothing): it probes again only once a
      // setup there lists one.
      const last = this.db
        .prepare(
          'SELECT EXISTS(SELECT 1 FROM graph_apps ga WHERE ga.graph_key=g.key) AS lists FROM graphs g WHERE g.project_id=? AND g.branch=? AND g.workflow=? ORDER BY g.created DESC LIMIT 1',
        )
        .get(project.id, String(job.branch), String(job.workflow))
      return last == null || Number(last.lists) === 1
    }
    return (
      job.branch === project.defaultBranch &&
      (row.branch !== project.defaultBranch || row.commit_sha !== commit)
    )
  }

  /**
   * The probe a run's setup carries: the branches the project's rules allow,
   * from `prepare`'s listing or else the mirror's last one (never a fetch),
   * newest first, and the project's app IDs. None when no probe is due or
   * there is no listing.
   */
  private probeFor(job: Row, project: Project): SetupProbe | undefined {
    const id = String(job.id)
    const prepared = this.listings.get(id)
    this.listings.delete(id)
    if (!this.wantsProbe(job, project, String(job.commit_sha))) return undefined
    const listing =
      prepared ??
      this.options.mirrors.lastBranches(project.slug, project.repository)
    if (listing == null) return undefined
    const branches = listing
      .filter((branch) => ruleFor(project.rules, branch.name) != null)
      .slice(0, PROBE_BRANCHES)
      .map((branch) => branch.name)
    return branches.length === 0
      ? undefined
      : { branches, apps: project.apps.map((app) => app.bundleId) }
  }

  /**
   * Keeps what a setup's probe found, as `app_branches` for the run's
   * project and workflow, with only the branches and app IDs it was sent.
   * A default-branch run's map replaces the row; any other run's is kept
   * only when the workflow has none.
   */
  private storeProbe(job: Row, project: Project, found: unknown): void {
    const sent = this.probes.get(String(job.id))
    this.probes.delete(String(job.id))
    if (sent == null || found == null || typeof found !== 'object') return
    const raw = found as { checked?: unknown; allowed?: unknown }
    const names = (list: unknown, keep: Set<string>): string[] => [
      ...new Set(
        Array.isArray(list)
          ? list.filter(
              (branch): branch is string =>
                typeof branch === 'string' && keep.has(branch),
            )
          : [],
      ),
    ]
    const checked = names(raw.checked, new Set(sent.branches))
    const given =
      raw.allowed != null &&
      typeof raw.allowed === 'object' &&
      !Array.isArray(raw.allowed)
        ? (raw.allowed as Record<string, unknown>)
        : {}
    const allowed = Object.fromEntries(
      sent.apps.map((app) => [
        app,
        names(Object.hasOwn(given, app) ? given[app] : [], new Set(checked)),
      ]),
    )
    this.db
      .prepare(
        `INSERT INTO app_branches(project_id,workflow,branch,commit_sha,created,checked,allowed) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id,workflow) DO ${
          job.branch === project.defaultBranch
            ? 'UPDATE SET branch=excluded.branch,commit_sha=excluded.commit_sha,created=excluded.created,checked=excluded.checked,allowed=excluded.allowed'
            : 'NOTHING'
        }`,
      )
      .run(
        project.id,
        String(job.workflow),
        String(job.branch),
        String(job.commit_sha),
        this.now(),
        JSON.stringify(checked),
        JSON.stringify(allowed),
      )
  }

  private storeGraph(
    key: string,
    job: Row,
    commit: string,
    graph: Graph,
  ): void {
    this.db
      .prepare(
        'INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created,app_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING',
      )
      .run(
        key,
        Number(job.project_id),
        String(job.branch),
        commit,
        String(job.workflow),
        JSON.stringify(graph),
        this.now(),
        // The key hashes the app ID in, so it is the graph's for good.
        job.app_id == null ? null : String(job.app_id),
      )
    // Each app ID the graph's own workflow publishes or numbers, for the
    // `?app=` listing and the branches an app ID allows.
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO graph_apps(project_id,graph_key,app,kind) VALUES(?,?,?,?)',
    )
    for (const [app, kind] of graphApps(graph, String(job.workflow)))
      insert.run(Number(job.project_id), key, app, kind)
  }

  /** Assigns the job's setup run to any idle worker. */
  private setup(job: Row): void {
    const id = String(job.id)
    const row = this.stage(id, SETUP)
    if (row == null) {
      this.db
        .prepare(
          "INSERT INTO job_stages(job_id,name,position,kind,status) VALUES(?,?,-1,'setup','queued')",
        )
        .run(id, SETUP)
      this.options.master.change('job', id)
    } else if (row.status !== 'queued') {
      if (row.status === 'running') this.checkDeadline(job, row)
      return
    }
    const project = this.project(job)
    const owner = {
      job: id,
      stage: SETUP,
      project: Number(job.project_id),
    }
    const worker = this.free(undefined, undefined, owner)
    const entry = { labels: [SETUP_LABEL] }
    const report = {
      entries: [entry],
      steps:
        worker == null
          ? [
              {
                index: 0,
                entry,
                nodes: this.entryStates(undefined, entry, owner),
              },
            ]
          : [],
    }
    if (worker == null) {
      // With no node for setup connected, only a cloud machine can run it.
      const labelled = this.options.registry
        .list()
        .filter(
          (node) =>
            node.role === 'worker' &&
            node.connected &&
            node.labels.includes(SETUP_LABEL),
        )
      // A `--vm-host` node runs no setup, whatever its labels.
      const view = this.view()
      const able = labelled.filter(
        (node) => view.inventory(node.fingerprint)?.stages !== false,
      )
      const answer = able.some((node) => node.slots > 0)
        ? undefined
        : this.options.cloud?.setupDemand?.()
      const reason = able.some((node) => node.slots > 0)
        ? undefined
        : (answer?.reason ??
          (able.length > 0
            ? `Every connected node labelled ${SETUP_LABEL} is disabled (0 slots): give one a slot to run setup`
            : labelled.length > 0
              ? `Every connected node labelled ${SETUP_LABEL} only hosts VMs (--vm-host): label another node ${SETUP_LABEL} to run setup`
              : `No connected node is labelled ${SETUP_LABEL}, and no cloud pool's machines are: label a node or pool ${SETUP_LABEL} to run setup`))
      this.placement.walked(id, SETUP, {
        entries: report.entries,
        steps: report.steps.map((step) =>
          answer == null ? step : { ...step, answer },
        ),
        ...(answer == null && reason != null ? { reason } : {}),
      })
      this.waitReason(id, SETUP, reason)
      // A push's setup stops no stage of its own project, or each push would
      // end the checks of another.
      this.makeRoom(
        ({ node }) =>
          node.labels.includes(SETUP_LABEL) ? { missing: [] } : undefined,
        job.trigger === 'push' ? { sparing: Number(job.project_id) } : {},
      )
      return
    }
    const attempt = Number(this.stage(id, SETUP)!.attempt) + 1
    const token = randomBytes(24).toString('hex')
    const probe = this.probeFor(job, project)
    if (probe == null) this.probes.delete(id)
    else this.probes.set(id, probe)
    const assignment: SetupAssignment = {
      kind: 'setup',
      key: `${id}/${SETUP}/${attempt}`,
      token,
      job: id,
      project: project.slug,
      repository: project.repository,
      repositories: project.repositories,
      commit: String(job.commit_sha),
      ...(project.entrypoint == null ? {} : { entrypoint: project.entrypoint }),
      context: {
        workflow: String(job.workflow),
        branch: String(job.branch),
        commit: String(job.commit_sha),
        trigger: (job.trigger === 'restart'
          ? 'request'
          : job.trigger) as SetupAssignment['context']['trigger'],
        params: this.params(job),
        ...(job.app_id == null ? {} : { app: String(job.app_id) }),
      },
      ...(probe == null ? {} : { probe }),
      timeout: 300,
    }
    this.placement.walked(id, SETUP, {
      ...report,
      placed: this.placedOn(worker, 0),
    })
    this.startStage(job, SETUP, attempt, token, worker, 300)
    this.send(worker, 'setup.run', assignment, id, SETUP)
  }

  /** Records a stage as running on a worker before the assignment is sent. */
  private startStage(
    job: Row,
    name: string,
    attempt: number,
    token: string,
    worker: WorkerSlot,
    timeout: number,
  ): void {
    const id = String(job.id)
    this.db
      .prepare(
        "UPDATE job_stages SET status='running',attempt=?,token=?,worker=?,assigned=?,started=?,finished=NULL,deadline=?,disconnected=0,log_seq=0,reason=NULL,cancel=0 WHERE job_id=? AND name=?",
      )
      .run(
        attempt,
        token,
        worker.node.fingerprint,
        this.now(),
        this.now(),
        this.now() + timeout * 1000 + (this.options.graceMs ?? GRACE_MS),
        id,
        name,
      )
    this.release(id, name)
    this.placement.drop(id, name)
    this.forgetHeld(id, name)
    this.occupy(worker, id, name)
    this.appendLog(
      id,
      name,
      `── ${name === SETUP ? 'Setup' : `Stage ${name}`}, attempt ${attempt}, on ${worker.node.name} ──\n`,
    )
    this.options.master.change('job', id)
  }

  private send(
    worker: WorkerSlot,
    method: string,
    assignment: SetupAssignment | StageAssignment,
    job: string,
    name: string,
  ): void {
    worker.link.request(method, assignment).then(
      () => undefined,
      (error: unknown) => {
        const row = this.stage(job, name)
        if (row?.status === 'running' && row.token === assignment.token) {
          if (
            error instanceof LinkError &&
            (error.code === 'closed' || error.code === 'timeout')
          )
            // The worker may have it: reconciliation on its next link, or the stage's deadline, decides.
            this.db
              .prepare(
                'UPDATE job_stages SET disconnected=1 WHERE job_id=? AND name=?',
              )
              .run(job, name)
          else
            // The worker refused it: queue it again; the next attempt gets a new key.
            this.db
              .prepare(
                "UPDATE job_stages SET status='queued',worker=NULL,token=NULL WHERE job_id=? AND name=?",
              )
              .run(job, name)
        }
        this.appendLog(
          job,
          name,
          `Assignment to ${worker.node.name} failed: ${(error as Error).message}\n`,
        )
        this.poke()
      },
    )
  }

  /** Applies the graph a setup run returned, or fails the job with its error. */
  private setupDone(job: Row, report: RunReport): void {
    const id = String(job.id)
    if (report.status !== 'succeeded') {
      this.finishJob(
        id,
        report.status === 'cancelled' ? 'cancelled' : 'failed',
        report.reason ?? 'Setup failed',
      )
      return
    }
    const project = this.project(job)
    let graph: Graph
    try {
      const discover = job.workflow === DISCOVER
      graph = validateGraph(report.value, {
        ...(discover ? { structureOnly: true } : {}),
        apps: project.apps.map((app) => app.bundleId),
        signs: Object.fromEntries(
          project.apps
            .filter((app) => app.apple != null)
            .map((app) => [app.bundleId, app.apple!.bundleIds]),
        ),
        secrets: project.secrets.map((variant) => ({
          name: variant.name,
          configs: variant.configs,
        })),
      })
      // A discovery's graph is never run, so its schemes are not declared.
      if (!discover)
        for (const [key, scheme] of Object.entries(graph.buildNumbers))
          this.options.buildNumbers.checkScheme(
            project.id,
            key,
            String(job.branch),
            scheme,
          )
      if (!discover)
        for (const [key, scheme] of Object.entries(graph.buildNumbers))
          this.options.buildNumbers.declare(project.id, key, scheme)
    } catch (error) {
      this.appendLog(id, SETUP, `${(error as Error).message}\n`)
      this.finishJob(id, 'failed', (error as Error).message)
      return
    }
    // The map stands whatever the rest of this run's checks decide.
    this.storeProbe(job, project, report.probe)
    const ignored = applyXcodeVersion(graph, report.xcodeVersion)
    if (ignored != null) graph.warnings.push(ignored)
    const unpinned = applyProjectTools(
      graph,
      report.projectTools,
      String(job.workflow),
    )
    if (unpinned != null) {
      this.appendLog(id, SETUP, `${unpinned}\n`)
      this.finishJob(id, 'failed', unpinned)
      return
    }
    for (const [tool, pin] of Object.entries(report.projectTools ?? {}))
      if (pin.version != null)
        this.appendLog(
          id,
          SETUP,
          `${tool} ${pin.version} from ${pin.file} for tools.${tool} 'project'\n`,
        )
    for (const warning of graph.warnings)
      this.appendLog(id, SETUP, `warning: ${warning}\n`)
    // An Xcode that launches on none of the nodes a stage can use fails the run now.
    for (const stage of graph.workflows.find(
      (workflow) => workflow.name === job.workflow,
    )?.stages ?? []) {
      const reason = needsXcode(stage) ? this.neverLaunches(stage) : undefined
      if (reason == null) continue
      this.appendLog(id, SETUP, `${stage.name}: ${reason}\n`)
      this.finishJob(id, 'failed', `${stage.name}: ${reason}`)
      return
    }
    // A run requested for an app ID runs only a workflow that builds it, or
    // one that publishes and numbers no app ID at all. It stores no graph.
    if (job.app_id != null) {
      const listed = graphApps(graph, String(job.workflow))
      const app = String(job.app_id)
      if (listed.length > 0 && !listed.some(([entry]) => entry === app)) {
        const reason = `${String(job.workflow)} on ${String(job.branch)} does not build ${app}`
        this.appendLog(id, SETUP, `${reason}\n`)
        this.finishJob(id, 'failed', reason)
        return
      }
    }
    const key = this.graphKey(job, String(job.commit_sha))
    this.storeGraph(key, job, String(job.commit_sha), graph)
    this.db.prepare('UPDATE jobs SET graph_key=? WHERE id=?').run(key, id)
    // Only a push's setup of build records what pushes build: another
    // workflow's, or a request's, may declare build differently.
    if (job.trigger === 'push' && job.workflow === 'build')
      this.options.pushes?.remember(
        project,
        String(job.branch),
        String(job.commit_sha),
        graph,
      )
    this.pushWorkflows(job, graph)
  }

  /**
   * The runs of a push's other workflows, once its `build` has its graph.
   * They are as old as the push, so that two pushes keep their order
   * whichever setup ends first.
   */
  private pushWorkflows(job: Row, graph: Graph): void {
    if (job.trigger !== 'push' || job.workflow !== 'build') return
    for (const workflow of graph.workflows)
      if (
        workflow.name !== 'build' &&
        workflow.triggers.some((trigger) =>
          pushAllows(trigger, String(job.branch)),
        )
      )
        this.options.jobs.create(
          this.project(job),
          String(job.branch),
          'push',
          {
            workflow: workflow.name,
            commit: String(job.commit_sha),
            created: Number(job.created),
            ...(job.app_id == null ? {} : { appId: String(job.app_id) }),
          },
        )
  }

  /** Starts a job whose graph is known: checks its trigger, parameters and concurrency group, then creates its stages. */
  private begin(job: Row): void {
    const id = String(job.id)
    // A discovery run only records the Masonfile's graph, for the add-project wizard.
    if (job.workflow === DISCOVER) {
      this.finishJob(id, 'succeeded', 'Read the Masonfile')
      return
    }
    const found = this.workflowOf(job)
    if (found == null) {
      this.finishJob(
        id,
        'failed',
        `Workflow ${String(job.workflow)} is not declared in the Masonfile`,
      )
      return
    }
    const { workflow } = found
    const trigger = String(job.trigger)
    const allowed =
      trigger === 'restart' ||
      workflow.triggers.some((entry) =>
        trigger === 'push'
          ? pushAllows(entry, String(job.branch))
          : trigger === 'request'
            ? 'request' in entry
            : trigger === 'schedule'
              ? 'schedule' in entry
              : trigger === 'after'
                ? 'after' in entry
                : 'deviceRegistered' in entry,
      )
    if (!allowed) {
      const reason =
        trigger === 'push' && workflow.triggers.some((entry) => 'push' in entry)
          ? `${String(job.branch)} is not in the push trigger's branches`
          : undefined
      // A push setup did not build is decided, as one the master skipped is,
      // unless a newer one was tried since.
      const project = this.project(job)
      if (
        trigger === 'push' &&
        workflow.name === 'build' &&
        job.requested_commit != null &&
        !this.options.jobs.overtaken(
          project,
          String(job.branch),
          String(job.requested_commit),
        )
      )
        this.options.pushes?.notBuilt(
          project,
          String(job.branch),
          String(job.requested_commit),
          reason ?? SETUP_ONLY,
        )
      this.finishJob(
        id,
        'cancelled',
        reason == null
          ? noTrigger(workflow.name, trigger)
          : `Not built: ${reason}`,
      )
      return
    }
    let params: Record<string, ParamValue>
    try {
      params = validateParams(workflow.params, this.params(job))
    } catch (error) {
      this.finishJob(id, 'failed', (error as Error).message)
      return
    }
    const project = this.project(job)
    const group = workflow.concurrency.group
    const concurrency = `${project.id}:${
      group === 'branch'
        ? `branch:${workflow.name}:${String(job.branch)}`
        : group === 'workflow'
          ? `workflow:${workflow.name}`
          : group === 'project'
            ? 'project'
            : `group:${group}`
    }`
    const { cancelPrevious } = workflow.concurrency
    // A newer run of the group, already over or not, has taken this one's place.
    if (cancelPrevious && this.newerInGroup(job, workflow, concurrency)) {
      this.finishJob(id, 'cancelled', REPLACED)
      return
    }
    // Runs that share the group: those already placed in it, and older ones still
    // waiting for their graph that will land in it. One that may land in it is
    // waited for, never cancelled.
    const older = (other: Row): boolean =>
      Number(other.created) < Number(job.created) ||
      (Number(other.created) === Number(job.created) && String(other.id) < id)
    const others = this.db
      .prepare(
        "SELECT * FROM jobs WHERE project_id=? AND id<>? AND status IN ('queued','running') AND cancel=0",
      )
      .all(Number(job.project_id), id)
      .filter((other) =>
        other.concurrency != null
          ? other.concurrency === concurrency
          : older(other) &&
            (!cancelPrevious || sharesGroup(other, job, group)) &&
            (group === 'project' ||
              (other.workflow === workflow.name &&
                (group !== 'branch' || other.branch === job.branch))),
      )
    if (cancelPrevious)
      for (const other of others.filter(older))
        this.cancel(String(other.id), REPLACED)
    else if (
      others.some((other) => other.status === 'running' || older(other))
    ) {
      this.db
        .prepare('UPDATE jobs SET concurrency=? WHERE id=?')
        .run(concurrency, id)
      return
    }
    this.options.master.transaction(() => {
      this.db
        .prepare(
          "UPDATE jobs SET status='running',started=?,deadline=?,concurrency=?,params=? WHERE id=?",
        )
        .run(
          this.now(),
          this.now() + workflow.timeout * 1000,
          concurrency,
          JSON.stringify(params),
          id,
        )
      const existing = new Set(this.stages(id).map((row) => String(row.name)))
      ;[...workflow.stages, ...workflow.post].forEach((stage, position) => {
        if (!existing.has(stage.name))
          this.db
            .prepare(
              "INSERT INTO job_stages(job_id,name,position,kind,status) VALUES(?,?,?,?,'queued')",
            )
            .run(id, stage.name, position, stage.kind)
      })
      this.options.statuses?.record(id)
    })
    this.options.master.change('job', id)
    this.run(this.job(id)!)
  }

  /**
   * Whether a run newer than `job` is, or was, in its concurrency group: one
   * placed in it, or one still queued whose group is known beforehand. Both
   * reads seek the newer runs alone, by `jobs_queue`.
   */
  private newerInGroup(
    job: Row,
    workflow: GraphWorkflow,
    concurrency: string,
  ): boolean {
    const { group } = workflow.concurrency
    const created = Number(job.created)
    const newer = [
      created,
      created,
      String(job.id),
      Number(job.project_id),
    ] as const
    return (
      this.db
        .prepare(`${newerRuns(anyJob)} AND concurrency=? LIMIT 1`)
        .get(...newer, concurrency) != null ||
      this.db
        .prepare(
          `${newerRuns(['queued', 'running'])} AND concurrency IS NULL AND cancel=0`,
        )
        .all(...newer)
        .some((other) => sharesGroup(other, job, group))
    )
  }

  private states(job: string): Record<string, StageState> {
    return Object.fromEntries(
      this.stages(job).map((row) => [
        String(row.name),
        row.status as StageState,
      ]),
    )
  }

  private active(job: string): boolean {
    return this.stages(job).some((row) => row.status === 'running')
  }

  /** Moves a running job along: deadlines, approvals, ready stages, post stages and the end. */
  private run(job: Row): void {
    const id = String(job.id)
    const found = this.workflowOf(job)
    if (found == null) {
      this.finishJob(id, 'failed', 'The run has no graph')
      return
    }
    const { workflow } = found
    if (
      job.cancel === 1 ||
      (job.deadline != null && this.now() > Number(job.deadline))
    ) {
      const timedOut = job.cancel !== 1
      if (timedOut && job.reason !== TIMED_OUT)
        this.db
          .prepare('UPDATE jobs SET reason=?,cancel=1 WHERE id=?')
          .run(TIMED_OUT, id)
      for (const stage of workflow.stages) this.cancelStage(id, stage.name)
    }
    const fresh = this.job(id)!
    const facts = {
      branch: String(job.branch),
      trigger: (job.trigger === 'restart'
        ? 'request'
        : job.trigger) as 'request',
      params: this.params(job),
    }
    let states = this.states(id)
    // Stages tried for placement this pass: each is tried at most once.
    const tried = new Set<string>()
    for (let more = true; more; ) {
      const ready: Array<{ stage: GraphStage; position: number }> = []
      workflow.stages.forEach((stage, position) => {
        if (tried.has(stage.name)) return
        const next = this.passStage(fresh, stage, states, facts)
        if (next === 'place') ready.push({ stage, position })
        if (next === 'changed') states = this.states(id)
      })
      // The highest priority is placed first, then the earliest position.
      ready.sort(
        (a, b) =>
          stagePriority(b.stage) - stagePriority(a.stage) ||
          a.position - b.position,
      )
      for (const { stage } of ready) {
        tried.add(stage.name)
        // A stage gathered above that this pass cancelled since (an approval
        // that timed out cancels the run) is not placed.
        if (
          this.stage(id, stage.name)?.status !== 'queued' ||
          this.job(id)?.cancel === 1
        )
          continue
        this.assign(fresh, stage, workflow)
      }
      states = this.states(id)
      // A stage that failed at once may settle its dependents in this pass.
      more = ready.some(({ stage }) => isTerminal(states[stage.name]))
    }
    if (workflow.stages.some((stage) => !isTerminal(states[stage.name]))) return
    // Post stages run one after another once everything else has finished.
    const latest = this.job(id)!
    const main = this.mainStatus(latest, workflow, states)
    for (const condition of postConditions) {
      const stage = workflow.post.find((entry) => entry.post === condition)
      if (stage == null) continue
      const state = states[stage.name]
      if (state === 'running') {
        this.checkDeadline(latest, this.stage(id, stage.name)!)
        return
      }
      if (state !== 'queued') continue
      if (!postRuns(condition, main, this.previousStatus(latest))) {
        this.finishStage(
          id,
          stage.name,
          'skipped',
          `The ${condition} condition does not hold`,
        )
        continue
      }
      this.assign(latest, stage, workflow)
      return
    }
    const finalStates = this.states(id)
    const postFailed = workflow.post.some((stage) =>
      failures.includes(String(finalStates[stage.name])),
    )
    this.finishJob(
      id,
      postFailed && main !== 'cancelled' && main !== 'timed_out'
        ? 'failed'
        : main,
    )
  }

  /**
   * One stage's part of a run's pass: its deadline while running, its
   * approval's timeout, and a queued stage's skip or approval. `place` when
   * it is ready for a node; `changed` when its state changed.
   */
  private passStage(
    job: Row,
    stage: GraphStage,
    states: Record<string, StageState>,
    facts: Parameters<typeof decide>[2],
  ): 'place' | 'changed' | undefined {
    const id = String(job.id)
    const state = states[stage.name]
    const row = this.stage(id, stage.name)!
    if (state === 'running') {
      this.checkDeadline(job, row)
      return undefined
    }
    if (state === 'awaiting_approval') {
      if (row.deadline != null && this.now() > Number(row.deadline)) {
        this.finishStage(id, stage.name, 'cancelled', 'The approval timed out')
        this.cancel(id, `Approval ${stage.name} timed out`)
      }
      return undefined
    }
    if (state !== 'queued' || job.cancel === 1) return undefined
    const decision = decide(stage, states, facts)
    if (decision === 'wait') return undefined
    if (decision === 'skip') {
      this.finishStage(
        id,
        stage.name,
        'skipped',
        evaluateWhen(stage.when, facts)
          ? 'A dependency did not succeed'
          : 'Its when condition is false',
      )
      return 'changed'
    }
    if (stage.kind === 'approval') {
      this.db
        .prepare(
          "UPDATE job_stages SET status='awaiting_approval',started=?,deadline=? WHERE job_id=? AND name=?",
        )
        .run(
          this.now(),
          stage.approval?.timeout == null
            ? null
            : this.now() + stage.approval.timeout * 1000,
          id,
          stage.name,
        )
      this.options.master.change('job', id)
      return 'changed'
    }
    return 'place'
  }

  private mainStatus(
    job: Row,
    workflow: GraphWorkflow,
    states: Record<string, StageState>,
  ): ReturnType<typeof runStatus> {
    if (job.reason === TIMED_OUT) return 'timed_out'
    const status = runStatus(
      workflow.stages.map((stage) => states[stage.name]!),
      workflow.stages,
    )
    if (job.cancel === 1 && status !== 'failed') return 'cancelled'
    return status
  }

  /** The status of the previous finished run of the same workflow and branch. */
  private previousStatus(job: Row): string | undefined {
    const row = this.db
      .prepare(
        "SELECT status FROM jobs WHERE project_id=? AND workflow=? AND branch=? AND created<? AND status IN ('succeeded','unstable','failed','cancelled','timed_out','interrupted') ORDER BY created DESC LIMIT 1",
      )
      .get(
        Number(job.project_id),
        String(job.workflow),
        String(job.branch),
        Number(job.created),
      )
    return row == null ? undefined : String(row.status)
  }

  private checkDeadline(job: Row, row: Row): void {
    if (row.deadline == null || this.now() <= Number(row.deadline)) return
    const fingerprint = row.worker == null ? undefined : String(row.worker)
    if (
      row.disconnected === 1 ||
      fingerprint == null ||
      this.options.registry.link(fingerprint) == null
    ) {
      this.appendLog(
        String(job.id),
        String(row.name),
        'No word from the worker by the stage timeout; the stage is interrupted.\n',
      )
      this.stageDone(String(job.id), String(row.name), Number(row.attempt), {
        status: 'interrupted',
        reason: 'No word from its worker by the stage timeout',
      })
    }
  }

  // ── Workers ───────────────────────────────────────────────────────────

  /** The inventory a worker last reported. */
  inventoryOf(fingerprint: string): FullInventory | undefined {
    return this.inventory(fingerprint)
  }

  /**
   * Whether a worker is held for a stage whose Apple signing is being
   * prepared: a pool keeps such a machine as in use.
   */
  held(fingerprint: string): boolean {
    return this.heldFor(fingerprint).length > 0
  }

  /**
   * Ends the running stages of a worker whose machine has stopped or gone:
   * it never reports them. One a cancel was waiting on is cancelled.
   */
  workerGone(fingerprint: string, reason: string): void {
    for (const row of this.db
      .prepare("SELECT * FROM job_stages WHERE worker=? AND status='running'")
      .all(fingerprint)) {
      const job = String(row.job_id)
      const name = String(row.name)
      const status = row.cancel === 1 ? 'cancelled' : 'interrupted'
      this.appendLog(job, name, `${reason}; the stage is ${status}.\n`)
      this.stageDone(job, name, Number(row.attempt), { status, reason })
    }
  }

  /** Whether a worker has a stage or setup run in progress. */
  busy(fingerprint: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM job_stages WHERE worker=? AND status IN ('running','preparing') LIMIT 1",
        )
        .get(fingerprint) != null
    )
  }

  private inventory(fingerprint: string): FullInventory | undefined {
    const row = this.db
      .prepare('SELECT inventory FROM worker_inventory WHERE fingerprint=?')
      .get(fingerprint)
    return row == null
      ? undefined
      : (JSON.parse(String(row.inventory)) as FullInventory)
  }

  /**
   * The current pass's view of the workers, built when a stage first needs
   * it; outside a pass, a view read now and not kept.
   */
  private view(): PassView {
    if (this.passView != null) return this.passView
    const workers: ViewWorker[] = []
    const inventories = new Map<string, FullInventory | undefined>()
    const offline: NodeRecord[] = []
    const connected: NodeRecord[] = []
    for (const node of this.options.registry.list()) {
      if (node.role !== 'worker') continue
      if (this.options.registry.link(node.fingerprint) == null)
        offline.push(node)
      else connected.push(node)
    }
    const fingerprints = connected.map((node) => node.fingerprint)
    const rows =
      fingerprints.length === 0
        ? []
        : (this.db
            .prepare(busyStagesSql(fingerprints.length))
            .all(...fingerprints) as Row[])
    const busy = new Map<string, BusyStage[]>()
    for (const row of rows) {
      const entry: BusyStage = {
        worker: String(row.worker),
        job: String(row.job),
        stage: String(row.stage),
        number: Number(row.number),
        project: String(row.project),
        projectId: Number(row.projectId),
        started: Number(row.started ?? 0),
        running: row.status === 'running',
        ending: row.ending === 1,
      }
      const on = busy.get(entry.worker)
      if (on == null) busy.set(entry.worker, [entry])
      else on.push(entry)
    }
    for (const node of connected) {
      const inventory = this.inventory(node.fingerprint)
      inventories.set(node.fingerprint, inventory)
      if (inventory == null) continue
      workers.push({
        node,
        inventory,
        draining: this.options.cloud?.draining(node.fingerprint) === true,
        load: busy.get(node.fingerprint)?.length ?? 0,
      })
    }
    const view: PassView = {
      workers,
      byFingerprint: new Map(
        workers.map((worker) => [worker.node.fingerprint, worker]),
      ),
      busy,
      offline,
      testsOnly: new Map(),
      promised: new Map(),
      inventory: (fingerprint) => {
        if (!inventories.has(fingerprint))
          inventories.set(fingerprint, this.inventory(fingerprint))
        return inventories.get(fingerprint)
      },
    }
    if (this.inPass) this.passView = view
    return view
  }

  /** Counts a stage or setup started or preparing on a worker in the current pass's view. */
  private occupy(worker: WorkerSlot, job: string, stage: string): void {
    const view = this.passView
    if (view == null) return
    const fingerprint = worker.node.fingerprint
    const found = view.byFingerprint.get(fingerprint)
    if (found != null) found.load += 1
    const run = this.db
      .prepare(
        'SELECT j.number number, p.name project, j.project_id projectId FROM jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=?',
      )
      .get(job)
    const entry: BusyStage = {
      worker: fingerprint,
      job,
      stage,
      number: Number(run?.number ?? 0),
      project: String(run?.project ?? ''),
      projectId: Number(run?.projectId ?? 0),
      started: this.now(),
      running: false,
      ending: false,
    }
    const on = view.busy.get(fingerprint)
    if (on == null) view.busy.set(fingerprint, [entry])
    else on.push(entry)
  }

  /**
   * The holds on a worker whose time has not passed, but the given stage's
   * own; a hold whose time passed is released.
   */
  private heldFor(
    fingerprint: string,
    owner?: { job: string; stage: string },
  ): Hold[] {
    const holds: Hold[] = []
    for (const [key, held] of this.holds) {
      if (held.worker !== fingerprint) continue
      if (held.until <= this.now()) {
        this.holds.delete(key)
        this.releasedLine(held, 'the 10-minute hold passed')
        continue
      }
      if (held.job === owner?.job && held.stage === owner.stage) continue
      holds.push(held)
    }
    return holds
  }

  /** Logs a hold released, to its stage's log. */
  private releasedLine(held: Hold, why: string): void {
    this.placement.released(
      held.job,
      held.stage,
      this.options.registry.get(held.worker)?.name ?? held.worker,
      why,
    )
  }

  /**
   * Holds a worker for a stage whose signing is being prepared, for
   * `HOLD_MS` from its first pick. A stage holds one worker: when its walk
   * picks another, the hold moves. Another stage's hold on the same worker
   * stays: the walk picked the worker only with a slot free beside it.
   */
  private hold(
    worker: WorkerSlot,
    owner: { job: string; stage: string; project: number },
  ): void {
    const { job, stage, project } = owner
    const fingerprint = worker.node.fingerprint
    const key = `${job}/${stage}`
    const own = this.holds.get(key)
    if (own?.worker === fingerprint && own.until > this.now()) return
    const first = this.firstHeld.get(key) ?? this.now()
    // Its ten minutes are used up: it waits for signing without a node.
    if (this.now() - first >= HOLD_MS) return
    this.firstHeld.set(key, first)
    this.release(job, stage, `${stage} now waits for ${worker.node.name}`)
    this.holds.set(key, {
      worker: fingerprint,
      job,
      stage,
      project,
      until: first + HOLD_MS,
    })
    this.placement.holding(job, stage, worker.node.name)
  }

  /**
   * Releases the holds of a run's stage, or of every stage of the run;
   * with why, logs each to its stage's log (a stage placed needs no line).
   */
  private release(job: string, stage?: string, why?: string): void {
    for (const [key, held] of this.holds)
      if (held.job === job && (stage == null || held.stage === stage)) {
        this.holds.delete(key)
        if (why != null) this.releasedLine(held, why)
      }
  }

  /**
   * Why a queued stage waits, as this pass found it, or none: the run's
   * page shows only the current reason, never an attempt's end or a pool
   * it no longer waits on.
   */
  private waitReason(
    job: string,
    stage: string,
    reason: string | undefined,
  ): void {
    const stored = this.stage(job, stage)?.reason
    if ((stored == null ? undefined : String(stored)) === reason) return
    this.db
      .prepare(
        "UPDATE job_stages SET reason=? WHERE job_id=? AND name=? AND status='queued'",
      )
      .run(reason ?? null, job, stage)
    this.options.master.change('job', job)
  }

  /** Forgets when a run's stage, or each of its stages, first held a worker. */
  private forgetHeld(job: string, stage?: string): void {
    if (stage != null) this.firstHeld.delete(`${job}/${stage}`)
    else
      for (const key of this.firstHeld.keys())
        if (key.startsWith(`${job}/`)) this.firstHeld.delete(key)
  }

  /** Forgets the signing prepared for a run's stage, or for each of its stages. */
  private forgetSigning(job: string, stage?: string): void {
    if (stage != null) this.signing.delete(`${job}/${stage}`)
    else
      for (const key of this.signing.keys())
        if (key.startsWith(`${job}/`)) this.signing.delete(key)
  }

  /** A worker a stage or setup goes to, for its placement log. */
  private placedOn(
    worker: WorkerSlot,
    entry: number,
  ): {
    node: string
    type: string
    os: string
    arch: string
    entry: number
  } {
    return {
      node: worker.node.name,
      type: worker.node.type,
      os: worker.inventory.os,
      arch: worker.inventory.arch,
      entry,
    }
  }

  /**
   * Why each node that matches an entry (or, for setup, is labelled for
   * it) did not take the stage: busy, held, disabled, quarantined,
   * draining, offline, or unable to run it. From the pass view: a
   * disconnected node matches by its type and labels, and only an entry
   * that names no system or architecture.
   */
  private entryStates(
    stage: GraphStage | undefined,
    entry: NodeSelector | undefined,
    owner: { job: string; stage: string; project: number },
  ): NodeState[] {
    const view = this.view()
    const states: NodeState[] = []
    const seen = new Set<string>()
    for (const { node, inventory, draining, load } of view.workers) {
      seen.add(node.fingerprint)
      if (inventory.stages === false) continue
      if (
        stage == null
          ? !node.labels.includes(SETUP_LABEL)
          : !this.selectorMatches(entry, node, inventory)
      )
        continue
      const name = node.name
      // Other stages' holds each take one slot.
      const held = this.heldFor(node.fingerprint, owner)
      const capacity = Math.min(node.slots, inventory.slots)
      if (node.slots === 0 || inventory.slots === 0)
        states.push({ name, state: 'disabled' })
      else if (inventory.quarantine != null)
        states.push({ name, state: 'quarantined', why: inventory.quarantine })
      else if (draining) states.push({ name, state: 'draining' })
      // Held when the holds take the last free slots.
      else if (held.length > 0 && load + held.length >= capacity) {
        // Another project's stage is not named: its readers may not see it.
        const named = held.find((hold) => hold.project === owner.project)
        states.push(
          named == null
            ? { name, state: 'held' }
            : { name, state: 'held', stage: named.stage },
        )
      } else if (load >= capacity) {
        const runs = view.busy.get(node.fingerprint) ?? []
        const others = runs.filter(
          (busy) => busy.projectId !== owner.project,
        ).length
        states.push({
          name,
          state: 'busy',
          with: runs
            .filter((busy) => busy.projectId === owner.project)
            .map((busy) => ({
              project: busy.project,
              number: busy.number,
              stage: busy.stage,
            })),
          ...(others === 0 ? {} : { others }),
        })
      } else {
        const fit = stage == null ? undefined : this.fit(stage, node, inventory)
        states.push(
          fit == null
            ? { name, state: 'unfit' }
            : {
                name,
                state: 'unfit',
                ...(fit.blocked == null ? {} : { blocked: true as const }),
              },
        )
      }
    }
    for (const node of view.offline) {
      if (seen.has(node.fingerprint)) continue
      const on = typeof entry === 'string' ? { type: entry } : entry
      const matches =
        stage == null
          ? node.labels.includes(SETUP_LABEL)
          : !this.testsOnly(node) &&
            (on == null ||
              (on.type !== 'master' &&
                (on.type == null || node.type === on.type) &&
                on.os == null &&
                on.arch == null &&
                (on.labels ?? []).every((label) =>
                  node.labels.includes(label),
                )))
      if (matches) states.push({ name: node.name, state: 'offline' })
    }
    return states
  }

  /**
   * The free worker for one entry of a stage's `on` list (any node for
   * `undefined`), or for setup when there is no stage: connected,
   * unquarantined, not draining, with a free slot, matching the entry and
   * able to run the stage, or to install what it lacks first. One with
   * nothing to install comes before one that must install, as an install
   * (Xcode's takes hours) holds the stage and may fail it; then the least
   * loaded wins, then the first by name.
   */
  private free(
    stage: GraphStage | undefined,
    entry: NodeSelector | undefined,
    owner?: { job: string; stage: string },
  ): WorkerSlot | undefined {
    let best: WorkerSlot | undefined
    let bestLoad = 0
    /** Whether a worker must install tools first. */
    const installs = (slot: WorkerSlot | undefined): boolean =>
      slot != null && slot.missing.length > 0
    for (const view of this.view().workers) {
      const { node, inventory, draining } = view
      if (inventory.quarantine != null || draining) continue
      if (this.options.holds?.(node.fingerprint) === true) continue
      // Each hold for another stage while its signing is prepared takes
      // one of the worker's slots.
      const load = view.load + this.heldFor(node.fingerprint, owner).length
      // A `--vm-host` node hosts VMs and runs no stages.
      if (inventory.stages === false) continue
      if (load >= Math.min(node.slots, inventory.slots)) continue
      const behind =
        best != null &&
        (load > bestLoad ||
          (load === bestLoad && node.name.localeCompare(best.node.name) >= 0))
      // A node behind a best with nothing to install cannot overtake it:
      // its fit is not worked out.
      if (behind && !installs(best)) continue
      // Setup runs the branch's Masonfile: only on nodes labelled for it.
      if (stage == null && !node.labels.includes(SETUP_LABEL)) continue
      if (stage != null && !this.matchesEntry(entry, node, inventory)) continue
      const link = this.options.registry.link(node.fingerprint)
      if (link == null) continue
      const fit: Fit | undefined =
        stage == null ? { missing: [] } : this.fit(stage, node, inventory)
      if (fit == null || fit.blocked != null) continue
      const ready = fit.missing.length === 0
      if (behind && !ready) continue
      if (!behind && !ready && best != null && !installs(best)) continue
      best = { node, inventory, link, ...fit }
      bestLoad = load
    }
    return best
  }

  /**
   * Whether a worker can run a stage: the Xcode it asks for must launch on
   * the node, or be one Apple offers to install; node, rust, java, Android,
   * simulator runtimes, packages and CocoaPods may be installed first.
   * CocoaPods, like Xcode, keeps the stage off a node that is not macOS
   * (`needsXcode`). A checklist item
   * that blocks one of those installs keeps the stage off the node for now.
   */
  private fit(
    stage: GraphStage,
    node: NodeRecord,
    inventory: FullInventory,
  ): Fit | undefined {
    const tools = stage.tools
    const type = this.options.nodeType?.(node.type)
    const missing = missingTools(tools, inventory.tools ?? noTools)
    const needs = new Set<string>()
    let developerDir: string | undefined
    const spec = xcodeSpec(stage, type)
    if (spec != null) {
      if (inventory.os !== 'macos') return undefined
      const xcode = launchingXcode(spec, inventory.xcodes ?? [])
      if (xcode != null)
        developerDir = path.join(xcode.path, 'Contents', 'Developer')
      else {
        const offered = selectXcode(
          spec,
          (this.options.appleXcodes?.() ?? []).map((release) => ({
            version: release.version,
            build: '',
            path: release.version,
            beta: release.beta,
          })),
        )
        // Before the Apple ID signs in, the releases Apple offers are unknown: wait for it.
        const apple = (this.options.masterChecklist?.() ?? []).find((item) =>
          item.blocks.includes('apple'),
        )
        if (
          offered == null &&
          apple != null &&
          (this.options.appleXcodes?.() ?? []).length === 0
        )
          return { missing, blocked: apple.title }
        if (
          offered == null ||
          (inventory.xcodes ?? []).some(
            (install) =>
              install.launches === false &&
              path.basename(install.path) === `Xcode-${offered.version}.app`,
          )
        )
          return undefined
        missing.push({ tool: 'xcode', version: offered.version })
        needs.add('system').add('apple')
      }
    }
    const system = inventory.system
    const lacking = (
      wanted: string[] | undefined,
      have: string[] | undefined,
    ): string[] => (wanted ?? []).filter((name) => !(have ?? []).includes(name))
    if (inventory.os === 'macos') {
      const runtimes = lacking(
        tools?.simulators,
        system?.runtimes.map((runtime) => runtime.name),
      )
      if (runtimes.length > 0) {
        missing.push({ tool: 'simulators', packages: runtimes })
        needs.add('system')
      }
      const brew = lacking(tools?.brew, system?.brew?.formulae)
      if (brew.length > 0) {
        missing.push({ tool: 'brew', packages: brew })
        needs.add('system').add('brew')
      }
    } else {
      for (const manager of ['apt', 'dnf'] as const) {
        const packages = lacking(tools?.[manager], system?.[manager])
        if (packages.length === 0) continue
        if (system != null && system[manager] == null) return undefined
        missing.push({ tool: manager, packages })
        needs.add('system')
      }
    }
    const blocked =
      cocoapodsUnsupported(stage, inventory) ??
      [
        ...(inventory.checklist ?? []),
        ...(this.options.masterChecklist?.() ?? []),
      ].find((item) => item.blocks.some((tag) => needs.has(tag)))?.title
    return {
      missing: orderInstalls(missing, spec),
      ...(developerDir == null ? {} : { developerDir }),
      ...(blocked == null ? {} : { blocked }),
    }
  }

  /**
   * Makes room for a stage that found no free node. Where a worker that could
   * run it (`fit`) has no free slot, the running stage there that gives way
   * and started last is asked to stop, first among the workers with nothing to
   * install, as `free` prefers those. A slot that is about to be free anyway
   * is counted on before that, by one waiting stage, so each stops one at most.
   * A stage whose tools are being installed is not stopped: it is queued when
   * that ends.
   */
  private makeRoom(
    fit: (worker: ViewWorker) => Fit | undefined,
    {
      sparing,
      coming,
    }: {
      /** A project whose stages are not stopped for it. */
      sparing?: number
      /** Whether a machine is starting for it. */
      coming?: () => boolean
    } = {},
  ): void {
    if (!this.inPass || this.givers.size === 0) return
    const view = this.view()
    let last: (BusyStage & { installs: boolean }) | undefined
    let ready: string | undefined
    for (const worker of view.workers) {
      const { node, inventory, draining, load } = worker
      const { fingerprint } = node
      const busy = view.busy.get(fingerprint) ?? []
      const giving = busy.filter(
        (entry) =>
          entry.projectId !== sparing &&
          this.givers.get(entry.job)?.has(entry.stage) === true,
      )
      if (
        inventory.quarantine != null ||
        inventory.stages === false ||
        draining
      )
        continue
      if (this.options.holds?.(fingerprint) === true) continue
      const found = fit(worker)
      if (found == null || found.blocked != null) continue
      const installs = found.missing.length > 0
      // The slots free once what is ending has ended, without those that
      // other waiting stages count on or hold.
      const free =
        Math.min(node.slots, inventory.slots) -
        load +
        busy.filter((entry) => entry.ending).length -
        this.heldFor(fingerprint).length -
        (view.promised.get(fingerprint) ?? 0)
      if (free > 0) {
        ready = fingerprint
        break
      }
      if (free < 0) continue
      for (const entry of giving)
        if (
          entry.running &&
          !entry.ending &&
          (last == null ||
            (installs === last.installs
              ? entry.started > last.started
              : last.installs))
        )
          last = { ...entry, installs }
    }
    if ((ready == null && last == null) || coming?.() === true) return
    const worker = ready ?? last!.worker
    view.promised.set(worker, (view.promised.get(worker) ?? 0) + 1)
    if (ready != null || last == null) return
    if (
      this.db
        .prepare(
          "UPDATE job_stages SET reason=? WHERE job_id=? AND name=? AND status='running' AND cancel=0",
        )
        .run(GAVE_WAY, last.job, last.stage).changes === 0
    )
      return
    const stopped = last
    const entry = view.busy
      .get(worker)
      ?.find(({ job, stage }) => job === stopped.job && stage === stopped.stage)
    if (entry != null) entry.ending = true
    this.appendLog(last.job, last.stage, `${GAVE_WAY}.\n`)
    this.cancelStage(last.job, last.stage)
    this.options.master.change('job', last.job)
  }

  /** Why an Xcode a stage asks for runs on no connected node, when every match fails to launch. */
  private neverLaunches(stage: GraphStage): string | undefined {
    const view = this.view()
    return xcodeNeverLaunches(
      this.options.registry.list().flatMap((node) => {
        const inventory =
          node.role === 'worker' ? view.inventory(node.fingerprint) : undefined
        return inventory == null || !this.matches(stage, node, inventory)
          ? []
          : [
              {
                name: node.name,
                inventory,
                spec: xcodeSpec(stage, this.options.nodeType?.(node.type)),
              },
            ]
      }),
    )
  }

  /** Connected workers whose selector and Xcode fit a stage, whatever their load. */
  private candidatesIgnoringLoad(stage: GraphStage): number {
    return this.view().workers.filter(
      ({ node, inventory }) =>
        this.matches(stage, node, inventory) &&
        this.fit(stage, node, inventory) != null,
    ).length
  }

  /** Connected workers a stage's selector matches, whatever their tools and load; only those on `os` when given. */
  private selectable(stage: GraphStage, os?: string): number {
    return this.view().workers.filter(
      ({ node, inventory }) =>
        (os == null || inventory.os === os) &&
        this.matches(stage, node, inventory),
    ).length
  }

  /**
   * Ensures a signing stage's profiles and identity on the master — Apple is
   * asked only when a profile must be made or replaced — then pokes the
   * scheduler to place the stage.
   */
  private prepareSigning(job: Row, stage: GraphStage, key: string): void {
    const apple = this.options.apple
    const id = String(job.id)
    if (apple == null) {
      this.signing.set(key, {
        state: 'failed',
        error: 'This master has no Apple signing',
      })
      this.poke()
      return
    }
    this.signing.set(key, { state: 'pending' })
    const pending = this.signing.get(key)
    // A stage that ended, or was forgotten, while its signing was prepared
    // keeps nothing of it.
    const waiting = (): boolean =>
      this.signing.get(key) === pending &&
      this.stage(id, stage.name)?.status === 'queued'
    void apple
      .signing(this.project(job), stage)
      .then(
        (signing) => {
          if (!waiting()) {
            this.signing.delete(key)
            return
          }
          this.appendLog(
            id,
            stage.name,
            `Apple signing: ${signing.identity.name}; profiles ${signing.profiles.map((profile) => profile.name).join(', ')}\n`,
          )
          this.signing.set(key, { state: 'ready', signing })
        },
        (error: unknown) => {
          if (!waiting()) {
            this.signing.delete(key)
            return
          }
          this.signing.set(key, {
            state: 'failed',
            error: (error as Error).message,
          })
          this.release(id, stage.name, 'Apple signing failed')
        },
      )
      .finally(() => {
        this.poke()
      })
  }

  /**
   * Installs the tools a stage is missing on the chosen worker while the stage
   * waits in `preparing`; the installers' logs go into the stage log.
   */
  private prepareTools(
    job: string,
    stage: GraphStage,
    worker: WorkerSlot,
  ): void {
    this.db
      .prepare(
        "UPDATE job_stages SET status='preparing',worker=?,started=? WHERE job_id=? AND name=?",
      )
      .run(worker.node.fingerprint, this.now(), job, stage.name)
    this.release(job, stage.name)
    this.placement.drop(job, stage.name)
    this.forgetHeld(job, stage.name)
    this.occupy(worker, job, stage.name)
    this.appendLog(
      job,
      stage.name,
      `── Preparing ${stage.name} on ${worker.node.name}: installing ${worker.missing
        .map((request) =>
          request.packages != null
            ? `${request.tool} ${request.packages.join(' ')}`
            : `${request.tool} ${request.version ?? ''}`,
        )
        .join(', ')} ──\n`,
    )
    this.options.master.change('job', job)
    const fingerprint = worker.node.fingerprint
    const asked = worker.missing.flatMap((request) =>
      request.tool === 'xcode'
        ? [`xcode:${request.version ?? ''}`]
        : request.tool === 'simulators'
          ? (request.packages ?? []).map((name) => `simulators:${name}`)
          : [],
    )
    const requested = this.requestedInstalls.get(fingerprint) ?? new Map()
    this.requestedInstalls.set(fingerprint, requested)
    for (const entry of asked)
      requested.set(entry, (requested.get(entry) ?? 0) + 1)
    void (async (): Promise<void> => {
      for (const request of worker.missing) {
        const system = request.tool === 'xcode' || request.tool === 'simulators'
        const answer = (await worker.link.request(
          'tools.install',
          request.tool === 'android'
            ? {
                ...request,
                nodeType: worker.node.type,
                acceptLicences: acceptsAndroidLicences(
                  stage,
                  this.options.androidLicencesAccepted?.(worker.node.type) ===
                    true,
                ),
              }
            : request,
          (system ? 6 : 1) * 60 * 60 * 1000,
        )) as {
          ok: boolean
          error?: string
          log: string
          inventory: FullInventory
        }
        this.appendLog(job, stage.name, answer.log)
        this.storeInventory(worker.node.fingerprint, answer.inventory)
        if (this.stage(job, stage.name)?.status !== 'preparing') return
        if (!answer.ok) {
          this.appendLog(
            job,
            stage.name,
            `${answer.error ?? 'Install failed'}\n`,
          )
          this.finishStage(
            job,
            stage.name,
            'failed',
            answer.error ?? 'Install failed',
          )
          return
        }
      }
      if (this.stage(job, stage.name)?.status === 'preparing')
        this.db
          .prepare(
            "UPDATE job_stages SET status='queued',worker=NULL WHERE job_id=? AND name=?",
          )
          .run(job, stage.name)
    })()
      .catch((error: unknown) => {
        // The worker went away mid-install: the stage waits for a worker again.
        this.appendLog(
          job,
          stage.name,
          `Preparing failed: ${(error as Error).message}\n`,
        )
        if (this.stage(job, stage.name)?.status === 'preparing')
          this.db
            .prepare(
              "UPDATE job_stages SET status='queued',worker=NULL WHERE job_id=? AND name=?",
            )
            .run(job, stage.name)
      })
      .finally(() => {
        for (const entry of asked) {
          const left = (requested.get(entry) ?? 1) - 1
          if (left > 0) requested.set(entry, left)
          else requested.delete(entry)
        }
        this.poke()
      })
  }

  /** Whether a stage preparing on this worker asked it to install this Xcode or runtime. */
  requested(
    fingerprint: string,
    tool: 'xcode' | 'simulators',
    name: string,
  ): boolean {
    return (
      this.requestedInstalls.get(fingerprint)?.has(`${tool}:${name}`) ?? false
    )
  }

  storeInventory(fingerprint: string, inventory: FullInventory): void {
    this.db
      .prepare(
        'INSERT INTO worker_inventory(fingerprint,inventory,quarantine,updated) VALUES(?,?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET inventory=excluded.inventory,quarantine=excluded.quarantine,updated=excluded.updated',
      )
      .run(
        fingerprint,
        JSON.stringify(inventory),
        inventory.quarantine ?? null,
        this.now(),
      )
    this.options.inventoryStored?.(fingerprint)
  }

  /** Whether a worker matches any entry of a stage's `on` list (any worker, with none). */
  private matches(
    stage: GraphStage,
    node: NodeRecord,
    inventory: FullInventory,
  ): boolean {
    const choices = alternatives(stage.on)
    return choices.length === 0
      ? this.matchesEntry(undefined, node, inventory)
      : choices.some((on) => this.matchesEntry(on, node, inventory))
  }

  /** Whether a worker matches one entry of an `on` list; `undefined` matches any. */
  matchesEntry(
    on: NodeSelector | undefined,
    node: NodeRecord,
    inventory: FullInventory,
  ): boolean {
    // A worker with no slots is disabled, and a `--vm-host` node runs no
    // stages: neither matches any.
    if (node.slots === 0 || inventory.stages === false) return false
    return this.selectorMatches(on, node, inventory)
  }

  /**
   * Whether a worker is a machine of a tester pool that runs no builds, as
   * the pool was when it made the machine. Read once a pass for each worker.
   */
  private testsOnly(node: NodeRecord): boolean {
    const ask = (): boolean =>
      this.options.cloud?.testsOnly?.(node.fingerprint) === true
    const known = this.passView?.testsOnly
    if (known == null) return ask()
    let answer = known.get(node.fingerprint)
    if (answer == null) known.set(node.fingerprint, (answer = ask()))
    return answer
  }

  /** Whether a worker's type, system, architecture and labels match an entry, whatever its slots. */
  private selectorMatches(
    on: NodeSelector | undefined,
    node: NodeRecord,
    inventory: FullInventory,
  ): boolean {
    if (this.testsOnly(node)) return false
    if (on == null) return true
    if (typeof on === 'string')
      return on === 'master' ? node.host === IN_PROCESS : node.type === on
    if (on.type != null && node.type !== on.type) return false
    if (on.os != null && inventory.os !== on.os) return false
    if (on.arch != null && inventory.arch !== on.arch) return false
    return (on.labels ?? []).every((label) => node.labels.includes(label))
  }

  /** Called when a worker's link opens: stores its inventory and reconciles what each side thinks runs. */
  async connected(fingerprint: string, link: Link): Promise<void> {
    const node = this.options.registry.get(fingerprint)
    if (node?.role !== 'worker') return
    let state: {
      inventory: FullInventory
      runs: Array<{ key: string; status: string }>
    }
    // Anything assigned after this question cannot be in the answer.
    const asked = this.now()
    try {
      state = (await link.request('worker.state')) as typeof state
    } catch {
      return
    }
    this.storeInventory(fingerprint, state.inventory)
    const known = new Map(state.runs.map((run) => [run.key, run.status]))
    for (const row of this.db
      .prepare("SELECT * FROM job_stages WHERE worker=? AND status='running'")
      .all(fingerprint)) {
      const key = `${String(row.job_id)}/${String(row.name)}/${Number(row.attempt)}`
      if (known.has(key) && row.cancel === 1)
        await link.request('stage.cancel', { key }).catch(() => undefined)
      if (known.has(key))
        this.db
          .prepare(
            'UPDATE job_stages SET disconnected=0 WHERE job_id=? AND name=?',
          )
          .run(String(row.job_id), String(row.name))
      else if (Number(row.assigned) < asked)
        this.stageDone(
          String(row.job_id),
          String(row.name),
          Number(row.attempt),
          {
            status: 'interrupted',
            reason: 'Its worker no longer had the stage',
          },
        )
    }
    for (const [key, status] of known) {
      if (status !== 'running') continue
      const [job, ...rest] = key.split('/')
      const attempt = Number(rest.pop())
      const row = this.stage(job!, rest.join('/'))
      if (
        row?.status !== 'running' ||
        Number(row.attempt) !== attempt ||
        row.worker !== fingerprint
      )
        await link.request('stage.cancel', { key }).catch(() => undefined)
    }
  }

  // ── Stages ────────────────────────────────────────────────────────────

  private secretFacts(
    project: Project,
    stage: GraphStage,
  ): {
    secrets: Record<string, string>
    files: Record<string, string>
    env: Record<string, string>
    inject: NonNullable<StageAssignment['inject']>
  } {
    const stored = storedVariants(this.options.projects.master.db, project.id)
    if (stage.kind === 'script') {
      // Script stages have no configs: they take every default variant, values
      // as environment and files injected at their destination, as before.
      const defaults = stored.filter((variant) => variant.configs.length === 0)
      const values = defaults.filter((variant) => variant.kind === 'value')
      return {
        env: Object.fromEntries(
          values
            .filter((variant) => !variant.masked)
            .map((variant) => [variant.name, variant.contents]),
        ),
        secrets: Object.fromEntries(
          values
            .filter((variant) => variant.masked)
            .map((variant) => [variant.name, variant.contents]),
        ),
        files: {},
        inject: defaults
          .filter((variant) => variant.kind === 'file')
          .map((variant) => ({
            destination: variant.destination ?? variant.name,
            contents: variant.contents,
            ...(variant.pathEnv == null ? {} : { env: variant.pathEnv }),
          })),
      }
    }
    const configs = stageConfigs(stage)
    const chosen = resolveSecrets(stored, stage.secrets, configs)
    for (const name of stage.secrets) {
      const refused = unresolvedSecret(stage.name, name, stored, configs)
      if (refused != null) throw new Error(refused)
    }
    const resolved = [...chosen.values()]
    return {
      env: {},
      secrets: Object.fromEntries(
        resolved
          .filter((variant) => variant.kind === 'value')
          .map((variant) => [variant.name, variant.contents]),
      ),
      files: Object.fromEntries(
        resolved
          .filter((variant) => variant.kind === 'file')
          .map((variant) => [variant.name, variant.contents]),
      ),
      inject: [],
    }
  }

  /** Whether a stage's locks are free or its own; takes them unless told not to. */
  private locks(job: Row, stage: GraphStage, take = true): boolean {
    if (stage.lock.length === 0) return true
    const id = String(job.id)
    return this.options.master.transaction(() => {
      for (const name of stage.lock) {
        const row = this.db
          .prepare(
            'SELECT job_id,stage FROM resource_locks WHERE project_id=? AND name=?',
          )
          .get(Number(job.project_id), name)
        if (row != null && (row.job_id !== id || row.stage !== stage.name))
          return false
      }
      if (!take) return true
      for (const name of stage.lock)
        this.db
          .prepare(
            'INSERT OR REPLACE INTO resource_locks(project_id,name,job_id,stage) VALUES(?,?,?,?)',
          )
          .run(Number(job.project_id), name, id, stage.name)
      return true
    })
  }

  private unlock(job: string, stage: string): void {
    this.db
      .prepare('DELETE FROM resource_locks WHERE job_id=? AND stage=?')
      .run(job, stage)
  }

  /** Assigns a ready stage to a matching idle worker: reserves its build numbers and sends its snapshot. */
  private assign(
    job: Row,
    graphStage: GraphStage,
    workflow: GraphWorkflow,
  ): void {
    const id = String(job.id)
    const stage = withSigningLabel(graphStage, this.project(job))
    // Macs match its selectors, yet none has or can install its Xcode: it fails now.
    if (needsXcode(stage)) {
      const unplaceable = xcodeUnplaceable(
        stage,
        this.selectable(stage, 'macos'),
        this.candidatesIgnoringLoad(stage),
      )
      if (unplaceable != null) {
        this.finishStage(
          id,
          stage.name,
          'failed',
          this.neverLaunches(stage) ?? unplaceable,
        )
        return
      }
    }
    // Entry by entry: a free node, else that entry's pool, else the next.
    const cloud = this.options.cloud
    const owner = {
      job: id,
      stage: stage.name,
      project: Number(job.project_id),
    }
    const key = `${id}/${stage.name}`
    const steps: EntryStep[] = []
    const placement = walkOn(stage, {
      free: (entry) => this.free(stage, entry, owner),
      passed: (index, entry, answer) => {
        steps.push({
          index,
          entry,
          nodes: this.entryStates(stage, entry, owner),
          ...(answer == null ? {} : { answer }),
        })
      },
      ...(cloud == null
        ? {}
        : {
            demand: (
              entry: NodeSelector,
              start: boolean,
            ): PoolAnswer | undefined => cloud.demand(entry, start, key),
            ...(cloud.starting == null
              ? {}
              : {
                  // Only a machine starting for this stage: one another
                  // stage's is no reason to start none in an earlier pool.
                  starting: (entry: NodeSelector): boolean =>
                    cloud.starting!(entry, key),
                }),
            ...(cloud.makesMacs == null
              ? {}
              : {
                  makesMacs: (entry: NodeSelector): boolean | undefined =>
                    cloud.makesMacs!(entry),
                }),
          }),
    })
    const worker = placement.worker
    const entries = onEntries(stage)
    if (worker == null) {
      this.placement.walked(id, stage.name, { entries, steps })
      // A pool starting or holding a machine for it: the stage shows why it waits.
      this.waitReason(id, stage.name, placement.reason)
      if (stagePriority(stage) >= 0 && this.locks(job, stage, false))
        this.makeRoom(
          ({ node, inventory }) =>
            this.matches(stage, node, inventory)
              ? this.fit(stage, node, inventory)
              : undefined,
          {
            coming: () =>
              alternatives(stage.on).some(
                (entry) => cloud?.starting?.(entry, key) === true,
              ),
          },
        )
      return
    }
    // A signing stage waits for its identity and profiles before it is placed.
    let signing: StageSigning | undefined
    if (stage.apple != null) {
      const prepared = this.signing.get(key)
      if (prepared == null || prepared.state === 'pending') {
        this.placement.walked(id, stage.name, { entries, steps })
        this.waitReason(id, stage.name, 'Waiting for its Apple signing')
        // The picked worker waits for it: no other stage takes it meanwhile.
        this.hold(worker, owner)
        if (prepared == null) this.prepareSigning(job, stage, key)
        return
      }
      if (prepared.state === 'failed') {
        this.signing.delete(key)
        this.appendLog(id, stage.name, `Apple signing: ${prepared.error}\n`)
        this.finishStage(id, stage.name, 'failed', prepared.error)
        return
      }
      signing = prepared.signing
    }
    if (!this.locks(job, stage)) {
      // Its signing, when ready, is kept for when the locks are free; no
      // node is held meanwhile, since it waits for its locks, not for signing.
      this.release(id, stage.name, 'waiting for its locks')
      const reason = `Waiting for its locks: ${stage.lock.join(', ')}`
      this.waitReason(id, stage.name, reason)
      this.placement.walked(id, stage.name, { entries, steps, reason })
      return
    }
    if (stage.apple != null) this.signing.delete(`${id}/${stage.name}`)
    const placed = this.placedOn(worker, placement.entry)
    if (worker.missing.length > 0) {
      this.unlock(id, stage.name)
      this.placement.walked(id, stage.name, { entries, steps, placed })
      this.prepareTools(id, stage, worker)
      return
    }
    const project = this.project(job)
    const row = this.stage(id, stage.name)!
    const attempt = Number(row.attempt) + 1
    const token = randomBytes(24).toString('hex')
    const graph = this.workflowOf(job)!.graph
    const buildNumbers: Record<string, string> = {}
    // How many numbers from each one the run holds (its `block`).
    const blocks: Record<string, number> = {}
    let secrets: ReturnType<Scheduler['secretFacts']>
    try {
      // A graph cached by commit was checked when it was made; a variant may have gone since.
      secrets = this.secretFacts(project, stage)
      // An app ID listed in a sequence's `apps` takes its number from that sequence.
      const sequenceOf = (key: string): string =>
        Object.entries(graph.buildNumbers).find(([, scheme]) =>
          scheme.apps?.includes(key),
        )?.[0] ?? key
      for (const key of [
        ...new Set([...stage.publishes, ...stage.buildNumbers]),
      ]) {
        const sequence = sequenceOf(key)
        // One reservation per sequence per run (N, or N..N+block−1): a run's stages share N; a new run starts after the block.
        const reserved = this.options.buildNumbers.reserve(
          project.id,
          sequence,
          String(job.branch),
          graph.buildNumbers[sequence] ?? {},
          id,
        )
        buildNumbers[key] = buildNumbers[sequence] = reserved.value
        blocks[key] = blocks[sequence] = reserved.block
      }
    } catch (error) {
      this.unlock(id, stage.name)
      this.appendLog(id, stage.name, `${(error as Error).message}\n`)
      this.finishStage(id, stage.name, 'failed', (error as Error).message)
      return
    }
    const outputs: Record<string, Json> = {}
    const params = { ...this.params(job) }
    for (const other of this.stages(id))
      if (other.output != null && isTerminal(other.status as StageState)) {
        outputs[String(other.name)] = JSON.parse(String(other.output)) as Json
        if (other.kind === 'approval')
          Object.assign(
            params,
            (JSON.parse(String(other.output)) as { params?: object }).params ??
              {},
          )
      }
    const node = this.options.registry.get(worker.node.fingerprint)!
    const request = JSON.parse(String(job.request)) as {
      platforms?: string[]
      envVars?: Array<Record<string, string>>
    }
    // Each declared publication gets a reservation with its reserved number, and the stage a signed upload token.
    const reserved = {
      job: id,
      stage: stage.name,
      attempt,
      project: project.id,
    }
    const reservations =
      this.options.artifacts?.reserve(
        reserved,
        stage.publishes,
        buildNumbers,
        blocks,
      ) ?? []
    const upload = this.options.artifacts?.uploadToken(
      reserved,
      reservations,
      stage.timeout,
    )
    const assignment: StageAssignment = {
      kind: stage.kind === 'script' ? 'script' : 'stage',
      key: `${id}/${stage.name}/${attempt}`,
      token,
      job: id,
      stage: stage.name,
      attempt,
      project: project.slug,
      repository: project.repository,
      repositories: project.repositories,
      commit: String(job.commit_sha),
      ...(project.entrypoint == null ? {} : { entrypoint: project.entrypoint }),
      ...(stage.run == null ? {} : { function: stage.run }),
      run: {
        id,
        number: Number(job.number),
        workflow: workflow.name,
        branch: String(job.branch),
        commit: String(job.commit_sha),
        trigger: (job.trigger === 'restart'
          ? 'request'
          : job.trigger) as 'request',
        params,
        url: this.options.runUrl?.(id) ?? `/runs/${id}`,
        changes: [],
        ...(job.app_id == null ? {} : { app: String(job.app_id) }),
      },
      matrix: stage.matrix,
      checkout: stage.checkout,
      workspace: stage.workspace,
      workspaceRoots: node.workspaceRoots,
      cache: stage.cache,
      env: {
        ...workflow.env,
        ...stage.env,
        ...secrets.env,
        ...Object.fromEntries(
          (request.envVars ?? []).flatMap((entry) => Object.entries(entry)),
        ),
      },
      secrets: secrets.secrets,
      files: secrets.files,
      ...(stage.kind === 'script'
        ? {
            inject: secrets.inject,
            platforms: request.platforms ?? project.script.platforms ?? [],
          }
        : {}),
      buildNumbers,
      outputs,
      stashes: this.options.stashes.list(id).map((entry) => entry.name),
      timeout: stage.timeout,
      ...(stage.activityTimeout == null
        ? {}
        : { activityTimeout: stage.activityTimeout }),
      continueOnError: stage.continueOnError,
      ...(stage.tools == null ? {} : { tools: stage.tools }),
      ...(worker.developerDir == null
        ? {}
        : { developerDir: worker.developerDir }),
      ...(upload == null ? {} : { uploads: { ...upload, reservations } }),
      ...(signing == null ? {} : { apple: signing }),
    }
    this.placement.walked(id, stage.name, { entries, steps, placed })
    this.startStage(job, stage.name, attempt, token, worker, stage.timeout)
    this.send(worker, 'stage.run', assignment, id, stage.name)
  }

  /** Marks a stage finished without running it. */
  private finishStage(
    job: string,
    name: string,
    status: string,
    reason?: string,
  ): void {
    this.options.master.transaction(() => {
      this.db
        .prepare(
          'UPDATE job_stages SET status=?,reason=?,finished=? WHERE job_id=? AND name=?',
        )
        .run(status, reason ?? null, this.now(), job, name)
      this.options.statuses?.record(job)
    })
    this.unlock(job, name)
    this.release(job, name, `the stage ${status}`)
    this.placement.drop(job, name)
    this.forgetHeld(job, name)
    this.forgetSigning(job, name)
    this.options.master.change('job', job)
  }

  /** Stops a stage: a running one is asked to stop, a waiting one is cancelled at once. */
  private cancelStage(job: string, name: string): void {
    const row = this.stage(job, name)
    if (row == null) return
    if (
      row.status === 'queued' ||
      row.status === 'awaiting_approval' ||
      row.status === 'preparing'
    ) {
      this.finishStage(job, name, 'cancelled', 'The run was stopped')
      return
    }
    if (row.status !== 'running' || row.cancel === 1) return
    this.db
      .prepare('UPDATE job_stages SET cancel=1 WHERE job_id=? AND name=?')
      .run(job, name)
    const key = `${job}/${name}/${Number(row.attempt)}`
    const link =
      row.worker == null
        ? undefined
        : this.options.registry.link(String(row.worker))
    if (link == null) {
      // A disconnected worker learns of the cancel when it reconnects.
      return
    }
    void link.request('stage.cancel', { key }).catch(() => undefined)
  }

  /** Applies a worker's report for one stage attempt. */
  private stageDone(
    job: string,
    name: string,
    attempt: number,
    report: RunReport,
  ): void {
    const row = this.stage(job, name)
    if (
      row == null ||
      row.status !== 'running' ||
      Number(row.attempt) !== attempt
    )
      return
    const jobRow = this.job(job)!
    if (name === SETUP) {
      this.db
        .prepare(
          'UPDATE job_stages SET status=?,finished=?,reason=? WHERE job_id=? AND name=?',
        )
        .run(report.status, this.now(), report.reason ?? null, job, name)
      this.setupDone(jobRow, report)
      this.poke()
      return
    }
    // One that ended by itself before it was stopped keeps its result.
    if (
      row.reason === GAVE_WAY &&
      row.cancel === 1 &&
      jobRow.cancel !== 1 &&
      jobRow.status === 'running' &&
      ['cancelled', 'interrupted'].includes(report.status)
    ) {
      this.db
        .prepare(
          "UPDATE job_stages SET status='queued',worker=NULL,token=NULL,reason=NULL,cancel=0 WHERE job_id=? AND name=?",
        )
        .run(job, name)
      this.unlock(job, name)
      this.options.master.change('job', job)
      this.poke()
      return
    }
    const found = this.workflowOf(jobRow)
    const stage =
      found == null
        ? undefined
        : [...found.workflow.stages, ...found.workflow.post].find(
            (entry) => entry.name === name,
          )
    const retry = stage?.retry
    if (
      retry != null &&
      attempt < retry.attempts &&
      (retry.on as string[]).includes(report.status) &&
      row.cancel !== 1 &&
      jobRow.cancel !== 1
    ) {
      this.appendLog(
        job,
        name,
        `Attempt ${attempt} ended ${report.status}; retrying.\n`,
      )
      this.db
        .prepare(
          "UPDATE job_stages SET status='queued',worker=NULL,token=NULL,reason=NULL WHERE job_id=? AND name=?",
        )
        .run(job, name)
      this.unlock(job, name)
      this.poke()
      return
    }
    this.options.master.transaction(() => {
      this.db
        .prepare(
          'UPDATE job_stages SET status=?,finished=?,reason=?,output=? WHERE job_id=? AND name=?',
        )
        .run(
          report.status,
          this.now(),
          report.reason ?? null,
          report.value === undefined ? null : JSON.stringify(report.value),
          job,
          name,
        )
      this.options.statuses?.record(job)
    })
    if (report.exitCode != null)
      this.db
        .prepare('UPDATE jobs SET exit_code=? WHERE id=?')
        .run(report.exitCode, job)
    if (stage?.kind === 'script' && report.value !== undefined)
      this.db
        .prepare('UPDATE jobs SET result=? WHERE id=?')
        .run(JSON.stringify(report.value), job)
    this.unlock(job, name)
    // failFast: a failure cancels the run's other running stages; what needed it is skipped.
    if (
      failures.includes(report.status) &&
      stage?.failFast === true &&
      stage.post == null &&
      found != null
    )
      for (const other of found.workflow.stages)
        if (
          other.name !== name &&
          this.stage(job, other.name)?.status === 'running'
        )
          this.cancelStage(job, other.name)
    this.options.master.change('job', job)
    this.poke()
  }

  private finishJob(id: string, status: string, reason?: string): void {
    const job = this.job(id)
    if (job == null || terminalJob.includes(String(job.status))) return
    this.options.master.transaction(() => {
      this.db
        .prepare(
          'UPDATE jobs SET status=?,finished=?,reason=COALESCE(reason,?) WHERE id=?',
        )
        .run(status, this.now(), reason ?? null, id)
      this.db.prepare('DELETE FROM resource_locks WHERE job_id=?').run(id)
      this.release(id, undefined, `the run ${status}`)
      this.placement.drop(id)
      this.forgetHeld(id)
      this.forgetSigning(id)
      this.listings.delete(id)
      this.probes.delete(id)
      this.options.artifacts?.release(id)
      // A stage still running when its run fails (its pass threw) is asked
      // to stop; it keeps its slot until its worker reports.
      for (const row of this.stages(id))
        if (row.status === 'running' || row.status === 'preparing')
          this.cancelStage(id, String(row.name))
        else if (row.status === 'queued' || row.status === 'awaiting_approval')
          this.db
            .prepare(
              'UPDATE job_stages SET status=?,finished=? WHERE job_id=? AND name=?',
            )
            .run(
              row.name === SETUP ? 'cancelled' : 'skipped',
              this.now(),
              id,
              String(row.name),
            )
      if (status === 'succeeded' && job.trigger === 'push')
        this.options.jobs.succeeded(id)
      this.options.statuses?.record(id)
    })
    this.options.master.change('job', id)
    // A push that arrived while this run was busy builds now, not at the next poll.
    if (job.trigger === 'push')
      try {
        const project = this.project(job)
        if (this.options.pushes == null)
          this.options.jobs.pushedSince(project, String(job.branch))
        else void this.options.pushes.later(project, String(job.branch))
      } catch {
        // The project is gone.
      }
    for (const node of this.options.registry.list())
      void this.options.registry
        .link(node.fingerprint)
        ?.request('job.forget', { job: id })
        .catch(() => undefined)
    this.after(this.job(id)!)
  }

  // ── Triggers ──────────────────────────────────────────────────────────

  /** `after` triggers: workflows of the same project that follow this run's workflow for the same commit. */
  private after(job: Row): void {
    const found = this.workflowOf(job)
    if (found == null || job.commit_sha == null) return
    const project = this.project(job)
    for (const workflow of found.graph.workflows)
      for (const trigger of workflow.triggers)
        if (
          'after' in trigger &&
          trigger.after.workflow === job.workflow &&
          ((trigger.after.status ?? 'success') === 'completed' ||
            job.status === 'succeeded')
        ) {
          // A chain keeps the app ID of the run it follows where the next
          // workflow builds it or lists no app ID; otherwise the Masonfile
          // decides, as the check after setup would fail it.
          const listed = graphApps(found.graph, workflow.name)
          const keeps =
            job.app_id != null &&
            (listed.length === 0 ||
              listed.some(([entry]) => entry === String(job.app_id)))
          this.options.jobs.create(project, String(job.branch), 'after', {
            workflow: workflow.name,
            commit: String(job.commit_sha),
            ...(keeps ? { appId: String(job.app_id) } : {}),
          })
        }
  }

  /**
   * The newest recorded graph of each branch of a project that a run with no
   * app ID recorded, else its newest: a setup with `m.app` set may declare
   * other workflows and triggers, so one app ID's graph never stands for the
   * branch while an unscoped one is kept. The newest times per branch come
   * from one pass over `graphs_branch_app`, which holds every column they
   * read; each branch's key is then one `graphs_branch` seek, and a graph is
   * read and parsed the first time a newest row names it.
   */
  private branchGraphs(
    project: Project,
  ): Array<{ branch: string; commit: string; graph: Graph }> {
    const known = this.newest.get(project.id)
    const newest = new Map<string, Graph>()
    this.newest.set(project.id, newest)
    return this.db
      .prepare(
        'WITH b AS (SELECT branch, MAX(created) AS newest, MAX(CASE WHEN app_id IS NULL THEN created END) AS unscoped FROM graphs WHERE project_id=? GROUP BY branch) SELECT g.branch,g.commit_sha,g.key FROM b JOIN graphs g ON g.project_id=? AND g.branch=b.branch AND g.created=COALESCE(b.unscoped,b.newest) AND (b.unscoped IS NULL OR g.app_id IS NULL) GROUP BY g.branch',
      )
      .all(project.id, project.id)
      .map((row) => {
        const key = String(row.key)
        const graph = known?.get(key) ?? this.graph(key)!
        newest.set(key, graph)
        return {
          branch: String(row.branch),
          commit: String(row.commit_sha),
          graph,
        }
      })
  }

  /** `schedule` triggers: once per matching minute, on branches the rules allow. */
  schedules(at = this.now()): void {
    const minute = Math.floor(at / 60000) * 60000
    const timeZone = this.options.timeZone ?? masterTimeZone()
    const projects = this.options.projects.list()
    for (const id of this.newest.keys())
      if (!projects.some((project) => project.id === id && project.enabled))
        this.newest.delete(id)
    for (const project of projects) {
      if (!project.enabled) continue
      for (const { branch, graph } of this.branchGraphs(project)) {
        if (ruleFor(project.rules, branch) == null) continue
        for (const workflow of graph.workflows)
          for (const trigger of workflow.triggers) {
            if (!('schedule' in trigger)) continue
            const branches = trigger.branches ?? [project.defaultBranch]
            if (!branches.some((pattern) => matches(pattern, branch))) continue
            let cron
            try {
              cron = parseCron(trigger.schedule)
            } catch {
              continue
            }
            if (!cronMatches(cron, minute, timeZone)) continue
            const inserted = this.db
              .prepare(
                'INSERT OR IGNORE INTO schedule_fires(project_id,workflow,branch,at) VALUES(?,?,?,?)',
              )
              .run(project.id, workflow.name, branch, minute)
            if (Number(inserted.changes) === 1)
              this.options.jobs.create(project, branch, 'schedule', {
                workflow: workflow.name,
              })
          }
      }
    }
  }

  /** `deviceRegistered` triggers: the workflows on each project's default branch that declare it. */
  deviceRegistered(): JobView[] {
    const out: JobView[] = []
    for (const project of this.options.projects.list()) {
      if (!project.enabled) continue
      const latest = this.branchGraphs(project).find(
        (entry) => entry.branch === project.defaultBranch,
      )
      for (const workflow of latest?.graph.workflows ?? [])
        if (workflow.triggers.some((trigger) => 'deviceRegistered' in trigger))
          out.push(
            this.options.jobs.create(
              project,
              project.defaultBranch,
              'deviceRegistered',
              { workflow: workflow.name },
            ),
          )
    }
    this.poke()
    return out
  }

  // ── Actions ───────────────────────────────────────────────────────────

  /**
   * Requests a run of any workflow. Parameters are checked against the
   * newest graph of that branch before anything runs; a bad one is refused.
   */
  async request(
    actor: Actor,
    input: {
      project: string
      branch?: string
      workflow?: string
      params?: unknown
      commit?: string
      /** The app ID the Masonfile builds, as `m.app`: one the project lists. */
      appId?: string
    },
  ): Promise<JobView> {
    allowRole(actor, 'runs.request')
    const project = this.options.projects.resolve(input.project)
    if (project == null || !project.enabled)
      throw new RunRefused('Unknown or disabled project')
    const branch = input.branch ?? project.defaultBranch
    if (ruleFor(project.rules, branch) == null)
      throw new RunRefused(`No branch rule of ${project.slug} allows ${branch}`)
    if (input.commit != null && !/^[0-9a-f]{40}$/.test(input.commit))
      throw new RunRefused('Invalid commit')
    if (
      input.appId != null &&
      !project.apps.some((app) => app.bundleId === input.appId)
    )
      throw new RunRefused(`${input.appId} is not an app ID of ${project.slug}`)
    if (
      input.params != null &&
      (typeof input.params !== 'object' || Array.isArray(input.params))
    )
      throw new ParamsError('Parameters must be an object')
    const workflowName = input.workflow ?? 'build'
    // The run is pinned to the branch head now, so its parameters can be
    // checked against that commit's Masonfile when a setup already recorded it.
    let commit: string | undefined
    try {
      commit = await this.options.mirrors.ensure(
        project.slug,
        project.repository,
        input.commit != null ? { commit: input.commit } : { branch },
      )
    } catch (error) {
      throw new RunRefused((error as Error).message)
    }
    // Only a setup with the same app ID (or none) declares the parameters
    // this run's setup will check: with `m.app` set it may declare others.
    const known = this.db
      .prepare(
        'SELECT g.graph FROM graphs g WHERE g.project_id=? AND g.commit_sha=? AND g.workflow=? AND g.app_id IS ? ORDER BY g.branch=? DESC, g.created DESC LIMIT 1',
      )
      .get(project.id, commit!, workflowName, input.appId ?? null, branch)
    const workflow =
      known == null
        ? undefined
        : (JSON.parse(String(known.graph)) as Graph).workflows.find(
            (entry) => entry.name === workflowName,
          )
    let params = (input.params ?? {}) as Record<string, unknown>
    if (workflow != null) params = validateParams(workflow.params, params)
    const job = this.options.jobs.create(project, branch, 'request', {
      workflow: workflowName,
      params,
      actor,
      commit: commit!,
      ...(input.appId == null ? {} : { appId: input.appId }),
    })
    this.poke()
    return job
  }

  cancel(id: string, reason = 'Cancelled'): boolean {
    const job = this.job(id)
    if (job == null || terminalJob.includes(String(job.status))) return false
    this.db
      .prepare('UPDATE jobs SET cancel=1,reason=COALESCE(reason,?) WHERE id=?')
      .run(reason, id)
    // Post stages still run after a cancel (`aborted`, `always`).
    const post = new Set(
      this.workflowOf(job)?.workflow.post.map((stage) => stage.name) ?? [],
    )
    for (const row of this.stages(id))
      if (!post.has(String(row.name))) this.cancelStage(id, String(row.name))
    this.poke()
    return true
  }

  /** Approves or rejects a waiting approval. */
  approve(
    actor: Actor,
    id: string,
    name: string,
    decision: { approve: boolean; params?: unknown },
  ): void {
    const job = this.job(id)
    const row = job == null ? undefined : this.stage(id, name)
    if (job == null || row == null || row.status !== 'awaiting_approval')
      throw new RunRefused('No approval is waiting there')
    const stage = this.workflowOf(job)?.workflow.stages.find(
      (entry) => entry.name === name,
    )
    const allowed = stage?.approval?.roles ?? ['admin', 'manager']
    if (
      !allowed.some((role: Role) => actor.role === role) &&
      actor.role !== 'admin'
    )
      throw new Forbidden(
        `Only ${allowed.join(' or ')} may decide this approval`,
      )
    if (!decision.approve) {
      this.finishStage(id, name, 'cancelled', `Rejected by ${actor.label}`)
      this.cancel(id, `Approval ${name} rejected by ${actor.label}`)
      return
    }
    const params = validateParams(
      stage?.approval?.params ?? {},
      decision.params ?? {},
    )
    this.options.master.transaction(() => {
      this.db
        .prepare(
          "UPDATE job_stages SET status='succeeded',finished=?,output=?,approval=? WHERE job_id=? AND name=?",
        )
        .run(
          this.now(),
          JSON.stringify({ approver: actor.label, params }),
          JSON.stringify({ approver: actor.label, params, at: this.now() }),
          id,
          name,
        )
      this.options.statuses?.record(id)
    })
    this.options.master.change('job', id)
    this.poke()
  }

  /** A new run that reuses every stage not depending on `from`, and reruns `from` and its dependents. */
  restart(actor: Actor, id: string, from: string): JobView {
    allowRole(actor, 'runs.request')
    const job = this.job(id)
    if (job == null) throw new RunRefused('No such run')
    if (!terminalJob.includes(String(job.status)))
      throw new RunRefused('The run has not finished')
    const found = this.workflowOf(job)
    if (found == null) throw new RunRefused('The run’s graph is no longer kept')
    const { workflow } = found
    if (!workflow.stages.some((stage) => stage.name === from))
      throw new RunRefused(`The run has no stage ${from}`)
    const rerun = new Set([from])
    for (let grown = true; grown; ) {
      grown = false
      for (const stage of workflow.stages)
        if (
          !rerun.has(stage.name) &&
          stage.needs.some((need) => rerun.has(need))
        ) {
          rerun.add(stage.name)
          grown = true
        }
    }
    const reused = workflow.stages
      .filter((stage) => !rerun.has(stage.name))
      .map((stage) => stage.name)
    if (!this.options.stashes.kept(id, reused))
      throw new RunRefused(
        'The stashes of the stages it would reuse have expired',
      )
    const project = this.project(job)
    const created = this.options.jobs.create(
      project,
      String(job.branch),
      'restart',
      {
        workflow: String(job.workflow),
        commit: String(job.commit_sha),
        params: this.params(job),
        actor,
        restartOf: id,
        restartFrom: from,
        graphKey: String(job.graph_key),
        ...(job.app_id == null ? {} : { appId: String(job.app_id) }),
      },
    )
    const original = new Map(
      this.stages(id).map((row) => [String(row.name), row]),
    )
    this.options.master.transaction(() => {
      ;[...workflow.stages, ...workflow.post].forEach((stage, position) => {
        const old = original.get(stage.name)
        const reuse =
          reused.includes(stage.name) &&
          old != null &&
          isTerminal(old.status as StageState)
        this.db
          .prepare(
            'INSERT INTO job_stages(job_id,name,position,kind,status,attempt,worker,started,finished,output,reason,reused) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            created.id,
            stage.name,
            position,
            stage.kind,
            reuse ? String(old.status) : 'queued',
            reuse ? Number(old.attempt) : 0,
            reuse ? ((old.worker as string | null) ?? null) : null,
            reuse ? ((old.started as number | null) ?? null) : null,
            reuse ? ((old.finished as number | null) ?? null) : null,
            reuse ? ((old.output as string | null) ?? null) : null,
            reuse ? ((old.reason as string | null) ?? null) : null,
            reuse ? 1 : 0,
          )
        if (reuse) {
          const file = this.logFile(id, stage.name)
          if (existsSync(file))
            this.appendLog(created.id, stage.name, readFileSync(file, 'utf8'))
        }
      })
    })
    this.options.stashes.share(id, created.id, reused)
    this.poke()
    return created
  }

  // ── Views ─────────────────────────────────────────────────────────────

  stageViews(id: string): StageView[] {
    const job = this.job(id)
    if (job == null) return []
    const found = this.workflowOf(job)
    const byName = new Map(
      [...(found?.workflow.stages ?? []), ...(found?.workflow.post ?? [])].map(
        (stage) => [stage.name, stage],
      ),
    )
    return this.stages(id).map((row) => {
      const stage = byName.get(String(row.name))
      const fingerprint = row.worker == null ? undefined : String(row.worker)
      const node =
        fingerprint == null ? undefined : this.options.registry.get(fingerprint)
      const status = String(row.status)
      return {
        name: String(row.name),
        kind: String(row.kind),
        status,
        display:
          status === 'running' && row.disconnected === 1
            ? 'running (disconnected)'
            : status.replace('_', ' '),
        attempt: Number(row.attempt),
        ...(fingerprint == null ? {} : { worker: fingerprint }),
        ...(node == null ? {} : { workerName: node.name }),
        ...(row.started == null ? {} : { started: Number(row.started) }),
        ...(row.finished == null ? {} : { finished: Number(row.finished) }),
        ...(row.reason == null ? {} : { reason: String(row.reason) }),
        ...(row.output == null
          ? {}
          : { output: JSON.parse(String(row.output)) as Json }),
        reused: row.reused === 1,
        ...(stage?.group == null ? {} : { group: stage.group }),
        ...(stage?.approval == null
          ? {}
          : {
              approval: {
                ...stage.approval,
                ...(row.approval == null
                  ? {}
                  : { decision: JSON.parse(String(row.approval)) as unknown }),
              },
            }),
        steps: this.db
          .prepare(
            'SELECT * FROM job_steps WHERE job_id=? AND stage=? ORDER BY attempt,id',
          )
          .all(id, String(row.name))
          .map((step) => ({
            id: Number(step.id),
            attempt: Number(step.attempt),
            kind: String(step.kind),
            title: String(step.title),
            status: String(step.status),
            ...(step.ms == null ? {} : { ms: Number(step.ms) }),
          })),
      }
    })
  }

  /** A pool machine's event, for the stages and setup waiting on its pool. */
  poolEvent(event: PoolEvent): void {
    this.placement.event(event)
  }

  /** Hears each append to a stage's log, as it is written. */
  readonly logged = new Set<(job: string, stage: string) => void>()

  logFile(job: string, stage: string): string {
    return path.join(this.options.logs, job, `${encodeURIComponent(stage)}.log`)
  }

  /** How long a stage's log is, in bytes. */
  logSize(job: string, stage: string): number {
    return (
      statSync(this.logFile(job, stage), { throwIfNoEntry: false })?.size ?? 0
    )
  }

  private appendLog(job: string, stage: string, text: string): void {
    const file = this.logFile(job, stage)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, text, { mode: 0o600 })
    for (const listener of this.logged) listener(job, stage)
  }

  /** Every stage log of a job, setup first, each under a header. */
  /** The run's stage logs that exist, in the order its whole log joins them. */
  logFiles(job: string): string[] {
    return this.stages(job)
      .map((row) => this.logFile(job, String(row.name)))
      .filter((file) => existsSync(file))
  }

  logs(job: string): string | undefined {
    if (this.job(job) == null) return undefined
    return this.stages(job)
      .map((row) => {
        const file = this.logFile(job, String(row.name))
        return existsSync(file) ? readFileSync(file, 'utf8') : ''
      })
      .filter((text) => text !== '')
      .join('\n')
  }

  /** Removes a run and everything kept for it. */
  removeRun(id: string): void {
    this.options.stashes.remove(id)
    rmSync(path.join(this.options.logs, id), { recursive: true, force: true })
    this.db.prepare('DELETE FROM jobs WHERE id=?').run(id)
    this.options.master.change('job', id)
  }

  // ── The worker's link ─────────────────────────────────────────────────

  /** Checks a worker call: the key names a stage attempt this worker runs, with its token. */
  private authorize(
    params: unknown,
    link: Link,
    running = true,
  ): { job: Row; row: Row; name: string; attempt: number; project: Project } {
    const { key, token } = (params ?? {}) as { key?: unknown; token?: unknown }
    if (typeof key !== 'string' || typeof token !== 'string')
      throw new LinkError('Missing stage key', 'not_allowed')
    const parts = key.split('/')
    const attempt = Number(parts.pop())
    const [jobId, ...rest] = parts
    const name = rest.join('/')
    const row = this.stage(jobId!, name)
    const job = row == null ? undefined : this.job(jobId!)
    const expected = row?.token == null ? '' : String(row.token)
    if (
      row == null ||
      job == null ||
      Number(row.attempt) !== attempt ||
      expected.length !== token.length ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(token)) ||
      row.worker !== link.peer?.fingerprint ||
      (running && row.status !== 'running')
    )
      throw new LinkError(
        'That stage is not assigned to this worker',
        'not_allowed',
      )
    return { job, row, name, attempt, project: this.project(job) }
  }

  /** A signing stage's Apple context: its graph stage, team, app and platform. */
  private appleStage(
    job: Row,
    name: string,
    project: Project,
  ): {
    stage: GraphStage
    signing: Pick<
      StageSigning,
      'team' | 'app' | 'platform' | 'bundleIds' | 'distribution'
    >
    service: AppleService
  } {
    const service = this.options.apple?.service
    const graphStage = this.workflowOf(job)?.workflow.stages.find(
      (entry) => entry.name === name,
    )
    if (service == null || graphStage?.apple == null)
      throw new LinkError('This stage declared no Apple signing', 'failed')
    const stage = withSigningLabel(graphStage, project)
    const appId =
      stage.apple!.app ??
      project.apps.find((app) => app.apple != null)?.bundleId
    const app = project.apps.find((entry) => entry.bundleId === appId)
    if (app?.apple == null)
      throw new LinkError(
        `The app ID ${String(appId)} has no Apple team`,
        'failed',
      )
    const distribution = stage.apple!.distribution
    return {
      stage,
      service,
      signing: {
        team: app.apple.team,
        app: app.bundleId,
        bundleIds: stage.apple!.bundleIds ?? app.apple.bundleIds,
        distribution,
        platform: signingPlatform(
          app.platforms,
          distribution,
          stage.apple!.platform,
        ),
      },
    }
  }

  /** Apple's refusals reach the stage as link failures with Apple's explanation. */
  private async appleCall<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body()
    } catch (error) {
      if (error instanceof LinkError) throw error
      throw new LinkError((error as Error).message, 'failed')
    }
  }

  private allowedRepository(project: Project, repository: unknown): string {
    const wanted = String(repository).toLowerCase()
    const normalize = (value: string): string =>
      value
        .toLowerCase()
        .replace(/^git@github\.com:/, 'https://github.com/')
        .replace(/(\.git)?$/, '.git')
    const found = [project.repository, ...project.repositories].find(
      (entry) => normalize(entry) === normalize(wanted),
    )
    if (found == null)
      throw new LinkError(
        'That repository is not one this project lists',
        'not_allowed',
      )
    return found
  }

  private relayProcess(
    child: ReturnType<Mirrors['uploadPack']>,
    stream: Stream,
  ): void {
    stream.on('data', (chunk: Buffer) => child.stdin!.write(chunk))
    stream.on('end', () => child.stdin!.end())
    stream.on('abort', () => child.kill())
    child.stdin!.on('error', () => undefined)
    // Writes wait for credit; the stream ends only after the last one is sent.
    let writing = Promise.resolve()
    child.stdout!.on('data', (chunk: Buffer) => {
      child.stdout!.pause()
      writing = writing
        .then(async () => {
          await stream.write(chunk)
        })
        .then(
          () => {
            child.stdout!.resume()
          },
          () => {
            child.kill()
          },
        )
    })
    child.stdout!.on('end', () => {
      void writing.then(() => {
        stream.end()
      })
    })
  }

  /**
   * Relays a stage's artifact request to the host over the master's own
   * link to it, so a node never reaches the host: the node's stream and the
   * host's are joined both ways. The host answers as its HTTP route would,
   * with a JSON header line and the body. A request the master refuses
   * (an unknown ticket, a publication its reservation does not allow, no
   * host) is answered the same way, so the stage tells it from a dropped
   * link, which it retries.
   */
  private relayArtifact(
    kind: 'publish' | 'save' | 'download',
    stream: Stream,
    params: unknown,
    link: Link,
  ): void {
    const answer = (status: number, error: string): void => {
      void stream
        .write(
          Buffer.from(
            `${JSON.stringify({ status, headers: {} })}\n${JSON.stringify({ error })}`,
          ),
        )
        .then(() => stream.end())
        .catch(() => undefined)
    }
    let request: {
      method: 'GET' | 'POST'
      path: string
      headers: Record<string, string>
      query?: Record<string, string>
    }
    try {
      const { job, name, attempt } = this.authorize(params, link)
      const fields = (params ?? {}) as Record<string, unknown>
      const text = (key: string): string | undefined =>
        typeof fields[key] === 'string' ? fields[key] : undefined
      if (kind === 'publish') {
        const artifacts = this.options.artifacts
        if (artifacts == null) throw new Error('Publication is unavailable')
        const grant = artifacts.grant(
          { job: String(job.id), stage: name, attempt },
          params as Parameters<Artifacts['grant']>[1],
        )
        const changelog = text('changelog')
        request = {
          method: 'POST',
          path: `/api/artifacts/${encodeURIComponent(grant.reservation)}`,
          headers: {
            authorization: `Bearer ${grant.grant}`,
            ...(changelog == null
              ? {}
              : {
                  'x-mason-changelog': encodeURIComponent(
                    changelog.slice(0, 60_000),
                  ),
                }),
          },
        }
      } else if (kind === 'save') {
        const artifact = text('name')
        const token = text('uploadToken')
        if (artifact == null || token == null)
          throw new Error('An artifact needs its name and the stage’s token')
        const entry = text('entry')
        const visibleTo = text('visibleTo')
        request = {
          method: 'POST',
          path: `/api/runs/${encodeURIComponent(String(job.id))}/artifacts/${encodeURIComponent(artifact)}`,
          headers: {
            'x-mason-token': token,
            'x-mason-kind': text('kind') ?? 'file',
            ...(entry == null ? {} : { 'x-mason-entry': entry }),
            ...(visibleTo == null ? {} : { 'x-mason-visible-to': visibleTo }),
          },
        }
      } else {
        const grant = text('grant')
        if (grant == null) throw new Error('A download needs its grant')
        // A worker continuing after its link dropped asks for the rest; a host
        // that predates offsets answers the whole object with 200.
        const offset = fields.offset
        request = {
          method: 'GET',
          path: '/api/artifacts/download',
          headers: {},
          query: {
            grant,
            ...(Number.isSafeInteger(offset) && Number(offset) > 0
              ? { offset: String(offset) }
              : {}),
          },
        }
      }
    } catch (error) {
      answer(400, (error as Error).message)
      return
    }
    let host: Stream
    try {
      if (this.options.toHost == null) throw new Error('No host is configured')
      host = this.options.toHost('artifacts.request', request)
    } catch (error) {
      answer(503, (error as Error).message)
      return
    }
    void bridge(stream, host).catch(() => undefined)
  }

  /** Methods the master accepts from workers. */
  methods(): MethodTable {
    return {
      requests: {
        'stage.report': (params, link): { acked: number } => {
          const { job, row, name, attempt } = this.authorize(
            params,
            link,
            false,
          )
          const records = ((params as { records?: unknown }).records ??
            []) as Array<{ seq: number; kind: string; data: string }>
          let acked = Number(row.log_seq)
          const id = String(job.id)
          for (const record of records) {
            if (!Number.isSafeInteger(record.seq) || record.seq <= acked)
              continue
            if (record.seq !== acked + 1) break
            if (record.kind === 'log')
              this.appendLog(id, name, String(record.data))
            else if (record.kind === 'publication') {
              const staged = JSON.parse(String(record.data)) as {
                reservation: string
                app: string
                platform: string
                variant?: string
                digest?: string
              }
              this.options.artifacts?.markStaged(
                id,
                staged.reservation,
                staged.variant,
                staged.digest,
              )
              this.appendLog(
                id,
                name,
                `Staged ${staged.app} for ${staged.platform} while the master was away; the host confirms it on reconnect\n`,
              )
            } else if (record.kind === 'tests')
              this.options.artifacts?.tests(
                { job: id, stage: name, attempt },
                JSON.parse(String(record.data)),
              )
            else if (record.kind === 'describe')
              this.db
                .prepare('UPDATE jobs SET description=? WHERE id=?')
                .run(String(record.data).slice(0, 200), id)
            else if (record.kind === 'step') {
              const step = JSON.parse(String(record.data)) as {
                id: number
                kind: string
                title: string
                status: string
                ms?: number
                parent?: number
              }
              // The step's lines are those its stage log gains while it runs.
              const offset = this.logSize(id, name)
              const done = String(step.status) !== 'running'
              this.db
                .prepare(
                  'INSERT INTO job_steps(job_id,stage,attempt,id,kind,title,status,ms,at,log_start,log_end,parent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,attempt,id) DO UPDATE SET status=excluded.status,ms=excluded.ms,log_end=excluded.log_end',
                )
                .run(
                  id,
                  name,
                  attempt,
                  step.id,
                  String(step.kind).slice(0, 40),
                  String(step.title).slice(0, 500),
                  String(step.status),
                  step.ms ?? null,
                  this.now(),
                  offset,
                  done ? offset : null,
                  Number.isSafeInteger(step.parent) && Number(step.parent) > 0
                    ? Number(step.parent)
                    : null,
                )
            }
            acked = record.seq
          }
          this.db
            .prepare(
              'UPDATE job_stages SET log_seq=?,disconnected=0 WHERE job_id=? AND name=?',
            )
            .run(acked, id, name)
          this.options.master.change('job', id)
          return { acked }
        },
        'stage.result': (params, link): null => {
          let authorized
          try {
            authorized = this.authorize(params, link, false)
          } catch {
            // A result for an attempt the master already settled is acknowledged and dropped.
            return null
          }
          this.stageDone(
            String(authorized.job.id),
            authorized.name,
            authorized.attempt,
            (params as { report: RunReport }).report,
          )
          return null
        },
        'run.output': async (
          params,
          link,
        ): Promise<{ value?: Json; pending?: true }> => {
          const { job } = this.authorize(params, link)
          const stage = String((params as { stage?: unknown }).stage)
          const id = String(job.id)
          if (this.stage(id, stage) == null || stage === SETUP)
            throw new LinkError(`Unknown stage ${stage}`, 'failed')
          const deadline = Date.now() + 45_000
          for (;;) {
            const row = this.stage(id, stage)!
            if (isTerminal(row.status as StageState))
              return {
                value:
                  row.output == null
                    ? null
                    : (JSON.parse(String(row.output)) as Json),
              }
            if (Date.now() > deadline) return { pending: true }
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
        },
        /** A stash's size and digest, so a worker can resume it after a dropped link and check it. */
        'stash.stat': async (
          params,
          link,
        ): Promise<{ size: number; sha256: string }> => {
          const { job } = this.authorize(params, link)
          const held = await this.options.stashes.stat(
            String(job.id),
            (params as { name?: unknown }).name,
          )
          if (held == null)
            throw new LinkError('No such stash in this run', 'failed')
          return held
        },
        /**
         * The Masonfile at the run's commit, for a stage with no checkout:
         * the node runs it without fetching the repository.
         */
        'stage.masonfile': async (
          params,
          link,
        ): Promise<{ path: string; text: string }> => {
          const { job, project } = this.authorize(params, link)
          const commit = String(job.commit_sha)
          for (const file of project.entrypoint == null
            ? ['Masonfile.ts', 'Masonfile.js']
            : [project.entrypoint]) {
            const text = await this.options.mirrors.show(
              project.slug,
              project.repository,
              commit,
              file,
            )
            if (text != null) return { path: file, text }
          }
          throw new LinkError(
            `The commit ${commit.slice(0, 12)} has no Masonfile`,
            'failed',
          )
        },
        /** A grant for one publication into the stage's reservation. */
        'artifacts.grant': (params, link): unknown => {
          const { job, name, attempt } = this.authorize(params, link)
          const artifacts = this.options.artifacts
          if (artifacts == null)
            throw new LinkError('Publication is unavailable', 'failed')
          try {
            return artifacts.grant(
              { job: String(job.id), stage: name, attempt },
              params as Parameters<Artifacts['grant']>[1],
            )
          } catch (error) {
            throw new LinkError((error as Error).message, 'failed')
          }
        },
        /**
         * An archive's entitlements: capabilities they need are added, and
         * the stage's profiles made again when any was. A key Mason does not
         * know, or a capability Apple will not enable, fails only when
         * signing `failed` for a missing capability; `before` the archive
         * signs, and after a build that signed, it is a warning in the
         * stage's log.
         */
        'apple.entitlements': async (params, link): Promise<unknown> => {
          const { job, name, project } = this.authorize(params, link)
          const { stage, signing, service } = this.appleStage(
            job,
            name,
            project,
          )
          const entitlements = ((params as { entitlements?: unknown })
            .entitlements ?? {}) as Record<string, Record<string, unknown>>
          const failed = (params as { failed?: unknown }).failed === true
          const before = (params as { before?: unknown }).before === true
          return await this.appleCall(async () => {
            const warn = (bundleId: string, message: string): void => {
              this.appendLog(
                String(job.id),
                name,
                `Apple signing: ${bundleId}: ${message}; ${before ? 'the archive goes ahead with its profile as it is' : 'it was signed as its profile allows'}\n`,
              )
            }
            let changed = false
            for (const [bundleId, values] of Object.entries(entitlements)) {
              if (!signing.bundleIds.includes(bundleId)) continue
              const synced = service.profiles.syncCapabilities(
                signing.team,
                bundleId,
                values,
                {
                  platform: signing.platform,
                  distribution: signing.distribution,
                  ...(failed
                    ? {}
                    : {
                        warn: (message: string): void => {
                          warn(bundleId, message)
                        },
                      }),
                },
              )
              // Before the archive, and after a build that signed, what
              // cannot be enabled is only logged; it fails a build only
              // when signing failed on it.
              changed =
                (failed
                  ? await synced
                  : await synced.catch((error: unknown) => {
                      warn(bundleId, (error as Error).message)
                      return false
                    })) || changed
            }
            if (!changed) return { changed: false }
            const again = await this.options.apple!.signing(project, stage)
            this.appendLog(
              String(job.id),
              name,
              `Apple signing: capabilities added from the ${before ? 'project’s' : 'archive’s'} entitlements; profiles made again\n`,
            )
            return { changed: true, profiles: again.profiles }
          })
        },
        /** `ctx.apple.testflight`: the build upload and Apple's pre-signed upload operations. */
        'apple.testflight.start': async (params, link): Promise<unknown> => {
          const { job, name, project } = this.authorize(params, link)
          const { signing, service } = this.appleStage(job, name, project)
          const input = params as {
            fileName?: unknown
            fileSize?: unknown
            version?: unknown
            buildNumber?: unknown
            options?: unknown
          }
          if (
            typeof input.fileName !== 'string' ||
            !Number.isSafeInteger(input.fileSize) ||
            typeof input.version !== 'string' ||
            typeof input.buildNumber !== 'string'
          )
            throw new LinkError(
              'A TestFlight upload needs the file, its size, version and build number',
              'failed',
            )
          return await this.appleCall(
            async () =>
              await service.testflight.start({
                job: String(job.id),
                stage: name,
                team: signing.team,
                bundleId: signing.app,
                platform: signing.platform,
                fileName: input.fileName as string,
                fileSize: input.fileSize as number,
                version: input.version as string,
                buildNumber: input.buildNumber as string,
                options: (input.options ?? {}) as Parameters<
                  AppleService['testflight']['start']
                >[0]['options'],
              }),
          )
        },
        'apple.testflight.complete': async (params, link): Promise<unknown> => {
          const { job } = this.authorize(params, link, false)
          const service = this.options.apple?.service
          if (service == null)
            throw new LinkError('Apple signing is unavailable', 'failed')
          return await this.appleCall(
            async () =>
              await service.testflight.complete(
                String((params as { id?: unknown }).id),
                String(job.id),
              ),
          )
        },
        'apple.testflight.status': async (params, link): Promise<unknown> => {
          const { job } = this.authorize(params, link, false)
          const service = this.options.apple?.service
          if (service == null)
            throw new LinkError('Apple signing is unavailable', 'failed')
          return await this.appleCall(
            async () =>
              await service.testflight.status(
                String((params as { id?: unknown }).id),
                String(job.id),
              ),
          )
        },
        /** `ctx.apple.notarize`: a notary submission and its single-submission upload credentials. */
        'apple.notary.start': async (params, link): Promise<unknown> => {
          const { job, name, project } = this.authorize(params, link)
          const { signing, service } = this.appleStage(job, name, project)
          const input = params as { name?: unknown; sha256?: unknown }
          return await this.appleCall(
            async () =>
              await service.notary.start({
                job: String(job.id),
                stage: name,
                team: signing.team,
                name: String(input.name ?? ''),
                sha256: String(input.sha256 ?? ''),
              }),
          )
        },
        'apple.notary.status': async (params, link): Promise<unknown> => {
          const { job } = this.authorize(params, link, false)
          const service = this.options.apple?.service
          if (service == null)
            throw new LinkError('Apple signing is unavailable', 'failed')
          return await this.appleCall(
            async () =>
              await service.notary.status(
                String((params as { id?: unknown }).id),
                String(job.id),
              ),
          )
        },
        /** `ctx.artifacts.fetch`: the matching run's artifact and a download grant, within the project. */
        'artifacts.query': (params, link): unknown => {
          const { project } = this.authorize(params, link)
          const artifacts = this.options.artifacts
          if (artifacts == null)
            throw new LinkError('Artifacts are unavailable', 'failed')
          try {
            return artifacts.query(
              project.id,
              (params as { query?: Record<string, unknown> }).query ?? {},
            )
          } catch (error) {
            throw new LinkError((error as Error).message, 'failed')
          }
        },
        /** `ctx.tests`: the stage's parsed results. */
        'artifacts.tests': (params, link): null => {
          const { job, name, attempt } = this.authorize(params, link)
          this.options.artifacts?.tests(
            { job: String(job.id), stage: name, attempt },
            (params as { summary?: unknown }).summary,
          )
          return null
        },
        'git.prepare': async (
          params,
          link,
        ): Promise<{ commit: string | undefined }> => {
          const { project } = this.authorize(params, link)
          const repository = this.allowedRepository(
            project,
            (params as { repository?: unknown }).repository,
          )
          const ref = (params as { ref?: unknown }).ref
          const commit = await this.options.mirrors.ensure(
            project.slug,
            repository,
            typeof ref === 'string' && /^[0-9a-f]{40}$/.test(ref)
              ? { commit: ref }
              : {
                  branch: typeof ref === 'string' ? ref : project.defaultBranch,
                },
          )
          return { commit }
        },
        'git.tag': async (params, link): Promise<null> => {
          const { project, job } = this.authorize(params, link)
          if (!project.tagPushes)
            throw new LinkError(
              'This project does not allow tag pushes',
              'not_allowed',
            )
          const { name, message } = params as {
            name?: unknown
            message?: unknown
          }
          await this.options.mirrors.pushTag(
            project.slug,
            project.repository,
            String(name),
            String(job.commit_sha),
            typeof message === 'string' ? message : undefined,
          )
          return null
        },
      },
      streams: {
        /** `ctx.publish`: the file, relayed to the host under the master's grant. */
        'artifacts.publish': (stream, params, link): void => {
          this.relayArtifact('publish', stream, params, link)
        },
        /** `ctx.artifacts.save`: the archive, relayed to the host with the stage's token. */
        'artifacts.save': (stream, params, link): void => {
          this.relayArtifact('save', stream, params, link)
        },
        /** `ctx.artifacts.fetch`: the granted object, relayed from the host. */
        'artifacts.download': (stream, params, link): void => {
          this.relayArtifact('download', stream, params, link)
        },
        'git.upload-pack': async (stream, params, link): Promise<void> => {
          try {
            const { project } = this.authorize(params, link)
            const { service, protocol } = params as {
              service?: unknown
              protocol?: unknown
            }
            if (service !== 'git-upload-pack')
              throw new LinkError(
                'Only git-upload-pack is served',
                'not_allowed',
              )
            const repository = this.allowedRepository(
              project,
              (params as { repository?: unknown }).repository,
            )
            if (!existsSync(this.options.mirrors.dir(project.slug, repository)))
              await this.options.mirrors.ensure(project.slug, repository)
            this.relayProcess(
              this.options.mirrors.uploadPack(
                project.slug,
                repository,
                typeof protocol === 'string' ? protocol : undefined,
              ),
              stream,
            )
          } catch (error) {
            stream.abort((error as Error).message)
          }
        },
        'git.lfs': async (stream, params, link): Promise<void> => {
          try {
            const { project } = this.authorize(params, link)
            const { oid, size } = params as { oid?: unknown; size?: unknown }
            const repository = this.allowedRepository(
              project,
              (params as { repository?: unknown }).repository,
            )
            const body = await this.options.mirrors.lfsObject(
              repository,
              String(oid),
              Number(size),
            )
            for await (const chunk of body) await stream.write(chunk as Buffer)
            stream.end()
          } catch (error) {
            stream.abort((error as Error).message)
          }
        },
        'stash.put': async (stream, params, link): Promise<void> => {
          try {
            const { job, name } = this.authorize(params, link)
            await this.options.stashes.put(
              String(job.id),
              name,
              (params as { name?: unknown }).name,
              stream,
            )
            stream.end()
          } catch (error) {
            stream.abort((error as Error).message)
          }
        },
        'stash.get': async (stream, params, link): Promise<void> => {
          try {
            const { job } = this.authorize(params, link)
            const { name, offset } = params as {
              name?: unknown
              offset?: unknown
            }
            // A worker continuing after its link dropped names where it got to.
            const file = this.options.stashes.open(
              String(job.id),
              name,
              offset == null ? 0 : Number(offset),
            )
            if (file == null) throw new Error('No such stash in this run')
            for await (const chunk of file) await stream.write(chunk as Buffer)
            stream.end()
          } catch (error) {
            stream.abort((error as Error).message)
          }
        },
      },
    }
  }

  /** Whether the actor may see logs: developers and above. */
}

export { GraphError, ParamsError }
