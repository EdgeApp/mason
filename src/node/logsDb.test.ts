import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import {
  LOGS_DB,
  LOGS_MIGRATIONS,
  memoryLogsDb,
  migrateLogsDb,
  openLogsDb,
} from './logsDb.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'logsdb-'))

const tablesOf = (db: DatabaseSync): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)

const version = (db: DatabaseSync): number =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version

describe('logs.sqlite', () => {
  it('is made 0600 on every role, with the outbox everywhere and the stored records on the master only', () => {
    for (const [role, tables] of [
      ['master', ['device_commands', 'log_meta', 'log_outbox', 'ssh_sessions']],
      ['worker', ['log_meta', 'log_outbox']],
      ['host', ['log_meta', 'log_outbox']],
    ] as const) {
      const dir = root()
      const db = openLogsDb(dir, role)
      try {
        assert.deepEqual(tablesOf(db), tables, role)
        assert.equal(version(db), LOGS_MIGRATIONS.length)
        assert.equal(statSync(path.join(dir, LOGS_DB)).mode & 0o777, 0o600)
        assert.equal(
          (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
            .journal_mode,
          'wal',
        )
      } finally {
        db.close()
      }
    }
  })

  it('migrates once: reopening keeps the rows, and a migration that fails leaves the version', () => {
    const dir = root()
    const db = openLogsDb(dir, 'master')
    db.prepare(
      "INSERT INTO log_outbox(stream,id,at,data) VALUES ('system','x',1,'{}')",
    ).run()
    db.close()
    const again = openLogsDb(dir, 'master')
    try {
      assert.equal(version(again), 1)
      assert.equal(
        (
          again.prepare('SELECT count(*) AS n FROM log_outbox').get() as {
            n: number
          }
        ).n,
        1,
      )
      // Running the migrations again changes nothing.
      migrateLogsDb(again, 'master')
      assert.equal(version(again), 1)
    } finally {
      again.close()
    }
    const memory = memoryLogsDb('worker')
    LOGS_MIGRATIONS.push(() => {
      throw new Error('broken migration')
    })
    try {
      assert.throws(() => migrateLogsDb(memory, 'worker'), /broken migration/)
      assert.equal(version(memory), 1)
      // A database that cannot be opened is closed and its error thrown.
      assert.throws(() => openLogsDb(root(), 'worker'), /broken migration/)
    } finally {
      LOGS_MIGRATIONS.pop()
      memory.close()
    }
  })

  it('checks the outbox stream and keeps an id once', () => {
    const db = memoryLogsDb('worker')
    try {
      assert.throws(() =>
        db
          .prepare(
            "INSERT INTO log_outbox(stream,id,at,data) VALUES ('other','a',1,'{}')",
          )
          .run(),
      )
      db.prepare(
        "INSERT INTO log_outbox(stream,id,at,data) VALUES ('system','a',1,'{}')",
      ).run()
      assert.throws(() =>
        db
          .prepare(
            "INSERT INTO log_outbox(stream,id,at,data) VALUES ('system','a',2,'{}')",
          )
          .run(),
      )
    } finally {
      db.close()
    }
  })
})
