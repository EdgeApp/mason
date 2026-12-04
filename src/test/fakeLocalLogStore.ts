import { DatabaseSync } from 'node:sqlite'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
} from '../shared/api/logs.js'
import type { LogFlags, LogHost } from '../master/logs/host.js'
import { BadCursor } from '../master/logs/openSearch/query.js'
import { QueueTotal } from '../master/logs/queueBound.js'
import type {
  DeviceCommandQuery,
  LogStore,
  LogStoreStatus,
  Page,
  SshSessionQuery,
  SystemLogQuery,
  SystemLogSource,
} from '../master/logs/store.js'
import type { OutboxRow } from '../master/logs/types.js'

// A stand-in for P7's LocalLogStore and LogService in this lane's tests: the
// local store over node:sqlite with P7's device_commands and ssh_sessions
// DDL, and a LogHost with a real pause and resume around a fake drain of a
// fake log_outbox. J2 replaces both with P7's.

const DAY_MS = 86_400_000
const RETENTION_DAYS = 30

/** P7's logs.sqlite tables on the master (its "Interface for P8"). */
export const FAKE_LOGS_DDL = `
CREATE TABLE IF NOT EXISTS device_commands (
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, node TEXT NOT NULL, entry_node TEXT,
  device_id TEXT NOT NULL, device_model TEXT NOT NULL, platform TEXT NOT NULL, lease_id TEXT,
  principal TEXT NOT NULL, client_label TEXT, client_address TEXT,
  kind TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL, error TEXT,
  duration_ms INTEGER NOT NULL, flow_id TEXT, cost_usd REAL, spool_dropped INTEGER
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS device_commands_at ON device_commands (at DESC, id DESC);
CREATE TABLE IF NOT EXISTS ssh_sessions (
  id TEXT PRIMARY KEY, node TEXT NOT NULL, principal TEXT NOT NULL, machine TEXT NOT NULL,
  transport TEXT NOT NULL, address TEXT, start INTEGER NOT NULL, "end" INTEGER, end_reason TEXT,
  bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, forwards TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ssh_sessions_start ON ssh_sessions (start DESC, id DESC);
CREATE TABLE IF NOT EXISTS log_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  stream TEXT NOT NULL CHECK (stream IN ('device_command', 'ssh_session', 'system')),
  id TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  data TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS log_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`

/** Opens (and makes) a fake logs.sqlite. */
export function openFakeLogs(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec(FAKE_LOGS_DDL)
  return db
}

const encodeCursor = (at: number, id: string): string =>
  Buffer.from(`${at}:${id}`).toString('base64url')

function decodeCursor(cursor: string): { at: number; id: string } {
  const text = Buffer.from(cursor, 'base64url').toString('utf8')
  const match = /^(\d+):(.+)$/s.exec(text)
  if (match == null) throw new BadCursor()
  return { at: Number(match[1]), id: match[2]! }
}

type Row = Record<string, unknown>

function commandOf(row: Row): DeviceCommandRecord {
  const optional = <K extends string>(
    key: K,
    value: unknown,
  ): Record<string, unknown> => (value == null ? {} : { [key]: value })
  return {
    id: row.id as string,
    at: new Date(Number(row.at)).toISOString(),
    node: row.node as string,
    ...optional('entryNode', row.entry_node),
    deviceId: row.device_id as string,
    deviceModel: row.device_model as string,
    platform: row.platform as string,
    ...optional('leaseId', row.lease_id),
    principal: row.principal as string,
    ...optional('clientLabel', row.client_label),
    ...optional('clientAddress', row.client_address),
    kind: row.kind as DeviceCommandRecord['kind'],
    name: row.name as string,
    argsRedacted: JSON.parse(row.args as string) as Record<string, unknown>,
    result: row.result as DeviceCommandRecord['result'],
    ...optional('error', row.error),
    durationMs: Number(row.duration_ms),
    ...optional('flowId', row.flow_id),
    ...optional('costUsd', row.cost_usd),
    ...optional('spoolDropped', row.spool_dropped),
  } as DeviceCommandRecord
}

function sessionOf(row: Row): SshSessionRecord {
  return {
    id: row.id as string,
    node: row.node as string,
    principal: row.principal as string,
    machine: row.machine as string,
    transport: row.transport as SshSessionRecord['transport'],
    ...(row.address == null ? {} : { address: row.address as string }),
    start: new Date(Number(row.start)).toISOString(),
    ...(row.end == null
      ? {}
      : { end: new Date(Number(row.end)).toISOString() }),
    ...(row.end_reason == null ? {} : { endReason: row.end_reason as string }),
    bytesIn: Number(row.bytes_in),
    bytesOut: Number(row.bytes_out),
    forwards: JSON.parse(
      row.forwards as string,
    ) as SshSessionRecord['forwards'],
  }
}

/** SQLite's CONSTRAINT, MISMATCH and RANGE: a row the tables refuse for its own values. */
const REFUSED_CODES = new Set([19, 20, 25])

/** Whether an insert failed for the row's own values rather than the database. */
function refusedRow(error: unknown): boolean {
  const { code, errcode } = error as { code?: string; errcode?: number }
  if (code === 'ERR_INVALID_ARG_TYPE' || code === 'ERR_INVALID_ARG_VALUE')
    return true
  return (
    code === 'ERR_SQLITE_ERROR' &&
    typeof errcode === 'number' &&
    REFUSED_CODES.has(errcode & 0xff)
  )
}

/** The local store of P7's interface, over a fake logs.sqlite. */
export class FakeLocalLogStore implements LogStore {
  readonly kind = 'local' as const
  /** Rows `write` dropped as ones the tables will never take (P7's `droppedRows`, D8, D10). */
  droppedRows = 0

  constructor(
    readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  /** Stores records as they are, past the retention too (a seed). */
  insert(
    commands: DeviceCommandRecord[],
    sessions: SshSessionRecord[] = [],
  ): void {
    this.db.exec('BEGIN')
    try {
      this.insertRows(commands, sessions)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Inserts in the open transaction; with `refuse`, each row in a savepoint,
   * and a row the tables refuse is passed to it and skipped.
   */
  private insertRows(
    commands: DeviceCommandRecord[],
    sessions: SshSessionRecord[],
    refuse?: () => void,
  ): void {
    const one = (run: () => void): void => {
      if (refuse == null) return run()
      this.db.exec('SAVEPOINT row')
      try {
        run()
        this.db.exec('RELEASE row')
      } catch (error) {
        this.db.exec('ROLLBACK TO row')
        this.db.exec('RELEASE row')
        if (!refusedRow(error)) throw error
        refuse()
      }
    }
    const command = this.db.prepare(
      'INSERT OR REPLACE INTO device_commands(id,at,node,entry_node,device_id,device_model,platform,lease_id,principal,client_label,client_address,kind,name,args,result,error,duration_ms,flow_id,cost_usd,spool_dropped) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    const session = this.db.prepare(
      'INSERT OR REPLACE INTO ssh_sessions(id,node,principal,machine,transport,address,start,"end",end_reason,bytes_in,bytes_out,forwards) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    for (const r of commands)
      one(() => {
        command.run(
          r.id,
          Date.parse(r.at),
          r.node,
          r.entryNode ?? null,
          r.deviceId,
          r.deviceModel,
          r.platform,
          r.leaseId ?? null,
          r.principal,
          r.clientLabel ?? null,
          r.clientAddress ?? null,
          r.kind,
          r.name,
          JSON.stringify(r.argsRedacted),
          r.result,
          r.error ?? null,
          r.durationMs,
          r.flowId ?? null,
          r.costUsd ?? null,
          r.spoolDropped ?? null,
        )
      })
    for (const s of sessions)
      one(() => {
        session.run(
          s.id,
          s.node,
          s.principal,
          s.machine,
          s.transport,
          s.address ?? null,
          Date.parse(s.start),
          s.end == null ? null : Date.parse(s.end),
          s.endReason ?? null,
          s.bytesIn,
          s.bytesOut,
          JSON.stringify(s.forwards),
        )
      })
  }

  /**
   * Stores device commands and sessions; drops system rows and records past
   * 30 days. As P7's store (D8, D10): a row that is not a record, a command
   * whose record's id is not the row's, and a row the tables refuse are
   * counted in `droppedRows` and dropped; any other failure rejects.
   */
  async write(rows: OutboxRow[]): Promise<void> {
    const from = this.now() - RETENTION_DAYS * DAY_MS
    const commands: DeviceCommandRecord[] = []
    const sessions: SshSessionRecord[] = []
    for (const row of rows) {
      if (row.stream === 'system' || row.at < from) continue
      let record: unknown
      try {
        record = JSON.parse(row.data)
      } catch {
        record = undefined
      }
      if (
        record == null ||
        typeof record !== 'object' ||
        Array.isArray(record) ||
        (row.stream === 'device_command' &&
          (record as { id?: unknown }).id !== row.id)
      ) {
        this.droppedRows++
        continue
      }
      if (row.stream === 'device_command')
        commands.push(record as DeviceCommandRecord)
      else sessions.push(record as SshSessionRecord)
    }
    this.db.exec('BEGIN')
    try {
      this.insertRows(commands, sessions, () => this.droppedRows++)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private page<T>(
    table: string,
    time: string,
    where: string[],
    args: Array<string | number>,
    query: { since?: number; until?: number; before?: string; limit: number },
    map: (row: Row) => T,
  ): Page<T> {
    if (query.since != null) {
      where.push(`${time} >= ?`)
      args.push(query.since)
    }
    if (query.until != null) {
      where.push(`${time} <= ?`)
      args.push(query.until)
    }
    if (query.before != null) {
      const cursor = decodeCursor(query.before)
      where.push(`(${time} < ? OR (${time} = ? AND id < ?))`)
      args.push(cursor.at, cursor.at, cursor.id)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${table}${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY ${time} DESC, id DESC LIMIT ?`,
      )
      .all(...args, query.limit + 1) as Row[]
    const records = rows.slice(0, query.limit)
    const last = records.at(-1)
    return {
      records: records.map(map),
      ...(rows.length > query.limit && last != null
        ? { next: encodeCursor(Number(last[time]), last.id as string) }
        : {}),
    }
  }

  async deviceCommands(
    query: DeviceCommandQuery,
  ): Promise<Page<DeviceCommandRecord>> {
    const where: string[] = []
    const args: Array<string | number> = []
    const columns: Array<[keyof DeviceCommandQuery, string]> = [
      ['device', 'device_id'],
      ['principal', 'principal'],
      ['lease', 'lease_id'],
      ['node', 'node'],
      ['kind', 'kind'],
      ['flow', 'flow_id'],
      ['result', 'result'],
    ]
    for (const [field, column] of columns) {
      const value = query[field]
      if (value != null) {
        where.push(`${column} = ?`)
        args.push(value as string)
      }
    }
    return this.page('device_commands', 'at', where, args, query, commandOf)
  }

  async sshSessions(
    query: SshSessionQuery,
    options: { kept?: boolean } = {},
  ): Promise<Page<SshSessionRecord>> {
    const where: string[] = []
    const args: Array<string | number> = []
    if (query.principal != null) {
      where.push('principal = ?')
      args.push(query.principal)
    }
    if (query.machine != null) {
      where.push('machine = ?')
      args.push(query.machine)
    }
    if (query.open === true) where.push('"end" IS NULL')
    if (options.kept === true && query.since != null) {
      // P7's kept read: what prune keeps, by the end, else the start.
      where.push('coalesce("end", start) >= ?')
      args.push(query.since)
    }
    return this.page(
      'ssh_sessions',
      'start',
      where,
      args,
      options.kept === true ? { ...query, since: undefined } : query,
      sessionOf,
    )
  }

  async prune(now: number): Promise<number> {
    const from = now - RETENTION_DAYS * DAY_MS
    const a = this.db
      .prepare('DELETE FROM device_commands WHERE at < ?')
      .run(from).changes
    const b = this.db
      .prepare('DELETE FROM ssh_sessions WHERE coalesce("end", start) < ?')
      .run(from).changes
    return Number(a) + Number(b)
  }

  async status(): Promise<LogStoreStatus> {
    const counts = this.db
      .prepare(
        'SELECT (SELECT count(*) FROM device_commands) AS c, (SELECT count(*) FROM ssh_sessions) AS s, (SELECT min(at) FROM device_commands) AS a, (SELECT min(start) FROM ssh_sessions) AS b',
      )
      .get() as { c: number; s: number; a: number | null; b: number | null }
    const times = [counts.a, counts.b].filter(
      (value): value is number => value != null,
    )
    return {
      store: 'local',
      retentionDays: RETENTION_DAYS,
      ...(times.length === 0
        ? {}
        : { oldest: new Date(Math.min(...times)).toISOString() }),
      counts: {
        deviceCommands: Number(counts.c),
        sshSessions: Number(counts.s),
      },
    }
  }

  async close(): Promise<void> {
    // The database is its opener's.
  }
}

/** The fake host's extras, for tests and the driver. */
export interface FakeLogHost extends LogHost {
  /** What the host was asked, in order: pause, resume, useStore <kind>, useSystemSource <kind>, configureNodes <json>, clearLocal. */
  readonly events: string[]
  /** Each drain turn: the store it wrote to and its rows. */
  readonly turns: Array<{ store: string; rows: number }>
  /** The queries the fake link source answered. */
  readonly linkQueries: SystemLogQuery[]
  readonly total: QueueTotal
  /** Inserts rows into log_outbox (by id, once); returns how many were stored. */
  enqueue(rows: Array<Omit<OutboxRow, 'seq'>>): number
  /** One drain turn now, held or not; resolves with the rows moved. */
  drainOnce(): Promise<number>
  /** Whether the drain is held. */
  held(): boolean
  flags(): LogFlags | undefined
  /** Stops the drain's timer. */
  close(): Promise<void>
}

/**
 * A LogHost over a fake logs.sqlite: a drain that starts held and moves up
 * to 1,000 rows a turn from log_outbox into the store in use, deleting them
 * only once the write resolves; meta in log_meta; the queue's running total;
 * and a link source of kind `link` that records each query.
 */
export function fakeLogHost(
  local: LogStore,
  db: DatabaseSync,
  options: { tickMs?: number } = {},
): FakeLogHost {
  const events: string[] = []
  const turns: Array<{ store: string; rows: number }> = []
  const linkQueries: SystemLogQuery[] = []
  const total = new QueueTotal()
  total.seed(db)
  const link: SystemLogSource = {
    kind: 'link',
    lines: async (query) => {
      linkQueries.push(query)
      return { records: [] }
    },
  }
  let store: LogStore = local
  let source: SystemLogSource = link
  let flags: LogFlags | undefined
  let held = true
  let turning: Promise<number> | undefined
  const turn = async (): Promise<number> => {
    const rows = db
      .prepare(
        'SELECT seq,stream,id,at,data FROM log_outbox ORDER BY seq LIMIT 1000',
      )
      .all() as unknown as OutboxRow[]
    if (rows.length === 0) return 0
    const target = store
    await target.write(rows.map((row) => ({ ...row })))
    const bytes = rows.reduce(
      (sum, row) => sum + Buffer.byteLength(row.data, 'utf8'),
      0,
    )
    const last = rows.at(-1)!.seq
    const deleted = db
      .prepare('DELETE FROM log_outbox WHERE seq <= ?')
      .run(last).changes
    total.removed(Number(deleted), bytes)
    turns.push({ store: target.kind, rows: rows.length })
    return rows.length
  }
  const drainOnce = async (): Promise<number> => {
    while (turning != null) await turning.catch(() => 0)
    turning = turn()
    try {
      return await turning
    } finally {
      turning = undefined
    }
  }
  const timer = setInterval(() => {
    if (held || turning != null) return
    drainOnce().catch(() => undefined)
  }, options.tickMs ?? 20)
  timer.unref()
  const insert = db.prepare(
    'INSERT OR IGNORE INTO log_outbox(stream,id,at,data) VALUES(?,?,?,?)',
  )
  return {
    events,
    turns,
    linkQueries,
    total,
    current: () => store,
    local: () => local,
    useStore: (next): void => {
      events.push(`useStore ${next.kind}`)
      store = next
    },
    systemSource: () => source,
    linkSource: () => link,
    useSystemSource: (next): void => {
      events.push(`useSystemSource ${next.kind}`)
      source = next
    },
    pause: async (): Promise<void> => {
      events.push('pause')
      held = true
      while (turning != null) await turning.catch(() => 0)
    },
    resume: (): void => {
      events.push('resume')
      held = false
    },
    held: () => held,
    configureNodes: (next): void => {
      events.push(`configureNodes ${JSON.stringify(next)}`)
      flags = { ...next }
    },
    flags: () => flags,
    clearLocal: async (): Promise<void> => {
      events.push('clearLocal')
      db.exec('DELETE FROM device_commands; DELETE FROM ssh_sessions')
      db.exec('VACUUM')
    },
    queue: () => total.get(),
    meta: {
      get: (key) =>
        (
          db.prepare('SELECT value FROM log_meta WHERE key=?').get(key) as
            | { value: string }
            | undefined
        )?.value,
      set: (key, value): void => {
        if (value == null)
          db.prepare('DELETE FROM log_meta WHERE key=?').run(key)
        else
          db.prepare(
            'INSERT INTO log_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
          ).run(key, value)
      },
    },
    enqueue: (rows): number => {
      let stored = 0
      db.exec('BEGIN')
      const added: string[] = []
      try {
        for (const row of rows)
          if (
            Number(insert.run(row.stream, row.id, row.at, row.data).changes) ===
            1
          ) {
            stored++
            added.push(row.data)
          }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      // After the commit: one `added` per row the insert stored.
      for (const data of added) total.added(data)
      return stored
    },
    drainOnce,
    close: async (): Promise<void> => {
      clearInterval(timer)
      while (turning != null) await turning.catch(() => 0)
    },
  }
}
