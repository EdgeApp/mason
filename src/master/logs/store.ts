import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../shared/api/logs.js'
import type { OutboxRow } from './types.js'

// The store and system-log interfaces, as P7's "Interface for P8" states
// them (D3: system lines are read through a SystemLogSource, not the store;
// D8 and D10: what `write` drops rather than rejects).

/** One page of records, newest first; `next` is the cursor of the following page. */
export interface Page<T> {
  records: T[]
  next?: string
}

/** What a store holds. */
export interface LogStoreStatus {
  store: 'local' | 'opensearch'
  retentionDays: number
  /** ISO 8601: the oldest record kept. */
  oldest?: string
  counts: { deviceCommands: number; sshSessions: number }
}

/** `GET /api/v2/logs/device-commands`'s filters, relative times resolved to ms. */
export interface DeviceCommandQuery {
  device?: string
  principal?: string
  lease?: string
  node?: string
  kind?: string
  flow?: string
  result?: string
  since?: number
  until?: number
  /** The previous page's `next`. */
  before?: string
  /** 1–1000. */
  limit: number
}

/** `GET /api/v2/logs/ssh-sessions`'s filters, relative times resolved to ms. */
export interface SshSessionQuery {
  principal?: string
  machine?: string
  /** `true`: only sessions with no end. */
  open?: boolean
  since?: number
  until?: number
  before?: string
  limit: number
}

/** Where the drain writes records and the API reads them. */
export interface LogStore {
  readonly kind: 'local' | 'opensearch'
  /**
   * Resolves once every row is durable in the store; rejects to leave them in
   * the outbox, only when the store itself fails. A row the store will never
   * take (its own values) is counted and dropped, not a rejection (D8); a
   * command is stored under its row's `id`, and one whose record's `id`
   * differs is dropped (D10).
   */
  write(rows: OutboxRow[]): Promise<void>
  deviceCommands(query: DeviceCommandQuery): Promise<Page<DeviceCommandRecord>>
  sshSessions(query: SshSessionQuery): Promise<Page<SshSessionRecord>>
  /** Deletes what is older than the retention; returns the count. */
  prune(now: number): Promise<number>
  status(): Promise<LogStoreStatus>
  close(): Promise<void>
}

/** `GET /api/v2/logs/system`'s filters. */
export interface SystemLogQuery {
  /** A mesh name. */
  node: string
  source?: 'masond' | 'engine'
  /** A substring of the line. */
  q?: string
  /** Milliseconds since the epoch. */
  since?: number
  until?: number
  /** An opaque cursor. */
  before?: string
  /** 1–1000. */
  limit: number
}

/** Where `GET /api/v2/logs/system` reads; `LogService.useSystemSource()` swaps it. */
export interface SystemLogSource {
  readonly kind: 'link' | 'opensearch'
  /** One page, newest first; throws LogReadError(404 | 503, message) for an unknown or unreachable node. */
  lines(query: SystemLogQuery): Promise<Page<SystemLogLine>>
}

/** A system-log read the API answers with `status`. */
export class LogReadError extends Error {
  constructor(
    readonly status: 404 | 503,
    message: string,
  ) {
    super(message)
    this.name = 'LogReadError'
  }
}
