import { execFile } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { privateDirectory } from '../config.js'
import { DEBOUNCE_SECONDS } from '../shared/api/backups.js'
import {
  assembleParts,
  BadBackup,
  decodeManifest,
  encodeManifest,
  filesDigest,
  integrityError,
  isBadBackup,
  MANIFEST_FILE,
  runDigest,
  SCHEMA_PART,
  splitSnapshot,
  type BackupPart,
} from './backupParts.js'
import { restoreIdentity } from './identity.js'
import type { MasterDatabase } from './database.js'
import { generateSshKey, githubRepositoryName, gitReason } from './github.js'
import { MASTER_SCHEMA } from './schema.js'
import type { SettingsArea, SettingValue } from './settings.js'

const run = promisify(execFile)
/** The first bytes of a sealed file, before its version's digit. */
const MAGIC = 'MASONBK'
/** What GCM authenticates beside the file: a file opens only as its own version. */
const aad = (version: string): Buffer => Buffer.from(`mason-backup-v${version}`)
const KEY_PREFIX = 'mason-backup-key-v1:'
const DAY = 24 * 60 * 60 * 1000
/** Daily snapshots older than this are deleted in the next commit. */
export const DAILY_DAYS = 30
const WEEK = 7 * DAY
/** Minutes before each retry of a failed backup in a row; the last repeats. */
export const RETRY_MINUTES: readonly number[] = [1, 2, 4, 8, 16, 30]

/** Records `backup_due_at`, replacing what is stored. */
const REPLACE_DUE =
  "INSERT INTO meta(key,value) VALUES('backup_due_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
/**
 * Records `backup_due_at` unless an earlier time is stored: an edit made
 * while a backup runs, or while the master is stopped, is due no later than
 * now, whatever debounce or retry was stored before it.
 */
export const EARLIER_DUE =
  "INSERT INTO meta(key,value) VALUES('backup_due_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(excluded.value AS INTEGER) < CAST(meta.value AS INTEGER)"
/**
 * Records a deploy key and its repository, as `untriedPairing` writes them,
 * in `backup_untried_key` until a backup succeeds with that setting: the key
 * cannot be on the repository yet.
 */
const UNTRIED_KEY =
  "INSERT INTO meta(key,value) VALUES('backup_untried_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
/**
 * A setting's deploy key with the repository it backs up to: GitHub takes a
 * deploy key on one repository only, so a key kept for a new repository is
 * as untried as a new key.
 */
function untriedPairing(setting: BackupSetting): string | undefined {
  return setting.deployKey == null
    ? undefined
    : `${setting.deployKey.publicKey}\n${setting.repository}`
}

/** How backups are scheduled: `setTimeout` by default; tests drive it with the master's fake clock. */
export interface BackupTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}
const realTimers: BackupTimers = {
  set: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref()
    return timer
  },
  clear: (handle) => {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

/** The `backup` setting: where snapshots go and the deploy key that pushes them. */
export interface BackupSetting extends SettingValue {
  repository: string
  branch: string
  /** `deployKey`: the master's generated SSH key; `github`: its GitHub connection. */
  auth: 'deployKey' | 'github'
  deployKey?: { privateKey: string; publicKey: string }
  /** Seconds after the previous backup that a change backs up; `DEBOUNCE_SECONDS` while unset. */
  debounceSeconds?: number
}

/** A git URL: SSH, HTTPS or (for tests) a local path or `file://`. */
function asRepository(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 500 ||
    /[\s\0]/.test(value) ||
    value.startsWith('-') ||
    !(
      /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(value) ||
      /^(ssh|https):\/\/[^\s]+$/.test(value) ||
      /^file:\/\/\//.test(value) ||
      path.isAbsolute(value)
    )
  )
    throw new Error(
      'backup.repository is a git URL such as git@github.com:owner/repo.git',
    )
  return value
}
function asBranch(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) ||
    value.includes('..') ||
    value.endsWith('/') ||
    value.endsWith('.lock')
  )
    throw new Error('backup.branch is a branch name')
  return value
}

/** The `backup` settings area; the deploy key is made the first time and is write-only. */
export const backupArea: SettingsArea = {
  validate: (input, previous) => {
    const value = (input ?? {}) as Record<string, unknown>
    const stored = previous as BackupSetting | undefined
    const auth = value.auth ?? stored?.auth ?? 'deployKey'
    if (auth !== 'deployKey' && auth !== 'github')
      throw new Error('backup.auth is deployKey or github')
    // A save that leaves it out (the Backups page sends only the repository and branch) keeps it.
    const debounce = value.debounceSeconds ?? stored?.debounceSeconds
    if (
      debounce != null &&
      (typeof debounce !== 'number' ||
        !Number.isInteger(debounce) ||
        debounce < 10 ||
        debounce > 3600)
    )
      throw new Error(
        'backup.debounceSeconds is a whole number of seconds from 10 to 3600',
      )
    return {
      repository: asRepository(value.repository ?? stored?.repository),
      branch: asBranch(value.branch ?? stored?.branch ?? 'master'),
      auth,
      ...(auth === 'deployKey'
        ? { deployKey: stored?.deployKey ?? generateSshKey() }
        : {}),
      ...(debounce == null ? {} : { debounceSeconds: debounce }),
    } satisfies BackupSetting
  },
  secrets: [],
  redact: (value) => {
    const setting = value as BackupSetting
    const { deployKey, ...rest } = setting
    return {
      ...rest,
      ...(deployKey == null ? {} : { deployKey: deployKey.publicKey }),
    }
  },
}

/** Compresses a file and encrypts it under the backup key: magic, nonce, ciphertext, tag. */
export function seal(key: Buffer, plain: Buffer): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(aad('2'))
  const packed = gzipSync(plain)
  const body = Buffer.concat([cipher.update(packed), cipher.final()])
  packed.fill(0)
  return Buffer.concat([
    Buffer.from(`${MAGIC}2`),
    nonce,
    body,
    cipher.getAuthTag(),
  ])
}
/**
 * Opens a sealed file, or one of version 1, which is not compressed; a wrong
 * key or a changed byte fails authentication.
 */
export function open(key: Buffer, sealed: Buffer): Buffer {
  const magic = sealed.toString('latin1', 0, 8)
  if (sealed.length < 36 || !magic.startsWith(MAGIC))
    throw new BadBackup('Not a Mason backup')
  const version = magic.slice(MAGIC.length)
  if (version !== '1' && version !== '2')
    throw new Error('The backup is from a newer Mason version')
  const nonce = sealed.subarray(8, 20)
  const tag = sealed.subarray(sealed.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(aad(version))
  decipher.setAuthTag(tag)
  // GCM's last block is empty: `final` only authenticates.
  const plain = decipher.update(sealed.subarray(20, sealed.length - 16))
  try {
    decipher.final()
  } catch {
    plain.fill(0)
    throw new BadBackup('The backup key does not open this backup')
  }
  if (version === '1') return plain
  try {
    return gunzipSync(plain)
  } finally {
    plain.fill(0)
  }
}

/** Reads a backup key as an administrator stores it. */
export function parseBackupKey(text: string): Buffer {
  const value = text.trim()
  const raw = value.startsWith(KEY_PREFIX) ? value.slice(KEY_PREFIX.length) : ''
  const key = Buffer.from(raw, 'base64url')
  if (key.length !== 32 || key.toString('base64url') !== raw)
    throw new Error('That is not a Mason backup key')
  return key
}
export const formatBackupKey = (key: Buffer): string =>
  KEY_PREFIX + key.toString('base64url')

/** A day's backup in `daily/`: a directory of parts, or one file with the whole database. */
const DAILY = /^daily\/(\d{4}-\d{2}-\d{2})(?:\.enc)?$/
/** At most this many files or index entries are named in one git command. */
const GIT_BATCH = 200
function batches<T>(list: readonly T[]): T[][] {
  const out: T[][] = []
  for (let at = 0; at < list.length; at += GIT_BATCH)
    out.push(list.slice(at, at + GIT_BATCH))
  return out
}
/** Commits of the backup branch each backup fetches, without their files. */
export const CLONE_DEPTH = 5

const dayOf = (time: number): string =>
  new Date(time).toISOString().slice(0, 10)
const monthOf = (time: number): string =>
  new Date(time).toISOString().slice(0, 7)

/** Git with the repository's credentials. */
type Git = (
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<string>
/** A git run its timeout killed; execFile's own error names only the command. */
class GitTimedOut extends Error {
  override name = 'GitTimedOut'
}
const gitVerb = (args: string[]): string =>
  args.find((arg) => /^[a-z][a-z-]*$/.test(arg)) ?? ''
/**
 * Minutes a git run may take. A transfer grows with the backups (a new
 * backup repository fetches the month's history, and a restore's `read-tree`
 * and `checkout` fetch the files they write), and its stalls are caught
 * by ssh keep-alives and the HTTP low-speed limit, so it gets an hour; the
 * rest are local and get ten minutes. Either way a run that hangs cannot
 * hold the backup queue, and every secret change in it, for good.
 */
export const gitMinutes = (args: string[]): number =>
  ['fetch', 'push', 'clone', 'ls-remote', 'read-tree', 'checkout'].includes(
    gitVerb(args),
  )
    ? 60
    : 10
/** `git`, with a run its timeout killed reported as timed out. */
const timed =
  (git: Git): Git =>
  async (args, options) => {
    try {
      return await git(args, options)
    } catch (error) {
      if ((error as { killed?: unknown }).killed !== true) throw error
      throw new GitTimedOut(
        `git ${gitVerb(args)} timed out after ${gitMinutes(args)} minutes`,
      )
    }
  }
const realGit: Git = async (args, options) =>
  (
    await run('git', args, {
      cwd: options.cwd,
      env: options.env,
      maxBuffer: 16 * 1024 * 1024,
      timeout: gitMinutes(args) * 60 * 1000,
      killSignal: 'SIGKILL',
    })
  ).stdout

export interface BackupStatus {
  configured: boolean
  /** Whether the latest backup pushed, or found nothing changed since the last push. */
  backedUp: boolean
  /** The last push; `auth` is what pushed it: the deploy key or the GitHub connection. */
  lastSuccess?: {
    at: number
    commit: string
    kind: string
    auth?: 'deployKey' | 'github'
  }
  /**
   * The newest backup that found the contents unchanged since the last push,
   * and the branch's head it saw then; only when newer than `lastSuccess`.
   */
  lastUnchanged?: { at: number; commit: string }
  /** When the next scheduled backup runs, while one is scheduled. */
  nextAt?: number
  lastFailure?: { at: number; error: string }
}

/** What git said when it failed: its error's message and its standard error. */
const gitText = (error: unknown): string =>
  `${(error as Error)?.message ?? ''}\n${String((error as { stderr?: unknown })?.stderr ?? '')}`

const iso = (time: number): string => new Date(time).toISOString()

/** A change a backup carries: applied to the snapshot copy before it is sealed. */
export type BackupMutation = (db: DatabaseSync) => void

/** Whether git says that the remote could not be reached, or was lost. */
const unreached = (text: string): boolean =>
  /Could not resolve host|Connection timed out|Operation timed out|Network is unreachable|Connection refused|No route to host|Connection reset|Connection closed by|closed by remote host|Connection to \S+ closed|Broken pipe|kex_exchange_identification/i.test(
    text,
  )

/**
 * Whether the remote refused this credential, so the next one may be
 * tried, as opposed to a failure on the way there. git ends an ssh failure
 * of either kind with "Could not read from remote repository", so a host
 * that could not be reached is never taken for a refusal.
 */
function refusedByRemote(error: unknown): boolean {
  const text = gitText(error)
  if (unreached(text)) return false
  return /Permission denied|denied to|Repository not found|Could not read from remote repository|Authentication failed|returned error: 40[13]|Write access/i.test(
    text,
  )
}

/** A backup carrying a change that was not pushed; its message is git's reason. */
export class BackupFailed extends Error {}

/** A part as the branch holds it, which `backup_parts` records. */
interface PushedPart {
  path: string
  digest: string
  /** Its git blob. */
  blob: string
  /** The SHA-256 of the sealed file, which the manifest's digest covers. */
  sha256: string
}

/** What one backup pushes. */
interface BackupContents {
  key: Buffer
  /** When the backup started, which its manifest says. */
  createdAt: number
  parts: readonly BackupPart[]
  /** The parts sealed so far, which a retry of the push uses again. */
  sealed: Map<string, Buffer>
}

/** A change that failed on the snapshot copy, before anything was pushed. */
class MutationFailed extends Error {
  constructor(override readonly cause: unknown) {
    super('The change failed on the snapshot copy')
  }
}

/**
 * The encrypted backup: a `VACUUM INTO` snapshot split into parts
 * (`backupParts.ts`), each compressed and sealed with AES-256-GCM under the
 * backup key, committed under `latest/` and `daily/YYYY-MM-DD/` to the backup
 * repository. A part whose rows did not change keeps the file the branch
 * already has, so a push uploads only what changed. It is pushed from a
 * throwaway shallow clone that is deleted after the push. The first
 * backup of each month replaces the branch with one orphan commit and
 * force-pushes it, refusing when the branch holds a commit the master did
 * not write. A plain backup whose content digest matches the last push's
 * pushes nothing: it checks with `git ls-remote` that the branch still ends
 * at that push and is recorded as `unchanged`. The plaintext never stays on
 * disk and the key never leaves the data directory.
 *
 * A settings edit calls `touch()`, and the master's half-hourly `tick()`
 * does the same for everything else (runs, builds): a backup at once when
 * the previous backup is `debounceSeconds` old or more, and otherwise that
 * long after the previous one, which later edits join. A failed backup is
 * retried after `RETRY_MINUTES`.
 */
export class Backups {
  /** Every backup and every change waits here for the one before it. */
  private queue: Promise<unknown> = Promise.resolve()
  /** A plain backup queued or running, which later `backup()` calls share. */
  private shared: Promise<void> | undefined
  /** Set by `stop`: every backup from then on is refused. */
  private stopping = false
  /** The next backup on a timer: a settings edit's, or the retry of a failed one. */
  private scheduled: { handle: unknown; at: number; retry: boolean } | undefined
  /** An edit made while a backup was queued or running, after its snapshot. */
  private pending = false
  /** Backups queued or running. */
  private inFlight = 0
  /** Failed backups in a row, which set the next retry's wait. */
  private failures = 0
  /** The deploy key and repository a save has just paired (`untriedPairing`), until that save's edit. */
  private newPairing: string | undefined
  /** Called after each backup that succeeded or found nothing changed (`onSucceeded`). */
  private readonly succeeded = new Set<() => void>()
  /** The work directories and clones this process made in scratch, which start() leaves alone. */
  private readonly ownWork = new Set<string>()
  /** Whether the log already says the repository ignores the partial-clone filter. */
  private filterWarned = false
  constructor(
    private readonly options: {
      master: MasterDatabase
      /** The data directory: the backup key (and an older master's repository clone, which is removed). */
      dir: string
      /** A private scratch directory for snapshots and key files. */
      scratch: string
      setting: () => BackupSetting | undefined
      /** The master's identity in its commits. */
      fingerprint: string
      /** Git access through the GitHub connection, for `auth: 'github'` and when the deploy key is refused. */
      github?: (repository: string) => Promise<{
        url: string
        env: NodeJS.ProcessEnv
      }>
      /** Whether the master has a GitHub connection; without one a refused deploy key has no fallback. */
      hasGitHub?: () => boolean
      git?: Git
      /** Push attempts with each credential (the deploy key, then the GitHub connection) before it is given up. */
      attempts?: number
      /** The digest of the whole contents; tests replace it. */
      digest?: (file: string, key: Buffer) => string
      /** The timers scheduled backups wait on; `setTimeout` by default. */
      timers?: BackupTimers
      /** Where a scheduled backup that could not run is logged; the console by default. */
      log?: (line: string) => void
    },
  ) {}
  private get timers(): BackupTimers {
    return this.options.timers ?? realTimers
  }
  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }
  private get keyFile(): string {
    return path.join(this.options.dir, 'backup.key')
  }
  private get email(): string {
    return `master+${createHash('sha256').update(this.options.fingerprint).digest('hex').slice(0, 16)}@mason.invalid`
  }

  /** The backup key, made the first time backups are configured. */
  key(): Buffer {
    if (!existsSync(this.keyFile))
      writeFileSync(this.keyFile, formatBackupKey(randomBytes(32)) + '\n', {
        mode: 0o600,
        flag: 'wx',
      })
    return parseBackupKey(readFileSync(this.keyFile, 'utf8'))
  }
  keyText(): string {
    return formatBackupKey(this.key())
  }
  /** The digest an administrator's confirmation is recorded against. */
  keyDigest(): string {
    return createHash('sha256').update(this.key()).digest('hex')
  }

  /** Records that an administrator stored the current key. */
  confirm(accountId: number): void {
    this.db
      .prepare(
        'INSERT INTO backup_confirmations(account_id,key_digest,confirmed_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET key_digest=excluded.key_digest,confirmed_at=excluded.confirmed_at',
      )
      .run(accountId, this.keyDigest(), this.now())
  }
  /** Whether an administrator still has to confirm they stored the key. */
  needsConfirmation(accountId: number): boolean {
    if (this.options.setting() == null) return false
    const row = this.db
      .prepare('SELECT key_digest FROM backup_confirmations WHERE account_id=?')
      .get(accountId) as { key_digest: string } | undefined
    return row?.key_digest !== this.keyDigest()
  }

  status(): BackupStatus {
    const success = this.db
      .prepare(
        "SELECT id,finished_at,commit_sha,kind,auth FROM backup_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1",
      )
      .get() as
      | {
          id: number
          finished_at: number
          commit_sha: string
          kind: string
          auth: string | null
        }
      | undefined
    const unchanged = this.db
      .prepare(
        "SELECT finished_at,commit_sha FROM backup_runs WHERE status='unchanged' AND id>? ORDER BY id DESC LIMIT 1",
      )
      .get(success?.id ?? 0) as
      | { finished_at: number; commit_sha: string }
      | undefined
    const failure = this.db
      .prepare(
        "SELECT finished_at,error FROM backup_runs WHERE status='failed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { finished_at: number; error: string } | undefined
    const latest = this.db
      .prepare(
        "SELECT status FROM backup_runs WHERE status!='running' ORDER BY id DESC LIMIT 1",
      )
      .get() as { status: string } | undefined
    return {
      configured: this.options.setting() != null,
      backedUp:
        this.options.setting() != null &&
        (latest?.status === 'succeeded' || latest?.status === 'unchanged'),
      ...(success == null
        ? {}
        : {
            lastSuccess: {
              at: success.finished_at,
              commit: success.commit_sha,
              kind: success.kind,
              ...(success.auth === 'deployKey' || success.auth === 'github'
                ? { auth: success.auth }
                : {}),
            },
          }),
      ...(unchanged == null
        ? {}
        : {
            lastUnchanged: {
              at: unchanged.finished_at,
              commit: unchanged.commit_sha,
            },
          }),
      ...(this.scheduled == null ? {} : { nextAt: this.scheduled.at }),
      ...(failure == null
        ? {}
        : { lastFailure: { at: failure.finished_at, error: failure.error } }),
    }
  }

  /** The line `mason status` prints after `Backup:`; none while backups are not configured. */
  summary(): string | undefined {
    const status = this.status()
    if (!status.configured) return undefined
    const pushed =
      status.lastSuccess == null
        ? undefined
        : `last pushed ${iso(status.lastSuccess.at)} (${status.lastSuccess.commit.slice(0, 8)})`
    if (!status.backedUp && status.lastFailure != null)
      return (
        `failed ${iso(status.lastFailure.at)}: ${status.lastFailure.error}` +
        (status.nextAt == null ? '' : `; next try ${iso(status.nextAt)}`)
      )
    if (status.lastUnchanged != null)
      return `unchanged as of ${iso(status.lastUnchanged.at)}, ${pushed ?? 'never pushed'}`
    return pushed ?? 'none yet'
  }

  /** What `mason status` and the master's pages say about backups. */
  notice(): string | undefined {
    const status = this.status()
    if (status.backedUp) return undefined
    if (status.lastFailure != null && status.configured)
      return `The last backup failed: ${status.lastFailure.error}`
    return 'This master is not backed up'
  }

  /**
   * The weekly reminder while the master is not backed up; returns the
   * reminder when one is due and records it.
   */
  remind(): string | undefined {
    const notice = this.notice()
    if (notice == null) return undefined
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key='backup_reminded_at'")
      .get() as { value: string } | undefined
    if (row != null && Number(row.value) > this.now() - WEEK) return undefined
    this.db
      .prepare(
        "INSERT INTO meta(key,value) VALUES('backup_reminded_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(this.now()))
    return notice
  }

  /**
   * Refuses every backup from now on, so a change still queued is refused
   * rather than pushed, and resolves once the queue is empty: the database
   * stays open until the change in progress is applied.
   */
  async stop(): Promise<void> {
    this.stopping = true
    // A scheduled backup never holds a stopping master; the next start finds backup_due_at.
    this.cancel()
    this.pending = false
    for (let tail = this.queue; ; tail = this.queue) {
      await tail
      if (tail === this.queue) return
    }
  }

  /**
   * The `backup` settings area as the master registers it: a save that
   * makes a deploy key, or keeps one for another repository, does not back
   * up at once, and the backup key is made when backups are first
   * configured.
   */
  area(): SettingsArea {
    return {
      ...backupArea,
      validate: async (input, previous, context): Promise<SettingValue> => {
        const value = (await backupArea.validate(
          input,
          previous,
          context,
        )) as BackupSetting
        const pairing = untriedPairing(value)
        const before = previous as BackupSetting | undefined
        if (
          pairing != null &&
          pairing !== (before == null ? undefined : untriedPairing(before))
        )
          this.newPairing = pairing
        return value
      },
      changed: (): void => {
        this.newPairing = undefined
        this.key()
      },
    }
  }

  /**
   * Calls `listener` after each backup run or change that succeeded or
   * found nothing changed, once its retry is cleared: never after a failed
   * one, nor once stopping. A listener that throws is logged and the others
   * still run. Returns its unsubscribe.
   */
  onSucceeded(listener: () => void): () => void {
    this.succeeded.add(listener)
    return () => {
      this.succeeded.delete(listener)
    }
  }

  /** Runs `work` once everything queued before it has finished. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work)
    this.queue = result.catch(() => undefined)
    return result
  }

  /** Takes, encrypts, commits and pushes a backup; one at a time, after any change in progress. */
  async backup(): Promise<BackupStatus> {
    if (this.shared == null) {
      this.inFlight++
      this.shared = this.exclusive(async () => {
        await this.once()
      }).finally(() => {
        this.shared = undefined
        this.inFlight--
        // An edit made after its snapshot, even one made after it was recorded.
        this.scheduling(() => {
          this.schedulePending()
        })
      })
    }
    await this.shared
    // Read after the run's end, so `nextAt` holds the edit it scheduled.
    return this.status()
  }

  /**
   * A settings edit was written: backs up at once when the previous backup
   * finished `debounceSeconds` ago or more, or that long after it otherwise.
   * An edit joins a backup already scheduled; one made while a backup is
   * queued or running is scheduled from that run's end. The backup always
   * starts on a timer, after the edit's transaction has committed, so no
   * edit waits on git. The due time is kept in `meta` `backup_due_at` for
   * a master that stops first.
   *
   * The save that makes a deploy key, or keeps it for another repository,
   * records the pair as untried, in the save's transaction: the key cannot
   * be on the repository yet, so a backup now
   * would only fail. Until a backup succeeds with it (the half-hourly one,
   * `POST /api/v2/backups`, or a change), edits do not back up, and the
   * save cancels a debounce scheduled before it, with its `backup_due_at`;
   * a retry already counting failures stays. An edit
   * made while a backup is queued or running is marked all the same: when
   * that run makes the key tried, it schedules the edit.
   */
  touch(): void {
    const setting = this.options.setting()
    if (setting == null) return
    const pairing = untriedPairing(setting)
    if (pairing != null && pairing === this.newPairing) {
      this.newPairing = undefined
      this.db.prepare(UNTRIED_KEY).run(pairing)
      // A debounce set before the save would push with the untried key;
      // the snapshot it owed waits with the other held edits. A retry
      // already counting failures stays.
      if (this.scheduled?.retry === false) {
        this.db.prepare("DELETE FROM meta WHERE key='backup_due_at'").run()
        this.cancel()
      }
      return
    }
    if (this.stopping) return
    if (this.inFlight > 0) {
      this.pending = true
      this.due(this.now(), false)
      return
    }
    if (this.scheduled != null || this.untried(setting)) return
    this.schedule(this.debouncedAt(setting), false)
  }

  /**
   * Schedules the backup a master that stopped first still owed: at its
   * `backup_due_at` (no later than one debounce from now), or at once when
   * that has passed; none while the deploy key is untried.
   */
  start(): void {
    this.dropLegacyClone()
    this.dropStaleWork()
    const setting = this.options.setting()
    if (
      this.stopping ||
      this.scheduled != null ||
      setting == null ||
      this.untried(setting)
    )
      return
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key='backup_due_at'")
      .get() as { value: string } | undefined
    if (row == null) return
    // A due time written while the clock ran ahead waits one debounce at most.
    const latest =
      this.now() + (setting.debounceSeconds ?? DEBOUNCE_SECONDS) * 1000
    const due = Number(row.value)
    this.schedule(
      Number.isFinite(due) ? Math.min(due, latest) : this.now(),
      false,
    )
  }

  /**
   * The master's half-hourly tick: whatever changed since the last backup
   * and no edit scheduled (runs, builds, their history) backs up on the
   * same debounce as an edit, at once when the previous backup is
   * `debounceSeconds` old or more and otherwise then; a backup with nothing
   * new pushes nothing. A deploy key not yet tried is tried at once.
   */
  async tick(): Promise<void> {
    const setting = this.options.setting()
    if (setting == null || this.stopping) return
    if (this.untried(setting)) {
      await this.backup()
      return
    }
    if (this.inFlight > 0 || this.scheduled != null) return
    const at = this.debouncedAt(setting)
    if (at <= this.now()) await this.backup()
    else this.schedule(at, false)
  }

  /**
   * Whether a save paired the setting's deploy key with its repository and
   * no backup has succeeded with that pair since.
   */
  private untried(setting: BackupSetting): boolean {
    const pairing = untriedPairing(setting)
    return (
      pairing != null &&
      this.db
        .prepare(
          "SELECT 1 FROM meta WHERE key='backup_untried_key' AND value=?",
        )
        .get(pairing) != null
    )
  }

  /** When an edit made now backs up: `debounceSeconds` after the previous backup, or now. */
  private debouncedAt(setting: BackupSetting): number {
    const wait = (setting.debounceSeconds ?? DEBOUNCE_SECONDS) * 1000
    const previous = this.db
      .prepare(
        "SELECT finished_at FROM backup_runs WHERE status IN ('succeeded','unchanged') ORDER BY id DESC LIMIT 1",
      )
      .get() as { finished_at: number } | undefined
    const now = this.now()
    // A backup that finished in the future (the clock stepped back) counts as now.
    const last = Math.min(previous?.finished_at ?? -Infinity, now)
    return now - last >= wait ? now : last + wait
  }

  /**
   * Records when the next backup is due; with `replace` false the earlier of
   * the stored time and `at` stays, so an edit is never left behind a later
   * debounce or retry.
   */
  private due(at: number, replace: boolean): void {
    this.db.prepare(replace ? REPLACE_DUE : EARLIER_DUE).run(String(at))
  }

  /**
   * Puts the next backup on a timer at `at`, replacing the one scheduled.
   * `backup_due_at` is written first: for an edit, a write that throws
   * leaves the scheduled timer as it was. A retry's timer is set even so,
   * a retry held only in memory being better than none, and the write's
   * error is thrown after it.
   */
  private schedule(at: number, retry: boolean): void {
    if (this.stopping) return
    let unwritten: { error: unknown } | undefined
    try {
      this.due(at, true)
    } catch (error) {
      if (!retry) throw error
      unwritten = { error }
    }
    this.cancel()
    const entry: { handle: unknown; at: number; retry: boolean } = {
      handle: undefined,
      at,
      retry,
    }
    this.scheduled = entry
    entry.handle = this.timers.set(
      () => {
        if (this.scheduled === entry) this.scheduled = undefined
        void this.scheduledBackup()
      },
      Math.max(0, at - this.now()),
    )
    if (unwritten != null) throw unwritten.error
  }

  private cancel(): void {
    if (this.scheduled == null) return
    this.timers.clear(this.scheduled.handle)
    this.scheduled = undefined
  }

  /** A backup a timer started; it is never an unhandled rejection. */
  private async scheduledBackup(): Promise<void> {
    try {
      await this.backup()
    } catch (error) {
      if (this.stopping) return
      ;(this.options.log ?? console.log)(
        `The scheduled backup did not run: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /**
   * After each recorded run: a failure schedules the retry; a backup that
   * finished leaves an edit made after its snapshot to `schedulePending()`
   * at the run's end, or, with nothing pending or scheduled, clears
   * `backup_due_at`: its snapshot, a plain backup's or a change's, holds
   * every edit made before it.
   */
  private settled(failed: boolean): void {
    if (this.stopping) return
    if (failed) {
      this.failures++
      // Edits made since join the retry.
      this.pending = false
      const minutes =
        RETRY_MINUTES[Math.min(this.failures, RETRY_MINUTES.length) - 1]!
      this.schedule(this.now() + minutes * 60_000, true)
      return
    }
    this.failures = 0
    if (this.scheduled?.retry === true) this.cancel()
    if (this.scheduled == null && !this.pending)
      this.db.prepare("DELETE FROM meta WHERE key='backup_due_at'").run()
    for (const listener of [...this.succeeded])
      try {
        listener()
      } catch (error) {
        ;(this.options.log ?? console.log)(
          `A backup listener failed: ${(error as Error)?.message ?? String(error)}`,
        )
      }
  }

  /**
   * Runs `work` with the queue to itself: no backup and no other change
   * starts until it settles. `push(mutate)` backs up the database with
   * `mutate` applied to the snapshot copy only, and rejects when that
   * backup is not pushed; the live database is `work`'s to change after.
   */
  async change<T>(
    work: (push: (mutate: BackupMutation) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    this.inFlight++
    try {
      return await this.exclusive(
        async () =>
          await work(async (mutate) => {
            const error = await this.once(mutate)
            if (error != null) throw new BackupFailed(gitReason(error))
          }),
      )
    } finally {
      this.inFlight--
      this.scheduling(() => {
        this.schedulePending()
      })
    }
  }

  /**
   * Schedules an edit still pending once nothing is queued or running and
   * nothing is scheduled: `backup()` and `change()` call it as each ends,
   * whether or not it recorded a run. A key still untried holds the edit
   * back, as `touch()` does.
   */
  private schedulePending(): void {
    if (
      this.stopping ||
      this.inFlight > 0 ||
      !this.pending ||
      this.scheduled != null
    )
      return
    const setting = this.options.setting()
    if (setting == null) return
    this.pending = false
    if (!this.untried(setting)) this.schedule(this.debouncedAt(setting), false)
  }

  /**
   * One backup, recorded in `backup_runs`; resolves with why it failed, if
   * it did. When the master is stopping it throws `BackupFailed`, recording
   * nothing, so a change is refused as one whose backup was not pushed. When
   * backups are not configured, or `mutate` fails on the snapshot copy, it
   * throws that error itself, recording nothing: neither is a failed backup.
   */
  private async once(mutate?: BackupMutation): Promise<Error | undefined> {
    if (this.stopping) throw new BackupFailed('the master is stopping')
    const setting = this.options.setting()
    if (setting == null) throw new Error('Backups are not configured')
    let work: string | undefined
    let id: number
    const startedAt = this.now()
    try {
      privateDirectory(this.options.scratch)
      work = mkdtempSync(path.join(this.options.scratch, 'backup-'))
      this.ownWork.add(work)
      id = Number(
        this.db
          .prepare(
            "INSERT INTO backup_runs(started_at,status) VALUES(?,'running')",
          )
          .run(startedAt).lastInsertRowid,
      )
    } catch (error) {
      // No run could be recorded (a full scratch disk, a locked database):
      // a plain backup still retries as a failed one does, and the edits it
      // would have held join the retry. Its own error is the one thrown.
      if (work != null) this.dropWork(work)
      if (mutate == null)
        this.scheduling(() => {
          this.settled(true)
        })
      throw error
    }
    if (mutate == null) {
      // Its snapshot holds every edit made so far.
      this.pending = false
      this.cancel()
    }
    let attempts = 0
    let failure: Error | undefined
    const parts: BackupPart[] = []
    let digest: string | undefined
    let unchanged = false
    try {
      const key = this.key()
      digest = await this.snapshot(work, key, parts, mutate)
      const attempt = (): void => {
        attempts++
      }
      // A plain backup of the contents the last push holds pushes nothing
      // while the branch still ends at that push; a change always pushes.
      if (mutate == null && digest != null) {
        const last = this.db
          .prepare(
            "SELECT commit_sha,content_digest FROM backup_runs WHERE status='succeeded' ORDER BY id DESC LIMIT 1",
          )
          .get() as
          | { commit_sha: string | null; content_digest: string | null }
          | undefined
        if (last?.content_digest === digest && last.commit_sha != null) {
          const seen = await this.withCredential(
            setting,
            work,
            async (access) => await this.remoteHead(setting, work, access),
            attempt,
          )
          if (seen.value === last.commit_sha) {
            this.db
              .prepare(
                "UPDATE backup_runs SET status='unchanged',finished_at=?,commit_sha=?,attempts=?,auth=?,content_digest=? WHERE id=?",
              )
              .run(this.now(), seen.value, attempts, seen.auth, digest, id)
            unchanged = true
          }
          // A deleted or replaced branch is written again.
        }
      }
      if (!unchanged) {
        const contents: BackupContents = {
          key,
          createdAt: startedAt,
          parts,
          sealed: new Map(),
        }
        // The branch's head as this master last pushed or saw it. A run
        // with no digest says nothing of who wrote the branch: a restore
        // leaves one for the backup it opened, without checking its authors.
        const known = (
          this.db
            .prepare(
              "SELECT commit_sha FROM backup_runs WHERE status IN ('succeeded','unchanged') AND commit_sha IS NOT NULL AND content_digest IS NOT NULL ORDER BY id DESC LIMIT 1",
            )
            .get() as { commit_sha: string } | undefined
        )?.commit_sha
        const pushed = await this.withCredential(
          setting,
          work,
          async (access) =>
            await this.commit(setting, access.url, access.env, contents, known),
          attempt,
        )
        this.options.master.transaction(() => {
          this.db
            .prepare(
              "UPDATE backup_runs SET status='succeeded',finished_at=?,kind=?,commit_sha=?,attempts=?,auth=?,content_digest=? WHERE id=?",
            )
            .run(
              this.now(),
              pushed.value.kind,
              pushed.value.commit,
              attempts,
              pushed.auth,
              digest ?? null,
              id,
            )
          this.recordParts(pushed.value.parts)
        })
      }
    } catch (error) {
      // The change failed on the copy: not a failed backup, so no run is kept.
      if (error instanceof MutationFailed) {
        this.db.prepare('DELETE FROM backup_runs WHERE id=?').run(id)
        throw error.cause
      }
      failure = error as Error
      this.db
        .prepare(
          "UPDATE backup_runs SET status='failed',finished_at=?,error=?,attempts=?,content_digest=? WHERE id=?",
        )
        .run(
          this.now(),
          String(failure.message).slice(0, 1000),
          Math.max(attempts, 1),
          digest ?? null,
          id,
        )
    } finally {
      for (const part of parts) part.plain.fill(0)
      this.dropWork(work)
      // Runs beyond the last hundred are not kept, but for the last push,
      // whose digest and commit the next backup compares against.
      this.db
        .prepare(
          "DELETE FROM backup_runs WHERE id <= (SELECT MAX(id) - 100 FROM backup_runs) AND id <> COALESCE((SELECT MAX(id) FROM backup_runs WHERE status='succeeded'), 0)",
        )
        .run()
    }
    this.afterRun(failure != null, setting)
    return failure
  }

  /**
   * Schedules from a recorded run's outcome, after the run is recorded: only
   * the push or the remote check decides its status, so a scheduling write
   * that throws is logged and never turns a pushed backup into a failed one.
   * A backup that succeeded with the setting's deploy key, or through the
   * GitHub connection it falls back to, makes that key tried for its
   * repository; one that ran against a repository since replaced does not.
   */
  private afterRun(failed: boolean, setting: BackupSetting): void {
    this.scheduling(() => {
      const pairing = untriedPairing(setting)
      if (!failed && pairing != null)
        this.db
          .prepare(
            "DELETE FROM meta WHERE key='backup_untried_key' AND value=?",
          )
          .run(pairing)
      this.settled(failed)
    })
  }

  /** Runs `work`, which schedules the next backup, logging a write that throws rather than failing what ran. */
  private scheduling(work: () => void): void {
    try {
      work()
    } catch (error) {
      ;(this.options.log ?? console.log)(
        `The next backup could not be scheduled: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /** The commit the backup branch ends at, or undefined when it does not exist. */
  private async remoteHead(
    setting: BackupSetting,
    work: string,
    access: { url: string; env: NodeJS.ProcessEnv },
  ): Promise<string | undefined> {
    const git = timed(this.options.git ?? realGit)
    const ref = `refs/heads/${setting.branch}`
    const listed = await git(['ls-remote', '--heads', access.url, ref], {
      cwd: work,
      env: access.env,
    })
    for (const line of listed.split('\n')) {
      const [sha, name] = line.split('\t')
      if (name?.trim() === ref && sha != null) return sha.trim()
    }
    return undefined
  }

  /**
   * Runs `work` (a push, or the remote check of an unchanged backup) with
   * the deploy key, falling back to the GitHub connection when GitHub
   * refuses the key; or with the connection alone. Each credential gets the
   * configured attempts, but a refusal, a foreign commit and a timeout are
   * not retried.
   */
  private async withCredential<T>(
    setting: BackupSetting,
    scratch: string,
    work: (access: { url: string; env: NodeJS.ProcessEnv }) => Promise<T>,
    attempt: () => void,
  ): Promise<{ value: T; auth: 'deployKey' | 'github' }> {
    const withAccess = async (access: {
      url: string
      env: NodeJS.ProcessEnv
    }): Promise<T> => {
      const tries = this.options.attempts ?? 3
      for (let tried = 1; ; tried++) {
        attempt()
        try {
          return await work(access)
        } catch (error) {
          // A refused credential is not retried: the next one is tried at once.
          // Nor is a timeout, which held the queue for its whole limit already.
          if (
            tried >= tries ||
            (error as Error).name === 'ForeignCommit' ||
            error instanceof GitTimedOut ||
            refusedByRemote(error)
          )
            throw error
        }
      }
    }
    if (setting.auth === 'github')
      return {
        value: await withAccess(await this.githubAccess(setting)),
        auth: 'github',
      }
    try {
      return {
        value: await withAccess(this.deployKeyAccess(setting, scratch)),
        auth: 'deployKey',
      }
    } catch (error) {
      if (!refusedByRemote(error)) throw error
      const first = gitReason(error)
      if (this.options.hasGitHub?.() !== true)
        throw new Error(
          `The deploy key was refused (${first}), and the master has no GitHub connection`,
        )
      if (githubRepositoryName(setting.repository) == null)
        throw new Error(
          `The deploy key was refused (${first}), and ${setting.repository} is not on GitHub`,
        )
      try {
        return {
          value: await withAccess(await this.githubAccess(setting)),
          auth: 'github',
        }
      } catch (fallback) {
        if ((fallback as Error).name === 'ForeignCommit') throw fallback
        throw new Error(
          refusedByRemote(fallback)
            ? `The deploy key was refused (${first}); the GitHub connection was refused too (${gitReason(fallback)})`
            : `The deploy key was refused (${first}); the GitHub connection failed (${gitReason(fallback)})`,
        )
      }
    }
  }

  /**
   * Takes a consistent snapshot, with `mutate` applied to the copy, and adds
   * its parts to `parts`; the plaintext file is removed at once. The
   * snapshot is taken in the caller's turn, and the event loop runs while
   * the copy is read, so an edit made meanwhile waits for the next backup.
   * Returns the content digest, undefined when a test's own fails, which
   * counts as changed.
   */
  private async snapshot(
    work: string,
    key: Buffer,
    parts: BackupPart[],
    mutate?: BackupMutation,
  ): Promise<string | undefined> {
    const file = path.join(work, 'snapshot.sqlite')
    this.db.prepare('VACUUM INTO ?').run(file)
    try {
      if (mutate != null) {
        const copy = new DatabaseSync(file)
        try {
          copy.exec('BEGIN')
          try {
            mutate(copy)
          } catch (error) {
            throw new MutationFailed(error)
          }
          copy.exec('COMMIT')
        } finally {
          copy.close()
        }
      }
      for await (const part of splitSnapshot(file, key)) parts.push(part)
      if (this.options.digest == null) return runDigest(parts, key)
      try {
        return this.options.digest(file, key)
      } catch {
        return undefined
      }
    } finally {
      rmSync(file, { force: true })
    }
  }

  /** Records the parts of the push that just succeeded, in place of the last one's. */
  private recordParts(parts: readonly PushedPart[]): void {
    this.db.exec('DELETE FROM backup_parts')
    const insert = this.db.prepare(
      'INSERT INTO backup_parts(path,digest,blob,sha256) VALUES(?,?,?,?)',
    )
    for (const part of parts)
      insert.run(part.path, part.digest, part.blob, part.sha256)
  }

  private gitBase(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      // An HTTPS transfer slower than 1 KB/s for a minute is given up.
      GIT_HTTP_LOW_SPEED_LIMIT: '1000',
      GIT_HTTP_LOW_SPEED_TIME: '60',
    }
  }

  private async githubAccess(
    setting: BackupSetting,
  ): Promise<{ url: string; env: NodeJS.ProcessEnv }> {
    if (this.options.github == null)
      throw new Error('The master has no GitHub connection')
    const access = await this.options.github(setting.repository)
    return { url: access.url, env: { ...this.gitBase(), ...access.env } }
  }

  private deployKeyAccess(
    setting: BackupSetting,
    work: string,
  ): { url: string; env: NodeJS.ProcessEnv } {
    const keyFile = path.join(work, 'deploy_key')
    writeFileSync(keyFile, setting.deployKey!.privateKey, { mode: 0o600 })
    const knownHosts = path.join(this.options.dir, 'backup_known_hosts')
    return {
      url: setting.repository,
      env: {
        ...this.gitBase(),
        GIT_SSH_COMMAND: `ssh -i '${keyFile}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='${knownHosts}' -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4`,
      },
    }
  }

  /**
   * The repository clone a master before this one kept in its data
   * directory; backups no longer keep a clone, so it is removed.
   */
  private dropLegacyClone(): void {
    const legacy = path.join(this.options.dir, 'backup-repo')
    if (!existsSync(legacy)) return
    const log = this.options.log ?? console.log
    // A leftover never fails a backup: the next one tries again.
    try {
      rmSync(legacy, { recursive: true, force: true })
      log('Removed the old backup clone from the data directory')
    } catch (error) {
      log(
        `The old backup clone in the data directory could not be removed: ${(error as Error).message}`,
      )
    }
  }

  /**
   * The work directories (a deploy key, a plain snapshot) and clones a
   * master that stopped mid-backup left in the scratch directory; never one
   * this process is using.
   */
  private dropStaleWork(): void {
    let names: string[]
    try {
      names = existsSync(this.options.scratch)
        ? readdirSync(this.options.scratch)
        : []
    } catch {
      return
    }
    for (const name of names) {
      const dir = path.join(this.options.scratch, name)
      if (/^backup-(clone-)?[^-]+$/.test(name) && !this.ownWork.has(dir))
        this.dropWork(dir)
    }
  }

  /** Deletes a work directory or clone; a failure is logged, never thrown. */
  private dropWork(dir: string): void {
    try {
      rmSync(dir, { recursive: true, force: true })
      this.ownWork.delete(dir)
    } catch (error) {
      ;(this.options.log ?? console.log)(
        `A backup's scratch directory could not be removed: ${(error as Error).message}`,
      )
    }
  }

  /**
   * Pushes one backup from a throwaway clone: a shallow fetch of the
   * branch's last `CLONE_DEPTH` commits without their files, a tree built in
   * the index from the branch's tree with `latest/` and today's directory
   * replaced, a commit and a push. The clone is deleted whether the
   * push succeeded or not, so nothing of the repository stays on disk.
   */
  private async commit(
    setting: BackupSetting,
    url: string,
    env: NodeJS.ProcessEnv,
    contents: BackupContents,
    known: string | undefined,
  ): Promise<{ kind: string; commit: string; parts: PushedPart[] }> {
    const git = timed(this.options.git ?? realGit)
    this.dropLegacyClone()
    privateDirectory(this.options.scratch)
    const repo = mkdtempSync(path.join(this.options.scratch, 'backup-clone-'))
    this.ownWork.add(repo)
    try {
      return await this.commitIn(repo, git, setting, url, env, contents, known)
    } finally {
      this.dropWork(repo)
    }
  }

  /**
   * Logs, once, a repository that ignored `--filter=blob:none`: the fetch
   * then downloads every snapshot in the window, and git only warns. A
   * self-hosted one allows it with `git config uploadpack.allowFilter true`.
   */
  private async checkFilter(
    g: (...args: string[]) => Promise<string>,
    remote: string,
  ): Promise<void> {
    if (this.filterWarned) return
    // `--missing=print` lists what was left out without fetching it.
    const listed = await g(
      'rev-list',
      '--objects',
      '--missing=print',
      '-n',
      '1',
      remote,
    )
    if (listed.split('\n').some((line) => line.startsWith('?'))) return
    if (
      !(
        await g('ls-tree', '-r', remote, '--', 'latest', 'latest.enc')
      ).includes(' blob ')
    )
      return
    this.filterWarned = true
    ;(this.options.log ?? console.log)(
      'The backup repository ignores partial clone (--filter=blob:none), so each backup downloads the snapshots in its last commits; allow it on the server with git config uploadpack.allowFilter true',
    )
  }

  /**
   * Whether the shallow clone holds every commit the branch gained after
   * `known`: `known` was fetched, and no commit after it sits on the
   * window's edge, whose parents were left out. A merge reaches the edge
   * through its other parents even when `known` is its first parent's.
   */
  private async windowCovers(
    g: (...args: string[]) => Promise<string>,
    repo: string,
    remote: string,
    known: string,
  ): Promise<boolean> {
    const fetched = (await g('rev-list', remote)).split('\n')
    if (!fetched.includes(known)) return false
    const shallow = path.resolve(
      repo,
      (await g('rev-parse', '--git-path', 'shallow')).trim(),
    )
    const edge = new Set(
      readFileSync(shallow, 'utf8')
        .split('\n')
        .filter((line) => line !== ''),
    )
    const after = (await g('rev-list', remote, `^${known}`))
      .split('\n')
      .filter((line) => line !== '')
    return !after.some((commit) => edge.has(commit))
  }

  /**
   * `known` is the branch's head as this master last pushed or saw it. The
   * commits after it are among the fetched ones when it is too, and the
   * ones before it were checked when it was pushed; when it is not (another
   * writer pushed more than `CLONE_DEPTH` commits, a merge brought in a
   * deeper side history, or the master has no record), the clone fetches
   * the branch's whole history, still without files, so a commit the
   * master did not write is found at any depth.
   */
  private async commitIn(
    repo: string,
    git: Git,
    setting: BackupSetting,
    url: string,
    env: NodeJS.ProcessEnv,
    contents: BackupContents,
    known: string | undefined,
  ): Promise<{ kind: string; commit: string; parts: PushedPart[] }> {
    await git(['init', '-q'], { cwd: repo, env })
    // Commits carry the master's clock, which also decides each month's orphan.
    const date = `@${Math.floor(this.now() / 1000)} +0000`
    const dated = { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    const g = async (...args: string[]): Promise<string> =>
      await git(
        [
          '-c',
          'user.name=Mason master',
          '-c',
          `user.email=${this.email}`,
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: repo, env: dated },
      )
    // A named remote: git records a filtered fetch's source by its name.
    await g('remote', 'add', 'backup', url)
    let remote: string | undefined
    try {
      // The last few commits and their trees, never the snapshots in them.
      await g(
        'fetch',
        '-q',
        '--no-tags',
        '--depth',
        String(CLONE_DEPTH),
        '--filter=blob:none',
        // Only the refspec given: the remote's default one could clash with it.
        '--refmap=',
        'backup',
        `+refs/heads/${setting.branch}:refs/remotes/backup/head`,
      )
      remote = (await g('rev-parse', 'refs/remotes/backup/head')).trim()
      await this.checkFilter(g, remote)
    } catch (error) {
      if (error instanceof GitTimedOut) throw error
      // A branch that does not exist yet starts with the first backup.
      const ref = `refs/heads/${setting.branch}`
      const listed = await g('ls-remote', '--heads', url, ref)
      if (
        listed.split('\n').some((line) => line.split('\t')[1]?.trim() === ref)
      )
        throw error
    }
    if (remote != null) {
      // The whole history is fetched (still without files) unless every
      // commit since the head this master knows is in the shallow window:
      // a merge can bring in a side history deeper than the window.
      if (
        (await g('rev-parse', '--is-shallow-repository')).trim() === 'true' &&
        (known == null || !(await this.windowCovers(g, repo, remote, known)))
      )
        await g(
          'fetch',
          '-q',
          '--no-tags',
          '--unshallow',
          '--filter=blob:none',
          '--refmap=',
          'backup',
          `+refs/heads/${setting.branch}:refs/remotes/backup/head`,
        )
      const authors = (await g('log', '--format=%ae', remote))
        .split('\n')
        .filter((line) => line !== '')
      if (authors.some((author) => author !== this.email)) {
        const error = new Error(
          'The backup branch has a commit the master did not write; refusing to replace it',
        )
        error.name = 'ForeignCommit'
        throw error
      }
    }
    const lastMonth =
      remote == null
        ? undefined
        : monthOf(
            Number((await g('log', '-1', '--format=%ct', remote)).trim()) *
              1000,
          )
    const orphan = remote == null || lastMonth !== monthOf(this.now())
    // Start from the branch's files, or none, in the index alone: the
    // snapshots it names stay on the remote.
    await g('read-tree', ...(remote == null ? ['--empty'] : [remote]))
    const pushed = await this.stored(g, repo, contents, remote)
    const today = dayOf(this.now())
    // One line per day: the branch's files grow with their parts, its days do not.
    const days =
      remote == null
        ? []
        : (await g('ls-tree', '--name-only', remote, 'daily/'))
            .split('\n')
            .filter((name) => DAILY.test(name))
            .map((name) => ({ name, day: DAILY.exec(name)![1]! }))
    // Keep 30 days back from today's backup, and, when the window's first
    // day has none of its own, the newest one before them: it holds the
    // contents for the quiet days the window starts with.
    const oldest = dayOf(this.now() - DAILY_DAYS * DAY)
    const covering = days.some(({ day }) => day === oldest)
      ? oldest
      : days
          .map(({ day }) => day)
          .filter((day) => day < oldest)
          .sort()
          .at(-1)
    const expired = days
      .filter(({ day }) => day < oldest && day !== covering)
      .map(({ name }) => name)
    // What goes is named by directory, so a table that shrank or a day of
    // many parts leaves nothing behind.
    if (remote != null)
      await g(
        'rm',
        '-r',
        '-q',
        '-f',
        '--cached',
        '--ignore-unmatch',
        '--',
        'latest',
        'latest.enc',
        `daily/${today}`,
        `daily/${today}.enc`,
        ...expired,
      )
    const entries = ['latest', `daily/${today}`].flatMap((place) =>
      pushed.files.map(({ path: name, blob }) => [
        '--cacheinfo',
        `100644,${blob},${place}/${name}`,
      ]),
    )
    for (const batch of batches(entries))
      await g('update-index', '--add', ...batch.flat())
    const message = `Mason backup ${new Date(this.now()).toISOString()}`
    // A month's new history has no parent to tell git that the remote holds
    // the backups it carries. Pushed thin from a shallow clone, it is
    // sent against the head's tree (git marks the trees of a shallow push's
    // remote tips as already there), so those files are neither sent nor
    // fetched; the head is made the clone's shallow edge for that, also when
    // the whole branch fit in the clone.
    if (orphan && remote != null)
      writeFileSync(path.join(repo, '.git', 'shallow'), `${remote}\n`)
    // A thin pack may take a delta base from the head's file at the
    // snapshot's own path, which exists only when the clock stepped back to
    // a day the head already holds. That base comes from the head with its
    // files, into a side repository this clone borrows objects from: one
    // fetched lazily for the push would be refused on protocol v0.
    if (orphan && remote != null && days.some(({ day }) => day === today)) {
      const tip = path.join(repo, '.git', 'tip')
      await g('init', '-q', '--bare', tip)
      await g(
        '-C',
        tip,
        'fetch',
        '-q',
        '--no-tags',
        '--depth',
        '1',
        url,
        `+refs/heads/${setting.branch}:refs/tip`,
      )
      writeFileSync(
        path.join(repo, '.git', 'objects', 'info', 'alternates'),
        `${path.join(tip, 'objects')}\n`,
      )
    }
    // The files the branch already holds are not in this clone.
    const tree = (await g('write-tree', '--missing-ok')).trim()
    const commit = (
      orphan
        ? await g('commit-tree', tree, '-m', message)
        : await g('commit-tree', tree, '-p', remote!, '-m', message)
    ).trim()
    // A thin pack would delta the new snapshot against the parent's blob at
    // the same path, which the clone never fetched, so git would download
    // it first; ciphertext gains nothing from a delta anyway. The month's
    // new history is the exception above.
    await g(
      'push',
      '-q',
      ...(orphan && remote != null ? [] : ['--no-thin']),
      // Replacing the branch only as the author check saw it: a commit
      // pushed since is refused, and the retry checks it.
      ...(orphan && remote != null
        ? [`--force-with-lease=refs/heads/${setting.branch}:${remote}`]
        : []),
      url,
      `${commit}:refs/heads/${setting.branch}`,
    )
    return { kind: orphan ? 'orphan' : 'commit', commit, parts: pushed.parts }
  }

  /**
   * Every part as a blob of the clone or of the branch, and the manifest
   * with their digest. A part keeps the branch's blob when the last push
   * recorded it with the same digest and the head still has that blob at
   * its path; any other is sealed and stored. So a new repository, a
   * replaced branch, another key or a lost record seals it again.
   */
  private async stored(
    g: (...args: string[]) => Promise<string>,
    repo: string,
    contents: BackupContents,
    remote: string | undefined,
  ): Promise<{
    parts: PushedPart[]
    files: Array<{ path: string; blob: string }>
  }> {
    const held = new Map<string, string>()
    if (remote != null)
      for (const line of (await g('ls-tree', '-r', remote, 'latest/')).split(
        '\n',
      )) {
        const [, blob, name] = /^\d+ blob (\w+)\tlatest\/(.+)$/.exec(line) ?? []
        if (blob != null) held.set(name!, blob)
      }
    const recorded = new Map(
      (
        this.db
          .prepare('SELECT path,digest,blob,sha256 FROM backup_parts')
          .all() as unknown as PushedPart[]
      ).map((part) => [part.path, part]),
    )
    const store = async (files: readonly Buffer[]): Promise<string[]> => {
      const blobs: string[] = []
      for (const batch of batches(files)) {
        const names = batch.map((_, index) => `part-${index}`)
        for (const [index, bytes] of batch.entries())
          writeFileSync(path.join(repo, names[index]!), bytes, { mode: 0o600 })
        blobs.push(
          ...(await g('hash-object', '-w', '--no-filters', '--', ...names))
            .trim()
            .split('\n'),
        )
      }
      return blobs
    }
    const parts = new Map<string, PushedPart>()
    const changed: Array<{ part: BackupPart; sealed: Buffer }> = []
    for (const part of contents.parts) {
      const last = recorded.get(part.path)
      if (last?.digest === part.digest && held.get(part.path) === last.blob) {
        parts.set(part.path, last)
        continue
      }
      let sealed = contents.sealed.get(part.path)
      if (sealed == null) {
        // The first backup seals every part: others get a turn between them.
        await setImmediate()
        sealed = seal(contents.key, part.plain)
        contents.sealed.set(part.path, sealed)
      }
      changed.push({ part, sealed })
    }
    const blobs = await store(changed.map(({ sealed }) => sealed))
    for (const [index, { part, sealed }] of changed.entries())
      parts.set(part.path, {
        path: part.path,
        digest: part.digest,
        blob: blobs[index]!,
        sha256: createHash('sha256').update(sealed).digest('hex'),
      })
    const manifest = encodeManifest({
      createdAt: contents.createdAt,
      sha256: filesDigest(parts.values()),
    })
    const [blob] = await store([seal(contents.key, manifest)])
    return {
      parts: [...parts.values()],
      files: [...parts.values(), { path: MANIFEST_FILE, blob: blob! }],
    }
  }
}

/** A restore's time: a day, or a date and time; without an offset it is UTC. */
const RESTORE_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/
/**
 * Reads a restore's time as the end of what it names: of the day, of the
 * minute, or of the second, which a commit's time is recorded to.
 */
export function restoreTime(text: string): number {
  const [, day, minute = '23:59', second = '59', zone = 'Z'] =
    RESTORE_TIME.exec(text) ?? []
  const midnight = Date.parse(`${day}T00:00:00Z`)
  // A day its month lacks may parse as one of the next month.
  if (Number.isNaN(midnight) || dayOf(midnight) !== day)
    throw new Error(
      'The date is YYYY-MM-DD, or a time such as 2026-12-24T10:30Z',
    )
  return Date.parse(`${day}T${minute}:${second}.999${zone}`)
}

/**
 * The oldest time asked of git, in seconds: it reads a smaller number as a
 * date rather than as seconds. No backup is this old.
 */
const GIT_OLDEST = 100_000_000

/** A backup in a commit of the branch. */
interface FoundBackup {
  commit: string
  /** What the administrator is told was restored: its time or day, and its commit. */
  source: string
  /** Its directory in the commit, `''` for the root, or its one file (`….enc`). */
  place: string
}

/** When the backup at a place of a commit was made, read from the backup. */
type MadeAt = (commit: string, place: string) => Promise<number>

/**
 * The newest backup of a shallow clone's branch or, with a time, the newest
 * at or before it: only the commits from that time on, and the one before
 * them, are fetched, or up to twice as many where the server cannot choose
 * by time. Where the clock stepped back, the later in the history is the
 * newer. A branch that starts later than the time may still hold it: a master
 * before this layout began each month with one commit that carried the days
 * before it in `daily/`.
 */
async function findBackup(
  g: (...args: string[]) => Promise<string>,
  time: number | undefined,
  filter: readonly string[],
  madeAt: MadeAt,
): Promise<FoundBackup> {
  const read = async (
    name: string,
  ): Promise<{ commit: string; time: number }> => {
    const [commit, seconds] = (await g('log', '-1', '--format=%H %ct', name))
      .trim()
      .split(' ')
    return { commit: commit!, time: Number(seconds) * 1000 }
  }
  let found = await read('HEAD')
  if (time != null && found.time > time) {
    const seconds = Math.max(GIT_OLDEST, Math.floor(time / 1000))
    const fetch = async (reach: string): Promise<void> => {
      await g('fetch', '-q', '--no-tags', reach, ...filter, 'origin')
    }
    const newest = async (): Promise<string> =>
      (await g('rev-list', '-1', `--min-age=${seconds}`, 'HEAD')).trim()
    try {
      await fetch(`--shallow-since=${seconds}`)
      await fetch('--deepen=1')
    } catch (error) {
      if (!refusedReach(error)) throw error
      // Never the whole history: each commit may come with all its files.
      let depth = Number(await g('rev-list', '--count', 'HEAD')) + 1
      while ((await newest()) === '' && (await isShallow(g))) {
        await fetch(`--depth=${depth}`)
        depth *= 2
      }
    }
    const commit = await newest()
    if (commit === '') {
      const first = await g('rev-list', '--max-parents=0', 'HEAD')
      return await findDay(
        g,
        await read(first.trim().split('\n').at(-1)!),
        time,
        madeAt,
      )
    }
    found = await read(commit)
  }
  // Each version removes the earlier ones' files, and leaves the later ones'
  // when it is rolled back to: the oldest layout is the commit's own.
  const names = (await g('ls-tree', '--name-only', found.commit)).split('\n')
  const newest = ['latest.enc', 'latest', MANIFEST_FILE].find((name) =>
    names.includes(name),
  )
  if (newest == null) throw new Error('The backup branch has no backup')
  return {
    commit: found.commit,
    source: `${iso(found.time)} (${found.commit.slice(0, 8)})`,
    place: newest === MANIFEST_FILE ? '' : newest,
  }
}

/**
 * The newest day in the first commit's `daily/` whose backup was made by
 * `time`. Only the day `time` is in may hold a later one, so only its backup
 * is asked when it was made: a day of another zone ends during one of these.
 * One that cannot be read ends the restore, naming the day before it.
 */
async function findDay(
  g: (...args: string[]) => Promise<string>,
  first: { commit: string; time: number },
  time: number,
  madeAt: MadeAt,
): Promise<FoundBackup> {
  const names = (
    await g('ls-tree', '--name-only', first.commit, 'daily/')
  ).split('\n')
  const days = names
    .flatMap((name) => DAILY.exec(name)?.[1] ?? [])
    .sort()
    .map((day) => ({
      day,
      end: restoreTime(day),
      place: names.includes(`daily/${day}.enc`)
        ? `daily/${day}.enc`
        : `daily/${day}`,
    }))
  const earlier = days.filter(({ end }) => end <= time).at(-1)
  let place = earlier?.place
  const during = days.find(({ day, end }) => end > time && day === dayOf(time))
  if (during != null)
    try {
      if ((await madeAt(first.commit, during.place)) <= time)
        place = during.place
    } catch (error) {
      if (!isBadBackup(error)) throw error
      // It may be the one asked for, so it is not passed over in silence.
      const before =
        earlier == null ? '' : `. The one before it is of ${iso(earlier.end)}`
      throw new BadBackup(
        `${during.place} may be the backup of that time, and cannot be read: ${(error as Error).message}${before}`,
        { cause: error },
      )
    }
  if (place == null) {
    // The first commit's own day ends after it.
    const oldest = Math.min(days[0]?.end ?? first.time, first.time)
    throw new Error(
      `No backup on or before ${iso(time)}; the oldest is of ${iso(oldest)}`,
    )
  }
  return {
    commit: first.commit,
    source: `${place} (${first.commit.slice(0, 8)})`,
    place,
  }
}

/** Leaves out the files and the directory listings: commits come alone. */
const COMMITS_ALONE = '--filter=tree:0'

/**
 * Whether the server refused the filter, as one that allows `blob:none`
 * alone refuses `tree:0`, or does not know it, as git before 2.20. Over HTTP
 * such a git keeps its reason to itself, and its answer to `tree:0` just
 * ends; when the connection was lost, git also says how the request failed.
 */
const refusedFilter = (error: unknown, filter: string): boolean => {
  const text = gitText(error)
  return (
    /filter '\S+' not supported|invalid filter-spec/.test(text) ||
    (filter === COMMITS_ALONE &&
      /expected '(packfile|acknowledgments)'|the remote end hung up unexpectedly/.test(
        text,
      ) &&
      !/RPC failed/.test(text) &&
      !unreached(text) &&
      !refusedByRemote(error))
  )
}

/**
 * Whether the server refused what was asked for after the commits, as one
 * reached over git's protocol v0 does: the client knows that it would, or
 * with `uploadpack.allowTipSHA1InWant` asks and is told.
 */
const refusedObjects = (error: unknown): boolean =>
  /unadvertised object|not our ref/.test(gitText(error))

/**
 * Whether the server cannot send commits by time, or a number of them before
 * those a clone has; one that offers only `--depth` still sends the last ones.
 */
const refusedReach = (error: unknown): boolean =>
  /does not support --(shallow-since|deepen)\b/.test(gitText(error))

/** Whether a clone lacks commits of its branch. */
const isShallow = async (
  g: (...args: string[]) => Promise<string>,
): Promise<boolean> =>
  (await g('rev-parse', '--is-shallow-repository')).trim() === 'true'

/**
 * Whether a clone holds any file, as from a server that ignored its filter.
 * It lists what the clone holds, which fetches nothing and walks no tree.
 */
const holdsFiles = async (
  g: (...args: string[]) => Promise<string>,
): Promise<boolean> =>
  /^blob$/m.test(
    await g(
      'cat-file',
      '--batch-all-objects',
      '--unordered',
      '--batch-check=%(objecttype)',
    ),
  )

/** Reads one file of the split backup in `dir`. */
function partFile(dir: string, name: string): Buffer {
  try {
    return readFileSync(path.join(dir, name))
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    throw new BadBackup(`The backup is missing ${name}`)
  }
}

/**
 * The parts of the split backup in `dir`, each opened as it is asked for and
 * overwritten after. `files` are its files in path order, so the schema comes
 * first; all are checked against the manifest's digest before one is opened.
 * A file that no backup makes, such as a README added by hand, is not one of them.
 */
function* openedParts(
  dir: string,
  key: Buffer,
  files: readonly string[],
  sha256: string,
): Generator<Pick<BackupPart, 'path' | 'plain'>, void, undefined> {
  const names = files.filter(
    (name) => name === SCHEMA_PART || name.startsWith('tables/'),
  )
  const sealed = names.map((name) => ({
    path: name,
    sha256: createHash('sha256').update(partFile(dir, name)).digest('hex'),
  }))
  if (filesDigest(sealed) !== sha256)
    throw new BadBackup("The backup's files do not match its manifest")
  for (const name of names) {
    const plain = open(key, partFile(dir, name))
    try {
      yield { path: name, plain }
    } finally {
      plain.fill(0)
    }
  }
}

/**
 * Checks a restored database and makes it the restored master's: without
 * the old one's sessions and schedule, with a new change log, and with the
 * backup it came from as its last run. The migrations have not run, so it
 * may have any older schema. Returns how many rows the main tables hold.
 *
 * `commit` is the one it was read from; `createdAt` is when a split backup
 * started, and undefined for a whole-file one, which holds its own run.
 */
function finishRestore(
  file: string,
  commit: string,
  createdAt: number | undefined,
): Record<string, number> {
  const db = new DatabaseSync(file)
  try {
    const report = db
      .prepare('PRAGMA integrity_check')
      .all()
      .map((row) => String(row.integrity_check))
      .join('; ')
    if (report !== 'ok') throw integrityError(report)
    const schema = db
      .prepare("SELECT value FROM meta WHERE key='master_schema'")
      .get() as { value: string } | undefined
    if (schema == null) throw new BadBackup('Not a Mason master database')
    if (Number(schema.value) > MASTER_SCHEMA)
      throw new Error('The backup is from a newer Mason version')
    const tables: Record<string, number> = {}
    for (const table of ['accounts', 'projects', 'apps', 'builds', 'api_keys'])
      tables[table] = Number(
        (db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number })
          .n,
      )
    // Sessions belong to the master that made them, and so does its
    // schedule: a due backup in a snapshot is for edits the snapshot
    // holds, and an untried deploy key in it pushed the snapshot.
    db.exec(
      "BEGIN; DELETE FROM master_sessions; DELETE FROM sign_in_failures; DELETE FROM meta WHERE key IN ('backup_due_at','backup_untried_key'); DELETE FROM change_log",
    )
    // The log starts at a revision above any a host holds from the old
    // master, so every host is sent a snapshot and no number means two
    // changes. No host knows the entity, so none is sent this row.
    const now = Date.now()
    db.prepare(
      "INSERT INTO change_log(revision,entity,key,operation,at) VALUES(?,'restore','*','put',?)",
    ).run(now, now)
    // A whole-file backup's own run is its newest, still running as the
    // snapshot was taken. Neither run gets a digest: the next backup pushes,
    // and checks who wrote every commit.
    if (createdAt == null)
      db.prepare(
        "UPDATE backup_runs SET status='succeeded',finished_at=started_at,commit_sha=? WHERE id=(SELECT MAX(id) FROM backup_runs) AND status='running'",
      ).run(commit)
    else
      db.prepare(
        "INSERT INTO backup_runs(started_at,finished_at,status,commit_sha) VALUES(?,?,'succeeded',?)",
      ).run(createdAt, createdAt, commit)
    db.exec('COMMIT')
    return tables
  } finally {
    db.close()
  }
}

/**
 * Rebuilds a master database from its backup: finds the branch's newest
 * backup or, with a `date` (`restoreTime`), the newest at or before it,
 * opens it with the key whichever version wrote it, checks the database, and
 * writes it to `target`. `source` names the backup it opened.
 */
export async function restoreBackup(options: {
  repository: string
  branch?: string
  key: string
  date?: string
  target: string
  scratch: string
  env?: NodeJS.ProcessEnv
  git?: Git
}): Promise<{
  file: string
  source: string
  tables: Record<string, number>
}> {
  const key = parseBackupKey(options.key)
  const repository = asRepository(options.repository)
  const branch = asBranch(options.branch ?? 'master')
  const time = options.date == null ? undefined : restoreTime(options.date)
  const git = timed(options.git ?? realGit)
  privateDirectory(options.scratch)
  const work = mkdtempSync(path.join(options.scratch, 'restore-'))
  try {
    const env = options.env ?? {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: '0',
    }
    const repo = path.join(work, 'repo')
    const g = async (...args: string[]): Promise<string> =>
      await git(args, { cwd: repo, env })
    /** Opens a whole-file backup into the database `file`. */
    const openWhole = (place: string, file: string): void => {
      const plain = open(key, readFileSync(path.join(repo, place)))
      writeFileSync(file, plain, { mode: 0o600 })
      plain.fill(0)
    }
    const readManifest = (dir: string): ReturnType<typeof decodeManifest> =>
      decodeManifest(open(key, partFile(dir, MANIFEST_FILE)))
    const madeAt: MadeAt = async (commit, place) => {
      if (!place.endsWith('.enc')) {
        await g('checkout', '-q', commit, '--', `${place}/${MANIFEST_FILE}`)
        return readManifest(path.join(repo, place)).createdAt
      }
      await g('checkout', '-q', commit, '--', place)
      const file = path.join(work, 'day.sqlite')
      openWhole(place, file)
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        // Its own run is its newest.
        const run = db
          .prepare(
            'SELECT started_at FROM backup_runs ORDER BY id DESC LIMIT 1',
          )
          .get() as { started_at: number } | undefined
        return run?.started_at ?? Infinity
      } finally {
        db.close()
        rmSync(file)
      }
    }
    /**
     * Replaces the clone with a repository of one commit and all its files.
     * It names that commit alone: a filtered clone names each file it lacks,
     * and git's own work for that grows with the square of their number.
     */
    const fetchWhole = async (commit: string): Promise<void> => {
      rmSync(repo, { recursive: true, force: true })
      const format = commit.length === 64 ? ['--object-format=sha256'] : []
      await git(['init', '-q', ...format, 'repo'], { cwd: work, env })
      await g(
        'fetch',
        '-q',
        '--no-tags',
        '--depth',
        '1',
        '--',
        repository,
        commit,
      )
    }
    /** Clones the branch and writes out the files of the backup to restore. */
    const fetchFiles = async (...filter: string[]): Promise<FoundBackup> => {
      rmSync(repo, { recursive: true, force: true })
      await git(
        [
          'clone',
          '-q',
          '--depth',
          '1',
          '--no-checkout',
          // `findBackup` fetches from it by name; a git config may set another.
          '--origin',
          'origin',
          ...filter,
          '--branch',
          branch,
          '--',
          repository,
          'repo',
        ],
        { cwd: work, env },
      )
      const found = await findBackup(g, time, filter, madeAt)
      if (found.place.endsWith('.enc')) {
        await g('checkout', '-q', found.commit, '--', found.place)
        return found
      }
      // A backup at the root is all its commit holds. An earlier version's
      // directory is about a thousand files beside others: `read-tree`
      // fetches those together, where `checkout` would ask for each by itself.
      if (found.place === '' && filter.length > 0 && !(await holdsFiles(g)))
        await fetchWhole(found.commit)
      await g('read-tree', '--reset', '-u', `${found.commit}:${found.place}`)
      return found
    }
    /**
     * With the first of `filters` the server takes, else with none: the
     * files of every commit since the date come with that.
     */
    const fetched = async (...filters: string[]): Promise<FoundBackup> => {
      const [filter, ...others] = filters
      if (filter == null) return await fetchFiles()
      try {
        return await fetchFiles(filter)
      } catch (error) {
        if (refusedObjects(error)) return await fetchFiles()
        if (!refusedFilter(error, filter)) throw error
        return await fetched(...others)
      }
    }
    const { commit, source, place } = await (time == null
      ? fetchFiles()
      : fetched(COMMITS_ALONE, '--filter=blob:none'))
    const file = path.join(work, 'restored.sqlite')
    // SQLite would make the file with the process's own mode.
    writeFileSync(file, '', { mode: 0o600 })
    let createdAt: number | undefined
    if (place.endsWith('.enc')) openWhole(place, file)
    else {
      const manifest = readManifest(repo)
      createdAt = manifest.createdAt
      const files = (await g('ls-files', '-z'))
        .split('\0')
        .filter((name) => name !== '')
      assembleParts(openedParts(repo, key, files, manifest.sha256), file)
    }
    const tables = finishRestore(file, commit, createdAt)
    renameSync(file, options.target)
    return { file: options.target, source, tables }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Where a restore from the first-run page waits for the next start. */
export const PENDING_RESTORE = 'restore.sqlite'

/**
 * Swaps a pending restore in before the master opens its database, when
 * the database it replaces has no account yet; a configured master keeps
 * its data and the pending file is set aside.
 */
export function applyPendingRestore(
  dir: string,
  log: (line: string) => void = console.log,
): boolean {
  const pending = path.join(dir, PENDING_RESTORE)
  if (!existsSync(pending)) return false
  const current = path.join(dir, 'master.sqlite')
  if (existsSync(current)) {
    const db = new DatabaseSync(current, { readOnly: true })
    let configured = false
    try {
      configured =
        db
          .prepare(
            "SELECT 1 FROM accounts WHERE role='admin' AND password IS NOT NULL AND disabled=0 LIMIT 1",
          )
          .get() != null
    } catch {
      configured = false
    } finally {
      db.close()
    }
    if (configured) {
      renameSync(pending, `${pending}.refused-${Date.now()}`)
      log('A pending restore was set aside: this master is already set up')
      return false
    }
    const aside = `${current}.before-restore-${Date.now()}`
    renameSync(current, aside)
    for (const suffix of ['-wal', '-shm'])
      if (existsSync(current + suffix))
        renameSync(current + suffix, aside + suffix)
  }
  renameSync(pending, current)
  // Nodes accept only the master they paired with: take the backup's identity.
  const restored = restoreIdentity(dir)
  log(
    restored == null
      ? 'Started from the restored backup; it holds no master identity, so nodes pair again'
      : `Started from the restored backup as master ${restored}`,
  )
  return true
}
