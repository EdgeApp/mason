import { createPublicKey, X509Certificate, type KeyObject } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { asNumber, asObject, asOptional, asString } from 'cleaners'
import { LinkError, type Link } from '../link/link.js'
import {
  newEcKey,
  issueMeshLeaf,
  meshKey,
  serialText,
  spkiBase64,
  verifyMeshLeaf,
} from '../node/x509.js'
import { semverCore } from '../shared/cliVersion.js'
import type {
  MeshCertificateView,
  MeshMemberView,
  MeshPeer,
  MeshRenamePreview,
  MeshStatus,
  MeshUpdate,
} from '../shared/api/mesh.js'
import { version as masonVersion } from '../version.js'
import type { MasterDatabase } from './database.js'
import type { Actor } from './roles.js'
import type { MeshCa, MeshCaRow } from './meshCa.js'
import {
  IN_PROCESS,
  isMeshName,
  MASTER_MESH,
  meshNameTaken,
  type NodeRecord,
  type NodeRegistry,
} from './nodes.js'

/** How often the master checks every connected member's certificate, and its own. */
export const RENEW_CHECK_MINUTES = 15
/** How far back a certificate's `notBefore` is set, for clocks a little behind. */
export const BACKDATE_MS = 5 * 60_000
/** How long an expired certificate's row is kept. */
export const PRUNE_AFTER_MS = 24 * 60 * 60_000
/** The wait before the peer list is pushed, so a burst of changes is pushed once. */
export const PUSH_DEBOUNCE_MS = 200
/**
 * A relayed member's address in the peer list, before its mesh port: it
 * never resolves (RFC 2606's `.invalid`), and the engine's relay transport
 * ignores it, but the engine dials, and takes bulk links to, only a peer
 * with an address.
 */
export const RELAY_ADDR = 'https://relay.invalid'

/**
 * The address the master relays a node's mesh links through, for a node no
 * peer can dial: a test machine's (`machine:<id>`), through the SSH relay,
 * and a VM-host pool machine's (`vm:<name>`, a Tart VM on softnet or a
 * Proxmox VM, by NAT or its own address), through its VM host's link.
 */
export function relayed(node: Pick<NodeRecord, 'host'>): string | undefined {
  return node.host.startsWith('machine:') || node.host.startsWith('vm:')
    ? node.host
    : undefined
}

/**
 * The test machine a node is reached through, for a node paired at
 * `machine:<id>`: the master dials it, and relays its mesh links, through
 * the SSH relay.
 */
export function testMachineOf(
  node: Pick<NodeRecord, 'host'>,
): string | undefined {
  return node.host.startsWith('machine:')
    ? node.host.slice('machine:'.length)
    : undefined
}

/** The master's own member of the mesh, run in process beside its engine. */
export interface LocalMember {
  /** Applies the master's own update: saves it and pushes it to the engine. */
  apply(update: MeshUpdate): void
  /** The certificate the master's engine last got (PEM), kept across restarts. */
  certificate(): string | undefined
  /**
   * The device ids and the devices of live leases the master's engine
   * lists now, with the peers it is linked to and those its listing could
   * not reach; undefined when it is not running.
   */
  listing(): Promise<
    | {
        devices: string[]
        leases: string[]
        linked: string[]
        unreachable: string[]
      }
    | undefined
  >
}

const asKeyAnswer = asObject({
  publicKey: asString,
  port: asNumber,
  certificate: asOptional(asString),
})

/** A request a client may correct: a 400, or 404 or 409 by `status`. */
export class MeshRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message)
  }
}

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

/** What every member's update holds alike, read once for a push to them all. */
export interface MeshShared {
  /** The CA certificate (PEM). */
  ca: string
  masterName: string
  /** Every member, the master first. */
  peers: MeshPeer[]
  revoked: string[]
  /** The member nodes the peers were made of. */
  members: Array<NodeRecord & { meshName: string }>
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
   * Each member's newest certificate issued since the master started (or
   * adopted), by fingerprint: what is handed to its holder. A newer one
   * replaces it, and the hourly prune drops it with its row.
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
      /** The master's `origin` (its `master` settings area), whose host is its mesh address. */
      origin?: () => string | undefined
      /** The master's own mesh port (`--mesh-port`); none without an engine. */
      meshPort?: number
      log: (line: string) => void
    },
  ) {}
  /** Members that answered `mesh.key` on their current link. */
  private readonly answered = new Set<string>()
  /** Members that answered `not_allowed`: a Mason without the mesh, left out of every list. */
  private readonly withoutMesh = new Set<string>()
  /** Links whose `not_allowed` was logged. */
  private readonly loggedOld = new WeakSet<Link>()
  private local: LocalMember | undefined
  private pushTimer: NodeJS.Timeout | undefined
  /** The peer list and revoked serials last pushed. */
  private pushed: string | undefined
  /** The master's own update last applied. */
  private ownPushed: string | undefined
  private listening = false

  /** The master's own member; its saved certificate is taken back, so a restart issues no new one. */
  attachLocal(local: LocalMember): void {
    this.local = local
    const ca = this.options.ca.row()
    const certificate = local.certificate()
    if (ca != null && certificate != null)
      this.adopt(
        this.options.fingerprint,
        ca.masterName,
        spkiBase64(this.masterKey()),
        certificate,
      )
  }

  /**
   * Follows the registry: a member's link up asks its mesh key and sends
   * it its update; pairing, removal, a rename, a new host, port or
   * version push the list again.
   */
  listen(): void {
    if (this.listening) return
    this.listening = true
    const registry = this.options.registry
    registry.on('connected', (fingerprint: string, link: Link) => {
      void this.linkUp(fingerprint, link)
    })
    registry.on('disconnected', (fingerprint: string) => {
      this.answered.delete(fingerprint)
    })
    registry.on('removed', (fingerprint: string) => {
      this.answered.delete(fingerprint)
      this.withoutMesh.delete(fingerprint)
      this.schedulePush()
    })
    registry.on('edited', () => {
      this.schedulePush()
    })
  }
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
    clearTimeout(this.pushTimer)
    this.pushTimer = undefined
  }

  /**
   * The renewal check: the master's own certificate, and that of every
   * connected member whose key the master knows (its last certificate's).
   */
  check(): void {
    try {
      this.pushOwn()
      let shared: MeshShared | undefined
      for (const node of this.options.registry.list()) {
        if (!node.connected || node.meshName == null) continue
        const link = this.options.registry.link(node.fingerprint)
        // A member linked before the CA existed is asked for its key now.
        if (!this.answered.has(node.fingerprint) && link != null) {
          void this.linkUp(node.fingerprint, link)
          continue
        }
        const last = this.latest(node.fingerprint)
        if (last == null) continue
        const before =
          this.pem(node.fingerprint, last.serial) != null
            ? last.serial
            : undefined
        const issued = this.certify(
          node.fingerprint,
          node.meshName,
          last.public_key,
        )
        // A renewed certificate goes to its holder; the others need nothing.
        if (issued != null && issued.serial !== before && link != null) {
          shared ??= this.shared()
          if (shared != null)
            link.event(
              'mesh.update',
              this.updateFor(node.meshName, issued, shared),
            )
        }
      }
    } catch (error) {
      this.options.log(
        `mesh: the certificate check failed: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /**
   * A member's link up: asks its mesh key and port, records the port,
   * issues its certificate when it needs one, and sends it its update. A
   * Mason without the mesh (`not_allowed`) is logged once per link and
   * left out of every list until it answers.
   */
  async linkUp(fingerprint: string, link: Link): Promise<void> {
    const node = this.options.registry.get(fingerprint)
    if (node == null || node.host === IN_PROCESS || node.meshName == null)
      return
    if (this.options.ca.row() == null) return
    let answer: ReturnType<typeof asKeyAnswer>
    try {
      answer = asKeyAnswer(await link.request('mesh.key', {}))
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_allowed') {
        if (!this.loggedOld.has(link)) {
          this.loggedOld.add(link)
          this.options.log(
            `node ${node.meshName} runs Mason ${node.version} without the cluster mesh`,
          )
        }
        if (!this.withoutMesh.has(fingerprint)) {
          this.withoutMesh.add(fingerprint)
          this.schedulePush()
        }
        return
      }
      if (!link.closed)
        this.options.log(
          `mesh: node ${node.meshName} did not give its mesh key: ${(error as Error)?.message ?? String(error)}`,
        )
      return
    }
    try {
      if (this.registryLink(fingerprint) !== link) return
      const current = this.options.registry.get(fingerprint)
      if (current?.meshName == null) return
      if (
        Number.isInteger(answer.port) &&
        answer.port > 0 &&
        answer.port < 65536 &&
        answer.port !== current.meshPort
      ) {
        this.db
          .prepare('UPDATE nodes SET mesh_port=? WHERE fingerprint=?')
          .run(answer.port, fingerprint)
        this.options.master.edited()
      }
      this.withoutMesh.delete(fingerprint)
      this.answered.add(fingerprint)
      if (answer.certificate != null)
        this.adopt(
          fingerprint,
          current.meshName,
          answer.publicKey,
          answer.certificate,
        )
      const issued = this.certify(
        fingerprint,
        current.meshName,
        answer.publicKey,
      )
      if (issued == null) return
      link.event('mesh.update', this.updateFor(current.meshName, issued))
      this.schedulePush()
    } catch (error) {
      this.options.log(
        `mesh: could not certify ${node.meshName}: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  private registryLink(fingerprint: string): Link | undefined {
    return this.options.registry.link(fingerprint)
  }

  /**
   * Takes back a certificate a member already holds, issued before the
   * master restarted (issued certificates are kept only in memory): when
   * it is the member's newest row, from this CA, for its name and key.
   */
  private adopt(
    fingerprint: string,
    meshName: string,
    publicKey: string,
    certificate: string,
  ): void {
    const ca = this.options.ca.row()
    const last = this.latest(fingerprint)
    if (
      ca == null ||
      last == null ||
      this.pem(fingerprint, last.serial) != null
    )
      return
    try {
      const key = createPublicKey({
        key: Buffer.from(publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      })
      if (verifyMeshLeaf(ca.certificate, certificate, meshName, key) != null)
        return
      const serial = serialText(new X509Certificate(certificate).serialNumber)
      if (serial === last.serial)
        this.issued.set(fingerprint, { serial, certificate })
    } catch {
      // Not a certificate: a new one is issued.
    }
  }

  /**
   * Where a node's mesh listener is dialed; empty for a NoMac Mac or before it gave its port.
   * An IPv6 host is bracketed, its zone (fe80::1%en0) spelled %25 as RFC 6874 has it.
   */
  private nodeAddr(node: NodeRecord): string {
    if (node.meshPort == null || node.host.startsWith('nomac:')) return ''
    if (relayed(node) != null) return `${RELAY_ADDR}:${node.meshPort}`
    const host = node.host.includes(':')
      ? `[${node.host.replace('%', '%25')}]`
      : node.host
    return `https://${host}:${node.meshPort}`
  }

  /** The master's: its origin's host and its mesh port; empty without an origin. */
  private masterAddr(): string {
    const origin = this.options.origin?.()
    const port = this.options.meshPort
    if (origin == null || origin === '' || port == null) return ''
    try {
      return `https://${new URL(origin).hostname}:${port}`
    } catch {
      return ''
    }
  }

  /** The nodes in the mesh: named, not the in-process worker, not one without the mesh. */
  private memberNodes(): Array<NodeRecord & { meshName: string }> {
    return this.options.registry
      .list()
      .filter(
        (node): node is NodeRecord & { meshName: string } =>
          node.host !== IN_PROCESS &&
          node.meshName != null &&
          !this.withoutMesh.has(node.fingerprint),
      )
  }

  /** Every member, the master first, as peers. */
  peers(ca = this.options.ca.row(), members = this.memberNodes()): MeshPeer[] {
    return [
      ...(ca == null
        ? []
        : [
            {
              name: ca.masterName,
              addr: this.masterAddr(),
              version: masonVersion,
              via: 'direct',
            },
          ]),
      ...members.map((node) => ({
        name: node.meshName,
        addr: this.nodeAddr(node),
        version: node.version,
        via: relayed(node) == null ? 'direct' : 'relay',
      })),
    ]
  }

  /** The canonical texts of the revoked serials whose certificates have not expired. */
  revokedSerials(): string[] {
    return (
      this.db
        .prepare(
          'SELECT serial FROM mesh_certificates WHERE revoked_at IS NOT NULL AND not_after > ? ORDER BY serial',
        )
        .all(this.now()) as Array<{ serial: string }>
    ).map((row) => row.serial)
  }

  /** The CA, the peers and the revoked serials, read once; undefined without a CA. */
  private shared(): MeshShared | undefined {
    const ca = this.options.ca.row()
    if (ca == null) return undefined
    const members = this.memberNodes()
    return {
      ca: ca.certificate,
      masterName: ca.masterName,
      peers: this.peers(ca, members),
      revoked: this.revokedSerials(),
      members,
    }
  }

  /**
   * A member's `mesh.update`: its name, the CA, its certificate, every
   * other member and the revoked serials. A pair with a relayed end is
   * linked through the master (`via: relay`); every other pair directly.
   */
  updateFor(
    meshName: string,
    issued: IssuedCertificate,
    shared: MeshShared = this.shared()!,
  ): MeshUpdate {
    const self = shared.members.find((node) => node.meshName === meshName)
    const viaRelay = self != null && relayed(self) != null
    return {
      name: meshName,
      ca: shared.ca,
      certificate: issued.certificate,
      peers: shared.peers
        .filter((peer) => peer.name !== meshName)
        .map((peer) => (viaRelay ? { ...peer, via: 'relay' } : peer)),
      revoked: shared.revoked,
    }
  }

  /** Pushes the whole list within the debounce. */
  schedulePush(): void {
    if (this.pushTimer != null) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined
      try {
        this.pushAll()
      } catch (error) {
        this.options.log(
          `mesh: the push failed: ${(error as Error)?.message ?? String(error)}`,
        )
      }
    }, PUSH_DEBOUNCE_MS)
    this.pushTimer.unref()
  }

  /**
   * Sends every connected member, and the master's own engine, its update
   * when the list or the revoked serials changed since the last push.
   */
  pushAll(): void {
    const shared = this.shared()
    if (shared == null) return
    const signature = JSON.stringify([shared.peers, shared.revoked])
    if (signature === this.pushed) {
      this.pushOwn(shared)
      return
    }
    this.pushed = signature
    this.pushOwn(shared)
    for (const node of shared.members) {
      if (!this.answered.has(node.fingerprint)) continue
      const link = this.registryLink(node.fingerprint)
      const last = this.latest(node.fingerprint)
      if (link == null || last == null) continue
      const issued = this.certify(
        node.fingerprint,
        node.meshName,
        last.public_key,
      )
      if (issued != null)
        link.event('mesh.update', this.updateFor(node.meshName, issued, shared))
    }
  }

  /** The master's own update to its in-process member, when it changed. */
  private pushOwn(shared?: MeshShared): void {
    const issued = this.issueOwn()
    if (issued == null || this.local == null) return
    const all = shared ?? this.shared()
    if (all == null) return
    const update = this.updateFor(all.masterName, issued, all)
    const text = JSON.stringify(update)
    if (text === this.ownPushed) return
    this.ownPushed = text
    this.local.apply(update)
  }

  /** A member by the fingerprint a rename names: the master's own, or a named node's. */
  private renamed(fingerprint: string): {
    from: string
    master: boolean
    linked: boolean
  } {
    if (fingerprint === this.options.fingerprint) {
      const ca = this.options.ca.row()
      if (ca == null) throw new MeshRefusal('The mesh CA is not made yet', 409)
      return { from: ca.masterName, master: true, linked: true }
    }
    const node = this.options.registry.get(fingerprint)
    if (node == null || node.host === IN_PROCESS)
      throw new MeshRefusal('No such node', 404)
    if (node.meshName == null)
      throw new MeshRefusal(
        `${node.name} has no mesh name yet: it gets one at its next link up`,
        409,
      )
    return {
      from: node.meshName,
      master: false,
      linked: this.registryLink(fingerprint) != null,
    }
  }

  /**
   * Renames a member's mesh name. Without `confirm` it answers what the
   * rename changes and changes nothing. With it, in one transaction, the
   * name changes, the member's unexpired certificates are revoked and the
   * audit row `node.meshName` is written; the member is then issued a
   * certificate for its new name and the whole list is pushed.
   */
  async rename(
    actor: Actor,
    fingerprint: string,
    meshName: unknown,
    confirm: boolean,
  ): Promise<MeshRenamePreview> {
    const member = this.renamed(fingerprint)
    if (typeof meshName !== 'string' || !isMeshName(meshName))
      throw new MeshRefusal('A mesh name is 1–32 of a-z, 0-9 and -')
    const to = meshName
    if (to === member.from)
      throw new MeshRefusal(`${member.from} is already named ${to}`)
    const except = member.master ? MASTER_MESH : fingerprint
    if (meshNameTaken(this.db, to, except))
      throw new MeshRefusal(
        `The mesh name ${to} is taken by ${this.holder(to)}`,
        409,
      )
    const listing = member.linked
      ? await this.local?.listing().catch(() => undefined)
      : undefined
    // A node's devices are in the listing only while the master's engine
    // is linked to it and reached it: its control link to the master
    // (`linked`) says nothing of its mesh link.
    const listed =
      listing != null &&
      (member.master ||
        (listing.linked.includes(member.from) &&
          !listing.unreachable.includes(member.from)))
    const suffix = `@${member.from}`
    const devices = (listing?.devices ?? [])
      .filter((id) => id.endsWith(suffix))
      .map((id) => ({ from: id, to: `${id.slice(0, -suffix.length)}@${to}` }))
    const preview: MeshRenamePreview = {
      fingerprint,
      from: member.from,
      to,
      devices,
      devicesListed: listed,
      leases: (listing?.leases ?? []).filter((id) => id.endsWith(suffix))
        .length,
    }
    if (!confirm) return preview
    // Checked again: the name may have been taken while the engine listed.
    if (meshNameTaken(this.db, to, except))
      throw new MeshRefusal(
        `The mesh name ${to} is taken by ${this.holder(to)}`,
        409,
      )
    this.options.master.transaction(() => {
      if (member.master)
        this.db.prepare('UPDATE mesh_ca SET master_name=? WHERE id=1').run(to)
      else this.options.registry.setMeshName(fingerprint, to)
      this.db
        .prepare(
          'UPDATE mesh_certificates SET revoked_at=? WHERE node_fingerprint=? AND revoked_at IS NULL AND not_after > ?',
        )
        .run(this.now(), fingerprint, this.now())
      this.options.master.audit(
        actor,
        'node.meshName',
        `${fingerprint} ${member.from} → ${to}`,
      )
    })
    this.options.log(`mesh: renamed ${member.from} to ${to}`)
    const link = member.master ? undefined : this.registryLink(fingerprint)
    if (link != null) {
      this.answered.delete(fingerprint)
      await this.linkUp(fingerprint, link)
    }
    this.schedulePush()
    return { ...preview, renamed: true }
  }

  /** Who holds a mesh name: a node's fingerprint, or the master's. */
  private holder(meshName: string): string {
    const node = this.db
      .prepare(
        'SELECT fingerprint FROM nodes WHERE mesh_name=? AND removed=0 AND host<>?',
      )
      .get(meshName, IN_PROCESS) as { fingerprint: string } | undefined
    return node?.fingerprint ?? this.options.fingerprint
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
        addr: this.masterAddr(),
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
      const viaRelay = relayed(node) != null
      members.push({
        name: node.meshName,
        role: node.role,
        fingerprint: node.fingerprint,
        // The placeholder is the engines' alone; a relayed member has no address.
        addr: viaRelay ? '' : this.nodeAddr(node),
        version: node.version,
        via: viaRelay ? 'relay' : 'direct',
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
