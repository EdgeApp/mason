import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { after, before, describe, it } from 'mocha'
import { controlRequest } from '../node/control.js'
import { nodeMain, type MainIO } from '../node/main.js'
import { startNode } from '../node/serve.js'
import { newerPart } from '../host/runtime.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { proofLog } from '../test/proofLog.js'
import {
  BackupBranch,
  pushedBlobs,
  pushedDatabase,
  sealV1,
} from '../test/splitBackup.js'
import { DEBOUNCE_SECONDS } from '../shared/api/backups.js'
import {
  applyPendingRestore,
  backupArea,
  BackupFailed,
  Backups,
  CHECKED_DEPTH,
  CLONE_DEPTH,
  EARLIER_DUE,
  formatBackupKey,
  gitMinutes,
  open,
  parseBackupKey,
  PENDING_RESTORE,
  restoreBackup,
  restoreTime,
  seal,
  type BackupSetting,
} from './backup.js'
import { BACKUP_LEAVES_OUT } from './backupParts.js'
import { BuildNumbers } from './buildNumbers.js'
import { Changes } from './changes.js'
import { MasterDatabase } from './database.js'
import { MeshCa } from './meshCa.js'
import { localOperator } from './roles.js'
import { MASTER_SCHEMA, migrateMaster } from './schema.js'
import { Settings } from './settings.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const DAY = 24 * 60 * 60 * 1000
const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })
/** Git as `Backups` runs it, for the tests that stand in between. */
const runGit = (
  args: string[],
  {
    cwd,
    env,
    input = '',
  }: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): string =>
  execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 1 << 28,
  })
/** The names at the root of a branch's head. */
const rootNames = (bare: string, branch = 'backups'): string[] =>
  git(bare, 'ls-tree', '--name-only', branch).trim().split('\n')
const IN_PLACE = ['manifest.enc', 'schema.enc', 'tables']
/** The files a commit adds, deletes and changes: `<A, D or M> <path>`. */
const changedBy = (bare: string, commit: string): string[] =>
  git(bare, 'diff-tree', '-r', '--no-commit-id', '--name-status', commit)
    .trim()
    .split('\n')
    .map((line) => line.replace('\t', ' '))
/** A branch's commits, newest first, each with its parents. */
const lineage = (bare: string, branch = 'backups'): string[][] =>
  git(bare, 'rev-list', '--parents', branch)
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
const io = (): MainIO & { lines: string[] } => {
  const lines: string[] = []
  return {
    lines,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    system: (): never => {
      throw new Error('unused')
    },
    stopped: async () => undefined,
    program: () => [],
  }
}
const iso = (time: number): string => new Date(time).toISOString()
/** How a restore names the backup it read: its commit's time and commit. */
const sourceOf = (time: number, commit: string): string =>
  `${iso(time)} (${commit.slice(0, 8)})`
/** What the `backup` control command answers. */
interface Backup {
  backedUp: boolean
  lastSuccess?: { commit: string }
  lastFailure?: { error: string }
}

/** How git's answer to `tree:0` ends over HTTP from git 2.17 to 2.19, which lack that filter: with no reason. */
const HTTP_ENDINGS = [
  "fatal: expected 'packfile'\n",
  "fatal: expected 'acknowledgments'\n",
  'fatal: the remote end hung up unexpectedly\n',
]
/** The same endings after a lost connection, and after a refused credential. */
const LOST = [
  "error: RPC failed; curl 52 Empty reply from server\nfatal: expected 'packfile'",
  'Connection to git.example.com closed by remote host.\nfatal: the remote end hung up unexpectedly',
  'remote: Repository not found.\nfatal: the remote end hung up unexpectedly',
]

describe('Encrypted git backups', function () {
  this.timeout(120_000)
  let dir: string
  let bare: string
  let clock = Date.UTC(2026, 9, 1, 12)
  let database: MasterDatabase
  let settings: Settings
  let backups: Backups
  before(async () => {
    dir = root('backup-')
    bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
    database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
      () => clock,
    )
    settings = new Settings(database)
    backups = new Backups({
      master: database,
      dir: path.join(dir, 'master'),
      scratch: path.join(dir, 'master', 'scratch'),
      setting: (): BackupSetting | undefined =>
        settings.value('backup') as BackupSetting | undefined,
      fingerprint: 'mldsa65:test',
      attempts: 2,
    })
    settings.register('backup', {
      ...backupArea,
      changed: () => {
        backups.key()
      },
    })
    database.db
      .prepare(
        "INSERT INTO accounts(name,username,password,role,created_at) VALUES('Ann Backup-Marker-7f3a9c','ann','{}','admin',0)",
      )
      .run()
  })
  const clone = (): string => {
    const out = mkdtempSync(path.join(dir, 'clone-'))
    git(out, 'clone', '-q', '--branch', 'backups', bare, 'repo')
    return path.join(out, 'repo')
  }
  /** Changes a row, so the next backup has something to push. */
  let edits = 0
  const edit = (): void => {
    database.db
      .prepare("UPDATE accounts SET email=? WHERE username='ann'")
      .run(`ann${++edits}@example.test`)
  }

  it('U13.7/U13.10 is not backed up until configured; the setting makes a deploy key and a backup key', async () => {
    assert.equal(backups.notice(), 'This master is not backed up')
    await assert.rejects(backups.backup(), /not configured/)
    assert.equal(backups.needsConfirmation(1), false)
    await assert.rejects(
      settings.set(localOperator, 'backup', { repository: 'not a url' }),
      /git URL/,
    )
    await assert.rejects(
      settings.set(localOperator, 'backup', {
        repository: bare,
        branch: '../x',
      }),
      /branch name/,
    )
    await assert.rejects(
      settings.set(localOperator, 'backup', {
        repository: bare,
        auth: 'magic',
      }),
      /deployKey or github/,
    )
    const shown = await settings.set(localOperator, 'backup', {
      repository: bare,
      branch: 'backups',
    })
    assert.match(String(shown.deployKey), /^ssh-ed25519 /)
    assert.doesNotMatch(JSON.stringify(shown), /PRIVATE KEY/)
    const stored = settings.value('backup') as BackupSetting
    assert.match(stored.deployKey!.privateKey, /PRIVATE KEY/)
    // The deploy key is kept when the setting changes again.
    await settings.set(localOperator, 'backup', { branch: 'backups' })
    assert.equal(
      (settings.value('backup') as BackupSetting).deployKey!.publicKey,
      stored.deployKey!.publicKey,
    )
    const keyFile = path.join(dir, 'master', 'backup.key')
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    assert.match(backups.keyText(), /^mason-backup-key-v1:/)
    assert.equal(backups.needsConfirmation(1), true)
    backups.confirm(1)
    assert.equal(backups.needsConfirmation(1), false)
  })

  it('U13.7 commits an encrypted snapshot, and each later one on top of it, in another month too', async () => {
    const first = await backups.backup()
    assert.equal(first.backedUp, true, JSON.stringify(first))
    assert.equal(first.lastSuccess!.kind, 'commit')
    assert.equal(backups.notice(), undefined)
    const repo = clone()
    const sealed = readFileSync(path.join(repo, 'tables', 'accounts.enc'))
    assert(!sealed.includes(Buffer.from('Backup-Marker-7f3a9c')))
    const plain = open(parseBackupKey(backups.keyText()), sealed)
    assert(plain.includes(Buffer.from('Backup-Marker-7f3a9c')))
    assert.deepEqual(readdirSync(repo).sort(), ['.git', ...IN_PLACE])
    // No plaintext stays behind.
    assert.deepEqual(readdirSync(path.join(dir, 'master', 'scratch')), [])
    for (const [index, time] of [
      clock + DAY,
      Date.UTC(2026, 10, 5, 12),
    ].entries()) {
      clock = time
      edit()
      assert.equal((await backups.backup()).lastSuccess!.kind, 'commit')
      assert.equal(lineage(bare).length, index + 2)
      assert.deepEqual(rootNames(bare), IN_PLACE)
    }
  })

  it('U13.7 refuses a branch holding a commit it did not write, and retries a failed push', async () => {
    const repo = clone()
    writeFileSync(path.join(repo, 'note.txt'), 'someone else')
    git(repo, 'add', '.')
    git(
      repo,
      '-c',
      'user.name=Someone',
      '-c',
      'user.email=someone@example.test',
      'commit',
      '-qm',
      'Not a backup',
    )
    git(repo, 'push', '-q', 'origin', 'backups')
    edit()
    const refused = await backups.backup()
    assert.equal(refused.backedUp, false)
    assert.match(refused.lastFailure!.error, /did not write/)
    assert.match(backups.notice()!, /The last backup failed: .*did not write/)
    const attempts = database.db
      .prepare('SELECT attempts FROM backup_runs ORDER BY id DESC LIMIT 1')
      .get()!.attempts
    assert.equal(attempts, 1)
    // A repository that does not exist refuses the key: recorded at once, not retried.
    await settings.set(localOperator, 'backup', {
      repository: path.join(dir, 'missing.git'),
    })
    const failed = await backups.backup()
    assert.equal(failed.backedUp, false)
    assert.equal(
      database.db
        .prepare('SELECT attempts FROM backup_runs ORDER BY id DESC LIMIT 1')
        .get()!.attempts,
      1,
    )
    await settings.set(localOperator, 'backup', { repository: bare })
    // A GitHub-connection backup needs that connection.
    await settings.set(localOperator, 'backup', { auth: 'github' })
    assert.match(
      (await backups.backup()).lastFailure!.error,
      /no GitHub connection/,
    )
    await settings.set(localOperator, 'backup', { auth: 'deployKey' })
  })

  it('U13.10 reminds weekly while the master is not backed up', () => {
    database.db.prepare("DELETE FROM meta WHERE key='backup_reminded_at'").run()
    assert.match(backups.remind()!, /The last backup failed/)
    assert.equal(backups.remind(), undefined)
    clock += 6 * DAY
    assert.equal(backups.remind(), undefined)
    clock += DAY + 1
    assert.match(backups.remind()!, /The last backup failed/)
  })

  it('U13.9 restores the newest or a dated snapshot with the key; a wrong key or a changed byte fails', async () => {
    database.db.prepare("DELETE FROM meta WHERE key='backup_reminded_at'").run()
    await settings.set(localOperator, 'backup', { repository: bare })
    // Start the branch over so the master writes every commit again.
    git(dir, '--git-dir', bare, 'update-ref', '-d', 'refs/heads/backups')
    clock = Date.UTC(2026, 10, 6, 12)
    const status = await backups.backup()
    assert.equal(status.backedUp, true)
    const pushed = sourceOf(clock, status.lastSuccess!.commit)
    assert.equal(backups.remind(), undefined)
    const key = backups.keyText()
    const target = path.join(dir, 'restored.sqlite')
    const restored = await restoreBackup({
      repository: bare,
      branch: 'backups',
      key,
      target,
      scratch: path.join(dir, 'restore-scratch'),
    })
    assert.equal(restored.tables.accounts, 1)
    assert.equal(restored.source, pushed)
    const db = new DatabaseSync(target)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM settings WHERE area='backup'")
          .get() as Json
      ).value.includes(bare),
      true,
    )
    db.close()
    const options = {
      repository: bare,
      branch: 'backups',
      target: path.join(dir, 'other.sqlite'),
      scratch: path.join(dir, 'restore-scratch'),
    }
    assert.equal(
      (await restoreBackup({ ...options, key, date: '2026-11-06' })).source,
      pushed,
    )
    await assert.rejects(
      restoreBackup({ ...options, key, date: '2026-01-01' }),
      /No backup on or before 2026-01-01T23:59:59\.999Z; the oldest is of 2026-11-06T12:00:00\.000Z/,
    )
    await assert.rejects(
      restoreBackup({ ...options, key, date: 'yesterday' }),
      /YYYY-MM-DD/,
    )
    await assert.rejects(
      restoreBackup({
        ...options,
        key: formatBackupKey(Buffer.alloc(32, 7)),
      }),
      /does not open/,
    )
    await assert.rejects(
      restoreBackup({ ...options, key: 'nope' }),
      /not a Mason backup key/,
    )
  })

  it('U13.29a a file is compressed and opens to the same bytes; one of version 1 opens; a damaged, foreign or newer one is refused', () => {
    const key = randomBytes(32)
    for (const plain of [
      Buffer.alloc(0),
      Buffer.from('plain'),
      randomBytes(1024 * 1024),
    ]) {
      assert.deepEqual(open(key, seal(key, plain)), plain)
      assert.deepEqual(open(key, sealV1(key, plain)), plain)
    }
    let rows = ''
    for (let n = 0; rows.length < 64 * 1024; n++)
      rows += `{"id":"${randomBytes(8).toString('hex')}","at":${1766600000000 + n},"status":"succeeded","stage":"archive"}`
    const { length } = seal(key, Buffer.from(rows))
    assert(length < rows.length / 2, `${length} of ${rows.length} bytes`)

    const wrong = /^Error: The backup key does not open this backup$/
    for (const make of [seal, sealV1]) {
      const sealed = make(key, Buffer.from('plain'))
      assert.throws(() => open(randomBytes(32), sealed), wrong)
      // The nonce, the contents, the tag, and the version of the other kind.
      for (const at of [8, 21, sealed.length - 1]) {
        const damaged = Buffer.from(sealed)
        damaged[at] = damaged[at]! ^ 1
        assert.throws(() => open(key, damaged), wrong, String(at))
      }
      const other = Buffer.from(sealed)
      other.write(make === seal ? 'MASONBK1' : 'MASONBK2')
      assert.throws(() => open(key, other), wrong)
      other.write('MASONBK3')
      assert.throws(
        () => open(key, other),
        /^Error: The backup is from a newer Mason version$/,
      )
      for (const foreign of [
        Buffer.alloc(0),
        Buffer.from('short'),
        sealed.subarray(0, 35),
        Buffer.from('SQLite format 3'.padEnd(100)),
      ])
        assert.throws(() => open(key, foreign), /^Error: Not a Mason backup$/)
    }
  })

  it('U13.9 a pending restore replaces only an unconfigured master', () => {
    const target = mkdtempSync(path.join(dir, 'pending-'))
    const lines: string[] = []
    assert.equal(
      applyPendingRestore(target, (line) => lines.push(line)),
      false,
    )
    writeFileSync(path.join(target, PENDING_RESTORE), 'restored')
    const empty = new DatabaseSync(path.join(target, 'master.sqlite'))
    empty.close()
    assert.equal(
      applyPendingRestore(target, (line) => lines.push(line)),
      true,
    )
    assert.equal(
      readFileSync(path.join(target, 'master.sqlite'), 'utf8'),
      'restored',
    )
    // A configured master keeps its data.
    const configured = mkdtempSync(path.join(dir, 'configured-'))
    new MasterDatabase(
      new DatabaseSync(path.join(configured, 'master.sqlite')),
    ).db
      .prepare(
        "INSERT INTO accounts(name,username,password,role,created_at) VALUES('A','a','{}','admin',0)",
      )
      .run()
    writeFileSync(path.join(configured, PENDING_RESTORE), 'restored')
    assert.equal(
      applyPendingRestore(configured, (line) => lines.push(line)),
      false,
    )
    assert(!existsSync(path.join(configured, PENDING_RESTORE)))
    assert.match(lines.join('\n'), /already set up/)
  })
})

describe('Backups one at a time, carrying changes, and falling back to the GitHub connection', function () {
  this.timeout(120_000)
  const clock = Date.UTC(2026, 9, 1, 12)
  /** Git that runs for real unless `refuse` names a URL or the run, as GitHub would refuse it. */
  type Rule = (args: string[]) => Error | undefined
  const refusal = (): Error =>
    Object.assign(new Error('Command failed: git push'), {
      stderr:
        'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n',
    })
  const setup = async (
    options: {
      repository?: (bare: string) => string
      auth?: 'deployKey' | 'github'
      rule?: Rule
      github?: boolean
      hasGitHub?: boolean
      githubRule?: Rule
    } = {},
  ): Promise<{
    dir: string
    bare: string
    database: MasterDatabase
    backups: Backups
    calls: string[]
    clone: () => string
  }> => {
    const dir = root('backup-change-')
    const bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
      () => clock,
    )
    const settings = new Settings(database)
    const calls: string[] = []
    const remotes = new Map<string, string>()
    const githubUrl = `file://${bare}`
    const backups = new Backups({
      master: database,
      dir: path.join(dir, 'master'),
      scratch: path.join(dir, 'master', 'scratch'),
      setting: (): BackupSetting | undefined =>
        settings.value('backup') as BackupSetting | undefined,
      fingerprint: 'mldsa65:test',
      attempts: 2,
      ...(options.github === false
        ? {}
        : {
            github: async (): Promise<{
              url: string
              env: NodeJS.ProcessEnv
            }> => {
              calls.push('github-access')
              return { url: githubUrl, env: { MASON_TEST_ACCESS: 'github' } }
            },
          }),
      hasGitHub: (): boolean => options.hasGitHub ?? true,
      git: async (args, { cwd, env, input }): Promise<string> => {
        const github = env.MASON_TEST_ACCESS === 'github'
        calls.push(
          `${github ? 'github' : 'key'}:${args.find((arg) => /^(fetch|push|ls-remote)$/.test(arg)) ?? args[args.length - 1]}`,
        )
        // The clone's named remote: a rule sees the URL it stands for, on
        // the commands that reach it.
        if (args.includes('remote') && args.includes('add'))
          remotes.set(cwd, args.at(-1)!)
        else {
          const seen = args.map((arg) =>
            arg === 'backup' ? (remotes.get(cwd) ?? arg) : arg,
          )
          const refused = (github ? options.githubRule : options.rule)?.(seen)
          if (refused != null) throw refused
        }
        return runGit(args, { cwd, env, input })
      },
    })
    settings.register('backup', {
      ...backupArea,
      changed: () => {
        backups.key()
      },
    })
    await settings.set(localOperator, 'backup', {
      repository: options.repository?.(bare) ?? bare,
      branch: 'backups',
      auth: options.auth ?? 'deployKey',
    })
    return {
      dir,
      bare,
      database,
      backups,
      calls,
      clone: (): string => {
        const out = mkdtempSync(path.join(dir, 'clone-'))
        git(out, 'clone', '-q', '--branch', 'backups', bare, 'repo')
        return path.join(out, 'repo')
      },
    }
  }
  const latest = (t: { bare: string; backups: Backups }): DatabaseSync =>
    pushedDatabase(t.bare, 'backups', t.backups.keyText())
  const runs = (database: MasterDatabase): Json[] =>
    database.db
      .prepare('SELECT status,auth,error FROM backup_runs ORDER BY id')
      .all()
      .map((row) => ({ ...row }))

  it('U13.14 backups calls made while one is queued or running share it, and a change waits for the backup before it', async () => {
    const t = await setup()
    const [a, b] = [t.backups.backup(), t.backups.backup()]
    let before: Json[] = []
    const change = t.backups.change(async (push) => {
      // The backup asked for first has finished before the change starts.
      before = runs(t.database).map((run) => run.status)
      await push((db) => db.exec("INSERT INTO meta(key,value) VALUES('x','1')"))
    })
    assert.deepEqual(await a, await b)
    await change
    assert.deepEqual(before, ['succeeded'])
    assert.deepEqual(
      runs(t.database).map((run) => run.status),
      ['succeeded', 'succeeded'],
    )
    // A change holds the queue: a backup asked for meanwhile runs after it.
    const later: string[] = []
    const slow = t.backups.change(async (push) => {
      await push(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 50))
      later.push('change applied')
    })
    const after = t.backups.backup().then(() => later.push('backup'))
    await Promise.all([slow, after])
    assert.deepEqual(later, ['change applied', 'backup'])
  })

  it('U13.14 a change is in the pushed snapshot and not in the live database; a failed push rejects and records the failure', async () => {
    const t = await setup()
    await t.backups.change(async (push) => {
      await push((db) =>
        db.exec("INSERT INTO meta(key,value) VALUES('carried','yes')"),
      )
    })
    const pushed = latest(t)
    assert.equal(
      (
        pushed.prepare("SELECT value FROM meta WHERE key='carried'").get() as {
          value: string
        }
      ).value,
      'yes',
    )
    pushed.close()
    assert.equal(
      t.database.db.prepare("SELECT value FROM meta WHERE key='carried'").get(),
      undefined,
    )
    assert.equal(t.backups.status().lastSuccess!.auth, 'deployKey')
    // A push that fails: the change rejects with git's error, and the run is failed.
    const broken = await setup({
      rule: (args) =>
        args.includes('push') ? new Error('network is down') : undefined,
    })
    let ran = false
    await assert.rejects(
      broken.backups.change(async (push) => {
        await push((db) =>
          db.exec("INSERT INTO meta(key,value) VALUES('lost','yes')"),
        )
        ran = true
      }),
      /network is down/,
    )
    assert.equal(ran, false)
    assert.equal(runs(broken.database).at(-1)!.status, 'failed')
    assert.equal(
      broken.database.db
        .prepare("SELECT value FROM meta WHERE key='lost'")
        .get(),
      undefined,
    )
    // The queue goes on after a failed change.
    assert.equal((await broken.backups.backup()).backedUp, false)
  })

  it('U13.15 a deploy key GitHub refuses falls back to the GitHub connection', async () => {
    const t = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? refusal()
          : undefined,
    })
    const status = await t.backups.backup()
    assert.equal(status.backedUp, true, JSON.stringify(status))
    assert.equal(status.lastSuccess!.auth, 'github')
    assert(t.calls.includes('github-access'))
    assert.equal(git(t.clone(), 'rev-list', '--count', 'HEAD').trim(), '1')
  })

  it('U13.15 the fallback needs a connection and a GitHub repository, and says why when it has neither', async () => {
    const refusing: Rule = (args) =>
      args.some((arg) => /github\.com|gitlab\.com/.test(arg))
        ? refusal()
        : undefined
    const none = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: refusing,
      hasGitHub: false,
    })
    const noConnection = await none.backups.backup()
    assert.match(
      noConnection.lastFailure!.error,
      /^The deploy key was refused \(git@github\.com: Permission denied \(publickey\)\. fatal: Could not read from remote repository\.\), and the master has no GitHub connection$/,
    )
    assert(!none.calls.includes('github-access'))
    const gitlab = await setup({
      repository: () => 'git@gitlab.com:org/backup.git',
      rule: refusing,
    })
    assert.match(
      (await gitlab.backups.backup()).lastFailure!.error,
      /and git@gitlab\.com:org\/backup\.git is not on GitHub$/,
    )
    assert(!gitlab.calls.includes('github-access'))
    // ssh:// is not a form the connection gives credentials to.
    const sshUrl = await setup({
      repository: () => 'ssh://git@github.com/EdgeApp/backup-test.git',
      rule: refusing,
    })
    assert.match(
      (await sshUrl.backups.backup()).lastFailure!.error,
      /is not on GitHub$/,
    )
    // Both refused.
    const both = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: refusing,
      githubRule: (args) => (args.includes('push') ? refusal() : undefined),
    })
    assert.match(
      (await both.backups.backup()).lastFailure!.error,
      /^The deploy key was refused \(.*\); the GitHub connection was refused too \(git@github\.com: Permission denied/,
    )
    // The connection failing some other way says so.
    const flaky = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: refusing,
      githubRule: (args) =>
        args.includes('push') ? new Error('connection reset') : undefined,
    })
    assert.match(
      (await flaky.backups.backup()).lastFailure!.error,
      /the GitHub connection failed \(connection reset\)$/,
    )
  })

  it('U13.15 only a refusal falls back: other failures, a foreign commit and auth github do not try the other credential', async () => {
    const network = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? new Error('Could not resolve host: github.com')
          : undefined,
    })
    assert.match(
      (await network.backups.backup()).lastFailure!.error,
      /^Could not resolve host/,
    )
    assert(!network.calls.includes('github-access'))
    const foreign = await setup()
    await foreign.backups.backup()
    const repo = foreign.clone()
    writeFileSync(path.join(repo, 'note.txt'), 'someone else')
    git(repo, 'add', '.')
    git(
      repo,
      '-c',
      'user.name=Someone',
      '-c',
      'user.email=someone@example.test',
      'commit',
      '-qm',
      'Not a backup',
    )
    git(repo, 'push', '-q', 'origin', 'backups')
    assert.match(
      (await foreign.backups.backup()).lastFailure!.error,
      /did not write/,
    )
    assert(!foreign.calls.includes('github-access'))
    const viaGitHub = await setup({
      auth: 'github',
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
    })
    const status = await viaGitHub.backups.backup()
    assert.equal(status.lastSuccess!.auth, 'github', JSON.stringify(status))
    assert(viaGitHub.calls.every((call) => !call.startsWith('key:')))
  })

  it('U13.15 a host that cannot be reached is not a refusal, and a refused key is not retried', async () => {
    // As execFile reports it: the command line, then git's stderr.
    const unreachable = (): Error => {
      const stderr =
        'ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.\n'
      return Object.assign(new Error(`Command failed: git fetch\n${stderr}`), {
        stderr,
      })
    }
    const offline = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? unreachable()
          : undefined,
    })
    assert.match(
      (await offline.backups.backup()).lastFailure!.error,
      /Connection timed out/,
    )
    assert(!offline.calls.includes('github-access'))
    // Two attempts are allowed, and the unreachable host gets both.
    assert.equal(offline.calls.filter((call) => call === 'key:fetch').length, 2)
    // OpenSSH's other ways of saying the connection dropped.
    for (const dropped of [
      'Connection closed by 140.82.112.3 port 22',
      'Connection to github.com closed by remote host.',
      'client_loop: send disconnect: Broken pipe',
    ]) {
      const t = await setup({
        repository: () => 'git@github.com:EdgeApp/backup-test.git',
        rule: (args) =>
          args.includes('git@github.com:EdgeApp/backup-test.git')
            ? Object.assign(
                new Error(`Command failed: git fetch\n${dropped}`),
                {
                  stderr: `${dropped}\nfatal: Could not read from remote repository.\n`,
                },
              )
            : undefined,
      })
      await t.backups.backup()
      assert(!t.calls.includes('github-access'), dropped)
      assert.equal(t.calls.filter((call) => call === 'key:fetch').length, 2)
    }
    const refused = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? refusal()
          : undefined,
    })
    assert.equal((await refused.backups.backup()).lastSuccess!.auth, 'github')
    assert.equal(refused.calls.filter((call) => call === 'key:fetch').length, 1)
    // A git its timeout killed, as execFile reports it: no stderr, so the
    // reason says it timed out, and it is neither retried nor followed by ls-remote.
    const stalled = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? Object.assign(new Error('Command failed: git -c x=y fetch -q'), {
              killed: true,
              signal: 'SIGKILL',
              stderr: '',
            })
          : undefined,
    })
    assert.equal(
      (await stalled.backups.backup()).lastFailure!.error,
      'git fetch timed out after 60 minutes',
    )
    // Transfers get an hour, local commands ten minutes.
    assert.equal(gitMinutes(['-c', 'a=b', 'fetch', '-q', 'url']), 60)
    assert.equal(gitMinutes(['push', 'url']), 60)
    assert.equal(gitMinutes(['clone', 'url', 'dir']), 60)
    assert.equal(gitMinutes(['ls-remote', '--heads', 'url']), 60)
    // A restore's clone fetches the files these two write.
    assert.equal(gitMinutes(['read-tree', '--reset', '-u', 'a:latest']), 60)
    assert.equal(gitMinutes(['checkout', '-q', 'a', '--', 'latest.enc']), 60)
    assert.equal(gitMinutes(['-c', 'a=b', 'commit', '-qm', 'x']), 10)
    // `git init -q`, the named remote, then the one fetch.
    assert.deepEqual(
      stalled.calls.filter((call) => call.startsWith('key:')),
      ['key:-q', 'key:git@github.com:EdgeApp/backup-test.git', 'key:fetch'],
    )
    assert(!stalled.calls.includes('github-access'))
    await assert.rejects(
      stalled.backups.change(async (push) => {
        await push(() => undefined)
      }),
      (error: Error) =>
        error instanceof BackupFailed &&
        error.message === 'git fetch timed out after 60 minutes',
    )
  })

  it('U13.14 a plain backup that cannot take its snapshot is recorded as failed', async () => {
    const t = await setup()
    await t.backups.backup()
    const keyFile = path.join(t.dir, 'master', 'backup.key')
    const key = readFileSync(keyFile, 'utf8')
    writeFileSync(keyFile, 'not a key\n')
    try {
      const status = await t.backups.backup()
      assert.equal(status.backedUp, false)
      assert.match(status.lastFailure!.error, /not a Mason backup key/)
      assert.match(t.backups.notice()!, /The last backup failed/)
    } finally {
      writeFileSync(keyFile, key)
    }
  })

  it('U13.15 git runs with the stall limits: ssh keep-alives and a timeout on the deploy key, a low-speed limit on every access', async () => {
    const seen: NodeJS.ProcessEnv[] = []
    const t = await setup({
      rule: () => undefined,
    })
    ;(t.backups as unknown as { options: { git: unknown } }).options.git =
      async (
        args: string[],
        options: Parameters<typeof runGit>[1],
      ): Promise<string> => {
        seen.push(options.env)
        return runGit(args, options)
      }
    await t.backups.backup()
    const env = seen[0]!
    assert.match(String(env.GIT_SSH_COMMAND), /ConnectTimeout=20/)
    assert.match(String(env.GIT_SSH_COMMAND), /ServerAliveInterval=15/)
    assert.equal(env.GIT_HTTP_LOW_SPEED_LIMIT, '1000')
    assert.equal(env.GIT_HTTP_LOW_SPEED_TIME, '60')
  })

  it('U13.14 a change that fails on the snapshot copy rejects with its own error and records no backup', async () => {
    const t = await setup()
    await assert.rejects(
      t.backups.change(async (push) => {
        await push(() => {
          throw new Error('no such column: nope')
        })
      }),
      (error: Error) =>
        error.message === 'no such column: nope' &&
        error.name !== 'BackupFailed',
    )
    assert.deepEqual(runs(t.database), [])
    assert.equal(t.backups.notice(), 'This master is not backed up')
  })

  it('U13.15 with real git: a GitHub URL the deploy key cannot reach falls back to the connection', async () => {
    const dir = root('backup-real-')
    const bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    const home = path.join(dir, 'home')
    mkdirSync(home)
    // The deploy key's git reaches a repository that does not exist, as GitHub answers a key it refuses.
    writeFileSync(
      path.join(home, '.gitconfig'),
      `[url "file://${path.join(dir, 'missing.git')}"]\n\tinsteadOf = git@github.com:EdgeApp/backup-test.git\n`,
    )
    mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
      () => clock,
    )
    const settings = new Settings(database)
    const backups = new Backups({
      master: database,
      dir: path.join(dir, 'master'),
      scratch: path.join(dir, 'master', 'scratch'),
      setting: (): BackupSetting | undefined =>
        settings.value('backup') as BackupSetting | undefined,
      fingerprint: 'mldsa65:test',
      attempts: 1,
      github: async (): Promise<{ url: string; env: NodeJS.ProcessEnv }> => ({
        url: `file://${bare}`,
        env: {},
      }),
      hasGitHub: (): boolean => true,
    })
    settings.register('backup', {
      ...backupArea,
      changed: () => {
        backups.key()
      },
    })
    await settings.set(localOperator, 'backup', {
      repository: 'git@github.com:EdgeApp/backup-test.git',
      branch: 'backups',
    })
    const saved = process.env.HOME
    process.env.HOME = home
    try {
      const status = await backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      assert.equal(status.lastSuccess!.auth, 'github')
    } finally {
      process.env.HOME = saved
    }
    assert.match(
      git(dir, '--git-dir', bare, 'log', '--format=%s', 'backups'),
      /^Mason backup /,
    )
  })

  const head = (bare: string): string =>
    git(path.dirname(bare), '--git-dir', bare, 'rev-parse', 'backups').trim()
  const commits = (bare: string): number =>
    Number(
      git(
        path.dirname(bare),
        '--git-dir',
        bare,
        'rev-list',
        '--count',
        'backups',
      ).trim(),
    )
  const lastRun = (database: MasterDatabase): Json => ({
    ...database.db
      .prepare(
        'SELECT status,commit_sha,auth,error,content_digest FROM backup_runs ORDER BY id DESC LIMIT 1',
      )
      .get(),
  })

  it('U13.17 a plain backup of unchanged contents records unchanged, pushes nothing and checks the remote', async () => {
    const t = await setup()
    const first = await t.backups.backup()
    assert.equal(first.lastSuccess!.kind, 'commit')
    const pushed = head(t.bare)
    assert.match(lastRun(t.database).content_digest, /^[0-9a-f]{64}$/)
    assert.match(t.backups.summary()!, /^last pushed \S+Z \([0-9a-f]{8}\)$/)
    t.calls.length = 0
    const second = await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'unchanged')
    assert.equal(lastRun(t.database).commit_sha, pushed)
    assert.equal(lastRun(t.database).auth, 'deployKey')
    assert.equal(commits(t.bare), 1)
    // It asked the remote for the branch's head, and fetched and pushed nothing.
    assert.deepEqual(
      t.calls.filter((call) => call.startsWith('key:')),
      ['key:ls-remote'],
    )
    assert.equal(second.backedUp, true)
    assert.equal(second.lastSuccess!.commit, pushed)
    assert.equal(second.lastUnchanged!.commit, pushed)
    assert(second.lastUnchanged!.at >= second.lastSuccess!.at)
    assert.equal(second.nextAt, undefined)
    assert.equal(t.backups.notice(), undefined)
    assert.match(
      t.backups.summary()!,
      new RegExp(
        `^unchanged as of \\S+Z, last pushed \\S+Z \\(${pushed.slice(0, 8)}\\)$`,
      ),
    )
    // A changed row pushes again, and the status is the push's.
    t.database.db.prepare("INSERT INTO meta(key,value) VALUES('x','1')").run()
    const third = await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'succeeded')
    assert.equal(commits(t.bare), 2)
    assert.equal(third.lastUnchanged, undefined)
    assert.equal(third.lastSuccess!.commit, head(t.bare))
    // A digest that fails counts as changed, and pushes.
    const options = (t.backups as unknown as { options: Json }).options
    options.digest = (): string => {
      throw new Error('cannot read the snapshot')
    }
    await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'succeeded')
    assert.equal(lastRun(t.database).content_digest, null)
    assert.equal(commits(t.bare), 3)
    delete options.digest
    // With no digest to compare against, the next plain backup pushes too.
    await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'succeeded')
    assert.equal(commits(t.bare), 4)
    // A change always pushes, even when it changes nothing.
    await t.backups.change(async (push) => {
      await push(() => undefined)
    })
    assert.equal(lastRun(t.database).status, 'succeeded')
    assert.equal(commits(t.bare), 5)
    // Its digest is the one the next plain backup compares against.
    await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'unchanged')
    assert.equal(commits(t.bare), 5)
  })

  it('U13.17 a branch that was deleted or moved is pushed again; a foreign commit is refused', async () => {
    const t = await setup()
    await t.backups.backup()
    const first = head(t.bare)
    t.database.db.prepare("INSERT INTO meta(key,value) VALUES('x','1')").run()
    await t.backups.backup()
    const second = head(t.bare)
    // The branch moved back to an earlier commit the master wrote.
    git(t.dir, '--git-dir', t.bare, 'update-ref', 'refs/heads/backups', first)
    await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'succeeded')
    const third = head(t.bare)
    assert.notEqual(third, second)
    assert.equal(
      git(t.dir, '--git-dir', t.bare, 'rev-parse', 'backups^').trim(),
      first,
    )
    // The branch deleted: started again.
    git(t.dir, '--git-dir', t.bare, 'update-ref', '-d', 'refs/heads/backups')
    const status = await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'succeeded')
    assert.equal(status.lastSuccess!.kind, 'commit')
    assert.equal(commits(t.bare), 1)
    // A commit the master did not write.
    const repo = t.clone()
    writeFileSync(path.join(repo, 'note.txt'), 'someone else')
    git(repo, 'add', '.')
    git(
      repo,
      '-c',
      'user.name=Someone',
      '-c',
      'user.email=someone@example.test',
      'commit',
      '-qm',
      'Not a backup',
    )
    git(repo, 'push', '-q', 'origin', 'backups')
    const refused = await t.backups.backup()
    assert.equal(refused.backedUp, false)
    assert.match(refused.lastFailure!.error, /did not write/)
    assert.equal(lastRun(t.database).status, 'failed')
  })

  it('U13.17 the remote check falls back to the GitHub connection, and a failed check is a failed backup', async () => {
    const t = await setup({
      repository: () => 'git@github.com:EdgeApp/backup-test.git',
      rule: (args) =>
        args.includes('git@github.com:EdgeApp/backup-test.git')
          ? refusal()
          : undefined,
    })
    assert.equal((await t.backups.backup()).lastSuccess!.auth, 'github')
    t.calls.length = 0
    const status = await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'unchanged')
    assert.equal(lastRun(t.database).auth, 'github')
    assert.equal(status.backedUp, true)
    assert.deepEqual(
      t.calls.filter((call) => /ls-remote|fetch|push/.test(call)),
      ['key:ls-remote', 'github:ls-remote'],
    )
    // The remote cannot be reached: the run fails with git's reason, after its attempts.
    let down = true
    const broken = await setup({
      rule: (args) =>
        down && args.includes('ls-remote')
          ? Object.assign(new Error('Command failed: git ls-remote'), {
              stderr:
                'ssh: Could not resolve host: backups.example.test\nfatal: Could not read from remote repository.\n',
            })
          : undefined,
    })
    down = false
    await broken.backups.backup()
    down = true
    broken.calls.length = 0
    const failed = await broken.backups.backup()
    assert.equal(failed.backedUp, false)
    assert.equal(lastRun(broken.database).status, 'failed')
    assert.match(failed.lastFailure!.error, /Command failed: git ls-remote/)
    assert.match(
      broken.backups.notice()!,
      /^The last backup failed: Command failed: git ls-remote/,
    )
    assert.match(
      broken.backups.summary()!,
      /^failed \S+Z: Command failed: git ls-remote/,
    )
    assert.deepEqual(broken.calls, ['key:ls-remote', 'key:ls-remote'])
    // Reachable again: unchanged since the last push, and backed up.
    down = false
    assert.equal((await broken.backups.backup()).backedUp, true)
    assert.equal(lastRun(broken.database).status, 'unchanged')
    assert.equal(broken.backups.notice(), undefined)
  })

  it('U13.17 a long quiet stretch never prunes the last push away', async () => {
    const t = await setup()
    // The digest is not what this case is about: keep it cheap.
    const options = (t.backups as unknown as { options: Json }).options
    options.digest = (): string => 'quiet'
    await t.backups.backup()
    const pushed = head(t.bare)
    await t.backups.backup()
    for (let run = 0; run < 150; run++) await t.backups.backup()
    const rows = t.database.db
      .prepare('SELECT status,commit_sha FROM backup_runs ORDER BY id')
      .all() as Json[]
    assert.equal(rows.length, 101)
    assert.equal(rows[0].status, 'succeeded')
    assert.equal(rows[0].commit_sha, pushed)
    assert(rows.slice(1).every((row: Json) => row.status === 'unchanged'))
    const status = await t.backups.backup()
    assert.equal(lastRun(t.database).status, 'unchanged')
    assert.equal(status.lastSuccess!.commit, pushed)
    assert.equal(commits(t.bare), 1)
  })

  it('U13.17 migration 37 keeps every backup run and its id, with no digest', () => {
    const dir = root('backup-migration-')
    const db = new DatabaseSync(path.join(dir, 'master.sqlite'))
    migrateMaster(db)
    // The schema-35 table, as a master before this migration has it.
    db.exec(`
      DROP TABLE backup_runs;
      CREATE TABLE backup_runs (
        id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
        kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
        commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      ALTER TABLE backup_runs ADD COLUMN auth TEXT;
      INSERT INTO backup_runs VALUES(7,1,2,'succeeded','orphan','aaa',NULL,1,'deployKey');
      INSERT INTO backup_runs VALUES(9,3,4,'failed','commit',NULL,'down',2,NULL);
      UPDATE meta SET value='35' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare('SELECT * FROM backup_runs ORDER BY id')
        .all()
        .map((row) => ({ ...row })),
      [
        {
          id: 7,
          started_at: 1,
          finished_at: 2,
          status: 'succeeded',
          kind: 'orphan',
          commit_sha: 'aaa',
          error: null,
          attempts: 1,
          auth: 'deployKey',
          content_digest: null,
        },
        {
          id: 9,
          started_at: 3,
          finished_at: 4,
          status: 'failed',
          kind: 'commit',
          commit_sha: null,
          error: 'down',
          attempts: 2,
          auth: null,
          content_digest: null,
        },
      ],
    )
    db.prepare(
      "INSERT INTO backup_runs(started_at,status) VALUES(5,'unchanged')",
    ).run()
    assert.equal(
      (db.prepare('SELECT MAX(id) id FROM backup_runs').get() as Json).id,
      10,
    )
    // Replaying the migration leaves the table as it is.
    db.prepare("UPDATE meta SET value='35' WHERE key='master_schema'").run()
    migrateMaster(db)
    assert.equal(
      (db.prepare('SELECT COUNT(*) n FROM backup_runs').get() as Json).n,
      3,
    )
    db.close()
  })
})

describe('Backups after settings edits, and retries of failed backups', function () {
  this.timeout(120_000)
  /** Timers the test fires by hand, each with the fake-clock time it is due. */
  interface Timer {
    fn: () => void
    ms: number
    at: number
    cleared: boolean
    fired: boolean
  }
  const setup = async (
    options: {
      configure?: boolean
      /** 120 s unless given, the wait these cases count in; `null` leaves it unset (`DEBOUNCE_SECONDS`). */
      debounceSeconds?: number | null
      /** Registers the area as the running master does, through `Backups.area()`. */
      asMaster?: boolean
    } = {},
  ): Promise<{
    dir: string
    bare: string
    database: MasterDatabase
    settings: Settings
    backups: Backups
    timers: Timer[]
    live: () => Timer[]
    clock: { now: number }
    failing: { push: boolean }
    during: { push?: () => void }
    edit: () => void
    fire: (timer: Timer) => Promise<void>
    advance: (ms: number) => Promise<number[]>
    runs: () => Array<{ status: string; started_at: number }>
    commits: () => number
    logged: string[]
    make: () => Backups
  }> => {
    const dir = root('backup-triggers-')
    const bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
    const clock = { now: Date.UTC(2026, 9, 1, 12) }
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
      () => clock.now,
    )
    const settings = new Settings(database)
    const timers: Timer[] = []
    const failing = { push: false }
    const during: { push?: () => void } = {}
    const logged: string[] = []
    const make = (): Backups =>
      new Backups({
        master: database,
        dir: path.join(dir, 'master'),
        scratch: path.join(dir, 'master', 'scratch'),
        setting: (): BackupSetting | undefined =>
          settings.value('backup') as BackupSetting | undefined,
        fingerprint: 'mldsa65:test',
        attempts: 1,
        timers: {
          set: (fn, ms): Timer => {
            const timer = {
              fn,
              ms,
              at: clock.now + ms,
              cleared: false,
              fired: false,
            }
            timers.push(timer)
            return timer
          },
          clear: (handle): void => {
            ;(handle as Timer).cleared = true
          },
        },
        log: (line) => logged.push(line),
        git: async (args, { cwd, env, input }): Promise<string> => {
          if (args.includes('push')) during.push?.()
          if (failing.push && args.some((arg) => /^(push|fetch)$/.test(arg)))
            throw Object.assign(new Error('Command failed: git push'), {
              stderr: 'fatal: unable to access the backup repository\n',
            })
          return runGit(args, { cwd, env, input })
        },
      })
    const backups = make()
    settings.register(
      'backup',
      options.asMaster === true
        ? backups.area()
        : {
            ...backupArea,
            changed: (): void => {
              backups.key()
            },
          },
    )
    // As on a running master: every audited edit touches.
    database.edits.add(() => {
      backups.touch()
    })
    if (options.configure !== false)
      await settings.set(localOperator, 'backup', {
        repository: bare,
        branch: 'backups',
        ...(options.debounceSeconds === null
          ? {}
          : { debounceSeconds: options.debounceSeconds ?? 120 }),
      })
    const live = (): Timer[] =>
      timers.filter((timer) => !timer.cleared && !timer.fired)
    let edits = 0
    const fire = async (timer: Timer): Promise<void> => {
      timer.fired = true
      timer.fn()
      // The timer's backup is the one queued; this shares it.
      await backups.backup().catch(() => undefined)
    }
    const runs = (): Array<{ status: string; started_at: number }> =>
      database.db
        .prepare('SELECT status,started_at FROM backup_runs ORDER BY id')
        .all()
        .map((row) => ({ ...row })) as Array<{
        status: string
        started_at: number
      }>
    return {
      dir,
      bare,
      database,
      settings,
      backups,
      timers,
      live,
      clock,
      failing,
      during,
      logged,
      make,
      edit: (): void => {
        database.db
          .prepare(
            "INSERT INTO meta(key,value) VALUES('edit',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(String(++edits))
      },
      fire,
      /** Moves the clock on by `ms`, firing each timer as its time comes; the start times of the runs it fired. */
      advance: async (ms: number): Promise<number[]> => {
        const end = clock.now + ms
        const started: number[] = []
        for (;;) {
          const next = live()
            .filter((timer) => timer.at <= end)
            .sort((a, b) => a.at - b.at)[0]
          if (next == null) break
          clock.now = Math.max(clock.now, next.at)
          started.push(clock.now)
          await fire(next)
        }
        clock.now = end
        return started
      },
      runs,
      commits: (): number =>
        Number(
          git(dir, '--git-dir', bare, 'rev-list', '--count', 'backups').trim(),
        ),
    }
  }
  const dueAt = (database: MasterDatabase): number | undefined => {
    const row = database.db
      .prepare("SELECT value FROM meta WHERE key='backup_due_at'")
      .get() as { value: string } | undefined
    return row == null ? undefined : Number(row.value)
  }

  it('U13.19 an edit backs up at once after two quiet minutes, never in the caller’s turn or transaction', async () => {
    const t = await setup()
    // Configuring backups is itself an edit: no backup yet, so it starts at once.
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 0)
    assert.deepEqual(t.runs(), [])
    await t.fire(t.live()[0]!)
    assert.deepEqual(
      t.runs().map((run) => run.status),
      ['succeeded'],
    )
    assert.equal(dueAt(t.database), undefined, 'the run covered the edit')
    // Two minutes later an edit inside a transaction starts nothing in it.
    t.clock.now += 120_000
    t.database.transaction(() => {
      t.edit()
      t.database.audit(localOperator, 'settings.set', 'x')
      assert.equal(t.runs().length, 1, 'nothing ran in the transaction')
    })
    assert.equal(t.runs().length, 1, 'nothing ran in the caller’s turn')
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 0)
    assert.equal(dueAt(t.database), t.clock.now)
    assert.equal(t.backups.status().nextAt, t.clock.now)
    await t.fire(t.live()[0]!)
    assert.deepEqual(
      t.runs().map((run) => run.status),
      ['succeeded', 'succeeded'],
    )
    assert.equal(t.commits(), 2)
    assert.equal(t.backups.status().nextAt, undefined)
  })

  it('U13.19 an edit within two minutes of the last backup waits for them; later edits join it, and a stream backs up every two minutes', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    t.clock.now += 30_000
    t.edit()
    t.backups.touch()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 90_000)
    const scheduled = t.timers.length
    t.clock.now += 20_000
    t.backups.touch()
    t.clock.now += 20_000
    t.backups.touch()
    assert.equal(t.timers.length, scheduled, 'the edits joined it')
    assert.equal(t.backups.status().nextAt, t.live()[0]!.at)
    const started = await t.advance(50_000)
    assert.equal(started.length, 1)
    assert.equal(t.runs().length, 2)
    assert.equal(t.commits(), 2, 'it pushed once')
    // A stream: an edit every 20 s for ten minutes backs up every 120 s.
    const pushes: number[] = []
    t.clock.now += 200_000
    for (let second = 0; second < 600; second += 20) {
      pushes.push(...(await t.advance(20_000)))
      t.edit()
      t.backups.touch()
    }
    pushes.push(...(await t.advance(130_000)))
    assert(pushes.length >= 5, String(pushes.length))
    const finishes = (
      t.database.db
        .prepare(
          "SELECT started_at,finished_at FROM backup_runs WHERE status='succeeded' ORDER BY id",
        )
        .all() as Array<{ started_at: number; finished_at: number }>
    ).slice(2)
    assert.equal(finishes.length, pushes.length)
    for (let i = 1; i < finishes.length; i++)
      assert.equal(
        finishes[i]!.started_at - finishes[i - 1]!.finished_at,
        120_000,
      )
    // The first edit of the stream found the last backup old enough: at once.
    assert.equal(finishes[0]!.started_at, pushes[0])
    assert.equal(t.live().length, 0, 'the last backup held the last edit')
  })

  it('U13.19 an edit during a backup is scheduled from that run; a plain backup cancels a scheduled one; a change counts as the previous backup', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    t.clock.now += 300_000
    const running = t.backups.backup()
    // An edit queued before the backup starts is in its snapshot.
    t.edit()
    t.backups.touch()
    // One made after its snapshot, while it pushes, is not.
    let marked = false
    t.during.push = (): void => {
      t.during.push = undefined
      t.edit()
      t.backups.touch()
      marked = t.live().length === 0
    }
    await running
    assert(marked, 'marked, not scheduled')
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000, 'two minutes after that run')
    assert.equal(dueAt(t.database), t.clock.now + 120_000)
    // A plain backup that starts holds every edit so far: the timer goes.
    const timer = t.live()[0]!
    await t.backups.backup()
    assert(timer.cleared)
    assert.equal(t.backups.status().nextAt, undefined)
    assert.equal(dueAt(t.database), undefined)
    // A change that pushes is the previous backup.
    t.clock.now += 300_000
    await t.backups.change(async (push) => {
      await push(() => undefined)
    })
    t.backups.touch()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000)
  })

  it('U13.19 debounceSeconds sets the wait, between 10 and 3600, and a save without it keeps it; unconfigured backups ignore edits', async () => {
    const t = await setup({ debounceSeconds: 30 })
    await t.fire(t.live()[0]!)
    t.backups.touch()
    assert.equal(t.live()[0]!.ms, 30_000)
    for (const debounceSeconds of [5, 4000, 12.5, '60'])
      await assert.rejects(
        t.settings.set(localOperator, 'backup', {
          repository: t.bare,
          branch: 'backups',
          debounceSeconds,
        }),
        /backup\.debounceSeconds is a whole number of seconds from 10 to 3600/,
      )
    // The Backups page saves only the repository and branch.
    await t.settings.set(localOperator, 'backup', {
      repository: t.bare,
      branch: 'backups',
    })
    assert.equal(
      (t.settings.value('backup') as BackupSetting).debounceSeconds,
      30,
    )
    // Unset, the field is not stored and an edit waits DEBOUNCE_SECONDS, 30 minutes.
    const fresh = await setup({ debounceSeconds: null })
    assert(!('debounceSeconds' in fresh.settings.value('backup')!))
    assert.equal(DEBOUNCE_SECONDS, 1800)
    await fresh.fire(fresh.live()[0]!)
    fresh.clock.now += 60_000
    fresh.backups.touch()
    assert.equal(fresh.live()[0]!.ms, 1_740_000)
    // With no backups configured an edit does nothing.
    const none = await setup({ configure: false })
    none.edit()
    none.backups.touch()
    none.database.audit(localOperator, 'person.create', '1')
    assert.equal(none.timers.length, 0)
    assert.equal(dueAt(none.database), undefined)
    none.backups.start()
    assert.equal(none.timers.length, 0)
  })

  it('U13.19 backup_due_at is written by an edit, cleared by the backup that holds it, and a backup still due runs when the next Backups starts', async () => {
    const t = await setup()
    assert.equal(dueAt(t.database), t.clock.now)
    await t.fire(t.live()[0]!)
    // The snapshot was taken while the edit was due; a master restored from
    // it owes no backup, since the snapshot holds the edit.
    const target = path.join(t.dir, 'restored.sqlite')
    await restoreBackup({
      repository: t.bare,
      branch: 'backups',
      key: t.backups.keyText(),
      target,
      scratch: path.join(t.dir, 'restore-scratch'),
    })
    const restored = new MasterDatabase(new DatabaseSync(target))
    assert.equal(dueAt(restored), undefined)
    restored.db.close()
    t.clock.now += 60_000
    t.edit()
    t.backups.touch()
    const at = t.clock.now + 60_000
    assert.equal(dueAt(t.database), at)
    // The master stops before the backup runs.
    await t.backups.stop()
    assert(t.timers.at(-1)!.cleared)
    assert.equal(dueAt(t.database), at)
    // The next start schedules it for the same time.
    const next = t.make()
    next.start()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.at, at)
    assert.equal(next.status().nextAt, at)
    await next.stop()
    // Once the time has passed, it runs at once.
    t.clock.now = at + 600_000
    const later = t.make()
    later.start()
    assert.equal(t.live()[0]!.ms, 0)
    const timer = t.live()[0]!
    timer.fired = true
    timer.fn()
    await later.backup()
    assert.equal(
      t.runs().at(-1)!.status,
      'succeeded',
      'it pushed the edit made before the stop',
    )
    assert.equal(dueAt(t.database), undefined)
    // A start with nothing due schedules nothing.
    const quiet = t.make()
    quiet.start()
    assert.equal(t.live().length, 0)
  })

  it('U13.20 a failed backup retries after 1, 2, 4, 8, 16, then every 30 minutes; a success resets it; edits join the wait', async () => {
    const t = await setup()
    t.failing.push = true
    const waits: number[] = []
    await t.fire(t.live()[0]!)
    for (let failure = 1; failure <= 7; failure++) {
      assert.equal(t.runs().at(-1)!.status, 'failed')
      const retry = t.live()
      assert.equal(retry.length, 1)
      waits.push(retry[0]!.ms / 60_000)
      const status = t.backups.status()
      assert.equal(status.nextAt, t.clock.now + retry[0]!.ms)
      assert.match(
        t.backups.summary()!,
        new RegExp(
          `^failed \\S+Z: .*; next try ${new Date(status.nextAt!).toISOString()}$`,
        ),
      )
      assert.match(t.backups.notice()!, /^The last backup failed: /)
      assert.equal(dueAt(t.database), status.nextAt)
      if (failure === 3) {
        // An edit during the wait joins the retry.
        const scheduled = t.timers.length
        t.edit()
        t.backups.touch()
        assert.equal(t.timers.length, scheduled)
        assert.equal(t.backups.status().nextAt, status.nextAt)
      }
      if (failure < 7) await t.advance(retry[0]!.ms)
    }
    assert.deepEqual(waits, [1, 2, 4, 8, 16, 30, 30])
    // The repository is back: the retry pushes, and the sequence starts over.
    t.failing.push = false
    await t.advance(30 * 60_000)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0)
    assert.equal(t.backups.status().nextAt, undefined)
    assert.equal(t.backups.notice(), undefined)
    assert.equal(dueAt(t.database), undefined)
    t.failing.push = true
    t.clock.now += 300_000
    t.edit()
    t.backups.touch()
    await t.fire(t.live()[0]!)
    assert.equal(t.live()[0]!.ms, 60_000)
    // A change whose push fails schedules the retry too.
    t.failing.push = true
    await t.backups.backup()
    const before = t.live()[0]!.ms
    await assert.rejects(
      t.backups.change(async (push) => {
        await push(() => undefined)
      }),
      BackupFailed,
    )
    assert.equal(t.live().length, 1)
    assert(t.live()[0]!.ms > before, 'the next wait in the sequence')
  })

  it('U13.20 onSucceeded listeners run after a backup that succeeded or found nothing changed, not after a failed one or once stopping', async () => {
    const t = await setup()
    const calls: string[] = []
    const first = t.backups.onSucceeded(() => calls.push('first'))
    t.backups.onSucceeded(() => {
      throw new Error('boom')
    })
    t.backups.onSucceeded(() => calls.push('last'))
    // The save's own backup is scheduled: a push.
    await t.fire(t.live()[0]!)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.deepEqual(calls, ['first', 'last'])
    assert(
      t.logged.includes('A backup listener failed: boom'),
      String(t.logged),
    )
    // Nothing changed: unchanged, and the listeners run again.
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'unchanged')
    assert.deepEqual(calls, ['first', 'last', 'first', 'last'])
    // A failed backup calls none, and its retry and due time are as always.
    t.failing.push = true
    t.edit()
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'failed')
    assert.equal(calls.length, 4)
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 60_000)
    assert.equal(dueAt(t.database), t.clock.now + 60_000)
    // The retry succeeds: listeners run once the retry is cleared.
    t.failing.push = false
    await t.advance(60_000)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0)
    assert.equal(dueAt(t.database), undefined)
    assert.deepEqual(calls.slice(4), ['first', 'last'])
    // A change that pushes counts too; an unsubscribed listener is not called.
    first()
    await t.backups.change(async (push) => {
      await push(() => undefined)
    })
    assert.deepEqual(calls.slice(6), ['last'])
    // Stopping: refused, and no listener runs.
    await t.backups.stop()
    await assert.rejects(t.backups.backup(), BackupFailed)
    assert.deepEqual(calls.slice(6), ['last'])
  })

  it('U13.19 a save that makes a deploy key holds edits back, across a restart, until a backup succeeds with it', async () => {
    const t = await setup({ asMaster: true })
    const untried = (): string | undefined =>
      (
        t.database.db
          .prepare("SELECT value FROM meta WHERE key='backup_untried_key'")
          .get() as { value: string } | undefined
      )?.value
    const key = (t.settings.value('backup') as BackupSetting).deployKey
    assert(key != null, 'a deploy key was made')
    assert.equal(untried(), `${key.publicKey}\n${t.bare}`)
    assert.equal(t.timers.length, 0, 'no backup with a key the remote lacks')
    assert.equal(dueAt(t.database), undefined)
    assert.deepEqual(t.runs(), [])
    assert.equal(t.backups.status().nextAt, undefined)
    assert.match(t.backups.keyText(), /^mason-backup-key-v1:/)
    // Confirming the backup key next, as the first-run page offers, and any
    // other edit, wait for the key too.
    t.database.audit(localOperator, 'backup.confirm', '1')
    t.edit()
    t.database.audit(localOperator, 'settings.set', 'x')
    await t.settings.set(localOperator, 'backup', { branch: 'backups' })
    assert.equal(t.timers.length, 0)
    assert.equal(dueAt(t.database), undefined)
    // So does a restarted master, even one a stopped master's edit owes.
    t.database.db.prepare(EARLIER_DUE).run(String(t.clock.now))
    await t.backups.stop()
    const next = t.make()
    next.start()
    next.touch()
    assert.equal(t.timers.length, 0)
    // A backup that fails leaves the key untried; its retry is scheduled.
    t.failing.push = true
    await next.backup()
    assert.equal(t.runs().at(-1)!.status, 'failed')
    assert.equal(untried(), `${key.publicKey}\n${t.bare}`)
    assert.equal(t.live().length, 1)
    // The retry succeeds with the key: edits back up again.
    t.failing.push = false
    const retry = t.live()[0]!
    assert.equal(retry.ms, 60_000)
    t.clock.now = retry.at
    retry.fired = true
    retry.fn()
    await next.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(untried(), undefined)
    assert.equal(dueAt(t.database), undefined)
    t.edit()
    next.touch()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000, 'two minutes after that backup')
    // The snapshot pushed with the key held it as untried; a restore does not.
    const target = path.join(t.dir, 'restored.sqlite')
    await restoreBackup({
      repository: t.bare,
      branch: 'backups',
      key: next.keyText(),
      target,
      scratch: path.join(t.dir, 'restore-scratch'),
    })
    const restored = new MasterDatabase(new DatabaseSync(target))
    assert.equal(
      restored.db
        .prepare("SELECT value FROM meta WHERE key='backup_untried_key'")
        .get(),
      undefined,
    )
    restored.db.close()
    await next.stop()
  })

  it('U13.19 an edit made during the first push with an untried key is scheduled by the run that makes the key tried', async () => {
    const t = await setup({ asMaster: true })
    const untried = (): unknown =>
      t.database.db
        .prepare("SELECT value FROM meta WHERE key='backup_untried_key'")
        .get()
    assert(untried() != null)
    // The first push fails: the edit made during it joins the retry.
    t.failing.push = true
    t.during.push = (): void => {
      t.during.push = undefined
      t.edit()
      t.backups.touch()
      assert.equal(dueAt(t.database), t.clock.now, 'marked, due now')
    }
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'failed')
    assert(untried() != null)
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 60_000, 'the retry, and only the retry')
    // The push that makes the key tried schedules an edit made during it at its debounce.
    t.failing.push = false
    t.clock.now += 30_000
    t.during.push = (): void => {
      t.during.push = undefined
      t.edit()
      t.backups.touch()
    }
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(untried(), undefined)
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000, 'two minutes after that push')
    assert.equal(dueAt(t.database), t.live()[0]!.at)
  })

  it('U13.19 a save that keeps the deploy key for another repository holds edits back until a backup succeeds there', async () => {
    const t = await setup({ asMaster: true })
    const untried = (): string | undefined =>
      (
        t.database.db
          .prepare("SELECT value FROM meta WHERE key='backup_untried_key'")
          .get() as { value: string } | undefined
      )?.value
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(untried(), undefined)
    const key = (t.settings.value('backup') as BackupSetting).deployKey!
    const moved = path.join(t.dir, 'moved.git')
    git(t.dir, 'init', '-q', '--bare', moved)
    t.clock.now += 300_000
    await t.settings.set(localOperator, 'backup', { repository: moved })
    assert.equal(
      (t.settings.value('backup') as BackupSetting).deployKey!.publicKey,
      key.publicKey,
      'the key is kept',
    )
    assert.equal(untried(), `${key.publicKey}\n${moved}`)
    // The last backup is old enough to run at once, but the key is not on the new repository yet.
    t.edit()
    t.backups.touch()
    t.database.audit(localOperator, 'settings.set', 'x')
    assert.equal(
      t.live().length,
      0,
      'no backup the new repository would refuse',
    )
    assert.equal(dueAt(t.database), undefined)
    assert.equal(t.runs().length, 1)
    // A backup that succeeds against it makes the pair tried.
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(untried(), undefined)
    t.edit()
    t.backups.touch()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000)
    // A save that changes only the branch keeps the pair tried.
    await t.settings.set(localOperator, 'backup', { branch: 'elsewhere' })
    assert.equal(untried(), undefined)
  })

  it('U13.19 the half-hourly tick tries an untried deploy key at once, even within the debounce of the last backup', async () => {
    const t = await setup({ asMaster: true })
    const untried = (): string | undefined =>
      (
        t.database.db
          .prepare("SELECT value FROM meta WHERE key='backup_untried_key'")
          .get() as { value: string } | undefined
      )?.value
    await t.backups.backup()
    const moved = path.join(t.dir, 'moved.git')
    git(t.dir, 'init', '-q', '--bare', moved)
    t.clock.now += 30_000
    await t.settings.set(localOperator, 'backup', { repository: moved })
    assert(untried() != null)
    await t.backups.tick()
    assert.equal(t.runs().length, 2)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(untried(), undefined)
    assert.equal(t.live().length, 0, 'on no timer')
  })

  it('U13.19 a save that moves the deploy key to another repository cancels a debounce scheduled before it; a retry stays', async () => {
    const t = await setup({ asMaster: true })
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    // An edit 30 s after the backup is scheduled two minutes after it.
    t.clock.now += 30_000
    t.edit()
    t.backups.touch()
    assert.equal(t.live().length, 1)
    assert.equal(dueAt(t.database), t.live()[0]!.at)
    // The move, saved while that debounce waits, cancels it.
    t.clock.now += 30_000
    const moved = path.join(t.dir, 'moved.git')
    git(t.dir, 'init', '-q', '--bare', moved)
    await t.settings.set(localOperator, 'backup', { repository: moved })
    assert.equal(t.live().length, 0, 'no push with the untried key')
    assert.equal(dueAt(t.database), undefined)
    assert.deepEqual(await t.advance(600_000), [])
    assert.equal(t.runs().length, 1)
    // A retry already counting failures is left as it was.
    t.failing.push = true
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'failed')
    assert.equal(t.live().length, 1)
    const retry = t.live()[0]!
    const third = path.join(t.dir, 'third.git')
    git(t.dir, 'init', '-q', '--bare', third)
    await t.settings.set(localOperator, 'backup', { repository: third })
    assert.deepEqual(t.live(), [retry])
    assert.equal(dueAt(t.database), retry.at)
    await t.backups.stop()
  })

  it('U13.19 an edit made after a backup is recorded, before it ends, is scheduled as it ends', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    t.clock.now += 30_000
    // As a settings.set resuming from its validate between the run's
    // record and the end of the shared backup.
    const inner = t.backups as unknown as { settled: (failed: boolean) => void }
    const settled = inner.settled.bind(t.backups)
    let after: (() => void) | undefined
    inner.settled = (failed): void => {
      settled(failed)
      after?.()
    }
    after = (): void => {
      after = undefined
      t.edit()
      t.backups.touch()
      assert.equal(t.live().length, 0, 'marked, not scheduled')
    }
    t.edit()
    const status = await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000, 'two minutes after that backup')
    assert.equal(status.nextAt, t.live()[0]!.at)
    assert.equal(dueAt(t.database), t.live()[0]!.at)
    // When that scheduling write throws, the backup still resolves; the
    // next edit schedules again.
    await t.fire(t.live()[0]!)
    const db = t.database.db
    const prepare = db.prepare.bind(db)
    let refuse = false
    db.prepare = ((sql: string) => {
      if (refuse && sql.includes("VALUES('backup_due_at'"))
        throw new Error('database is locked')
      return prepare(sql)
    }) as typeof db.prepare
    after = (): void => {
      after = undefined
      t.backups.touch()
      refuse = true
    }
    const again = await t.backups.backup()
    assert.equal(again.nextAt, undefined)
    assert.equal(t.live().length, 0)
    assert.match(
      t.logged.at(-1)!,
      /^The next backup could not be scheduled: database is locked/,
    )
    refuse = false
    t.backups.touch()
    assert.equal(t.live().length, 1)
  })

  it('U13.19 an edit made during a change refused on the copy waits while the key is untried', async () => {
    const t = await setup({ asMaster: true })
    await assert.rejects(
      t.backups.change(async (push) => {
        t.edit()
        t.backups.touch()
        await push(() => {
          throw new Error('refused on the copy')
        })
      }),
      /refused on the copy/,
    )
    assert.deepEqual(t.runs(), [])
    assert.equal(t.live().length, 0, 'no backup with a key the remote lacks')
  })

  it('U13.19 an edit while a backup runs is due no later than now, whatever later debounce was stored', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    t.clock.now += 30_000
    t.edit()
    t.backups.touch()
    const later = t.clock.now + 90_000
    assert.equal(dueAt(t.database), later)
    let seen: number | undefined
    t.during.push = (): void => {
      t.during.push = undefined
      t.edit()
      t.backups.touch()
      seen = dueAt(t.database)
    }
    await t.backups.backup()
    assert.equal(seen, t.clock.now, 'the edit made during the push is due now')
    // A later time never replaces an earlier one.
    t.database.db
      .prepare("UPDATE meta SET value='5' WHERE key='backup_due_at'")
      .run()
    t.during.push = (): void => {
      t.during.push = undefined
      t.backups.touch()
      seen = dueAt(t.database)
    }
    await t.backups.backup()
    assert.equal(seen, 5)
  })

  it('U13.19 an edit made during a change that records no run is scheduled when the change ends', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    t.clock.now += 300_000
    // As a secret change for a project deleted while it waited: its work
    // throws before it pushes.
    await assert.rejects(
      t.backups.change(async () => {
        t.edit()
        t.backups.touch()
        assert.equal(t.live().length, 0, 'marked, not scheduled')
        throw new Error('No project named gone')
      }),
      /No project named gone/,
    )
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 0, 'the last backup is old enough: at once')
    await t.fire(t.live()[0]!)
    assert.equal(t.runs().length, 2)
    // As a secret change refused on the snapshot copy.
    await assert.rejects(
      t.backups.change(async (push) => {
        t.edit()
        t.backups.touch()
        await push(() => {
          throw new Error('refused on the copy')
        })
      }),
      /refused on the copy/,
    )
    assert.equal(t.runs().length, 2, 'no run is kept for it')
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000, 'two minutes after the last backup')
    // A change that ends with nothing pending schedules nothing.
    await t.advance(120_000)
    await t.backups.change(async () => undefined)
    assert.equal(t.live().length, 0)
  })

  it('U13.20 a change that pushes while a retry is scheduled clears backup_due_at with the retry', async () => {
    const t = await setup()
    t.failing.push = true
    await t.fire(t.live()[0]!)
    assert.equal(t.runs().at(-1)!.status, 'failed')
    assert.equal(t.live().length, 1)
    assert.equal(dueAt(t.database), t.clock.now + 60_000)
    t.failing.push = false
    await t.backups.change(async (push) => {
      await push(() => undefined)
    })
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0, 'the retry is cancelled')
    assert.equal(dueAt(t.database), undefined, 'the change held every edit')
    await t.backups.stop()
    const next = t.make()
    next.start()
    assert.equal(t.live().length, 0, 'the next start owes nothing')
  })

  it('U13.20 a pushed or unchanged backup whose scheduling write throws stays recorded as it ran, with no retry', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    const db = t.database.db
    const prepare = db.prepare.bind(db)
    let refuse: RegExp | undefined
    db.prepare = ((sql: string) => {
      if (refuse?.test(sql)) throw new Error('database is locked')
      return prepare(sql)
    }) as typeof db.prepare
    // The push lands; clearing backup_due_at after it throws.
    t.clock.now += 300_000
    t.edit()
    t.database.audit(localOperator, 'settings.set', 'x')
    refuse = /DELETE FROM meta WHERE key='backup_due_at'/
    await t.fire(t.live()[0]!)
    // Nothing changed since: the remote check passes, and the same write throws.
    await t.backups.backup()
    assert.deepEqual(
      t.runs().map((run) => run.status),
      ['succeeded', 'succeeded', 'unchanged'],
    )
    assert.equal(t.live().length, 0, 'no retry')
    assert(t.backups.status().backedUp)
    assert.equal(
      t.logged.filter((line) =>
        line.startsWith(
          'The next backup could not be scheduled: database is locked',
        ),
      ).length,
      2,
    )
    // An edit made during a push is scheduled after it; when that write
    // throws, nothing is left scheduled, so the next edit schedules again.
    refuse = undefined
    t.clock.now += 300_000
    t.edit()
    t.during.push = (): void => {
      t.during.push = undefined
      t.edit()
      t.backups.touch()
      refuse = /VALUES\('backup_due_at'/
    }
    await t.backups.backup()
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0)
    assert.equal(t.backups.status().nextAt, undefined)
    refuse = undefined
    t.backups.touch()
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000)
  })

  it('U13.20 a backup that cannot start records no run but still retries, at the next wait in the sequence', async () => {
    const t = await setup()
    t.failing.push = true
    await t.fire(t.live()[0]!)
    assert.equal(t.live()[0]!.ms, 60_000)
    const runs = t.runs().length
    const scratch = path.join(t.dir, 'master', 'scratch')
    chmodSync(scratch, 0o755)
    await t.advance(60_000)
    assert.equal(t.runs().length, runs, 'no run was recorded')
    assert.equal(t.live().length, 1)
    assert.equal(t.live()[0]!.ms, 120_000)
    assert.equal(t.backups.status().nextAt, t.live()[0]!.at)
    assert.equal(dueAt(t.database), t.live()[0]!.at)
    assert.match(
      t.logged.at(-1)!,
      /^The scheduled backup did not run: State directories require private ownership/,
    )
    // An edit made meanwhile joins that retry, which pushes it.
    t.edit()
    t.backups.touch()
    assert.equal(t.live().length, 1)
    chmodSync(scratch, 0o700)
    t.failing.push = false
    await t.advance(120_000)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0)
    assert.equal(dueAt(t.database), undefined)
  })

  it('U13.20 a backup that cannot start, whose retry cannot be written either, surfaces its own error and still retries', async () => {
    const t = await setup()
    await t.fire(t.live()[0]!)
    const db = t.database.db
    const prepare = db.prepare.bind(db)
    let refuse = true
    db.prepare = ((sql: string) => {
      if (refuse && sql.startsWith('INSERT INTO backup_runs'))
        throw new Error('database or disk is full')
      if (refuse && sql.includes("VALUES('backup_due_at'"))
        throw new Error('database is locked')
      return prepare(sql)
    }) as typeof db.prepare
    const runs = t.runs().length
    await assert.rejects(
      t.backups.backup(),
      /^Error: database or disk is full$/,
    )
    assert.equal(t.runs().length, runs, 'no run was recorded')
    assert.match(
      t.logged.at(-1)!,
      /^The next backup could not be scheduled: database is locked/,
    )
    assert.equal(t.live().length, 1, 'the retry is held in memory')
    assert.equal(t.live()[0]!.ms, 60_000)
    assert.equal(t.backups.status().nextAt, t.live()[0]!.at)
    // The retry runs once the database is back.
    refuse = false
    t.edit()
    await t.advance(60_000)
    assert.equal(t.runs().at(-1)!.status, 'succeeded')
    assert.equal(t.live().length, 0)
  })

  it('U13.20 stop() clears the timers and resolves with a retry scheduled; after it nothing schedules, and nothing is an unhandled rejection', async () => {
    const t = await setup()
    t.failing.push = true
    await t.fire(t.live()[0]!)
    const retry = t.live()[0]!
    assert.equal(retry.ms, 60_000)
    const unhandled: unknown[] = []
    const spy = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', spy)
    try {
      await t.backups.stop()
      assert(retry.cleared)
      assert.equal(t.backups.status().nextAt, undefined)
      t.failing.push = false
      t.database.db.prepare("DELETE FROM meta WHERE key='backup_due_at'").run()
      // Backups are configured and the last backup is old: an edit would start one at once.
      t.clock.now += 600_000
      const count = t.timers.length
      t.edit()
      t.backups.touch()
      t.database.audit(localOperator, 'settings.set', 'x')
      t.backups.start()
      assert.equal(t.timers.length, count)
      assert.equal(dueAt(t.database), undefined)
      // A backup refused because the master is stopping schedules no retry.
      await assert.rejects(t.backups.backup(), /the master is stopping/)
      // The cleared retry's callback, had it fired, refuses quietly.
      retry.fn()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(t.timers.length, count)
      assert.equal(dueAt(t.database), undefined)
      assert.deepEqual(unhandled, [])
      assert.deepEqual(t.logged, [])
    } finally {
      process.off('unhandledRejection', spy)
    }
  })
})

describe('Backups from a throwaway shallow clone, and the half-hourly tick', function () {
  this.timeout(120_000)
  /**
   * `digest`: a random one, so every backup pushes, or the backup's own.
   * `restored`: a database a restore wrote, which the master starts on.
   */
  const setup = async (
    options: {
      digest?: 'random' | 'own'
      restored?: { file: string; key: string }
      /** Its scratch directory's name in the data directory. */
      scratch?: string
    } = {},
  ): Promise<{
    dir: string
    bare: string
    database: MasterDatabase
    backups: Backups
    clock: { now: number }
    logged: string[]
    calls: Array<{
      args: string[]
      packBytes?: number
      packBytesAfter?: number
      snapshotBytes?: number
    }>
    timers: Array<{ at: number; fn: () => void }>
    commits: () => number
    settings: Settings
    /** Runs before each git call, in its directory; `env` is added to each. */
    hooks: {
      before?: (args: string[], cwd: string) => void
      env?: Record<string, string>
    }
  }> => {
    const dir = root('backup-clone-')
    const bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    git(dir, '-C', bare, 'config', 'uploadpack.allowFilter', 'true')
    mkdirSync(path.join(dir, 'master'), { mode: 0o700 })
    if (options.restored != null) {
      const { file, key } = options.restored
      renameSync(file, path.join(dir, 'master', 'master.sqlite'))
      writeFileSync(path.join(dir, 'master', 'backup.key'), `${key}\n`)
    }
    const clock = { now: Date.UTC(2026, 11, 1, 12) }
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master', 'master.sqlite')),
      () => clock.now,
    )
    const settings = new Settings(database)
    settings.register('backup', backupArea)
    await settings.set(localOperator, 'backup', {
      repository: bare,
      branch: 'backups',
      debounceSeconds: 120,
    })
    const logged: string[] = []
    const calls: Array<{
      args: string[]
      packBytes?: number
      packBytesAfter?: number
      snapshotBytes?: number
    }> = []
    const timers: Array<{ at: number; fn: () => void }> = []
    const hooks: {
      before?: (args: string[], cwd: string) => void
      env?: Record<string, string>
    } = {}
    const backups = new Backups({
      master: database,
      dir: path.join(dir, 'master'),
      scratch: path.join(dir, 'master', options.scratch ?? 'scratch'),
      setting: (): BackupSetting | undefined =>
        settings.value('backup') as BackupSetting | undefined,
      fingerprint: 'mldsa65:test',
      ...(options.digest === 'own'
        ? {}
        : { digest: (): string => String(Math.random()) }),
      log: (line): void => {
        logged.push(line)
      },
      timers: {
        set: (fn, ms): unknown => {
          const timer = { at: clock.now + ms, fn }
          timers.push(timer)
          return timer
        },
        clear: (): void => undefined,
      },
      git: async (args, { cwd, env: given, input }): Promise<string> => {
        const call: (typeof calls)[number] = { args }
        calls.push(call)
        hooks.before?.(args, cwd)
        const env = { ...given, ...hooks.env }
        if (args.includes('push')) {
          // What the clone holds when it pushes: the fetched history and the new snapshot.
          const counted = runGit(['count-objects', '-v'], { cwd, env })
          call.packBytes = Number(/size-pack: (\d+)/.exec(counted)![1]) * 1024
          // The parts this backup sealed are the clone's loose objects.
          call.snapshotBytes = Number(/^size: (\d+)/m.exec(counted)![1]) * 1024
          const out = runGit(args, { cwd, env })
          // What the push itself fetched: a lazily fetched delta base lands in a pack.
          call.packBytesAfter =
            Number(
              /size-pack: (\d+)/.exec(
                runGit(['count-objects', '-v'], { cwd, env }),
              )![1],
            ) * 1024
          return out
        }
        return runGit(args, { cwd, env, input })
      },
    })
    const commits = (): number =>
      Number(
        execFileSync('git', [
          '--git-dir',
          bare,
          'rev-list',
          '--count',
          'backups',
        ]).toString(),
      )
    return {
      dir,
      bare,
      database,
      backups,
      clock,
      logged,
      calls,
      timers,
      commits,
      settings,
      hooks,
    }
  }
  const FILTER_IGNORED = /ignores partial clone/
  /** The branch's commits in the bare repository, newest first: `<author> <subject>`. */
  const history = (bare: string, branch = 'backups'): string[] =>
    execFileSync('git', ['--git-dir', bare, 'log', '--format=%ae %s', branch])
      .toString()
      .trim()
      .split('\n')
  /** Every object in the bare repository, loose or packed. */
  const objects = (bare: string): number => {
    const counted = execFileSync('git', [
      '--git-dir',
      bare,
      'count-objects',
      '-v',
    ]).toString()
    return (
      Number(/^count: (\d+)/m.exec(counted)![1]) +
      Number(/^in-pack: (\d+)/m.exec(counted)![1])
    )
  }
  /** Two backups' files compared: the names whose blob differs, or that only one has. */
  const moved = (
    before: Map<string, string>,
    after: Map<string, string>,
  ): string[] =>
    [...new Set([...before.keys(), ...after.keys()])]
      .filter((name) => before.get(name) !== after.get(name))
      .sort()
  /** A directory the test's user cannot empty; `unlock` makes it removable again. */
  const lock = (dir: string): (() => void) => {
    const locked = path.join(dir, 'locked')
    mkdirSync(locked, { recursive: true })
    writeFileSync(path.join(locked, 'file'), 'x')
    chmodSync(locked, 0o500)
    return () => chmodSync(locked, 0o700)
  }

  it('U13.23 each backup fetches the last five commits without their snapshots, pushes, and deletes its clone; the old clone in the data directory is removed', async () => {
    const t = await setup()
    // A clone a master before this one kept.
    const legacy = path.join(t.dir, 'master', 'backup-repo')
    mkdirSync(path.join(legacy, '.git'), { recursive: true })
    writeFileSync(path.join(legacy, 'latest.enc'), 'old')
    // A filler table makes each snapshot large next to git's own objects.
    t.database.db.exec('CREATE TABLE filler(data BLOB)')
    t.database.db
      .prepare('INSERT INTO filler(data) VALUES(?)')
      .run(randomBytes(200_000))
    for (let day = 0; day < 8; day++) {
      t.database.db
        .prepare('UPDATE filler SET data=?')
        .run(randomBytes(200_000))
      const status = await t.backups.backup()
      assert.equal(status.backedUp, true, status.lastFailure?.error)
      t.clock.now += 24 * 3_600_000
    }
    assert.equal(existsSync(legacy), false)
    assert.deepEqual(t.logged, [
      'Removed the old backup clone from the data directory',
    ])
    assert.equal(t.commits(), 8)
    const fetches = t.calls.filter((call) => call.args.includes('fetch'))
    assert.equal(fetches.length, 8)
    for (const fetch of fetches) {
      assert(fetch.args.includes('--filter=blob:none'), fetch.args.join(' '))
      assert(fetch.args.includes('backup'), fetch.args.join(' '))
      assert.equal(
        fetch.args[fetch.args.indexOf('--depth') + 1],
        String(CLONE_DEPTH),
      )
    }
    assert.equal(CLONE_DEPTH, 5)
    // Each head was the master's own last push: no clone fetched more.
    assert(!t.calls.some((call) => call.args.includes('--unshallow')))
    // The last push's clone held less than one snapshot: no earlier one was fetched.
    const push = t.calls.filter((call) => call.args.includes('push')).at(-1)!
    assert(push.snapshotBytes! > 200_000, String(push.snapshotBytes))
    assert(push.packBytes! < push.snapshotBytes!, `${push.packBytes} fetched`)
    // Every clone is gone, and the branch has the newest backup alone.
    const scratch = path.join(t.dir, 'master', 'scratch')
    assert.deepEqual(
      readdirSync(scratch).filter((name) => name.startsWith('backup-clone-')),
      [],
    )
    assert.deepEqual(rootNames(t.bare), IN_PLACE)
    assert.equal(
      execFileSync('git', [
        '--git-dir',
        t.bare,
        'fsck',
        '--connectivity-only',
      ]).toString(),
      '',
    )
  })

  it('U13.23 a second backup on the same day fetches no earlier snapshot while it pushes', async () => {
    const t = await setup()
    t.database.db.exec('CREATE TABLE filler(data BLOB)')
    t.database.db
      .prepare('INSERT INTO filler(data) VALUES(?)')
      .run(randomBytes(200_000))
    assert.equal((await t.backups.backup()).backedUp, true)
    t.database.db.prepare('UPDATE filler SET data=?').run(randomBytes(200_000))
    t.clock.now += 3_600_000
    assert.equal((await t.backups.backup()).backedUp, true)
    const pushes = t.calls.filter((call) => call.args.includes('push'))
    assert.equal(pushes.length, 2)
    const push = pushes[1]!
    // The parent holds the part at the same path; a thin pack would fetch it as a delta base.
    assert(
      push.packBytesAfter! < push.snapshotBytes!,
      `${push.packBytesAfter} after the push`,
    )
  })

  it('U13.23 a branch under head/ backs up and backs up again', async () => {
    const t = await setup()
    await t.settings.set(localOperator, 'backup', { branch: 'head/backups' })
    for (let n = 0; n < 2; n++) {
      t.clock.now += 3_600_000
      const status = await t.backups.backup()
      assert.equal(status.backedUp, true, status.lastFailure?.error)
    }
    assert.equal(history(t.bare, 'head/backups').length, 2)
  })

  it('U13.23 a branch that does not exist yet is started even when another ref ends in its name', async () => {
    const t = await setup()
    const empty = execFileSync('git', [
      '--git-dir',
      t.bare,
      '-c',
      'user.name=x',
      '-c',
      'user.email=x@example.com',
      'commit-tree',
      '-m',
      'old',
      '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
    ])
      .toString()
      .trim()
    git(
      t.dir,
      '--git-dir',
      t.bare,
      'update-ref',
      'refs/heads/old/backups',
      empty,
    )
    const status = await t.backups.backup()
    assert.equal(status.backedUp, true, status.lastFailure?.error)
    assert.equal(t.commits(), 1)
  })

  it('U13.23 start() deletes the clones and work directories a master that stopped mid-backup or mid-restore left, and nothing else in scratch', async () => {
    const t = await setup({ scratch: 'tmp' })
    // The command once restored in `scratch`, which the master does not use.
    const places = ['tmp', 'scratch'].map((name) =>
      path.join(t.dir, 'master', name),
    )
    for (const scratch of places) {
      mkdirSync(path.join(scratch, 'backup-clone-abc123', '.git'), {
        recursive: true,
      })
      // A work directory holds the deploy key and, mid-snapshot, the plain database.
      mkdirSync(path.join(scratch, 'backup-Xy12Zw'))
      writeFileSync(path.join(scratch, 'backup-Xy12Zw', 'deploy_key'), 'x')
      // A restore's holds the plain database it makes.
      mkdirSync(path.join(scratch, 'restore-Ab12Cd'))
      writeFileSync(
        path.join(scratch, 'restore-Ab12Cd', 'restored.sqlite'),
        'x',
      )
      mkdirSync(path.join(scratch, 'backup-restore-x'))
      writeFileSync(path.join(scratch, 'keep.txt'), 'x')
    }
    t.backups.start()
    for (const scratch of places)
      assert.deepEqual(readdirSync(scratch).sort(), [
        'backup-restore-x',
        'keep.txt',
      ])
  })

  it("U13.23 start() during a backup leaves that backup's work directory and clone alone", async () => {
    const t = await setup()
    let started = false
    t.hooks.before = (args): void => {
      if (args.includes('fetch') && !started) {
        started = true
        t.backups.start()
      }
    }
    const status = await t.backups.backup()
    assert(started)
    assert.equal(status.backedUp, true, status.lastFailure?.error)
    assert.equal(t.commits(), 1)
  })

  it("U13.23 a clone or old clone that cannot be removed is logged and never changes a backup's outcome", async function () {
    if (process.getuid?.() === 0) this.skip()
    const t = await setup()
    const unlockLegacy = lock(path.join(t.dir, 'master', 'backup-repo'))
    let unlockClone: (() => void) | undefined
    t.hooks.before = (args, cwd): void => {
      if (args.includes('push')) unlockClone = lock(cwd)
    }
    try {
      t.backups.start()
      const status = await t.backups.backup()
      assert.equal(status.backedUp, true, status.lastFailure?.error)
      assert.equal(t.commits(), 1)
      assert.equal(
        t.calls.filter((call) => call.args.includes('push')).length,
        1,
        'pushed once, not retried',
      )
      assert(
        t.logged.some((line) =>
          /old backup clone .* could not be removed/.test(line),
        ),
        t.logged.join('\n'),
      )
      assert(
        t.logged.some((line) =>
          /scratch directory could not be removed/.test(line),
        ),
        t.logged.join('\n'),
      )
    } finally {
      unlockLegacy()
      unlockClone?.()
    }
  })

  it('U13.23 a backup recorded later than now (the clock stepped back) counts as now: the tick waits one debounce', async () => {
    const t = await setup()
    await t.backups.backup()
    t.clock.now -= 86_400_000
    t.database.audit(localOperator, 'run.start', 'x')
    await t.backups.tick()
    assert.equal(t.timers.length, 1)
    assert.equal(t.timers[0]!.at, t.clock.now + 120_000)
  })

  it('U13.23 a due time stored while the clock ran ahead waits one debounce at most when the master starts', async () => {
    const t = await setup()
    await t.backups.backup()
    t.database.db
      .prepare(
        "INSERT INTO meta(key,value) VALUES('backup_due_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(t.clock.now + 86_400_000))
    t.backups.start()
    assert.equal(t.timers.length, 1)
    assert.equal(t.timers[0]!.at, t.clock.now + 120_000)
  })

  it('U13.23 a repository that ignores the partial-clone filter is logged once, and backups still push', async () => {
    const t = await setup()
    assert.equal((await t.backups.backup()).backedUp, true)
    assert(!t.logged.some((line) => FILTER_IGNORED.test(line)))
    git(t.dir, '-C', t.bare, 'config', 'uploadpack.allowFilter', 'false')
    for (let n = 0; n < 2; n++) {
      t.clock.now += 3_600_000
      assert.equal((await t.backups.backup()).backedUp, true)
    }
    assert.equal(t.commits(), 3)
    assert.equal(
      t.logged.filter((line) => FILTER_IGNORED.test(line)).length,
      1,
      t.logged.join('\n'),
    )
  })

  it('U13.23 a commit the master did not write is refused at any depth: a head it does not know fetches every commit, without its files', async () => {
    const t = await setup()
    assert.equal((await t.backups.backup()).backedUp, true)
    // Someone else's commit, then more of the master's own than one clone fetches.
    const work = path.join(t.dir, 'forger')
    git(t.dir, 'clone', '-q', '--branch', 'backups', t.bare, work)
    const own = `master+${createHash('sha256').update('mldsa65:test').digest('hex').slice(0, 16)}@mason.invalid`
    const commitAs = (address: string, n: number): void => {
      writeFileSync(path.join(work, 'note'), String(n))
      git(work, 'add', 'note')
      git(
        work,
        '-c',
        'user.name=x',
        '-c',
        `user.email=${address}`,
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        `c${n}`,
      )
    }
    commitAs('someone@example.com', 0)
    for (let n = 1; n <= CLONE_DEPTH; n++) commitAs(own, n)
    git(work, 'push', '-q', 'origin', 'backups')
    const before = t.commits()
    const status = await t.backups.backup()
    assert.equal(status.backedUp, false)
    assert.match(status.lastFailure!.error, /did not write/)
    assert.equal(t.commits(), before)
    const deepened = t.calls.filter((call) => call.args.includes('--unshallow'))
    assert.equal(deepened.length, 1)
    assert(deepened[0]!.args.includes('--filter=tree:0'))
  })

  it('U13.23 a commit the master did not write is refused when a merge brings it in deeper than the window', async () => {
    const t = await setup()
    assert.equal((await t.backups.backup()).backedUp, true)
    const work = path.join(t.dir, 'merger')
    git(t.dir, 'clone', '-q', '--branch', 'backups', t.bare, work)
    const own = `master+${createHash('sha256').update('mldsa65:test').digest('hex').slice(0, 16)}@mason.invalid`
    const as = (address: string): string[] => [
      '-c',
      'user.name=x',
      '-c',
      `user.email=${address}`,
      '-c',
      'commit.gpgsign=false',
    ]
    // A side history: someone else's commit under more of the master's own
    // than one clone fetches, merged under the head the master knows.
    git(work, 'checkout', '-q', '--orphan', 'side')
    for (let n = 0; n <= CLONE_DEPTH; n++) {
      writeFileSync(path.join(work, 'note'), String(n))
      git(work, 'add', 'note')
      git(
        work,
        ...as(n === 0 ? 'someone@example.com' : own),
        'commit',
        '-qm',
        `s${n}`,
      )
    }
    git(work, 'checkout', '-q', 'backups')
    git(
      work,
      ...as(own),
      'merge',
      '-q',
      '-s',
      'ours',
      '--allow-unrelated-histories',
      '-m',
      'merge',
      'side',
    )
    git(work, 'push', '-q', 'origin', 'backups')
    const before = t.commits()
    const status = await t.backups.backup()
    assert.equal(status.backedUp, false)
    assert.match(status.lastFailure!.error, /did not write/)
    assert.equal(t.commits(), before)
    assert.equal(
      t.calls.filter((call) => call.args.includes('--unshallow')).length,
      1,
    )
  })

  it('U13.23 with no record of the branch, a backup fetches every commit without its files, finds only its own, and pushes', async () => {
    const t = await setup()
    for (let n = 0; n < CLONE_DEPTH + 2; n++)
      assert.equal((await t.backups.backup()).backedUp, true)
    // As a master restored from elsewhere: no run records the head.
    t.database.db.exec('DELETE FROM backup_runs')
    const before = t.commits()
    const status = await t.backups.backup()
    assert.equal(status.backedUp, true, status.lastFailure?.error)
    assert.equal(t.commits(), before + 1)
    assert.equal(
      t.calls.filter((call) => call.args.includes('--unshallow')).length,
      1,
    )
  })

  it('U13.23 a failed push deletes its clone too', async () => {
    const t = await setup()
    rmSync(t.bare, { recursive: true, force: true })
    writeFileSync(t.bare, 'not a repository')
    const status = await t.backups.backup()
    assert.equal(status.backedUp, false)
    assert.deepEqual(
      readdirSync(path.join(t.dir, 'master', 'scratch')).filter((name) =>
        name.startsWith('backup-clone-'),
      ),
      [],
    )
  })

  it('U13.23 the half-hourly tick backs up what changed on the debounce: at once when the last backup is old enough, otherwise then', async () => {
    const t = await setup()
    await t.backups.backup()
    const first = t.clock.now
    // A run is not an edit: it schedules nothing by itself.
    t.database.audit(localOperator, 'run.start', 'x')
    assert.equal(t.timers.length, 0)
    t.clock.now += 30_000
    await t.backups.tick()
    assert.equal(t.timers.length, 1)
    assert.equal(t.timers[0]!.at, first + 120_000)
    assert.equal(t.backups.status().nextAt, first + 120_000)
    // A tick while one is scheduled joins it.
    await t.backups.tick()
    assert.equal(t.timers.length, 1)
    assert.equal(t.commits(), 1)
    // The scheduled backup runs at its time.
    t.clock.now = first + 120_000
    t.timers[0]!.fn()
    await t.backups.backup()
    assert.equal(t.commits(), 2)
    // Two minutes after that, the tick backs up at once, on no timer.
    t.clock.now += 120_000
    await t.backups.tick()
    assert.equal(t.commits(), 3)
    assert.equal(t.timers.length, 1)
    const pushed = t.commits()
    // Once stopping, the tick does nothing.
    await t.backups.stop()
    t.clock.now += 3_600_000
    await t.backups.tick()
    assert.equal(t.commits(), pushed)
  })

  const history20k = (db: DatabaseSync, count = 20_000): void => {
    const insert = db.prepare(
      "INSERT INTO audit(action,target,at,via) VALUES('run.stage',?,1,?)",
    )
    db.exec('BEGIN')
    for (let n = 0; n < count; n++) insert.run(`t${n}`, 'v'.repeat(60))
    db.exec('COMMIT')
  }
  const named = (db: DatabaseSync, name: string): void => {
    db.prepare(
      'INSERT INTO accounts(id,name,created_at) VALUES(1,?,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name',
    ).run(name)
  }
  type Rig = Awaited<ReturnType<typeof setup>>
  const backedUp = async (t: Rig): Promise<void> => {
    const status = await t.backups.backup()
    assert.equal(status.backedUp, true, status.lastFailure?.error)
  }
  /** The account's name in what a restore of the branch brings back. */
  const restoredName = async (
    t: Rig,
    options: { date?: string } = {},
  ): Promise<unknown> => {
    const target = path.join(t.dir, `restored-${Math.random()}.sqlite`)
    await restoreBackup({
      // A path alone would be copied whole, not fetched as from a server.
      repository: `file://${(t.settings.value('backup') as BackupSetting).repository}`,
      branch: 'backups',
      key: t.backups.keyText(),
      target,
      scratch: path.join(t.dir, 'restore-scratch'),
      ...options,
    })
    const db = new DatabaseSync(target)
    try {
      return db.prepare('SELECT name FROM accounts WHERE id=1').get()!.name
    } finally {
      db.close()
    }
  }
  const recorded = (t: Rig): Json[] =>
    t.database.db
      .prepare('SELECT * FROM backup_parts ORDER BY path')
      .all()
      .map((row) => ({ ...row }))
  const calledWith = (t: Rig, verb: string): string[][] =>
    t.calls.map((call) => call.args).filter((args) => args.includes(verb))

  it('U13.27a a settings edit uploads the parts of the rows it wrote, and the manifest, and records them', async () => {
    const t = await setup({ digest: 'own' })
    named(t.database.db, 'Ann')
    await backedUp(t)
    const before = pushedBlobs(t.bare)
    assert(before.has('schema.enc'))
    await t.settings.set(localOperator, 'backup', { debounceSeconds: 300 })
    await backedUp(t)
    const after = pushedBlobs(t.bare)
    assert.deepEqual(moved(before, after), [
      'manifest.enc',
      'tables/audit.enc',
      'tables/settings.enc',
    ])
    // The record is of the parts as the branch holds them.
    assert.deepEqual(
      new Map(recorded(t).map((row) => [row.path, row.blob])),
      new Map([...after].filter(([name]) => name !== 'manifest.enc').sort()),
    )
    // The commit after an unchanged run: none.
    const { lastUnchanged } = await t.backups.backup()
    assert(lastUnchanged != null)
    assert.equal(t.commits(), 2)
  })

  it('U13.27b new history leaves the older ranges of a large table in place', async () => {
    const t = await setup({ digest: 'own' })
    history20k(t.database.db)
    await backedUp(t)
    const before = pushedBlobs(t.bare)
    const ranges = [...before.keys()].filter((name) =>
      name.startsWith('tables/audit/'),
    )
    assert(ranges.length > 5, String(ranges.length))
    const first = (name: string): number =>
      Number(/\/(-?\d+)--?\d+\.enc$/.exec(name)![1])
    const newest = Math.max(...ranges.map(first))
    history20k(t.database.db, 30)
    await backedUp(t)
    const changed = moved(before, pushedBlobs(t.bare)).filter(
      (name) => name !== 'manifest.enc',
    )
    assert(changed.length > 0)
    for (const name of changed) assert(first(name) >= newest, name)
    const pushed = pushedDatabase(t.bare, 'backups', t.backups.keyText())
    assert.equal(
      pushed.prepare('SELECT COUNT(*) n FROM audit').get()!.n,
      t.database.db.prepare('SELECT COUNT(*) n FROM audit').get()!.n,
    )
    pushed.close()
  })

  it('U13.27c every part is in one commit and of one moment; an edit made while the parts are read is scheduled after it', async () => {
    const t = await setup({ digest: 'own' })
    named(t.database.db, 'Before')
    const running = t.backups.backup()
    await new Promise((resolve) => setImmediate(resolve))
    // The snapshot is taken and its tables are being read: nothing is pushed yet.
    assert.deepEqual(t.calls, [])
    assert.equal(
      t.database.db
        .prepare('SELECT status FROM backup_runs ORDER BY id DESC LIMIT 1')
        .get()!.status,
      'running',
    )
    named(t.database.db, 'After')
    t.database.db.exec(
      "INSERT INTO meta(key,value) VALUES('made-meanwhile','1')",
    )
    t.backups.touch()
    const status = await running
    assert.equal(status.backedUp, true, status.lastFailure?.error)
    assert.equal(t.commits(), 1)
    const read = (): unknown[] => {
      const db = pushedDatabase(t.bare, 'backups', t.backups.keyText())
      try {
        return [
          db.prepare('SELECT name FROM accounts WHERE id=1').get()!.name,
          db.prepare("SELECT 1 FROM meta WHERE key='made-meanwhile'").get() !=
            null,
        ]
      } finally {
        db.close()
      }
    }
    assert.deepEqual(read(), ['Before', false])
    assert.equal(status.nextAt, t.clock.now + 120_000)
    t.clock.now = status.nextAt!
    t.timers.at(-1)!.fn()
    await t.backups.backup()
    assert.equal(t.commits(), 2)
    assert.deepEqual(read(), ['After', true])
  })

  it('U13.27d a part is sealed again without its record, or when the branch, the repository or the key is another', async () => {
    const t = await setup()
    named(t.database.db, 'Ann')
    await backedUp(t)
    let before = pushedBlobs(t.bare)
    const parts = [...before.keys()].filter((name) => name !== 'manifest.enc')
    const next = async (): Promise<string[]> => {
      await backedUp(t)
      const after = pushedBlobs(t.bare)
      const changed = moved(before, after)
      before = after
      assert.equal(await restoredName(t), 'Ann')
      return changed.filter((name) => name !== 'manifest.enc')
    }
    assert.deepEqual(await next(), [], 'nothing changed')
    t.database.db.exec('DELETE FROM backup_parts')
    assert.deepEqual(await next(), parts, 'the record is empty')
    t.database.db.exec(
      "UPDATE backup_parts SET digest='x' WHERE path='tables/meta.enc'",
    )
    assert.deepEqual(await next(), ['tables/meta.enc'], 'another digest')
    // The head has another file at one path, in a commit of the master's.
    const work = path.join(t.dir, 'work')
    git(t.dir, 'clone', '-q', '--branch', 'backups', t.bare, work)
    writeFileSync(path.join(work, 'tables/accounts.enc'), 'other')
    rmSync(path.join(work, 'tables/settings.enc'))
    git(
      work,
      '-c',
      'user.name=Mason master',
      '-c',
      `user.email=${history(t.bare)[0]!.split(' ')[0]}`,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qam',
      'damaged',
    )
    git(work, 'push', '-q', 'origin', 'backups')
    before = pushedBlobs(t.bare)
    assert.deepEqual(
      await next(),
      ['tables/accounts.enc', 'tables/settings.enc'],
      'the head differs',
    )
    // Another key: its digests differ, and it opens every part.
    const keyFile = path.join(t.dir, 'master', 'backup.key')
    writeFileSync(keyFile, `${formatBackupKey(randomBytes(32))}\n`)
    assert.deepEqual(await next(), parts, 'another key')
    // Another repository holds none of them.
    const other = path.join(t.dir, 'other.git')
    git(t.dir, 'init', '-q', '--bare', other)
    git(t.dir, '-C', other, 'config', 'uploadpack.allowFilter', 'true')
    await t.settings.set(localOperator, 'backup', { repository: other })
    await backedUp(t)
    assert.equal(await restoredName(t), 'Ann')
    assert.deepEqual(
      moved(before, pushedBlobs(other)).filter((name) => parts.includes(name))
        .length,
      parts.length,
    )
  })

  it('U13.27e a failed push keeps the record, and its retry pushes the parts already sealed; a split that throws is a failed backup', async () => {
    const t = await setup({ digest: 'own' })
    named(t.database.db, 'Ann')
    await backedUp(t)
    const record = recorded(t)
    named(t.database.db, 'Beth')
    let refused = 0
    t.hooks.before = (args): void => {
      if (!args.includes('push')) return
      refused++
      throw new Error('the network went away')
    }
    const failed = await t.backups.backup()
    assert.equal(failed.backedUp, false)
    assert.match(failed.lastFailure!.error, /the network went away/)
    assert(refused > 1)
    assert.deepEqual(recorded(t), record)
    assert.equal(await restoredName(t), 'Ann')
    // One attempt fails, the next pushes the same sealed part.
    refused = 0
    const hashed: string[] = []
    t.hooks.before = (args, cwd): void => {
      if (args.includes('hash-object') && args.length > 0)
        hashed.push(
          createHash('sha256')
            .update(readFileSync(path.join(cwd, 'part-0')))
            .digest('hex'),
        )
      if (args.includes('push') && refused++ === 0)
        throw new Error('the network went away')
    }
    await backedUp(t)
    assert.equal(refused, 2)
    // Each attempt stores the changed part, then its own manifest.
    assert.equal(hashed.length, 4)
    assert.equal(hashed[0], hashed[2])
    assert.notDeepEqual(recorded(t), record)
    assert.equal(await restoredName(t), 'Beth')

    t.hooks.before = undefined
    const before = t.commits()
    const calls = t.calls.length
    t.database.db.exec('CREATE TABLE keyed(k TEXT PRIMARY KEY) WITHOUT ROWID')
    const unsplit = await t.backups.backup()
    assert.match(
      unsplit.lastFailure!.error,
      /The table keyed is WITHOUT ROWID, which a backup cannot split/,
    )
    assert.equal(unsplit.nextAt, t.clock.now + 60_000, 'the retry')
    let saved = false
    await assert.rejects(
      t.backups.change(async (push) => {
        await push((db) => db.exec("INSERT INTO meta VALUES('carried','1')"))
        saved = true
      }),
      (error: Error) =>
        error instanceof BackupFailed && /WITHOUT ROWID/.test(error.message),
    )
    assert.equal(saved, false)
    assert.equal(t.calls.length, calls, 'no git ran')
    assert.deepEqual(readdirSync(path.join(t.dir, 'master', 'scratch')), [])
    t.database.db.exec('DROP TABLE keyed')
    await backedUp(t)
    assert.equal(t.commits(), before, 'the same contents as the last push')
  })

  const EMAIL = `master+${createHash('sha256').update('mldsa65:test').digest('hex').slice(0, 16)}@mason.invalid`
  it('U13.27j nothing of the database is in the clear in scratch or in the repository, during a push or after it', async () => {
    const t = await setup({ digest: 'own' })
    const marker = 'Plain-Marker-5d1e'
    const GZIP = gzipSync('').subarray(0, 8)
    named(t.database.db, marker)
    /** Every object of a repository, opened. */
    const contents = (repo: string): Buffer =>
      execFileSync(
        'git',
        ['-C', repo, 'cat-file', '--batch', '--batch-all-objects'],
        {
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
          maxBuffer: 1 << 28,
        },
      )
    const clear = (bytes: Buffer, where: string): void => {
      assert(!bytes.includes('SQLite format 3'), where)
      assert(!bytes.includes(marker), where)
      // A file that was compressed and not encrypted is in the clear too.
      assert(!bytes.includes(GZIP), where)
    }
    const scratch = path.join(t.dir, 'master', 'scratch')
    let seen = 0
    t.hooks.before = (args, cwd): void => {
      if (!args.includes('push')) return
      for (const entry of readdirSync(scratch, {
        recursive: true,
        withFileTypes: true,
      }))
        if (entry.isFile()) {
          seen++
          const file = path.join(entry.parentPath, entry.name)
          clear(readFileSync(file), file)
        }
      clear(contents(cwd), 'the clone')
    }
    await backedUp(t)
    assert(seen > 0)
    clear(contents(t.bare), 'the repository')
    assert.deepEqual(readdirSync(scratch), [])
    assert.equal(await restoredName(t), marker)
  })

  it('U13.27l a backup made after a migration restores, whatever the migration changed', async () => {
    const own = ['manifest.enc', 'schema.enc', 'tables/conditioners.enc']
    const columns = BACKUP_LEAVES_OUT.columns as Record<
      string,
      readonly string[]
    >
    const kept = columns.conditioners!
    const restored = async (t: Rig, sql: string): Promise<Json> => {
      const target = path.join(t.dir, `migrated-${Math.random()}.sqlite`)
      await restoreBackup({
        repository: t.bare,
        branch: 'backups',
        key: t.backups.keyText(),
        target,
        scratch: path.join(t.dir, 'restore-scratch'),
      })
      const db = new DatabaseSync(target)
      try {
        return { ...db.prepare(sql).get() }
      } finally {
        db.close()
      }
    }
    const seeded = async (): Promise<Rig> => {
      const t = await setup({ digest: 'own' })
      named(t.database.db, 'Ann')
      t.database.db.exec(`
        INSERT INTO conditioners(name,host,port,cert_hash,root_key,version,interfaces,added_at,last_seen,last_error) VALUES('UDM','10.10.7.1',10443,'ch','rk','2.0.0','[]',0,1,'timed out');
        INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen) VALUES('fp','pk','ch','worker','127.0.0.1',1,'w1',0,1);`)
      return t
    }
    // A left-out column renamed: the digested rows are the same.
    let t = await seeded()
    await backedUp(t)
    let before = pushedBlobs(t.bare)
    t.database.db.exec(
      'ALTER TABLE conditioners RENAME COLUMN last_error TO last_failure',
    )
    columns.conditioners = kept.map((name) =>
      name === 'last_error' ? 'last_failure' : name,
    )
    try {
      await backedUp(t)
    } finally {
      columns.conditioners = kept
    }
    assert.deepEqual(moved(before, pushedBlobs(t.bare)), own)
    assert.equal(
      (await restored(t, 'SELECT last_failure FROM conditioners')).last_failure,
      'timed out',
    )
    // The column dropped.
    t = await seeded()
    await backedUp(t)
    before = pushedBlobs(t.bare)
    t.database.db.exec('ALTER TABLE conditioners DROP COLUMN last_error')
    await backedUp(t)
    assert.deepEqual(moved(before, pushedBlobs(t.bare)), own)
    const row = await restored(t, 'SELECT * FROM conditioners')
    assert.equal(row.name, 'UDM')
    assert(!('last_error' in row))
    // Values that only a left-out column holds rewritten, with no SQL
    // changed: the tables with such columns are sealed again, and no other.
    t = await seeded()
    const db = t.database.db
    db.exec(
      `UPDATE meta SET value='${MASTER_SCHEMA - 1}' WHERE key='master_schema'`,
    )
    await backedUp(t)
    before = pushedBlobs(t.bare)
    db.exec(
      `UPDATE nodes SET last_seen=777; UPDATE meta SET value='${MASTER_SCHEMA}' WHERE key='master_schema'`,
    )
    await backedUp(t)
    assert.deepEqual(moved(before, pushedBlobs(t.bare)), [
      'manifest.enc',
      'tables/conditioners.enc',
      'tables/meta.enc',
      'tables/nodes.enc',
    ])
    assert(before.has('tables/accounts.enc'))
    assert.equal(
      (await restored(t, 'SELECT last_seen FROM nodes')).last_seen,
      777,
    )
    const commits = t.commits()
    assert((await t.backups.backup()).lastUnchanged != null)
    assert.equal(t.commits(), commits)
  })

  /** A branch written file by file, which the master backs up to from now on. */
  const onBranch = async (t: Rig): Promise<BackupBranch> => {
    const branch = new BackupBranch(
      t.dir,
      parseBackupKey(t.backups.keyText()),
      EMAIL,
    )
    await backUpTo(t, branch.bare)
    return branch
  }
  const backUpTo = async (t: Rig, bare: string): Promise<void> => {
    await t.settings.set(localOperator, 'backup', { repository: bare })
    t.bare = bare
  }
  const V0 = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'protocol.version',
    GIT_CONFIG_VALUE_0: '0',
  }
  const fetches = (t: Rig): string[] =>
    calledWith(t, 'fetch').map((args) => args.join(' '))
  const HISTORY_UNCHECKED =
    /those before the branch's last 100 were not checked/

  it('U13.32a a backup changes, adds and deletes only the files whose rows changed', async () => {
    const t = await setup({ digest: 'own' })
    named(t.database.db, 'Ann')
    t.database.db.exec(
      "CREATE TABLE empties(v); INSERT INTO empties VALUES('x'); CREATE TABLE grows(v); INSERT INTO grows VALUES('x')",
    )
    await backedUp(t)
    assert.deepEqual(rootNames(t.bare), IN_PLACE)
    const next = async (): Promise<string[]> => {
      const [[parent]] = lineage(t.bare) as [[string]]
      await backedUp(t)
      assert.equal(lineage(t.bare)[0]![1], parent)
      assert.deepEqual(rootNames(t.bare), IN_PLACE)
      // The record follows: rows changed, added and deleted with their files.
      assert.deepEqual(
        new Map(recorded(t).map((row) => [row.path, row.blob])),
        new Map(
          [...pushedBlobs(t.bare)]
            .filter(([name]) => name !== 'manifest.enc')
            .sort(),
        ),
      )
      return changedBy(t.bare, 'backups')
    }
    await t.settings.set(localOperator, 'backup', { debounceSeconds: 300 })
    assert.deepEqual(await next(), [
      'M manifest.enc',
      'M tables/audit.enc',
      'M tables/settings.enc',
    ])
    t.database.db.exec('DELETE FROM empties')
    assert.deepEqual(await next(), ['M manifest.enc', 'D tables/empties.enc'])
    const insert = t.database.db.prepare('INSERT INTO grows VALUES(?)')
    for (let n = 0; n < 3; n++) insert.run(`${n}`.repeat(40_000))
    const outgrown = await next()
    assert.deepEqual(outgrown.slice(0, 2), [
      'M manifest.enc',
      'D tables/grows.enc',
    ])
    assert(outgrown.length > 3, outgrown.join('\n'))
    for (const line of outgrown.slice(2))
      assert.match(line, /^A tables\/grows\/(-?\d+--?\d+\/)*-?\d+--?\d+\.enc$/)
    assert.equal(await restoredName(t), 'Ann')
  })

  it('U13.32b backups days, months and a year apart make one history that is never replaced, and each restores by its time', async () => {
    const t = await setup({ digest: 'own' })
    const times = [
      '2026-11-29T12:00:00Z',
      '2026-11-30T23:59:59Z',
      '2026-12-01T00:00:00Z',
      '2027-02-15T12:00:00Z',
      '2028-02-29T12:00:00Z',
    ].map((time) => Date.parse(time))
    const commits: string[] = []
    for (const time of times) {
      t.clock.now = time
      named(t.database.db, iso(time))
      await backedUp(t)
      commits.unshift(t.backups.status().lastSuccess!.commit)
    }
    assert.deepEqual(
      lineage(t.bare),
      commits.map((_, index) => commits.slice(index, index + 2)),
    )
    for (const args of calledWith(t, 'push')) {
      assert(!args.some((arg) => arg.startsWith('--force')), args.join(' '))
      assert(!args.some((arg) => arg.startsWith('+')), args.join(' '))
    }
    for (const time of times)
      assert.equal(await restoredName(t, { date: iso(time) }), iso(time))
  })

  it('U13.32c the first backup onto an earlier version’s branch leaves only its own files, on top of the old head, and every earlier day restores', async () => {
    for (const layout of ['whole', 'both'] as const) {
      const t = await setup({ digest: 'own' })
      const db = t.database.db
      const branch = await onBranch(t)
      const write = async (
        name: string,
        kind: 'whole' | 'split',
        place: string,
      ): Promise<void> => {
        named(db, name)
        await branch[kind](
          db,
          t.clock.now,
          kind === 'whole' ? `${place}.enc` : place,
        )
      }
      await write('first', 'whole', 'daily/2026-11-20')
      await write(
        'second',
        layout === 'both' ? 'split' : 'whole',
        'daily/2026-11-29',
      )
      if (layout === 'both') await write('left behind', 'split', 'latest')
      await write('now', 'whole', 'latest')
      const old = branch.commit({ at: t.clock.now })
      // The old version's run pushed what the database still holds.
      db.prepare(
        "INSERT INTO backup_runs(started_at,finished_at,status,commit_sha,content_digest) VALUES(?1,?1,'succeeded',?2,'its digest')",
      ).run(t.clock.now, old)
      t.clock.now += 3_600_000
      const status = await t.backups.backup()
      assert.equal(status.backedUp, true, status.lastFailure?.error)
      assert.equal(status.lastUnchanged, undefined)
      assert.deepEqual(rootNames(t.bare), IN_PLACE)
      assert.deepEqual(lineage(t.bare), [
        [status.lastSuccess!.commit, old],
        [old],
      ])
      pushedDatabase(t.bare, 'backups', t.backups.keyText()).close()
      for (const [date, name] of [
        ['2026-11-20', 'first'],
        ['2026-11-28', 'first'],
        ['2026-11-30', 'second'],
        ['2026-12-01T12:00', 'now'],
        [undefined, 'now'],
      ] as const)
        assert.equal(
          await restoredName(t, date == null ? {} : { date }),
          name,
          `${layout} ${date}`,
        )
      git(t.dir, '--git-dir', t.bare, 'fsck', '--no-progress')
    }
  })

  it('U13.32d a commit pushed by someone else between the fetch and the push stays, and the backup is refused', async () => {
    const t = await setup()
    await backedUp(t)
    let raced = false
    t.hooks.before = (args): void => {
      if (raced || !args.includes('push')) return
      raced = true
      const work = path.join(t.dir, 'racer')
      git(t.dir, 'clone', '-q', '--branch', 'backups', t.bare, work)
      git(
        work,
        '-c',
        'user.name=x',
        '-c',
        'user.email=someone@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'raced',
      )
      git(work, 'push', '-q', 'origin', 'backups')
    }
    const status = await t.backups.backup()
    assert(raced)
    assert.equal(status.backedUp, false)
    assert.equal(
      status.lastFailure!.error,
      'The backup branch has a commit the master did not write; refusing to add to it',
    )
    assert.equal(history(t.bare)[0], 'someone@example.com raced')
    assert.equal(t.commits(), 2)
  })

  it('U13.32e hundreds of files go in a fixed number of git commands with bounded arguments', async () => {
    const t = await setup({ digest: 'own' })
    const db = t.database.db
    named(db, 'Ann')
    db.exec('BEGIN')
    for (let n = 0; n < 450; n++)
      db.exec(`CREATE TABLE many_${n}(v); INSERT INTO many_${n} VALUES(${n})`)
    db.exec('COMMIT')
    await backedUp(t)
    const parts = pushedBlobs(t.bare).size - 1
    assert(parts > 450, String(parts))
    assert.equal(
      calledWith(t, 'hash-object').length,
      Math.ceil(parts / 200) + 1,
    )
    assert.equal(calledWith(t, 'update-index').length, 1)
    t.calls.length = 0
    db.exec('UPDATE many_7 SET v=0')
    const written = (): number =>
      Number(db.prepare('SELECT total_changes() n').get()!.n)
    const before = written()
    await backedUp(t)
    // The record of the other parts is not written again.
    assert(written() - before < 20, String(written() - before))
    assert.deepEqual(changedBy(t.bare, 'backups'), [
      'M manifest.enc',
      'M tables/many_7.enc',
    ])
    assert.equal(calledWith(t, 'hash-object').length, 2)
    assert.equal(calledWith(t, 'update-index').length, 1)
    for (const { args } of t.calls)
      assert(args.join(' ').length < 64 * 1024, args.slice(0, 20).join(' '))
    pushedDatabase(t.bare, 'backups', t.backups.keyText()).close()
  })

  it('U13.32i one edit’s push stays level as its table grows', async () => {
    /** The bytes of every object in a repository, as stored. */
    const stored = (bare: string): number =>
      git(
        bare,
        'cat-file',
        '--batch-all-objects',
        '--batch-check=%(objectsize:disk)',
      )
        .trim()
        .split('\n')
        .reduce((sum, size) => sum + Number(size), 0)
    const added: number[] = []
    for (const rows of [300, 3000]) {
      const t = await setup({ digest: 'own' })
      const db = t.database.db
      db.exec('CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT); BEGIN')
      const insert = db.prepare('INSERT INTO big(v) VALUES(?)')
      for (let n = 0; n < rows; n++) insert.run('0'.repeat(33 * 1024))
      db.exec('COMMIT')
      await backedUp(t)
      const names = [...pushedBlobs(t.bare).keys()]
      assert(
        names.filter((name) => name.startsWith('tables/big/')).length >= rows,
      )
      const before = stored(t.bare)
      db.prepare('UPDATE big SET v=? WHERE id=?').run(
        '1'.repeat(33 * 1024),
        rows / 2,
      )
      await backedUp(t)
      assert.equal(changedBy(t.bare, 'backups').length, 2)
      added.push(stored(t.bare) - before)
    }
    assert(Math.abs(added[1]! - added[0]!) < 4096, added.join(' and '))
  })

  /** What the clone holds of the branch as it pushes: its commits, and its files. */
  const watchClones = (
    t: Rig,
  ): Array<{ commits: number; blobs: Set<string> }> => {
    const seen: Array<{ commits: number; blobs: Set<string> }> = []
    t.hooks.before = (args, cwd): void => {
      if (!args.includes('push')) return
      const blobs = (repo: string): string[] =>
        git(
          repo,
          'cat-file',
          '--batch-all-objects',
          '--batch-check=%(objecttype) %(objectname)',
        )
          .split('\n')
          .filter((line) => line.startsWith('blob '))
          .map((line) => line.slice('blob '.length))
      const pushed = new Set(blobs(t.bare))
      seen.push({
        commits: Number(
          git(cwd, 'rev-list', '--count', 'refs/remotes/backup/head'),
        ),
        blobs: new Set(blobs(cwd).filter((blob) => pushed.has(blob))),
      })
    }
    return seen
  }
  /** Commits on a branch whose files are not a backup's, a minute apart. */
  const filler = (branch: BackupBranch, count: number, email = EMAIL): void => {
    for (let n = 0; n < count; n++) {
      branch.write('manifest.enc', randomBytes(100))
      branch.write('tables/accounts.enc', randomBytes(100))
      branch.commit({ at: Date.UTC(2026, 10, 1) + n * 60_000, email })
    }
  }

  for (const [protocol, env] of [
    ['v2', {}],
    ['v0', V0],
  ] as const)
    it(`U13.32f on a long branch a backup fetches five commits and no file, and sends what changed (protocol ${protocol})`, async () => {
      const t = await setup({ digest: 'own' })
      t.hooks.env = env
      named(t.database.db, 'Ann')
      filler(await onBranch(t), 60)
      const clones = watchClones(t)
      // No record of the head: every other commit too, without their trees.
      await backedUp(t)
      assert.deepEqual(
        fetches(t).map(
          (line) => /--(depth \d+|unshallow) --\S+/.exec(line)![0],
        ),
        ['--depth 5 --filter=blob:none', '--unshallow --filter=tree:0'],
      )
      t.calls.length = 0
      await t.settings.set(localOperator, 'backup', { debounceSeconds: 300 })
      const before = objects(t.bare)
      await backedUp(t)
      assert.equal(fetches(t).length, 1)
      assert.deepEqual(
        clones.map(({ commits, blobs }) => [commits, blobs.size]),
        [
          [60, 0],
          [5, 0],
        ],
      )
      // The commit, the root, `tables`, the manifest and two tables' files.
      assert.equal(objects(t.bare) - before, 6)
      const push = t.calls.find((call) => call.args.includes('push'))!
      assert.equal(push.packBytesAfter, push.packBytes, 'nothing fetched')
      assert.equal(lineage(t.bare).length, 62)
      assert.deepEqual(t.logged, [])
      git(t.dir, '--git-dir', t.bare, 'fsck', '--no-progress')
    })

  it('U13.32f a server that cannot send commits alone sends the last hundred of a long branch it has no record of', async function () {
    this.timeout(600_000)
    const first = await setup({ digest: 'own' })
    const branch = await onBranch(first)
    filler(branch, 150)
    const own = path.join(first.dir, 'own.git')
    cpSync(branch.bare, own, { recursive: true })
    filler(branch, 1, 'someone@example.com')
    filler(branch, 20)
    const manifests = git(
      own,
      'log',
      '--format=',
      '--raw',
      '--no-abbrev',
      'backups',
      '--',
      'manifest.enc',
    )
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[3]!)
    assert.equal(manifests.length, 150)
    const ignores = { 'uploadpack.allowFilter': 'false' }
    const blobsAlone = {
      'uploadpackfilter.allow': 'false',
      'uploadpackfilter.blob:none.allow': 'true',
    }
    const everyFilter = {}
    for (const [server, config, env, unshallowed, sent, refusal] of [
      ['ignores filters, v2', ignores, {}, 0, CHECKED_DEPTH],
      ['ignores filters, v0', ignores, V0, 0, CHECKED_DEPTH],
      ['allows blob:none alone', blobsAlone, {}, 1, 0],
      [
        'git 2.19',
        everyFilter,
        {},
        1,
        0,
        "fatal: invalid filter-spec 'tree:0'\n",
      ],
      ...HTTP_ENDINGS.map(
        (ending) =>
          [`git 2.19: ${ending}`, everyFilter, {}, 1, 0, ending] as const,
      ),
    ] as const) {
      const serve = (from: string): string => {
        const bare = path.join(first.dir, `${Math.random()}.git`)
        cpSync(from, bare, { recursive: true })
        for (const [name, value] of Object.entries(config))
          git(bare, 'config', name, value)
        return bare
      }
      const t = await setup({ digest: 'own' })
      t.hooks.env = env
      writeFileSync(
        path.join(t.dir, 'master', 'backup.key'),
        `${first.backups.keyText()}\n`,
      )
      named(t.database.db, 'Ann')
      await backUpTo(t, serve(own))
      const clones = watchClones(t)
      const watch = t.hooks.before!
      t.hooks.before = (args, cwd): void => {
        // Git 2.17 to 2.19 have no such filter.
        if (refusal != null && args.includes('--filter=tree:0'))
          throw Object.assign(new Error('Command failed: git fetch'), {
            stderr: refusal,
          })
        watch(args, cwd)
      }
      const unshallow = (): number =>
        calledWith(t, '--unshallow').filter((args) => {
          assert(args.includes('--filter=tree:0'), args.join(' '))
          return true
        }).length
      // As a secret saves: its change waits for the push that carries it.
      await t.backups.change(async (push) => {
        await push((db) => db.exec("INSERT INTO meta VALUES('secret','1')"))
      })
      assert.equal(clones[0]!.commits, CHECKED_DEPTH, server)
      assert.deepEqual(
        manifests.filter((blob) => clones[0]!.blobs.has(blob)),
        manifests.slice(0, sent),
        server,
      )
      assert.equal(unshallow(), unshallowed, server)
      assert.equal(lineage(t.bare).length, 151)
      // The next one knows the head.
      t.calls.length = 0
      await backedUp(t)
      assert.equal(clones[1]!.commits, CLONE_DEPTH)
      assert.equal(fetches(t).length, 1)
      // Without a record again, the log says nothing new.
      t.database.db.exec('DELETE FROM backup_runs')
      await backedUp(t)
      assert.equal(clones[2]!.commits, CHECKED_DEPTH)
      assert.equal(
        t.logged.filter((line) => HISTORY_UNCHECKED.test(line)).length,
        1,
        t.logged.join('\n'),
      )

      const file = path.join(t.dir, 'restored.sqlite')
      await restoreBackup({
        repository: `file://${t.bare}`,
        branch: 'backups',
        key: t.backups.keyText(),
        target: file,
        scratch: path.join(t.dir, 'restore-scratch'),
      })
      const restored = await setup({
        digest: 'own',
        restored: { file, key: t.backups.keyText() },
      })
      restored.hooks.env = env
      await backUpTo(restored, t.bare)
      await backedUp(restored)
      assert.equal(lineage(t.bare).length, 154)

      await backUpTo(t, serve(branch.bare))
      const refused = await t.backups.backup()
      assert.equal(refused.backedUp, false, server)
      assert.match(refused.lastFailure!.error, /did not write/)
      // Another repository's server costs the same, and the log says so.
      assert.equal(
        t.logged.filter((line) => HISTORY_UNCHECKED.test(line)).length,
        2,
        t.logged.join('\n'),
      )
    }
  })

  it('U13.32f a failure to fetch the commits is a failed backup, not another way to fetch', async () => {
    const t = await setup()
    filler(await onBranch(t), CLONE_DEPTH + 1)
    for (const reason of ['the network went away', ...LOST]) {
      t.hooks.before = (args): void => {
        if (args.includes('--unshallow')) throw new Error(reason)
      }
      const status = await t.backups.backup()
      // A refused credential is reported in one line, within its own words.
      const line = (text: string): string => text.replaceAll('\n', ' ')
      assert(line(status.lastFailure!.error).includes(line(reason)), reason)
      assert(
        !fetches(t).some((line) => line.includes(`--depth ${CHECKED_DEPTH}`)),
      )
    }
  })

  it('U13.32h a branch that Mason 2.14 pushed over is this version’s alone again after its next backup', async () => {
    const t = await setup({ digest: 'own' })
    const db = t.database.db
    const branch = await onBranch(t)
    named(db, 'before the rollback')
    await backedUp(t)
    branch.git('pull', '-q', t.bare, 'backups')
    t.clock.now += DAY
    named(db, 'rolled back')
    await branch.split(db, t.clock.now, 'latest', 'daily/2026-12-02')
    const old = branch.commit({ at: t.clock.now })
    assert.deepEqual(rootNames(t.bare), ['daily', 'latest', ...IN_PLACE].sort())
    // Its own record of the parts, by their paths in `latest/`.
    db.exec('DELETE FROM backup_parts')
    const insert = db.prepare('INSERT INTO backup_parts VALUES(?,?,?,?)')
    for (const [name, blob] of pushedBlobs(t.bare))
      if (name.startsWith('latest/') && !name.endsWith('manifest.enc'))
        insert.run(name.slice('latest/'.length), 'its digest', blob, 'x')
    db.prepare(
      "INSERT INTO backup_runs(started_at,finished_at,status,commit_sha,content_digest) VALUES(?1,?1,'succeeded',?2,'its digest')",
    ).run(t.clock.now, old)
    t.clock.now += DAY
    await backedUp(t)
    assert.deepEqual(rootNames(t.bare), IN_PLACE)
    assert.equal(lineage(t.bare)[0]![1], old)
    pushedDatabase(t.bare, 'backups', t.backups.keyText()).close()
    assert.equal(await restoredName(t), 'rolled back')
    for (const [date, name] of [
      ['2026-12-01', 'before the rollback'],
      ['2026-12-02', 'rolled back'],
    ] as const)
      assert.equal(await restoredName(t, { date }), name)
  })
})

describe('Restores of split and whole-file backups', function () {
  this.timeout(600_000)
  const NOON = Date.UTC(2026, 9, 5, 12)
  const FINGERPRINT = 'mldsa65:test'
  const EMAIL = `master+${createHash('sha256').update(FINGERPRINT).digest('hex').slice(0, 16)}@mason.invalid`
  /** The files at the root, in a directory or in one file, as three generations of Mason wrote them. */
  type Layout = 'root' | 'split' | 'whole'
  const LAYOUTS: Layout[] = ['root', 'split', 'whole']

  /** A master's database and a branch its backups are written to. */
  class Rig {
    readonly dir = root('backup-restore-')
    readonly key: Buffer = randomBytes(32)
    readonly branch = new BackupBranch(this.dir, this.key, EMAIL)
    readonly scratch = path.join(this.dir, 'scratch')
    readonly target = path.join(this.dir, 'target.sqlite')
    readonly db: DatabaseSync
    private restores = 0
    constructor() {
      this.db = new MasterDatabase(
        new DatabaseSync(path.join(this.dir, 'master.sqlite')),
        () => NOON,
      ).db
      this.db.exec(`
        INSERT INTO accounts(id,name,username,password,role,created_at) VALUES(1,'Ann','ann','{}','admin',0);
        INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'app','App','https://github.com/a/b.git','pipeline',60,0);`)
      this.db
        .prepare(
          "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('backup',?,0,'test')",
        )
        .run(
          JSON.stringify({
            repository: this.branch.bare,
            branch: this.branch.branch,
            auth: 'deployKey',
            deployKey: { privateKey: 'unused', publicKey: 'unused' },
          } satisfies BackupSetting),
        )
    }
    email(value: string): void {
      this.db.prepare('UPDATE accounts SET email=?').run(value)
    }
    async write(
      layout: Layout,
      createdAt: number,
      ...places: string[]
    ): Promise<void> {
      if (layout === 'root') await this.branch.split(this.db, createdAt, '')
      else if (layout === 'split')
        await this.branch.split(this.db, createdAt, ...places)
      else
        await this.branch.whole(
          this.db,
          createdAt,
          ...places.map((place) => `${place}.enc`),
        )
    }
    /** Restores into `target`; scratch is empty after it, whatever came of it. */
    async restore(
      date?: string,
      key: Buffer = this.key,
    ): ReturnType<typeof restoreBackup> {
      rmSync(this.target, { force: true })
      try {
        return await restoreBackup({
          // A path alone would be copied whole, not fetched as from a server.
          repository: `file://${this.branch.bare}`,
          branch: this.branch.branch,
          key: formatBackupKey(key),
          ...(date == null ? {} : { date }),
          target: this.target,
          scratch: this.scratch,
        })
      } finally {
        assert.deepEqual(readdirSync(this.scratch), [])
      }
    }
    /** Commits one backup at the root, made at `at`, whose account has `email`. */
    async backup(at: number, email: string): Promise<string> {
      this.email(email)
      await this.write('root', at)
      return this.branch.commit({ at })
    }
    async refuses(message: RegExp, date?: string, key?: Buffer): Promise<void> {
      await assert.rejects(this.restore(date, key), message)
      assert(!existsSync(this.target))
    }
    /** The restored database, as it is before the master starts on it. */
    restored(): DatabaseSync {
      return new DatabaseSync(this.target, {
        enableForeignKeyConstraints: false,
      })
    }
    async restoredEmail(date?: string): Promise<[string, unknown]> {
      const { source } = await this.restore(date)
      const db = this.restored()
      try {
        return [source, db.prepare('SELECT email FROM accounts').get()!.email]
      } finally {
        db.close()
      }
    }
    /** A master started on the restored database, in its own directory. */
    start(clock = { now: NOON + DAY }): {
      database: MasterDatabase
      backups: Backups
    } {
      const dir = path.join(this.dir, `started-${this.restores++}`)
      mkdirSync(dir, { mode: 0o700 })
      renameSync(this.target, path.join(dir, 'master.sqlite'))
      writeFileSync(
        path.join(dir, 'backup.key'),
        `${formatBackupKey(this.key)}\n`,
        { mode: 0o600 },
      )
      const database = new MasterDatabase(
        new DatabaseSync(path.join(dir, 'master.sqlite')),
        () => clock.now,
      )
      const settings = new Settings(database)
      settings.register('backup', backupArea)
      const backups = new Backups({
        master: database,
        dir,
        scratch: path.join(dir, 'scratch'),
        setting: (): BackupSetting | undefined =>
          settings.value('backup') as BackupSetting | undefined,
        fingerprint: FINGERPRINT,
        attempts: 1,
        timers: {
          set: (): void => undefined,
          clear: (): void => undefined,
        },
      })
      return { database, backups }
    }
  }
  const rowsOf = (db: DatabaseSync, table: string): unknown[] => {
    const select = db.prepare(`SELECT rowid,* FROM "${table}" ORDER BY rowid`)
    select.setReadBigInts(true)
    select.setReturnArrays(true)
    return select.all()
  }
  const runsOf = (db: DatabaseSync): Json[] =>
    db
      .prepare(
        'SELECT started_at,finished_at,status,commit_sha FROM backup_runs ORDER BY id',
      )
      .all()
      .map((row) => ({ ...row }))
  /** Makes the database what a master at schema 35 has where it matters here: its `backup_runs`. */
  const toSchema35 = (db: DatabaseSync): void =>
    db.exec(`
      DROP TABLE backup_runs;
      CREATE TABLE backup_runs (
        id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
        kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
        commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      ALTER TABLE backup_runs ADD COLUMN auth TEXT;
      INSERT INTO backup_runs VALUES(7,1,2,'succeeded','orphan','aaa',NULL,1,'deployKey');
      UPDATE meta SET value='35' WHERE key='master_schema';`)

  it('U13.26a a split backup restores whole; a wrong key, a date before the first backup and a branch with no backup are refused', async () => {
    const rig = new Rig()
    const audit = rig.db.prepare(
      "INSERT INTO audit(action,target,at,via) VALUES('run.stage',?,?,'test')",
    )
    rig.db.exec('BEGIN')
    for (let n = 0; n < 4000; n++) audit.run(`${n} `.repeat(60), n)
    rig.db.exec(`COMMIT;
      INSERT INTO change_log(entity,key,operation,at) VALUES('app','1','put',1);
      INSERT INTO meta(key,value) VALUES('kept','é ✓');`)
    rig.branch.commit({ at: NOON })
    for (const date of [undefined, '2026-10-05'])
      await rig.refuses(/^Error: The backup branch has no backup$/, date)
    await rig.refuses(
      /^Error: No backup on or before 2026-10-04T23:59:59\.999Z; the oldest is of 2026-10-05T12:00:00\.000Z$/,
      '2026-10-04',
    )
    const parts = await rig.branch.split(
      rig.db,
      NOON,
      'latest',
      'daily/2026-10-05',
    )
    assert(
      parts.filter((name) => /^tables\/audit\/[^/]+$/.test(name)).length > 1,
    )
    const source = sourceOf(NOON, rig.branch.commit({ at: NOON }))

    const restored = await rig.restore()
    assert.equal(restored.source, source)
    assert.equal(restored.file, rig.target)
    assert.deepEqual(restored.tables, {
      accounts: 1,
      projects: 1,
      apps: 0,
      builds: 0,
      api_keys: 0,
    })
    assert.equal(statSync(rig.target).mode & 0o777, 0o600)
    const db = rig.restored()
    assert.equal(
      db.prepare('PRAGMA integrity_check').get()!.integrity_check,
      'ok',
    )
    const tables = rig.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((row) => String(row.name))
    for (const table of tables)
      if (!BACKUP_LEAVES_OUT.tables.includes(table))
        assert.deepEqual(rowsOf(db, table), rowsOf(rig.db, table), table)
    assert.equal(rowsOf(db, 'change_log').length, 1)
    assert.equal(rowsOf(db, 'backup_runs').length, 1)
    db.close()

    assert.equal((await rig.restore('2026-10-05')).source, source)
    await rig.refuses(
      /The backup key does not open this backup/,
      undefined,
      randomBytes(32),
    )
  })

  it('U13.26c a backup whose files are not the ones its manifest names is refused, and nothing is written', async () => {
    const rig = new Rig()
    const latest = path.join(rig.branch.work, 'latest')
    const accounts = path.join(latest, 'tables/accounts.enc')
    const projects = path.join(latest, 'tables/projects.enc')
    const manifest = path.join(latest, 'manifest.enc')
    const rewrite = (change: (manifest: Json) => void): void => {
      const value = JSON.parse(
        open(rig.key, readFileSync(manifest)).toString(),
      ) as Json
      change(value)
      writeFileSync(
        manifest,
        sealV1(rig.key, Buffer.from(JSON.stringify(value))),
      )
    }
    const mismatch = /^Error: The backup's files do not match its manifest$/
    const damages: Array<[RegExp, () => void]> = [
      [mismatch, (): void => rmSync(accounts)],
      [
        /^Error: The backup is missing manifest\.enc$/,
        (): void => rmSync(manifest),
      ],
      [
        mismatch,
        (): void => {
          const bytes = readFileSync(accounts)
          bytes[30] = bytes[30]! ^ 1
          writeFileSync(accounts, bytes)
        },
      ],
      [
        mismatch,
        (): void => {
          const bytes = readFileSync(accounts)
          renameSync(projects, accounts)
          writeFileSync(projects, bytes)
        },
      ],
      [
        mismatch,
        (): void =>
          rewrite((value) => {
            value.parts[1].path = '../../latest.enc'
          }),
      ],
      [mismatch, (): void => rig.branch.write('latest/tables/other.enc', 'x')],
      [
        /^Error: The backup is from a newer Mason version$/,
        (): void =>
          rewrite((value) => {
            value.format = 3
          }),
      ],
    ]
    for (const [message, damage] of damages) {
      await rig.branch.split(rig.db, NOON, 'latest')
      damage()
      rig.branch.commit()
      await rig.refuses(message)
    }
    // What the parts make is still checked as a whole.
    rig.db.exec("UPDATE meta SET value='99999' WHERE key='master_schema'")
    await rig.branch.split(rig.db, NOON, 'latest')
    rig.branch.commit()
    await rig.refuses(/The backup is from a newer Mason version/)
  })

  it('U13.26d a branch of whole files restores, newest and from its first commit’s days, also from schema 35', async () => {
    const rig = new Rig()
    toSchema35(rig.db)
    rig.email('old')
    await rig.write('whole', NOON - DAY, 'daily/2026-10-04')
    migrateMaster(rig.db)
    rig.email('new')
    await rig.write('whole', NOON, 'latest', 'daily/2026-10-05')
    const head = rig.branch.commit({ at: NOON })
    const newest = [sourceOf(NOON, head), 'new']
    assert.deepEqual(await rig.restoredEmail(), newest)
    assert.deepEqual(await rig.restoredEmail('2026-10-05'), newest)
    assert.deepEqual(await rig.restoredEmail('2026-10-04'), [
      `daily/2026-10-04.enc (${head.slice(0, 8)})`,
      'old',
    ])
    const { database } = rig.start()
    assert.equal(
      database.db
        .prepare("SELECT value FROM meta WHERE key='master_schema'")
        .get()!.value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(runsOf(database.db), [
      { started_at: 1, finished_at: 2, status: 'succeeded', commit_sha: 'aaa' },
      {
        started_at: NOON - DAY,
        finished_at: NOON - DAY,
        status: 'succeeded',
        commit_sha: head,
      },
    ])
    assert.equal(
      database.db
        .prepare(
          'SELECT COUNT(*) n FROM backup_runs WHERE content_digest IS NOT NULL',
        )
        .get()!.n,
      0,
    )
  })

  it('U13.26e a split backup of an older schema restores as that schema and migrates', async () => {
    for (const layout of ['root', 'split'] as const) {
      const rig = new Rig()
      toSchema35(rig.db)
      await rig.write(layout, NOON, 'latest')
      const head = rig.branch.commit()
      await rig.restore()
      const db = rig.restored()
      assert.equal(
        db.prepare("SELECT value FROM meta WHERE key='master_schema'").get()!
          .value,
        '35',
      )
      db.close()
      const { database } = rig.start()
      assert.equal(
        database.db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get()!.value,
        String(MASTER_SCHEMA),
      )
      assert.deepEqual(
        {
          ...database.db
            .prepare(
              'SELECT started_at,status,commit_sha,content_digest FROM backup_runs',
            )
            .get(),
        },
        {
          started_at: NOON,
          status: 'succeeded',
          commit_sha: head,
          content_digest: null,
        },
      )
    }
  })

  it('U13.26f a host that followed the old master is sent a snapshot it accepts, then only changes', async () => {
    for (const layout of LAYOUTS) {
      const rig = new Rig()
      const reached = 40
      const log = rig.db.prepare(
        "INSERT INTO change_log(entity,key,operation,at) VALUES('account','1','put',?)",
      )
      for (let n = 0; n < reached; n++) log.run(NOON)
      await rig.write(layout, NOON, 'latest')
      rig.branch.commit()
      await rig.restore()
      const { database } = rig.start()
      const changes = new Changes(database, (_area, value) => value)
      for (const from of [0, reached]) {
        const sync = changes.since(from)
        assert.equal(sync.kind, 'snapshot', layout)
        assert(sync.revision >= reached)
        assert.equal(newerPart(sync, from), sync)
      }
      const at = changes.revision()
      assert.deepEqual(changes.since(at), {
        kind: 'changes',
        revision: at,
        changes: [],
      })
      database.change('account', 1)
      const next = changes.since(at)
      assert(next.kind === 'changes')
      assert.deepEqual(
        next.changes.map(({ revision, entity, key }) => [
          revision,
          entity,
          key,
        ]),
        [[at + 1, 'account', '1']],
      )
      // The new log grows past the old revision: still a snapshot.
      for (let n = 0; n < reached * 2; n++) database.change('account', 1)
      assert.equal(changes.since(reached).kind, 'snapshot', layout)
    }
  })

  it('U13.26g the next build number and secret id follow the backed-up ones', async () => {
    for (const layout of LAYOUTS) {
      const rig = new Rig()
      const numbers = new BuildNumbers(new MasterDatabase(rig.db, () => NOON))
      const reserve = (from: BuildNumbers, run: string): string =>
        from.reserve(1, 'com.example.app', 'master', { format: 'N' }, run).value
      assert.deepEqual(
        [reserve(numbers, 'r1'), reserve(numbers, 'r2')],
        ['1', '2'],
      )
      const secret = (db: DatabaseSync, name: string): number =>
        Number(
          db
            .prepare(
              "INSERT INTO project_secrets(project_id,name,kind,contents,text,bytes,updated_at) VALUES(1,?,'value','x',1,1,0)",
            )
            .run(name).lastInsertRowid,
        )
      secret(rig.db, 'A')
      const last = secret(rig.db, 'B')
      // Its id is not used again, though no row holds it.
      rig.db.prepare('DELETE FROM project_secrets WHERE id=?').run(last)
      await rig.write(layout, NOON, 'latest')
      rig.branch.commit()
      await rig.restore()
      const { database } = rig.start()
      const restored = new BuildNumbers(database)
      assert.equal(reserve(restored, 'r2'), '2', layout)
      assert.equal(reserve(restored, 'r3'), '3', layout)
      assert.equal(secret(database.db, 'C'), last + 1, layout)
    }
  })

  it('U13.26h a restored master counts as backed up; its first backup pushes, and checks who wrote every commit', async () => {
    for (const layout of LAYOUTS) {
      const rig = new Rig()
      rig.db
        .prepare(
          "INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(1,'m','c','k',?)",
        )
        .run(NOON)
      await rig.write(layout, NOON, 'latest', 'daily/2026-10-05')
      const head = rig.branch.commit({ at: NOON })
      for (const date of [undefined, '2026-10-06']) {
        await rig.restore(date)
        const { database, backups } = rig.start()
        assert.deepEqual(runsOf(database.db), [
          {
            started_at: NOON,
            finished_at: NOON,
            status: 'succeeded',
            commit_sha: head,
          },
        ])
        assert.equal(
          database.db.prepare('SELECT content_digest FROM backup_runs').get()!
            .content_digest,
          null,
        )
        assert.equal(backups.notice(), undefined)
        const ca = new MeshCa({
          master: database,
          backups,
          fingerprint: FINGERPRINT,
          log: (): void => undefined,
        })
        assert.deepEqual(ca.state(), { state: 'ready' })
        database.db.prepare('UPDATE mesh_ca SET created_at=?').run(NOON + 1)
        assert.equal(ca.state().state, 'unbacked')
      }
      // Nothing changed since the backup, and it pushes all the same.
      await rig.restore()
      const first = rig.start()
      const pushed = await first.backups.backup()
      assert.equal(pushed.backedUp, true, JSON.stringify(pushed))
      assert.equal(pushed.lastUnchanged, undefined)
      assert.notEqual(pushed.lastSuccess!.commit, head)
      const { content_digest: digest } = first.database.db
        .prepare(
          'SELECT content_digest FROM backup_runs ORDER BY id DESC LIMIT 1',
        )
        .get()!
      assert.match(String(digest), /^[0-9a-f]{64}$/)
    }
  })

  it('U13.26h a commit by someone else is refused by the first backup after a restore, at the head and deeper than the clone', async () => {
    for (const layout of LAYOUTS)
      for (const deeper of [0, CLONE_DEPTH + 1]) {
        const rig = new Rig()
        await rig.write(layout, NOON, 'latest')
        rig.branch.commit({ at: NOON })
        rig.branch.commit({ at: NOON, email: 'someone@example.test' })
        for (let n = 0; n < deeper; n++) rig.branch.commit({ at: NOON })
        await rig.restore()
        const { backups } = rig.start()
        const refused = await backups.backup()
        assert.equal(refused.backedUp, false, `${layout} ${deeper}`)
        assert.match(refused.lastFailure!.error, /did not write/)
      }
  })

  it('U13.30a a restore takes a day or a time: the newest backup at or before its end', async () => {
    const rig = new Rig()
    const at = (time: string): number => Date.parse(`2026-10-${time}Z`)
    const [ten, eleven, half, next] = [
      at('05T10:00:00'),
      at('05T11:00:00'),
      at('05T12:30:05'),
      at('06T09:00:00'),
    ] as const
    const commits = new Map<number, string>()
    for (const time of [ten, eleven, half, next])
      commits.set(time, await rig.backup(time, iso(time)))
    for (const [date, time] of [
      ['2026-10-05', half],
      ['2026-10-06', next],
      ['2026-10-31', next],
      ['2026-10-05T10:59Z', ten],
      ['2026-10-05T11:00Z', eleven],
      ['2026-10-05T11:00', eleven],
      ['2026-10-05 11:00', eleven],
      ['2026-10-05T11:59:59Z', eleven],
      ['2026-10-05T03:00-08:00', eleven],
      ['2026-10-05T12:29Z', eleven],
      ['2026-10-05T12:30:04Z', eleven],
      // It means the whole minute, which the backup was made in.
      ['2026-10-05T12:30Z', half],
      [iso(half), half],
      [undefined, next],
    ] as const) {
      const source = sourceOf(time, commits.get(time)!)
      assert.deepEqual(await rig.restoredEmail(date), [source, iso(time)], date)
      await rig.restore(date)
      const db = rig.restored()
      assert.deepEqual(runsOf(db), [
        {
          started_at: time,
          finished_at: time,
          status: 'succeeded',
          commit_sha: commits.get(time),
        },
      ])
      db.close()
    }
  })

  it('U13.30b a time that is none is refused before git runs', async () => {
    const dir = root('backup-time-')
    for (const date of [
      'yesterday',
      '2026-10-5',
      '2026-02-31',
      '2026-13-01',
      '2026-10-05T25:00Z',
      '2026-10-05T10',
      '2026-10-05T10:00+8',
      '2026-10-05Z',
      '',
    ])
      await assert.rejects(
        restoreBackup({
          repository: dir,
          key: formatBackupKey(randomBytes(32)),
          date,
          target: path.join(dir, 'target.sqlite'),
          scratch: path.join(dir, 'scratch'),
          git: async () => assert.fail(`git ran for ${date}`),
        }),
        /^Error: The date is YYYY-MM-DD, or a time such as 2026-12-24T10:30Z$/,
        date,
      )
    assert.equal(
      restoreTime('2028-02-29T23:59+23:59'),
      Date.UTC(2028, 1, 29, 0, 0, 59, 999),
    )
  })

  it('U13.30c where the clock stepped back, the later backup in the history wins', async () => {
    const rig = new Rig()
    for (const time of ['10:00', '11:00', '10:30', '12:00'])
      await rig.backup(Date.parse(`2026-10-05T${time}Z`), time)
    for (const [time, email] of [
      ['11:00', '10:30'],
      ['11:59', '10:30'],
      ['10:30', '10:30'],
      ['10:29', '10:00'],
      ['12:00', '12:00'],
    ] as const)
      for (let again = 0; again < 2; again++)
        assert.equal(
          (await rig.restoredEmail(`2026-10-05T${time}`))[1],
          email,
          time,
        )
  })

  it('U13.30d each commit restores the backup of the version that wrote it, also after a rollback', async () => {
    const rig = new Rig()
    const { work } = rig.branch
    const steps: Array<[string, () => Promise<void>]> = [
      ['whole', (): Promise<void> => rig.write('whole', NOON, 'latest')],
      [
        'whole beside parts',
        async (): Promise<void> => {
          rig.email('left behind')
          await rig.write('split', NOON, 'latest')
          rig.email('whole beside parts')
          await rig.write('whole', NOON, 'latest')
        },
      ],
      [
        'parts',
        async (): Promise<void> => {
          rmSync(path.join(work, 'latest.enc'))
          await rig.write('split', NOON, 'latest')
        },
      ],
      ['root', (): Promise<void> => rig.write('root', NOON)],
      ['rolled back', (): Promise<void> => rig.write('split', NOON, 'latest')],
      ['root again', (): Promise<void> => rig.write('root', NOON)],
    ]
    const sources: string[] = []
    for (const [index, [email, write]] of steps.entries()) {
      rig.email(email)
      await write()
      const at = NOON + index * DAY
      sources.push(sourceOf(at, rig.branch.commit({ at })))
    }
    assert.deepEqual(readdirSync(work).sort(), [
      '.git',
      'manifest.enc',
      'schema.enc',
      'tables',
    ])
    for (const [index, [email]] of steps.entries())
      assert.deepEqual(
        await rig.restoredEmail(iso(NOON + index * DAY)),
        [sources[index], email],
        email,
      )
  })

  it('U13.30e a time before the first commit takes the newest day whose backup was made by then, of those that commit carries', async () => {
    const rig = new Rig()
    for (const [layout, day] of [
      ['whole', '2026-09-20'],
      ['whole', '2026-09-22'],
      ['split', '2026-09-22'],
      ['split', '2026-09-25'],
    ] as const) {
      rig.email(`${layout} ${day}`)
      await rig.write(layout, NOON, `daily/${day}`)
    }
    rig.branch.write('daily/notes.txt', 'not a day')
    rig.email('first')
    await rig.write('split', NOON, 'latest')
    const first = rig.branch.commit({ at: NOON })
    await rig.backup(NOON + DAY, 'second')
    for (const [date, place, email] of [
      ['2026-09-20', 'daily/2026-09-20.enc', 'whole 2026-09-20'],
      ['2026-09-21', 'daily/2026-09-20.enc', 'whole 2026-09-20'],
      // During a day, that day's last backup was made later than the time.
      ['2026-09-22T15:00', 'daily/2026-09-20.enc', 'whole 2026-09-20'],
      ['2026-09-22T23:59:59Z', 'daily/2026-09-22.enc', 'whole 2026-09-22'],
      ['2026-09-24', 'daily/2026-09-22.enc', 'whole 2026-09-22'],
      ['2026-10-04', 'daily/2026-09-25', 'split 2026-09-25'],
    ] as const) {
      assert.deepEqual(
        await rig.restoredEmail(date),
        [`${place} (${first.slice(0, 8)})`, email],
        date,
      )
      await rig.restore(date)
      const db = rig.restored()
      assert.equal(runsOf(db).at(-1).commit_sha, first)
      db.close()
    }
    assert.equal((await rig.restoredEmail('2026-10-05'))[1], 'first')
    await rig.refuses(
      /^Error: No backup on or before 2026-09-20T15:00:59\.999Z; the oldest is of 2026-09-20T23:59:59\.999Z$/,
      '2026-09-20T15:00',
    )
    // Git reads a time this old as a date, not as seconds.
    await rig.refuses(/No backup on or before 1970-01-01T/, '1970-01-01')
    // A branch with no days: its first commit is the oldest.
    const plain = new Rig()
    await plain.backup(NOON, 'first')
    await plain.backup(NOON + DAY, 'second')
    await plain.refuses(
      /^Error: No backup on or before 2026-10-04T23:59:59\.999Z; the oldest is of 2026-10-05T12:00:00\.000Z$/,
      '2026-10-04',
    )
    // During a day, its backup is taken once it was made: the day of a zone
    // east of UTC ends before the UTC day does.
    for (const layout of ['whole', 'split'] as const) {
      const east = new Rig()
      for (const day of ['2026-09-20', '2026-09-21']) {
        east.email(day)
        await east.write(layout, Date.parse(`${day}T12:00Z`), `daily/${day}`)
      }
      await east.write('split', NOON, 'latest')
      east.branch.commit({ at: NOON })
      await east.backup(NOON + DAY, 'second')
      for (const [date, email] of [
        ['2026-09-21T23:59+02:00', '2026-09-21'],
        ['2026-09-21T12:00Z', '2026-09-21'],
        ['2026-09-21T11:59Z', '2026-09-20'],
        ['2026-09-20T23:59+02:00', '2026-09-20'],
      ] as const)
        assert.equal((await east.restoredEmail(date))[1], email, date)
      await east.refuses(
        /; the oldest is of 2026-09-20T23:59:59\.999Z$/,
        '2026-09-20T11:59Z',
      )
    }
    // A master restored during the 21st wrote that day's under a new key. The
    // old one opens the 20th's, which a time that morning may mean.
    for (const layout of ['whole', 'split'] as const) {
      const rekeyed = new Rig()
      const other = new BackupBranch(rekeyed.dir, randomBytes(32), EMAIL)
      const end = layout === 'whole' ? '.enc' : ''
      rekeyed.email('2026-09-20')
      await rekeyed.write(layout, NOON, 'daily/2026-09-20')
      if (layout === 'whole')
        await other.whole(rekeyed.db, NOON, 'daily/2026-09-21.enc')
      else await other.split(rekeyed.db, NOON, 'daily/2026-09-21')
      renameSync(
        path.join(other.work, `daily/2026-09-21${end}`),
        path.join(rekeyed.branch.work, `daily/2026-09-21${end}`),
      )
      rekeyed.branch.commit({ at: NOON })
      const unread = `daily/2026-09-21${end} may be the backup of that time, and cannot be read: The backup key does not open this backup`
      await assert.rejects(rekeyed.restore('2026-09-21T10:00Z'), {
        message: `${unread}. The one before it is of 2026-09-20T23:59:59.999Z`,
      })
      // The time it names restores that one.
      assert.equal(
        (await rekeyed.restoredEmail('2026-09-20T23:59:59.999Z'))[1],
        '2026-09-20',
      )
      // With none before it, it names none.
      const alone = new Rig()
      await alone.write(layout, NOON, 'daily/2026-09-21')
      alone.branch.commit({ at: NOON })
      await assert.rejects(
        alone.restore('2026-09-21T10:00Z', randomBytes(32)),
        { message: unread },
      )
    }
    // One that carries only its own day is older than that day's end.
    const own = new Rig()
    await own.write('split', NOON, 'latest', 'daily/2026-10-05')
    const only = own.branch.commit({ at: NOON })
    await own.backup(NOON + DAY, 'second')
    await own.refuses(
      /^Error: No backup on or before 2026-10-04T23:59:59\.999Z; the oldest is of 2026-10-05T12:00:00\.000Z$/,
      '2026-10-04',
    )
    const { source } = await own.restore('2026-10-05T12:00:00.000Z')
    assert.equal(source, sourceOf(NOON, only))
  })

  it('U13.30f a dated restore fetches the commits from its time on and one more, from any server', async () => {
    const rig = new Rig()
    const { bare, work } = rig.branch
    rig.db.exec(
      Array.from(
        { length: 300 },
        (_, n) => `CREATE TABLE extra${n}(v); INSERT INTO extra${n} VALUES(1);`,
      ).join(''),
    )
    const COMMITS = 60
    const wanted = COMMITS - 10
    const minute = (n: number): number => NOON + n * 60_000
    // Only the wanted commit is a backup whose files match: another would be refused.
    await rig.write('root', NOON)
    const commits: string[] = []
    for (let n = 0; n < COMMITS; n++) {
      if (n === wanted) {
        rig.email('wanted')
        await rig.write('root', NOON)
      } else
        for (const name of ['manifest.enc', 'tables/accounts.enc'])
          writeFileSync(path.join(work, name), randomBytes(100))
      commits.push(rig.branch.commit({ at: minute(n) }))
    }
    const run = promisify(execFile)
    /** The files of commits of the branch. */
    const blobsOf = (names: readonly string[]): string[] => [
      ...new Set(
        names.flatMap((name) =>
          git(bare, 'ls-tree', '-r', '--format=%(objectname)', name)
            .trim()
            .split('\n'),
        ),
      ),
    ]
    interface Seen {
      calls: string[][]
      /** Fetches git ran by itself to write the files out. */
      lazy: number
      /** The commits fetched whole, each by its name. */
      whole: string[]
      commits: string[]
      /** The files of the branch the clone holds. */
      blobs: string[]
    }
    const restore = async (
      date: string,
      extra: Record<string, string> = {},
      fail?: (args: string[]) => void,
    ): Promise<Seen> => {
      const seen: Seen = {
        calls: [],
        lazy: 0,
        whole: [],
        commits: [],
        blobs: [],
      }
      const trace = path.join(rig.dir, `trace-${Math.random()}`)
      rmSync(rig.target, { force: true })
      await restoreBackup({
        repository: `file://${bare}`,
        branch: rig.branch.branch,
        key: formatBackupKey(rig.key),
        date,
        target: rig.target,
        scratch: rig.scratch,
        git: async (args, { cwd, env: given }): Promise<string> => {
          seen.calls.push(args)
          fail?.(args)
          const env = { ...given, ...extra }
          const writes = args[0] === 'read-tree'
          rmSync(trace, { force: true })
          const { stdout } = await run('git', args, {
            cwd,
            env: writes ? { ...env, GIT_TRACE: trace } : env,
            maxBuffer: 1 << 24,
          })
          if (args[0] === 'fetch' && !args.includes('origin'))
            seen.whole.push(args.at(-1)!)
          // The last that reads the clone before the files are fetched.
          if (args[0] === 'ls-tree')
            seen.commits = git(cwd, 'rev-list', 'HEAD').trim().split('\n')
          if (writes) {
            seen.lazy = existsSync(trace)
              ? readFileSync(trace, 'utf8')
                  .split('\n')
                  .filter((line) => /built-in: git fetch /.test(line)).length
              : 0
            // What the clone has, without fetching what it lacks.
            seen.blobs = git(
              cwd,
              'cat-file',
              '--batch-all-objects',
              '--batch-check=%(objecttype) %(objectname)',
            )
              .split('\n')
              .filter((line) => line.startsWith('blob '))
              .map((line) => line.slice('blob '.length))
          }
          return stdout
        },
      })
      const db = rig.restored()
      assert.equal(
        db.prepare('SELECT email FROM accounts').get()!.email,
        'wanted',
      )
      db.close()
      assert.deepEqual(readdirSync(rig.scratch), [])
      return seen
    }
    const config = (name: string, value: string): string =>
      git(bare, 'config', name, value)
    const v0 = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.version',
      GIT_CONFIG_VALUE_0: '0',
    }
    const date = iso(minute(wanted))
    const window = commits.slice(wanted - 1).reverse()
    /** The filter of each clone it began with, '' for none. */
    const clones = (seen: Seen): string[] =>
      seen.calls
        .filter(([verb]) => verb === 'clone')
        .map(
          (args) =>
            args
              .find((arg) => arg.startsWith('--filter='))
              ?.slice('--filter='.length) ?? '',
        )
    const same = (actual: string[], expected: string[], what: string): void =>
      assert.deepEqual(actual.sort(), expected.sort(), what)

    const filtered = async (
      what: string,
      expected: string[],
      fail?: (args: string[]) => void,
    ): Promise<void> => {
      const seen = await restore(date, {}, fail)
      assert.deepEqual(seen.commits, window, what)
      same(seen.blobs, blobsOf([commits[wanted]!]), what)
      assert.deepEqual(clones(seen), expected, what)
      // However many files, git is asked for the one commit.
      assert.deepEqual(seen.whole, [commits[wanted]], what)
      assert.equal(seen.lazy, 0, what)
    }
    await filtered('every filter', ['tree:0'])

    const unfiltered = async (
      what: string,
      env: Record<string, string>,
      expected: string[],
    ): Promise<void> => {
      const seen = await restore(date, env)
      assert.deepEqual(seen.commits, window, what)
      same(seen.blobs, blobsOf(window), what)
      assert.deepEqual(clones(seen), expected, what)
      assert.deepEqual(seen.whole, [], what)
      assert.equal(seen.lazy, 0, what)
    }
    await unfiltered('v0, with filters', v0, ['tree:0', ''])
    // The client may ask this one for any commit, tree or file, and it refuses.
    config('uploadpack.allowTipSHA1InWant', 'true')
    await unfiltered('v0, the tips alone', v0, ['tree:0', ''])
    config('uploadpack.allowTipSHA1InWant', 'false')
    // As git 2.17 to 2.19 answers, which has no such filter.
    for (const stderr of [
      "fatal: invalid filter-spec 'tree:0'\n",
      ...HTTP_ENDINGS,
    ])
      await filtered(`git 2.19: ${stderr}`, ['tree:0', 'blob:none'], (args) => {
        if (args.includes('--filter=tree:0'))
          throw Object.assign(new Error('Command failed: git clone'), {
            stderr,
          })
      })
    config('uploadpackfilter.allow', 'false')
    config('uploadpackfilter.blob:none.allow', 'true')
    await filtered('blob:none alone', ['tree:0', 'blob:none'])
    await unfiltered('v0, blob:none alone', v0, ['tree:0', 'blob:none', ''])
    config('uploadpackfilter.blob:none.allow', 'false')
    await unfiltered('no filter allowed', {}, ['tree:0', 'blob:none', ''])
    config('uploadpack.allowFilter', 'false')
    await unfiltered('v2, without filters', {}, ['tree:0'])
    await unfiltered('v0, without filters', v0, ['tree:0'])
    config('uploadpack.allowFilter', 'true')
    config('uploadpackfilter.allow', 'true')
    config('uploadpackfilter.blob:none.allow', 'true')

    // A server that offers `--depth` alone: git asks it for neither of the
    // others, and for more commits until one is old enough.
    const server = path.join(rig.dir, 'depth-only.mjs')
    writeFileSync(
      server,
      `import { spawn } from 'node:child_process'
const hidden = process.argv[2].split(',')
const git = spawn('git', ['upload-pack', process.argv.at(-1)], {
  stdio: ['inherit', 'pipe', 'inherit'],
})
let first = true
git.stdout.on('data', (bytes) => {
  // Each name keeps its length, which the line's own counts.
  let text = bytes.toString('latin1')
  if (first)
    for (const name of hidden)
      text = text.replace(' ' + name + ' ', ' ' + 'x'.repeat(name.length) + ' ')
  first = false
  process.stdout.write(Buffer.from(text, 'latin1'))
})
git.on('close', (code) => { process.exitCode = code })
`,
    )
    const hiding = (...names: string[]): Record<string, string> => ({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'protocol.version',
      GIT_CONFIG_VALUE_0: '0',
      GIT_CONFIG_KEY_1: 'remote.origin.uploadpack',
      GIT_CONFIG_VALUE_1: `'${process.execPath}' '${server}' ${names.join(',')}`,
    })
    /** How far each fetch from the branch asked to reach. */
    const reaches = (seen: Seen): string[] =>
      seen.calls
        .filter(
          ([verb, ...args]) => verb === 'fetch' && args.includes('origin'),
        )
        .map((args) => args[3]!.replace(/^(--shallow-since)=.*/, '$1'))
    const latest = [...commits].reverse()
    // Between two commits: the ones since then do not have the one wanted.
    const between = iso(minute(wanted) + 30_000)
    for (const [names, asked, sent] of [
      [
        ['deepen-since', 'deepen-relative'],
        [
          '--shallow-since',
          '--depth=2',
          '--depth=4',
          '--depth=8',
          '--depth=16',
        ],
        latest.slice(0, 16),
      ],
      [
        ['deepen-relative'],
        ['--shallow-since', '--deepen=1', '--depth=10'],
        latest.slice(0, 10),
      ],
    ] as const) {
      const plain = await restore(between, hiding(...names))
      assert.deepEqual(plain.commits, sent, names[0])
      same(plain.blobs, blobsOf(sent), names[0])
      // The filtered clone's first fetch asks for the head's listing, which
      // v0 refuses.
      assert.deepEqual(clones(plain), ['tree:0', ''], names[0])
      assert.deepEqual(reaches(plain), ['--shallow-since', ...asked], names[0])
      // One that gives any object it is asked for sends the commits alone.
      config('uploadpack.allowAnySHA1InWant', 'true')
      const seen = await restore(between, hiding(...names))
      config('uploadpack.allowAnySHA1InWant', 'false')
      assert.deepEqual(seen.commits, sent, names[0])
      assert.deepEqual(clones(seen), ['tree:0'], names[0])
      assert.deepEqual(reaches(seen), asked, names[0])
      same(seen.blobs, blobsOf([commits[wanted]!]), names[0])
    }
    // A time before the first commit may leave none to fetch.
    const two = new Rig()
    for (const [at, name] of [
      [NOON, 'first'],
      [NOON + DAY, 'second'],
    ] as const)
      await two.backup(at, name)
    await assert.rejects(
      restoreBackup({
        repository: `file://${two.branch.bare}`,
        branch: two.branch.branch,
        key: formatBackupKey(two.key),
        date: '2026-10-04',
        target: two.target,
        scratch: two.scratch,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...hiding('deepen-relative'),
        },
      }),
      /^Error: No backup on or before 2026-10-04T/,
    )

    // An administrator's git config may name a clone's remote.
    await restore(date, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'clone.defaultRemoteName',
      GIT_CONFIG_VALUE_0: 'upstream',
    })

    // Any other failure ends the restore.
    for (const [reason, tries] of [
      ['the network went away', 1],
      ...LOST.map((text) => [text, 1] as const),
      // An old server's answer to the first filter ends so, and is asked again.
      ['fatal: the remote end hung up unexpectedly', 2],
    ] as const) {
      let ran = 0
      await assert.rejects(
        restore(date, {}, () => {
          ran++
          throw new Error(reason)
        }),
        { message: reason },
      )
      assert.equal(ran, tries, reason)
      assert.deepEqual(readdirSync(rig.scratch), [])
    }

    // At or after the head's time, the head is the answer: no more commits.
    git(bare, 'update-ref', 'refs/heads/backups', commits[wanted]!)
    const head = await restore(iso(minute(COMMITS)))
    assert.deepEqual(head.commits, [commits[wanted]])
    assert(
      !head.calls.some(
        ([verb, ...args]) => verb === 'fetch' && args.includes('origin'),
      ),
    )
    assert.deepEqual([head.whole, head.lazy], [[commits[wanted]], 0])
    same(head.blobs, blobsOf([commits[wanted]!]), 'head')

    // An earlier version's directory is fetched without those beside it, and
    // its files together.
    for (const name of readdirSync(work))
      if (name !== '.git') rmSync(path.join(work, name), { recursive: true })
    rig.email('beside')
    await rig.write('split', NOON, 'daily/2026-10-04')
    rig.email('wanted')
    await rig.write('split', NOON, 'latest')
    const earlier = rig.branch.commit({ at: minute(COMMITS + 1) })
    const split = await restore(iso(minute(COMMITS + 1)))
    assert.deepEqual(split.whole, [])
    assert(split.lazy >= 1 && split.lazy <= 2, `${split.lazy} fetches`)
    same(split.blobs, blobsOf([`${earlier}:latest`]), 'split')
  })

  it('U13.30g a damaged backup is refused with its reason, in either layout, and never passed over for another', async () => {
    const wrongKey = /^Error: The backup key does not open this backup$/
    for (const layout of ['root', 'split'] as const) {
      const rig = new Rig()
      const place = path.join(
        rig.branch.work,
        layout === 'root' ? '' : 'latest',
      )
      const accounts = path.join(place, 'tables/accounts.enc')
      const projects = path.join(place, 'tables/projects.enc')
      const damages: Array<() => void> = [
        (): void => rmSync(accounts),
        (): void => writeFileSync(path.join(place, 'tables/other.enc'), 'x'),
        (): void => {
          const bytes = readFileSync(accounts)
          bytes[30] = bytes[30]! ^ 1
          writeFileSync(accounts, bytes)
        },
        (): void => {
          const bytes = readFileSync(accounts)
          renameSync(projects, accounts)
          writeFileSync(projects, bytes)
        },
      ]
      for (const damage of damages) {
        await rig.write(layout, NOON, 'latest')
        damage()
        rig.branch.commit({ at: NOON })
        await rig.refuses(
          /^Error: The backup's files do not match its manifest$/,
        )
      }
      await rig.write(layout, NOON, 'latest')
      rig.branch.commit({ at: NOON })
      await rig.refuses(wrongKey, undefined, randomBytes(32))
      await rig.restore()
      // Files beside the backup's, as someone else's commit adds, are not of it.
      for (const name of ['README.md', '.github/CODEOWNERS'])
        rig.branch.write(name, 'x')
      rig.branch.commit({ at: NOON, email: 'someone@example.com' })
      await rig.restore()
    }
    // A whole file beside a good directory is the later one's.
    const rig = new Rig()
    await rig.write('split', NOON, 'latest')
    await rig.write('whole', NOON, 'latest')
    const whole = path.join(rig.branch.work, 'latest.enc')
    const good = readFileSync(whole)
    for (const [bytes, message] of [
      [Buffer.from('damaged'), /^Error: Not a Mason backup$/],
      [sealV1(randomBytes(32), open(rig.key, good)), wrongKey],
      [
        sealV1(rig.key, Buffer.from('x'.repeat(4096))),
        /^Error: file is not a database$/,
      ],
    ] as const) {
      writeFileSync(whole, bytes)
      rig.branch.commit({ at: NOON })
      await rig.refuses(message)
    }
  })

  it('U13.30h the first backup after a dated restore goes on top of the head, and every earlier commit stays', async () => {
    const rig = new Rig()
    const first = await rig.backup(NOON - DAY, 'first')
    const second = await rig.backup(NOON, 'second')
    await rig.restore('2026-10-04')
    const { database, backups } = rig.start()
    assert.equal(runsOf(database.db).at(-1).commit_sha, first)
    const pushed = await backups.backup()
    assert.equal(pushed.backedUp, true, JSON.stringify(pushed))
    assert.deepEqual(
      git(rig.branch.bare, 'rev-list', rig.branch.branch).trim().split('\n'),
      [pushed.lastSuccess!.commit, second, first],
    )
    assert.equal((await rig.restoredEmail())[1], 'first')
    assert.equal((await rig.restoredEmail('2026-10-05'))[1], 'second')
  })
})

describe('Backups on a running master', function () {
  this.timeout(180_000)
  let c: Cluster
  let bare: string
  before(async () => {
    const dir = root('backup-cluster-')
    bare = path.join(dir, 'backup.git')
    git(dir, 'init', '-q', '--bare', bare)
    c = await cluster(dir)
  })
  after(async () => {
    await c?.close()
  })

  it('U13.8/U13.11 the backup settings API shows the key to administrators only and records each confirmation', async () => {
    const master = c.master.master!
    const manager = master.keys.create(localOperator, {
      role: 'manager',
    }).token
    const paul = master.people
      .list(localOperator)
      .find((p) => p.username === 'paul')!
    const admin = master.keys.create(
      { role: 'admin', accountId: paul.id, label: `account:${paul.id}` },
      { role: 'admin' },
    ).token
    const saved = await c.api(
      'PUT',
      '/api/v2/settings/backup',
      { repository: bare, branch: 'e2e' },
      admin,
    )
    assert.equal(saved.status, 200, saved.text)
    assert.match(saved.json.backupKey, /^mason-backup-key-v1:/)
    assert.equal(saved.json.keyConfirmed, false)
    assert.match(saved.json.deployKey, /^ssh-ed25519 /)
    const seen = await c.api(
      'GET',
      '/api/v2/settings/backup',
      undefined,
      manager,
    )
    assert.equal(seen.json.backupKey, undefined)
    assert.match(seen.json.deployKey, /^ssh-ed25519 /)
    assert.equal(
      (await c.api('POST', '/api/v2/settings/backup/confirm', {}, manager))
        .status,
      403,
    )
    // A key the local operator made has no account behind it.
    const operator = master.keys.create(localOperator, { role: 'admin' }).token
    assert.equal(
      (await c.api('POST', '/api/v2/settings/backup/confirm', {}, operator))
        .status,
      400,
    )
    assert.deepEqual(
      (await c.api('POST', '/api/v2/settings/backup/confirm', {}, admin)).json,
      { keyConfirmed: true },
    )
    assert.equal(
      (await c.api('GET', '/api/v2/settings/backup', undefined, admin)).json
        .keyConfirmed,
      true,
    )
    // The key never enters the database, so never a backup or the change log.
    const key = master.backups.keyText()
    const dump = master.database.db
      .prepare('SELECT group_concat(value) v FROM settings')
      .get() as { v: string }
    assert(!dump.v.includes(key.split(':')[1]!))
    // Backups run from the API and the control socket.
    const run = await c.api('POST', '/api/v2/backups', {}, manager)
    assert.equal(run.json.backedUp, true, run.text)
    const status = (await controlRequest(c.master.dir, 'backup')) as Backup
    assert.equal(status.backedUp, true)
    assert.match(status.lastSuccess!.commit, /^[0-9a-f]{40}$/)
    assert.equal(
      (await c.api('GET', '/api/v2/backups', undefined, manager)).json.backedUp,
      true,
    )
    assert.deepEqual(
      master.notices().filter((line) => /backed up/.test(line)),
      [],
    )
    await master.backupTick()
    // Restore with `mason setup --restore` into a stopped, unconfigured data directory.
    writeFileSync(path.join(c.root, 'backup.key'), key + '\n', { mode: 0o600 })
    const restored = path.join(c.root, 'restored')
    const cli = io()
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--restore',
          '--repository',
          bare,
          '--branch',
          'e2e',
          '--key-file',
          path.join(c.root, 'backup.key'),
          '--data',
          restored,
        ],
        cli,
      ),
      0,
      cli.lines.join('\n'),
    )
    assert.match(
      cli.lines.join('\n'),
      /Restored from \S+Z \([0-9a-f]{8}\): \d+ accounts/,
    )
    const db = new MasterDatabase(
      new DatabaseSync(path.join(restored, 'master.sqlite')),
    )
    assert.equal(db.configured(), true)
    assert(db.db.prepare("SELECT 1 FROM settings WHERE area='backup'").get())
    db.db.close()
    // A configured master is not restored over, nor a running one.
    const again = io()
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--restore',
          '--repository',
          bare,
          '--branch',
          'e2e',
          '--key-file',
          path.join(c.root, 'backup.key'),
          '--data',
          restored,
        ],
        again,
      ),
      1,
    )
    assert.match(again.lines.join('\n'), /already set up/)
    const running = io()
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--restore',
          '--repository',
          bare,
          '--key-file',
          path.join(c.root, 'backup.key'),
          '--data',
          c.master.dir,
        ],
        running,
      ),
      1,
    )
    assert.match(running.lines.join('\n'), /Stop the master/)
  })

  it('U13.17 mason backup after an unchanged run reports the last push, and after a failed remote check says why', async () => {
    const master = c.master.master!
    const last = (): Json => ({
      ...master.database.db
        .prepare(
          'SELECT status,commit_sha FROM backup_runs ORDER BY id DESC LIMIT 1',
        )
        .get(),
    })
    const out = (await controlRequest(c.master.dir, 'backup')) as Backup
    assert.equal(out.backedUp, true)
    assert.equal(last().status, 'unchanged')
    const pushed = master.backups.status().lastSuccess!.commit
    assert.equal(last().commit_sha, pushed)
    assert.equal(out.lastSuccess!.commit, pushed)
    // The repository is gone: the remote check fails, and says why.
    renameSync(bare, `${bare}.away`)
    try {
      const failed = (await controlRequest(c.master.dir, 'backup')) as Backup
      assert.equal(failed.backedUp, false)
      assert.equal(last().status, 'failed')
      assert.match(
        failed.lastFailure!.error,
        /^The deploy key was refused \(.*does not appear to be a git repository/,
      )
      assert.match(
        master.notices().join('\n'),
        /The last backup failed: The deploy key was refused/,
      )
    } finally {
      renameSync(`${bare}.away`, bare)
    }
    const again = (await controlRequest(c.master.dir, 'backup')) as Backup
    assert.equal(again.backedUp, true)
    assert.equal(last().status, 'unchanged')
    assert.equal(again.lastSuccess!.commit, pushed)
  })

  it('U13.15 the running master offers the GitHub fallback only once a GitHub connection is saved', async () => {
    const master = c.master.master!
    const { hasGitHub } = (
      master.backups as unknown as { options: { hasGitHub: () => boolean } }
    ).options
    assert.equal(hasGitHub(), false)
    // Stored as the settings API stores a checked connection.
    master.database.db
      .prepare(
        "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('github',?,0,'test')",
      )
      .run(JSON.stringify({ kind: 'token', token: 'ghp_fixture' }))
    assert.equal(hasGitHub(), true)
    master.database.db.prepare("DELETE FROM settings WHERE area='github'").run()
  })

  it('U13.9 restores through the first-run page, which takes effect on the next start', async () => {
    const data = path.join(c.root, 'web-restore')
    let restarted = 0
    const options = {
      role: 'master' as const,
      data,
      port: 0,
      listen: '127.0.0.1',
      heartbeatMs: 0,
      onRestore: (): void => {
        restarted++
      },
    }
    const lines: string[] = []
    const node = await startNode(options, (line) => lines.push(line))
    const code = readFileSync(path.join(data, 'setup-code'), 'utf8').trim()
    const post = async (body: unknown): Promise<Response> =>
      await fetch(
        node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') +
          '/api/setup/restore',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          // @ts-expect-error undici's dispatcher option
          dispatcher: (await import('../node/pinnedFetch.js')).pinnedAgent(
            node.web!.certificate!.pin,
          ),
        },
      )
    const key = c.master.master!.backups.keyText()
    try {
      const input = { code, repository: bare, branch: 'e2e', key }
      const refused = await post({ ...input, date: '2026-02-31' })
      assert.equal(refused.status, 400)
      assert.match(((await refused.json()) as Json).error, /The date is/)
      const done = await post({ ...input, date: iso(Date.now()) })
      assert.equal(done.status, 202, await done.clone().text())
      assert.equal(((await done.json()) as Json).restart, true)
      assert(
        lines.some((line) =>
          /^Restored the master from \S+Z \([0-9a-f]{8}\); it restarts/.test(
            line,
          ),
        ),
        lines.join('\n'),
      )
      assert.equal(restarted, 1)
      assert(existsSync(path.join(data, PENDING_RESTORE)))
    } finally {
      await node.close()
    }
    const next = await startNode(options, () => undefined)
    try {
      assert.equal(next.master!.configured(), true)
      assert(!existsSync(path.join(data, PENDING_RESTORE)))
    } finally {
      await next.close()
    }
  })

  it('U13.19 a PUT of the Backups page’s body keeps the stored debounceSeconds', async () => {
    const setting = (): Json => c.master.master!.settings.value('backup')
    const branch = setting().branch as string
    const set = await c.api('PUT', '/api/v2/settings/backup', {
      repository: bare,
      branch,
      debounceSeconds: 30,
    })
    assert.equal(set.status, 200, set.text)
    assert.equal(setting().debounceSeconds, 30)
    const refused = await c.api('PUT', '/api/v2/settings/backup', {
      repository: bare,
      branch,
      debounceSeconds: 4000,
    })
    assert.equal(refused.status, 400, refused.text)
    // The Backups page sends only the repository and the branch.
    const page = await c.api('PUT', '/api/v2/settings/backup', {
      repository: bare,
      branch,
    })
    assert.equal(page.status, 200, page.text)
    assert.equal(setting().debounceSeconds, 30)
  })

  /** Restores a branch's newest backup, or the one `more` asks for, into a data directory, as an administrator does. */
  const setupRestore = async (
    cluster: Cluster,
    repository: string,
    branch: string,
    key: string,
    data: string,
    ...more: string[]
  ): Promise<string> => {
    const keyFile = path.join(cluster.root, `${branch}.key`)
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 })
    const cli = io()
    const args = [
      'setup',
      '--restore',
      '--repository',
      repository,
      '--branch',
      branch,
      '--key-file',
      keyFile,
      '--data',
      data,
      ...more,
    ]
    assert.equal(await nodeMain(args, cli), 0, cli.lines.join('\n'))
    proofLog(`mason ${args.join(' ')}`, cli.lines.join('\n'))
    return cli.lines.join('\n')
  }
  /** The files that the branch's newest commit changed. */
  const lastChanged = (branch: string): string[] =>
    changedBy(bare, branch).map((line) => line.slice(2))

  it('U13.27k a restored master keeps the machines and leases of a VM host that has yet to link', async () => {
    const dir = root('backup-vmhost-')
    const vms = await cluster(dir, { workers: [{ name: 'w' }] })
    let restored: Awaited<ReturnType<typeof startNode>> | undefined
    try {
      const master = vms.master.master!
      const db = master.database.db
      const VMH = 'mldsa65:vmhost'
      const account = `host:${VMH}`
      const vm = (id: string, vmid: number, wanIps: string[] = []): object => ({
        name: `mason-m0-${id}`,
        os: 'linux',
        cpus: 1,
        memoryMb: 1024,
        running: true,
        mason: true,
        vmid,
        wanIps,
      })
      const MAKING = vm('tm-making', 201)
      const GONE = vm('tm-gone', 202, ['198.51.100.135'])
      const ADDED = vm('tm-added', 203)
      const facts = (change: object): Json => ({
        backend: 'proxmox',
        pveVersion: '9.1.1',
        node: 'vmh4',
        cluster: 'dclab',
        arch: 'x64',
        setUp: true,
        storage: 'local',
        bridge: 'vmnet',
        storages: [],
        bridges: ['vmbr0', 'vmnet'],
        cores: 16,
        freeCores: 16,
        maxCpus: 8,
        memoryGb: 128,
        subscribableGb: 100,
        freeMemoryGb: 100,
        keptGb: 28,
        zfsCacheGb: 0,
        diskGb: 900,
        freeDiskGb: 600,
        vms: [MAKING, GONE],
        images: [],
        distros: [],
        wan: {
          bridge: 'vmbr0',
          cidr: '198.51.100.143/26',
          gateway: '198.51.100.129',
          addresses: [{ ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' }],
        },
        ...change,
      })
      const base = master.scheduler.inventoryOf(vms.fingerprint('w'))!
      const report = (to: Cluster['master'], change: object = {}): void => {
        to.master!.scheduler.storeInventory(VMH, {
          ...base,
          vmHost: facts(change),
        })
      }
      // The node never answers, before the backup or after the restore.
      db.prepare(
        "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at) VALUES(?,'pk','ch','worker','127.0.0.1',1,'vmh4',0)",
      ).run(VMH)
      report(vms.master)
      const machine = db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,host_key,machine_key,state,created_at,expires_at)
         VALUES(?,'key:k1','test','[]','{}','ubuntu','24.04','x64','proxmox',?,'local-vmh4','1c-1g-10d',1,1,10,0,'{}','inbound',?,?,'h','m',?,?,?)`,
      )
      for (const [id, state] of [
        ['tm-making', 'creating'],
        ['tm-gone', 'destroyed'],
      ] as const)
        machine.run(
          id,
          account,
          `mason-m0-${id}`,
          `vm:mason-m0-${id}`,
          state,
          Date.now(),
          Date.now() + DAY,
        )
      db.prepare(
        "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES(?,'198.51.100.135','test','tm-gone',1)",
      ).run(VMH)

      const saved = await vms.api('PUT', '/api/v2/settings/backup', {
        repository: bare,
        branch: 'vmhost',
      })
      assert.equal(saved.status, 200, saved.text)
      assert.equal((await master.backups.backup()).backedUp, true)
      const last = (): unknown =>
        db
          .prepare('SELECT status FROM backup_runs ORDER BY id DESC LIMIT 1')
          .get()!.status
      // A quiet master: nothing but the reports changes between the backups.
      report(vms.master, { freeDiskGb: 1, freeMemoryGb: 1, freeCores: 1 })
      await master.backups.backup()
      assert.equal(last(), 'unchanged')
      report(vms.master, { vms: [MAKING, GONE, ADDED] })
      await master.backups.backup()
      assert.equal(last(), 'succeeded')
      assert.deepEqual(lastChanged('vmhost'), [
        'manifest.enc',
        'tables/worker_inventory.enc',
      ])

      const key = master.backups.keyText()
      await vms.stopWorker('w')
      await vms.master.close()
      const data = path.join(dir, 'restored')
      await setupRestore(vms, bare, 'vmhost', key, data)
      restored = await startNode(
        { role: 'master', data, port: 0, listen: '127.0.0.1', heartbeatMs: 0 },
        () => undefined,
      )
      const back = restored.master!
      assert.deepEqual(
        back.registry.list().filter((node) => node.connected),
        [],
      )
      const row = (id: string): Json => ({
        ...back.database.db
          .prepare('SELECT state,reason FROM test_machines WHERE id=?')
          .get(id),
      })
      const open = (): number =>
        Number(
          back.database.db
            .prepare(
              'SELECT COUNT(*) n FROM host_address_leases WHERE released_at IS NULL',
            )
            .get()!.n,
        )
      assert.equal(back.hostAddresses.reconcile(), 0)
      assert.equal(open(), 1)
      // Its provider was found: a missing one destroys the machine at once.
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.deepEqual(row('tm-making'), { state: 'creating', reason: null })
      assert.deepEqual(
        back.vmHosts.named(VMH)!.facts.vms!.map((entry) => entry.name),
        ['mason-m0-tm-making', 'mason-m0-tm-gone', 'mason-m0-tm-added'],
      )
      report(restored, { vms: [MAKING, ADDED] })
      assert.equal(back.hostAddresses.reconcile(), 1)
      assert.equal(open(), 0)
    } finally {
      await restored?.close()
      await vms.close()
    }
  })

  it('U13.28 a running master backs up what an edit changed, is restored into an emptied directory, and goes on with its host and worker', async () => {
    const dir = root('backup-e1-')
    const e1 = await cluster(dir, { workers: [{ name: 'w', type: 'linux' }] })
    try {
      const host = await e1.startHost('web')
      const repo = e1.repo('fixtures/backed-up')
      const source = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: 'linux', run: build })
}
export async function build(ctx: Stage) {
  return { node: ctx.node.name }
}
`.trim()
      const commit = repo.commit({ 'Masonfile.ts': source })
      e1.master.master!.saveProject(
        { role: 'admin', label: 'test' },
        'backed-up',
        {
          repository: repo.url,
          format: 'pipeline',
          rules: [{ pattern: 'master', mode: 'request' }],
          apps: [
            {
              bundleId: 'app.example.backed-up',
              name: 'Backed up',
              platforms: ['ios'],
            },
          ],
        },
      )
      const created = await e1.api('POST', '/api/v2/runs', {
        project: 'backed-up',
        branch: 'master',
      })
      assert.equal(created.status, 202, created.text)
      const run = await e1.until(
        () => {
          const found = e1.master.master!.run(created.json.id) as Json
          return (
            ['succeeded', 'failed', 'cancelled'].includes(found?.status) &&
            found
          )
        },
        90_000,
        'the run',
      )
      assert.equal(run.status, 'succeeded', JSON.stringify(run))

      const post = async (): Promise<Json> => {
        const answer = await e1.api('POST', '/api/v2/backups', {})
        assert.equal(answer.json.backedUp, true, answer.text)
        proofLog('POST /api/v2/backups', answer.text)
        return answer.json
      }
      const saved = await e1.api('PUT', '/api/v2/settings/backup', {
        repository: bare,
        branch: 'e1',
      })
      assert.equal(saved.status, 200, saved.text)
      await post()
      const edit = await e1.api('PUT', '/api/v2/settings/buildNumbers', {
        countBase: 4321,
      })
      assert.equal(edit.status, 200, edit.text)
      proofLog(
        'PUT /api/v2/settings/buildNumbers {"countBase":4321}',
        edit.text,
      )
      await post()
      proofLog(
        'git show --stat e1',
        git(bare, 'show', '--stat', '--format=%s', 'e1'),
      )
      assert.deepEqual(lastChanged('e1'), [
        'manifest.enc',
        'tables/audit.enc',
        'tables/settings.enc',
      ])

      const key = e1.master.master!.backups.keyText()
      const data = e1.master.dir
      const revision = (): number => host.status().sync!.revision
      const old = revision()
      await e1.master.close()
      rmSync(data, { recursive: true })
      assert.match(
        await setupRestore(e1, bare, 'e1', key, data),
        /^Restored from \S+Z \([0-9a-f]{8}\): \d+ accounts/,
      )
      await e1.restartMaster()
      const master = e1.master.master!
      const db = master.database.db
      const mesh = await e1.api('GET', '/api/v2/mesh')
      assert.equal(mesh.json.state, 'ready', mesh.text)
      proofLog(
        'GET /api/v2/mesh',
        JSON.stringify({ state: mesh.json.state, ca: mesh.json.ca }),
      )
      assert.deepEqual(
        master.notices().filter((line) => /back(ed)? ?up/i.test(line)),
        [],
      )
      assert.equal(
        (master.settings.value('buildNumbers') as Json).countBase,
        4321,
      )
      const count = (table: string): number =>
        Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n)
      assert.equal(count('masonfiles'), 0)
      const route = `/api/v2/projects/backed-up/masonfile?commit=${commit}`
      const masonfile = await e1.api('GET', route)
      assert.deepEqual(masonfile.json, {
        commit,
        file: 'Masonfile.ts',
        text: source,
      })
      proofLog(`GET ${route}`, masonfile.text)
      // The worker linked again, and reported itself.
      await e1.until(
        () => count('worker_inventory') === 1,
        20_000,
        'the inventory',
      )
      const restore = Number(
        db
          .prepare("SELECT revision FROM change_log WHERE entity='restore'")
          .get()!.revision,
      )
      assert(restore > old)
      await e1.until(
        () => host.status().sync!.online && revision() >= restore,
        30_000,
        "the host's sync",
      )
      const synced = revision()
      master.saveProject({ role: 'admin', label: 'test' }, 'after-restore', {
        repository: repo.url,
        format: 'pipeline',
        rules: [{ pattern: 'master', mode: 'request' }],
        apps: [
          {
            bundleId: 'app.example.after',
            name: 'After',
            platforms: ['ios'],
          },
        ],
      })
      await e1.until(() => revision() > synced, 30_000, 'a new change')
      proofLog(
        "the host's cache revision: before the restore, after its sync, after a new change",
        `${old}\n${synced} (the restore row's is ${restore})\n${revision()}`,
      )
      const before = git(bare, 'rev-parse', 'e1')
      const again = (await controlRequest(data, 'backup')) as Backup
      assert.equal(again.backedUp, true, again.lastFailure?.error)
      proofLog('mason backup', JSON.stringify(again))
      assert.notEqual(git(bare, 'rev-parse', 'e1'), before)
    } finally {
      await e1.close()
    }
  })

  it('U13.33 a running master’s backups are one history of small commits; it is restored to an earlier time and goes on', async () => {
    const dir = root('backup-in-place-')
    const e = await cluster(dir)
    try {
      const saved = await e.api('PUT', '/api/v2/settings/backup', {
        repository: bare,
        branch: 'in-place',
      })
      assert.equal(saved.status, 200, saved.text)
      const post = async (): Promise<string> => {
        const answer = await e.api('POST', '/api/v2/backups', {})
        assert.equal(answer.json.backedUp, true, answer.text)
        proofLog('POST /api/v2/backups', answer.text)
        return answer.json.lastSuccess.commit
      }
      const set = async (countBase: number): Promise<void> => {
        const answer = await e.api('PUT', '/api/v2/settings/buildNumbers', {
          countBase,
        })
        assert.equal(answer.status, 200, answer.text)
        proofLog(
          `PUT /api/v2/settings/buildNumbers {"countBase":${countBase}}`,
          answer.text,
        )
        // A commit's time is to the second.
        await new Promise((resolve) => setTimeout(resolve, 1100))
      }
      const commits = [await post()]
      for (const countBase of [4321, 8642]) {
        await set(countBase)
        commits.unshift(await post())
      }
      const log = (): void =>
        proofLog(
          'git log --stat in-place',
          git(bare, 'log', '--stat', '--format=%h %cI %s', 'in-place'),
        )
      log()
      const line = (): string[][] => lineage(bare, 'in-place')
      const [third, second, first] = commits as [string, string, string]
      assert.deepEqual(line(), [[third, second], [second, first], [first]])
      assert.deepEqual(rootNames(bare, 'in-place'), IN_PLACE)
      for (const commit of [second, third])
        assert.deepEqual(changedBy(bare, commit), [
          'M manifest.enc',
          'M tables/audit.enc',
          'M tables/settings.enc',
        ])

      const key = e.master.master!.backups.keyText()
      const data = e.master.dir
      const time = iso(
        Number(git(bare, 'log', '-1', '--format=%ct', second)) * 1000,
      )
      await e.master.close()
      rmSync(data, { recursive: true })
      const restored = await setupRestore(
        e,
        bare,
        'in-place',
        key,
        data,
        '--date',
        time,
      )
      assert(
        restored.startsWith(`Restored from ${time} (${second.slice(0, 8)}): `),
        restored,
      )
      await e.restartMaster()
      const setting = await e.api('GET', '/api/v2/settings/buildNumbers')
      proofLog('GET /api/v2/settings/buildNumbers', setting.text)
      assert.equal(setting.json.countBase, 4321, setting.text)
      const fourth = await post()
      log()
      assert.deepEqual(line(), [
        [fourth, third],
        [third, second],
        [second, first],
        [first],
      ])
    } finally {
      await e.close()
    }
  })
})
