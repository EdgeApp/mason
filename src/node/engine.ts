import {
  spawn as spawnProcess,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request, type ClientRequest } from 'node:http'
import { homedir, hostname } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { privateDirectory } from '../config.js'
import type { NodeEngineInfo } from '../shared/api/node.js'
import { controlSocketPath } from './control.js'
import { meshRelaySocket } from './mesh.js'

/** Where the engine is in its life. */
export type EngineState =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'failed'
  | 'missing'
  | 'stopped'

export interface EngineStatus {
  state: EngineState
  pid?: number
  /** The engine's version, from `mason-engine --version`. */
  version?: string
  /** Starts after the first, in total since masond started: never reset. */
  restarts: number
  /**
   * How the last engine ended, `code 1` or `signal SIGKILL`; the code and
   * message of its `FAILED` line, `code=<CODE> <message>`; or why the last
   * start failed: `could not prepare: <message>` or `could not start: <message>`.
   */
  lastExit?: string
}

/**
 * The engine in `GET /api/v2/node`, which answers without a session: its
 * state, restarts and version, and not its PID.
 */
export function engineInfo(status: EngineStatus | undefined): {
  engine?: NodeEngineInfo
} {
  if (status == null) return {}
  return {
    engine: {
      state: status.state,
      restarts: status.restarts,
      ...(status.version == null ? {} : { version: status.version }),
    },
  }
}

/** Timers the supervisor runs on; the process's own by default. */
export interface EngineClock {
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type EngineSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

/** How a node runs its engine. Every field has a default; tests replace them. */
export interface EngineOptions {
  /** The `mason-engine` to run, in place of the lookup. */
  binary?: string
  /** The engine's daemon home, in place of the node user's mason daemon home. */
  home?: string
  spawn?: EngineSpawn
  clock?: EngineClock
  random?: () => number
  /** masond's environment, for the lookup, the home and the child's environment; `process.env` by default. */
  env?: NodeJS.ProcessEnv
  /** The application root the lookup searches; this Mason's by default. */
  appRoot?: string
  /** The node's name; `nodeName()` of the host name by default. */
  name?: string
  /** `--mesh-listen`: the address and port of the engine's cluster mesh listener. */
  meshListen?: string
  /** `--mason-version`: this Mason's version, which the mesh's peers compare. */
  masonVersion?: string
  /** Called at each READY, after the engine runs; masond pushes the cluster from here. */
  onReady?: () => void
  /** `--forward-ports <lo>-<hi>`: the engine's range for lease-scoped port forwards; the engine's default without it. */
  forwardPorts?: string
  /** `--audit-dir`: where the engine spools its audit records (masond passes `<data>/engine/audit`). */
  auditDir?: string
}

/**
 * The environment variables the engine gets from masond; nothing else, so
 * no secret reaches it. No `MAESTRO_TEAM_ID`: WebDriverAgent's team comes
 * from the master's configuration.
 */
export const ENGINE_ENV = [
  'PATH',
  'HOME',
  'TMPDIR',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'DEVELOPER_DIR',
  'MAESTRO_D_MOCK_DEVICES',
  'MAESTRO_D_MOCK_DEVICE_PROPS',
  'MASON_ENGINE_DISCOVERY',
  // Device Farm's endpoint and short timings, for its fake; unset in production.
  'MAESTRO_D_DEVICEFARM_ENDPOINT',
  'MAESTRO_D_TEST_FAST_CLOUD',
  // The engine's shorter address re-read and preparation retry (whole
  // seconds, at least 30), for end-to-end tests; unset in production.
  'MASON_ENGINE_ADDRESS_STALE_SEC',
  'MASON_ENGINE_PREPARE_RETRY_SEC',
  // Where the engine's sweep looks for browsers' code-sign copies on macOS,
  // for end-to-end tests; unset in production.
  'MAESTRO_D_CODE_SIGN_CLONE_ROOT',
] as const

export const READY_TIMEOUT_MS = 30_000
export const HEALTH_INTERVAL_MS = 15_000
export const HEALTH_TIMEOUT_MS = 5_000
export const HEALTH_MISSES = 3
export const KILL_AFTER_MS = 10_000
/**
 * An engine's `FAILED code=<CODE> <message>` line as its `lastExit`: the
 * code and message, and for `HUB_RUNNING` (another engine holds the home,
 * which the message names) what to do about it.
 */
export function failedExit(line: string): string {
  const reason = line.slice('FAILED '.length)
  return reason.startsWith('code=HUB_RUNNING ')
    ? `${reason}: give each masond node on this computer its own MASON_DAEMON_HOME`
    : reason
}

/** How long a dropped event stream waits before it connects again. */
export const EVENTS_RETRY_MS = 1000

/** One engine event, as `GET /v1/events` sends it. */
export interface EngineEvent {
  seq?: number
  time?: string
  type: string
  device?: string
  message?: string
  /** On `lease.released` and `lease.expired`: the lease had begun, not a reservation that never did. */
  leaseStarted?: boolean
  deviceMinutes?: { metered: number; total: number; estimated?: boolean }
  cloud?: {
    provider: string
    /** The account whose credentials launched the session, when the engine had one. */
    account?: string
    ref: string
    model?: string
    platform?: string
    holder?: string
    startedAt?: string
    releasePending?: boolean
  }
}

/** One follower of the engine's own events. */
interface EventFollower {
  onEvent: (event: EngineEvent) => void
  /** The engine process its position is in. */
  pid: number | undefined
  /** The last event id read from that process. */
  last: string | undefined
  request: ClientRequest | undefined
  retry: unknown
  stopped: boolean
  /** The mesh's merged stream, which cannot be resumed, in place of this hub's own. */
  mesh?: true
  /** Called each time the stream connects. */
  onOpen?: () => void
}

/** A start that said `FAILED` and has not exited this long after is stopped. */
export const FAILED_EXIT_MS = 10_000
/** Running this long resets the backoff to its first step; `restarts` still counts on. */
export const STABLE_MS = 60_000

/** This Mason's application root: the checkout, or the release's `<prefix>/<version>`. */
const defaultAppRoot = (): string =>
  path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

/** The real clock: `Date.now` and Node's timers. Every `EngineClock` default is this one. */
export const systemClock: EngineClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

/**
 * The wait before restart `attempt` (1 for the first): 1 s doubling to 60 s,
 * within a quarter either way, the curve of `backoffDelay` with the random
 * source given.
 */
export function restartDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const raw = Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1))
  return Math.min(60_000, Math.round(raw * (0.75 + random() * 0.5)))
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export type EngineLookup =
  | { found: true; binary: string }
  | { found: false; message: string }

/**
 * Finds `mason-engine`. A set `MASON_ENGINE_BIN` is the only place looked;
 * otherwise the release's `bin/`, then a checkout's `dist/engine/bin`,
 * first found wins.
 */
export function findEngine(
  env: NodeJS.ProcessEnv,
  appRoot: string,
): EngineLookup {
  const set = env.MASON_ENGINE_BIN
  if (set != null && set !== '')
    return executable(set)
      ? { found: true, binary: set }
      : {
          found: false,
          message: `mason-engine not found at ${set} (MASON_ENGINE_BIN)`,
        }
  for (const candidate of [
    path.join(appRoot, 'bin', 'mason-engine'),
    path.join(appRoot, 'dist', 'engine', 'bin', 'mason-engine'),
  ])
    if (executable(candidate)) return { found: true, binary: candidate }
  return {
    found: false,
    message:
      'mason-engine not found (set MASON_ENGINE_BIN, or run make engine-build)',
  }
}

/** The node user's mason daemon home, which `mason`'s local daemon uses too. */
export function engineHome(env: NodeJS.ProcessEnv): string {
  const set = env.MASON_DAEMON_HOME
  return set != null && set !== ''
    ? set
    : path.join(homedir(), '.mason', 'daemon')
}

/** The engine's sockets and key file, under `<data>/engine`. */
export function enginePaths(dir: string): {
  dir: string
  admin: string
  front: string
  key: string
} {
  const engineDir = path.join(dir, 'engine')
  return {
    dir: engineDir,
    admin: controlSocketPath(engineDir, 'admin'),
    front: controlSocketPath(engineDir, 'front'),
    key: path.join(engineDir, 'principal.key'),
  }
}

/** The longest mesh name (`hub.ValidName`). */
export const MESH_NAME_MAX = 32

/**
 * `name` cut to at most `max` characters, and then trimmed of the `-` a
 * cut can leave at its end: a mesh name never ends in `-`, and a `-N`
 * suffix put after the cut never doubles one. The one cut for every mesh
 * name: a node's own (`nodeName`), the master's, and the base of a
 * `freeMeshName` suffix.
 */
export function cutMeshName(name: string, max = MESH_NAME_MAX): string {
  return name.slice(0, max).replace(/-+$/, '')
}

/**
 * The name a node gives its engine and signs its principals for, from its
 * host name as maestro-d's `DefaultHubName` makes a hub name: the first
 * label, lowercased, every character but a-z, 0-9 and - as -, trimmed of
 * leading -, cut to at most 32 and trimmed of trailing - (`cutMeshName`);
 * `hub` when nothing is left. The engine's router reads every id suffix a
 * client sends back lowercase, so a name kept as the host spells it
 * (`Lab-MacBook-Pro`) would never match itself.
 */
export function nodeName(host: string = hostname()): string {
  const label = host.toLowerCase().split('.')[0]!
  let name = ''
  for (const c of label) name += /^[a-z0-9-]$/.test(c) ? c : '-'
  name = cutMeshName(name.replace(/^-+/, ''))
  return name === '' ? 'hub' : name
}

const describeExit = (
  code: number | null,
  signal: NodeJS.Signals | null,
): string => (signal != null ? `signal ${signal}` : `code ${code ?? 0}`)

/**
 * Runs a node's `mason-engine serve`: the lookup, the owner-only
 * `<data>/engine` directory, a new principal key at each start, the READY
 * handshake, health checks on the admin socket, restarts with backoff, and
 * the stop when the node stops.
 */
export class EngineSupervisor {
  readonly paths: ReturnType<typeof enginePaths>
  /** The engine's `--name`: the node's mesh name once it has one. */
  name: string
  readonly home: string
  private readonly env: NodeJS.ProcessEnv
  private readonly spawnChild: EngineSpawn
  private readonly clock: EngineClock
  private readonly random: () => number
  private readonly appRoot: string
  private readonly explicitBinary: string | undefined
  private binary: string | undefined
  private state: EngineState = 'starting'
  private child: ChildProcess | undefined
  private pid: number | undefined
  private version: string | undefined
  private versionOf: string | undefined
  private restarts = 0
  private attempt = 0
  private lastExit: string | undefined
  private runningSince: number | undefined
  private key: Buffer | undefined
  private timers = new Set<unknown>()
  private misses = 0
  private healthTimer: unknown
  private stopping = false
  private exited: Promise<void> = Promise.resolve()
  /** The engine stopped by `restartAs` or `setPathPrefix`, which starts again at once. */
  private renaming: ChildProcess | undefined
  /** The directory masond puts first on the engine's `PATH`. */
  private pathPrefix: string | undefined
  private readonly meshListen: string | undefined
  /** The masond socket the engine's relay transport dials, `meshRelaySocket(dir)`. */
  private readonly meshRelay: string
  private readonly masonVersion: string | undefined
  private readonly forwardPorts: string | undefined
  private readonly onReady: (() => void) | undefined
  private readonly followers = new Set<EventFollower>()
  private readonly auditDir: string | undefined

  constructor(
    dir: string,
    options: EngineOptions,
    private readonly log: (line: string) => void,
  ) {
    this.env = options.env ?? process.env
    this.paths = enginePaths(dir)
    this.name = options.name ?? nodeName()
    this.home = options.home ?? engineHome(this.env)
    this.spawnChild =
      options.spawn ??
      ((command, args, spawnOptions): ChildProcess =>
        spawnProcess(command, args, spawnOptions))
    this.clock = options.clock ?? systemClock
    this.random = options.random ?? Math.random
    this.appRoot = options.appRoot ?? defaultAppRoot()
    this.explicitBinary = options.binary
    this.meshListen = options.meshListen
    this.meshRelay = meshRelaySocket(dir)
    this.masonVersion = options.masonVersion
    this.forwardPorts = options.forwardPorts
    this.onReady = options.onReady
    this.auditDir = options.auditDir
  }

  status(): EngineStatus {
    return {
      state: this.state,
      ...(this.pid == null ? {} : { pid: this.pid }),
      ...(this.version == null ? {} : { version: this.version }),
      restarts: this.restarts,
      ...(this.lastExit == null ? {} : { lastExit: this.lastExit }),
    }
  }

  /** The engine binary it runs, once looked up (`start`). */
  get binaryPath(): string | undefined {
    return this.binary
  }

  /** The principal key of the running engine, which signs its front socket's requests. */
  principalKey(): Buffer | undefined {
    return this.state === 'running' ? this.key : undefined
  }

  /** Looks the binary up and starts the engine; a missing binary is said once and leaves the node running. */
  start(): void {
    if (this.explicitBinary != null) this.binary = this.explicitBinary
    else {
      const found = findEngine(this.env, this.appRoot)
      if (!found.found) {
        this.state = 'missing'
        this.log(`engine: ${found.message}`)
        return
      }
      this.binary = found.binary
    }
    this.readVersion(this.binary)
    this.spawnEngine()
  }

  /** Stops the engine: SIGTERM, then SIGKILL after 10 s; nothing restarts it. */
  async stop(): Promise<void> {
    this.stopping = true
    for (const timer of this.timers) this.clock.clearTimeout(timer)
    this.timers.clear()
    for (const follower of this.followers) follower.request?.destroy()
    if (this.child != null) {
      this.terminate(this.child)
      await this.exited
    }
    if (this.state !== 'missing') this.state = 'stopped'
  }

  /**
   * Runs the engine under a new `--name`: the running engine stops and a
   * new one starts at once with that name (masond pushes it its cluster at
   * READY). Without a running engine the next start takes the name.
   */
  restartAs(name: string): void {
    if (name === this.name) return
    this.name = name
    this.log(`engine: restarting as ${name}`)
    if (this.child == null || this.stopping) return
    // Until the next engine's READY the node runs none under its name:
    // the old one, stopping, still answers under the old one.
    this.state = 'restarting'
    this.renaming = this.child
    this.terminate(this.child)
  }

  /**
   * A request on the admin socket, with a JSON body when one is given, and
   * any extra headers.
   */
  async admin(
    method: string,
    requestPath: string,
    options: {
      body?: unknown
      timeoutMs?: number
      headers?: Record<string, string>
    } = {},
  ): Promise<{ status: number; body: string }> {
    const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS
    const body =
      options.body === undefined ? undefined : JSON.stringify(options.body)
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.paths.admin,
          method,
          path: requestPath,
          headers: {
            ...options.headers,
            ...(body == null
              ? {}
              : {
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(body),
                }),
          },
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => (body += chunk))
          res.on('end', () => {
            this.clock.clearTimeout(timer)
            this.timers.delete(timer)
            resolve({ status: res.statusCode ?? 0, body })
          })
          res.on('error', reject)
        },
      )
      const timer = this.after(timeoutMs, () => {
        req.destroy(new Error('The engine did not answer'))
      })
      req.on('error', (error) => {
        this.clock.clearTimeout(timer)
        this.timers.delete(timer)
        reject(error)
      })
      req.end(body)
    })
  }

  /**
   * Follows this hub's own events, `GET /v1/events?scope=local` on the
   * admin socket: numbered and resumable, unlike the mesh's merged stream.
   * Each new engine process is read from `after=0` (its event numbers
   * start again at 1); a stream that drops is resumed with `Last-Event-ID`
   * within the same process. Returns the stop.
   */
  events(onEvent: (event: EngineEvent) => void): () => void {
    return this.addFollower({ onEvent })
  }

  /**
   * Follows the whole mesh's events, `GET /v1/events` on the admin socket
   * (no `scope=local`): the merged stream of every linked hub, each event
   * naming its device by qualified id. It cannot be resumed, so a dropped
   * stream connects again from now; `onOpen` is called at each connect,
   * the first included, so the caller can read what it missed. Returns
   * the stop.
   */
  meshEvents(
    onEvent: (event: EngineEvent) => void,
    onOpen?: () => void,
  ): () => void {
    return this.addFollower({
      onEvent,
      mesh: true,
      ...(onOpen == null ? {} : { onOpen }),
    })
  }

  private addFollower(
    given: Pick<EventFollower, 'onEvent' | 'mesh' | 'onOpen'>,
  ): () => void {
    const follower: EventFollower = {
      ...given,
      pid: undefined,
      last: undefined,
      request: undefined,
      retry: undefined,
      stopped: false,
    }
    this.followers.add(follower)
    this.follow(follower)
    return (): void => {
      follower.stopped = true
      this.clock.clearTimeout(follower.retry)
      this.timers.delete(follower.retry)
      follower.request?.destroy()
      this.followers.delete(follower)
    }
  }

  private follow(follower: EventFollower): void {
    if (follower.stopped || follower.request != null || this.stopping) return
    const pid = this.pid
    if (this.state !== 'running' || pid == null) return
    if (follower.pid !== pid) {
      follower.pid = pid
      follower.last = undefined
    }
    const resume = follower.last
    let rest = ''
    const done = (): void => {
      if (follower.request !== req) return
      follower.request = undefined
      if (follower.stopped || this.stopping) return
      follower.retry = this.after(EVENTS_RETRY_MS, () => this.follow(follower))
    }
    const req = request(
      {
        socketPath: this.paths.admin,
        method: 'GET',
        path:
          follower.mesh === true
            ? '/v1/events'
            : resume == null
              ? '/v1/events?scope=local&after=0'
              : '/v1/events?scope=local',
        headers:
          resume == null || follower.mesh === true
            ? {}
            : { 'Last-Event-ID': resume },
      },
      (res) => {
        res.setEncoding('utf8')
        if (res.statusCode !== 200) {
          res.resume()
          res.on('end', done)
          return
        }
        if (follower.onOpen != null)
          try {
            follower.onOpen()
          } catch (error) {
            this.log(
              `engine: the event stream's open was not handled: ${(error as Error).message}`,
            )
          }
        res.on('data', (chunk: string) => {
          rest += chunk
          let end: number
          while ((end = rest.indexOf('\n\n')) >= 0) {
            const block = rest.slice(0, end)
            rest = rest.slice(end + 2)
            let id: string | undefined
            let data = ''
            for (const line of block.split('\n'))
              if (line.startsWith('id: ')) id = line.slice(4)
              else if (line.startsWith('data: ')) data += line.slice(6)
            if (data === '') continue
            if (id != null && follower.pid === pid && follower.mesh !== true)
              follower.last = id
            try {
              follower.onEvent(JSON.parse(data) as EngineEvent)
            } catch (error) {
              this.log(
                `engine: an event was not read: ${(error as Error).message}`,
              )
            }
          }
        })
        res.on('end', done)
        res.on('close', done)
        res.on('error', done)
      },
    )
    follower.request = req
    req.on('error', done)
    req.end()
  }

  private after(ms: number, run: () => void): unknown {
    const timer = this.clock.setTimeout(() => {
      this.timers.delete(timer)
      run()
    }, ms)
    this.timers.add(timer)
    return timer
  }

  /** `mason-engine --version`'s first line, once per binary. */
  private readVersion(binary: string): void {
    if (this.versionOf === binary) return
    this.versionOf = binary
    let child: ChildProcess
    try {
      child = this.spawnChild(binary, ['--version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: this.childEnv(),
      })
    } catch {
      return
    }
    let out = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => (out += chunk))
    child.on('error', () => undefined)
    const timer = this.after(KILL_AFTER_MS, () => child.kill('SIGKILL'))
    // 'close', not 'exit': the child may exit before its output is read.
    child.on('close', () => {
      this.clock.clearTimeout(timer)
      this.timers.delete(timer)
      const line = out.split('\n')[0]?.trim() ?? ''
      const version = line.split(/\s+/).pop()
      if (version != null && version !== '') this.version = version
    })
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const name of ENGINE_ENV)
      if (this.env[name] != null) env[name] = this.env[name]
    if (this.pathPrefix != null)
      env.PATH =
        env.PATH == null || env.PATH === ''
          ? this.pathPrefix
          : `${this.pathPrefix}${path.delimiter}${env.PATH}`
    return env
  }

  /** The directory first on the engine's `PATH` (the node's adb path), if any. */
  get pathFirst(): string | undefined {
    return this.pathPrefix
  }

  /**
   * Puts a directory first on the engine's `PATH` (the node's adb path),
   * or none. With `restart`, a running engine stops and a new one starts
   * at once with it; otherwise the next start takes it.
   */
  setPathPrefix(dir: string | undefined, restart: boolean): void {
    if (dir === this.pathPrefix) return
    this.pathPrefix = dir
    if (!restart || this.child == null || this.stopping) return
    this.log(
      `engine: restarting with ${dir ?? 'no adb directory'} first on PATH`,
    )
    this.renaming = this.child
    this.terminate(this.child)
  }

  /** `<data>/engine`, owner-only, and a new principal key in it. */
  private prepare(): void {
    const { dir, admin, front, key } = this.paths
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    if (this.auditDir != null) {
      mkdirSync(this.auditDir, { recursive: true, mode: 0o700 })
      chmodSync(this.auditDir, 0o700)
    }
    for (const socket of [admin, front])
      if (path.dirname(socket) !== dir) privateDirectory(path.dirname(socket))
    this.key = randomBytes(32)
    const temporary = `${key}.${process.pid}.tmp`
    rmSync(temporary, { force: true })
    // Written whole through a temporary file, so the engine never reads half
    // a key; `wx` makes a new file only the owner reads.
    writeFileSync(temporary, this.key, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, key)
  }

  private removeKey(): void {
    rmSync(this.paths.key, { force: true })
  }

  private spawnEngine(): void {
    const binary = this.binary!
    try {
      this.prepare()
    } catch (error) {
      this.log(
        `engine: could not prepare ${this.paths.dir}: ${(error as Error).message}`,
      )
      this.lastExit = `could not prepare: ${(error as Error).message}`
      this.state = 'failed'
      this.scheduleRestart(false)
      return
    }
    const args = [
      'serve',
      '--home',
      this.home,
      '--admin-socket',
      this.paths.admin,
      '--front-socket',
      this.paths.front,
      '--principal-key-file',
      this.paths.key,
      '--name',
      this.name,
      // It shares what config.json lists: the master's configuration.
      '--exit-with-stdin',
      ...(this.meshListen == null ? [] : ['--mesh-listen', this.meshListen]),
      '--mesh-relay-socket',
      this.meshRelay,
      ...(this.masonVersion == null
        ? []
        : ['--mason-version', this.masonVersion]),
      ...(this.auditDir == null ? [] : ['--audit-dir', this.auditDir]),
      ...(this.forwardPorts == null
        ? []
        : ['--forward-ports', this.forwardPorts]),
    ]
    let child: ChildProcess
    try {
      child = this.spawnChild(binary, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.childEnv(),
      })
    } catch (error) {
      this.removeKey()
      this.log(`engine: could not start ${binary}: ${(error as Error).message}`)
      this.lastExit = `could not start: ${(error as Error).message}`
      this.state = 'failed'
      this.scheduleRestart(false)
      return
    }
    this.child = child
    this.pid = child.pid
    this.misses = 0
    this.runningSince = undefined
    this.state = 'starting'
    let ready = false
    let failed = false
    // The FAILED line's reason, which the exit that follows keeps.
    let failure: string | undefined
    let resolveExit!: () => void
    this.exited = new Promise((resolve) => (resolveExit = resolve))
    // masond never writes the engine's stdin; it closes when masond ends.
    child.stdin?.on('error', () => undefined)
    let readyTimer = this.after(READY_TIMEOUT_MS, () => {
      if (ready || this.child !== child) return
      failed = true
      this.log(`engine: no READY in ${READY_TIMEOUT_MS / 1000} s; stopping it`)
      this.terminate(child)
    })
    if (child.stdout != null)
      createInterface({ input: child.stdout }).on('line', (line) => {
        // A line read after the engine exited (stopped for a new name, say)
        // is only logged: its READY must not touch the next engine's key.
        if (this.child !== child) {
          this.log(`engine: ${line}`)
          return
        }
        if (!ready && !failed && line.startsWith('READY ')) {
          ready = true
          this.clock.clearTimeout(readyTimer)
          this.timers.delete(readyTimer)
          this.removeKey()
          if (this.stopping) return
          this.state = 'running'
          this.runningSince = this.clock.now()
          this.log(`engine: running (PID ${child.pid ?? '?'})`)
          this.scheduleHealth(child)
          this.onReady?.()
          // A new process: each follower reads it from its start.
          for (const follower of this.followers) {
            follower.request?.destroy()
            follower.request = undefined
            this.clock.clearTimeout(follower.retry)
            this.timers.delete(follower.retry)
            this.follow(follower)
          }
          return
        }
        if (!ready && !failed && line.startsWith('FAILED ')) {
          failed = true
          failure = failedExit(line)
          this.clock.clearTimeout(readyTimer)
          this.timers.delete(readyTimer)
          this.state = 'failed'
          this.log(`engine: ${line}`)
          // The engine exits after FAILED; one whose teardown hangs is
          // stopped, so its exit still schedules the restart.
          readyTimer = this.after(FAILED_EXIT_MS, () => {
            if (this.child !== child) return
            this.log(
              `engine: still running ${FAILED_EXIT_MS / 1000} s after FAILED; stopping it`,
            )
            this.terminate(child)
          })
          return
        }
        this.log(`engine: ${line}`)
      })
    if (child.stderr != null)
      createInterface({ input: child.stderr }).on('line', (line) =>
        this.log(`engine: ${line}`),
      )
    let gone = false
    const onGone = (
      code: number | null,
      signal: NodeJS.Signals | null,
      reason?: string,
    ): void => {
      if (gone) return
      gone = true
      for (const timer of [readyTimer, this.healthTimer]) {
        this.clock.clearTimeout(timer)
        this.timers.delete(timer)
      }
      child.stdin?.destroy()
      this.removeKey()
      if (this.child === child) {
        this.child = undefined
        this.pid = undefined
      }
      this.lastExit = reason ?? failure ?? describeExit(code, signal)
      const ranFor =
        this.runningSince == null ? 0 : this.clock.now() - this.runningSince
      this.runningSince = undefined
      resolveExit()
      if (this.stopping) return
      // Stopped for a new name: the next one starts at once.
      if (this.renaming === child) {
        this.renaming = undefined
        this.attempt = 0
        this.restarts++
        this.state = 'restarting'
        this.spawnEngine()
        return
      }
      if (ranFor >= STABLE_MS) this.attempt = 0
      this.state = ready && !failed ? 'restarting' : 'failed'
      this.scheduleRestart(true)
    }
    child.on('error', (error) => {
      this.log(`engine: ${error.message}`)
      // A child with no PID never ran, and emits no exit.
      if (child.pid == null) {
        failed = true
        onGone(null, null, error.message)
      }
    })
    child.on('exit', onGone)
  }

  /**
   * The next start, after the backoff. `exited` is false for a start that
   * failed before a child ran: its log line says so, not `lastExit` again.
   */
  private scheduleRestart(exited: boolean): void {
    if (this.stopping) return
    this.attempt++
    const delay = restartDelay(this.attempt, this.random)
    this.log(
      `engine: ${exited ? `exited (${this.lastExit})` : 'did not start'}; restarting in ${delay} ms`,
    )
    this.after(delay, () => {
      if (this.stopping) return
      this.restarts++
      this.spawnEngine()
    })
  }

  private scheduleHealth(child: ChildProcess): void {
    this.healthTimer = this.after(HEALTH_INTERVAL_MS, () => {
      if (this.child !== child || this.stopping) return
      void this.admin('GET', '/v1/status').then(
        (answer) => {
          if (this.child !== child) return
          if (answer.status === 200) this.misses = 0
          else this.miss(child, `status ${answer.status}`)
          if (this.child === child) this.scheduleHealth(child)
        },
        (error: unknown) => {
          if (this.child !== child) return
          this.miss(child, (error as Error).message)
          if (this.child === child) this.scheduleHealth(child)
        },
      )
    })
  }

  private miss(child: ChildProcess, why: string): void {
    this.misses++
    this.log(
      `engine: health check missed (${why}), ${this.misses} of ${HEALTH_MISSES}`,
    )
    if (this.misses < HEALTH_MISSES) return
    this.log('engine: not answering; stopping it')
    this.terminate(child)
  }

  /** SIGTERM, then SIGKILL after 10 s if it is still there. */
  private terminate(child: ChildProcess): void {
    if (child.exitCode != null || child.signalCode != null) return
    child.kill('SIGTERM')
    const timer = this.after(KILL_AFTER_MS, () => {
      if (child.exitCode == null && child.signalCode == null)
        child.kill('SIGKILL')
    })
    child.once('exit', () => {
      this.clock.clearTimeout(timer)
      this.timers.delete(timer)
    })
  }
}
