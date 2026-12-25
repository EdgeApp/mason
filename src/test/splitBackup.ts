import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { seal } from '../master/backup.js'
import {
  encodeManifest,
  MANIFEST_FILE,
  splitSnapshot,
  type ManifestPart,
} from '../master/backupParts.js'

/**
 * A backup branch written file by file, for restores of what a running
 * `Backups` would not write: the older whole-file layout, a branch with
 * both layouts, and damaged backups. Each `commit()` pushes the work tree.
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

  /** Writes a backup as parts in each of `places` (`latest`, `daily/YYYY-MM-DD`); returns its manifest's parts. */
  async split(
    db: DatabaseSync,
    createdAt: number,
    ...places: string[]
  ): Promise<ManifestPart[]> {
    const files = new Map<string, Buffer>()
    const parts: ManifestPart[] = []
    await this.snapshot(db, createdAt, async (file) => {
      for await (const part of splitSnapshot(file, this.key)) {
        const sealed = seal(this.key, part.plain)
        files.set(part.path, sealed)
        parts.push({
          path: part.path,
          table: part.table,
          sha256: createHash('sha256').update(sealed).digest('hex'),
        })
      }
    })
    files.set(
      MANIFEST_FILE,
      seal(this.key, encodeManifest({ createdAt, parts })),
    )
    for (const place of places) {
      rmSync(path.join(this.work, place), { recursive: true, force: true })
      for (const [name, bytes] of files)
        this.write(path.join(place, name), bytes)
    }
    return parts
  }

  /** Writes a backup as one file at each of `places` (`latest.enc`, `daily/YYYY-MM-DD.enc`). */
  async whole(
    db: DatabaseSync,
    createdAt: number,
    ...places: string[]
  ): Promise<void> {
    const sealed = await this.snapshot(db, createdAt, (file) =>
      seal(this.key, readFileSync(file)),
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
