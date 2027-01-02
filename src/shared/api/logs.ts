// The audit log's records, as every hop carries them: the engine's spool,
// a node's outbox, the link, the master's store and `/api/v2/logs`.
import {
  asArray,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  type Cleaner,
} from 'cleaners'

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
  /** The arguments; a secret-named value, typed text and a variable the call types are `{redacted: <length>}`. */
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

/** `GET /api/v2/logs/status`'s answer: the store's status, the master's outbox and the system-log source. */
export interface LogsStatusView extends LogStoreStatus {
  outbox: { master: number }
  systemSource: 'link' | 'opensearch'
}

const asKind = asValue('command', 'step', 'flow', 'install', 'lease')
const asResult = asValue('ok', 'failed', 'unsure', 'refused')

/** A device-command record as the web app reads it. */
export const asDeviceCommandRecord: Cleaner<DeviceCommandRecord> = asObject({
  id: asString,
  at: asString,
  node: asString,
  entryNode: asOptional(asString),
  deviceId: asString,
  deviceModel: asString,
  platform: asString,
  leaseId: asOptional(asString),
  principal: asString,
  clientLabel: asOptional(asString),
  clientAddress: asOptional(asString),
  kind: asKind,
  name: asString,
  argsRedacted: asObject(asUnknown),
  result: asResult,
  error: asOptional(asString),
  durationMs: asNumber,
  flowId: asOptional(asString),
  costUsd: asOptional(asNumber),
  spoolDropped: asOptional(asNumber),
}) as Cleaner<DeviceCommandRecord>

/** An SSH session record as the web app reads it. */
export const asSshSessionRecord: Cleaner<SshSessionRecord> = asObject({
  id: asString,
  node: asString,
  principal: asString,
  machine: asString,
  transport: asValue('websocket', 'host', 'stage', 'local'),
  address: asOptional(asString),
  start: asString,
  end: asOptional(asString),
  endReason: asOptional(asString),
  bytesIn: asNumber,
  bytesOut: asNumber,
  forwards: asArray(
    asObject({ host: asString, port: asNumber, bytes: asNumber }),
  ),
}) as Cleaner<SshSessionRecord>

/** A system-log line as the web app reads it. */
export const asSystemLogLine: Cleaner<SystemLogLine> = asObject({
  id: asString,
  at: asString,
  node: asString,
  role: asValue('master', 'worker', 'host'),
  source: asValue('masond', 'engine'),
  level: asOptional(asValue('debug', 'info', 'warn', 'error')),
  text: asString,
}) as Cleaner<SystemLogLine>

/** A page of records through a record cleaner. */
export const asLogPage = <T>(record: Cleaner<T>): Cleaner<LogPage<T>> =>
  asObject({
    records: asArray(record),
    next: asOptional(asString),
  }) as Cleaner<LogPage<T>>

/** `GET /api/v2/logs/status`'s answer. */
export const asLogsStatusView: Cleaner<LogsStatusView> = asObject({
  store: asValue('local', 'opensearch'),
  retentionDays: asNumber,
  oldest: asOptional(asString),
  counts: asObject({ deviceCommands: asNumber, sshSessions: asNumber }),
  outbox: asObject({ master: asNumber }),
  systemSource: asValue('link', 'opensearch'),
}) as Cleaner<LogsStatusView>

/** A `/api/v2/logs/*` route with its query, the empty fields left out. */
export function logsPath(
  route: 'device-commands' | 'ssh-sessions' | 'system' | 'status',
  query: Record<string, string | undefined> = {},
): string {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query))
    if (value != null && value !== '') params.set(name, value)
  const search = params.toString()
  return `${LOGS_PATH}/${route}${search === '' ? '' : `?${search}`}`
}
