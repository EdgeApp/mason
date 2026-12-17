// A new installation's master runs its own worker, as a standalone Jenkins
// does. The master records that in its database when it creates it, so
// every later start runs the worker with no flag; a master whose database
// an earlier release made has no record, and runs a worker only with
// `--worker`.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MASTER_WORKER = 'master_worker'

/** Records, in a new master's database, that the master runs its own worker. */
export function recordMasterWorker(db: DatabaseSync): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
  )
  db.prepare(
    `INSERT OR REPLACE INTO meta(key,value) VALUES('${MASTER_WORKER}','1')`,
  ).run()
}

/** Whether an open master database holds the record. */
export function holdsMasterWorker(db: DatabaseSync): boolean {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
    .get()
  if (table == null) return false
  return (
    db
      .prepare(`SELECT 1 FROM meta WHERE key='${MASTER_WORKER}' AND value='1'`)
      .get() != null
  )
}

/**
 * Whether the master database in `dir` holds the record, read without
 * writing: false with no `master.sqlite`, no `meta` table or no row.
 */
export function masterRecordsWorker(dir: string): boolean {
  const file = path.join(dir, 'master.sqlite')
  if (!existsSync(file)) return false
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return holdsMasterWorker(db)
  } finally {
    db.close()
  }
}
