import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { EngineClock, EngineEvent } from '../node/engine.js'
import {
  failure,
  sendAnswer,
  type LeaseForward,
  type LeaseHook,
  type LeaseRequest,
  type TryAnswer,
} from '../node/testDevices.js'
import {
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  type BrowserCounts,
  type BrowserSet,
  type LeaseWait,
} from '../shared/api/testDevices.js'
import {
  isBrowserPool,
  onVmHost,
  type BrowserDemand,
  type DrainAnswer,
  type PoolSetting,
  type Pools,
} from './cloud/pools.js'
import {
  defaultSettings,
  END_OF_LIFE_MS,
  servingCount,
  takeBrowsers,
} from './nodeBrowsers.js'
import type { NodeDevices, PoolBrowsers } from './nodeDevices.js'
import type { NodeRegistry } from './nodes.js'
import { can } from './permissions.js'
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
    | 'keepMade'
    | 'countsFor'
    | 'keepsBrowsers'
    | 'ruledOut'
    | 'ownerOf'
    | 'pool'
    | 'endOf'
  >
  registry: Pick<NodeRegistry, 'get' | 'link'>
  /** Pushes a node its browsers again, and a drain's push now. */
  nodeDevices: Pick<NodeDevices, 'schedulePush' | 'pushApplied'>
  /** The master's time, which stamps the view. */
  now: () => number
  log: (line: string) => void
  /** The refreshes' timers; Node's, unref'd, by default. */
  clock?: EngineClock
  /**
   * A waiting lease's actor as it stands now (`MasterKeys.current`):
   * undefined once its key or account may no longer act. Without it the
   * actor is taken as it arrived.
   */
  actorNow?: (actor: Actor) => Actor | undefined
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
  /** The bytes each try forwards, and how. */
  bytes?: Buffer
  forward?: LeaseForward
  /** When it started waiting, by the master's clock. */
  started?: number
  /** Its deadline's timer. */
  timer?: unknown
  /** A try is in flight. */
  trying?: boolean
  /** Its deadline passed while a try was in flight. */
  due?: boolean
  /**
   * The final answer (a 403 for an actor that may no longer lease, a 404
   * for a set its probes ruled out) found while a try was in flight: it
   * ends the wait once that try returns, unless the try granted.
   */
  held?: TryAnswer
  /** The owner hub its last unknown try named. */
  hub?: string
}

/** How a forwarded try answered (§5 Answers to a try). */
type TryKind = 'grant' | 'miss' | 'unknown' | 'final'

/** A try's answer: a grant, a definite miss, an unknown outcome, or any other final answer. */
export function tryKind(answer: TryAnswer | undefined): TryKind {
  // Cut off, or never connected: an owner may have granted it.
  if (answer == null) return 'unknown'
  if (answer.status === 200) return 'grant'
  const code = errorOf(answer)?.code
  if (code === 'DEVICE_NOT_FOUND' || code === 'DEVICE_IN_USE') return 'miss'
  if (code === 'PEER_UNAVAILABLE' || code === 'DAEMON_UNAVAILABLE')
    return 'unknown'
  // The proxy's own 503 while the engine restarts, or a bare 502.
  if (answer.status >= 500 && code == null) return 'unknown'
  return 'final'
}

/** The envelope's error of an answer, if its body has one. */
function errorOf(
  answer: TryAnswer,
): { code?: string; details?: Record<string, unknown> } | undefined {
  try {
    const body = JSON.parse(answer.body.toString('utf8')) as {
      error?: unknown
    }
    const error = body?.error
    if (error == null || typeof error !== 'object') return undefined
    const { code, details } = error as { code?: unknown; details?: unknown }
    return {
      ...(typeof code === 'string' ? { code } : {}),
      ...(details != null && typeof details === 'object'
        ? { details: details as Record<string, unknown> }
        : {}),
    }
  } catch {
    return undefined
  }
}

/** How long a browser lease waits when it names no `waitSec`. */
export const DEFAULT_WAIT_SEC = 600
/** The most leases one actor may have waiting, and the most in all. */
export const MAX_WAITERS_PER_ACTOR = 20
export const MAX_WAITERS = 200
/** How long a finished wait's grant is kept for a retry under its id. */
export const REPLAY_MS = 10 * 60_000
/** A view older than this is stale: the 5 s timer tries each set's head waiter. */
export const STALE_VIEW_MS = 2 * 60_000

/** A wait's key: its actor and request id. */
/** The proxy's answer to a forward that never connected or was cut off. */
const noAnswer = (): TryAnswer => ({
  status: 502,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: Buffer.from(
    JSON.stringify({ error: 'The device engine did not answer' }),
  ),
})

const keyOf = (actor: Actor, requestId: string): string =>
  `${actor.label}\n${requestId}`

/** At most one refresh starts in this long. */
export const REFRESH_THROTTLE_MS = 300
/** How often the view is read while a lease waits. */
export const WAITING_REFRESH_MS = 5_000
/** How often the view is read while a browser pool machine is ready. */
export const READY_REFRESH_MS = 30_000
/** How long one admin read may take. */
const READ_TIMEOUT_MS = 15_000
/** A pool machine's lease cap ends this long before its end, less the reservation lead. */
export const LEASE_END_MARGIN_SECONDS = 480
/** The shortest lease cap pushed (only under 9 minutes, when nothing is offered). */
export const MIN_LEASE_SECONDS = 60
/** How far ahead a reservation on a pool machine may start. */
export const POOL_RESERVATION_LEAD_SECONDS = 60
/** How often the pool machines' remaining life is checked. */
export const LIFE_TICK_MS = 60_000
/** A pool machine pushed this long ago gets its shrunken cap pushed again. */
export const REPUSH_MS = 4 * 60_000
/**
 * How long a drain waits after its push applied before it reads the
 * machine's leases: longer than the engine's one-second config cache, so
 * a lease the engine granted on the old counts is listed by then.
 */
export const DRAIN_SETTLE_MS = 2_000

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

/**
 * An engine listing's items and the hubs that did not answer it. A hub the
 * engine lists from its last good answer (`stale`) did not answer either:
 * it is unreachable here, and none of its stale items is listed.
 */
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
  const hubs = (peers: unknown): string[] =>
    Array.isArray(peers)
      ? peers
          .map((peer) => (peer as { hub?: unknown } | null)?.hub)
          .filter((hub): hub is string => typeof hub === 'string')
      : []
  return {
    items: items.filter(
      (item): item is Record<string, unknown> =>
        item != null && typeof item === 'object' && item.stale !== true,
    ),
    unreachable: [...hubs(body.unreachable), ...hubs(body.stale)],
  }
}

/**
 * The browser pools' side of the master: a view of the browsers on pool
 * machines, read from the master engine's device and lease listings, and
 * the leases waiting for one, whose demand starts pool machines.
 *
 * Reads are bounded: the mesh event stream is followed only while a
 * browser pool is stored or a browser machine keeps its browsers; an event
 * asks for a refresh only when it is a lease or device event of a browser on
 * a live pool machine; refreshes are single-flight, at most one per 300 ms,
 * with requests in between folded into one trailing refresh; timers refresh
 * every 5 s while a lease waits and every 30 s while a pool machine is
 * ready. One refresh is two admin reads. With no engine attached it reads
 * nothing.
 */
export class BrowserPools {
  private engine: BrowserPoolsEngine | undefined
  /** The drains' leases read under way, and the one queued behind it that drains asking now join. */
  private leasesReading: Promise<Listing | undefined> | undefined
  private leasesQueued: Promise<Listing | undefined> | undefined
  private stopped = false
  private stopStream: (() => void) | undefined
  private refreshing = false
  private trailing = false
  private lastStart = Number.NEGATIVE_INFINITY
  private throttle: unknown
  private waitTimer: unknown
  private readyTimer: unknown
  private lifeTimer: unknown
  /** The pool machines' nodes draining before their retire: they offer nothing. */
  private readonly draining = new Set<string>()
  /** When each pool machine's node was last pushed its counts, and whether it was near its end then. */
  private readonly lastPush = new Map<string, { at: number; ending: boolean }>()
  /** When each pool machine's node was first found with no open link, until one is found. */
  private readonly closedSince = new Map<string, number>()
  /** The live pool machines by mesh name; undefined until read again. */
  private hubs: Map<string, { fingerprint: string; pool: string }> | undefined
  private readonly clock: EngineClock
  private readonly waiting: Waiter[] = []
  /** The live waiters by actor and request id. */
  private readonly live = new Map<string, Waiter>()
  /**
   * Waits dropped when their client left, by actor and request id, kept
   * 10 minutes: the try count a retry under the same id starts from, so
   * it does not walk the ids that wait already used.
   */
  private readonly resumes = new Map<string, { n: number; until: number }>()
  /** Finished waits' grants, by actor and request id, kept 10 minutes. */
  private readonly replays = new Map<
    string,
    { answer: TryAnswer; until: number }
  >()
  private passing = false
  /** A pass was asked for while one ran: run once after it (a tick when any asking was). */
  private passAgain: { tick: boolean } | undefined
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
   * the first browser pool and stops with the last, once no browser
   * machine keeps its browsers. Never throws, since the save is already
   * stored when it runs.
   */
  cloudChanged(): void {
    if (this.stopped) return
    try {
      // A browser machine's counts follow its pool until it stops being a browser pool.
      this.options.pools.keepMade()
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
    // Its pool may be a build pool by now.
    this.follow()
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
    for (const timer of [
      this.throttle,
      this.waitTimer,
      this.readyTimer,
      this.lifeTimer,
    ])
      if (timer != null) this.clock.clearTimeout(timer)
    this.throttle =
      this.waitTimer =
      this.readyTimer =
      this.lifeTimer =
        undefined
    this.stopStream?.()
    this.stopStream = undefined
    // Every open wait ends now; a client's retry under its id waits anew
    // on the restarted master.
    for (const waiter of [...this.waiting])
      this.finish(
        waiter,
        failure(503, 'BUSY', 'The master is shutting down', {
          set: waiter.set,
        }),
        false,
      )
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
   * Whether a pool machine's node is in use, so it does not retire: the
   * view lists a lease on one of its browsers, a reservation not yet
   * started included. For a browser pool machine an unknown counts too:
   * a view that is unreadable or older than 2 minutes, or one whose
   * reads named its hub unreachable, until its link has been closed for
   * longer than its pool's `ttlMinutes` (a dead machine then retires
   * idle). Makes no engine read. A master with no engine reads no view,
   * and holds nothing.
   */
  holds(fingerprint: string): boolean {
    const node = this.mesh.nodes.get(fingerprint)
    if (node?.browsers.some((browser) => browser.leased) === true) return true
    if (this.engine == null) return false
    const pool = this.options.pools.ownerOf(fingerprint)
    if (pool == null || this.deadFor(fingerprint, pool)) return false
    if (this.stale()) return true
    const hub = this.options.registry.get(fingerprint)?.meshName
    return hub != null && this.mesh.unreachable.has(hub)
  }

  /** The view cannot be trusted: never read, its last read failed, or it is older than 2 minutes. */
  private stale(): boolean {
    return (
      this.mesh.unreadable ||
      this.mesh.at == null ||
      this.options.now() - this.mesh.at > STALE_VIEW_MS
    )
  }

  /**
   * Whether a pool machine's node has had no open link for longer than
   * its pool's `ttlMinutes`; notes when its link was first found closed,
   * and forgets it once a link is found.
   */
  private deadFor(fingerprint: string, pool: string): boolean {
    if (this.options.registry.link(fingerprint) != null) {
      this.closedSince.delete(fingerprint)
      return false
    }
    const now = this.options.now()
    const since = this.closedSince.get(fingerprint) ?? now
    this.closedSince.set(fingerprint, since)
    const ttl = this.options.pools.pool(pool)?.ttlMinutes ?? 0
    return now - since > ttl * 60_000
  }

  /** Notes, for every live pool machine's node, whether its link is open, and forgets the machines gone. */
  private trackLinks(): void {
    const live = this.options.pools.liveBrowserNodes()
    this.forget(live)
    for (const machine of live) this.deadFor(machine.fingerprint, machine.pool)
  }

  /** Forgets the closed links, pushes and drains of pool machines no longer live. */
  private forget(
    live: Array<{
      fingerprint: string
    }> = this.options.pools.liveBrowserNodes(),
  ): void {
    const kept = new Set(live.map((machine) => machine.fingerprint))
    for (const noted of [this.closedSince, this.lastPush])
      for (const fingerprint of noted.keys())
        if (!kept.has(fingerprint)) noted.delete(fingerprint)
    for (const fingerprint of this.draining)
      if (!kept.has(fingerprint)) this.draining.delete(fingerprint)
  }

  /**
   * The browsers a pool machine's node is pushed, read at each push
   * (`push` true) and for its view: its pool's counts (those it had when
   * its pool stopped offering browsers), or none while it
   * drains, within 10 minutes of its end, or once its pool is gone. Its
   * leases are capped at `max(60, remaining seconds − 480)` and its
   * reservations start at most 60 s ahead, so none ends after the
   * machine does. Undefined for any other node.
   */
  poolBrowsers(fingerprint: string, push = false): PoolBrowsers | undefined {
    const pool = this.options.pools.ownerOf(fingerprint)
    if (pool == null) return undefined
    const end = this.options.pools.endOf(fingerprint)
    const now = this.options.now()
    const remaining = end == null ? undefined : end - now
    const ending = remaining != null && remaining < END_OF_LIFE_MS
    const counts =
      ending || this.draining.has(fingerprint)
        ? defaultSettings()
        : defaultSettings(this.options.pools.countsFor(fingerprint))
    if (push) this.lastPush.set(fingerprint, { at: now, ending })
    return {
      pool,
      counts,
      ...(remaining == null
        ? {}
        : {
            leaseMaxSeconds: Math.max(
              MIN_LEASE_SECONDS,
              Math.floor(remaining / 1000) - LEASE_END_MARGIN_SECONDS,
            ),
          }),
      reservationLeadSeconds: POOL_RESERVATION_LEAD_SECONDS,
    }
  }

  /** A pool machine's offered and leased browsers, as the view last listed them. */
  machineBrowsers(
    fingerprint: string,
  ): { offered: BrowserCounts; leased: BrowserCounts } | undefined {
    const node = this.mesh.nodes.get(fingerprint)
    return node == null
      ? undefined
      : { offered: { ...node.offered }, leased: { ...node.leased } }
  }

  /**
   * Drains a pool machine's node before its retire: it is marked
   * draining, so its push offers nothing. With no open link, no engine
   * there can hold a lease, and it answers `noLink` at once. Otherwise
   * the push must apply (`unapplied` when not), and after the engine's
   * config cache has expired the node's leases are read fresh: a lease
   * (`leased`), or a read that fails (`unread`), unmarks the node and
   * pushes its counts back. Else `withdrawn`.
   */
  async drain(fingerprint: string): Promise<DrainAnswer> {
    if (this.stopped) return 'unapplied'
    this.draining.add(fingerprint)
    if (this.options.registry.link(fingerprint) == null) return 'noLink'
    const applied = await this.options.nodeDevices
      .pushApplied(fingerprint)
      .catch(() => false)
    if (!applied) return this.undrain(fingerprint, 'unapplied')
    await new Promise<void>((resolve) =>
      this.clock.setTimeout(resolve, DRAIN_SETTLE_MS),
    )
    if (this.stopped) return 'unapplied'
    const leases = await this.leasesOn(fingerprint)
    if (leases == null) return this.undrain(fingerprint, 'unread')
    if (leases > 0) return this.undrain(fingerprint, 'leased')
    // The view sees its browsers withdrawn.
    this.requestRefresh()
    return 'withdrawn'
  }

  /** Ends a drain that did not finish: the node offers its browsers again. */
  private undrain(
    fingerprint: string,
    answer: 'unapplied' | 'leased' | 'unread',
  ): DrainAnswer {
    this.draining.delete(fingerprint)
    this.options.nodeDevices.schedulePush(fingerprint)
    return answer
  }

  /**
   * The lease entries, reservations included, on a node's devices, from a
   * fresh read (no cache) of the master engine's leases; undefined when
   * they cannot be read, or its hub is unreachable. With no engine the
   * master sees no lease, and answers 0.
   */
  private async leasesOn(fingerprint: string): Promise<number | undefined> {
    if (this.engine == null) return 0
    const hub = this.options.registry.get(fingerprint)?.meshName
    if (hub == null) return undefined
    const leases = await this.freshLeases()
    if (leases == null || leases.unreachable.includes(hub)) return undefined
    return leases.items.filter(
      (lease) =>
        typeof lease.device === 'string' &&
        splitId(lease.device, lease.hub)?.hub === hub,
    ).length
  }

  /**
   * A leases read that starts after the caller asked for it, shared by
   * every drain that asks before it starts: one starts on the next turn,
   * or once the read under way has answered, so the drains a lane runs
   * together cost one read (1 + H peer requests), whatever their number.
   */
  private freshLeases(): Promise<Listing | undefined> {
    if (this.leasesQueued != null) return this.leasesQueued
    const queued = (this.leasesReading ?? Promise.resolve())
      .then(
        async () => await new Promise<void>((resolve) => setImmediate(resolve)),
      )
      .then(async () => {
        this.leasesQueued = undefined
        const reading = this.readLeases()
        this.leasesReading = reading
        try {
          return await reading
        } finally {
          if (this.leasesReading === reading) this.leasesReading = undefined
        }
      })
    this.leasesQueued = queued
    return queued
  }

  /** The master engine's leases, read with no cache; undefined when they cannot be read. */
  private async readLeases(): Promise<Listing | undefined> {
    const engine = this.engine
    if (engine == null || engine.status().state !== 'running') return undefined
    try {
      return listing(
        await engine.admin('GET', '/v1/leases', {
          timeoutMs: READ_TIMEOUT_MS,
          headers: { 'Cache-Control': 'no-cache' },
        }),
        'leases',
      )
    } catch {
      return undefined
    }
  }

  /**
   * Every 60 s while a pool machine is ready: a machine that crossed into
   * its last 10 minutes, or was last pushed 4 minutes ago or more, is
   * pushed again, so its shrinking lease cap reaches it at most 5 minutes
   * apart. Forgets the machines gone.
   */
  private lifeTick(): void {
    this.forget()
    const now = this.options.now()
    for (const fingerprint of this.options.pools.browserNodes()) {
      const end = this.options.pools.endOf(fingerprint)
      if (end == null) continue
      const last = this.lastPush.get(fingerprint)
      const ending = end - now < END_OF_LIFE_MS
      if (
        last == null ||
        (ending && !last.ending) ||
        now - last.at >= REPUSH_MS
      )
        this.options.nodeDevices.schedulePush(fingerprint)
    }
  }

  /** The waiting leases, in arrival order. */
  waiters(): readonly Waiter[] {
    return this.waiting
  }

  /** A lease starts waiting: the demand is counted again. */
  addWaiter(waiter: Waiter): void {
    if (this.stopped) return
    this.waiting.push(waiter)
    this.live.set(keyOf(waiter.actor, waiter.requestId), waiter)
    this.want()
    this.arm()
  }

  /** A lease stops waiting (answered, timed out or closed). */
  dropWaiter(waiter: Waiter): void {
    if (!this.remove(waiter)) return
    this.want()
    this.arm()
  }

  /** Takes a waiter out of the list, its key and its deadline; false when it was not in it. */
  private remove(waiter: Waiter): boolean {
    const index = this.waiting.indexOf(waiter)
    if (index < 0) return false
    this.waiting.splice(index, 1)
    const key = keyOf(waiter.actor, waiter.requestId)
    if (this.live.get(key) === waiter) this.live.delete(key)
    if (waiter.timer != null) this.clock.clearTimeout(waiter.timer)
    waiter.timer = undefined
    return true
  }

  /** The lease hook the master's `/api/v2/test-devices` routes call. */
  hook(): LeaseHook {
    return {
      lease: async (request) => await this.lease(request),
      wait: (actor, requestId) => this.waitOf(actor, requestId),
    }
  }

  /**
   * A browser lease. A grant kept under its actor and request id is
   * replayed, and a live wait under them is joined. Otherwise its first
   * try goes as `<id>.1` (the client's id, or `mason-wait-<uuid>`): a
   * grant or a final answer goes back as is, and a miss, or an unknown
   * outcome, waits when the set has a matching browser pool and its
   * `waitSec` (600 by default) is above 0. Every matching pool ruled out
   * by its probe record is 404; only paid pools, none of whose ready
   * machines offers the set, for an actor without `testDevices.cloud`, is
   * 403; past the waiter caps it is 503 BUSY.
   */
  private async lease(request: LeaseRequest): Promise<void> {
    const { actor, res, set } = request
    if (this.stopped) {
      sendAnswer(
        res,
        failure(503, 'BUSY', 'The master is shutting down', { set }),
      )
      return
    }
    if (request.requestId != null && this.joined(request)) return
    const requestId = request.requestId ?? `mason-wait-${randomUUID()}`
    const start = this.resumeAt(actor, requestId)
    const first = await request.forward(request.bytes, `${requestId}.${start}`)
    const kind = tryKind(first)
    if (kind === 'grant' || kind === 'final' || this.stopped) {
      this.answerFirst(res, first)
      return
    }
    // An unknown outcome that does not wait goes back as is, and a retry
    // under the same id resumes the try a hub may have granted.
    const resume = (): void => {
      if (kind === 'unknown' && request.requestId != null)
        this.keepResume(actor, requestId, start)
    }
    // The client left during the try: nothing waits for it.
    if (res.destroyed) {
      resume()
      return
    }
    // Asked again under the same id while this try ran.
    if (request.requestId != null && this.joined(request)) return
    const waitSec = request.waitSec ?? DEFAULT_WAIT_SEC
    const may = waitSec > 0 ? this.mayWait(set, actor) : 'miss'
    if (may === 'miss') {
      resume()
      this.answerFirst(res, first)
      return
    }
    if (may !== 'wait') {
      // A refusal replaces a miss; an unknown outcome goes back as is.
      resume()
      this.answerFirst(res, kind === 'miss' ? may : first)
      return
    }
    const mine = this.waiting.filter(
      (waiter) => waiter.actor.label === actor.label,
    ).length
    if (mine >= MAX_WAITERS_PER_ACTOR || this.waiting.length >= MAX_WAITERS) {
      if (kind === 'unknown') {
        resume()
        this.answerFirst(res, first)
        return
      }
      sendAnswer(
        res,
        failure(
          503,
          'BUSY',
          `Too many browser leases are waiting (${mine >= MAX_WAITERS_PER_ACTOR ? mine : this.waiting.length}); try again later`,
          { set },
        ),
      )
      return
    }
    const now = this.options.now()
    const waiter: Waiter = {
      id: randomUUID(),
      actor,
      paid: can(actor, 'testDevices.cloud'),
      set,
      requestId,
      deadline: now + waitSec * 1000,
      body: request.body,
      responses: new Set(),
      n: kind === 'miss' ? start + 1 : start,
      unknown: kind === 'unknown',
      reason: `Waiting for a free ${BROWSER_SET_LABELS[set]} browser`,
      bytes: request.bytes,
      forward: request.forward,
      started: now,
    }
    this.noteHub(waiter, first)
    this.listen(waiter, res)
    waiter.timer = this.clock.setTimeout(() => {
      waiter.timer = undefined
      void this.expire(waiter)
    }, waitSec * 1000)
    this.addWaiter(waiter)
  }

  /** Answers a lease that does not wait, an unconnected forward as the proxy does. */
  private answerFirst(
    res: ServerResponse,
    answer: TryAnswer | undefined,
  ): void {
    sendAnswer(res, answer ?? noAnswer())
  }

  /** Replays a kept grant, or joins a live wait, under the request's actor and id. */
  private joined(request: LeaseRequest): boolean {
    const key = keyOf(request.actor, request.requestId ?? '')
    this.pruneReplays()
    const replay = this.replays.get(key)
    if (replay != null) {
      sendAnswer(request.res, replay.answer, { 'X-Maestro-Replayed': 'true' })
      return true
    }
    const waiter = this.live.get(key)
    if (waiter == null) return false
    this.listen(waiter, request.res)
    return true
  }

  /**
   * A response waits on a waiter. A waiter whose last response closes is
   * dropped, once any try under way has returned: until then a retry
   * under the same id joins it, and gets that try's grant.
   */
  private listen(waiter: Waiter, res: ServerResponse): void {
    waiter.responses.add(res)
    res.on('close', () => {
      if (res.writableFinished) return
      waiter.responses.delete(res)
      if (waiter.responses.size === 0 && waiter.trying !== true)
        this.abandon(waiter)
    })
  }

  /** Drops a waiter its clients left, keeping its try count for a retry under its id. */
  private abandon(waiter: Waiter): void {
    if (!this.waiting.includes(waiter)) return
    this.keepResume(waiter.actor, waiter.requestId, waiter.n)
    this.dropWaiter(waiter)
  }

  /** Keeps a try count 10 minutes, for a retry under the actor and request id to start at. */
  private keepResume(actor: Actor, requestId: string, n: number): void {
    this.pruneReplays()
    this.resumes.set(keyOf(actor, requestId), {
      n,
      until: this.options.now() + REPLAY_MS,
    })
  }

  /** The try a lease under an actor and request id starts at: a dropped wait's next, else 1. */
  private resumeAt(actor: Actor, requestId: string): number {
    const key = keyOf(actor, requestId)
    const resume = this.resumes.get(key)
    this.resumes.delete(key)
    return resume != null && resume.until > this.options.now() ? resume.n : 1
  }

  /**
   * Whether a miss for a set waits: `miss` when no browser pool's own
   * counts offer it, a 404 when every one is ruled out by its probe
   * record, a 403 when the rest are paid, the actor may not start one and
   * no ready machine of them offers the set, else `wait`.
   */
  private mayWait(set: BrowserSet, actor: Actor): 'wait' | 'miss' | TryAnswer {
    const matching = this.matching(set)
    if (matching.length === 0) return 'miss'
    const open = matching.filter(
      (pool) => this.options.pools.ruledOut(pool, set) == null,
    )
    if (open.length === 0) return this.ruledOutAnswer(matching[0]!, set)
    if (
      !can(actor, 'testDevices.cloud') &&
      open.every((pool) => !onVmHost(pool)) &&
      ![...this.mesh.nodes.values()].some(
        (node) =>
          open.some((pool) => pool.name === node.pool) &&
          servingCount(node.offered, set) > 0,
      )
    )
      return failure(
        403,
        'FORBIDDEN',
        `Starting a ${open[0]!.name} machine needs the testDevices.cloud permission`,
        { pool: open[0]!.name, set },
      )
    return 'wait'
  }

  /** The browser pools whose own counts offer a set, in listed order. */
  private matching(set: BrowserSet): PoolSetting[] {
    return this.options.pools
      .pools()
      .filter(
        (pool) =>
          isBrowserPool(pool) &&
          pool.browsers != null &&
          servingCount(pool.browsers, set) > 0,
      )
  }

  /** The 404 for a set every matching pool's probe record rules out. */
  private ruledOutAnswer(pool: PoolSetting, set: BrowserSet): TryAnswer {
    return failure(
      404,
      'DEVICE_NOT_FOUND',
      this.options.pools.ruledOut(pool, set) ??
        `The ${pool.name} pool's machines offer no ${BROWSER_SET_LABELS[set]} browsers`,
      { pool: pool.name, set },
    )
  }

  /** The actor's own live wait under a request id, as the waits route answers it. */
  private waitOf(actor: Actor, requestId: string): LeaseWait | undefined {
    const waiter = this.live.get(keyOf(actor, requestId))
    if (waiter == null) return undefined
    const now = this.options.now()
    return {
      set: waiter.set,
      reason: waiter.reason ?? '',
      ...(waiter.pool == null ? {} : { pool: waiter.pool }),
      waitedSec: Math.max(
        0,
        Math.floor((now - (waiter.started ?? now)) / 1000),
      ),
      deadline: new Date(waiter.deadline).toISOString(),
    }
  }

  /**
   * Records the owner hub an unknown answer names; one that names none (a
   * restarting engine, a cut connection) leaves the last one named.
   */
  private noteHub(waiter: Waiter, answer: TryAnswer | undefined): void {
    const hub = answer == null ? undefined : errorOf(answer)?.details?.hub
    if (typeof hub === 'string' && hub !== '') waiter.hub = hub
  }

  /**
   * Ends a wait with an answer, to every open response; a grant is kept
   * 10 minutes for a retry under its id, and its device is marked leased
   * in the view until the next read. A wait that ends on an unknown
   * outcome keeps its try count instead, so a retry under its id resumes
   * the try a hub may have granted.
   */
  private finish(waiter: Waiter, answer: TryAnswer, recount = true): void {
    if (answer.status === 200) {
      this.pruneReplays()
      this.replays.set(keyOf(waiter.actor, waiter.requestId), {
        answer,
        until: this.options.now() + REPLAY_MS,
      })
      this.markLeased(answer)
    } else if (waiter.unknown)
      this.keepResume(waiter.actor, waiter.requestId, waiter.n)
    const responses = [...waiter.responses]
    waiter.responses.clear()
    if (recount) this.dropWaiter(waiter)
    else this.remove(waiter)
    for (const res of responses) sendAnswer(res, answer)
  }

  /**
   * Reads a waiter's actor as it stands now: its role, its permissions and
   * whether it may start a paid machine follow, and one that may no longer
   * lease (its key revoked or expired, its account disabled or removed,
   * its role lowered below `testDevices.lease`) ends the wait 403, or,
   * while a try is in flight, once that try returns (`held`). `seen` keeps
   * one read per actor across a pass over the waiters.
   */
  private mayStillLease(
    waiter: Waiter,
    seen?: Map<string, Actor | undefined>,
    recount = true,
  ): boolean {
    const read = this.options.actorNow
    if (read == null) return true
    const label = waiter.actor.label
    const actor =
      seen?.has(label) === true ? seen.get(label) : read(waiter.actor)
    seen?.set(label, actor)
    if (actor != null && can(actor, 'testDevices.lease')) {
      waiter.actor = actor
      waiter.paid = can(actor, 'testDevices.cloud')
      return true
    }
    const refusal = failure(
      403,
      'FORBIDDEN',
      'This caller may no longer lease test devices',
      { set: waiter.set },
    )
    if (waiter.trying === true) waiter.held = refusal
    else this.finish(waiter, refusal, recount)
    return false
  }

  /** Forgets the grants, and the dropped waits' try counts, kept longer than 10 minutes. */
  private pruneReplays(): void {
    const now = this.options.now()
    for (const [key, replay] of this.replays)
      if (replay.until <= now) this.replays.delete(key)
    for (const [key, resume] of this.resumes)
      if (resume.until <= now) this.resumes.delete(key)
  }

  /** Marks a grant's device leased in the view, from its answer. */
  private markLeased(answer: TryAnswer): void {
    let device: unknown
    try {
      device = (
        JSON.parse(answer.body.toString('utf8')) as {
          lease?: { device?: unknown }
        }
      )?.lease?.device
    } catch {
      return
    }
    if (typeof device !== 'string') return
    for (const node of this.mesh.nodes.values())
      for (const browser of node.browsers) {
        if (browser.id !== device || browser.leased) continue
        browser.leased = true
        node.leased[browser.set]++
        if (browser.offered) node.free[browser.set]--
        return
      }
  }

  /**
   * One try of a waiter: `<id>.<n>`. A grant or a final answer ends the
   * wait; a miss moves to the next id; an unknown outcome keeps it. A
   * final answer held, or a deadline passed, during the try is met after
   * it: a held one, after an unknown outcome, only once one more try
   * under the same id has not granted.
   */
  private async attempt(waiter: Waiter): Promise<TryKind> {
    if (waiter.forward == null || waiter.bytes == null) return 'miss'
    if (!this.mayStillLease(waiter)) return 'final'
    waiter.trying = true
    let answer: TryAnswer | undefined
    try {
      answer = await waiter.forward(
        waiter.bytes,
        `${waiter.requestId}.${waiter.n}`,
        waiter.actor,
      )
    } finally {
      waiter.trying = false
    }
    const kind = tryKind(answer)
    if (this.stopped) return kind
    const live = this.waiting.includes(waiter)
    if (kind === 'grant' || kind === 'final') waiter.unknown = false
    // A grant for a wait whose client left is kept for its retry.
    if (kind === 'grant' || (kind === 'final' && live)) {
      this.finish(waiter, answer!)
      return kind
    }
    if (kind === 'final') return kind
    if (kind === 'miss') {
      waiter.n++
      waiter.unknown = false
    } else {
      waiter.unknown = true
      this.noteHub(waiter, answer)
    }
    // A 403 or a probe's 404 found while the try ran.
    if (live && waiter.held != null) {
      if (kind === 'unknown') await this.retryUnknown(waiter)
      else this.finish(waiter, waiter.held)
      return kind
    }
    // Its clients left during the try, and none came back under its id.
    if (live && waiter.responses.size === 0) {
      this.abandon(waiter)
      return kind
    }
    // No pool offers its set any more: this try's answer is the last.
    if (live && this.matching(waiter.set).length === 0) {
      this.finish(waiter, answer ?? noAnswer())
      return kind
    }
    if (live && waiter.due === true) {
      waiter.due = false
      await this.expire(waiter)
    }
    return kind
  }

  /**
   * A waiter's deadline: one more try under the same id when its last
   * outcome was unknown, then 503 BUSY with what it waited for.
   */
  private async expire(waiter: Waiter): Promise<void> {
    if (this.stopped || !this.waiting.includes(waiter)) return
    if (waiter.trying === true) {
      waiter.due = true
      return
    }
    if (waiter.unknown) {
      waiter.timer = undefined
      if (await this.retryUnknown(waiter)) return
    }
    const now = this.options.now()
    const waitedSec = Math.max(
      0,
      Math.floor((now - (waiter.started ?? now)) / 1000),
    )
    const details: Record<string, unknown> = {
      ...(waiter.pool == null ? {} : { pool: waiter.pool }),
      set: waiter.set,
      waitedSec,
    }
    let message = waiter.reason ?? 'No browser came free'
    if (waiter.unknown) {
      message =
        waiter.hub == null
          ? "The lease's outcome is unknown"
          : `The lease's outcome at hub ${waiter.hub} is unknown`
      if (waiter.hub != null) details.hub = waiter.hub
    }
    this.finish(waiter, failure(503, 'BUSY', message, details))
  }

  /**
   * The one more try under the same id that a waiter whose last outcome
   * was unknown gets before its wait ends: a grant or a final answer ends
   * the wait, and so does a final answer held for it. True when the wait
   * ended (or the master stopped); false when it still waits, its last
   * outcome a miss or still unknown.
   */
  private async retryUnknown(waiter: Waiter): Promise<boolean> {
    if (!this.mayStillLease(waiter)) return true
    waiter.trying = true
    let answer: TryAnswer | undefined
    try {
      answer = await waiter.forward?.(
        waiter.bytes ?? Buffer.alloc(0),
        `${waiter.requestId}.${waiter.n}`,
        waiter.actor,
      )
    } finally {
      waiter.trying = false
    }
    if (this.stopped) return true
    const kind = tryKind(answer)
    if (kind === 'grant' || kind === 'final') {
      waiter.unknown = false
      this.finish(waiter, answer!)
      return true
    }
    if (!this.waiting.includes(waiter)) return true
    if (kind === 'unknown') this.noteHub(waiter, answer)
    else waiter.unknown = false
    if (waiter.held != null) {
      this.finish(waiter, waiter.held)
      return true
    }
    return false
  }

  /**
   * Asks for a retry pass: one runs now unless one is running, which runs
   * once more after it. A tick's pass (the 5 s timer) also tries each
   * waiter whose last outcome was unknown, and each set's head waiter
   * while the view is stale.
   */
  requestPass(tick = false): void {
    if (this.stopped || this.waiting.length === 0) return
    if (this.passing) {
      this.passAgain = { tick: tick || (this.passAgain?.tick ?? false) }
      return
    }
    void this.pass(tick)
  }

  /**
   * A retry pass: the sets from the most capable to the least, each set's
   * waiters in arrival order, one at a time, only while the view shows a
   * free browser serving the set that no earlier try of the pass took. On
   * a tick, a waiter whose last outcome was unknown is tried whatever the
   * view shows, and with a stale view (unreadable, or older than 2
   * minutes) each set's head waiter is tried. Each waiter of a set no
   * pool offers any more gets its one last try, whatever the view shows.
   */
  private async pass(tick: boolean): Promise<void> {
    this.passing = true
    try {
      const stale = this.stale()
      const free = defaultSettings()
      if (!stale)
        for (const node of this.mesh.nodes.values())
          for (const set of BROWSER_SETS) free[set] += node.free[set]
      for (const set of [...BROWSER_SETS].reverse()) {
        let head = true
        const last = this.matching(set).length === 0
        for (const waiter of this.waiting.filter((w) => w.set === set)) {
          if (this.stopped) return
          if (!this.waiting.includes(waiter) || waiter.trying === true) continue
          const first = head
          head = false
          if (last || (tick && waiter.unknown)) await this.attempt(waiter)
          else if (stale) {
            if (tick && first) await this.attempt(waiter)
          } else if (takeBrowsers(free, set, 1) === 1)
            await this.attempt(waiter)
        }
      }
    } catch (error) {
      this.failed('retry pass', error)
    } finally {
      this.passing = false
    }
    const again = this.passAgain
    this.passAgain = undefined
    if (again != null) this.requestPass(again.tick)
  }

  /**
   * Counts the waiters per set, leaves out those the view's free browsers
   * serve, and asks the pools for the rest: their answer is each waiter's
   * reason. Returns at once with no waiter.
   */
  want(): void {
    if (this.waiting.length === 0 || this.stopped) return
    // A waiter whose key or account may no longer lease ends now, and the
    // rest count with the permissions they have now: one read per actor.
    try {
      const now = new Map<string, Actor | undefined>()
      for (const waiter of [...this.waiting])
        this.mayStillLease(waiter, now, false)
    } catch (error) {
      this.failed('actor check', error)
    }
    if (this.waiting.length === 0) return
    // A probe that rules out every matching pool fails its set's waiters
    // now, once a try in flight returns, or, after an unknown outcome,
    // once one more try under the same id has not granted. A set no pool
    // offers any more (one removed, or saved without it) gives each
    // waiter one more try, then that try's answer, as a new lease gets:
    // the retry pass makes them one at a time.
    let lastTries = false
    try {
      for (const set of new Set(this.waiting.map((waiter) => waiter.set))) {
        const matching = this.matching(set)
        if (matching.length === 0) {
          lastTries = true
          continue
        }
        if (
          matching.some(
            (pool) => this.options.pools.ruledOut(pool, set) == null,
          )
        )
          continue
        const answer = this.ruledOutAnswer(matching[0]!, set)
        for (const waiter of this.waiting.filter((w) => w.set === set))
          if (waiter.trying === true) waiter.held = answer
          else if (waiter.unknown) {
            // A hub may have granted its last try: one more under the
            // same id first.
            waiter.held = answer
            this.retryUnknown(waiter).catch((error: unknown) =>
              this.failed('last try', error),
            )
          } else this.finish(waiter, answer, false)
      }
    } catch (error) {
      this.failed('probe check', error)
    }
    if (this.waiting.length === 0) return
    try {
      const demand: BrowserDemand = {}
      for (const waiter of this.waiting) {
        // One that ends when its try returns asks for no machine.
        if (waiter.held != null) continue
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
    if (lastTries) this.requestPass()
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

  /** Follows the mesh's events while a browser pool is stored or a browser machine keeps its browsers. */
  private follow(): void {
    if (this.stopped || this.engine == null) return
    const wanted =
      this.options.pools.pools().some(isBrowserPool) ||
      this.options.pools.keepsBrowsers()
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
    let grew = false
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
      if (!this.stopped) grew = this.read(devices, leases)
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
    try {
      this.trackLinks()
    } catch (error) {
      this.failed('link check', error)
    }
    this.want()
    this.arm()
    // A browser came free: the waiters it can serve are tried.
    if (grew) this.requestPass()
    if (this.trailing) {
      this.trailing = false
      this.requestRefresh()
    }
  }

  /**
   * Builds the view from the two listings: each pool machine's browsers
   * per set. True when a node's free browsers of some set grew.
   */
  private read(
    devicesAnswer: { status: number; body: string },
    leasesAnswer: { status: number; body: string },
  ): boolean {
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
    const before = this.mesh.nodes
    const grew = [...nodes.values()].some((node) =>
      BROWSER_SETS.some(
        (set) =>
          node.free[set] > (before.get(node.fingerprint)?.free[set] ?? 0),
      ),
    )
    this.mesh.nodes = nodes
    this.mesh.unreachable = new Set([
      ...devices.unreachable,
      ...leases.unreachable,
    ])
    this.mesh.unreadable = false
    this.mesh.at = this.options.now()
    return grew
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
        this.requestPass(true)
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
    if (ready && this.lifeTimer == null)
      this.lifeTimer = this.clock.setTimeout(() => {
        this.lifeTimer = undefined
        try {
          this.lifeTick()
        } catch (error) {
          this.failed('life check', error)
        }
        this.arm()
      }, LIFE_TICK_MS)
    else if (!ready && this.lifeTimer != null) {
      this.clock.clearTimeout(this.lifeTimer)
      this.lifeTimer = undefined
      // The last ready machine is gone: so are its notes, unless one still retires.
      this.forget()
    }
    // Nor are the mesh's events of use, when its pool offers none either.
    if (!ready && this.stopStream != null) this.follow()
  }

  private failed(what: string, error: unknown): void {
    this.options.log(
      `Browser pools: the ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
