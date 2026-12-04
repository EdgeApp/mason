import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../shared/api/logs.js'

export type {
  DeviceCommandRecord,
  LogStoreStatus,
  SshSessionRecord,
  SystemLogLine,
} from '../../shared/api/logs.js'
export { LOG_RETENTION_DAYS } from '../../shared/api/logs.js'

/** What an outbox row carries. */
export type OutboxStream = 'device_command' | 'ssh_session' | 'system'

/**
 * One row of a `log_outbox`, as `logs.deliver` carries it and
 * `LogStore.write` takes it: the sender's `seq`, the record's stream and
 * id, its time in ms since the epoch, and its JSON.
 */
export interface OutboxRow {
  seq: number
  stream: OutboxStream
  id: string
  at: number
  data: string
}

/** The record each stream's `data` holds. */
export interface OutboxRecord {
  device_command: DeviceCommandRecord
  ssh_session: SshSessionRecord
  system: SystemLogLine
}

/** A batch's bounds: `logs.deliver` and every store drain. */
export const BATCH_ROWS = 1000
export const BATCH_BYTES = 512 * 1024

/** `logs.deliver`'s parameters and answer. */
export interface LogsDeliver {
  rows: OutboxRow[]
}
export interface LogsDelivered {
  /** The highest `seq` of the batch: every row of it the master stored, already had, or dropped as one it will never take. */
  acked: number
}

/**
 * `logs.configure`, master → node: whether the node ships its system-log
 * lines, and (P8) the short local tail it keeps while they ship.
 */
export interface LogsConfigure {
  system: boolean
  tailMb?: number
}

/** The link methods' names. */
export const LOGS_DELIVER = 'logs.deliver'
export const LOGS_CONFIGURE = 'logs.configure'
export const LOGS_TAIL = 'logs.tail'

/** `GET /api/v2/logs/device-commands`'s filters, every one an exact match. */
export interface DeviceCommandQuery {
  device?: string
  principal?: string
  lease?: string
  node?: string
  kind?: DeviceCommandRecord['kind']
  flow?: string
  result?: DeviceCommandRecord['result']
  /** ms since the epoch. */
  since?: number
  until?: number
  /** The opaque cursor of the page before. */
  before?: string
  /** 1–1000. */
  limit: number
}

/** `GET /api/v2/logs/ssh-sessions`'s filters. */
export interface SshSessionQuery {
  principal?: string
  machine?: string
  /** Only sessions without an end. */
  open?: boolean
  since?: number
  until?: number
  before?: string
  limit: number
}
