import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { nodeName } from '../node/engine.js'
import { Backups, open, parseBackupKey, type BackupSetting } from './backup.js'
import { MasterDatabase } from './database.js'
import { MESH_CA_PENDING, MESH_CA_UNBACKED, MeshCa } from './meshCa.js'
import { freeMeshName } from './nodes.js'
import { localOperator } from './roles.js'
import { Settings } from './settings.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })

/** A timer fired by hand. */
interface Timer {
  fn: () => void
  ms: number
  cleared: boolean
  fired: boolean
}
const fakeTimers = (
  list: Timer[],
): {
  set: (fn: () => void, ms: number) => Timer
  clear: (handle: unknown) => void
} => ({
  set: (fn, ms): Timer => {
    const timer = { fn, ms, cleared: false, fired: false }
    list.push(timer)
    return timer
  },
  clear: (handle): void => {
    ;(handle as Timer).cleared = true
  },
})

async function setup(options: { configure?: boolean } = {}): Promise<{
  dir: string
  bare: string
  database: MasterDatabase
  settings: Settings
  backups: Backups
  ca: MeshCa
  logged: string[]
  failing: { push: boolean }
  during: { push?: () => void }
  pushes: () => number
  caTimers: Timer[]
  live: () => Timer[]
  snapshotRows: () => number
  configure: () => Promise<void>
}> {
  const dir = root('mesh-ca-')
  const bare = path.join(dir, 'backup.git')
  git(dir, 'init', '-q', '--bare', bare)
  mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
  const clock = { now: Date.UTC(2026, 11, 1, 12) }
  const database = new MasterDatabase(
    new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
    () => clock.now++,
  )
  const settings = new Settings(database)
  const failing = { push: false }
  const during: { push?: () => void } = {}
  const logged: string[] = []
  let pushed = 0
  const backups = new Backups({
    master: database,
    dir: path.join(dir, 'master'),
    scratch: path.join(dir, 'master', 'scratch'),
    setting: (): BackupSetting | undefined =>
      settings.value('backup') as BackupSetting | undefined,
    fingerprint: 'mldsa65:test',
    attempts: 1,
    timers: fakeTimers([]),
    log: (line): void => {
      logged.push(line)
    },
    git: async (args, { cwd, env }): Promise<string> => {
      if (args.includes('push')) {
        during.push?.()
        if (!failing.push) pushed++
      }
      if (failing.push && args.some((arg) => /^(push|fetch)$/.test(arg)))
        throw Object.assign(new Error('Command failed: git push'), {
          stderr: 'fatal: unable to access the backup repository\n',
        })
      return execFileSync('git', args, {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    },
  })
  settings.register('backup', backups.area())
  const configure = async (): Promise<void> => {
    await settings.set(localOperator, 'backup', {
      repository: bare,
      branch: 'backups',
    })
  }
  if (options.configure !== false) await configure()
  const caTimers: Timer[] = []
  const ca = new MeshCa({
    master: database,
    backups,
    fingerprint: 'mldsa65:abcdefghijk',
    hostname: 'Master-One.example',
    log: (line): void => {
      logged.push(line)
    },
    timers: fakeTimers(caTimers),
  })
  const snapshotRows = (): number => {
    const out = mkdtempSync(path.join(dir, 'clone-'))
    git(out, 'clone', '-q', '--branch', 'backups', bare, 'repo')
    const file = path.join(out, 'snapshot.sqlite')
    writeFileSync(
      file,
      open(
        parseBackupKey(backups.keyText()),
        readFileSync(path.join(out, 'repo', 'latest.enc')),
      ),
    )
    const db = new DatabaseSync(file)
    try {
      return Number(
        (db.prepare('SELECT count(*) AS n FROM mesh_ca').get() as { n: number })
          .n,
      )
    } finally {
      db.close()
      rmSync(out, { recursive: true, force: true })
    }
  }
  return {
    dir,
    bare,
    database,
    settings,
    backups,
    ca,
    logged,
    failing,
    during,
    pushes: () => pushed,
    caTimers,
    live: () => caTimers.filter((timer) => !timer.cleared && !timer.fired),
    snapshotRows,
    configure,
  }
}

const rows = (database: MasterDatabase): number =>
  Number(
    (
      database.db.prepare('SELECT count(*) AS n FROM mesh_ca').get() as {
        n: number
      }
    ).n,
  )
const meshLines = (logged: string[]): string[] =>
  logged
    .filter((line) => line.startsWith('mesh CA: '))
    .map((line) => line.replace(/made sha256:[0-9a-f]{64}$/, 'made'))

describe('The cluster mesh CA', function () {
  this.timeout(60_000)

  it('with backups configured it pushes a backup holding the CA, then saves it', async () => {
    const t = await setup()
    let liveAtPush: number | undefined
    t.during.push = (): void => {
      liveAtPush = rows(t.database)
    }
    const row = await t.ca.ensure()
    assert.equal(liveAtPush, 0, 'not saved live before the push')
    assert.equal(rows(t.database), 1)
    assert.equal(t.snapshotRows(), 1)
    assert.deepEqual(meshLines(t.logged), [
      'mesh CA: made',
      'mesh CA: backup pushed',
      'mesh CA: saved',
    ])
    assert.equal(row!.masterName, 'master-one')
    const cert = new X509Certificate(row!.certificate)
    assert.equal(cert.subject, 'CN=Mason mesh CA abcdefgh')
    assert.equal(cert.ca, true)
    assert.deepEqual(t.ca.state(), { state: 'ready' })
    assert.equal(t.ca.notice(), undefined)
    const view = t.ca.view()!
    assert.equal(view.backedUp, true)
    assert.equal(view.masterName, 'master-one')
    assert.match(view.fingerprint, /^sha256:[0-9a-f]{64}$/)
    // Never the key: not in the view, nor in any log line.
    assert(!JSON.stringify(view).includes('PRIVATE KEY'))
    assert(!t.logged.some((line) => line.includes('PRIVATE KEY')))
    // An existing CA is never replaced, by this MeshCa or another.
    assert.equal((await t.ca.ensure())!.certificate, row!.certificate)
    const again = new MeshCa({
      master: t.database,
      backups: t.backups,
      fingerprint: 'mldsa65:other',
      log: (line): void => {
        t.logged.push(line)
      },
    })
    assert.equal((await again.ensure())!.certificate, row!.certificate)
    assert.equal(rows(t.database), 1)
    t.ca.stop()
    again.stop()
  })

  it('a failed push saves nothing, retries on the backup schedule, and at once after a backup succeeds', async () => {
    const t = await setup()
    t.failing.push = true
    assert.equal(await t.ca.ensure(), undefined)
    assert.equal(rows(t.database), 0)
    const state = t.ca.state()
    assert.equal(state.state, 'pending')
    assert.match(
      state.reason!,
      /^Not saved: the backup could not be pushed \(.*unable to access/,
    )
    assert.equal(t.ca.notice(), `${MESH_CA_PENDING}: ${state.reason}`)
    assert.match(
      t.ca.notice()!,
      /^The cluster mesh is waiting for a backup: Not saved: the backup could not be pushed/,
    )
    assert.equal(t.ca.view(), undefined)
    assert.match(
      meshLines(t.logged).at(-1)!,
      /^mesh CA: not saved: .*; retrying in 1 min$/,
    )
    assert.deepEqual(
      t.live().map((timer) => timer.ms),
      [60_000],
    )
    // The retry fails too: the next wait is longer.
    const first = t.live()[0]!
    first.fired = true
    first.fn()
    await t.ca.ensure()
    assert.match(meshLines(t.logged).at(-1)!, /; retrying in 2 min$/)
    assert.deepEqual(
      t.live().map((timer) => timer.ms),
      [120_000],
    )
    // The repository is back: a plain backup succeeds, and the CA follows
    // at once, through onSucceeded.
    t.failing.push = false
    const before = t.logged.length
    await t.backups.backup()
    await t.ca.ensure()
    assert.equal(rows(t.database), 1)
    assert.deepEqual(meshLines(t.logged.slice(before)), [
      'mesh CA: made',
      'mesh CA: backup pushed',
      'mesh CA: saved',
    ])
    assert.deepEqual(t.ca.state(), { state: 'ready' })
    assert.equal(t.ca.notice(), undefined)
    assert.equal(t.live().length, 0, 'the retry is cancelled')
    t.ca.stop()
  })

  it('a pending CA whose retry push succeeds is made once, with one push, even as its own push calls ensure()', async () => {
    const t = await setup()
    t.failing.push = true
    await t.ca.ensure()
    t.failing.push = false
    const pushes = t.pushes()
    const before = t.logged.length
    // Two calls at once share one run.
    const a = t.ca.ensure()
    const b = t.ca.ensure()
    assert.equal(a, b)
    await a
    assert.equal(rows(t.database), 1)
    assert.equal(t.pushes(), pushes + 1, 'no second backups.change()')
    assert.deepEqual(meshLines(t.logged.slice(before)), [
      'mesh CA: made',
      'mesh CA: backup pushed',
      'mesh CA: saved',
    ])
    assert.deepEqual(t.ca.state(), { state: 'ready' })
    // A later backup calls no ensure() that pushes again.
    await t.backups.backup()
    await t.ca.ensure()
    assert.equal(rows(t.database), 1)
    t.ca.stop()
  })

  it('without backups the CA is saved at once, unbacked with a warning, until a backup holds it', async () => {
    const t = await setup({ configure: false })
    const row = await t.ca.ensure()
    assert.equal(rows(t.database), 1)
    assert.deepEqual(meshLines(t.logged), [
      'mesh CA: made',
      'mesh CA: saved unbacked: no backups configured',
    ])
    assert.deepEqual(t.ca.state(), {
      state: 'unbacked',
      reason: MESH_CA_UNBACKED,
    })
    assert.equal(t.ca.notice(), MESH_CA_UNBACKED)
    assert.equal(t.ca.view()!.backedUp, false)
    // Configured, then backed up: the first backup carries the CA.
    await t.configure()
    await t.backups.backup()
    assert.equal(t.snapshotRows(), 1)
    assert.deepEqual(t.ca.state(), { state: 'ready' })
    assert.equal(t.ca.notice(), undefined)
    assert.equal(t.ca.view()!.backedUp, true)
    assert.equal(meshLines(t.logged).at(-1), 'mesh CA: backed up')
    // The same CA, once.
    assert.equal((await t.ca.ensure())!.certificate, row!.certificate)
    await t.backups.backup()
    assert.equal(
      meshLines(t.logged).filter((line) => line === 'mesh CA: backed up')
        .length,
      1,
    )
    t.ca.stop()
  })

  it("holds the master's mesh name during its push, so a node on the master's computer is named -2", async () => {
    const t = await setup()
    // What pairing or a first link up names a node with the master's host
    // name (nodes.ts: pair, nameMigrated).
    const nodeOnMaster = (): string =>
      freeMeshName(
        t.database.db,
        nodeName('Master-One.example'),
        'mldsa65:node',
      )
    // A push that fails lets the name go: nothing saved holds it.
    let failedPush: string | undefined
    t.failing.push = true
    t.during.push = (): void => {
      failedPush = nodeOnMaster()
    }
    assert.equal(await t.ca.ensure(), undefined)
    assert.equal(failedPush, 'master-one-2', 'held during the failed push')
    assert.equal(nodeOnMaster(), 'master-one', 'released after it')
    // The push that saves: held while it runs, then by the row.
    t.failing.push = false
    let duringPush: string | undefined
    t.during.push = (): void => {
      duringPush = nodeOnMaster()
    }
    const row = await t.ca.ensure()
    assert.equal(row!.masterName, 'master-one')
    assert.equal(duringPush, 'master-one-2')
    assert.equal(nodeOnMaster(), 'master-one-2')
    t.ca.stop()
  })

  it('a stopped CA makes nothing and schedules no retry', async () => {
    const t = await setup()
    t.ca.stop()
    t.failing.push = true
    assert.equal(await t.ca.ensure(), undefined)
    assert.equal(rows(t.database), 0)
    assert.equal(t.live().length, 0)
    assert.deepEqual(t.ca.state(), {
      state: 'pending',
      reason: 'The mesh CA is not made yet',
    })
    assert.equal(t.ca.notice(), undefined)
  })
})
