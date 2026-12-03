import { LinkError, type Link, type MethodTable } from '../../link/link.js'
import type { EngineClock } from '../../node/engine.js'
import type { LogOutbox, OutboxEntry } from '../../node/logOutbox.js'
import { LocalLogStore, retentionCutoff } from './localStore.js'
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
} from './types.js'

/** How often the drain looks at the outbox, besides when rows arrive. */
export const DRAIN_TICK_MS = 2000
/** The longest wait after failed store writes. */
export const DRAIN_MAX_BACKOFF_MS = 60_000
/** How often the master prunes what is older than the retention. */
export const PRUNE_EVERY_MS = 60 * 60 * 1000

const systemClock: EngineClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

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
    typeof row.at === 'number' &&
    Number.isFinite(row.at) &&
    typeof row.data === 'string'
  )
}

/**
 * `logs.deliver` from a worker or host: the batch goes into the master's
 * own outbox (`INSERT OR IGNORE` by id, in one transaction), and the answer
 * is the highest `seq` of the batch, every row of which the master now
 * holds. A node that is not paired (removed) is refused.
 */
export class LogIngest {
  /** Rows that were not outbox rows, dropped. */
  rejected = 0

  constructor(
    private readonly options: { outbox: LogOutbox; registry: LogRegistry },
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
    let acked = 0
    const entries: OutboxEntry[] = []
    for (const row of rows) {
      if (!isRow(row)) {
        this.rejected++
        continue
      }
      acked = Math.max(acked, row.seq)
      entries.push({
        stream: row.stream,
        id: row.id,
        at: row.at,
        data: row.data,
      })
    }
    this.options.outbox.enqueue(entries)
    return { acked }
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

  /** A turn now, or right after the one running. */
  soon(): void {
    if (this.stopped) return
    if (this.running != null) {
      this.again = true
      return
    }
    this.clock.clearTimeout(this.timer)
    this.running = this.turn().finally(() => {
      this.running = undefined
      if (this.stopped) return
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
    while (!this.stopped) {
      const rows = outbox.batch()
      if (rows.length === 0) return
      const seqs = rows.map((row) => row.seq)
      const store = this.options.store()
      try {
        if (store instanceof LocalLogStore && store.db === outbox.db)
          store.writeWith(rows, () => outbox.remove(seqs))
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
  private store: LogStore
  private systemSource: SystemLogSource | undefined
  private shipping = false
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
      now?: () => number
      clock?: EngineClock
      drainTickMs?: number
    },
  ) {
    this.now = options.now ?? Date.now
    this.clock = options.clock ?? systemClock
    this.store = new LocalLogStore(outbox.db, { now: this.now })
    this.ingest = new LogIngest({
      outbox: this.outbox,
      registry: options.registry,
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

  /** Tells every linked node, now and at each link up, whether to ship system-log lines. */
  setShipping(on: boolean): void {
    this.shipping = on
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
    if (link.closed) return
    try {
      link.event(LOGS_CONFIGURE, { system: this.shipping })
    } catch {
      // A link closing meanwhile is configured again at its next link up.
    }
  }
}
