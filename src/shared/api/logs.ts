// The audit log's records, as every hop carries them: the engine's spool,
// a node's outbox, the link, the master's store and `/api/v2/logs`.

/** `/api/v2/logs/*`, on the master; a host forwards it. */
export const LOGS_PATH = '/api/v2/logs'

/** How long the master keeps device commands and SSH sessions. */
export const LOG_RETENTION_DAYS = 30

/** One device step a Mason engine served, made and redacted by the engine that owns the device. */
export interface DeviceCommandRecord {
  /** `<spool id>:<seq>`, unique in the cluster. */
  id: string
  /** ISO 8601 UTC with milliseconds: when the step started. */
  at: string
  /** The owning node's mesh name at the time. */
  node: string
  /** The node the client entered, when not `node`. */
  entryNode?: string
  /** `<device>@<mesh name>`, as the client holds it. */
  deviceId: string
  /** Empty when unknown. */
  deviceModel: string
  platform: string
  /** `<lease>@<mesh name>`, the id the client holds. */
  leaseId?: string
  /** `key:<id>` or `account:<id>`; the holder for a lease record the engine made on its own. */
  principal: string
  /** At most 64 characters. */
  clientLabel?: string
  /** An IP address, without the port. */
  clientAddress?: string
  kind: 'command' | 'step' | 'flow' | 'install' | 'lease'
  name: string
  /** The arguments; only a secret-named value is reduced to `{redacted: <length>}`. */
  argsRedacted: Record<string, unknown>
  result: 'ok' | 'failed' | 'unsure' | 'refused'
  /** The error text, at most 1,000 characters. */
  error?: string
  durationMs: number
  flowId?: string
  /** AI checks only. */
  costUsd?: number
  /** Records the engine's spool dropped before this one. */
  spoolDropped?: number
}

/** One SSH session through the master's relay. */
export interface SshSessionRecord {
  /** The relay's session id. */
  id: string
  /** The master's mesh name. */
  node: string
  /** `key:<id>` or `stage:<run>/<stage>`. */
  principal: string
  /** The test machine's id. */
  machine: string
  transport: 'websocket' | 'host' | 'stage' | 'local'
  address?: string
  /** ISO 8601. */
  start: string
  /** Absent while open. */
  end?: string
  /** `client`, `machine`, `revoked` or `error`. */
  endReason?: string
  bytesIn: number
  bytesOut: number
  forwards: Array<{ host: string; port: number; bytes: number }>
}

/** One line of a node's system log: masond's own, or its engine's `daemon.log`. */
export interface SystemLogLine {
  /** `<node>:<source>:<offset or counter>`. */
  id: string
  at: string
  node: string
  role: 'master' | 'worker' | 'host'
  source: 'masond' | 'engine'
  level?: 'debug' | 'info' | 'warn' | 'error'
  text: string
}

/** A page of records, newest first; `next` is the opaque cursor of the page after it, absent on the last. */
export interface LogPage<T> {
  records: T[]
  next?: string
}

/** Where the master keeps its log records, and how many it has. */
export interface LogStoreStatus {
  store: 'local' | 'opensearch'
  retentionDays: number
  /** The oldest stored record's time, ISO 8601. */
  oldest?: string
  counts: { deviceCommands: number; sshSessions: number }
}
