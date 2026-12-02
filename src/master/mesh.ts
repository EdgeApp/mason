import { createPublicKey, type KeyObject } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { newEcKey, issueMeshLeaf, meshKey, spkiBase64 } from '../node/x509.js'
import { semverCore } from '../shared/cliVersion.js'
import type {
  MeshCertificateView,
  MeshMemberView,
  MeshStatus,
} from '../shared/api/mesh.js'
import { version as masonVersion } from '../version.js'
import type { MasterDatabase } from './database.js'
import type { MeshCa, MeshCaRow } from './meshCa.js'
import { IN_PROCESS, type NodeRegistry } from './nodes.js'

/** How often the master checks every connected member's certificate, and its own. */
export const RENEW_CHECK_MINUTES = 15
/** How far back a certificate's `notBefore` is set, for clocks a little behind. */
export const BACKDATE_MS = 5 * 60_000
/** How long an expired certificate's row is kept. */
export const PRUNE_AFTER_MS = 24 * 60 * 60_000

/**
 * Whether a member of Mason `peer` interoperates with this master's Mason
 * `local`, as the engine's `hub.MasonCompatible` rules: both
 * `major.minor.patch` (a pre-release ignored), the same major, minors at
 * most one apart. Returns why not, or undefined.
 */
export function meshCompatible(
  local: string,
  peer: string,
): string | undefined {
  const l = semverCore(local)
  if (l == null) return `unreadable version ${JSON.stringify(local)}`
  const p = semverCore(peer)
  if (p == null) return `unreadable version ${JSON.stringify(peer)}`
  if (l[0] !== p[0]) return 'another major version'
  if (Math.abs(l[1] - p[1]) > 1) return 'more than one minor version apart'
  return undefined
}

interface CertificateRow {
  serial: string
  node_fingerprint: string
  mesh_name: string
  public_key: string
  not_before: number
  not_after: number
  issued_at: number
  revoked_at: number | null
}

/** A certificate the master issued, as it hands it to its holder. */
export interface IssuedCertificate extends MeshCertificateView {
  /** PEM. */
  certificate: string
}

/**
 * The cluster mesh on the master: mesh certificates for every member, its
 * own included, issued by the cluster CA, renewed while the member is
 * connected, and the mesh's state for `GET /api/v2/mesh`.
 *
 * A member gets a new certificate when it has none from the current CA,
 * when its public key or mesh name changed, when less than half of its
 * lifetime is left, or when `offlineGraceHours` changed since it was
 * issued. Each lasts `offlineGraceHours` from now, from five minutes ago.
 */
export class ClusterMesh {
  /**
   * Each member's newest certificate issued since the master started, by
   * fingerprint: what is handed to its holder. A newer one replaces it, and
   * the hourly prune drops it with its row.
   */
  private readonly issued = new Map<
    string,
    { serial: string; certificate: string }
  >()
  private timer: NodeJS.Timeout | undefined
  private ownKey: KeyObject | undefined
  constructor(
    private readonly options: {
      master: MasterDatabase
      registry: NodeRegistry
      ca: MeshCa
      /** The master's fingerprint, which its own certificate rows carry. */
      fingerprint: string
      /** The cluster's `offlineGraceHours` (1–720). */
      graceHours: () => number
      /** The master's data directory, which holds its mesh key; a key in memory without one. */
      dataDir?: string
      log: (line: string) => void
    },
  ) {}
  private get db(): DatabaseSync {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }

  /** The master's own mesh key: `<data>/mesh/key.pem`, made once. */
  private masterKey(): KeyObject {
    this.ownKey ??=
      this.options.dataDir == null
        ? newEcKey().privateKey
        : meshKey(this.options.dataDir)
    return this.ownKey
  }

  /** Issues the master's own certificate now, and every `RENEW_CHECK_MINUTES` checks every certificate. */
  start(): void {
    this.check()
    this.timer = setInterval(() => {
      this.check()
    }, RENEW_CHECK_MINUTES * 60_000)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  /**
   * The renewal check: the master's own certificate, and that of every
   * connected member whose key the master knows (its last certificate's).
   */
  check(): void {
    try {
      this.issueOwn()
      for (const node of this.options.registry.list()) {
        if (!node.connected || node.meshName == null) continue
        const last = this.latest(node.fingerprint)
        if (last == null) continue
        this.certify(node.fingerprint, node.meshName, last.public_key)
      }
    } catch (error) {
      this.options.log(
        `mesh: the certificate check failed: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /** The master's own certificate, from its mesh key; none until the CA exists. */
  issueOwn(): IssuedCertificate | undefined {
    const ca = this.options.ca.row()
    if (ca == null) return undefined
    return this.certify(
      this.options.fingerprint,
      ca.masterName,
      spkiBase64(this.masterKey()),
    )
  }

  /**
   * A member's current certificate, issued anew when it needs one. The key
   * is the member's public key (SPKI DER, base64). None until the CA exists.
   */
  certify(
    fingerprint: string,
    meshName: string,
    publicKey: string,
  ): IssuedCertificate | undefined {
    const ca = this.options.ca.row()
    if (ca == null) return undefined
    const current = this.latest(fingerprint)
    const certificate =
      current == null ? undefined : this.pem(fingerprint, current.serial)
    if (
      current != null &&
      certificate != null &&
      !this.needsNew(current, ca, meshName, publicKey)
    )
      return { ...view(current), certificate }
    return this.issue(ca, fingerprint, meshName, publicKey)
  }

  /** A member's certificate PEM by serial, while it is the one held for it. */
  private pem(fingerprint: string, serial: string): string | undefined {
    const held = this.issued.get(fingerprint)
    return held?.serial === serial ? held.certificate : undefined
  }

  /** Why a member's current certificate is replaced, or undefined to keep it. */
  needsNew(
    current: CertificateRow,
    ca: MeshCaRow,
    meshName: string,
    publicKey: string,
  ): string | undefined {
    const now = this.now()
    const lifetime = current.not_after - current.not_before
    if (current.issued_at < ca.createdAt) return 'from another CA'
    if (current.public_key !== publicKey) return 'a new key'
    if (current.mesh_name !== meshName) return 'a new mesh name'
    if (
      Math.round((lifetime - BACKDATE_MS) / 3_600_000) !==
      this.options.graceHours()
    )
      return 'a new offlineGraceHours'
    if (current.not_after - now < lifetime / 2) return 'half its lifetime'
    return undefined
  }

  private issue(
    ca: MeshCaRow,
    fingerprint: string,
    meshName: string,
    publicKey: string,
  ): IssuedCertificate {
    const now = this.now()
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    })
    const leaf = issueMeshLeaf(
      ca,
      meshName,
      key,
      now - BACKDATE_MS,
      now + this.options.graceHours() * 3_600_000,
    )
    this.db
      .prepare(
        'INSERT INTO mesh_certificates(serial,node_fingerprint,mesh_name,public_key,not_before,not_after,issued_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        leaf.serial,
        fingerprint,
        meshName,
        publicKey,
        leaf.notBefore,
        leaf.notAfter,
        now,
      )
    this.issued.set(fingerprint, {
      serial: leaf.serial,
      certificate: leaf.certificate,
    })
    this.options.log(
      `mesh: certificate ${leaf.serial} for ${meshName} until ${new Date(leaf.notAfter).toISOString()}`,
    )
    return leaf
  }

  /** A member's newest unrevoked certificate row. */
  latest(fingerprint: string): CertificateRow | undefined {
    return this.db
      .prepare(
        'SELECT * FROM mesh_certificates WHERE node_fingerprint=? AND revoked_at IS NULL ORDER BY issued_at DESC, rowid DESC LIMIT 1',
      )
      .get(fingerprint) as CertificateRow | undefined
  }

  /**
   * Drops the rows of certificates expired more than a day ago (the hourly
   * tick), and the held certificates whose rows went.
   */
  prune(): void {
    this.db
      .prepare('DELETE FROM mesh_certificates WHERE not_after < ?')
      .run(this.now() - PRUNE_AFTER_MS)
    const kept = this.db.prepare(
      'SELECT 1 FROM mesh_certificates WHERE serial=?',
    )
    for (const [fingerprint, held] of this.issued)
      if (kept.get(held.serial) == null) this.issued.delete(fingerprint)
  }

  /** A member's certificate from the current CA, unexpired. */
  private current(
    fingerprint: string,
    ca: MeshCaRow | undefined,
  ): MeshCertificateView | undefined {
    if (ca == null) return undefined
    const row = this.latest(fingerprint)
    if (
      row == null ||
      row.issued_at < ca.createdAt ||
      row.not_after <= this.now()
    )
      return undefined
    return view(row)
  }

  /** What `GET /api/v2/mesh` and `mesh.status` answer: never a key. */
  status(): MeshStatus {
    const ca = this.options.ca.row()
    const { state, reason } = this.options.ca.state()
    const members: MeshMemberView[] = []
    if (ca != null) {
      const certificate = this.current(this.options.fingerprint, ca)
      members.push({
        name: ca.masterName,
        role: 'master',
        fingerprint: this.options.fingerprint,
        addr: '',
        version: masonVersion,
        via: 'direct',
        ...(certificate == null ? {} : { certificate }),
        connected: true,
        meshReady: certificate != null,
      })
    }
    for (const node of this.options.registry.list()) {
      if (node.host === IN_PROCESS || node.meshName == null) continue
      const certificate = this.current(node.fingerprint, ca)
      const refused = meshCompatible(masonVersion, node.version)
      members.push({
        name: node.meshName,
        role: node.role,
        fingerprint: node.fingerprint,
        addr: '',
        version: node.version,
        via: 'direct',
        ...(certificate == null ? {} : { certificate }),
        connected: node.connected,
        meshReady: certificate != null,
        ...(refused == null ? {} : { refused }),
      })
    }
    const revoked = (
      this.db
        .prepare(
          'SELECT serial,mesh_name,revoked_at,not_after FROM mesh_certificates WHERE revoked_at IS NOT NULL AND not_after > ? ORDER BY revoked_at, serial',
        )
        .all(this.now()) as Array<{
        serial: string
        mesh_name: string
        revoked_at: number
        not_after: number
      }>
    ).map((row) => ({
      serial: row.serial,
      name: row.mesh_name,
      revokedAt: row.revoked_at,
      notAfter: row.not_after,
    }))
    const view = this.options.ca.view()
    return {
      state,
      ...(reason == null ? {} : { reason }),
      ...(view == null ? {} : { ca: view }),
      members,
      revoked,
    }
  }
}

const view = (row: CertificateRow): MeshCertificateView => ({
  serial: row.serial,
  notBefore: row.not_before,
  notAfter: row.not_after,
})
