import ssh2 from 'ssh2'
import type { Backups } from '../backup.js'
import type { MasterDatabase } from '../database.js'
import type { Actor } from '../roles.js'
import {
  storeSetting,
  type Settings,
  type SettingsArea,
  type SettingValue,
} from '../settings.js'
import {
  certificateLine,
  ed25519Bytes,
  fingerprint,
  makeCertificate,
} from './sshCert.js'

const { utils } = ssh2

/** The `sshCa` area: the user CA and the relay's host key. */
export interface SshCaSetting {
  publicKey: string
  privateKey: string
  hostPublicKey: string
  hostPrivateKey: string
}

/** The notice while the CA exists and backups are not configured. */
export const UNBACKED_CA =
  'The SSH CA is not backed up: configure backups in Settings → Backups'

/** The actor the master's own CA writes are audited as. */
const masterActor: Actor = { role: 'admin', label: 'master' }

/**
 * The `sshCa` settings area. Only the master writes it, through
 * `SshCa.ensure()`: an API write is always refused. Its private keys are
 * secrets, never read back.
 */
export const sshCaArea: SettingsArea = {
  secrets: ['privateKey', 'hostPrivateKey'],
  validate: (): never => {
    throw new Error('The master makes its SSH CA')
  },
}

/** One issued certificate, as the trade answers it and the records see it. */
export interface IssuedCertificate {
  certificate: string
  serial: number
  machine: string
  principal: string
  keyFingerprint: string
  /** Milliseconds since the epoch. */
  validAfter: number
  validBefore: number
  issuedAt: number
}

/** A row of `ssh_certificates`. */
export interface CertificateRow {
  serial: number
  machine: string
  principal: string
  key_fingerprint: string
  valid_after: number
  valid_before: number
  issued_at: number
  revoked_at: number | null
}

export interface SshCaOptions {
  database: MasterDatabase
  settings: Settings
  backups: Pick<Backups, 'change' | 'status'>
}

/**
 * The SSH user CA and the relay's host key. With backups configured the
 * keys are made inside a backup change: pushed in a backup first, saved
 * only once that push succeeded. Without backups they are saved at once,
 * unbacked, and the master says so until backups are configured.
 */
export class SshCa {
  private pending: Promise<SshCaSetting> | undefined
  constructor(private readonly options: SshCaOptions) {}

  /** The stored CA, or none yet. */
  stored(): SshCaSetting | undefined {
    const value = this.options.settings.value('sshCa') as
      | Partial<SshCaSetting>
      | undefined
    return value?.privateKey == null ? undefined : (value as SshCaSetting)
  }

  /** The notice while the CA exists unbacked; undefined otherwise. */
  notice(): string | undefined {
    return this.stored() != null && !this.options.backups.status().configured
      ? UNBACKED_CA
      : undefined
  }

  /** The CA, made once; concurrent callers share one making. */
  async ensure(): Promise<SshCaSetting> {
    const stored = this.stored()
    if (stored != null) return stored
    this.pending ??= this.make().finally(() => {
      this.pending = undefined
    })
    return await this.pending
  }

  private async make(): Promise<SshCaSetting> {
    const { database, backups } = this.options
    const fresh = (): SshCaSetting => {
      const ca = utils.generateKeyPairSync('ed25519', {
        comment: 'mason ssh ca',
      })
      const host = utils.generateKeyPairSync('ed25519', {
        comment: 'mason relay',
      })
      return {
        publicKey: ca.public,
        privateKey: ca.private,
        hostPublicKey: host.public,
        hostPrivateKey: host.private,
      }
    }
    const value = (setting: SshCaSetting): SettingValue => ({ ...setting })
    if (!backups.status().configured) {
      const setting = fresh()
      database.transaction(() => {
        if (this.stored() == null)
          storeSetting(
            database.db,
            'sshCa',
            value(setting),
            masterActor,
            database.now(),
          )
      })
      return this.stored()!
    }
    return await backups.change(async (push) => {
      // Another change may have made it while this one waited.
      const made = this.stored()
      if (made != null) return made
      const setting = fresh()
      await push((copy) =>
        storeSetting(
          copy,
          'sshCa',
          value(setting),
          masterActor,
          database.now(),
        ),
      )
      database.transaction(() => {
        storeSetting(
          database.db,
          'sshCa',
          value(setting),
          masterActor,
          database.now(),
        )
      })
      return setting
    })
  }

  /**
   * Issues the next serial for a machine to a principal's ed25519 key, and
   * audits it as `ssh.certificate`, in one transaction.
   */
  async issue(options: {
    actor: Actor
    machine: string
    publicKey: string
    hours: number
  }): Promise<IssuedCertificate> {
    const ca = await this.ensure()
    const { database } = this.options
    const keyBlob = utils.parseKey(options.publicKey)
    if (keyBlob instanceof Error) throw new Error('The public key is not valid')
    ed25519Bytes(options.publicKey)
    const keyFingerprint = fingerprint(keyBlob.getPublicSSH())
    const principal = options.actor.label
    const now = database.now()
    const validAfter = now - 5 * 60_000
    const validBefore = now + options.hours * 3_600_000
    const serial = database.transaction(() => {
      const next = (
        database.db
          .prepare(
            'SELECT COALESCE(MAX(serial),0)+1 AS serial FROM ssh_certificates',
          )
          .get() as { serial: number }
      ).serial
      database.db
        .prepare(
          'INSERT INTO ssh_certificates(serial,machine,principal,key_fingerprint,valid_after,valid_before,issued_at) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          next,
          options.machine,
          principal,
          keyFingerprint,
          validAfter,
          validBefore,
          now,
        )
      database.audit(options.actor, 'ssh.certificate', options.machine)
      return next
    })
    const keyId = `${principal}/${options.machine}`
    const blob = makeCertificate({
      caPrivateKey: ca.privateKey,
      publicKey: options.publicKey,
      serial,
      keyId,
      principals: [options.machine],
      validAfter,
      validBefore,
    })
    return {
      certificate: certificateLine(blob, keyId),
      serial,
      machine: options.machine,
      principal,
      keyFingerprint,
      validAfter,
      validBefore,
      issuedAt: now,
    }
  }

  /** A serial's row, when one was issued. */
  row(serial: bigint | number): CertificateRow | undefined {
    if (BigInt(serial) > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    return this.options.database.db
      .prepare('SELECT * FROM ssh_certificates WHERE serial=?')
      .get(Number(serial)) as CertificateRow | undefined
  }
}
