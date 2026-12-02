import { hostname } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { nodeName } from '../node/engine.js'
import { caFingerprint, createMeshCa } from '../node/x509.js'
import type { MeshState } from '../shared/api/mesh.js'
import { RETRY_MINUTES, type BackupTimers, type Backups } from './backup.js'
import type { MasterDatabase } from './database.js'
import { freeMeshName, holdMasterMeshName, MASTER_MESH } from './nodes.js'

/** The `mesh_ca` row: the cluster CA, its key, and the master's mesh name. */
export interface MeshCaRow {
  masterName: string
  certificate: string
  privateKey: string
  createdAt: number
}

/** The notice while the CA waits for its backup; the reason follows. */
export const MESH_CA_PENDING = 'The cluster mesh is waiting for a backup'
/** The notice while the CA is saved without a backup. */
export const MESH_CA_UNBACKED =
  'The mesh CA is not backed up: configure backups. A master restored without it reissues every mesh certificate'

const realTimers: BackupTimers = {
  set: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref()
    return handle
  },
  clear: (handle) => {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

/** Writes the CA's row, to the live database or a backup's snapshot copy. */
function insert(db: DatabaseSync, row: MeshCaRow): void {
  db.prepare(
    'INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(1,?,?,?,?)',
  ).run(row.masterName, row.certificate, row.privateKey, row.createdAt)
}

/**
 * The cluster's mesh CA, one ECDSA P-256 key and certificate in `mesh_ca`.
 * With backups configured it is saved only after a backup holding it has
 * been pushed, as project secrets are (`backups.change()`); a push that
 * fails saves nothing and is retried on backup's retry schedule and at once
 * after any backup that succeeds. Without backups it is saved at once,
 * unbacked, with a warning until a backup holds it. Once made it never
 * changes. Its key is never logged nor answered.
 */
export class MeshCa {
  /** The `ensure()` in progress, which every other call joins. */
  private running: Promise<MeshCaRow | undefined> | undefined
  /** Why the last attempt saved nothing (`pending`). */
  private reason: string | undefined
  private failures = 0
  private retry: unknown
  private unsubscribe: (() => void) | undefined
  /** Whether the CA was saved unbacked and no backup has held it yet. */
  private awaitingBackup = false
  private stopped = false
  /** Whether `onSaved` was called. */
  private announced = false
  constructor(
    private readonly options: {
      master: MasterDatabase
      backups: Backups
      /** The master's fingerprint: its first 8 characters name the CA. */
      fingerprint: string
      /** The master's host name, which its mesh name is made from; `os.hostname()` by default. */
      hostname?: string
      log: (line: string) => void
      timers?: BackupTimers
      /** Called once the CA is saved, by whichever path. */
      onSaved?: () => void
    },
  ) {}
  private get db(): DatabaseSync {
    return this.options.master.db
  }
  private get timers(): BackupTimers {
    return this.options.timers ?? realTimers
  }

  /** The CA's row, when it is saved. */
  row(): MeshCaRow | undefined {
    const found = this.db
      .prepare(
        'SELECT master_name,certificate,private_key,created_at FROM mesh_ca WHERE id=1',
      )
      .get() as
      | {
          master_name: string
          certificate: string
          private_key: string
          created_at: number
        }
      | undefined
    return found == null
      ? undefined
      : {
          masterName: found.master_name,
          certificate: found.certificate,
          privateKey: found.private_key,
          createdAt: found.created_at,
        }
  }

  /**
   * Whether a backup holds the CA: a backup run that started at or after it
   * was made succeeded or found nothing changed.
   */
  backedUp(row = this.row()): boolean {
    if (row == null) return false
    return (
      this.db
        .prepare(
          "SELECT 1 FROM backup_runs WHERE status IN ('succeeded','unchanged') AND started_at >= ?",
        )
        .get(row.createdAt) != null
    )
  }

  /** Where the CA stands, and why when it is not `ready`. */
  state(): { state: MeshState; reason?: string } {
    const row = this.row()
    if (row == null)
      return {
        state: 'pending',
        reason:
          this.reason == null
            ? 'The mesh CA is not made yet'
            : `Not saved: the backup could not be pushed (${this.reason})`,
      }
    if (this.backedUp(row)) return { state: 'ready' }
    return { state: 'unbacked', reason: MESH_CA_UNBACKED }
  }

  /** The CA as `GET /api/v2/mesh` shows it: never its key. */
  view():
    | {
        fingerprint: string
        createdAt: number
        masterName: string
        backedUp: boolean
      }
    | undefined {
    const row = this.row()
    if (row == null) return undefined
    return {
      fingerprint: caFingerprint(row.certificate),
      createdAt: row.createdAt,
      masterName: row.masterName,
      backedUp: this.backedUp(row),
    }
  }

  /** The master's notice about the CA, while it is not `ready`. */
  notice(): string | undefined {
    const { state, reason } = this.state()
    if (state === 'unbacked') return MESH_CA_UNBACKED
    if (state === 'pending' && this.reason != null)
      return `${MESH_CA_PENDING}: ${reason}`
    return undefined
  }

  /**
   * Makes and saves the CA unless it exists. A call while one runs joins
   * it, so a CA is made at most once.
   */
  ensure(): Promise<MeshCaRow | undefined> {
    if (this.running != null) return this.running
    const running = this.run().finally(() => {
      if (this.running === running) this.running = undefined
    })
    this.running = running
    return running
  }

  /** Cancels the retry and stops listening to backups. */
  stop(): void {
    this.stopped = true
    this.cancelRetry()
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  /** A new key and certificate, and the master's mesh name; logged without the key. */
  private make(): MeshCaRow {
    const now = this.options.master.now()
    // The fingerprint's own characters, after its `mldsa65:` scheme.
    const id = this.options.fingerprint.replace(/^[a-z0-9]+:/, '').slice(0, 8)
    const ca = createMeshCa(`Mason mesh CA ${id}`, now)
    const row: MeshCaRow = {
      masterName: freeMeshName(
        this.db,
        nodeName(this.options.hostname ?? hostname()),
        MASTER_MESH,
      ),
      certificate: ca.certificate,
      privateKey: ca.privateKey,
      createdAt: now,
    }
    this.options.log(`mesh CA: made ${caFingerprint(row.certificate)}`)
    return row
  }

  private async run(): Promise<MeshCaRow | undefined> {
    const existing = this.row()
    if (existing != null) {
      this.saved()
      this.watchUnbacked(existing)
      return existing
    }
    if (this.stopped) return undefined
    if (this.options.backups.status().configured !== true) {
      const row = this.make()
      insert(this.db, row)
      this.options.log('mesh CA: saved unbacked: no backups configured')
      this.saved()
      this.watchUnbacked(row)
      return row
    }
    try {
      const row = await this.options.backups.change(async (push) => {
        // A change queued before this one may have saved a CA.
        const saved = this.row()
        if (saved != null) return saved
        const made = this.make()
        // The name is the master's from now: a node pairing or relinking
        // during the push must not be given it too.
        holdMasterMeshName(this.db, made.masterName)
        try {
          await push((copy) => {
            insert(copy, made)
          })
          this.options.log('mesh CA: backup pushed')
          insert(this.db, made)
        } finally {
          holdMasterMeshName(this.db, undefined)
        }
        this.options.log('mesh CA: saved')
        return made
      })
      this.saved()
      return row
    } catch (error) {
      if (this.row() != null) {
        this.saved()
        return this.row()
      }
      this.failed(error)
      return undefined
    }
  }

  /** The CA is saved: no retry, and no listener for a pending CA. */
  private saved(): void {
    const wasPending = this.reason != null || this.failures > 0
    this.reason = undefined
    this.failures = 0
    this.cancelRetry()
    if (!this.awaitingBackup) {
      this.unsubscribe?.()
      this.unsubscribe = undefined
    }
    if (!this.announced || wasPending) {
      this.announced = true
      this.options.onSaved?.()
    }
  }

  /** A CA saved unbacked: logs "backed up" when a backup first holds it. */
  private watchUnbacked(row: MeshCaRow): void {
    if (this.backedUp(row) || this.awaitingBackup) return
    this.awaitingBackup = true
    this.listen(() => {
      if (!this.backedUp(row)) return
      this.awaitingBackup = false
      this.options.log('mesh CA: backed up')
      this.unsubscribe?.()
      this.unsubscribe = undefined
    })
  }

  /** Nothing saved: the notice, the log line, the retry, and a retry at once after any backup that succeeds. */
  private failed(error: unknown): void {
    const message = (error as Error)?.message ?? String(error)
    this.reason = message
    this.failures++
    const minutes =
      RETRY_MINUTES[Math.min(this.failures, RETRY_MINUTES.length) - 1]!
    this.options.log(
      `mesh CA: not saved: ${message}; retrying in ${minutes} min`,
    )
    if (this.stopped) return
    this.cancelRetry()
    this.retry = this.timers.set(() => {
      this.retry = undefined
      void this.ensure()
    }, minutes * 60_000)
    this.listen(() => {
      void this.ensure()
    })
  }

  private listen(listener: () => void): void {
    if (this.unsubscribe != null || this.stopped) return
    this.unsubscribe = this.options.backups.onSucceeded(listener)
  }

  private cancelRetry(): void {
    if (this.retry == null) return
    this.timers.clear(this.retry)
    this.retry = undefined
  }
}
