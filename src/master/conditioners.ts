/**
 * The UDM conditioners a master paired: pairing by their `masonudm1:` key,
 * the root key each shares with the master, a signed health poll, and the
 * node key allowlist each conditioner keeps (the identity fingerprints of
 * the nodes whose devices it shapes).
 */
import {
  ConditionerError,
  conditionerCall,
  pairConditioner,
} from '../conditioner/client.js'
import { parseConditionerKey } from '../conditioner/pairingKey.js'
import { nodeKey as deriveNodeKey } from '../conditioner/sign.js'
import {
  CONDITIONER_KIND,
  type ConditionerPaired,
  type ConditionerView,
} from '../shared/api/conditioners.js'
import type { PushedConditioner } from '../shared/api/testDevices.js'
import type { MasterDatabase } from './database.js'
import { can } from './permissions.js'
import { Forbidden, type Actor } from './roles.js'

/** How often each conditioner's signed health is read, and its key list sent. */
export const CONDITIONER_POLL_MS = 60_000

export { CONDITIONER_KIND }
export type { ConditionerPaired, ConditionerView }

/** A refusal with the HTTP status the API answers it with. */
export class ConditionerRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ConditionerRefusal'
  }
}

interface Row {
  id: number
  name: string
  host: string
  port: number
  cert_hash: string
  root_key: string
  version: string | null
  interfaces: string | null
  added_at: number
  last_seen: number | null
  last_error: string | null
}

export interface ConditionerRegistryOptions {
  database: MasterDatabase
  /** The master's identity fingerprint: the `masterId` it pairs as. */
  masterId: string
  /** Pushes these nodes' configurations again (their derived keys changed), settling once each push is answered or the node is away. */
  repush?: (fingerprints: string[]) => Promise<void>
  /**
   * The nodes whose relay reported addresses still shaped on the
   * conditioner: their keys stay allowed until they have cleared them.
   */
  shapedOn?: (id: number) => string[]
  pollMs?: number
  log?: (line: string) => void
}

const ADDRESS = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/

/**
 * Listing the conditioners: a node reader's, or a device manager's, whose
 * NodeEditor picks a conditioner for a device's traffic shaping.
 */
export function allowConditionerList(actor: Actor): void {
  if (can(actor, 'nodes.read') || can(actor, 'testDevices.manage')) return
  throw new Forbidden(
    'Listing the conditioners needs the nodes.read or testDevices.manage permission',
  )
}

/** `host:port`, the port required: a conditioner listens on 10443 by default. */
export function parseConditionerAddress(text: string): {
  host: string
  port: number
} {
  const match = ADDRESS.exec(text.trim())
  const port = Number(match?.[3])
  if (match == null || port < 1 || port > 65535)
    throw new ConditionerRefusal(
      400,
      `Expected the conditioner's address as host:port, like 10.10.7.1:10443; got ${text.slice(0, 80)}`,
    )
  return { host: match[1] ?? match[2]!, port }
}

/** `host:port`, with an IPv6 host in brackets. */
export function conditionerAddress(row: {
  host: string
  port: number
}): string {
  return `${row.host.includes(':') ? `[${row.host}]` : row.host}:${row.port}`
}

/** A conditioner's name: what a person reads, up to 128 characters, no control characters. */
function asConditionerName(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    throw new ConditionerRefusal(
      400,
      "A conditioner's name is 1–128 characters, without control characters",
    )
  return value
}

/** Why a request to a conditioner failed, in a line: the network's cause rather than "fetch failed". */
export function failureOf(error: unknown): string {
  if (error instanceof ConditionerError) return error.message
  const cause = (error as { cause?: unknown } | null)?.cause
  if (cause instanceof Error && cause.message !== '') return cause.message
  return error instanceof Error ? error.message : String(error)
}

export class ConditionerRegistry {
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()
  private stopped = false
  private syncPending = false
  /** The send of each conditioner's last key list, and that list, joined. */
  private readonly sent = new Map<number, { list: string }>()
  /**
   * Each conditioner's shaped devices and slots from its last signed health:
   * shown on its card, not stored, since they change with every lease.
   */
  private readonly load = new Map<
    number,
    { activeCount: number; maxSlots: number }
  >()

  constructor(private readonly options: ConditionerRegistryOptions) {}

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }
  private log(line: string): void {
    ;(this.options.log ?? console.log)(line)
  }

  private rows(): Row[] {
    return this.db
      .prepare('SELECT * FROM conditioners WHERE removed=0 ORDER BY id')
      .all() as unknown as Row[]
  }
  private row(id: number): Row | undefined {
    return this.db
      .prepare('SELECT * FROM conditioners WHERE id=? AND removed=0')
      .get(id) as unknown as Row | undefined
  }
  private view(row: Row): ConditionerView {
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      certHash: row.cert_hash,
      version: row.version,
      interfaces:
        row.interfaces == null
          ? null
          : (JSON.parse(row.interfaces) as unknown[]),
      activeCount: this.load.get(row.id)?.activeCount ?? null,
      maxSlots: this.load.get(row.id)?.maxSlots ?? null,
      addedAt: row.added_at,
      lastSeen: row.last_seen,
      lastError: row.last_error,
    }
  }

  list(): ConditionerView[] {
    return this.rows().map((row) => this.view(row))
  }
  get(id: number): ConditionerView | undefined {
    const row = this.row(id)
    return row == null ? undefined : this.view(row)
  }

  /** The conditioner a word names: its id, else its name (which must be unique). */
  find(word: string): ConditionerView {
    const rows = this.rows()
    const byId = rows.find((row) => String(row.id) === word)
    if (byId != null) return this.view(byId)
    const named = rows.filter((row) => row.name === word)
    if (named.length > 1)
      throw new ConditionerRefusal(
        409,
        `${named.length} conditioners are named ${word}; name one by its id`,
      )
    if (named.length === 0)
      throw new ConditionerRefusal(404, `No conditioner ${word}`)
    return this.view(named[0]!)
  }

  /**
   * Pairs the conditioner at `address` that printed `key`. A conditioner
   * already listed at the same `host:port` (re-paired after `--new-key`)
   * keeps its id and name, and the nodes whose devices use it are pushed
   * again, since their derived keys changed: the pairing answers once
   * those pushes are, so no shape after it is signed with an old key.
   */
  async pair(
    actor: Actor,
    addressText: string,
    keyText: string,
  ): Promise<ConditionerView> {
    parseConditionerKey(keyText)
    const { host, port } = parseConditionerAddress(addressText)
    const address = conditionerAddress({ host, port })
    let paired: Awaited<ReturnType<typeof pairConditioner>>
    try {
      paired = await pairConditioner({
        address,
        key: keyText.trim(),
        masterId: this.options.masterId,
      })
    } catch (error) {
      if (error instanceof ConditionerError && error.status === 409)
        throw new ConditionerRefusal(
          409,
          `The conditioner at ${address} is already paired; run \`mason-udm-conditioner --new-key\` on the gateway, then pair with the key it prints`,
        )
      if (error instanceof ConditionerError && error.status === 401)
        throw new ConditionerRefusal(
          400,
          `The conditioner at ${address} refused the pairing key: it is not the key it printed, or the key was spent`,
        )
      throw new ConditionerRefusal(
        502,
        `Could not pair the conditioner at ${address}: ${failureOf(error)}`,
      )
    }
    const now = this.options.database.now()
    const version = paired.version === '' ? null : paired.version
    const interfaces = JSON.stringify(paired.interfaces)
    const rootKey = paired.rootKey.toString('base64url')
    const existing = this.rows().find(
      (row) => row.host === host && row.port === port,
    )
    const id = this.options.database.transaction(() => {
      let id: number
      if (existing != null) {
        this.db
          .prepare(
            'UPDATE conditioners SET cert_hash=?,root_key=?,version=?,interfaces=?,last_seen=?,last_error=NULL WHERE id=?',
          )
          .run(paired.certHash, rootKey, version, interfaces, now, existing.id)
        id = existing.id
      } else
        id = Number(
          this.db
            .prepare(
              'INSERT INTO conditioners(name,host,port,cert_hash,root_key,version,interfaces,added_at,last_seen) VALUES(?,?,?,?,?,?,?,?,?)',
            )
            .run(
              `UDM ${host}`,
              host,
              port,
              paired.certHash,
              rootKey,
              version,
              interfaces,
              now,
              now,
            ).lastInsertRowid,
        )
      this.options.database.audit(actor, 'conditioner.pair', String(id))
      return id
    })
    this.sent.delete(id)
    // A re-pair empties the gateway's allowlist: it is sent before the
    // nodes are pushed their new keys, so no node-signed shape is refused
    // meanwhile.
    await this.syncQuietly(id)
    if (existing != null) {
      const nodes = this.keyIds(id)
      if (nodes.length > 0) await this.options.repush?.(nodes)
    }
    return this.get(id)!
  }

  rename(actor: Actor, id: number, name: unknown): ConditionerView {
    const checked = asConditionerName(name)
    if (this.row(id) == null)
      throw new ConditionerRefusal(404, `No conditioner ${id}`)
    this.options.database.transaction(() => {
      this.db
        .prepare('UPDATE conditioners SET name=? WHERE id=?')
        .run(checked, id)
      this.options.database.audit(actor, 'conditioner.rename', String(id))
    })
    return this.get(id)!
  }

  /** The devices whose traffic shaping names the conditioner, as `<node name>/<device>`. */
  devicesUsing(id: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT d.node AS node, d.device AS device, n.name AS name FROM node_devices d
         LEFT JOIN nodes n ON n.fingerprint=d.node AND n.removed=0
         WHERE json_valid(d.shaping) AND json_extract(d.shaping,'$.conditioner')=?
         ORDER BY d.node,d.device`,
      )
      .all(id) as Array<{ node: string; device: string; name: string | null }>
    return rows.map((row) => `${row.name ?? row.node}/${row.device}`)
  }

  /** The nodes whose relay still has addresses shaped on the conditioner, by name. */
  private nodesShaping(id: number): string[] {
    const name = this.db.prepare(
      'SELECT name FROM nodes WHERE fingerprint=? AND removed=0',
    )
    return (this.options.shapedOn?.(id) ?? [])
      .map((node) =>
        node === this.options.masterId
          ? 'this master'
          : ((name.get(node) as { name: string } | undefined)?.name ?? node),
      )
      .sort()
  }

  /**
   * Removes a conditioner no device uses and no node has addresses shaped on: a best-effort signed
   * `/v1/unpair`, so the gateway prints a new key, then the row is marked
   * removed whether or not the gateway answered.
   */
  async remove(actor: Actor, id: number): Promise<void> {
    const row = this.row(id)
    if (row == null) throw new ConditionerRefusal(404, `No conditioner ${id}`)
    const devices = this.devicesUsing(id)
    if (devices.length > 0)
      throw new ConditionerRefusal(
        409,
        `conditioner ${row.name} is used by ${devices.length} device${devices.length === 1 ? '' : 's'}: ${devices.join(', ')}; set their traffic shaping to something else first`,
      )
    // A device set to None mid-lease is still shaped there until its lease
    // ends; once removed, its node could no longer clear it.
    const nodes = this.nodesShaping(id)
    if (nodes.length > 0)
      throw new ConditionerRefusal(
        409,
        `conditioner ${row.name} still has phones shaped by ${nodes.length} node${nodes.length === 1 ? '' : 's'}: ${nodes.join(', ')}; remove it once their leases end`,
      )
    try {
      await this.call(row, 'POST', '/v1/unpair')
    } catch (error) {
      this.log(
        `Conditioner ${row.name} (${conditionerAddress(row)}) was not unpaired: ${failureOf(error)}`,
      )
    }
    this.options.database.transaction(() => {
      this.db.prepare('UPDATE conditioners SET removed=1 WHERE id=?').run(id)
      this.options.database.audit(actor, 'conditioner.remove', String(id))
    })
    this.sent.delete(id)
    this.load.delete(id)
  }

  /** A node's signing key for the conditioner, derived from its root key. */
  nodeKey(id: number, nodeFingerprint: string): Buffer {
    const row = this.row(id)
    if (row == null) throw new ConditionerRefusal(404, `No conditioner ${id}`)
    return deriveNodeKey(
      Buffer.from(row.root_key, 'base64url'),
      nodeFingerprint,
    )
  }

  /**
   * What a node's push carries for a conditioner its devices use: the
   * address, the pinned certificate and the node's derived key, signed as
   * its fingerprint; never the root key.
   */
  credentials(
    id: number,
    nodeFingerprint: string,
  ): PushedConditioner | undefined {
    const row = this.row(id)
    if (row == null) return undefined
    return {
      host: row.host,
      port: row.port,
      certHash: row.cert_hash,
      keyId: nodeFingerprint,
      key: this.nodeKey(id, nodeFingerprint).toString('base64url'),
    }
  }

  /**
   * The identity fingerprints the conditioner accepts node keys from: the
   * paired, not-removed nodes (and the master's own engine) that share a
   * device whose shaping names it, and those whose relay still has
   * addresses shaped on it, so a device's shaping moved off it mid-lease is
   * still cleared at the lease's end.
   */
  keyIds(id: number): string[] {
    const named = (
      this.db
        .prepare(
          `SELECT DISTINCT d.node AS node FROM node_devices d
           WHERE json_valid(d.shaping) AND json_extract(d.shaping,'$.conditioner')=?
             AND (d.node=? OR EXISTS(SELECT 1 FROM nodes n WHERE n.fingerprint=d.node AND n.removed=0))
           ORDER BY d.node`,
        )
        .all(id, this.options.masterId) as Array<{ node: string }>
    ).map((row) => row.node)
    const shaped = this.options.shapedOn?.(id) ?? []
    if (shaped.every((node) => named.includes(node))) return named
    return [...new Set([...named, ...shaped])].sort()
  }

  /** Sends the conditioner its node key list (`PUT /v1/keys`, signed by the master). */
  async syncKeys(id: number): Promise<string[]> {
    const row = this.row(id)
    if (row == null) throw new ConditionerRefusal(404, `No conditioner ${id}`)
    const keyIds = this.keyIds(id)
    const send = { list: keyIds.join('\n') }
    // Marked sent while in flight, so an edit meanwhile does not send it twice.
    this.sent.set(id, send)
    try {
      await this.call(row, 'PUT', '/v1/keys', { keyIds })
    } catch (error) {
      // Its own mark only: a re-pair may have sent the same list since.
      if (this.sent.get(id) === send) this.sent.delete(id)
      throw error
    }
    return keyIds
  }

  private async syncQuietly(id: number): Promise<void> {
    try {
      await this.syncKeys(id)
    } catch (error) {
      this.log(
        `The key list of conditioner ${id} was not sent: ${failureOf(error)}`,
      )
    }
  }

  /**
   * Sends each conditioner whose key list changed since it was last sent
   * its new list: after a node is added or removed, or a device's shaping
   * is saved. It runs once the edit's turn is over, after its commit.
   */
  syncChanged(): void {
    if (this.syncPending || this.stopped) return
    this.syncPending = true
    setImmediate(() => {
      this.syncPending = false
      if (this.stopped) return
      for (const row of this.rows())
        if (this.sent.get(row.id)?.list !== this.keyIds(row.id).join('\n'))
          void this.syncQuietly(row.id)
    })
  }

  private async call(
    row: Row,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    return await conditionerCall({
      address: conditionerAddress(row),
      certHash: row.cert_hash,
      method,
      path,
      ...(body === undefined ? {} : { body }),
      key: Buffer.from(row.root_key, 'base64url'),
    })
  }

  /**
   * Reads one conditioner's signed health into its row (or why it could
   * not), then sends its key list.
   */
  async poll(id: number): Promise<void> {
    const row = this.row(id)
    if (row == null) return
    let health: {
      version?: unknown
      interfaces?: unknown
      activeCount?: unknown
      maxSlots?: unknown
    }
    try {
      health = ((await this.call(row, 'GET', '/v1/health')) ??
        {}) as typeof health
    } catch (error) {
      this.load.delete(id)
      this.db
        .prepare(
          'UPDATE conditioners SET last_error=? WHERE id=? AND removed=0',
        )
        .run(failureOf(error), id)
      return
    }
    this.db
      .prepare(
        'UPDATE conditioners SET last_seen=?,version=?,interfaces=?,last_error=NULL WHERE id=? AND removed=0',
      )
      .run(
        this.options.database.now(),
        typeof health.version === 'string' ? health.version : null,
        Array.isArray(health.interfaces)
          ? JSON.stringify(health.interfaces)
          : null,
        id,
      )
    if (
      typeof health.activeCount === 'number' &&
      typeof health.maxSlots === 'number'
    )
      this.load.set(id, {
        activeCount: health.activeCount,
        maxSlots: health.maxSlots,
      })
    else this.load.delete(id)
    await this.syncQuietly(id)
  }

  /** One pass over every conditioner. */
  async pollAll(): Promise<void> {
    await Promise.all(this.rows().map(async (row) => await this.poll(row.id)))
  }

  private tick(): void {
    if (this.stopped) return
    this.running = this.running.then(async () => {
      if (this.stopped) return
      try {
        await this.pollAll()
      } catch (error) {
        // One failed pass never stops the polls that follow.
        this.log(`The conditioner health poll failed: ${failureOf(error)}`)
      }
    })
  }

  /** Polls now and every `pollMs`. */
  start(): void {
    this.stopped = false
    this.tick()
    this.timer = setInterval(() => {
      this.tick()
    }, this.options.pollMs ?? CONDITIONER_POLL_MS)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    await this.running
  }
}

/** `POST /api/v2/nodes`' answer for a paired conditioner. */
export function pairedAnswer(view: ConditionerView): ConditionerPaired {
  return {
    kind: CONDITIONER_KIND,
    conditioner: {
      id: view.id,
      name: view.name,
      host: view.host,
      port: view.port,
      certHash: view.certHash,
      version: view.version,
    },
  }
}
