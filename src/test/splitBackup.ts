import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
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
import { open, parseBackupKey } from '../master/backup.js'
import {
  assembleParts,
  decodeManifest,
  filesDigest,
  MANIFEST_FILE,
  splitSnapshot,
} from '../master/backupParts.js'

/** Seals a file as versions before the compressed ones did. */
export function sealV1(key: Buffer, plain: Buffer): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from('mason-backup-v1'))
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([
    Buffer.from('MASONBK1'),
    nonce,
    body,
    cipher.getAuthTag(),
  ])
}

/** A part's path as versions before the nested directories named it. */
const flat = (name: string): string =>
  name.replace(/^(tables\/\w+)\/.+\/(.+)$/, '$1/$2')

/**
 * A backup branch written file by file, for restores of what a running
 * `Backups` would not write: the files of earlier versions, whole or split,
 * a branch with both layouts, and damaged backups. Each `commit()` pushes the work tree.
 */
export class BackupBranch {
  /** The work tree: change its files to damage a backup. */
  readonly work: string
  readonly bare: string
  constructor(
    dir: string,
    readonly key: Buffer,
    /** The master's address in its commits (`master+…@mason.invalid`). */
    readonly email: string,
    readonly branch = 'backups',
  ) {
    const root = mkdtempSync(path.join(dir, 'branch-'))
    this.work = path.join(root, 'work')
    this.bare = path.join(root, 'backup.git')
    mkdirSync(this.work)
    this.git('init', '-q', '-b', branch)
    this.git('init', '-q', '--bare', this.bare)
    // As GitHub allows: each backup fetches the branch without its files.
    this.git('-C', this.bare, 'config', 'uploadpack.allowFilter', 'true')
  }
  git(...args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.work,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }

  /**
   * Runs `read` on a snapshot of `db` as a backup started at `createdAt`
   * takes it: that backup's run is its newest, and still running.
   */
  private async snapshot<T>(
    db: DatabaseSync,
    createdAt: number,
    read: (file: string) => T | Promise<T>,
  ): Promise<T> {
    const file = path.join(path.dirname(this.work), 'snapshot.sqlite')
    db.prepare('VACUUM INTO ?').run(file)
    try {
      const copy = new DatabaseSync(file)
      try {
        copy
          .prepare(
            "INSERT INTO backup_runs(started_at,status) VALUES(?,'running')",
          )
          .run(createdAt)
      } finally {
        copy.close()
      }
      return await read(file)
    } finally {
      rmSync(file)
    }
  }

  /**
   * Writes a backup as Mason 2.14 did, in each of `places` (`latest`,
   * `daily/YYYY-MM-DD`): parts sealed as version 1 at flat paths, and a
   * manifest of format 1 that lists them. Returns the parts' paths.
   */
  async split(
    db: DatabaseSync,
    createdAt: number,
    ...places: string[]
  ): Promise<string[]> {
    const files = new Map<string, Buffer>()
    const parts: Array<{ path: string; table: string | null; sha256: string }> =
      []
    await this.snapshot(db, createdAt, async (file) => {
      for await (const part of splitSnapshot(file, this.key)) {
        const sealed = sealV1(this.key, part.plain)
        const name = flat(part.path)
        files.set(name, sealed)
        parts.push({
          path: name,
          table: /^tables\/(\w+)/.exec(name)?.[1] ?? null,
          sha256: createHash('sha256').update(sealed).digest('hex'),
        })
      }
    })
    files.set(
      MANIFEST_FILE,
      sealV1(
        this.key,
        Buffer.from(JSON.stringify({ format: 1, createdAt, parts })),
      ),
    )
    for (const place of places) {
      rmSync(path.join(this.work, place), { recursive: true, force: true })
      for (const [name, bytes] of files)
        this.write(path.join(place, name), bytes)
    }
    return parts.map((part) => part.path)
  }

  /** Writes a backup as one file at each of `places` (`latest.enc`, `daily/YYYY-MM-DD.enc`). */
  async whole(
    db: DatabaseSync,
    createdAt: number,
    ...places: string[]
  ): Promise<void> {
    const sealed = await this.snapshot(db, createdAt, (file) =>
      sealV1(this.key, readFileSync(file)),
    )
    for (const place of places) this.write(place, sealed)
  }

  write(name: string, bytes: Uint8Array | string): void {
    const file = path.join(this.work, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }

  /** Commits the work tree and pushes it; returns the branch's new head. */
  commit(email = this.email): string {
    this.git('add', '-A')
    this.git(
      '-c',
      'user.name=Mason master',
      '-c',
      `user.email=${email}`,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'Mason backup',
    )
    this.git('push', '-q', this.bare, `HEAD:refs/heads/${this.branch}`)
    return this.git('rev-parse', 'HEAD')
  }
}

/** The blobs under `place` (`latest`, `daily/YYYY-MM-DD`) at a branch's head, by their names in it. */
export function pushedBlobs(
  bare: string,
  branch = 'backups',
  place = 'latest',
): Map<string, string> {
  const listed = execFileSync(
    'git',
    ['--git-dir', bare, 'ls-tree', '-r', branch, `${place}/`],
    { encoding: 'utf8', maxBuffer: 1 << 24 },
  )
  return new Map(
    listed
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [entry, name] = line.split('\t')
        return [name!.slice(place.length + 1), entry!.split(' ')[2]!]
      }),
  )
}

/** The contents of blobs of a repository, read with one git command. */
function readBlobs(bare: string, blobs: readonly string[]): Buffer[] {
  const out = execFileSync('git', ['--git-dir', bare, 'cat-file', '--batch'], {
    input: blobs.map((blob) => `${blob}\n`).join(''),
    maxBuffer: 1 << 28,
  })
  let at = 0
  return blobs.map(() => {
    const end = out.indexOf('\n', at)
    const size = Number(out.toString('latin1', at, end).split(' ')[2])
    at = end + 1 + size + 1
    return out.subarray(end + 1, end + 1 + size)
  })
}

/**
 * The database a pushed split backup holds, read from the repository itself
 * rather than through a restore: its files are the ones of the manifest's
 * digest, and nothing is migrated or cleared. `key` is as `Backups.keyText()` gives it.
 */
export function pushedDatabase(
  bare: string,
  branch: string,
  key: string,
  place = 'latest',
): DatabaseSync {
  const opened = parseBackupKey(key)
  const blobs = pushedBlobs(bare, branch, place)
  const contents = readBlobs(bare, [...blobs.values()])
  const files = new Map(
    [...blobs.keys()].map((name, i) => [name, contents[i]!]),
  )
  const manifest = decodeManifest(open(opened, files.get(MANIFEST_FILE)!))
  files.delete(MANIFEST_FILE)
  assert.equal(
    filesDigest(
      [...files].map(([name, bytes]) => ({
        path: name,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    ),
    manifest.sha256,
  )
  const dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'pushed-'),
  )
  const file = path.join(dir, 'pushed.sqlite')
  assembleParts(
    // git lists the files in path order: the schema first.
    [...files].map(([name, bytes]) => ({
      path: name,
      plain: open(opened, bytes),
    })),
    file,
  )
  return new DatabaseSync(file)
}
