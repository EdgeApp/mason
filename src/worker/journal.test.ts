import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { Journal, RECENT_RUNS } from './journal.js'

/** A stage assignment as `redact` leaves it in the journal. */
const stage = (n: number, project = 'pages', branch = 'master'): unknown => ({
  kind: 'stage',
  key: `job${n}/build/1`,
  project,
  stage: 'build',
  run: { id: `run${n}`, branch },
})

const setup = (n: number): unknown => ({
  kind: 'setup',
  key: `job${n}/@setup/1`,
  project: 'pages',
})

describe('the worker journal’s recent runs', () => {
  it('reported() keeps a stage run’s summary, and the newest 20', () => {
    const journal = new Journal(new DatabaseSync(':memory:'))
    for (let n = 1; n <= 22; n++) {
      const key = `job${n}/build/1`
      journal.start(key, 'stage', stage(n, 'pages', `b${n}`))
      journal.finish(key, { status: n % 2 === 0 ? 'succeeded' : 'failed' })
      journal.db
        .prepare('UPDATE runs SET created=?, finished=? WHERE key=?')
        .run(1000 + n, 2000 + n, key)
      journal.reported(key)
    }
    const recent = journal.recentStages()
    assert.equal(RECENT_RUNS, 20)
    assert.equal(recent.length, 20)
    assert.deepEqual(recent[0], {
      key: 'job22/build/1',
      project: 'pages',
      branch: 'b22',
      runId: 'run22',
      stage: 'build',
      started: 1022,
      result: 'succeeded',
      finished: 2022,
    })
    assert.equal(recent.at(-1)!.key, 'job3/build/1')
    assert.equal(recent[1]!.result, 'failed')
    // Records go as before.
    assert.equal(
      (
        journal.db.prepare('SELECT count(*) AS n FROM records').get() as {
          n: number
        }
      ).n,
      0,
    )
  })

  it('a setup run joins neither list; a running stage is current until reported', () => {
    const journal = new Journal(new DatabaseSync(':memory:'))
    journal.start('job1/@setup/1', 'setup', setup(1))
    journal.start('job2/build/1', 'stage', stage(2))
    assert.deepEqual(
      journal.currentStages().map((run) => [run.key, run.runId, run.branch]),
      [['job2/build/1', 'run2', 'master']],
    )
    assert.equal('result' in journal.currentStages()[0]!, false)
    journal.finish('job1/@setup/1', { status: 'succeeded' })
    journal.reported('job1/@setup/1')
    assert.deepEqual(journal.recentStages(), [])
    journal.finish('job2/build/1', { status: 'succeeded' })
    assert.deepEqual(journal.currentStages(), [])
    journal.reported('job2/build/1')
    assert.deepEqual(
      journal.recentStages().map((run) => run.key),
      ['job2/build/1'],
    )
    // Reported again (a retried flush): still one row.
    journal.reported('job2/build/1')
    assert.equal(journal.recentStages().length, 1)
  })

  it('the day-old prune of runs leaves recent_runs alone', () => {
    const journal = new Journal(new DatabaseSync(':memory:'))
    journal.start('job1/build/1', 'stage', stage(1))
    journal.finish('job1/build/1', { status: 'succeeded' })
    journal.reported('job1/build/1')
    journal.prune(Date.now() + 2 * 86_400_000)
    assert.equal(journal.get('job1/build/1'), undefined)
    assert.equal(journal.recentStages().length, 1)
  })

  it('a version-2 worker.sqlite gains recent_runs and the accounts’ name', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE runs (
        key TEXT PRIMARY KEY, kind TEXT NOT NULL, assignment TEXT NOT NULL,
        status TEXT NOT NULL, result TEXT, seq INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, finished INTEGER
      ) STRICT;
      CREATE TABLE records (key TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(key, seq)) STRICT;
      CREATE TABLE uploads (key TEXT NOT NULL, name TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(key, name)) STRICT;
      CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE auth_keys (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL, role TEXT NOT NULL, permissions TEXT,
        projects TEXT NOT NULL, branches TEXT NOT NULL, format TEXT NOT NULL,
        creator INTEGER, expires_at INTEGER
      ) STRICT;
      CREATE TABLE auth_accounts (
        id INTEGER PRIMARY KEY, role TEXT NOT NULL, disabled INTEGER NOT NULL,
        removed_at INTEGER
      ) STRICT;
      CREATE TABLE auth_settings (area TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO auth_accounts VALUES (7, 'developer', 0, NULL);
      PRAGMA user_version = 2;
    `)
    new Journal(db)
    assert.equal(
      (db.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
      3,
    )
    assert.deepEqual(
      { ...db.prepare('SELECT id,name FROM auth_accounts').get() },
      { id: 7, name: null },
    )
    assert.deepEqual(new Journal(db).recentStages(), [])
    db.exec('PRAGMA user_version = 4')
    assert.throws(() => new Journal(db), /newer Mason version/)
  })
})
