import { LinkError, type Link, type MethodTable } from '../../link/link.js'
import { systemClock, type EngineClock } from '../../node/engine.js'
import type { LogOutbox, OutboxEntry } from '../../node/logOutbox.js'
import {
  rowWithoutTypedText,
  withoutTypedText,
} from '../../shared/typedText.js'
import { LocalLogStore, retentionCutoff } from './localStore.js'
import type { QueueBound } from './queueBound.js'
import {
  LogReadError,
  type LogStore,
  type Page,
  type SystemLogQuery,
  type SystemLogSource,
} from './store.js'
import {
  LOGS_CONFIGURE,
  LOGS_DELIVER,
  type LogsDelivered,
  type OutboxRow,
  type OutboxStream,
  type SystemLogLine,
  type LogsConfigure,
} from './types.js'

/** How often the drain looks at the outbox, besides when rows arrive. */
export const DRAIN_TICK_MS = 2000
/** The longest wait after failed store writes. */
export const DRAIN_MAX_BACKOFF_MS = 60_000
/** How often the master prunes what is older than the retention. */
export const PRUNE_EVERY_MS = 60 * 60 * 1000

/** What the master's logs need of its node registry: `NodeRegistry` is one. */
export interface LogRegistry {
  get(fingerprint: string): { role: string } | undefined
  link(fingerprint: string): Link | undefined
  list(): Array<{ fingerprint: string }>
  on(
    event: 'connected',
    listener: (fingerprint: string, link: Link) => void,
  ): unknown
  off(
    event: 'connected',
    listener: (fingerprint: string, link: Link) => void,
  ): unknown
}

const STREAMS: ReadonlySet<string> = new Set<OutboxStream>([
  'device_command',
  'ssh_session',
  'system',
])

function isRow(value: unknown): value is OutboxRow {
  const row = value as Partial<OutboxRow> | null
  return (
    row != null &&
    typeof row === 'object' &&
    Number.isSafeInteger(row.seq) &&
    typeof row.stream === 'string' &&
    STREAMS.has(row.stream) &&
    typeof row.id === 'string' &&
    row.id !== '' &&
    Number.isSafeInteger(row.at) &&
    typeof row.data === 'string'
  )
}

/** What a delivered row's record says of itself. */
interface DeliveredRecord {
  node?: unknown
  id?: unknown
  deviceId?: unknown
  leaseId?: unknown
}

/** A row's record, or null when its data is not one. */
function recordOf(row: OutboxRow): DeliveredRecord | null {
  try {
    const record = JSON.parse(row.data) as unknown
    return record != null && typeof record === 'object' ? record : null
  } catch {
    return null
  }
}

/** A mesh member's name and fingerprint: `ClusterMesh.status().members` lists them. */
export interface LogMember {
  name: string
  fingerprint: string
}

/** `log_meta`'s key binding a spool id to the fingerprint of the node that delivers it. */
export const spoolPeerKey = (spool: string): `spoolPeer:${string}` =>
  `spoolPeer:${spool}`

/** Whether `id` is `<id>@<node>`: a node's own device or lease in the client's form. */
function qualifiedBy(id: string, node: string): boolean {
  const at = id.lastIndexOf('@')
  return at > 0 && id.slice(at + 1) === node
}

/** The spool id a record id `<spool id>:<seq>` names, or undefined. */
function spoolOf(id: string): string | undefined {
  const colon = id.lastIndexOf(':')
  return colon > 0 ? id.slice(0, colon) : undefined
}

/** What a writer into the master's outbox asks of the send queue's bound. */
export type QueueGate = Pick<QueueBound, 'atBound' | 'decide'>

/**
 * `logs.deliver` from a worker or host: the batch goes into the master's
 * own outbox (`INSERT OR IGNORE` by id, in one transaction), and the answer
 * is the highest `seq` of the batch: every row of it the master now holds,
 * or has dropped because it will never be one it can hold (not an outbox
 * row, or refused), so one bad row cannot hold the node's outbox back. A
 * node that is not paired (removed) is refused.
 *
 * A node delivers only its own records. A row is refused, counted and
 * logged when its record names another member's mesh name as its `node`
 * (the master's included), when it is a command record whose `id` is not
 * the row's (or that is not a record), when its id's spool is the master's
 * own engine's or is bound to another paired node, or when it is an SSH
 * session (only the master records those). The first node to deliver a
 * spool's records holds that spool (`log_meta` `spoolPeer:<spool id>`),
 * and keeps it while it is paired. So a node cannot pass its rows off as
 * another's, nor take ids another spool will use.
 *
 * An older node's command record is kept with the text it typed as its
 * length (`withoutTypedText`).
 */
export class LogIngest {
  /** Rows that were not outbox rows, dropped. */
  rejected = 0
  /** Rows a node delivered as another node's, refused. */
  refused = 0

  constructor(
    private readonly options: {
      outbox: LogOutbox
      registry: LogRegistry
      /** The mesh's members, the master first; none checks no `node`. */
      members?: () => LogMember[]
      /** The send queue's bound (P8's QueueBound), once LogShipping has one. */
      bound?: () => QueueGate | undefined
      log?: (line: string) => void
    },
  ) {}

  deliver(params: unknown, link: Link): LogsDelivered {
    const fingerprint = link.peer?.fingerprint
    const node =
      fingerprint == null ? undefined : this.options.registry.get(fingerprint)
    if (
      node == null ||
      (link.peerRole !== 'worker' && link.peerRole !== 'host') ||
      node.role !== link.peerRole
    )
      // `refused` is the code a handler's refusal keeps on the wire.
      throw new LinkError(
        'Only a paired worker or host delivers logs',
        'refused',
      )
    const rows = (params as { rows?: unknown } | undefined)?.rows
    if (!Array.isArray(rows)) throw new LinkError('logs.deliver needs rows')
    const { outbox } = this.options
    // At the send queue's bound a batch with records is refused whole before
    // any row is read: the node keeps it and sends it again (its forwarder
    // retries a failed request). A batch of system lines is read, then
    // dropped and acked below.
    const bound = this.options.bound?.()
    const atBound = bound?.atBound() === true
    if (
      atBound &&
      rows.some(
        (row) => (row as { stream?: unknown } | null)?.stream !== 'system',
      )
    )
      throw new LinkError(
        "The master's log send queue is at its bound; send again later",
      )
    const owners = new Map<string, string>()
    for (const member of this.options.members?.() ?? [])
      owners.set(member.name, member.fingerprint)
    let acked = 0
    let refused = 0
    let reason = ''
    const entries: OutboxEntry[] = []
    for (const row of rows) {
      const seq = (row as { seq?: unknown } | null)?.seq
      if (Number.isSafeInteger(seq)) acked = Math.max(acked, seq as number)
      if (!isRow(row)) {
        this.rejected++
        continue
      }
      // Parsed once: for the checks, and to take typed text out of it.
      const record = recordOf(row)
      const why = this.refusal(row, record, fingerprint!, owners)
      if (why != null) {
        refused++
        reason ||= why
        continue
      }
      const kept =
        row.stream === 'device_command' && record != null
          ? withoutTypedText(record)
          : record
      entries.push({
        stream: row.stream,
        id: row.id,
        at: row.at,
        data: kept === record ? row.data : JSON.stringify(kept),
      })
    }
    if (refused > 0) {
      this.refused += refused
      this.options.log?.(
        `logs.deliver: refused ${refused} row${refused === 1 ? '' : 's'} from the ${link.peerRole} ${fingerprint!.slice(0, 16)}: ${reason}`,
      )
    }
    // At the bound, the batch's system lines are dropped (counted) and acked.
    if (atBound) {
      for (const entry of entries) bound!.decide(entry.stream, 'node')
      return { acked }
    }
    // Enqueued in its own transaction: the drain it wakes may run at once.
    outbox.enqueue(entries)
    return { acked }
  }

  /** Why the node with `fingerprint` may not deliver `row`, which holds `record`, or undefined. Binds a new spool to it. */
  private refusal(
    row: OutboxRow,
    record: DeliveredRecord | null,
    fingerprint: string,
    owners: Map<string, string>,
  ): string | undefined {
    // Only the master records SSH sessions: a node's would be forged.
    if (row.stream === 'ssh_session') return 'an SSH session record'
    if (row.stream === 'system') {
      if (record == null) return undefined // not a line: the store drops it
    } else if (record?.id !== row.id)
      // The store keeps a command under its record's id, which must be the one checked here.
      return 'a command record whose id is not its row’s'
    const node = record?.node
    const owner = typeof node === 'string' ? owners.get(node) : undefined
    if (owner != null && owner !== fingerprint)
      return `a record of node ${String(node)}`
    if (row.stream !== 'device_command') return undefined
    // The engine that records a command owns its device and lease and
    // names both by its node, `<id>@<node>` (4.harness-review.2); an empty
    // or absent id names none.
    if (typeof node !== 'string' || node === '')
      return 'a command record with no node'
    for (const field of ['deviceId', 'leaseId'] as const) {
      const id = record?.[field]
      if (id == null || id === '') continue
      if (typeof id !== 'string' || !qualifiedBy(id, node))
        return `a command record whose ${field} is not node ${node}’s`
    }
    const spool = spoolOf(row.id)
    if (spool == null) return undefined
    const { outbox, registry } = this.options
    if (spool === outbox.meta('engineSpoolId'))
      return `a record of the master's spool ${spool}`
    const holder = outbox.meta(spoolPeerKey(spool))
    if (holder === fingerprint) return undefined
    if (holder != null && registry.get(holder) != null)
      return `a record of spool ${spool}, which another node delivers`
    outbox.setMeta(spoolPeerKey(spool), fingerprint)
    return undefined
  }
}

/**
 * Moves the master's outbox into the active store: up to a batch at a
 * time in `seq` order, whenever rows arrive and every 2 s. A row leaves the
 * outbox only once the store has it: the local store writes and deletes
 * in one transaction; any other store is awaited, then exactly the batch's
 * rows are deleted by `seq`, so a row replaced meanwhile stays. A failed
 * write leaves them, and the next try waits 1, 2, 4 … 60 s.
 */
export class LogDrain {
  private readonly clock: EngineClock
  private timer: unknown
  private running: Promise<void> | undefined
  private again = false
  private stopped = true
  /** Held by LogShipping while it swaps the store: no turn starts until `resume()`. */
  private held = false
  private failures = 0
  private unsubscribe: (() => void) | undefined
  /** Rows moved into a store, for tests and status. */
  moved = 0

  constructor(
    private readonly options: {
      outbox: LogOutbox
      store: () => LogStore
      log: (line: string) => void
      clock?: EngineClock
      tickMs?: number
    },
  ) {
    this.clock = options.clock ?? systemClock
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.unsubscribe = this.options.outbox.onEnqueue(() => {
      if (this.failures === 0) this.soon()
    })
    this.soon()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.unsubscribe?.()
    this.clock.clearTimeout(this.timer)
    await this.running
  }

  /** Holds the drain: no turn starts until `resume()`; one running ends first. */
  hold(): void {
    this.held = true
    this.again = false
    this.clock.clearTimeout(this.timer)
  }

  /** Holds the drain and resolves once the turn running, if any, has ended. */
  async pause(): Promise<void> {
    this.hold()
    await this.settled()
  }

  /** Ends a hold: a turn now. */
  resume(): void {
    if (!this.held) return
    this.held = false
    this.soon()
  }

  /** A turn now, or right after the one running. */
  soon(): void {
    if (this.stopped || this.held) return
    if (this.running != null) {
      this.again = true
      return
    }
    this.clock.clearTimeout(this.timer)
    this.running = this.turn().finally(() => {
      this.running = undefined
      if (this.stopped || this.held) return
      if (this.again && this.failures === 0) {
        this.again = false
        this.soon()
        return
      }
      this.again = false
      const wait =
        this.failures === 0
          ? (this.options.tickMs ?? DRAIN_TICK_MS)
          : Math.min(DRAIN_MAX_BACKOFF_MS, 1000 * 2 ** (this.failures - 1))
      this.timer = this.clock.setTimeout(() => this.soon(), wait)
    })
  }

  /** Waits for the turn running, if any (tests). */
  async settled(): Promise<void> {
    while (this.running != null) await this.running
  }

  private async turn(): Promise<void> {
    const { outbox } = this.options
    while (!this.stopped && !this.held) {
      // Rows an older version left here are brought to this version's form.
      const rows = outbox.batch().map(rowWithoutTypedText)
      if (rows.length === 0) return
      const seqs = rows.map((row) => row.seq)
      const store = this.options.store()
      try {
        if (store instanceof LocalLogStore && store.db === outbox.db)
          try {
            store.writeWith(rows, () => outbox.remove(seqs))
          } catch (error) {
            // The store's transaction rolled the removal back with it.
            outbox.remeasure()
            throw error
          }
        else {
          await store.write(rows)
          if (this.stopped) return
          outbox.remove(seqs)
        }
      } catch (error) {
        this.failures++
        if (this.failures === 1)
          this.options.log(
            `log store: ${(error as Error).message}; the records stay in the outbox`,
          )
        return
      }
      if (this.failures > 0) this.options.log('log store: writing again')
      this.failures = 0
      this.moved += rows.length
    }
  }
}

/**
 * The master's logs: the outbox every record passes through, the ingest
 * from the nodes, the drain into the active store, the active system-log
 * source, the 30-day prune and the shipping flag the nodes are told.
 */
export class LogService {
  readonly ingest: LogIngest
  readonly drain: LogDrain
  /** The local store over `logs.sqlite`, the store whenever OpenSearch is not in use. */
  readonly local: LocalLogStore
  /** The send queue's bound every writer into the outbox follows; LogShipping sets it. */
  bound: QueueGate | undefined
  private store: LogStore
  private systemSource: SystemLogSource | undefined
  private shipping = false
  /** The short local tail, MiB, the nodes keep while shipping; LogShipping sets it. */
  private tailMb: number | undefined
  private readonly clock: EngineClock
  private readonly now: () => number
  private pruneTimer: unknown
  private started = false
  private readonly shippingListeners = new Set<(on: boolean) => void>()
  private readonly onConnected = (_fingerprint: string, link: Link): void => {
    this.configure(link)
  }

  constructor(
    /** The master's `log_outbox`, in its `logs.sqlite`, where its own engine's records go too. */
    readonly outbox: LogOutbox,
    private readonly options: {
      registry: LogRegistry
      log: (line: string) => void
      /** The mesh's members, whose names a node's records may not take. */
      members?: () => LogMember[]
      /** The master's own fingerprint: its co-worker's link gets no logs.configure. */
      self?: () => string
      now?: () => number
      clock?: EngineClock
      drainTickMs?: number
    },
  ) {
    this.now = options.now ?? Date.now
    this.clock = options.clock ?? systemClock
    this.local = new LocalLogStore(outbox.db, { now: this.now })
    this.store = this.local
    this.ingest = new LogIngest({
      outbox: this.outbox,
      registry: options.registry,
      bound: (): QueueGate | undefined => this.bound,
      log: options.log,
      ...(options.members == null ? {} : { members: options.members }),
    })
    this.drain = new LogDrain({
      outbox: this.outbox,
      store: (): LogStore => this.store,
      log: options.log,
      clock: this.clock,
      ...(options.drainTickMs == null ? {} : { tickMs: options.drainTickMs }),
    })
  }

  /** The store records are drained into and read from. */
  activeStore(): LogStore {
    return this.store
  }

  /** Swaps the store between drain turns. */
  useStore(store: LogStore): void {
    this.store = store
  }

  /** Swaps where system-log reads go, at once. */
  useSystemSource(source: SystemLogSource): void {
    this.systemSource = source
  }

  systemSourceKind(): SystemLogSource['kind'] | undefined {
    return this.systemSource?.kind
  }

  /** The source system-log reads go to now. */
  activeSystemSource(): SystemLogSource | undefined {
    return this.systemSource
  }

  /** The only read path of `GET /api/v2/logs/system`: the active source's page. */
  async systemLines(query: SystemLogQuery): Promise<Page<SystemLogLine>> {
    if (this.systemSource == null)
      throw new LogReadError(503, 'No system-log source is active')
    return await this.systemSource.lines(query)
  }

  /** Whether nodes ship their system-log lines. */
  shipsSystemLines(): boolean {
    return this.shipping
  }

  /** Calls `listener` with each change of the flag (the master's own capture). */
  onShipping(listener: (on: boolean) => void): void {
    this.shippingListeners.add(listener)
  }

  /**
   * Tells every linked node, now and at each link up, whether to ship
   * system-log lines, and with `tailMb` the short local tail to keep.
   */
  setShipping(on: boolean, tailMb?: number): void {
    this.shipping = on
    if (tailMb != null) this.tailMb = tailMb
    for (const listener of this.shippingListeners) listener(on)
    for (const { fingerprint } of this.options.registry.list()) {
      const link = this.options.registry.link(fingerprint)
      if (link != null) this.configure(link)
    }
  }

  /** The methods workers and hosts call, merged last into their tables. */
  methods(): MethodTable {
    return {
      requests: {
        [LOGS_DELIVER]: (params, link): LogsDelivered =>
          this.ingest.deliver(params, link),
      },
    }
  }

  /** Deletes what is older than 30 days: stored records and outbox rows. */
  async prune(): Promise<number> {
    const now = this.now()
    const stored = await this.store.prune(now)
    return stored + this.outbox.pruneBefore(retentionCutoff(now))
  }

  /** Starts the drain, prunes now and hourly, and configures each node at its link up. */
  start(): void {
    if (this.started) return
    this.started = true
    this.options.registry.on('connected', this.onConnected)
    this.drain.start()
    this.pruneNow()
  }

  async stop(): Promise<void> {
    this.started = false
    this.options.registry.off('connected', this.onConnected)
    this.clock.clearTimeout(this.pruneTimer)
    await this.drain.stop()
  }

  private pruneNow(): void {
    void this.prune()
      .catch((error: unknown) =>
        this.options.log(`log prune: ${(error as Error).message}`),
      )
      .finally(() => {
        if (!this.started) return
        this.pruneTimer = this.clock.setTimeout(
          () => this.pruneNow(),
          PRUNE_EVERY_MS,
        )
      })
  }

  private configure(link: Link): void {
    // The master's co-worker link is the master's own process: its capture
    // follows onShipping and its tail LogShipping, not logs.configure.
    if (link.closed || link.peer?.fingerprint === this.options.self?.()) return
    try {
      const configure: LogsConfigure = {
        system: this.shipping,
        ...(this.tailMb == null ? {} : { tailMb: this.tailMb }),
      }
      link.event(LOGS_CONFIGURE, configure)
    } catch {
      // A link closing meanwhile is configured again at its next link up.
    }
  }
}
