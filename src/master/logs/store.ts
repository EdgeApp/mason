import type {
  DeviceCommandQuery,
  DeviceCommandRecord,
  LogStoreStatus,
  OutboxRow,
  SshSessionQuery,
  SshSessionRecord,
  SystemLogLine,
} from './types.js'

// The reads' filters live in types.ts; P8's store and tests import them from here.
export type {
  DeviceCommandQuery,
  LogStoreStatus,
  SshSessionQuery,
} from './types.js'

/** A page of records, newest first; `next` is the cursor of the page after it, absent on the last. */
export interface Page<T> {
  records: T[]
  next?: string
}

/**
 * Where the master keeps device commands and SSH sessions. Every write and
 * read goes through it: `LocalLogStore` over `logs.sqlite`, and P8's
 * OpenSearch store.
 */
export interface LogStore {
  readonly kind: 'local' | 'opensearch'
  /** Resolves once every row is durable in the store; rejects to leave them in the outbox. */
  write(rows: OutboxRow[]): Promise<void>
  deviceCommands(query: DeviceCommandQuery): Promise<Page<DeviceCommandRecord>>
  /**
   * Sessions newest first by start. `since` bounds the start; with `kept`,
   * the time the store keeps a session by (its end, else its start), so a
   * read of what the store keeps takes a long session that ended within
   * it. Only the local store reads `kept`: the switch's copy uses it.
   */
  sshSessions(
    query: SshSessionQuery,
    options?: { kept?: boolean },
  ): Promise<Page<SshSessionRecord>>
  /** Deletes what is older than the retention; returns the count. */
  prune(now: number): Promise<number>
  status(): Promise<LogStoreStatus>
  close(): Promise<void>
}

/** Where `GET /api/v2/logs/system` reads; `LogService.useSystemSource()` swaps it. */
export interface SystemLogSource {
  readonly kind: 'link' | 'opensearch'
  /** One page, newest first; throws LogReadError(404 | 503, message) for an unknown or unreachable node. */
  lines(query: SystemLogQuery): Promise<Page<SystemLogLine>>
}

export interface SystemLogQuery {
  /** A mesh name. */
  node: string
  source?: 'masond' | 'engine'
  /** A substring. */
  q?: string
  /** ms since the epoch. */
  since?: number
  until?: number
  /** The opaque cursor. */
  before?: string
  /** 1–1000. */
  limit: number
}

/** A system-log read the source could not answer, with the status the route answers. */
export class LogReadError extends Error {
  constructor(
    readonly status: 404 | 503,
    message: string,
  ) {
    super(message)
    this.name = 'LogReadError'
  }
}
