import type { ServerResponse } from 'node:http'
import type { EngineClock, EngineEvent } from '../node/engine.js'
import {
  BROWSER_SET_FEATURES,
  BROWSER_SETS,
  type BrowserCounts,
  type BrowserSet,
} from '../shared/api/testDevices.js'
import { isBrowserPool, type BrowserDemand, type Pools } from './cloud/pools.js'
import { defaultSettings, takeBrowsers } from './nodeBrowsers.js'
import type { NodeDevices, PoolBrowsers } from './nodeDevices.js'
import type { NodeRegistry } from './nodes.js'
import type { Actor } from './roles.js'

/** What `BrowserPools` needs of the master's engine: `EngineSupervisor`'s part. */
export interface BrowserPoolsEngine {
  status(): { state: string }
  admin(
    method: string,
    requestPath: string,
    options?: { timeoutMs?: number; headers?: Record<string, string> },
  ): Promise<{ status: number; body: string }>
  meshEvents(
    onEvent: (event: EngineEvent) => void,
    onOpen?: () => void,
  ): () => void
}

export interface BrowserPoolsOptions {
  pools: Pick<
    Pools,
    | 'pools'
    | 'browserNodes'
    | 'liveBrowserNodes'
    | 'browserDemand'
    | 'pruneProbes'
    | 'ownerOf'
    | 'pool'
  >
  registry: Pick<NodeRegistry, 'get'>
  /** Pushes a node its browsers again. */
  nodeDevices: Pick<NodeDevices, 'schedulePush'>
  /** The master's time, which stamps the view. */
  now: () => number
  log: (line: string) => void
  /** The refreshes' timers; Node's, unref'd, by default. */
  clock?: EngineClock
}

/** One browser of a pool machine, as the view lists it. */
export interface ViewBrowser {
  /** Its qualified id, `<id>@<hub>`. */
  id: string
  set: BrowserSet
  /** Ready and not withdrawn. */
  offered: boolean
  /** A lease listing entry names it, a reservation not yet started included. */
  leased: boolean
}

/** A pool machine's node, as the view lists its browsers. */
export interface ViewNode {
  fingerprint: string
  pool: string
  /** Its mesh name, the `@<hub>` of its browsers' ids. */
  hub: string
  offered: BrowserCounts
  leased: BrowserCounts
  /** Offered and not leased. */
  free: BrowserCounts
  browsers: ViewBrowser[]
}

/** The mesh's browsers on pool machines, from the master engine's listings. */
export interface MeshView {
  /** When the last good read ended, by the master's clock; undefined before one. */
  at?: number
  /** The last read failed; the nodes are the last good read's. */
  unreadable: boolean
  /** The pool machines whose browsers the last good read listed, by node. */
  nodes: Map<string, ViewNode>
  /** The hubs either read named unreachable, as of the last good read. */
  unreachable: Set<string>
}

/** A browser lease that found no free browser and waits for one. */
export interface Waiter {
  /** Its id in this master. */
  id: string
  actor: Actor
  /** Whether the actor may start a paid machine (`testDevices.cloud`). */
  paid: boolean
  set: BrowserSet
  /** The client's `X-Maestro-Request-Id`, or one the master made. */
  requestId: string
  /** When it stops waiting, by the master's clock. */
  deadline: number
  /** The lease body, `waitSec` removed. */
  body: Record<string, unknown>
  /** The open responses waiting on it. */
  responses: Set<ServerResponse>
  /** Its try count; the next try's request id is `<requestId>.<n>`. */
  n: number
  /** Its last try's outcome is unknown, so the next keeps its id. */
  unknown: boolean
  /** What it waits for, and on which pool. */
  reason?: string
  pool?: string
}

/** At most one refresh starts in this long. */
export const REFRESH_THROTTLE_MS = 300
/** How often the view is read while a lease waits. */
export const WAITING_REFRESH_MS = 5_000
/** How often the view is read while a browser pool machine is ready. */
export const READY_REFRESH_MS = 30_000
/** How long one admin read may take. */
const READ_TIMEOUT_MS = 15_000

/** Node's timers, unref'd so they never hold the process open. */
const unrefClock: EngineClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

/** Each set's device id prefix, as the engine names its browsers. */
const SET_PREFIXES: Array<[string, BrowserSet]> = [
  ['browser-generic-', 'generic'],
  ['browser-gpu-', 'gpu'],
  ['browser-video-', 'videoDecode'],
  ['browser-hevc-', 'hevc'],
]

/** A browser's set: by its id's prefix, else the set with exactly its features. */
function setOf(local: string, features: unknown): BrowserSet | undefined {
  for (const [prefix, set] of SET_PREFIXES)
    if (local.startsWith(prefix)) return set
  if (!Array.isArray(features)) return undefined
  return BROWSER_SETS.find(
    (set) =>
      BROWSER_SET_FEATURES[set].length === features.length &&
      BROWSER_SET_FEATURES[set].every((feature) => features.includes(feature)),
  )
}

/** A device's local id and hub, from its qualified id (or its `hub` field). */
function splitId(
  id: string,
  hub?: unknown,
): { local: string; hub: string } | undefined {
  const at = id.lastIndexOf('@')
  if (at > 0) return { local: id.slice(0, at), hub: id.slice(at + 1) }
  return typeof hub === 'string' && hub !== '' ? { local: id, hub } : undefined
}

/** An engine listing's items and the hubs it could not reach. */
type Listing = { items: Array<Record<string, unknown>>; unreachable: string[] }

/** A listing's body, if it is the engine's envelope with its array. */
function listing(
  answer: { status: number; body: string },
  field: 'devices' | 'leases',
): Listing {
  if (answer.status !== 200)
    throw new Error(`the engine answered ${answer.status}`)
  const body = JSON.parse(answer.body) as Record<string, unknown>
  const items = body[field]
  if (!Array.isArray(items)) throw new Error(`the answer has no ${field}`)
  const unreachable = Array.isArray(body.unreachable)
    ? body.unreachable
        .map((peer) => (peer as { hub?: unknown } | null)?.hub)
        .filter((hub): hub is string => typeof hub === 'string')
    : []
  return {
    items: items.filter(
      (item): item is Record<string, unknown> =>
        item != null && typeof item === 'object',
    ),
    unreachable,
  }
}

/**
 * The browser pools' side of the master: a view of the browsers on pool
 * machines, read from the master engine's device and lease listings, and
 * the leases waiting for one, whose demand starts pool machines.
 *
 * Reads are bounded: the mesh event stream is followed only while a
 * browser pool is stored; an event asks for a refresh only when it is a
 * lease or device event of a browser on a live pool machine; refreshes
 * are single-flight, at most one per 300 ms, with requests in between
 * folded into one trailing refresh; timers refresh every 5 s while a lease
 * waits and every 30 s while a pool machine is ready. One refresh is two
 * admin reads. With no engine attached it reads nothing.
 */
export class BrowserPools {
  private engine: BrowserPoolsEngine | undefined
  private stopped = false
  private stopStream: (() => void) | undefined
  private refreshing = false
  private trailing = false
  private lastStart = Number.NEGATIVE_INFINITY
  private throttle: unknown
  private waitTimer: unknown
  private readyTimer: unknown
  /** The live pool machines by mesh name; undefined until read again. */
  private hubs: Map<string, { fingerprint: string; pool: string }> | undefined
  private readonly clock: EngineClock
  private readonly waiting: Waiter[] = []
  private readonly mesh: MeshView = {
    unreadable: false,
    nodes: new Map(),
    unreachable: new Set(),
  }

  constructor(private readonly options: BrowserPoolsOptions) {
    this.clock = options.clock ?? unrefClock
  }

  /**
   * The master's engine. Opens the mesh event stream when a browser pool
   * is stored (its connect asks for the first refresh), and starts the
   * 30 s timer when a pool machine is ready. Reads nothing from the
   * engine now and never throws: before the engine runs, the stream
   * connects at its READY.
   */
  attach(engine: BrowserPoolsEngine): void {
    if (this.stopped || this.engine != null) return
    this.engine = engine
    try {
      this.follow()
    } catch (error) {
      this.failed('attach', error)
    }
    this.arm()
  }

  /**
   * The `cloud` area changed, after Device Farm's push: the probe records
   * of pools gone or changed are dropped, every ready browser pool machine
   * is pushed its pool's counts again, and the event stream starts with
   * the first browser pool and stops with the last. Never throws, since
   * the save is already stored when it runs.
   */
  cloudChanged(): void {
    if (this.stopped) return
    try {
      // A pool that now starts another image or size has no record yet.
      this.options.pools.pruneProbes()
      for (const fingerprint of this.options.pools.browserNodes())
        this.options.nodeDevices.schedulePush(fingerprint)
    } catch (error) {
      this.failed('cloud change', error)
    }
    // A failed re-push leaves the stream's start or stop to happen.
    try {
      this.hubs = undefined
      this.follow()
    } catch (error) {
      this.failed('cloud change', error)
    }
    this.want()
  }

  /** A pool machine's row turned ready: its browsers are read soon. */
  paired(): void {
    if (this.stopped) return
    this.hubs = undefined
    this.requestRefresh()
    this.arm()
  }

  /**
   * Stops every timer and the event stream; no refresh, pass or push
   * starts after it. Awaits no engine call: a read in flight is abandoned
   * and its answer ignored.
   */
  stop(): void {
    this.stopped = true
    for (const timer of [this.throttle, this.waitTimer, this.readyTimer])
      if (timer != null) this.clock.clearTimeout(timer)
    this.throttle = this.waitTimer = this.readyTimer = undefined
    this.stopStream?.()
    this.stopStream = undefined
  }

  /** The view as last read. */
  view(): MeshView {
    return this.mesh
  }

  /** Whether the view lists a node's browsers. */
  listed(fingerprint: string): boolean {
    return this.mesh.nodes.has(fingerprint)
  }

  /**
   * The browsers a pool machine's node is pushed, read at each push: its
   * pool's counts, or none once its pool is gone. Undefined for any other
   * node.
   */
  poolBrowsers(fingerprint: string): PoolBrowsers | undefined {
    const pool = this.options.pools.ownerOf(fingerprint)
    if (pool == null) return undefined
    // Its pool is gone: its engine withdraws every browser.
    const counts = defaultSettings(this.options.pools.pool(pool)?.browsers)
    return { pool, counts }
  }

  /** The waiting leases, in arrival order. */
  waiters(): readonly Waiter[] {
    return this.waiting
  }

  /** A lease starts waiting: the demand is counted again. */
  addWaiter(waiter: Waiter): void {
    if (this.stopped) return
    this.waiting.push(waiter)
    this.want()
    this.arm()
  }

  /** A lease stops waiting (answered, timed out or closed). */
  dropWaiter(waiter: Waiter): void {
    const index = this.waiting.indexOf(waiter)
    if (index < 0) return
    this.waiting.splice(index, 1)
    this.want()
    this.arm()
  }

  /**
   * Counts the waiters per set, leaves out those the view's free browsers
   * serve, and asks the pools for the rest: their answer is each waiter's
   * reason. Returns at once with no waiter.
   */
  want(): void {
    if (this.waiting.length === 0 || this.stopped) return
    try {
      const demand: BrowserDemand = {}
      for (const waiter of this.waiting) {
        const entry = (demand[waiter.set] ??= { waiting: 0, paidWaiting: 0 })
        entry.waiting++
        if (waiter.paid) entry.paidWaiting++
      }
      // A free browser the view lists takes a waiter before a machine
      // starts for it: the most capable sets first, as they are walked.
      if (!this.mesh.unreadable) {
        const free = defaultSettings()
        for (const node of this.mesh.nodes.values())
          for (const set of BROWSER_SETS) free[set] += node.free[set]
        for (const set of [...BROWSER_SETS].reverse()) {
          const entry = demand[set]
          if (entry == null) continue
          entry.waiting -= takeBrowsers(free, set, entry.waiting)
          entry.paidWaiting = Math.min(entry.paidWaiting, entry.waiting)
        }
      }
      const answers = this.options.pools.browserDemand(demand, (fingerprint) =>
        this.listed(fingerprint),
      )
      for (const waiter of this.waiting) {
        const answer = answers[waiter.set]
        if (answer == null) continue
        waiter.reason = answer.reason
        waiter.pool = answer.pool
      }
    } catch (error) {
      this.failed('demand', error)
    }
  }

  /**
   * Asks for a refresh: one starts now unless one is running or started
   * within 300 ms, which folds this one into a single trailing refresh.
   */
  requestRefresh(): void {
    if (this.stopped || this.engine == null) return
    if (this.refreshing) {
      this.trailing = true
      return
    }
    if (this.throttle != null) return
    const wait = this.lastStart + REFRESH_THROTTLE_MS - this.clock.now()
    if (wait > 0) {
      this.throttle = this.clock.setTimeout(() => {
        this.throttle = undefined
        this.requestRefresh()
      }, wait)
      return
    }
    void this.refresh()
  }

  /** Follows the mesh's events while a browser pool is stored. */
  private follow(): void {
    if (this.stopped || this.engine == null) return
    const wanted = this.options.pools.pools().some(isBrowserPool)
    if (wanted && this.stopStream == null)
      this.stopStream = this.engine.meshEvents(
        (event) => this.onEvent(event),
        // Each connect, the first included, reads what it missed.
        () => this.requestRefresh(),
      )
    else if (!wanted && this.stopStream != null) {
      this.stopStream()
      this.stopStream = undefined
    }
  }

  /** A lease or device event of a browser on a live pool machine asks for a refresh; any other is dropped. */
  private onEvent(event: EngineEvent): void {
    if (!event.type.startsWith('lease.') && !event.type.startsWith('device.'))
      return
    const device = event.device
    if (device == null || !device.startsWith('browser-')) return
    const at = device.lastIndexOf('@')
    if (at < 0) return
    if (!this.machineHubs().has(device.slice(at + 1))) return
    this.requestRefresh()
  }

  /** The live pool machines by mesh name, read once until something changes. */
  private machineHubs(): Map<string, { fingerprint: string; pool: string }> {
    if (this.hubs != null) return this.hubs
    const hubs = new Map<string, { fingerprint: string; pool: string }>()
    for (const machine of this.options.pools.liveBrowserNodes()) {
      const name = this.options.registry.get(machine.fingerprint)?.meshName
      if (name != null) hubs.set(name, machine)
    }
    this.hubs = hubs
    return hubs
  }

  /**
   * Reads the devices (browsers only, `platform=web`, from the router's
   * cache) and the leases (fresh, `no-cache`) in parallel. Before the
   * engine runs it reads nothing: the next timer or stream connect asks
   * again.
   */
  private async refresh(): Promise<void> {
    const engine = this.engine
    if (engine == null || engine.status().state !== 'running') return
    this.refreshing = true
    this.lastStart = this.clock.now()
    // A machine that paired or retired since the last read.
    this.hubs = undefined
    try {
      const [devices, leases] = await Promise.all([
        engine.admin('GET', '/v1/devices?platform=web', {
          timeoutMs: READ_TIMEOUT_MS,
        }),
        engine.admin('GET', '/v1/leases', {
          timeoutMs: READ_TIMEOUT_MS,
          headers: { 'Cache-Control': 'no-cache' },
        }),
      ])
      if (!this.stopped) this.read(devices, leases)
    } catch (error) {
      if (!this.stopped) {
        if (!this.mesh.unreadable)
          this.options.log(
            `Browser pools: the mesh's browsers could not be read: ${(error as Error).message}`,
          )
        this.mesh.unreadable = true
      }
    } finally {
      this.refreshing = false
    }
    if (this.stopped) return
    this.want()
    this.arm()
    if (this.trailing) {
      this.trailing = false
      this.requestRefresh()
    }
  }

  /** Builds the view from the two listings: each pool machine's browsers per set. */
  private read(
    devicesAnswer: { status: number; body: string },
    leasesAnswer: { status: number; body: string },
  ): void {
    const devices = listing(devicesAnswer, 'devices')
    const leases = listing(leasesAnswer, 'leases')
    const leased = new Set<string>()
    for (const lease of leases.items) {
      const id = typeof lease.device === 'string' ? splitId(lease.device) : null
      if (id != null) leased.add(`${id.local}@${id.hub}`)
    }
    const hubs = this.machineHubs()
    const nodes = new Map<string, ViewNode>()
    for (const device of devices.items) {
      if (device.kind !== 'browser' || typeof device.id !== 'string') continue
      const id = splitId(device.id, device.hub)
      if (id == null) continue
      const machine = hubs.get(id.hub)
      if (machine == null) continue
      const set = setOf(id.local, device.features)
      if (set == null) continue
      let node = nodes.get(machine.fingerprint)
      if (node == null) {
        node = {
          fingerprint: machine.fingerprint,
          pool: machine.pool,
          hub: id.hub,
          offered: defaultSettings(),
          leased: defaultSettings(),
          free: defaultSettings(),
          browsers: [],
        }
        nodes.set(machine.fingerprint, node)
      }
      const qualified = `${id.local}@${id.hub}`
      const offered = device.ready === true && device.state !== 'withdrawn'
      const isLeased = leased.has(qualified)
      node.browsers.push({ id: qualified, set, offered, leased: isLeased })
      if (offered) node.offered[set]++
      if (isLeased) node.leased[set]++
      if (offered && !isLeased) node.free[set]++
    }
    this.mesh.nodes = nodes
    this.mesh.unreachable = new Set([
      ...devices.unreachable,
      ...leases.unreachable,
    ])
    this.mesh.unreadable = false
    this.mesh.at = this.options.now()
  }

  /** Keeps the 5 s timer while a lease waits and the 30 s one while a pool machine is ready; stops each otherwise. */
  private arm(): void {
    if (this.stopped || this.engine == null) return
    try {
      this.armTimers()
    } catch (error) {
      this.failed('timer', error)
    }
  }

  private armTimers(): void {
    const waiting = this.waiting.length > 0
    if (waiting && this.waitTimer == null)
      this.waitTimer = this.clock.setTimeout(() => {
        this.waitTimer = undefined
        this.requestRefresh()
        this.arm()
      }, WAITING_REFRESH_MS)
    else if (!waiting && this.waitTimer != null) {
      this.clock.clearTimeout(this.waitTimer)
      this.waitTimer = undefined
    }
    const ready = this.options.pools.browserNodes().length > 0
    if (ready && this.readyTimer == null)
      this.readyTimer = this.clock.setTimeout(() => {
        this.readyTimer = undefined
        this.requestRefresh()
        this.arm()
      }, READY_REFRESH_MS)
    else if (!ready && this.readyTimer != null) {
      this.clock.clearTimeout(this.readyTimer)
      this.readyTimer = undefined
    }
  }

  private failed(what: string, error: unknown): void {
    this.options.log(
      `Browser pools: the ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
