import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { LogStore, Page } from './store.js'
import {
  LOG_RETENTION_DAYS,
  type DeviceCommandQuery,
  type DeviceCommandRecord,
  type LogStoreStatus,
  type OutboxRow,
  type SshSessionQuery,
  type SshSessionRecord,
} from './types.js'

const DAY_MS = 24 * 60 * 60 * 1000

/** The oldest time kept at `now`. */
export const retentionCutoff = (now: number): number =>
  now - LOG_RETENTION_DAYS * DAY_MS

/** The local store's cursor: base64url of `<at>:<id>`, the last record of the page before. */
export function encodeCursor(at: number, id: string): string {
  return Buffer.from(`${at}:${id}`).toString('base64url')
}

/** A cursor's `at` and `id`; throws on anything else. */
export function decodeCursor(cursor: string): { at: number; id: string } {
  const text = Buffer.from(cursor, 'base64url').toString()
  const colon = text.indexOf(':')
  const at = Number(text.slice(0, colon))
  if (colon <= 0 || !Number.isSafeInteger(at))
    throw new TypeError('The cursor is not one this store made')
  return { at, id: text.slice(colon + 1) }
}

interface DeviceCommandRow {
  id: string
  at: number
  node: string
  entry_node: string | null
  device_id: string
  device_model: string
  platform: string
  lease_id: string | null
  principal: string
  client_label: string | null
  client_address: string | null
  kind: string
  name: string
  args: string
  result: string
  error: string | null
  duration_ms: number
  flow_id: string | null
  cost_usd: number | null
  spool_dropped: number | null
}

interface SshSessionRow {
  id: string
  node: string
  principal: string
  machine: string
  transport: string
  address: string | null
  start: number
  end: number | null
  end_reason: string | null
  bytes_in: number
  bytes_out: number
  forwards: string
}

const optional = <K extends string, V>(
  key: K,
  value: V | null | undefined,
): Partial<Record<K, V>> =>
  value == null ? {} : ({ [key]: value } as Record<K, V>)

const iso = (ms: number): string => new Date(ms).toISOString()

function toDeviceCommand(row: DeviceCommandRow): DeviceCommandRecord {
  return {
    id: row.id,
    at: iso(row.at),
    node: row.node,
    ...optional('entryNode', row.entry_node),
    deviceId: row.device_id,
    deviceModel: row.device_model,
    platform: row.platform,
    ...optional('leaseId', row.lease_id),
    principal: row.principal,
    ...optional('clientLabel', row.client_label),
    ...optional('clientAddress', row.client_address),
    kind: row.kind as DeviceCommandRecord['kind'],
    name: row.name,
    argsRedacted: JSON.parse(row.args) as Record<string, unknown>,
    result: row.result as DeviceCommandRecord['result'],
    ...optional('error', row.error),
    durationMs: row.duration_ms,
    ...optional('flowId', row.flow_id),
    ...optional('costUsd', row.cost_usd),
    ...optional('spoolDropped', row.spool_dropped),
  }
}

function toSshSession(row: SshSessionRow): SshSessionRecord {
  return {
    id: row.id,
    node: row.node,
    principal: row.principal,
    machine: row.machine,
    transport: row.transport as SshSessionRecord['transport'],
    ...optional('address', row.address),
    start: iso(row.start),
    ...optional('end', row.end == null ? null : iso(row.end)),
    ...optional('endReason', row.end_reason),
    bytesIn: row.bytes_in,
    bytesOut: row.bytes_out,
    forwards: JSON.parse(row.forwards) as SshSessionRecord['forwards'],
  }
}

/** A time a record carries, in ms; NaN when it carries none. */
const ms = (value: unknown): number =>
  typeof value === 'string' ? Date.parse(value) : NaN

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

const number = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/** A number for an INTEGER column: rounded, null when it is not finite or past the safe range. */
const integer = (value: unknown): number | null => {
  const n = number(value)
  if (n == null) return null
  const rounded = Math.round(n)
  return Number.isSafeInteger(rounded) ? rounded : null
}

/** SQLite's primary result codes for a value a table will never take: CONSTRAINT, MISMATCH, RANGE. */
const ROW_ERRORS = new Set([19, 20, 25])

/** Whether a write failed on the row's own values, not on the database. */
function isRowError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode
  return typeof code === 'number' && ROW_ERRORS.has(code & 0xff)
}

/** Rows one statement of `clear` deletes. */
const CLEAR_BATCH = 5000

/**
 * Device commands and SSH sessions in the master's `logs.sqlite`, kept 30
 * days. A device command is stored once by id; an SSH session's later row
 * (its end) replaces the stored one. System lines are not kept here (they
 * are shipped only to OpenSearch): a stray one is counted and dropped. A
 * row whose values no table takes (a field of the wrong type or range) is
 * counted and dropped on its own, in a savepoint, so it never fails the
 * batch; a failure of the database itself still does.
 */
export class LocalLogStore implements LogStore {
  readonly kind = 'local' as const
  /** System lines a node shipped with a stale flag, dropped. */
  droppedSystem = 0
  /** Rows that were too old, not a record, or had values no table takes, dropped. */
  droppedRows = 0
  private readonly now: () => number

  constructor(
    readonly db: DatabaseSync,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now
  }

  async write(rows: OutboxRow[]): Promise<void> {
    this.writeWith(rows, () => undefined)
  }

  /**
   * Stores the rows and runs `then` in the same transaction: the drain
   * deletes the rows from the outbox there, so both commit together.
   */
  writeWith(rows: OutboxRow[], then: () => void): void {
    const cutoff = retentionCutoff(this.now())
    const inTransaction = this.db.isTransaction
    if (!inTransaction) this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) this.writeRowAlone(row, cutoff)
      then()
      if (!inTransaction) this.db.exec('COMMIT')
    } catch (error) {
      if (!inTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  async deviceCommands(
    query: DeviceCommandQuery,
  ): Promise<Page<DeviceCommandRecord>> {
    const where: string[] = []
    const values: SQLInputValue[] = []
    const exact: Array<[keyof DeviceCommandQuery, string]> = [
      ['device', 'device_id'],
      ['principal', 'principal'],
      ['lease', 'lease_id'],
      ['node', 'node'],
      ['kind', 'kind'],
      ['flow', 'flow_id'],
      ['result', 'result'],
    ]
    for (const [field, column] of exact) {
      const value = query[field]
      if (value != null) {
        where.push(`${column}=?`)
        values.push(value as string)
      }
    }
    this.timeFilters('at', 'id', query, where, values)
    const rows = this.db
      .prepare(
        `SELECT * FROM device_commands ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(...values, query.limit + 1) as unknown as DeviceCommandRow[]
    return this.page(rows, query.limit, toDeviceCommand, (row) => row.at)
  }

  /**
   * With `kept`, `since` bounds `coalesce("end", start)`, the time `prune()`
   * keeps a session by; the cursor and `until` stay on `start`.
   */
  async sshSessions(
    query: SshSessionQuery,
    options: { kept?: boolean } = {},
  ): Promise<Page<SshSessionRecord>> {
    const where: string[] = []
    const values: SQLInputValue[] = []
    if (query.principal != null) {
      where.push('principal=?')
      values.push(query.principal)
    }
    if (query.machine != null) {
      where.push('machine=?')
      values.push(query.machine)
    }
    if (query.open === true) where.push('"end" IS NULL')
    if (options.kept === true && query.since != null) {
      where.push('coalesce("end",start)>=?')
      values.push(query.since)
    }
    this.timeFilters(
      'start',
      'id',
      options.kept === true ? { ...query, since: undefined } : query,
      where,
      values,
    )
    const rows = this.db
      .prepare(
        `SELECT * FROM ssh_sessions ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY start DESC, id DESC LIMIT ?`,
      )
      .all(...values, query.limit + 1) as unknown as SshSessionRow[]
    return this.page(rows, query.limit, toSshSession, (row) => row.start)
  }

  async prune(now: number): Promise<number> {
    const cutoff = retentionCutoff(now)
    const commands = this.db
      .prepare('DELETE FROM device_commands WHERE at<?')
      .run(cutoff).changes
    const sessions = this.db
      .prepare('DELETE FROM ssh_sessions WHERE coalesce("end",start)<?')
      .run(cutoff).changes
    return Number(commands) + Number(sessions)
  }

  async status(): Promise<LogStoreStatus> {
    const counts = this.db
      .prepare(
        'SELECT (SELECT count(*) FROM device_commands) AS commands, (SELECT count(*) FROM ssh_sessions) AS sessions, (SELECT min(at) FROM device_commands) AS oldestCommand, (SELECT min(start) FROM ssh_sessions) AS oldestSession',
      )
      .get() as {
      commands: number
      sessions: number
      oldestCommand: number | null
      oldestSession: number | null
    }
    const times = [counts.oldestCommand, counts.oldestSession].filter(
      (value): value is number => value != null,
    )
    return {
      store: 'local',
      retentionDays: LOG_RETENTION_DAYS,
      ...(times.length === 0 ? {} : { oldest: iso(Math.min(...times)) }),
      counts: {
        deviceCommands: Number(counts.commands),
        sshSessions: Number(counts.sessions),
      },
    }
  }

  async close(): Promise<void> {
    // The database is the node's; it closes it.
  }

  /**
   * Empties device_commands and ssh_sessions, `batch` rows a statement with
   * the event loop running between them, and stops between two once
   * `cancelled()`: rows the drain writes after a disconnect stay. Their
   * pages are left free for SQLite to reuse: a VACUUM would rewrite all of
   * logs.sqlite on the master's event loop, and needs as much free disk.
   */
  async clear(cancelled?: () => boolean, batch = CLEAR_BATCH): Promise<void> {
    for (const table of ['device_commands', 'ssh_sessions'])
      for (;;) {
        if (cancelled?.() === true) return
        const gone = Number(
          this.db
            .prepare(
              `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} LIMIT ?)`,
            )
            .run(batch).changes,
        )
        if (gone < batch) break
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
  }

  /** One row in its own savepoint: a row the tables refuse is dropped, alone. */
  private writeRowAlone(row: OutboxRow, cutoff: number): void {
    this.db.exec('SAVEPOINT log_row')
    try {
      this.writeRow(row, cutoff)
    } catch (error) {
      this.db.exec('ROLLBACK TO log_row')
      this.db.exec('RELEASE log_row')
      if (!isRowError(error)) throw error
      this.droppedRows++
      return
    }
    this.db.exec('RELEASE log_row')
  }

  private writeRow(row: OutboxRow, cutoff: number): void {
    if (row.stream === 'system') {
      this.droppedSystem++
      return
    }
    let record: Record<string, unknown>
    try {
      record = JSON.parse(row.data) as Record<string, unknown>
    } catch {
      this.droppedRows++
      return
    }
    if (row.stream === 'device_command')
      this.writeCommand(row.id, record, cutoff)
    else if (row.stream === 'ssh_session') this.writeSession(record, cutoff)
    else this.droppedRows++
  }

  /** A command record, stored under its row's id: one whose own id differs is dropped. */
  private writeCommand(
    id: string,
    record: Record<string, unknown>,
    cutoff: number,
  ): void {
    const at = ms(record.at)
    if (
      !Number.isFinite(at) ||
      at < cutoff ||
      record.id !== id ||
      typeof record.deviceId !== 'string'
    ) {
      this.droppedRows++
      return
    }
    this.db
      .prepare(
        `INSERT INTO device_commands(id,at,node,entry_node,device_id,device_model,platform,lease_id,principal,client_label,client_address,kind,name,args,result,error,duration_ms,flow_id,cost_usd,spool_dropped)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        id,
        at,
        String(record.node ?? ''),
        text(record.entryNode),
        record.deviceId,
        String(record.deviceModel ?? ''),
        String(record.platform ?? ''),
        text(record.leaseId),
        String(record.principal ?? ''),
        text(record.clientLabel),
        text(record.clientAddress),
        String(record.kind ?? ''),
        String(record.name ?? ''),
        JSON.stringify(record.argsRedacted ?? {}),
        String(record.result ?? ''),
        text(record.error),
        integer(record.durationMs) ?? 0,
        text(record.flowId),
        number(record.costUsd),
        integer(record.spoolDropped),
      )
  }

  private writeSession(record: Record<string, unknown>, cutoff: number): void {
    const start = ms(record.start)
    const end = record.end == null ? null : ms(record.end)
    if (
      !Number.isFinite(start) ||
      (end != null && !Number.isFinite(end)) ||
      (end ?? start) < cutoff ||
      typeof record.id !== 'string'
    ) {
      this.droppedRows++
      return
    }
    // A later row replaces the stored one, but never an end with an open session.
    this.db
      .prepare(
        `INSERT INTO ssh_sessions(id,node,principal,machine,transport,address,start,"end",end_reason,bytes_in,bytes_out,forwards)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET node=excluded.node,principal=excluded.principal,machine=excluded.machine,transport=excluded.transport,address=excluded.address,start=excluded.start,"end"=excluded."end",end_reason=excluded.end_reason,bytes_in=excluded.bytes_in,bytes_out=excluded.bytes_out,forwards=excluded.forwards
         WHERE excluded."end" IS NOT NULL OR ssh_sessions."end" IS NULL`,
      )
      .run(
        record.id,
        String(record.node ?? ''),
        String(record.principal ?? ''),
        String(record.machine ?? ''),
        String(record.transport ?? ''),
        text(record.address),
        start,
        end,
        text(record.endReason),
        integer(record.bytesIn) ?? 0,
        integer(record.bytesOut) ?? 0,
        JSON.stringify(Array.isArray(record.forwards) ? record.forwards : []),
      )
  }

  /** `since`, `until` and the cursor on a time column, newest first with the id as the tie-break. */
  private timeFilters(
    column: string,
    idColumn: string,
    query: { since?: number; until?: number; before?: string },
    where: string[],
    values: SQLInputValue[],
  ): void {
    if (query.since != null) {
      where.push(`${column}>=?`)
      values.push(query.since)
    }
    if (query.until != null) {
      where.push(`${column}<=?`)
      values.push(query.until)
    }
    if (query.before != null) {
      const cursor = decodeCursor(query.before)
      where.push(`(${column}<? OR (${column}=? AND ${idColumn}<?))`)
      values.push(cursor.at, cursor.at, cursor.id)
    }
  }

  private page<R extends { id: string }, T>(
    rows: R[],
    limit: number,
    convert: (row: R) => T,
    timeOf: (row: R) => number,
  ): Page<T> {
    const more = rows.length > limit
    const shown = more ? rows.slice(0, limit) : rows
    const last = shown.at(-1)
    return {
      records: shown.map((row) => convert({ ...row })),
      ...(more && last != null
        ? { next: encodeCursor(timeOf(last), last.id) }
        : {}),
    }
  }
}
