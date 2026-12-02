import type { DatabaseSync } from 'node:sqlite'
import type { OutboxStream } from './types.js'

// The master's send queue (its log_outbox) and its bound on disk. The size is
// a running total kept in memory: the bound is consulted on every delivered
// batch, every pump poll and every follower read, and logs.sqlite is read
// through node's synchronous SQLite, so a scan per call would block the
// master's event loop.

/** The queue's rows and the UTF-8 bytes of their `data`, as a running total. */
export class QueueTotal {
  private rows = 0
  private bytes = 0

  /** One aggregate over `log_outbox`, when logs.sqlite is opened. */
  seed(db: DatabaseSync): void {
    // CAST makes length() count UTF-8 bytes, not characters.
    const row = db
      .prepare(
        'SELECT count(*) AS n, coalesce(sum(length(CAST(data AS BLOB))), 0) AS b FROM log_outbox',
      )
      .get() as { n: number; b: number }
    this.rows = Number(row.n)
    this.bytes = Number(row.b)
  }

  /** One row an insert stored, after its transaction commits. */
  added(data: string): void {
    this.rows += 1
    this.bytes += Buffer.byteLength(data, 'utf8')
  }

  /** What a committed delete removed: its `changes` and the rows' bytes. */
  removed(rows: number, bytes: number): void {
    this.rows = Math.max(0, this.rows - rows)
    this.bytes = Math.max(0, this.bytes - bytes)
  }

  get(): { rows: number; bytes: number } {
    return { rows: this.rows, bytes: this.bytes }
  }
}

/** Where a row comes from: a linked node's delivery, or the master itself. */
export type QueueOrigin = 'node' | 'master'

/**
 * What a writer does with a row: store it; drop it (a system line past the
 * bound, counted); refuse it (a node's record: `logs.deliver` answers
 * `busy` and the node keeps it); or hold it (the master's own record: its
 * pump stops reading the engine's spool until the queue is under the bound).
 */
export type QueueDecision = 'accept' | 'drop' | 'refuse' | 'hold'

export interface QueueBoundOptions {
  /** The queue now, from a QueueTotal. */
  queue: () => { rows: number; bytes: number }
  /** The bound, MiB: `logShipping.queueMb`. */
  queueMb: () => number
}

const MIB = 1024 * 1024

/** The master queue's bound and what to do with a row past it. */
export class QueueBound {
  /** System lines dropped at the bound since the master started. */
  droppedSystem = 0

  constructor(private readonly options: QueueBoundOptions) {}

  /** The bound, bytes. */
  boundBytes(): number {
    return this.options.queueMb() * MIB
  }

  /** Whether the queue is at or over its bound. */
  atBound(): boolean {
    return this.options.queue().bytes >= this.boundBytes()
  }

  /** Decides one row; a dropped system line is counted. */
  decide(stream: OutboxStream, origin: QueueOrigin): QueueDecision {
    if (!this.atBound()) return 'accept'
    if (stream === 'system') {
      this.droppedSystem += 1
      return 'drop'
    }
    return origin === 'node' ? 'refuse' : 'hold'
  }

  /** The master's notice while the queue is at its bound. */
  notice(): string | undefined {
    if (!this.atBound()) return undefined
    return `Log send queue at its bound (${this.options.queueMb()} MB): system lines are being dropped, nodes are holding records`
  }
}
