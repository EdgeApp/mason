import { chmodSync, existsSync, readFileSync } from 'node:fs'
import type { RequestListener, Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Socket } from 'node:net'
import { hostname, networkInterfaces, userInfo } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import { asObject, asOptional, asString } from 'cleaners'
import { hostApp } from '../host/web.js'
import { hostLive } from '../host/live.js'
import { serveHostSsh } from '../host/sshForward.js'
import { HostRuntime, type HostOptions } from '../host/runtime.js'
import { recordIdentity } from '../master/identity.js'
import { masterApp } from '../master/web.js'
import { masterLive, masterLiveSource, serveLive } from '../master/live.js'
import { meshRelayOpen } from '../master/meshRelay.js'
import { serveSsh } from '../master/relay/websocket.js'
import { liveOthers, serveReach } from '../master/relay/outbound.js'
import { serveForwardSession } from '../master/relay/forwardSession.js'
import { serveVnc } from '../master/cloud/vnc.js'
import {
  applyPendingRestore,
  PENDING_RESTORE,
  passedOverNotice,
  restoreBackup,
} from '../master/backup.js'
import { version } from '../version.js'
import {
  serveControl,
  type ControlHandler,
  type ControlServer,
} from './control.js'
import {
  lockDataDir,
  lockHolder,
  prepareDataDir,
  readPrivate,
  writePrivate,
} from './dataDir.js'
import {
  applyPairingFile,
  clearSetupCode,
  fingerprint,
  loadIdentity,
  newSetupCode,
  PAIRING_FILE,
  type Identity,
} from './identity.js'
import { certificateHash, publicKeyPin } from './certificate.js'
import {
  listenWeb,
  webCertificate,
  type WebCertificate,
  type WebOptions,
} from './web.js'
import { createPublicKey, type KeyObject } from 'node:crypto'
import type { Server as HttpsServer } from 'node:https'
import { Link, streamDuplex, type MethodTable } from '../link/link.js'
import { Pairing, serveNodeLinks, type NodeLinks } from '../link/nodeSide.js'
import {
  hostSystem,
  ownHome,
  reinstallCommand,
  installProblem,
  updaterObstacle,
  updateObstacle,
} from './service.js'
import { requestUpdate } from './update.js'
import { memoryPair } from '../link/wire.js'
import {
  EXISTING_MASTER_WORKER,
  NEW_MASTER_WORKER,
  type NodeRegistry,
} from '../master/nodes.js'
import { holdsMasterWorker, recordMasterWorker } from './masterWorker.js'
import { Master, type MasterOptions } from '../master/runtime.js'
import { privateDirectory } from '../config.js'
import { WorkerRuntime, type WorkerOptions } from '../worker/stage.js'
import { systemRun } from '../worker/system/index.js'
import { canHostVms, VmHost } from '../vmhost/host.js'
import { isProxmoxNode, ProxmoxHost } from '../vmhost/proxmox.js'
import { helperPaths, helperRequest } from '../helper/server.js'
import { TartCli } from '../vmhost/tart.js'
import { workerApp, workerSessionKey } from '../worker/web.js'
import { AuthReplica, ReplicaLink } from '../worker/authReplica.js'
import {
  EngineSupervisor,
  nodeName,
  type EngineOptions,
  type EngineStatus,
} from './engine.js'
import { MeshMember, savedMeshName, type MeshRelayOpen } from './mesh.js'
import { openLogsDb } from './logsDb.js'
import { LogOutbox, OUTBOX_BOUND_BYTES } from './logOutbox.js'
import { AuditPump } from './auditPump.js'
import { LogForwarder, logNodeMethods } from './logForwarder.js'
import { NodeMonitor, type NodeMonitorSettings } from './nodeMonitor.js'
import {
  daemonLogPath,
  SystemLogCapture,
  SystemLogRing,
  SystemLogTail,
} from './systemLog.js'
import { LocalTail } from './localTail.js'
import type { QueueGate } from '../master/logs/ingest.js'
import {
  discoveredReport,
  TestDevicesNode,
  type RelayEndpoint,
} from './testDevicesConfig.js'
import { ConditionerRelay } from './conditionerRelay.js'
import { recordSeed } from './testDevicesSeed.js'
import { allowSlowConnects } from '../shared/slowConnect.js'
import {
  CONDITIONER_SHAPING_FEATURE,
  type BrowserProbe,
  type CapturePermissionView,
  type DiscoveredDevice,
  type PushedConditioner,
  type WdaBuilt,
} from '../shared/api/testDevices.js'

export type Role = 'master' | 'worker' | 'host'
export const defaultPorts = {
  master: 9300,
  host: 9200,
  link: 9310,
  worker: 9320,
  /** The engine's cluster mesh listener, on every role. */
  mesh: 9330,
}

/**
 * The port a node's web listener takes: `--port` when given, otherwise its
 * role's default (a master with a co-worker is a master).
 */
export function webPortFor(role: Role, port?: number): number {
  return port ?? defaultPorts[role]
}

export interface NodeOptions {
  role: Role
  /** `mason master --worker`: a worker in the master's process. */
  coWorker?: boolean
  /**
   * `mason master`: a new installation's master also runs a worker. A
   * master that creates its database records that, and runs the worker on
   * every start; one whose database already exists without the record
   * runs a worker only with `coWorker`.
   */
  defaultWorker?: boolean
  /** `mason worker --vm-host`: a worker that hosts VMs and runs no stages. */
  vmHostOnly?: boolean
  data: string
  port?: number
  linkPort?: number
  /** The port of the engine's cluster mesh listener; `defaultPorts.mesh` by default. */
  meshPort?: number
  /**
   * `--forward-ports <lo>-<hi>`: the engine's range for lease-scoped port
   * forwards; without it the engine's own default applies.
   */
  forwardPorts?: string
  listen?: string
  /** The link listener's address when it differs from `listen` (a host whose web port is behind a local TLS terminator). */
  linkListen?: string
  webCert?: string
  webKey?: string
  webPlain?: boolean
  /**
   * A worker's public origin, `https://<name>[:<port>]`, which it reports to
   * its master for device tickets in place of its listener's own address:
   * for a worker behind a TLS terminator, or reached at another name.
   */
  webOrigin?: string
  newKey?: boolean
  testEndpoints?: boolean
  /** Tests: the version the web listener answers, in place of this release's. */
  webVersion?: string
  /** Methods the master accepts from each peer role (later milestones add them). */
  masterMethods?: (role: 'worker' | 'host') => MethodTable
  /** Methods a worker or host accepts from its master. */
  nodeMethods?: MethodTable
  heartbeatMs?: number
  /** The options an installed service of this command line has, for the command that installs it again. */
  serviceArgs?: string[]
  /** The program this node runs as, when it is an installed release's. */
  serviceProgram?: { words: string[]; onPath: boolean }
  /** Whether the node has an updater, in place of the files `--install` writes (tests). */
  updaterExists?: () => boolean
  redialBaseMs?: number
  /** Master internals for tests: GitHub API origin, branch heads, repository remotes, pass interval. */
  masterOptions?: Pick<
    MasterOptions,
    | 'github'
    | 'headLister'
    | 'remote'
    | 'tickMs'
    | 'timeZone'
    | 'graceMs'
    | 'stashLimit'
    | 'appleEndpoints'
    | 'appleFetch'
    | 'appleSleep'
    | 'providerFetch'
    | 'push'
    | 'cloud'
    | 'cloudAccounts'
    | 'cloudHosts'
    | 'spaces'
    | 'now'
    | 'log'
    | 'syncPageBytes'
    | 'pageHoldMs'
    | 'backupTimers'
    | 'testMachines'
  >
  pollMs?: number
  /**
   * After a restore from the first-run page; by default the process exits
   * with 75 so its service manager starts it again with the restored data.
   */
  onRestore?: () => void
  /** Stages a worker runs at once (the master's node setting can lower it). */
  slots?: number
  /** Host internals for tests: the clock and the OIDC transport. */
  hostOptions?: Pick<HostOptions, 'now' | 'transport' | 'storageFetch'>
  /**
   * Runs `mason-engine serve` beside the node (masond's role commands set
   * it); a co-worker uses its master's. Without it no engine starts.
   */
  engine?: EngineOptions
  /** Tests: the most `data` a worker's or host's log outbox holds before it drops system lines. */
  logOutboxBound?: number
  /** Tests: shorter times for the reader of how busy this node is, and a stand-in for its readings. */
  monitor?: NodeMonitorSettings
  /** Worker internals for tests. */
  workerOptions?: Pick<
    WorkerOptions,
    | 'inspect'
    | 'flushMs'
    | 'applications'
    | 'toolSources'
    | 'install'
    | 'restart'
    | 'helperSocket'
    | 'masterKey'
    | 'systemRun'
    | 'helper'
    | 'appleCommand'
    | 'appleExec'
    | 'appleFetch'
    | 'applePollMs'
    | 'helperWatchMs'
    | 'home'
    | 'reconnectGraceMs'
    | 'vmHost'
    | 'identityReset'
  >
}

export interface NodeStatus {
  role: Role
  roles: Role[]
  version: string
  data: string
  state: 'running' | 'stopped'
  pid?: number
  fingerprint?: string
  certificateHash?: string
  pin?: string
  web?: string
  link?: string
  pairing?: 'waiting' | 'paired' | 'removed'
  master?: string
  setup?: 'waiting' | 'configured'
  testEndpoints?: boolean
  /** A master's backups in one line (`Backups.summary()`), once they are configured. */
  backup?: string
  /** A master's cloud spend this month and what is left of the budget, in one line, once something is spent. */
  cloudBudget?: string
  /** What needs a person, such as the Apple ID's two-factor code. */
  notices?: string[]
  /** A host's cache: whether its master's link is up, and how current it is. */
  sync?: { online: boolean; revision: number; syncedAt?: number }
  /** The node's device engine, when it runs one. */
  engine?: EngineStatus
  /** Why the engine is not in the cluster mesh: it refused the last push. */
  mesh?: string
  /** That refusal was the engine's failed mesh bind: another node holds its mesh port. */
  meshBindFailed?: boolean
}

export interface RunningNode {
  options: NodeOptions
  dir: string
  identity: Identity
  web?: { server: Server; url: string; certificate?: WebCertificate }
  link?: { server: Server; port: number }
  control: ControlServer
  databases: Map<string, DatabaseSync>
  /** On a master: its paired nodes. */
  registry?: NodeRegistry
  master?: Master
  /** On a worker or host: its pairing and the master's link. */
  pairing?: Pairing
  links?: NodeLinks
  /** On `master --worker`: the worker's end of the in-process link. */
  localWorker?: Link
  /** On a worker, or a master with a worker: the worker role. */
  worker?: WorkerRuntime
  /** On a host: its cache and what it serves from it. */
  host?: HostRuntime
  /** The node's `mason-engine`, when it runs one. */
  engine?: EngineSupervisor
  /** Its member of the cluster mesh. */
  mesh: MeshMember
  /** Its `logs.sqlite` outbox: audit records (and system lines, when shipped) on their way to the store. */
  logOutbox: LogOutbox
  /** On a node with an engine: the reader of its audit records. */
  auditPump?: AuditPump
  /** On a worker or host: the sender of its outbox to the master. */
  logForwarder?: LogForwarder
  /** Its system-log lines into the outbox, when the master turns shipping on. */
  systemLog: SystemLogCapture
  /** Its own system log, which the master reads over the link (`logs.tail`). */
  systemLogTail: SystemLogTail
  /** With an engine: the short local tail kept while logs are shipped. */
  localTail?: LocalTail
  /** Its side of its device configuration: the master's pushes, discovery, the seed. */
  testDevices: TestDevicesNode
  status(): NodeStatus
  close(): Promise<void>
}

const asNodeFile = asObject({ role: asString, coWorker: asOptional(asString) })

/** An owner-only scratch directory inside the data directory. */
function privateScratch(dir: string): string {
  const scratch = path.join(dir, 'tmp')
  privateDirectory(scratch)
  return scratch
}

/** Records the data directory's role, refusing to reuse it for another one. */
export function claimRole(dir: string, role: Role): void {
  const file = path.join(dir, 'node.json')
  if (existsSync(file)) {
    const recorded = asNodeFile(JSON.parse(readPrivate(file))).role
    if (recorded !== role)
      throw new Error(
        `This data directory belongs to a ${recorded}; use another --data for a ${role}`,
      )
    return
  }
  writePrivate(file, JSON.stringify({ role }) + '\n')
}

function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file, {
    timeout: 5000,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  })
  chmodSync(file, 0o600)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
  return db
}

/** The databases each role keeps in its data directory. */
export function databaseFiles(role: Role, coWorker = false): string[] {
  if (role === 'master')
    return coWorker ? ['master.sqlite', 'worker.sqlite'] : ['master.sqlite']
  return role === 'worker' ? ['worker.sqlite'] : ['host-cache.sqlite']
}

/** Whether a master database has its first local admin. */
export function masterConfigured(db: DatabaseSync): boolean {
  const columns = db.prepare('PRAGMA table_info(accounts)').all()
  if (!columns.some((column) => column.name === 'password')) return false
  return (
    db
      .prepare(
        "SELECT 1 FROM accounts WHERE role='admin' AND password IS NOT NULL AND disabled=0 LIMIT 1",
      )
      .get() != null
  )
}

/**
 * A web listener's own address: `listen`, else (and for a wildcard bind,
 * which no browser can open) the computer's host name.
 */
export function webAddress(
  scheme: 'http' | 'https',
  listen: string | undefined,
  port: number,
): string {
  const host =
    listen == null || listen === '0.0.0.0' || listen === '::'
      ? hostname()
      : listen
  return `${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}`
}

/**
 * Addresses a listener can be reached at, for the operator to copy: the host
 * name and every non-internal address, leaving out link-local IPv6 ones.
 */
export function reachableAddresses(port: number, listen?: string): string[] {
  const format = (address: string): string =>
    `${address.includes(':') ? `[${address}]` : address}:${port}`
  if (listen != null && listen !== '0.0.0.0' && listen !== '::')
    return [format(listen)]
  const out = new Set<string>([format(hostname())])
  for (const list of Object.values(networkInterfaces()))
    for (const entry of list ?? [])
      if (!entry.internal && !/^fe80:/i.test(entry.address))
        out.add(format(entry.address))
  return [...out]
}

async function listenLink(
  identity: Identity,
  port: number,
  listen?: string,
): Promise<Server> {
  const server = createHttpsServer(
    {
      cert: identity.cert,
      key: identity.key,
      minVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768',
    },
    (_req, res) => {
      res.writeHead(426, { Connection: 'close' }).end()
    },
  )
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, listen, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}

/**
 * How a listener is closed with its node: it takes no new connection, and
 * every socket it accepted is ended, an upgraded one (a link, a WebSocket)
 * too, which `closeAllConnections` leaves open. Otherwise a peer that
 * reconnects while the node stops holds the close forever. Call it when the
 * server starts listening, so it sees every connection.
 */
export function closerOf(server: Server): () => Promise<void> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  return async () =>
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
      for (const socket of sockets) socket.destroy()
    })
}

function boundPort(server: Server): number {
  const address = server.address()
  if (address == null || typeof address === 'string')
    throw new Error('Listener has no port')
  return address.port
}

/** This process's account, or undefined for a user ID with no name (a container's). */
function userName(): string | undefined {
  try {
    return userInfo().username
  } catch {
    return undefined
  }
}

/** Starts a node: takes the data directory, then serves its roles. */
export async function startNode(
  options: NodeOptions,
  print: (line: string) => void = console.log,
  handlers: Record<string, ControlHandler> = {},
): Promise<RunningNode> {
  allowSlowConnects()
  // Every line is printed, kept for the node's own tail, and kept as a
  // system-log line while the master asks for them.
  let capture: SystemLogCapture | undefined
  const ring = new SystemLogRing()
  const log = (line: string): void => {
    print(line)
    ring.push(line)
    capture?.line(line)
  }
  if (options.coWorker && options.role !== 'master')
    throw new Error('--worker is only for a master')
  const dir = prepareDataDir(options.data)
  const lock = lockDataDir(dir)
  const cleanup: Array<() => Promise<void> | void> = [
    (): void => lock.release(),
  ]
  // What hears the stop before any cleanup runs.
  const closing: Array<() => void> = []
  const close = async (): Promise<void> => {
    for (const step of closing) step()
    for (const step of cleanup.reverse()) await step()
    cleanup.length = 0
  }
  try {
    claimRole(dir, options.role)
    // A cloud machine's first start takes the pairing material its master made.
    const pairingFile = path.join(dir, PAIRING_FILE)
    if (
      (options.role === 'worker' || options.role === 'host') &&
      existsSync(pairingFile)
    )
      applyPairingFile(dir, pairingFile)
    // A restore made on the first-run page takes effect on this start, with
    // the restored master's identity.
    if (options.role === 'master') applyPendingRestore(dir, log)
    const identity = loadIdentity(dir, { renew: options.newKey === true })
    const databases = new Map<string, DatabaseSync>()
    const open = (name: string): DatabaseSync => {
      const db = openDatabase(path.join(dir, name))
      databases.set(name, db)
      cleanup.push(() => db.close())
      return db
    }
    // A master opens its database first: whether it runs a worker is
    // recorded there. A database this start creates is a new installation's.
    let recorded = false
    if (options.role === 'master') {
      const created = !existsSync(path.join(dir, 'master.sqlite'))
      const masterDb = open('master.sqlite')
      if (options.defaultWorker === true) {
        if (created) recordMasterWorker(masterDb)
        recorded = holdsMasterWorker(masterDb)
      }
    }
    const coWorker = options.coWorker === true || recorded
    for (const name of databaseFiles(options.role, coWorker)) {
      // The host's cache is opened by its runtime, through the distribution store.
      if (name === 'host-cache.sqlite' || databases.has(name)) continue
      open(name)
    }
    // The master's own worker's row: a new installation's takes builds.
    const localDefaults = recorded ? NEW_MASTER_WORKER : EXISTING_MASTER_WORKER
    // The audit log's own database, on every role, never in a backup.
    const logsDb = openLogsDb(dir, options.role)
    cleanup.push(() => logsDb.close())
    const logOutbox = new LogOutbox(
      logsDb,
      options.role === 'master'
        ? {}
        : { boundBytes: options.logOutboxBound ?? OUTBOX_BOUND_BYTES },
    )
    // The device engine starts before the web listener and, as cleanup runs
    // in reverse, stops after it.
    let engine: EngineSupervisor | undefined
    // A master's Device Farm is pushed to its own engine at each READY.
    let deviceFarmReady: (() => void) | undefined
    // The engine joins the cluster mesh on its mesh port, at the link
    // listener's address (a master's web address), under its saved name.
    const meshPort = options.meshPort ?? defaultPorts.mesh
    const meshHost = options.linkListen ?? options.listen ?? ''
    // A link to a peer listed `via: relay` goes through the master: over
    // this node's link, or, on the master, in process. Both are assigned
    // below, once the link and the master exist.
    let relayOpen: MeshRelayOpen = async () => {
      throw new Error('The node is not linked to its master')
    }
    const meshMember = new MeshMember({
      dir,
      engine: (): EngineSupervisor | undefined => engine,
      port: meshPort,
      relay: async (peer, kind): Promise<Duplex> => await relayOpen(peer, kind),
      log,
    })
    await meshMember.listenRelay()
    cleanup.push(async () => await meshMember.closeRelay())
    const logName = (): string =>
      engine?.name ?? savedMeshName(dir) ?? nodeName()
    // The node's own system log, which the master reads over the link.
    const systemLogTail = new SystemLogTail({
      data: dir,
      role: options.role,
      node: logName,
      ring,
      engineHome: (): string | undefined => engine?.home,
    })
    // On the master, the send queue's bound (LogShipping's), once it runs:
    // its own lines are dropped and its engine's records held at the bound.
    let queueGate: QueueGate | undefined
    const systemLog = new SystemLogCapture({
      outbox: logOutbox,
      node: logName,
      role: options.role,
      drop: (): boolean => queueGate?.decide('system', 'master') === 'drop',
      daemonLog: (): string | undefined =>
        engine == null ? undefined : daemonLogPath(engine.home),
      log,
    })
    capture = systemLog
    cleanup.push(() => {
      systemLog.stop()
      capture = undefined
    })
    let auditPump: AuditPump | undefined
    // The short local tail while logs are shipped: the engine's log limit
    // and the service log's trim (set by the master's LogShipping).
    let localTail: LocalTail | undefined
    // Where its discovery reports go: the master's link, or in process on a master.
    let reportTo: (
      devices: DiscoveredDevice[],
      capture: CapturePermissionView | undefined,
      browsers?: BrowserProbe,
    ) => boolean = (): boolean => false
    // Where a WebDriverAgent build's end goes, the same way.
    let builtTo: (event: WdaBuilt) => boolean = (): boolean => false
    // The loopback relay for devices shaped through a UDM conditioner: it
    // listens before the engine is spawned, so config.json and shaping.json
    // carry this start's port and token from the engine's first read.
    const relay: ConditionerRelay | undefined =
      options.engine == null
        ? undefined
        : new ConditionerRelay({
            dir,
            credentials: (): Record<string, PushedConditioner> =>
              testDevicesNode.conditioners(),
            device: async (id): Promise<DiscoveredDevice | undefined> =>
              (await testDevicesNode.ownDevices())?.find(
                (device) => device.id === id,
              ),
            addressNow: async (id): Promise<DiscoveredDevice> =>
              await testDevicesNode.addressNow(id),
            leases: async () => await engineLeases(engine),
            activeLeases: async () =>
              await engineLeases(engine, { active: true }),
            engineRunning: (): boolean => engine?.status().state === 'running',
            // The master keeps a conditioner's credentials, and this
            // node's key there, while the relay has addresses shaped on it.
            changed: (): void => {
              testDevicesNode.reportNow()
            },
            log,
          })
    const testDevicesNode: TestDevicesNode = new TestDevicesNode({
      dir,
      engine: (): EngineSupervisor | undefined => engine,
      report: (devices, capture, browsers): boolean =>
        reportTo(devices, capture, browsers),
      built: (event): boolean => builtTo(event),
      relay: (): RelayEndpoint | undefined => relay?.endpoint,
      shapedOn: (): number[] => relay?.shapedOn() ?? [],
      applied: (): void => {
        void relay?.retry()
      },
      log,
    })
    // A stop ends a running WebDriverAgent build and waits for its cleanup.
    cleanup.push(async () => await testDevicesNode.stop())
    // What builds cut off by the last stop left goes before any build starts.
    void testDevicesNode.recoverWda()
    if (relay != null) {
      await relay.listen()
      cleanup.push(async () => await relay.close())
      // A lease the engine restores after this stop keeps its shape.
      closing.push(() => relay.stopping())
    }
    if (options.engine != null) {
      const saved = savedMeshName(dir)
      const tail = new LocalTail({
        dir,
        role: options.role,
        engine: (): EngineSupervisor | undefined => engine,
        log,
        ...(options.engine.clock == null
          ? {}
          : { clock: options.engine.clock }),
      })
      localTail = tail
      const supervisor = new EngineSupervisor(
        dir,
        {
          ...(saved == null ? {} : { name: saved }),
          meshListen: `${meshHost.includes(':') ? `[${meshHost}]` : meshHost}:${meshPort}`,
          masonVersion: version,
          auditDir: path.join(dir, 'engine', 'audit'),
          ...(options.forwardPorts == null
            ? {}
            : { forwardPorts: options.forwardPorts }),
          ...options.engine,
          onReady: (): void => {
            options.engine?.onReady?.()
            meshMember.ready()
            deviceFarmReady?.()
            auditPump?.wake()
            tail.engineReady()
            testDevicesNode.ready()
            // After the engine restored its leases: reset what a lease
            // that ended while masond was down left shaped.
            void relay?.startReset()
          },
        },
        log,
      )
      engine = supervisor
      cleanup.push(async () => await supervisor.stop())
      if (relay != null) {
        // A lease's end resets its device's conditioner shape.
        const stopFollowing = supervisor.events((event) => {
          relay.onEvent(event)
        })
        cleanup.push(() => stopFollowing())
      }
      // Cleanup runs in reverse: the tail stops just before the engine, so
      // nothing reaches it after its SIGTERM.
      cleanup.push(() => tail.stop())
      // The first boot of this release records what this machine's
      // maestro-d hub shared, before the engine is spawned; a later start
      // puts the saved configuration back in place.
      try {
        recordSeed(dir, options.engine.env ?? process.env)
      } catch (error) {
        log(
          `testDevices: could not record the first-boot seed: ${(error as Error).message}`,
        )
      }
      testDevicesNode.start()
      supervisor.start()
      // The engine's records go into the outbox; on the master, the store drains it.
      const pump = new AuditPump({
        engine: supervisor,
        outbox: logOutbox,
        log,
        hold: (): boolean => queueGate?.atBound() === true,
      })
      auditPump = pump
      pump.start()
      cleanup.push(() => pump.stop())
    }
    const engineStatus = (): EngineStatus | undefined => engine?.status()
    const webOptions: WebOptions = {
      port: webPortFor(options.role, options.port),
      ...(options.listen == null ? {} : { listen: options.listen }),
      ...(options.webCert == null ? {} : { webCert: options.webCert }),
      ...(options.webKey == null ? {} : { webKey: options.webKey }),
      ...(options.webPlain ? { webPlain: true } : {}),
    }
    const testEndpoints = options.testEndpoints === true
    let web: RunningNode['web']
    let link: RunningNode['link']
    /** Serves `app` on the web listener, closed with the node. */
    const serveWeb = async (
      app: RequestListener,
      certificate: WebCertificate | undefined,
    ): Promise<Server> => {
      const server = await listenWeb(app, certificate, webOptions)
      cleanup.push(closerOf(server))
      web = {
        server,
        url: webAddress(
          certificate == null ? 'http' : 'https',
          options.listen,
          boundPort(server),
        ),
        ...(certificate == null ? {} : { certificate }),
      }
      return server
    }
    let setupCode: string | undefined
    const masterDb = databases.get('master.sqlite')
    const master =
      masterDb == null
        ? undefined
        : new Master(masterDb, identity, {
            ...(options.masterMethods == null
              ? {}
              : { methods: options.masterMethods }),
            ...(options.heartbeatMs == null
              ? {}
              : { heartbeatMs: options.heartbeatMs }),
            ...(options.redialBaseMs == null
              ? {}
              : { redialBaseMs: options.redialBaseMs }),
            onConfigured: (): void => clearSetupCode(dir),
            testEndpoints: options.testEndpoints === true,
            // The master's own lines (resource events among them) go
            // through the node's log: printed by its printer, and kept as
            // its system log, in its ring and captured for shipping.
            log,
            linkLog: log,
            ...options.masterOptions,
            scratch: privateScratch(dir),
            dir,
            logOutbox,
            systemLogTail,
            // Its engine's mesh listener; a master without an engine has none.
            ...(engine == null ? {} : { meshPort }),
            ...(engine == null || ['', '0.0.0.0', '::'].includes(meshHost)
              ? {}
              : { meshHost }),
            // The master's own process follows LogShipping's flags.
            onLogConfigure: (flags): void => localTail?.apply(flags),
          })
    // The identity is kept in the database, so a restored master is the same
    // master; a database holding another master's identity is refused.
    if (masterDb != null)
      recordIdentity(masterDb, identity, { replace: options.newKey === true })
    const configured = (): boolean => master?.configured() ?? false
    let hostLink: () => Link | undefined = () => undefined
    const hostRuntime =
      options.role === 'host'
        ? new HostRuntime({
            dir,
            link: (): Link | undefined => hostLink(),
            log,
            testEndpoints: options.testEndpoints === true,
            masterKey: (): KeyObject | undefined => {
              const paired = pairing?.master()
              return paired == null
                ? undefined
                : createPublicKey({
                    key: Buffer.from(paired.publicKey, 'base64'),
                    format: 'der',
                    type: 'spki',
                  })
            },
            ...options.hostOptions,
          })
        : undefined
    if (hostRuntime != null) {
      hostRuntime.start()
      const running = hostRuntime
      cleanup.push(async () => await running.stop())
    }
    if (options.role === 'master' || options.role === 'host') {
      const certificate = webCertificate(identity, webOptions)
      const app =
        master != null
          ? masterApp({
              role: 'master',
              testEndpoints,
              engine: engineStatus,
              testDevices: (): EngineSupervisor | undefined => engine,
              ...(options.webVersion == null
                ? {}
                : { version: options.webVersion }),
              configured,
              master,
              setupCode: (): string | undefined =>
                configured() ? undefined : setupCode,
              onConfigured: (): void => {
                setupCode = undefined
                clearSetupCode(dir)
              },
              restore: async (input): Promise<unknown> => {
                const restored = await restoreBackup({
                  ...input,
                  target: path.join(dir, PENDING_RESTORE),
                  scratch: privateScratch(dir),
                })
                log(
                  'Restored the master from its backup; it restarts with that data',
                )
                const { passedOver } = restored
                if (passedOver != null)
                  log(passedOverNotice(restored.source, passedOver))
                ;(
                  options.onRestore ??
                  ((): void => {
                    setTimeout(() => process.exit(75), 200).unref()
                  })
                )()
                return {
                  restored: restored.tables,
                  restart: true,
                  ...(passedOver == null ? {} : { passedOver }),
                }
              },
            })
          : hostApp({
              role: 'host',
              testEndpoints,
              engine: engineStatus,
              testDevices: (): EngineSupervisor | undefined => engine,
              ...(options.webVersion == null
                ? {}
                : { version: options.webVersion }),
              ...(hostRuntime == null ? {} : { host: hostRuntime }),
            })
      const server = await serveWeb(app, certificate)
      // Requests the host forwards reach the same app on an owner-only socket.
      if (master != null) await master.forwarder.listen(app, dir)
      // The live pages' socket, closed before the listener so pages reconnect.
      const accept =
        master != null
          ? masterLive(master, masterLiveSource(master, { testEndpoints }))
          : hostRuntime == null
            ? undefined
            : hostLive(hostRuntime, { testEndpoints })
      // The SSH WebSocket shares the listener, on the master into its relay
      // and on a host over its link; /live leaves its path alone. A host
      // with no runtime has no /live, so its SSH handler answers every path.
      const ssh =
        master != null
          ? serveSsh(server, {
              keys: master.keys,
              machines: master.testMachines,
              relay: master.relay,
            })
          : serveHostSsh(server, {
              ...(hostRuntime == null ? {} : { host: hostRuntime }),
            })
      cleanup.push(() => ssh.close())
      // A pool VM's VNC console, through its host's link.
      if (master != null) {
        const vnc = serveVnc(server, { keys: master.keys, pools: master.pools })
        cleanup.push(() => vnc.close())
      }
      // A forward broker's session goes through to the master's engine.
      if (master != null) {
        const forwards = serveForwardSession(server, {
          keys: master.keys,
          engine: (): EngineSupervisor | undefined => engine,
          changes: master.database.listeners,
        })
        cleanup.push(() => forwards.close())
      }
      // An outbound machine's agent opens its link on the master's listener.
      if (master != null) {
        const reach = serveReach(server, {
          machines: master.testMachines,
          reaches: master.reaches,
        })
        cleanup.push(() => reach.close())
      }
      if (accept != null) {
        const live = serveLive(server, accept, {
          others: liveOthers(master != null),
          node: {
            role: options.role,
            version: options.webVersion ?? version,
          },
        })
        cleanup.push(() => live.close())
      }
      if (master != null && web != null)
        master.web = {
          url: web.url,
          ...(certificate == null ? {} : { pin: certificate.pin }),
        }
      if (hostRuntime != null && web != null)
        hostRuntime.web = {
          url: web.url,
          ...(certificate == null ? {} : { pin: certificate.pin }),
        }
    }
    if (options.role === 'worker' || options.role === 'host') {
      const server = await listenLink(
        identity,
        options.linkPort ?? defaultPorts.link,
        options.linkListen ?? options.listen,
      )
      cleanup.push(closerOf(server))
      link = { server, port: boundPort(server) }
    }
    let pairing: Pairing | undefined
    /** The paired master's identity key, which signs device tickets; none before pairing. */
    const pairedMasterKey = (): KeyObject | undefined => {
      const paired = pairing?.master()
      return paired == null
        ? undefined
        : createPublicKey({
            key: Buffer.from(paired.publicKey, 'base64'),
            format: 'der',
            type: 'spki',
          })
    }
    let links: NodeLinks | undefined
    // A worker's or host's records go to the master over the link.
    const logForwarder =
      options.role === 'master'
        ? undefined
        : new LogForwarder({
            outbox: logOutbox,
            link: (): Link | undefined => workerLink(),
            log,
          })
    if (logForwarder != null) {
      logForwarder.start()
      cleanup.push(() => logForwarder.stop())
    }
    // An outbox over its bound with records it never drops says so hourly.
    const outboxNotice = setInterval(
      () => {
        const notice = logOutbox.notice()
        if (notice != null) log(notice)
      },
      60 * 60 * 1000,
    )
    outboxNotice.unref()
    cleanup.push(() => clearInterval(outboxNotice))
    const logMethods = logNodeMethods({
      capture: systemLog,
      tail: systemLogTail,
      ...(localTail == null ? {} : { localTail }),
    })
    // What the master assigned, until pairing knows it. Declared before the
    // worker starts: its first system scan reads it.
    let localAssignment:
      | { name: string; type: string; labels: string[] }
      | undefined
    let worker: WorkerRuntime | undefined
    let workerLink: () => Link | undefined = () => undefined
    const workerDb = databases.get('worker.sqlite')
    if (workerDb != null) {
      // A worker beside a master keeps its files apart from the master's stashes and logs.
      const workerDir = coWorker ? path.join(dir, 'worker') : dir
      privateDirectory(workerDir)
      worker = new WorkerRuntime({
        dir: workerDir,
        db: workerDb,
        version,
        link: (): Link | undefined => workerLink(),
        assignment: (): typeof localAssignment =>
          pairing?.assignment() ?? localAssignment,
        masterKey: (): KeyObject | undefined => {
          if (coWorker) return identity.publicKey
          const master = pairing?.master()
          return master == null
            ? undefined
            : createPublicKey({
                key: Buffer.from(master.publicKey, 'base64'),
                format: 'der',
                type: 'spki',
              })
        },
        ...(options.slots == null ? {} : { slots: options.slots }),
        inMaster: coWorker,
        // An update waits for a WebDriverAgent build too.
        wdaBusy: (): boolean => testDevicesNode.wdaBusy(),
        installProblem: (): ReturnType<typeof installProblem> =>
          options.serviceProgram == null
            ? undefined
            : installProblem(options.serviceProgram.words, hostSystem()),
        log,
        ...(options.vmHostOnly === true ? { vmHostOnly: true } : {}),
        // A Mac with Apple silicon hosts Tart VMs as the worker's user; a
        // Proxmox VE node hosts Proxmox VMs through Mason's token.
        ...(options.workerOptions?.vmHost === undefined && canHostVms()
          ? {
              vmHost: new VmHost({
                dir: path.join(workerDir, 'vmhost'),
                tart: new TartCli({
                  run: options.workerOptions?.systemRun ?? systemRun,
                }),
                brew: (): boolean =>
                  existsSync('/opt/homebrew/bin/brew') ||
                  existsSync('/usr/local/bin/brew'),
              }),
            }
          : options.workerOptions?.vmHost === undefined && isProxmoxNode()
            ? {
                vmHost: new ProxmoxHost({
                  dir: path.join(workerDir, 'vmhost'),
                  helper: async (op, args): Promise<unknown> =>
                    await helperRequest(
                      process.env.MASON_HELPER_SOCKET ??
                        helperPaths('linux').socket,
                      op,
                      args,
                    ),
                }),
              }
            : {}),
        // A helper of its own, for a node beside another Mason's.
        ...(process.env.MASON_HELPER_SOCKET == null
          ? {}
          : { helperSocket: process.env.MASON_HELPER_SOCKET }),
        ...options.workerOptions,
      })
      await worker.start()
      const running = worker
      cleanup.push(async () => await running.stop())
    }
    // A worker keeps a copy of its master's keys for its own listener; a
    // co-worker has no listener, so it keeps none.
    let replicaLink: ReplicaLink | undefined
    let workerWeb: { url: string; pin?: string } | undefined
    if (workerDb != null && options.role === 'worker') {
      const running = new ReplicaLink(new AuthReplica(workerDb), {
        link: (): Link | undefined => workerLink(),
        web: (): typeof workerWeb => workerWeb,
        log,
      })
      replicaLink = running
      cleanup.push(() => running.stop())
    }
    // A worker's own listener, for its engine's API; a co-worker's engine is
    // served by its master's. Builds never need it: when its port cannot be
    // bound (another process holds it), the worker still links and builds,
    // and says so in its log and its status. A bad --web-cert still stops
    // the start, as it does on every role.
    let webNotice: string | undefined
    if (options.role === 'worker') {
      const certificate = webCertificate(identity, webOptions)
      try {
        await serveWeb(
          workerApp({
            link: (): Link | undefined => workerLink(),
            ...(replicaLink == null ? {} : { replica: replicaLink.replica }),
            masterKey: pairedMasterKey,
            fingerprint: identity.fingerprint,
            sessionKey: workerSessionKey(dir),
            engine: engineStatus,
            testDevices: (): EngineSupervisor | undefined => engine,
            ...(worker == null ? {} : { journal: worker.journal }),
            ...(options.webVersion == null
              ? {}
              : { version: options.webVersion }),
          }),
          certificate,
        )
        // Device tickets send browsers to this address: the worker's
        // public origin when it names one.
        if (web != null)
          workerWeb = {
            url: options.webOrigin ?? web.url,
            ...(certificate == null ? {} : { pin: certificate.pin }),
          }
      } catch (error) {
        webNotice = workerWebNotice(webOptions.port, error)
        log(webNotice)
      }
    }
    const workerMethods = (): MethodTable => ({
      requests: {
        ...worker?.methods().requests,
        ...meshMember.methods().requests,
        ...testDevicesNode.methods().requests,
        ...options.nodeMethods?.requests,
        ...logMethods.requests,
      },
      events: {
        ...replicaLink?.methods().events,
        ...meshMember.methods().events,
        ...options.nodeMethods?.events,
        ...logMethods.events,
      },
      streams: {
        ...worker?.methods().streams,
        ...options.nodeMethods?.streams,
        ...logMethods.streams,
      },
    })
    // How busy this computer is, for the Nodes page: on every worker and
    // host, and on a master with a worker.
    const monitor =
      options.role === 'master' && !coWorker
        ? undefined
        : new NodeMonitor({
            ...options.monitor,
            link: (): Link | undefined => workerLink(),
            log,
          })
    if (link != null) {
      pairing = new Pairing(dir, identity)
      if (options.newKey) pairing.reset()
      links = serveNodeLinks(link.server as HttpsServer, {
        pairing,
        role: options.role as 'worker' | 'host',
        methods:
          options.role === 'worker'
            ? workerMethods()
            : {
                requests: {
                  ...hostRuntime?.methods().requests,
                  ...meshMember.methods().requests,
                  ...testDevicesNode.methods().requests,
                  ...options.nodeMethods?.requests,
                  ...logMethods.requests,
                },
                events: {
                  ...hostRuntime?.methods().events,
                  ...meshMember.methods().events,
                  ...options.nodeMethods?.events,
                  ...logMethods.events,
                },
                streams: {
                  ...hostRuntime?.methods().streams,
                  ...options.nodeMethods?.streams,
                  ...logMethods.streams,
                },
              },
        onLink: (opened) => {
          testDevicesNode.linkUp()
          worker?.flushSoon()
          worker?.linkOpened()
          logForwarder?.connected()
          replicaLink?.connected(opened)
          void hostRuntime
            ?.connected()
            .catch((error: unknown) =>
              log(`The opening sync stopped: ${(error as Error).message}`),
            )
        },
        onConfigured: (configured) => monitor?.configured(configured),
        ...(options.heartbeatMs == null
          ? {}
          : { heartbeatMs: options.heartbeatMs }),
        onPaired: (fingerprint) => {
          log(`Paired with master ${fingerprint}`)
          worker?.trustMaster()
        },
        log,
        onRemoved: () => {
          log('Removed by its master; start with --new-key to pair it again.')
          // Its mesh key and state go, and its engine leaves the mesh.
          meshMember.clear()
          // Its secrets and configuration go, and its engine shares nothing.
          testDevicesNode.clear()
        },
        onUpdate: (version) => {
          const program = options.serviceProgram
          const requested = requestUpdate(dir, options.role, version, {
            unable: () =>
              program == null
                ? undefined
                : updateObstacle(program.words, ownHome()),
            command: () =>
              reinstallCommand({
                role: options.role,
                user: userName(),
                data: path.resolve(dir),
                serviceArgs: options.serviceArgs ?? [],
                ...(program == null || program.onPath
                  ? {}
                  : { program: program.words }),
              }),
            obstacle: () =>
              program == null
                ? undefined
                : updaterObstacle(
                    options.role,
                    program.words,
                    ownHome(),
                    hostSystem(),
                  ),
            ...(options.updaterExists == null
              ? {}
              : { updater: options.updaterExists }),
          })
          log(
            `The master asked for ${requested.requested}; the updater installs it`,
          )
          return requested
        },
      })
      const nodeLinks = links
      cleanup.push(() => nodeLinks.close())
      workerLink = (): Link | undefined => nodeLinks.current()
      hostLink = workerLink
      reportTo = (devices, capture, browsers): boolean => {
        const current = nodeLinks.current()
        if (current == null || current.closed) return false
        current.event('testDevices.discovered', {
          ...discoveredReport(devices, capture, browsers),
          features: [CONDITIONER_SHAPING_FEATURE],
          shapedOn: relay?.shapedOn() ?? [],
        })
        return true
      }
      builtTo = (event): boolean => {
        const current = nodeLinks.current()
        if (current == null || current.closed) return false
        current.event('testDevices.wdaBuilt', event)
        return true
      }
      relayOpen = async (peer, kind): Promise<Duplex> => {
        const current = nodeLinks.current()
        if (current == null)
          throw new Error('The node is not linked to its master')
        return streamDuplex(current.openStream('mesh.relay', { peer, kind }))
      }
    }
    let registry: NodeRegistry | undefined
    let localWorker: Link | undefined
    if (master != null) {
      const nodes = master.registry
      registry = nodes
      const running = master
      cleanup.push(async () => await running.stop())
      // Its engine's relayed links are opened in process.
      relayOpen = async (peer, kind): Promise<Duplex> => {
        const name = running.meshCa.row()?.masterName
        if (name == null) throw new Error('The mesh has no CA yet')
        return await meshRelayOpen(running, name, peer, kind)
      }
      // The master's own engine is a member too, fed in process.
      running.mesh.attachLocal({
        apply: (update): void => {
          meshMember.apply(update)
        },
        certificate: (): string | undefined => meshMember.saved()?.certificate,
        listing: async () => await engineListing(engine),
      })
      // Only the master's own engine holds Device Farm's credentials: they
      // cross its admin socket at every READY and change, never a file.
      if (engine != null) {
        running.deviceFarm.attach(engine)
        deviceFarmReady = (): void => running.deviceFarm.ready()
        // The browsers of the browser pools' machines are read through it.
        running.browserPools.attach(engine)
      }
      if (coWorker) {
        const [masterWire, workerWire] = memoryPair()
        const methods = workerMethods()
        localWorker = new Link(workerWire, {
          localRole: 'worker',
          peerRole: 'master',
          dialer: false,
          methods: {
            ...methods,
            requests: {
              ...methods.requests,
              'node.configure': (params, link): unknown => {
                localAssignment = params as typeof localAssignment
                monitor?.configured(link)
                return params
              },
            },
          },
          peer: { fingerprint: identity.fingerprint, version },
        })
        const local = localWorker
        workerLink = (): Link | undefined => (local.closed ? undefined : local)
        await nodes.attachLocal(
          masterWire,
          identity.fingerprint,
          hostname(),
          localDefaults,
        )
      }
      // The master's own lines ship when its nodes' do, within the queue's bound.
      master.logs.onShipping((on) => systemLog.setEnabled(on))
      queueGate = master.logShipping.bound
      master.start(options.pollMs)
      // The master's own engine is configured under its fingerprint, in process.
      if (engine != null) {
        reportTo = (devices, capture, browsers): boolean => {
          running.nodeDevices.discovered(identity.fingerprint, {
            ...discoveredReport(devices, capture, browsers),
            shapedOn: relay?.shapedOn() ?? [],
          })
          return true
        }
        builtTo = (event): boolean => {
          running.wda.built(identity.fingerprint, event)
          return true
        }
        void running.nodeDevices
          .attachLocal({
            apply: async (config) => await testDevicesNode.apply(config),
            seed: async () => await testDevicesNode.seedAnswer(),
            endLeases: async (devices) =>
              await testDevicesNode.endLeases(devices),
            endHolderLeases: async (sub, holderIds) =>
              await testDevicesNode.endHolderLeases(sub, holderIds),
            wdaBuild: async (request) =>
              await testDevicesNode.wdaBuild(request),
            browserCheck: async () => await testDevicesNode.browserCheck(),
          })
          .catch((error: unknown) =>
            log(
              `testDevices: the master's own engine was not configured: ${(error as Error)?.message ?? String(error)}`,
            ),
          )
      }
    }
    if (monitor != null) {
      monitor.start()
      cleanup.push(async () => await monitor.stop())
    }
    if (options.role === 'master' && !configured())
      setupCode = newSetupCode(dir)
    else if (options.role === 'master') clearSetupCode(dir)

    const status = (): NodeStatus => ({
      ...statusFromFiles(dir, options.role),
      state: 'running',
      pid: process.pid,
      roles: coWorker ? ['master', 'worker'] : [options.role],
      ...(web == null ? {} : { web: web.url }),
      ...(link == null ? {} : { link: `:${link.port}` }),
      ...(web?.certificate == null
        ? {}
        : {
            certificateHash: web.certificate.certificateHash,
            pin: web.certificate.pin,
          }),
      ...(options.role === 'master'
        ? { setup: configured() ? 'configured' : 'waiting' }
        : {}),
      testEndpoints,
      ...(hostRuntime == null
        ? {}
        : {
            sync: {
              online: hostRuntime.online(),
              revision: hostRuntime.cache.revision(),
              ...(hostRuntime.cache.syncedAt() == null
                ? {}
                : { syncedAt: hostRuntime.cache.syncedAt()! }),
            },
          }),
      ...backupLine(master),
      ...cloudBudgetLine(master),
      ...(engine == null ? {} : { engine: engine.status() }),
      ...(meshMember.status() == null ? {} : { mesh: meshMember.status()! }),
      ...(meshMember.bindFailed() ? { meshBindFailed: true } : {}),
      ...noticesOf([
        ...(webNotice == null ? [] : [webNotice]),
        ...(master?.notices() ?? []),
        ...(logOutbox.notice() == null ? [] : [logOutbox.notice()!]),
      ]),
    })
    const nodeHandlers: Record<string, ControlHandler> = {
      ...(master == null
        ? { pairing: () => pairing?.key() ?? null }
        : master.controlHandlers()),
      ...(hostRuntime == null
        ? {}
        : {
            // Refused unless the host runs with --test-endpoints.
            'devices.trustRoot': (args): null => {
              hostRuntime.setTrustRoot(String(args.pem ?? ''))
              return null
            },
          }),
      ...(hostRuntime == null || !testEndpoints
        ? {}
        : {
            // E2E only: moves the host's clock forward to test the offline grace window.
            'test.clock': (args): { now: number } => {
              hostRuntime.advanceClock(Number(args.ms ?? 0))
              return { now: hostRuntime.now() }
            },
            // E2E only: a session for an account, to open pages without an OIDC provider.
            'test.session': (args): { token: string } => ({
              token: hostRuntime.accounts.startSession(Number(args.account))
                .token,
            }),
          }),
      ...(worker == null
        ? {}
        : {
            recover: (): null => {
              worker!.recover()
              return null
            },
          }),
    }
    const control = await serveControl(
      dir,
      { status, ...nodeHandlers, ...handlers },
      { role: options.role, version },
    )
    cleanup.push(() => control.close())

    log(`Mason ${version} ${coWorker ? 'master with a worker' : options.role}`)
    log(`Data: ${dir}`)
    log(`Fingerprint: ${identity.fingerprint}`)
    if (testEndpoints) log('Test endpoints are enabled.')
    if (web != null) {
      log(`Web: ${web.url}`)
      if (web.certificate != null)
        log(
          `Web certificate SHA-256: ${web.certificate.certificateHash}  pin: ${web.certificate.pin}`,
        )
    }
    if (setupCode != null)
      log(
        `Setup code: ${setupCode}  (enter it on the setup page, or run mason setup)`,
      )
    if (link != null && pairing != null) {
      log(
        `Link: ${reachableAddresses(link.port, options.linkListen ?? options.listen).join(', ')}`,
      )
      const paired = pairing.master()
      if (pairing.removed())
        log('Removed by its master; start with --new-key to pair it again.')
      else if (paired != null) log(`Paired with master ${paired.fingerprint}`)
      else if (pairing.key() == null)
        log('Waiting for the master that made this machine’s pairing file')
      else log(`Pairing key: ${pairing.key()!}`)
    }
    return {
      options,
      dir,
      identity,
      web,
      link,
      control,
      databases,
      ...(registry == null ? {} : { registry }),
      ...(master == null ? {} : { master }),
      ...(hostRuntime == null ? {} : { host: hostRuntime }),
      ...(engine == null ? {} : { engine }),
      mesh: meshMember,
      logOutbox,
      ...(auditPump == null ? {} : { auditPump }),
      ...(logForwarder == null ? {} : { logForwarder }),
      systemLog,
      systemLogTail,
      ...(localTail == null ? {} : { localTail }),
      testDevices: testDevicesNode,
      ...(pairing == null ? {} : { pairing }),
      ...(links == null ? {} : { links }),
      ...(localWorker == null ? {} : { localWorker }),
      ...(worker == null ? {} : { worker }),
      status,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * The devices the engine's own leases hold, asked now; undefined unless it
 * answers 200. `active`: only its started leases, not its reservations
 * that have not begun.
 */
export async function engineLeases(
  engine: EngineSupervisor | undefined,
  options: { active?: boolean } = {},
): Promise<string[] | undefined> {
  if (engine == null || engine.status().state !== 'running') return undefined
  const answer = await engine.admin('GET', '/v1/leases', {
    headers: { 'Cache-Control': 'no-cache' },
  })
  if (answer.status !== 200) return undefined
  const body = JSON.parse(answer.body) as {
    leases?: Array<{ device?: unknown; state?: unknown }>
  }
  return (body.leases ?? []).flatMap((lease) =>
    typeof lease.device === 'string' &&
    (options.active !== true || lease.state === 'active')
      ? [lease.device]
      : [],
  )
}

/**
 * The device ids and the devices of live leases the engine lists on its
 * admin socket, with the mesh peers it is linked to and those its merged
 * listing could not reach (`unreachable`): a peer not linked, or
 * unreachable, has no devices in the listing. A peer the engine lists from
 * its last good answer (`stale`) counts as unreachable, without the stale
 * devices. Undefined when the engine is not running or does not answer.
 */
export async function engineListing(
  engine: EngineSupervisor | undefined,
): Promise<
  | {
      devices: string[]
      leases: string[]
      linked: string[]
      unreachable: string[]
    }
  | undefined
> {
  if (engine == null || engine.status().state !== 'running') return undefined
  try {
    // The links first: a peer that links after this is counted as not
    // listed, and one that drops after it is named unreachable below.
    const hub = await engine.admin('GET', '/v1/hub')
    const devices = await engine.admin('GET', '/v1/devices')
    // Asked now, not from the mesh's fan-out cache: a lease released
    // through another node would still be counted.
    const leases = await engine.admin('GET', '/v1/leases', {
      headers: { 'Cache-Control': 'no-cache' },
    })
    if (hub.status !== 200 || devices.status !== 200 || leases.status !== 200)
      return undefined
    const devicesBody = JSON.parse(devices.body) as {
      devices?: Array<{ id?: unknown; stale?: unknown }>
      unreachable?: Array<{ hub?: unknown }>
      stale?: Array<{ hub?: unknown }>
    }
    const leasesBody = JSON.parse(leases.body) as {
      leases?: Array<{ device?: unknown }>
      unreachable?: Array<{ hub?: unknown }>
    }
    const hubs = (list: Array<{ hub?: unknown }> | undefined): string[] =>
      (list ?? []).flatMap((peer) =>
        typeof peer.hub === 'string' ? [peer.hub] : [],
      )
    return {
      devices: (devicesBody.devices ?? []).flatMap((device) =>
        typeof device.id === 'string' && device.stale !== true
          ? [device.id]
          : [],
      ),
      leases: (leasesBody.leases ?? []).flatMap((lease) =>
        typeof lease.device === 'string' ? [lease.device] : [],
      ),
      linked: (
        (
          JSON.parse(hub.body) as {
            hub?: { peers?: Array<{ name?: unknown; state?: unknown }> }
          }
        ).hub?.peers ?? []
      ).flatMap((peer) =>
        typeof peer.name === 'string' && peer.state === 'linked'
          ? [peer.name]
          : [],
      ),
      unreachable: [
        ...new Set([
          ...hubs(devicesBody.unreachable),
          ...hubs(devicesBody.stale),
          ...hubs(leasesBody.unreachable),
        ]),
      ],
    }
  } catch {
    return undefined
  }
}

/** `NodeStatus.notices`, when there are any. */
function noticesOf(notices: string[]): { notices?: string[] } {
  return notices.length === 0 ? {} : { notices }
}

/**
 * A worker whose web listener did not start: it links and builds, but
 * serves no `/api/v2/test-devices` until it is restarted with a free port.
 */
export function workerWebNotice(port: number, error: unknown): string {
  const reason =
    (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE'
      ? `port ${port} is in use`
      : ((error as Error | undefined)?.message ?? String(error))
  return `The worker’s web listener did not start (${reason}): /api/v2/test-devices is unavailable, and builds still run. Restart the worker with --port to use another port.`
}

/** `NodeStatus.backup`, on a master whose backups are configured. */
function backupLine(master: Master | undefined): { backup?: string } {
  const backup = master?.backups.summary()
  return backup == null ? {} : { backup }
}

/** `NodeStatus.cloudBudget`, on a master that has spent something this month. */
function cloudBudgetLine(master: Master | undefined): { cloudBudget?: string } {
  const cloudBudget = master?.pools.budgetSummary()
  return cloudBudget == null ? {} : { cloudBudget }
}

/** Status read from a data directory without a running node. */
export function statusFromFiles(dir: string, role?: Role): NodeStatus {
  const nodeFile = path.join(dir, 'node.json')
  const recorded = existsSync(nodeFile)
    ? (asNodeFile(JSON.parse(readPrivate(nodeFile))).role as Role)
    : undefined
  const actual = recorded ?? role ?? 'master'
  const out: NodeStatus = {
    role: actual,
    roles: [actual],
    version,
    data: dir,
    state: 'stopped',
  }
  const pub = path.join(dir, 'identity.pub')
  if (existsSync(pub))
    out.fingerprint = fingerprint(createPublicKey(readPrivate(pub)))
  const crt = path.join(dir, 'tls.crt')
  if (existsSync(crt)) {
    const cert = readFileSync(crt, 'utf8')
    out.certificateHash = certificateHash(cert)
    out.pin = publicKeyPin(cert)
  }
  if (actual === 'worker' || actual === 'host') {
    const masterFile = path.join(dir, 'master.json')
    if (existsSync(path.join(dir, 'removed'))) out.pairing = 'removed'
    else if (existsSync(masterFile)) {
      out.pairing = 'paired'
      out.master = (
        JSON.parse(readPrivate(masterFile)) as { fingerprint: string }
      ).fingerprint
    } else out.pairing = 'waiting'
  }
  if (actual === 'master') {
    const file = path.join(dir, 'master.sqlite')
    let configured = false
    if (existsSync(file)) {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        configured = masterConfigured(db)
      } finally {
        db.close()
      }
    }
    out.setup = configured ? 'configured' : 'waiting'
  }
  return out
}

/** Status of a data directory: from the running node, or from its files. */
export async function nodeStatus(
  dir: string,
  request: (command: string) => Promise<unknown>,
): Promise<NodeStatus> {
  try {
    return (await request('status')) as NodeStatus
  } catch {
    const holder = lockHolder(dir)
    const status = statusFromFiles(dir)
    return holder.held
      ? {
          ...status,
          state: 'running',
          ...(holder.pid == null ? {} : { pid: holder.pid }),
        }
      : status
  }
}
