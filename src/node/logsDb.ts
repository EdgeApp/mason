import { chmodSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Every role's log database, beside its own: never in a backup. */
export const LOGS_DB = 'logs.sqlite'

export type LogsRole = 'master' | 'worker' | 'host'

/**
 * `logs.sqlite`'s migrations, `user_version` 1, 2 …, each run once in
 * order. P7's is the first; a later one is appended after it.
 */
export const LOGS_MIGRATIONS: Array<
  (db: DatabaseSync, role: LogsRole) => void
> = [
  // 1 (P7): the outbox and its marks on every role; the stored device
  // commands and SSH sessions on the master.
  (db, role): void => {
    db.exec(`
        CREATE TABLE IF NOT EXISTS log_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          stream TEXT NOT NULL CHECK (stream IN ('device_command', 'ssh_session', 'system')),
          id TEXT NOT NULL UNIQUE,
          at INTEGER NOT NULL,
          data TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS log_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
    if (role !== 'master') return
    db.exec(`
        CREATE TABLE IF NOT EXISTS device_commands (
          id TEXT PRIMARY KEY, at INTEGER NOT NULL, node TEXT NOT NULL, entry_node TEXT,
          device_id TEXT NOT NULL, device_model TEXT NOT NULL, platform TEXT NOT NULL, lease_id TEXT,
          principal TEXT NOT NULL, client_label TEXT, client_address TEXT,
          kind TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL, error TEXT,
          duration_ms INTEGER NOT NULL, flow_id TEXT, cost_usd REAL, spool_dropped INTEGER
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS device_commands_at ON device_commands (at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS device_commands_device ON device_commands (device_id, at DESC);
        CREATE INDEX IF NOT EXISTS device_commands_principal ON device_commands (principal, at DESC);
        CREATE INDEX IF NOT EXISTS device_commands_lease ON device_commands (lease_id, at DESC);
        CREATE INDEX IF NOT EXISTS device_commands_flow ON device_commands (flow_id, at DESC);

        CREATE TABLE IF NOT EXISTS ssh_sessions (
          id TEXT PRIMARY KEY, node TEXT NOT NULL, principal TEXT NOT NULL, machine TEXT NOT NULL,
          transport TEXT NOT NULL, address TEXT, start INTEGER NOT NULL, "end" INTEGER, end_reason TEXT,
          bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, forwards TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ssh_sessions_start ON ssh_sessions (start DESC, id DESC);
        CREATE INDEX IF NOT EXISTS ssh_sessions_principal ON ssh_sessions (principal, start DESC);
        CREATE INDEX IF NOT EXISTS ssh_sessions_machine ON ssh_sessions (machine, start DESC);
      `)
  },
]

/** Brings a log database to the last migration; one already there is left alone. */
export function migrateLogsDb(db: DatabaseSync, role: LogsRole): void {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
    user_version: number
  }
  for (let next = version; next < LOGS_MIGRATIONS.length; next++) {
    db.exec('BEGIN IMMEDIATE')
    try {
      LOGS_MIGRATIONS[next]!(db, role)
      db.exec(`PRAGMA user_version=${next + 1}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

/**
 * `<dir>/logs.sqlite`, owner-only, opened as the node's other databases
 * are (WAL, `synchronous=FULL`) and migrated for the role.
 */
export function openLogsDb(dir: string, role: LogsRole): DatabaseSync {
  const file = path.join(dir, LOGS_DB)
  const db = new DatabaseSync(file, {
    timeout: 5000,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  })
  try {
    chmodSync(file, 0o600)
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    migrateLogsDb(db, role)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** A migrated log database in memory, for a master made without a data directory (tests). */
export function memoryLogsDb(role: LogsRole): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  migrateLogsDb(db, role)
  return db
}
