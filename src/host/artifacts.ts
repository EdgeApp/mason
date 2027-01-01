import { execFile } from 'node:child_process'
import { createHash, randomBytes, type KeyObject } from 'node:crypto'
import {
  createWriteStream,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { PassThrough, Transform, Writable, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import express, { Router, type Request, type Response } from 'express'
import { sessionContext } from '../auth/routes.js'
import { baseEnvironment } from '../builder/config.js'
import {
  formatsFor,
  InvalidClaims,
  verifyClaims,
  type DownloadClaims,
  type GrantClaims,
  type UploadClaims,
} from '../master/artifacts.js'
import type { StorageSetting } from '../master/hostSettings.js'
import { cleanBuild, digest } from '../store.js'
import { packageIdentity } from '../upload/metadata.js'
import { inspectProvisioning } from '../devices/provisioning.js'
import {
  asBoolean,
  asJSON,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'
import { LinkError, type Link, type Stream } from '../link/link.js'
import {
  alreadyPublished,
  asBuild,
  asDigest,
  asFileKey,
  asVariant,
  packagedFormats,
  outsideBlock,
  type Build,
  type Format,
} from '../validation.js'
import type { HostCache } from './cache.js'
import type { Outbox } from './outbox.js'
import { DiskStorage, S3Storage, type StorageDriver } from './storage.js'

const run = promisify(execFile)
const RUN_BYTES = 2 * 1024 ** 3
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/**
 * The host's builds and saved artifacts: kept through the storage driver the
 * master's `storage` setting names (its disk, or S3-compatible storage),
 * each object read back from the driver it was written with. On disk, builds
 * stay flat in `<storage>/files`, the layout the store counts and prunes, and
 * a run's artifacts (keys under `runs/`) go in `<storage>/runs`.
 */
export class HostObjects {
  /** An S3 driver per storage setting, by the setting's JSON. */
  private readonly s3 = new Map<string, S3Storage>()
  /** The S3 setting used last, for objects recorded before stores were. */
  private lastS3: string | undefined
  private readonly disk: DiskStorage
  private readonly runs: DiskStorage

  constructor(
    private readonly cache: HostCache,
    storage: string,
    private readonly fetchImpl?: typeof fetch,
  ) {
    mkdirSync(path.join(storage, 'files'), { recursive: true, mode: 0o700 })
    this.disk = new DiskStorage(path.join(storage, 'files'))
    this.runs = new DiskStorage(storage)
    cache.db.exec(`CREATE TABLE IF NOT EXISTS host_objects(
      key TEXT PRIMARY KEY, driver TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT`)
    // Each S3 object names the bucket and key it was written with, so a later
    // storage change still serves it from there.
    cache.db.exec(`CREATE TABLE IF NOT EXISTS host_object_stores(
      id INTEGER PRIMARY KEY, config TEXT NOT NULL UNIQUE) STRICT`)
    const columns = cache.db
      .prepare('PRAGMA table_info(host_objects)')
      .all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'store'))
      cache.db.exec('ALTER TABLE host_objects ADD COLUMN store INTEGER')
  }

  /** The disk driver for a key: a run's artifacts beside the build files. */
  private diskFor(key: string): StorageDriver {
    return key.startsWith('runs/') ? this.runs : this.disk
  }

  /** The S3 driver for a storage setting's `s3` value, as JSON. */
  private s3Driver(config: string): S3Storage {
    let driver = this.s3.get(config)
    if (driver == null) {
      const s3 = JSON.parse(config) as NonNullable<StorageSetting['s3']>
      driver = new S3Storage(
        {
          ...s3,
          // A bucket name cannot prefix an IP address or localhost, so those use path-style URLs.
          pathStyle:
            /^https?:\/\/(\d+\.\d+\.\d+\.\d+|localhost|\[[0-9a-f:]+\])(:\d+)?$/i.test(
              s3.endpoint,
            ),
        },
        this.fetchImpl,
      )
      this.s3.set(config, driver)
    }
    return driver
  }

  /** The `storage` setting's S3 value as JSON, when it names S3. */
  private currentS3(): string | undefined {
    const setting = this.cache.setting<StorageSetting>('storage')
    if (setting?.driver !== 's3' || setting.s3 == null) return undefined
    const config = JSON.stringify(setting.s3)
    this.lastS3 = config
    return config
  }

  /** The driver the `storage` setting names now, for a key. */
  current(object = ''): StorageDriver {
    const config = this.currentS3()
    return config == null ? this.diskFor(object) : this.s3Driver(config)
  }

  private driverOf(key: string): StorageDriver {
    const row = this.cache.db
      .prepare(
        'SELECT o.driver, s.config FROM host_objects o LEFT JOIN host_object_stores s ON s.id=o.store WHERE o.key=?',
      )
      .get(key) as { driver: string; config: string | null } | undefined
    if (row?.driver !== 's3') return this.diskFor(key)
    if (row.config != null) return this.s3Driver(row.config)
    // Recorded before stores were: the current S3 storage, or the last one.
    const config = this.currentS3() ?? this.lastS3
    return config == null ? this.diskFor(key) : this.s3Driver(config)
  }

  async put(key: string, file: string, sha256: string): Promise<void> {
    const config = this.currentS3()
    const driver = config == null ? this.diskFor(key) : this.s3Driver(config)
    await driver.put(key, file)
    let store: number | null = null
    if (config != null) {
      this.cache.db
        .prepare('INSERT OR IGNORE INTO host_object_stores(config) VALUES(?)')
        .run(config)
      store = (
        this.cache.db
          .prepare('SELECT id FROM host_object_stores WHERE config=?')
          .get(config) as { id: number }
      ).id
    }
    this.cache.db
      .prepare(
        'INSERT OR REPLACE INTO host_objects(key,driver,size,digest,created_at,store) VALUES(?,?,?,?,?,?)',
      )
      .run(
        key,
        driver.kind,
        statSync(file).size,
        sha256,
        this.cache.now(),
        store,
      )
  }
  async head(key: string): Promise<{ size: number } | undefined> {
    return await this.driverOf(key).head(key)
  }
  async get(
    key: string,
    range?: { start: number; end: number },
  ): Promise<{ stream: Readable; size: number } | undefined> {
    return await this.driverOf(key).get(key, range)
  }
  /**
   * A short-lived URL that reads the object straight from its Space, which
   * answers with this Content-Disposition and Content-Type; undefined for an
   * object on disk.
   */
  signedUrl(
    key: string,
    seconds: number,
    answer: { disposition: string; contentType: string },
  ): string | undefined {
    const driver = this.driverOf(key)
    return driver instanceof S3Storage
      ? driver.presign(key, seconds, {
          'response-content-disposition': answer.disposition,
          'response-content-type': answer.contentType,
        })
      : undefined
  }
  async delete(key: string): Promise<void> {
    await this.driverOf(key).delete(key)
    this.cache.db.prepare('DELETE FROM host_objects WHERE key=?').run(key)
  }

  /** The stores whose S3 settings name this bucket at this endpoint. */
  private storesOf(store: { bucket: string; endpoint: string }): number[] {
    return (
      this.cache.db
        .prepare('SELECT id,config FROM host_object_stores')
        .all() as Array<{ id: number; config: string }>
    )
      .filter((row) => {
        try {
          const s3 = JSON.parse(row.config) as {
            bucket?: unknown
            endpoint?: unknown
          }
          return s3.bucket === store.bucket && s3.endpoint === store.endpoint
        } catch {
          return false
        }
      })
      .map((row) => row.id)
  }

  /** The keys of the files written to a store. */
  keys(store: { bucket: string; endpoint: string }): string[] {
    const ids = this.storesOf(store)
    if (ids.length === 0) return []
    return (
      this.cache.db
        .prepare(
          `SELECT key FROM host_objects WHERE store IN (${ids.map(() => '?').join(',')}) ORDER BY key`,
        )
        .all(...ids) as Array<{ key: string }>
    ).map((row) => row.key)
  }

  /** Drops the records of a store's files and the store; the files themselves stay where they are. */
  forget(store: { bucket: string; endpoint: string }): number {
    const ids = this.storesOf(store)
    let removed = 0
    for (const id of ids) {
      const keys = (
        this.cache.db
          .prepare('SELECT key FROM host_objects WHERE store=?')
          .all(id) as Array<{ key: string }>
      ).map((row) => row.key)
      // Saved artifacts the host listed from that store go with it.
      for (const key of keys)
        try {
          this.cache.db
            .prepare('DELETE FROM host_artifacts WHERE storage_key=?')
            .run(key)
        } catch {}
      removed += Number(
        this.cache.db.prepare('DELETE FROM host_objects WHERE store=?').run(id)
          .changes,
      )
      this.cache.db.prepare('DELETE FROM host_object_stores WHERE id=?').run(id)
    }
    return removed
  }

  /** Files and bytes per store, and on the host's disk. */
  usage(): Array<{
    bucket?: string
    endpoint?: string
    files: number
    bytes: number
  }> {
    const rows = this.cache.db
      .prepare(
        'SELECT o.driver, s.config, count(*) AS files, coalesce(sum(o.size),0) AS bytes FROM host_objects o LEFT JOIN host_object_stores s ON s.id=o.store GROUP BY o.driver, s.config',
      )
      .all() as Array<{
      driver: string
      config: string | null
      files: number
      bytes: number
    }>
    // Files written before stores were recorded name no store: left out.
    return rows
      .filter((row) => row.driver !== 's3' || row.config != null)
      .map((row) => {
        if (row.driver !== 's3' || row.config == null)
          return { files: Number(row.files), bytes: Number(row.bytes) }
        const s3 = JSON.parse(row.config) as {
          bucket: string
          endpoint: string
        }
        return {
          bucket: s3.bucket,
          endpoint: s3.endpoint,
          files: Number(row.files),
          bytes: Number(row.bytes),
        }
      })
  }
}

/** Streams a request body to a file, hashing it, up to a limit. */
async function receive(
  req: Request,
  file: string,
  limit: number,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      size += chunk.length
      if (size > limit) {
        callback(new Refused(413, 'The upload is larger than allowed'))
        return
      }
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  try {
    await pipeline(
      req,
      counter,
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    )
  } catch (error) {
    rmSync(file, { force: true })
    throw error instanceof Refused
      ? error
      : new Refused(400, 'The upload was interrupted')
  }
  return { size, sha256: hash.digest('hex') }
}

export interface ArtifactRoutesOptions {
  cache: HostCache
  objects: HostObjects
  outbox: Outbox
  dir: string
  link: () => Link | undefined
  online: () => boolean
  masterKey: () => KeyObject | undefined
  log?: (line: string) => void
}

/** The file a staged publication put in storage, and whose its record is. */
const asStagedFile = asObject({
  reservation: asString,
  variant: asVariant,
  digest: asDigest,
  fileKey: asFileKey,
  /** This request stored the file: no earlier upload of it is in storage. */
  fresh: asOptional(asBoolean, false),
  /** When this upload recorded it in `host_staged`: a later upload of the file records it anew. */
  stagedAt: asOptional(asNumber),
})
type StagedFile = ReturnType<typeof asStagedFile>

/** A staged publication's outbox payload, as the set-aside listener reads it back. */
const asSetAsideStaged = asJSON(
  asObject({ action: asValue('staged'), staged: asStagedFile }),
)

/**
 * Uploads from stages, downloads by grant, saved artifacts and the report
 * viewer.
 */
export class HostArtifacts {
  /** The upload in progress for each reservation and variant. */
  private readonly publishing = new Map<string, Promise<void>>()

  constructor(private readonly options: ArtifactRoutesOptions) {
    const db = options.cache.db
    // A reservation stages one file per variant; rows from before are the default's.
    if (
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='host_staged'")
        .get() != null &&
      !db
        .prepare('PRAGMA table_info(host_staged)')
        .all()
        .some((column) => column.name === 'variant')
    ) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(`ALTER TABLE host_staged RENAME TO host_staged_old;
        CREATE TABLE host_staged(reservation TEXT NOT NULL, variant TEXT NOT NULL, digest TEXT NOT NULL,
          staged_at INTEGER NOT NULL, PRIMARY KEY(reservation, variant)) STRICT;
        INSERT INTO host_staged SELECT reservation,'',digest,staged_at FROM host_staged_old;
        DROP TABLE host_staged_old;`)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS host_staged(
      reservation TEXT NOT NULL, variant TEXT NOT NULL, digest TEXT NOT NULL, staged_at INTEGER NOT NULL,
      PRIMARY KEY(reservation, variant)) STRICT;
    CREATE TABLE IF NOT EXISTS host_artifacts(
      run TEXT NOT NULL, name TEXT NOT NULL, stage TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL,
      digest TEXT NOT NULL, visible_to TEXT, entry TEXT, storage_key TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(run, name)) STRICT`)
    // A staged publication the master refused for good: its file goes, when
    // this upload stored it and no build uses it (see `discard`).
    options.outbox.onSetAside((kind, payload, code) => {
      if (kind !== 'artifact' || code !== 'refused') return
      let message
      try {
        message = asSetAsideStaged(payload)
      } catch {
        return
      }
      const staged = message.staged
      // Under the slot, so no upload of this variant is midway.
      this.inSlot(`${staged.reservation}/${staged.variant}`, () =>
        this.discard(staged),
      ).catch((error: unknown) => {
        this.options.log?.(
          `Could not discard ${staged.fileKey}: ${(error as Error).message}`,
        )
      })
    })
  }

  /**
   * Forgets a staged file the master refused: its record at once, then the
   * file, logging a delete that fails. Only a file this upload stored
   * (`fresh`) that nothing else uses goes: a key carries its file's digest,
   * so a repeat of the same file shares it: published (a `builds` row),
   * waiting in the outbox for its own confirmation, or sent straight to the
   * master after this one (it recorded the file anew in `host_staged`, so
   * this upload's record is gone). Checked now, not when the upload was
   * staged, and in the upload's slot, so no repeat is midway.
   */
  private discard(staged: StagedFile): void {
    const db = this.options.cache.db
    if (
      !staged.fresh ||
      staged.stagedAt == null ||
      db
        .prepare("SELECT 1 FROM builds WHERE file_key=? AND state<>'deleted'")
        .get(staged.fileKey) != null ||
      db
        .prepare(
          "SELECT 1 FROM host_outbox WHERE kind='artifact' AND delivered_at IS NULL AND refused IS NULL AND json_extract(payload,'$.fileKey')=?",
        )
        .get(staged.fileKey) != null
    )
      return
    try {
      // A later upload of the same file (sent straight to the master, whose
      // build the host may not have yet) recorded it anew: the file is its.
      const forgotten = db
        .prepare(
          'DELETE FROM host_staged WHERE reservation=? AND variant=? AND digest=? AND staged_at=?',
        )
        .run(staged.reservation, staged.variant, staged.digest, staged.stagedAt)
      if (Number(forgotten.changes) === 0) return
    } catch (error) {
      this.options.log?.(
        `Could not forget staged ${staged.fileKey}: ${(error as Error).message}`,
      )
      return
    }
    this.options.objects.delete(staged.fileKey).catch((error: unknown) => {
      this.options.log?.(
        `Could not delete refused upload ${staged.fileKey}: ${(error as Error).message}`,
      )
    })
  }

  private key(): KeyObject {
    const key = this.options.masterKey()
    if (key == null)
      throw new Refused(503, 'This host is not paired with a master')
    return key
  }

  private claims<T extends UploadClaims | GrantClaims | DownloadClaims>(
    token: unknown,
    kind: T['kind'],
  ): T {
    try {
      return verifyClaims<T>(token, this.key(), kind, this.options.cache.now())
    } catch (error) {
      if (error instanceof InvalidClaims) throw new Refused(401, error.message)
      throw error
    }
  }

  /**
   * Tells the master about a staged upload: at once while the link is up,
   * through the outbox otherwise. The master's refusal is final and may
   * discard the file (`discard`); any other error (a timeout, a failure, a
   * closed link) leaves the outbox to settle it, since the master may have
   * published it or may yet. When the master answers with an earlier upload
   * of the same file (a retried stage), this copy goes.
   */
  private async confirm(
    payload: Record<string, unknown> & StagedFile,
  ): Promise<Build | undefined> {
    const link = this.options.link()
    if (this.options.online() && link != null) {
      let answer: unknown
      try {
        answer = await link.request('artifacts.staged', payload)
      } catch (error) {
        if (error instanceof LinkError && error.code === 'refused') {
          this.discard(payload)
          throw new Refused(409, error.message)
        }
        if (error instanceof LinkError && error.code === 'not_allowed')
          throw new Refused(409, error.message)
        answer = undefined
      }
      if (answer !== undefined) {
        const build = asBuild(answer)
        if (build.file_key !== payload.fileKey) this.discard(payload)
        return build
      }
    }
    this.options.outbox.enqueue('artifact', {
      action: 'staged',
      ...payload,
      staged: {
        reservation: payload.reservation,
        variant: payload.variant,
        digest: payload.digest,
        fileKey: payload.fileKey,
        fresh: payload.fresh,
        ...(payload.stagedAt == null ? {} : { stagedAt: payload.stagedAt }),
      },
    })
    void this.options.outbox.flush(this.options.link())
    return undefined
  }

  /**
   * `POST /api/artifacts/:reservation`: a stage's publication, with a grant
   * (the master named its digest and size) or, while the master is away,
   * with the stage's token and the upload fields.
   */
  async publication(req: Request, res: Response): Promise<void> {
    const reservation = String(req.params.reservation)
    if (!/^[0-9a-f]{32}$/.test(reservation))
      throw new Refused(404, 'Unknown reservation')
    const authorization = /^Bearer (\S+)$/.exec(
      req.get('authorization') ?? '',
    )?.[1]
    let expected: {
      run: string
      app: string
      platform: string
      format: Format
      version: string
      buildNumber: string
      variant: string
      digest?: string
      size?: number
      limit: number
    }
    if (authorization != null) {
      const grant = this.claims<GrantClaims>(authorization, 'grant')
      if (grant.reservation !== reservation)
        throw new Refused(401, 'The grant is for another reservation')
      // The master checked the number against the run's block.
      expected = {
        ...grant,
        variant: asVariant(grant.variant),
        limit: grant.size,
      }
    } else {
      const token = this.claims<UploadClaims>(req.get('x-mason-token'), 'stage')
      const listed = token.reservations.find(
        (entry) => entry.id === reservation,
      )
      if (listed == null)
        throw new Refused(403, 'The reservation is not in the stage’s token')
      const format = String(req.get('x-mason-format') ?? '') as Format
      if (!(formatsFor[listed.platform] ?? []).includes(format))
        throw new Refused(400, `A ${listed.platform} build is not ${format}`)
      const buildNumber = String(req.get('x-mason-build-number') ?? '')
      const outside = outsideBlock(
        buildNumber,
        listed.buildNumber,
        listed.block ?? 1,
      )
      if (outside != null) throw new Refused(400, outside)
      let variant: string
      try {
        variant = asVariant(req.get('x-mason-variant'))
      } catch (error) {
        throw new Refused(400, (error as Error).message)
      }
      expected = {
        app: listed.app,
        platform: listed.platform,
        format,
        run: token.run,
        version: String(req.get('x-mason-version') ?? ''),
        buildNumber,
        variant,
        limit: token.bytes,
      }
    }
    // One upload per variant of a reservation at a time, so `used` (and
    // with it whether this upload stored its file) is never read stale.
    await this.inSlot(
      `${reservation}/${expected.variant}`,
      async () => await this.stagePublication(req, res, reservation, expected),
    )
  }

  /**
   * Runs `work` once the uploads and discards before it for this
   * reservation and variant are done, holding the slot until it finishes.
   */
  private async inSlot(
    slot: string,
    work: () => Promise<void> | void,
  ): Promise<void> {
    const before = this.publishing.get(slot)
    let done!: () => void
    const mine = new Promise<void>((resolve) => {
      done = resolve
    })
    this.publishing.set(slot, mine)
    await before
    try {
      await work()
    } finally {
      done()
      if (this.publishing.get(slot) === mine) this.publishing.delete(slot)
    }
  }

  private async stagePublication(
    req: Request,
    res: Response,
    reservation: string,
    expected: {
      run: string
      app: string
      platform: string
      format: Format
      version: string
      buildNumber: string
      variant: string
      digest?: string
      size?: number
      limit: number
    },
  ): Promise<void> {
    const used = this.options.cache.db
      .prepare(
        'SELECT digest FROM host_staged WHERE reservation=? AND variant=?',
      )
      .get(reservation, expected.variant) as { digest: string } | undefined
    const name =
      expected.variant === ''
        ? reservation
        : `${reservation}-${expected.variant}`
    const staging = path.join(
      this.options.dir,
      'storage',
      'staging',
      `${name}-${randomBytes(4).toString('hex')}.${expected.format}`,
    )
    const received = await receive(req, staging, expected.limit)
    try {
      if (
        expected.digest != null &&
        (received.sha256 !== expected.digest || received.size !== expected.size)
      )
        throw new Refused(400, 'The file does not match its grant')
      if (used != null && used.digest !== received.sha256)
        throw new Refused(409, alreadyPublished(expected.variant))
      // IPA, APK and simulator zip identity comes from the package; a desktop package's from the publication and its app.
      const desktop = !packagedFormats.includes(expected.format)
      let identity
      try {
        identity = await packageIdentity(
          staging,
          expected.format,
          desktop
            ? {
                mason: {
                  bundleId: expected.app,
                  version: expected.version,
                  buildNumber: expected.buildNumber,
                },
              }
            : {},
        )
      } catch (error) {
        throw new Refused(400, (error as Error).message)
      }
      if (identity.bundleId !== expected.app)
        throw new Refused(400, 'The package is not the reservation’s app')
      if (identity.buildNumber !== expected.buildNumber)
        throw new Refused(
          400,
          `The package's build number ${identity.buildNumber} is not the reserved ${expected.buildNumber}`,
        )
      // An ad hoc IPA's devices and expiry go with it, so the host offers it only to those devices.
      const devices = this.options.cache.store.config.devices
      const provisioning =
        expected.format === 'ipa' && devices != null
          ? await inspectProvisioning(
              staging,
              devices.trustStoreFile,
              devices.openssl,
            ).catch(() => undefined)
          : undefined
      if (provisioning != null && provisioning.appId !== identity.bundleId)
        throw new Refused(400, 'The provisioning profile is for another app')
      const origin = this.options.cache.store.config.origin
      const published = (build: Build): void => {
        res.status(201).json({
          buildId: build.id,
          url: `${origin}/apps/${build.app_id}`,
          installUrl: `${origin}/apps/${build.app_id}/branches/${Buffer.from(build.branch).toString('base64url')}?platform=${build.platform}`,
          visible: true,
        })
      }
      // A retried stage sending the file its run already published under
      // the same number gets that build; nothing more is stored.
      const earlier = this.options.cache.db
        .prepare(
          "SELECT * FROM builds WHERE run=? AND variant=? AND digest=? AND build_number=? AND bundle_id=? AND state='ready'",
        )
        .get(
          expected.run,
          expected.variant,
          received.sha256,
          identity.buildNumber,
          identity.bundleId,
        )
      if (earlier != null) {
        published(cleanBuild(earlier))
        return
      }
      const fileKey = `${name}-${received.sha256.slice(0, 16)}.${expected.format}`
      await this.options.objects.put(fileKey, staging, received.sha256)
      const stagedAt = this.options.cache.now()
      this.options.cache.db
        .prepare(
          'INSERT OR REPLACE INTO host_staged(reservation,variant,digest,staged_at) VALUES(?,?,?,?)',
        )
        .run(reservation, expected.variant, received.sha256, stagedAt)
      const changelog = req.get('x-mason-changelog')
      const build = await this.confirm({
        reservation,
        variant: expected.variant,
        digest: received.sha256,
        size: received.size,
        format: expected.format,
        version: identity.version,
        buildNumber: identity.buildNumber,
        bundleId: identity.bundleId,
        fileKey,
        ...(changelog == null
          ? {}
          : { changelog: decodeURIComponent(changelog) }),
        ...(provisioning == null ? {} : { provisioning }),
        fresh: used == null,
        stagedAt,
      })
      if (build == null) {
        res.status(202).json({
          staged: true,
          reservation,
          visible: false,
          url: `${origin}/`,
        })
        return
      }
      published(build)
    } finally {
      rmSync(staging, { force: true })
    }
  }

  /** `POST /api/runs/:run/artifacts/:name`: a saved artifact (a tar.gz of the stage's files), with the stage token. */
  async save(req: Request, res: Response): Promise<void> {
    const runId = String(req.params.run)
    const name = String(req.params.name)
    if (!NAME.test(name))
      throw new Refused(
        400,
        'An artifact name is 1–100 letters, digits, dots, dashes or underscores',
      )
    const token = this.claims<UploadClaims>(req.get('x-mason-token'), 'stage')
    if (token.run !== runId)
      throw new Refused(403, 'The token is for another run')
    const kind = String(req.get('x-mason-kind') ?? 'file')
    if (!['file', 'report', 'log', 'data'].includes(kind))
      throw new Refused(400, 'Unknown artifact kind')
    const visibleTo = req.get('x-mason-visible-to')
    if (visibleTo != null && visibleTo !== 'testers')
      throw new Refused(400, 'visibleTo is testers')
    const entry =
      req.get('x-mason-entry') ?? (kind === 'report' ? 'index.html' : undefined)
    if (
      entry != null &&
      (entry.split('/').includes('..') || entry.startsWith('/'))
    )
      throw new Refused(400, 'Invalid report entry')
    const staging = path.join(
      this.options.dir,
      'storage',
      'staging',
      `${runId}-${name}-${randomBytes(4).toString('hex')}.tar.gz`,
    )
    const received = await receive(
      req,
      staging,
      Math.min(token.bytes, RUN_BYTES),
    )
    const storageKey = `runs/${runId}/${name}.tar.gz`
    try {
      await this.options.objects.put(storageKey, staging, received.sha256)
      // A report's files are kept one by one so the viewer serves each.
      if (kind === 'report') {
        const unpacked = `${staging}.d`
        mkdirSync(unpacked, { recursive: true, mode: 0o700 })
        try {
          await run('tar', ['-xzf', staging, '-C', unpacked], {
            env: baseEnvironment(),
          })
          const walk = async (dir: string, prefix: string): Promise<void> => {
            for (const entryName of readdirSync(path.join(unpacked, dir), {
              withFileTypes: true,
            })) {
              const relative =
                dir === '' ? entryName.name : `${dir}/${entryName.name}`
              if (entryName.isDirectory()) await walk(relative, prefix)
              else if (entryName.isFile()) {
                const file = path.join(unpacked, relative)
                const served =
                  base === '' ? relative : relative.slice(base.length + 1)
                await this.options.objects.put(
                  `${prefix}/${served}`,
                  file,
                  digest(Buffer.from(served)),
                )
              }
            }
          }
          // Files saved under one folder (`report/**`) are served from inside it.
          const top = readdirSync(unpacked, { withFileTypes: true })
          const base =
            top.length === 1 && top[0]!.isDirectory() ? top[0]!.name : ''
          await walk(base, `runs/${runId}/${name}/files`)
        } finally {
          rmSync(unpacked, { recursive: true, force: true })
        }
      }
    } finally {
      rmSync(staging, { force: true })
    }
    const record = {
      run: runId,
      stage: token.stage,
      name,
      kind,
      size: received.size,
      digest: received.sha256,
      ...(visibleTo == null ? {} : { visibleTo }),
      ...(entry == null ? {} : { entry }),
      storageKey,
    }
    this.options.cache.db
      .prepare(
        'INSERT OR REPLACE INTO host_artifacts(run,name,stage,kind,size,digest,visible_to,entry,storage_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        runId,
        name,
        token.stage,
        kind,
        received.size,
        received.sha256,
        visibleTo ?? null,
        entry ?? null,
        storageKey,
        this.options.cache.now(),
      )
    this.options.outbox.enqueue('artifact', { action: 'saved', ...record })
    void this.options.outbox.flush(this.options.link())
    res.status(201).json({ name, size: received.size, digest: received.sha256 })
  }

  /**
   * `GET /api/artifacts/download?grant=`: one stored object the master
   * granted. With `offset`, a download continuing after a dropped link, the
   * rest from that byte is answered with 206.
   */
  async download(req: Request, res: Response): Promise<void> {
    const claims = this.claims<DownloadClaims>(req.query.grant, 'download')
    const offset = Number(req.query.offset ?? 0)
    const ranged =
      Number.isSafeInteger(offset) && offset > 0 && offset < claims.size
    const found = await this.options.objects.get(
      claims.key,
      ranged ? { start: offset, end: claims.size - 1 } : undefined,
    )
    if (found == null)
      throw new Refused(404, 'The artifact is no longer stored')
    if (ranged) res.status(206)
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(ranged ? found.size - offset : found.size),
      'X-Mason-Digest': claims.digest,
      ...(ranged ? { 'X-Mason-Offset': String(offset) } : {}),
    })
    await pipeline(found.stream, res)
  }

  /**
   * A stage's publication, saved artifact or download, relayed by the
   * master over the host's link (nodes never reach the host). It runs the
   * route's own handler and answers on the stream as the route would: a
   * JSON header line, `{ status, headers }`, then the body.
   */
  async linkRequest(params: unknown, stream: Stream): Promise<void> {
    const request = (params ?? {}) as {
      method?: unknown
      path?: unknown
      headers?: unknown
      query?: unknown
    }
    const strings = (value: unknown): Record<string, string> =>
      Object.fromEntries(
        Object.entries(
          value != null && typeof value === 'object' ? value : {},
        ).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    const headers = Object.fromEntries(
      Object.entries(strings(request.headers)).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    )
    const query = strings(request.query)
    const route = String(request.path ?? '')
    const publication = /^\/api\/artifacts\/([^/]+)$/.exec(route)
    const saved = /^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)$/.exec(route)
    const body = new PassThrough()
    // A link that closes ends this request alone. Its body may have no
    // reader yet (an upload waiting for the one before it), and its answer
    // then has nowhere to go; an error nobody hears ends the process.
    body.on('error', () => undefined)
    let aborted = false
    stream.once('abort', () => (aborted = true))
    // Credit follows the body's reader: an upload that waits holds a window.
    stream.holdCredit()
    let held = 0
    const grant = (bytes: number): void => {
      const given = Math.min(bytes, held)
      held -= given
      if (!aborted) stream.grant(given)
    }
    stream.on('data', (chunk: Buffer) => {
      held += chunk.length
      body.write(chunk, () => grant(chunk.length))
    })
    // A body destroyed by a failed write never calls back for what it held:
    // the sender gets that credit here, to come to its end and the answer.
    body.once('close', () => grant(held))
    stream.once('end', () => body.end())
    stream.once('abort', (reason: string) => body.destroy(new Error(reason)))
    let status = 200
    const answerHeaders: Record<string, string> = {}
    let sent = false
    const head = async (): Promise<void> => {
      if (sent) return
      sent = true
      await stream.write(
        Buffer.from(JSON.stringify({ status, headers: answerHeaders }) + '\n'),
      )
    }
    const res = new Writable({
      write(chunk: Buffer, _encoding, callback): void {
        head()
          .then(async () => await stream.write(chunk))
          .then(() => callback(), callback)
      },
      final(callback): void {
        head().then(() => {
          stream.end()
          callback()
        }, callback)
      },
    })
    res.on('error', () => undefined)
    Object.defineProperty(res, 'headersSent', { get: () => sent })
    Object.assign(res, {
      status: (code: number) => {
        status = code
        return res
      },
      set: (values: Record<string, string>) => {
        Object.assign(answerHeaders, values)
        return res
      },
      json: (value: unknown) => {
        answerHeaders['Content-Type'] = 'application/json'
        res.end(JSON.stringify(value))
        return res
      },
    })
    const req = Object.assign(body, {
      method: String(request.method ?? ''),
      params:
        publication != null
          ? { reservation: decodeURIComponent(publication[1]!) }
          : saved != null
            ? {
                run: decodeURIComponent(saved[1]!),
                name: decodeURIComponent(saved[2]!),
              }
            : {},
      query,
      headers,
      get: (name: string) => headers[name.toLowerCase()],
    }) as unknown as Request
    const response = res as unknown as Response
    try {
      if (request.method === 'POST' && publication != null)
        await this.publication(req, response)
      else if (request.method === 'POST' && saved != null)
        await this.save(req, response)
      else if (request.method === 'GET' && route === '/api/artifacts/download')
        await this.download(req, response)
      else throw new Refused(404, 'Not an artifact request')
    } catch (error) {
      if (aborted) return
      // A file that failed before its first byte has destroyed the answer
      // too: the worker asks again, as for one cut off later.
      if (sent || res.destroyed) {
        stream.abort((error as Error).message)
        return
      }
      const known = error instanceof Refused
      response
        .status(known ? error.status : 500)
        .json({ error: known ? error.message : 'The request failed' })
      // What was sent before the refusal arrived is read and dropped.
      body.resume()
    }
  }

  routes(accounts: Parameters<typeof sessionContext>[1]): Router {
    const router = Router()
    const handle =
      (
        body: (req: Request, res: Response) => Promise<void>,
      ): express.RequestHandler =>
      (req, res) => {
        body(req, res).catch((error: unknown) => {
          if (res.headersSent) {
            res.destroy()
            return
          }
          const known = error instanceof Refused
          res
            .status(known ? error.status : 500)
            .json({ error: known ? error.message : 'The request failed' })
        })
      }
    router.post(
      '/api/artifacts/:reservation',
      handle(async (req, res) => await this.publication(req, res)),
    )
    router.post(
      '/api/runs/:run/artifacts/:name',
      handle(async (req, res) => await this.save(req, res)),
    )
    router.get(
      '/api/artifacts/download',
      handle(async (req, res) => await this.download(req, res)),
    )
    const lookup = (
      req: Request,
    ): { storage_key: string; kind: string; entry: string | null } => {
      const context = sessionContext(req, accounts)
      if (context == null) throw new Refused(401, 'Sign in required')
      const row = this.options.cache.db
        .prepare(
          'SELECT storage_key,kind,entry,visible_to FROM host_artifacts WHERE run=? AND name=?',
        )
        .get(String(req.params.run), String(req.params.name)) as
        | {
            storage_key: string
            kind: string
            entry: string | null
            visible_to: string | null
          }
        | undefined
      const role = (
        this.options.cache.db
          .prepare('SELECT role FROM accounts WHERE id=?')
          .get(context.account.id) as { role: string }
      ).role
      if (row == null || (role === 'tester' && row.visible_to !== 'testers'))
        throw new Refused(404, 'No such artifact')
      return row
    }
    router.get(
      '/api/runs/:run/artifacts',
      handle(async (req, res) => {
        const context = sessionContext(req, accounts)
        if (context == null) throw new Refused(401, 'Sign in required')
        const role = (
          this.options.cache.db
            .prepare('SELECT role FROM accounts WHERE id=?')
            .get(context.account.id) as { role: string }
        ).role
        const rows = this.options.cache.db
          .prepare(
            'SELECT name,stage,kind,size,digest,visible_to,entry,created_at FROM host_artifacts WHERE run=? ORDER BY name',
          )
          .all(String(req.params.run)) as Array<Record<string, unknown>>
        res.json(
          rows.filter(
            (row) => role !== 'tester' || row.visible_to === 'testers',
          ),
        )
      }),
    )
    router.get(
      '/runs/:run/artifacts/:name',
      handle(async (req, res) => {
        const row = lookup(req)
        const found = await this.options.objects.get(row.storage_key)
        if (found == null)
          throw new Refused(404, 'The artifact is no longer stored')
        res.set({
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${String(req.params.name)}.tar.gz"`,
          'Content-Length': String(found.size),
        })
        await pipeline(found.stream, res)
      }),
    )
    // The report viewer: a saved HTML report under its run, sandboxed so it can neither script the host nor read its cookies.
    router.get(
      /^\/runs\/([^/]+)\/artifacts\/([^/]+)\/view(?:\/(.*))?$/,
      handle(async (req, res) => {
        req.params.run = String((req.params as Record<string, string>)[0])
        req.params.name = String((req.params as Record<string, string>)[1])
        const row = lookup(req)
        if (row.kind !== 'report') throw new Refused(404, 'Not a report')
        const file =
          String((req.params as Record<string, string>)[2] ?? '') ||
          row.entry ||
          'index.html'
        if (
          file
            .split('/')
            .some((part) => part === '..' || part === '' || part === '.')
        )
          throw new Refused(404, 'No such file')
        const found = await this.options.objects.get(
          `runs/${req.params.run}/${req.params.name}/files/${file}`,
        )
        if (found == null) throw new Refused(404, 'No such file')
        const types: Record<string, string> = {
          html: 'text/html',
          css: 'text/css',
          js: 'text/javascript',
          json: 'application/json',
          png: 'image/png',
          svg: 'image/svg+xml',
          txt: 'text/plain',
          xml: 'application/xml',
        }
        res.set({
          'Content-Type':
            types[file.split('.').pop() ?? ''] ?? 'application/octet-stream',
          'Content-Security-Policy':
            "sandbox; default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
          'Content-Length': String(found.size),
        })
        await pipeline(found.stream, res)
      }),
    )
    return router
  }

  /** Builds the master marked `deleting` and saved artifacts it expired: the files go, then the outbox says so once. */
  async cleanup(): Promise<void> {
    const db = this.options.cache.db
    for (const row of db
      .prepare("SELECT id,file_key FROM builds WHERE state='deleting'")
      .all() as Array<{ id: number; file_key: string }>) {
      await this.options.objects.delete(row.file_key)
      db.prepare("UPDATE builds SET state='deleted' WHERE id=?").run(row.id)
      this.options.outbox.enqueue('artifact', {
        action: 'deleted',
        build: row.id,
      })
    }
    for (const row of db
      .prepare(
        'SELECT job_id,name,storage_key FROM run_artifacts WHERE deleting=1',
      )
      .all() as Array<{ job_id: string; name: string; storage_key: string }>) {
      await this.options.objects.delete(row.storage_key)
      for (const key of db
        .prepare('SELECT key FROM host_objects WHERE key LIKE ?')
        .all(`runs/${row.job_id}/${row.name}/files/%`) as Array<{
        key: string
      }>)
        await this.options.objects.delete(key.key)
      db.prepare('DELETE FROM host_artifacts WHERE run=? AND name=?').run(
        row.job_id,
        row.name,
      )
      db.prepare(
        'UPDATE run_artifacts SET deleting=2 WHERE job_id=? AND name=?',
      ).run(row.job_id, row.name)
      this.options.outbox.enqueue('artifact', {
        action: 'deleted',
        run: row.job_id,
        name: row.name,
      })
    }
    void this.options.outbox.flush(this.options.link())
  }
}
