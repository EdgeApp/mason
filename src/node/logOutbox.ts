import type { DatabaseSync } from 'node:sqlite'
import {
  BATCH_BYTES,
  BATCH_ROWS,
  type OutboxRow,
  type OutboxStream,
} from '../master/logs/types.js'

/** A row to enqueue: everything but the `seq` the outbox gives it. */
export type OutboxEntry = Omit<OutboxRow, 'seq'>

/**
 * `log_meta`'s keys. `engineAckedSeq` counts within the spool
 * `engineSpoolId`; on the master, `spoolPeer:<spool id>` is the
 * fingerprint of the node that delivers that spool's records.
 */
export type LogMetaKey =
  | 'engineAckedSeq'
  | 'engineSpoolId'
  /** `SystemLogCapture`'s `LogFollower` state for `daemon.log`, JSON. */
  | 'daemonLogFollow'
  | 'droppedSystem'
  | `spoolPeer:${string}`
  /** LogShipping's own durable state on the master (its switch record). */
  | `shipping:${string}`

/** How much `data` a worker's or host's outbox holds before it drops system lines. */
export const OUTBOX_BOUND_BYTES = 256 * 1024 * 1024

const MB = 1024 * 1024

/** The bytes a row's `data` takes inside a link message, which is at least its own size. */
const wireBytes = (data: string): number =>
  Buffer.byteLength(JSON.stringify(data))

/**
 * A role's `log_outbox` in its `logs.sqlite`: the records waiting for the
 * master (on a worker or host) or for the store (on the master), in `seq`
 * order. Every write but `upsertSession` is `INSERT OR IGNORE` by id, so a
 * record read or delivered twice is kept once.
 */
export class LogOutbox {
  private readonly listeners = new Set<() => void>()
  /** Bytes of `data` held, kept as rows come and go; the bound is checked against it. */
  private size: number
  /** Rows held, kept beside `size`: LogShipping reads the queue without a query. */
  private held: number
  private readonly bound: number | undefined

  constructor(
    readonly db: DatabaseSync,
    options: {
      /** The most `data` it holds before dropping system lines; none on the master. */
      boundBytes?: number
    } = {},
  ) {
    this.bound = options.boundBytes
    this.size = this.measure()
    this.held = this.count()
  }

  /** Calls `listener` after each write that added a row. */
  onEnqueue(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Runs `fn` in one transaction, or inside the one already open, so a
   * caller can write its rows and its mark together.
   */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.remeasure()
      throw error
    }
  }

  /**
   * Reads the running totals (`rows()`, `bytes()`) back from the table:
   * after a transaction this outbox did not open rolled its changes back.
   */
  remeasure(): void {
    this.size = this.measure()
    this.held = this.count()
  }

  /** Adds the rows whose ids it does not hold; returns how many it added. */
  enqueue(entries: OutboxEntry[]): number {
    if (entries.length === 0) return 0
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO log_outbox(stream,id,at,data) VALUES (?,?,?,?)',
    )
    let added = 0
    this.transaction(() => {
      for (const entry of entries) {
        const changes = Number(
          insert.run(entry.stream, entry.id, entry.at, entry.data).changes,
        )
        if (changes > 0) {
          added += changes
          this.held += changes
          this.size += Buffer.byteLength(entry.data)
        }
      }
      this.enforceBound()
    })
    if (added > 0) this.notify()
    return added
  }

  /**
   * An SSH session's row: any pending row with its id goes, and this one
   * takes a new `seq`, in one transaction. So an end enqueued while its
   * start is pending leaves one row, the end; and an end enqueued while a
   * drain holds the start is a row of its own, which that drain (deleting
   * by `seq`) leaves for its next turn.
   */
  upsertSession(entry: OutboxEntry): void {
    this.transaction(() => {
      this.removeWhere('id=?', entry.id)
      this.db
        .prepare('INSERT INTO log_outbox(stream,id,at,data) VALUES (?,?,?,?)')
        .run(entry.stream, entry.id, entry.at, entry.data)
      this.held += 1
      this.size += Buffer.byteLength(entry.data)
    })
    this.notify()
  }

  /**
   * The oldest pending rows in `seq` order: at most `maxRows`, and no more
   * than `maxBytes` of `data` as a link message carries it, but at least one.
   */
  batch(maxRows = BATCH_ROWS, maxBytes = BATCH_BYTES): OutboxRow[] {
    const rows = this.db
      .prepare(
        'SELECT seq,stream,id,at,data FROM log_outbox ORDER BY seq LIMIT ?',
      )
      .all(maxRows) as unknown as OutboxRow[]
    const out: OutboxRow[] = []
    let bytes = 0
    for (const row of rows) {
      bytes += wireBytes(row.data)
      if (out.length > 0 && bytes > maxBytes) break
      out.push({ ...row })
    }
    return out
  }

  /** Deletes every row up to `seq` (an acknowledged batch); returns how many. */
  acknowledge(seq: number): number {
    return this.removeWhere('seq<=?', seq)
  }

  /** Deletes exactly these rows, by `seq`; a row replaced meanwhile stays. */
  remove(seqs: number[]): number {
    let removed = 0
    this.transaction(() => {
      for (const seq of seqs) removed += this.removeWhere('seq=?', seq)
    })
    return removed
  }

  /** Deletes rows older than `at` (ms since the epoch); returns how many. */
  pruneBefore(at: number): number {
    return this.removeWhere('at<?', at)
  }

  /** Pending rows, in all or one stream. */
  count(stream?: OutboxStream): number {
    const row = (
      stream == null
        ? this.db.prepare('SELECT count(*) AS n FROM log_outbox').get()
        : this.db
            .prepare('SELECT count(*) AS n FROM log_outbox WHERE stream=?')
            .get(stream)
    ) as { n: number }
    return Number(row.n)
  }

  /** Bytes of `data` pending. */
  bytes(): number {
    return this.size
  }

  /** Rows pending, from the running count: no query. */
  rows(): number {
    return this.held
  }

  meta(key: LogMetaKey): string | undefined {
    const row = this.db
      .prepare('SELECT value FROM log_meta WHERE key=?')
      .get(key) as { value: string } | undefined
    return row?.value
  }

  deleteMeta(key: LogMetaKey): void {
    this.db.prepare('DELETE FROM log_meta WHERE key=?').run(key)
  }

  setMeta(key: LogMetaKey, value: string | number): void {
    this.db
      .prepare(
        'INSERT INTO log_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, String(value))
  }

  /**
   * Why `masond status` should say something: the outbox is over its bound
   * with records it never drops (device commands and SSH sessions).
   */
  notice(): string | undefined {
    if (this.bound == null || this.size <= this.bound) return undefined
    return `log outbox over its bound with ${Math.round(this.size / MB)} MB of records`
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  private measure(): number {
    const row = this.db
      .prepare('SELECT total(length(CAST(data AS BLOB))) AS n FROM log_outbox')
      .get() as { n: number }
    return Number(row.n)
  }

  private removeWhere(where: string, value: string | number): number {
    const gone = this.db
      .prepare(
        `DELETE FROM log_outbox WHERE ${where} RETURNING length(CAST(data AS BLOB)) AS n`,
      )
      .all(value) as Array<{ n: number }>
    for (const row of gone) this.size -= Number(row.n)
    this.held -= gone.length
    return gone.length
  }

  /** Over the bound, the oldest system lines go first, counted; records never do. */
  private enforceBound(): void {
    if (this.bound == null) return
    let dropped = 0
    while (this.size > this.bound) {
      const gone = this.db
        .prepare(
          `DELETE FROM log_outbox WHERE seq IN (SELECT seq FROM log_outbox WHERE stream='system' ORDER BY seq LIMIT 1) RETURNING length(CAST(data AS BLOB)) AS n`,
        )
        .all() as Array<{ n: number }>
      if (gone.length === 0) break
      for (const row of gone) this.size -= Number(row.n)
      this.held -= gone.length
      dropped += gone.length
    }
    if (dropped > 0)
      this.setMeta(
        'droppedSystem',
        Number(this.meta('droppedSystem') ?? 0) + dropped,
      )
  }
}
