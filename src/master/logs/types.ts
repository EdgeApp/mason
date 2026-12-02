// The master's log outbox, as P7's "Interface for P8" states it: every row a
// node delivers waits in `log_outbox` until the store in use acknowledges it.

/** The outbox's streams. */
export type OutboxStream = 'device_command' | 'ssh_session' | 'system'

/** One row of `log_outbox`. */
export interface OutboxRow {
  seq: number
  stream: OutboxStream
  /** The record's id. */
  id: string
  /** Milliseconds since the epoch, from the record. */
  at: number
  /** The record's JSON. */
  data: string
}
