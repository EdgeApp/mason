import { hostname } from 'node:os'
import type { Duplex } from 'node:stream'
import { createPublicKey } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { DatabaseSync } from 'node:sqlite'
import { asArray, asNumber, asObject, asOptional, asString } from 'cleaners'
import { parsePairingKey, type Identity } from '../node/identity.js'
import { backoffDelay } from '../link/backoff.js'
import { handshake, HandshakeRefused } from '../link/handshake.js'
import { CLOSE, Link, type MethodTable } from '../link/link.js'
import { dialWire, parseAddress, type Address } from '../link/network.js'
import type { Wire } from '../link/wire.js'
import { version as masonVersion } from '../version.js'
import { cutMeshName, MESH_NAME_MAX, nodeName } from '../node/engine.js'
import { migrateMaster } from './schema.js'
import { SETUP_LABEL } from '../pipeline/graph.js'
import { withoutScreen } from './testDevicesSettings.js'
import type { NodeManager } from '../shared/api/admin.js'
import { BUILDER_LABEL, IN_PROCESS, ON_PREM_TYPE } from '../shared/api/nodes.js'

export interface NodeRecord {
  id: number
  fingerprint: string
  role: 'worker' | 'host'
  host: string
  port: number
  name: string
  type: string
  labels: string[]
  /** Stages it runs at once. */
  slots: number
  /** Absolute directories custom workspace paths may name on this node. */
  workspaceRoots: string[]
  version: string
  addedAt: number
  lastSeen?: number
  connected: boolean
  /** Its name in the cluster mesh; null until it has one (and always for the in-process worker). */
  meshName: string | null
  /** The port its engine's mesh listener takes, as it reported it; null until it does. */
  meshPort: number | null
}

const asRow = asObject({
  id: asNumber,
  fingerprint: asString,
  public_key: asString,
  certificate_hash: asString,
  role: asString,
  host: asString,
  port: asNumber,
  name: asString,
  type: asString,
  labels: asString,
  slots: asOptional(asNumber, 1),
  workspace_roots: asOptional(asString, '[]'),
  version: asString,
  added_at: asNumber,
  last_seen: (value: unknown): number | undefined =>
    value === null ? undefined : asNumber(value),
  removed: asNumber,
  mesh_name: (value: unknown): string | null =>
    value == null ? null : asString(value),
  mesh_port: (value: unknown): number | null =>
    value == null ? null : asNumber(value),
})
type Row = ReturnType<typeof asRow>

/** Host recorded for the worker running inside the master's process. */
export { IN_PROCESS }

/**
 * Whether a node row is a member of the cluster mesh: paired, not removed,
 * and not the in-process worker, which uses the master's own engine and
 * carries the master's fingerprint. Every mesh rule skips the rows it
 * refuses.
 */
export function meshMember(row: {
  removed: number | boolean
  host: string
}): boolean {
  return !row.removed && row.host !== IN_PROCESS
}

/**
 * Who removes a node, when not a person (`NodeView.managedBy`): the master
 * its own worker, a pool its machines, Cloud the nodes it made.
 */
export function managerOf(
  node: Pick<NodeRecord, 'host' | 'fingerprint'>,
  made: {
    pooled: Pick<ReadonlySet<string>, 'has'>
    cloud: Pick<ReadonlySet<string>, 'has'>
  },
): NodeManager | undefined {
  if (node.host === IN_PROCESS) return 'master'
  if (made.pooled.has(node.fingerprint)) return 'pool'
  if (made.cloud.has(node.fingerprint)) return 'cloud'
  return undefined
}

/** A mesh name: 1–32 of a-z, 0-9 and -. */
export const isMeshName = (value: string): boolean =>
  /^[a-z0-9-]{1,32}$/.test(value)

/**
 * The master's mesh name while its CA is being made and its backup pushed,
 * before `mesh_ca` holds it, per database (`holdMasterMeshName`).
 */
const pendingMasterNames = new WeakMap<DatabaseSync, string>()

/**
 * Holds `name` as the master's mesh name while its `mesh_ca` row waits on
 * a backup push, so no node pairing or relinking meanwhile is given it;
 * `undefined` lets it go once the row is saved or the push failed.
 */
export function holdMasterMeshName(
  db: DatabaseSync,
  name: string | undefined,
): void {
  if (name == null) pendingMasterNames.delete(db)
  else pendingMasterNames.set(db, name)
}

/**
 * Whether a mesh name is taken in the cluster: by a member other than
 * `except` (a fingerprint), or by the master (`mesh_ca.master_name`, or the
 * name held while that row is pending). The word `master` names the master
 * in every command, so it is never free to a node.
 */
export function meshNameTaken(
  db: DatabaseSync,
  meshName: string,
  except?: string,
): boolean {
  if (meshName === MASTER_MESH && except !== MASTER_MESH) return true
  if (except !== MASTER_MESH && pendingMasterNames.get(db) === meshName)
    return true
  const node = db
    .prepare(
      `SELECT 1 FROM nodes WHERE mesh_name=? AND removed=0 AND host<>? AND fingerprint<>?`,
    )
    .get(meshName, IN_PROCESS, except ?? '')
  if (node != null) return true
  return (
    except !== MASTER_MESH &&
    db.prepare('SELECT 1 FROM mesh_ca WHERE master_name=?').get(meshName) !=
      null
  )
}

/** `meshNameTaken`'s `except` for the master's own name. */
export const MASTER_MESH = 'master'

/**
 * The first free mesh name from a base: the base itself, else `<base>-2`,
 * `<base>-3` …, the base cut (`cutMeshName`) so the whole stays within 32
 * characters, with one `-` before the number.
 */
export function freeMeshName(
  db: DatabaseSync,
  base: string,
  except?: string,
): string {
  if (!meshNameTaken(db, base, except)) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const candidate = cutMeshName(base, MESH_NAME_MAX - suffix.length) + suffix
    if (!meshNameTaken(db, candidate, except)) return candidate
  }
}

export interface NodeRegistryOptions {
  /** Methods the master accepts from a peer of this role. */
  methods(role: 'worker' | 'host'): MethodTable
  heartbeatMs?: number
  redialBaseMs?: number
  redialMaxMs?: number
  dialTimeoutMs?: number
  /**
   * The stream to a node that is not reached by address (a NoMac Mac, behind
   * its SSH gateway; a `machine:` test machine, through the SSH relay), by
   * its recorded host; plain TCP otherwise.
   */
  transport?: (
    host: string,
    port: number,
  ) => (() => Promise<Duplex>) | undefined
  now?: () => number
  /** Where link closes and refused handshakes are logged. */
  log?: (line: string) => void
  /**
   * Runs first in a node's removal transaction, with its fingerprint and
   * name: it may refuse the removal by throwing, or clear what the node
   * held (its public address leases).
   */
  removing?: (fingerprint: string, name: string) => void
}

/** A node's name or type: letters, digits, dots, dashes and underscores; a type may be empty. */
function asNodeWord(what: string, empty: boolean): (value: unknown) => string {
  return (value) => {
    const out = asString(value)
    if (empty && out === '') return out
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(out))
      throw new Error(
        `A node's ${what} is up to 64 letters, digits, dots, dashes and underscores`,
      )
    return out
  }
}

/** A node's name: what a person reads, up to 128 characters, no control characters. */
function asNodeName(value: unknown): string {
  const out = asString(value)
  if (
    out.trim() === '' ||
    out.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(out)
  )
    throw new Error(
      "A node's name is 1–128 characters, without control characters",
    )
  return out
}

/** A node's labels: at most 20 words, without repeats. */
function asNodeLabels(value: unknown): string[] {
  const list = asArray(asNodeWord('label', false))(value)
  if (list.length > 20) throw new Error('A node has at most 20 labels')
  return [...new Set(list)]
}

/** The type and labels the master's own worker's row is created with. */
export interface LocalWorkerDefaults {
  type: string
  labels: string[]
}

/** A new installation's own worker: it runs setup and builds. */
export const NEW_MASTER_WORKER: LocalWorkerDefaults = {
  type: ON_PREM_TYPE,
  labels: [BUILDER_LABEL, SETUP_LABEL],
}

/** An existing master's `--worker`, as before: setup only, no type. */
export const EXISTING_MASTER_WORKER: LocalWorkerDefaults = {
  type: '',
  labels: [SETUP_LABEL],
}

/** A paired worker's fields when its pairing leaves them out. */
const PAIRED_WORKER = {
  type: ON_PREM_TYPE,
  labels: [BUILDER_LABEL, SETUP_LABEL],
}

/** What an administrator may set on a paired node. */
export interface NodeAssignment {
  name?: string
  type?: string
  labels?: string[]
  slots?: number
  workspaceRoots?: string[]
}

/** Whether an assignment sets what only a worker has: a type, labels, slots or workspace roots. */
export function setsWorkerFields(assignment: NodeAssignment): boolean {
  return (
    (assignment.type ?? '') !== '' ||
    (assignment.labels ?? []).length > 0 ||
    assignment.slots != null ||
    assignment.workspaceRoots != null
  )
}

/** A node assignment's fields, each checked; one that is absent is kept. */
export function asAssignment(value: unknown): NodeAssignment {
  const checked = asObject({
    name: asOptional(asNodeName),
    type: asOptional(asNodeWord('type', true)),
    labels: asOptional(asNodeLabels),
    slots: asOptional((slots: unknown): number => {
      const out = asNumber(slots)
      // No slots disables a worker: it keeps its link but is given no work.
      if (!Number.isSafeInteger(out) || out < 0 || out > 64)
        throw new Error('slots is 0–64')
      return out
    }),
    workspaceRoots: asOptional((roots: unknown): string[] => {
      const out = asArray(asString)(roots)
      if (
        out.some(
          (root) => !root.startsWith('/') || root.split('/').includes('..'),
        )
      )
        throw new Error('Workspace roots are absolute paths')
      return out
    }),
  })(value)
  return Object.fromEntries(
    Object.entries(checked).filter((entry) => entry[1] !== undefined),
  ) as NodeAssignment
}
/**
 * The master's nodes: pairing, the links it dials to every paired node, and
 * redialing with jittered, capped backoff while a node is away. It emits
 * `'edited'` after each pairing, assignment and removal: they have no audit
 * row, and the master backs up after them as after any settings edit.
 */
export class NodeRegistry extends EventEmitter {
  private links = new Map<string, Link>()
  private timers = new Map<string, NodeJS.Timeout>()
  private attempts = new Map<string, number>()
  private dialing = new Set<string>()
  /** Each node's own host name at its last link, kept once that closes. */
  private hostnames = new Map<string, string>()
  private stopped = false
  private readonly now: () => number
  constructor(
    readonly db: DatabaseSync,
    readonly identity: Identity,
    private readonly options: NodeRegistryOptions,
  ) {
    super()
    migrateMaster(db)
    this.now = options.now ?? Date.now
  }

  private rows(): Row[] {
    return this.db
      .prepare('SELECT * FROM nodes WHERE removed=0 ORDER BY id')
      .all()
      .map(asRow)
  }
  private row(fingerprint: string): Row | undefined {
    const found = this.db
      .prepare('SELECT * FROM nodes WHERE fingerprint=?')
      .get(fingerprint)
    return found == null ? undefined : asRow(found)
  }
  private record(row: Row): NodeRecord {
    return {
      id: row.id,
      fingerprint: row.fingerprint,
      role: row.role as 'worker' | 'host',
      host: row.host,
      port: row.port,
      name: row.name,
      type: row.type,
      labels: asArray(asString)(JSON.parse(row.labels)),
      slots: row.slots,
      workspaceRoots: asArray(asString)(JSON.parse(row.workspace_roots)),
      version: row.version,
      addedAt: row.added_at,
      ...(row.last_seen == null ? {} : { lastSeen: row.last_seen }),
      connected: this.links.get(row.fingerprint)?.closed === false,
      meshName: meshMember(row) ? row.mesh_name : null,
      meshPort: meshMember(row) ? row.mesh_port : null,
    }
  }

  list(): NodeRecord[] {
    return this.rows().map((row) => this.record(row))
  }
  get(fingerprint: string): NodeRecord | undefined {
    const row = this.row(fingerprint)
    return row == null || row.removed ? undefined : this.record(row)
  }
  link(fingerprint: string): Link | undefined {
    const link = this.links.get(fingerprint)
    return link?.closed === false ? link : undefined
  }

  /**
   * The host name of the computer a node runs on, as its last handshake
   * gave it; undefined for one that has not linked since the master started.
   */
  hostname(fingerprint: string): string | undefined {
    return this.hostnames.get(fingerprint)
  }

  /** Dials every paired node. */
  start(): void {
    this.stopped = false
    for (const row of this.rows())
      if (row.host !== IN_PROCESS) void this.dial(row.fingerprint)
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const link of this.links.values()) link.close(CLOSE.normal)
    this.links.clear()
  }

  /**
   * Add node: dials the address, checks its certificate against the pairing
   * key before sending anything, proves the secret, and records the node.
   */
  /** Pairs a node by its pairing key; with a role, a node of another role is refused before it pairs. */
  async add(
    addressText: string,
    keyText: string,
    role?: 'worker' | 'host',
  ): Promise<NodeRecord> {
    const key = parsePairingKey(keyText)
    const existing = this.row(key.fingerprint)
    if (existing != null && !existing.removed)
      throw new Error('This node is already paired')
    return await this.pair(
      addressText,
      key.certificateHash,
      key.secret,
      key.fingerprint,
      role,
    )
  }

  /**
   * Pairs a cloud machine the master made: it pins the certificate it put in
   * the machine's first-boot data, proves the one-time secret, and records the
   * machine's own ML-DSA fingerprint from the handshake. A fingerprint the
   * master already knows is refused, so no two machines share a key.
   */
  async addMachine(
    addressText: string,
    certificateHash: string,
    secret: string,
    role: 'worker' | 'host' = 'worker',
  ): Promise<NodeRecord> {
    return await this.pair(
      addressText,
      certificateHash,
      secret,
      undefined,
      role,
    )
  }

  private async pair(
    addressText: string,
    certificateHash: string,
    secret: string,
    expected: string | undefined,
    expectedRole?: 'worker' | 'host',
  ): Promise<NodeRecord> {
    const address = parseAddress(addressText)
    const { wire, exporter } = await dialWire(
      address,
      certificateHash,
      this.options.dialTimeoutMs,
      this.options.transport?.(address.host, address.port),
    )
    let role: 'worker' | 'host' = 'worker'
    try {
      const peer = await handshake(wire, {
        identity: this.identity,
        role: 'master',
        exporter,
        dialer: true,
        pairingSecret: secret,
        acceptHello: (hello) => {
          if (expected != null && hello.fingerprint !== expected)
            throw new HandshakeRefused('Wrong node')
          if (expected == null && this.row(hello.fingerprint) != null)
            throw new HandshakeRefused(
              'A known node cannot pair as a new machine',
            )
          if (expectedRole != null && hello.role !== expectedRole)
            throw new HandshakeRefused('Wrong role')
          role = hello.role as 'worker' | 'host'
        },
      })
      const publicKey = peer.publicKey
        .export({ type: 'spki', format: 'der' })
        .toString('base64')
      const now = this.now()
      // A re-paired node keeps its mesh name unless another member took it
      // meanwhile; a new one is named from its host name.
      const meshName = freeMeshName(
        this.db,
        this.row(peer.fingerprint)?.mesh_name ?? nodeName(peer.hostname),
        peer.fingerprint,
      )
      this.db
        .prepare(
          // A new node runs setup until an administrator removes the label.
          `INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen,version,labels,mesh_name)
           VALUES(?,?,?,?,?,?,?,?,?,?,'["${SETUP_LABEL}"]',?)
           ON CONFLICT(fingerprint) DO UPDATE SET public_key=excluded.public_key,certificate_hash=excluded.certificate_hash,
             role=excluded.role,host=excluded.host,port=excluded.port,name=excluded.name,added_at=excluded.added_at,
             last_seen=excluded.last_seen,version=excluded.version,removed=0,type='',labels=excluded.labels,
             mesh_name=excluded.mesh_name`,
        )
        .run(
          peer.fingerprint,
          publicKey,
          certificateHash,
          role,
          address.host,
          address.port,
          peer.hostname,
          now,
          now,
          peer.version,
          meshName,
        )
      this.emit('edited')
      await this.attach(
        peer.fingerprint,
        wire,
        role,
        peer.version,
        peer.hostname,
      )
      return this.get(peer.fingerprint)!
    } catch (error) {
      wire.close(CLOSE.refused)
      throw error
    }
  }

  /**
   * Records and links the worker running in the master's process, which
   * runs the master's Mason. `defaults` are the type and labels its row is
   * created with; a row that exists keeps what is stored.
   */
  async attachLocal(
    wire: Wire,
    fingerprint: string,
    name: string,
    defaults: LocalWorkerDefaults = EXISTING_MASTER_WORKER,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen,version,type,labels)
         VALUES(?,'','','worker',?,0,?,?,?,?,?,?)
         ON CONFLICT(fingerprint) DO UPDATE SET last_seen=excluded.last_seen,version=excluded.version,removed=0`,
      )
      .run(
        fingerprint,
        IN_PROCESS,
        name,
        this.now(),
        this.now(),
        masonVersion,
        defaults.type,
        JSON.stringify(defaults.labels),
      )
    await this.attach(fingerprint, wire, 'worker', masonVersion, hostname())
  }

  /**
   * Assigns what a pairing sent to the node it paired. A worker is given
   * the fields left out: type `on-prem` and labels `builder`, `setup`; a
   * field that was sent, empty or not, is kept as sent. A host comes back
   * as paired, with any name it was sent.
   */
  async assignPaired(
    node: NodeRecord,
    assignment: NodeAssignment,
  ): Promise<NodeRecord> {
    const filled =
      node.role === 'worker' ? { ...PAIRED_WORKER, ...assignment } : assignment
    return Object.keys(filled).length === 0
      ? node
      : await this.assign(node.fingerprint, filled)
  }

  /** Changes a node's name, type and labels and sends them to it; slots and workspace roots stay on the master. */
  async assign(
    fingerprint: string,
    value: NodeAssignment,
  ): Promise<NodeRecord> {
    const row = this.row(fingerprint)
    if (row == null || row.removed) throw new Error('No such node')
    // Every field is checked before any is written.
    const checked = asAssignment(value)
    if (row.role === 'host' && setsWorkerFields(checked))
      throw new Error('A host takes only a name')
    if (checked.slots != null)
      this.db
        .prepare('UPDATE nodes SET slots=? WHERE fingerprint=?')
        .run(checked.slots, fingerprint)
    if (checked.workspaceRoots != null)
      this.db
        .prepare('UPDATE nodes SET workspace_roots=? WHERE fingerprint=?')
        .run(JSON.stringify(checked.workspaceRoots), fingerprint)
    const assigned = {
      name: checked.name ?? String(row.name),
      type: checked.type ?? String(row.type),
      labels:
        checked.labels ?? asArray(asString)(JSON.parse(String(row.labels))),
    }
    this.db
      .prepare('UPDATE nodes SET name=?,type=?,labels=? WHERE fingerprint=?')
      .run(
        assigned.name,
        assigned.type,
        JSON.stringify(assigned.labels),
        fingerprint,
      )
    this.emit('edited')
    await this.link(fingerprint)
      ?.request('node.configure', assigned)
      .catch(() => undefined)
    // A new type is new software to keep.
    if (assigned.type !== row.type) this.emit('retyped', fingerprint)
    return this.get(fingerprint)!
  }

  /** Drops a removed node's screen entry from the `testSecrets` area. */
  private forgetScreen(fingerprint: string, now: number): void {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE area='testSecrets'")
      .get() as { value: string } | undefined
    if (row == null) return
    const value = withoutScreen(JSON.parse(row.value), fingerprint)
    if (value == null) return
    this.db
      .prepare(
        "UPDATE settings SET value=?,updated_at=? WHERE area='testSecrets'",
      )
      .run(JSON.stringify(value), now)
  }

  /**
   * Closes the node's link, tells it it was removed, and stops dialing it.
   * A mesh member's unexpired mesh certificates are revoked in the same
   * transaction, so the removal's backup carries them; the in-process
   * worker's row, which carries the master's fingerprint, revokes nothing.
   * Its `node_devices` and `node_engines` rows and its screen's entry in
   * the `testSecrets` area are deleted in the same transaction, except the
   * master's own engine's. `removing` runs first in it, and may refuse.
   */
  remove(fingerprint: string): void {
    const row = this.row(fingerprint)
    if (row == null || row.removed) throw new Error('No such node')
    const now = this.now()
    const own = !this.db.isTransaction
    if (own) this.db.exec('BEGIN IMMEDIATE')
    try {
      this.options.removing?.(fingerprint, row.name)
      this.db
        .prepare('UPDATE nodes SET removed=1 WHERE fingerprint=?')
        .run(fingerprint)
      if (meshMember(row))
        this.db
          .prepare(
            'UPDATE mesh_certificates SET revoked_at=? WHERE node_fingerprint=? AND revoked_at IS NULL AND not_after > ?',
          )
          .run(now, fingerprint, now)
      // Its device configuration and its screen's passwords (the
      // testSecrets area's `screens` entry) go with it; under the master's
      // own fingerprint (the in-process co-worker's row) they are the
      // master's engine's, and stay.
      if (fingerprint !== this.identity.fingerprint) {
        this.db
          .prepare('DELETE FROM node_devices WHERE node=?')
          .run(fingerprint)
        this.db
          .prepare('DELETE FROM node_engines WHERE node=?')
          .run(fingerprint)
        this.forgetScreen(fingerprint, now)
      }
      if (own) this.db.exec('COMMIT')
    } catch (error) {
      if (own) this.db.exec('ROLLBACK')
      throw error
    }
    this.emit('edited')
    clearTimeout(this.timers.get(fingerprint))
    this.timers.delete(fingerprint)
    const link = this.links.get(fingerprint)
    this.links.delete(fingerprint)
    this.hostnames.delete(fingerprint)
    if (link != null && !link.closed) {
      try {
        link.event('node.removed')
      } finally {
        // Let the event reach the node before the link closes.
        setTimeout(() => link.close(CLOSE.removed), 200).unref()
      }
    }
    this.emit('removed', fingerprint)
  }

  /** Sets a member's mesh name; the caller revokes its certificates and audits it, in its transaction. */
  setMeshName(fingerprint: string, meshName: string): void {
    const row = this.row(fingerprint)
    if (row == null || !meshMember(row)) throw new Error('No such node')
    this.db
      .prepare('UPDATE nodes SET mesh_name=? WHERE fingerprint=?')
      .run(meshName, fingerprint)
  }

  private async attach(
    fingerprint: string,
    wire: Wire,
    role: 'worker' | 'host',
    peerVersion: string,
    peerHostname: string,
  ): Promise<void> {
    const link = new Link(wire, {
      localRole: 'master',
      peerRole: role,
      dialer: true,
      methods: this.options.methods(role),
      heartbeatMs: wire.ping == null ? 0 : (this.options.heartbeatMs ?? 15000),
      peer: { fingerprint, version: peerVersion, hostname: peerHostname },
    })
    this.hostnames.set(fingerprint, peerHostname)
    this.links.get(fingerprint)?.close(CLOSE.replaced)
    this.links.set(fingerprint, link)
    this.attempts.delete(fingerprint)
    this.db
      .prepare('UPDATE nodes SET last_seen=?,version=? WHERE fingerprint=?')
      .run(this.now(), peerVersion, fingerprint)
    this.nameMigrated(fingerprint, peerHostname)
    const named = this.row(fingerprint)?.name ?? fingerprint
    link.on('close', () => {
      // The name as it is now; the database is closed once the master stopped.
      let name = named
      try {
        name = this.row(fingerprint)?.name ?? named
      } catch {
        // The name it had when it linked.
      }
      this.options.log?.(
        `Link to ${role} ${name} closed: ${link.closeReason ?? 'unknown'}`,
      )
      if (this.links.get(fingerprint) === link) this.links.delete(fingerprint)
      this.emit('disconnected', fingerprint)
      if (wire.ping != null) this.schedule(fingerprint)
    })
    const row = this.row(fingerprint)!
    await link
      .request('node.configure', {
        name: row.name,
        type: row.type,
        labels: asArray(asString)(JSON.parse(row.labels)),
      })
      .catch(() => undefined)
    this.emit('connected', fingerprint, link)
  }

  /**
   * Names a member paired before the mesh (its `mesh_name` NULL) at its
   * first link up, from the handshake's host name: the name its engine
   * already runs under, so no device id changes. Never the in-process
   * worker's row, and never from `nodes.name`, which an administrator may
   * have changed.
   */
  private nameMigrated(fingerprint: string, peerHostname: string): void {
    const row = this.row(fingerprint)
    if (row == null || !meshMember(row) || row.mesh_name != null) return
    const meshName = freeMeshName(this.db, nodeName(peerHostname), fingerprint)
    this.db
      .prepare(
        'UPDATE nodes SET mesh_name=? WHERE fingerprint=? AND mesh_name IS NULL',
      )
      .run(meshName, fingerprint)
    this.emit('edited')
  }

  /** Jittered exponential backoff, capped. */
  redialDelay(attempt: number): number {
    return backoffDelay(
      attempt,
      this.options.redialBaseMs ?? 1000,
      this.options.redialMaxMs ?? 60000,
    )
  }

  private schedule(fingerprint: string): void {
    if (this.stopped || this.timers.has(fingerprint)) return
    const row = this.row(fingerprint)
    if (row == null || row.removed) return
    const attempt = (this.attempts.get(fingerprint) ?? 0) + 1
    this.attempts.set(fingerprint, attempt)
    const timer = setTimeout(() => {
      this.timers.delete(fingerprint)
      void this.dial(fingerprint)
    }, this.redialDelay(attempt))
    timer.unref()
    this.timers.set(fingerprint, timer)
  }

  /** Dials a paired node, pinning its recorded certificate and key. */
  async dial(fingerprint: string): Promise<boolean> {
    if (
      this.stopped ||
      this.dialing.has(fingerprint) ||
      this.link(fingerprint) != null
    )
      return false
    const row = this.row(fingerprint)
    if (row == null || row.removed || row.host === IN_PROCESS) return false
    this.dialing.add(fingerprint)
    const address: Address = { host: row.host, port: row.port }
    try {
      const { wire, exporter } = await dialWire(
        address,
        row.certificate_hash,
        this.options.dialTimeoutMs,
        this.options.transport?.(address.host, address.port),
      )
      try {
        const stored = createPublicKey({
          key: Buffer.from(row.public_key, 'base64'),
          format: 'der',
          type: 'spki',
        })
        const peer = await handshake(wire, {
          identity: this.identity,
          role: 'master',
          exporter,
          dialer: true,
          acceptHello(hello, publicKey) {
            if (
              hello.fingerprint !== fingerprint ||
              !publicKey
                .export({ type: 'spki', format: 'der' })
                .equals(stored.export({ type: 'spki', format: 'der' }))
            )
              throw new HandshakeRefused('Wrong node')
          },
        })
        if (this.stopped || this.row(fingerprint)?.removed) {
          wire.close(CLOSE.normal)
          return false
        }
        await this.attach(
          fingerprint,
          wire,
          row.role as 'worker' | 'host',
          peer.version,
          peer.hostname,
        )
        return true
      } catch (error) {
        // The node answered but the link did not come up.
        this.options.log?.(
          `Link to ${row.role} ${row.name} failed in the handshake: ${(error as Error).message}`,
        )
        wire.close(CLOSE.refused)
        throw error
      }
    } catch {
      this.schedule(fingerprint)
      return false
    } finally {
      this.dialing.delete(fingerprint)
    }
  }
}
