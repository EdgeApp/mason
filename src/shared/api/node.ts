import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/** `GET /api/v2/node`, both nodes, no session: which node the app runs on. */
export const NODE_PATH = '/api/v2/node'

/** Whether the node serves normally, waits for its master (a host), or is in maintenance (a host past its offline grace window). */
export type NodeState = 'ok' | 'waitingForMaster' | 'maintenance'

/** A sign-in method a node offers besides the password. */
export interface SignInProvider {
  id: string
  name: string
}

/** What the web app needs before anyone signs in. */
export interface NodeInfo {
  role: 'master' | 'host'
  /** The Mason version the node runs. */
  version: string
  /** The master's public origin, once the `master` setting names one. */
  masterOrigin?: string
  /** The host's public origin, once the `host` setting names one. */
  hostOrigin?: string
  /** A master with no account yet: the app shows first-run setup. */
  setupNeeded: boolean
  signIn: { password: boolean; providers: SignInProvider[] }
  state: NodeState
  /** The node runs with `--test-endpoints`; the app shows a banner. */
  testEndpoints: boolean
  /** The GitHub repository and version of the release this node runs. */
  release?: { repository: string; version: string }
  /**
   * The oldest `mason` CLI this node accepts: `0.0.0`, any version (`src/shared/cliVersion.ts`).
   * A node of Mason 2.13 or earlier names a later one; a node before P2 names none.
   */
  cli?: { oldest: string }
  /** The node's device engine (`mason-engine`), when it runs one; a node before P3 names none. */
  engine?: NodeEngineInfo
}

/** A node's device engine in `NodeInfo`. */
export interface NodeEngineInfo {
  state:
    | 'starting'
    | 'running'
    | 'restarting'
    | 'failed'
    | 'missing'
    | 'stopped'
  /** Starts after the first, in total since masond started: never reset. */
  restarts: number
  /** The engine's version, once read. */
  version?: string
}

export const asNodeEngineInfo = asObject<NodeEngineInfo>({
  state: asValue(
    'starting',
    'running',
    'restarting',
    'failed',
    'missing',
    'stopped',
  ),
  restarts: asNumber,
  version: asOptional(asString),
})

export const asSignInProvider = asObject<SignInProvider>({
  id: asString,
  name: asString,
})

export const asNodeInfo = asObject<NodeInfo>({
  role: asValue('master', 'host'),
  version: asString,
  masterOrigin: asOptional(asString),
  hostOrigin: asOptional(asString),
  setupNeeded: asBoolean,
  signIn: asObject({
    password: asBoolean,
    providers: asArray(asSignInProvider),
  }),
  state: asValue('ok', 'waitingForMaster', 'maintenance'),
  testEndpoints: asBoolean,
  release: asOptional(asObject({ repository: asString, version: asString })),
  cli: asOptional(asObject({ oldest: asString })),
  engine: asOptional(asNodeEngineInfo),
})

/**
 * A worker's `GET /api/v2/node` on its own listener (`masond worker
 * --port`, 9320 by default), the one route it answers anonymously. Behind
 * a device ticket's session or a key it serves its own page (the web app
 * with `workerProfile`), `/api/v2/test-devices` and the page's reads.
 */
export interface WorkerNodeInfo {
  role: 'worker'
  /** The Mason version the worker runs. */
  version: string
  /**
   * `ok` while its link to the master is up and its copy of the master's
   * keys has been synced on it; `waitingForMaster` before that (before its
   * first sync, every credential is 503) and while the link is down, when
   * the worker still honours its copy for the cluster's offline grace;
   * `offlineGraceOver` once that has passed, when it answers 503 to every
   * credential.
   */
  state: 'ok' | 'waitingForMaster' | 'offlineGraceOver'
  /** The GitHub repository and version of the release this worker runs. */
  release?: { repository: string; version: string }
  /** The oldest `mason` CLI this worker accepts, as in `NodeInfo`. */
  cli: { oldest: string }
  /** The worker's device engine, when it runs one. */
  engine?: NodeEngineInfo
}

export const asWorkerNodeInfo = asObject<WorkerNodeInfo>({
  role: asValue('worker'),
  version: asString,
  state: asValue('ok', 'waitingForMaster', 'offlineGraceOver'),
  release: asOptional(asObject({ repository: asString, version: asString })),
  cli: asObject({ oldest: asString }),
  engine: asOptional(asNodeEngineInfo),
})
