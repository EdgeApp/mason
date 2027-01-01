import type { EventEmitter } from 'node:events'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  RESERVED_IP_MONTH,
  type ARecord,
  type CloudProvider,
  type DnsRecord,
  type ReservedIp,
} from '../cloud/digitalocean.js'
import type { MasterDatabase } from '../database.js'
import type { OfferFilter } from '../machines/catalog.js'
import { hostRegion } from '../machines/vmHostProvider.js'
import { hostOf } from '../../shared/api/vmHosts.js'
import {
  HELD,
  MachineRefusal,
  type MachineAddresses,
  type MachineRequest,
  type MachineRow,
} from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import type { ReapSource } from '../machines/reaper.js'
import {
  hoursWithin,
  monthEnd,
  monthOf,
  monthStart,
  type SpendRow,
} from '../machines/spend.js'
import type { Actor } from '../roles.js'
import type { Settings } from '../settings.js'
import { NoFreeAddress, type HostAddresses } from './hostAddresses.js'
import { PAIR_LABEL, storedPairs, type StoredAddressPair } from './settings.js'
import type {
  AddressCandidate,
  AddressCandidates,
  AddressClaim,
  AddressHeld,
  AddressPair,
  AddressPairHost,
  AddressPairSpend,
  AddressPairs as AddressPairsAnswer,
  AddressReleased,
  AddressRemoved,
  AddressSpend,
} from '../../shared/api/index.js'

/** An answer with its status: 400, 404, 409, 422, or 502 for a provider's refusal. */
export class AddressRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** One `address_assignments` row. */
export interface AssignmentRow {
  id: number
  name: string
  ip: string
  account: string
  machine: string | null
  /** The droplet it is assigned to; on a `pending` row, the one an assign was sent for. */
  droplet: string | null
  state: 'pending' | 'assigned' | 'outside' | 'gone' | 'released'
  claimed_by: string
  via: 'request' | 'create' | 'reconcile'
  created_at: number
  assigned_at: number | null
  released_at: number | null
  release_via: string | null
}

/** Why a closed row closed. */
export type ReleaseVia =
  | 'request'
  | 'destroy'
  | 'ttl'
  | 'stuck'
  | 'create-failed'
  | 'host-key-mismatch'
  | 'outside'
  | 'missed'
  | 'failed'
  | 'reconcile'
  | 'removed'

export interface AddressPairsOptions {
  database: MasterDatabase
  settings: Settings
  /** The stored cloud accounts. */
  accounts: () => CloudAccount[]
  /** An account's provider; undefined for an account with no key. */
  providerOf: (account: string) => CloudProvider | undefined
  /** The VM hosts' public addresses, which host pairs are and are leased from. */
  hostAddresses?: () => HostAddresses | undefined
  log?: (line: string) => void
}

/** A provider that can read, assign and unassign reserved IPs. */
type ReservedIps = Required<
  Pick<CloudProvider, 'reservedIp' | 'assignReservedIp' | 'unassignReservedIp'>
>

/** Whether a stored pair carries a label. */
function hasLabel(pair: StoredAddressPair, label: string): boolean {
  return pair.labels?.includes(label) === true
}

/** A labels body: `{labels}`, up to 10, each `PAIR_LABEL`; repeats kept once. */
export function pairLabels(body: unknown): string[] {
  const input = body as { labels?: unknown } | null | undefined
  if (
    input == null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => key !== 'labels') ||
    !Array.isArray(input.labels)
  )
    throw new AddressRefusal(400, 'A labels request is {labels}, a list')
  const labels = input.labels as unknown[]
  if (labels.length > 10)
    throw new AddressRefusal(400, 'An address pair has at most 10 labels')
  for (const label of labels)
    if (typeof label !== 'string' || !PAIR_LABEL.test(label))
      throw new AddressRefusal(
        400,
        `The label ${String(label).slice(0, 60)} is 1 to 60 lower-case letters, digits, colons, hyphens or underscores, starting with a letter or digit`,
      )
  return [...new Set(labels as string[])]
}

/** The master's own actors, as its audit rows name them. */
const masterActor = (label: string): Actor => ({ role: 'admin', label })

/** The states a machine can take a pair in. */
const CLAIMABLE = ['initializing', 'ready', 'init-failed']

/**
 * A machine that is not being torn down: held for a snapshot or a restore
 * it still exists, and so does any reserved IP on its droplet.
 */
const LIVE: string[] = ['creating', ...CLAIMABLE, ...HELD]

/** How often the reaper's tick reconciles the pool: once a minute at most. */
export const RECONCILE_MS = 60_000
/** How often the pool's A records are checked: at start, then every ten minutes. */
export const DNS_CHECK_MS = 600_000

/** The hours DigitalOcean's $5 a month for an unassigned reserved IP is spread over. */
const RESERVED_IP_HOURS = 672

/** Orders by name. */
const byName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/** Dollars and hours to six places. */
const round = (value: number): number => Math.round(value * 1e6) / 1e6

/** What the reaper's `addressPairs` source hands it: a pass, or a claim whose machine is gone. */
export type AddressReapItem =
  | { kind: 'reconcile' }
  | { kind: 'missed'; id: number }

/** Where DigitalOcean has a reserved IP: on a droplet, on none, or (undefined) nowhere, the IP deleted. */
type Where = { dropletId?: string } | undefined

/** One change a reconcile pass makes; `write` when it changes the database. */
interface Step {
  write: boolean
  run: () => void
}

/**
 * Why a destroyed machine's pair was released, from the machine's
 * `reason`: `ttl`, `stuck`, `create-failed` or `host-key-mismatch` by
 * prefix, else `destroy` (a request, or an init failure's reason that
 * destroy keeps).
 */
export function releaseVia(reason: string | null): ReleaseVia {
  if (reason === 'ttl') return 'ttl'
  for (const word of ['stuck', 'create-failed', 'host-key-mismatch'] as const)
    if (reason?.startsWith(word) === true) return word
  return 'destroy'
}

/** What a live read of an account found: the candidates, and each one's record (and host, for a host address). */
interface LiveRead extends AddressCandidates {
  found: Map<
    string,
    {
      ip: string
      region: string
      domain: string
      record: ARecord
      host?: string
    }
  >
}

const OPEN = "state IN ('pending','assigned','outside','gone')"

/**
 * The pool of DNS/IP address pairs: reserved IPs of a DigitalOcean account,
 * or public addresses of a Proxmox VM host (host pairs), that already have
 * an A record in one of the account's domains, imported by an
 * administrator. A host pair costs nothing, is never looked up among
 * reserved IPs, and takes its address through a host lease when its
 * machine is made. The pool is the `addressPairs` setting, written here only;
 * where each pair is lives in `address_assignments`, and what makes a pair
 * unusable (`invalid`) is a finding kept in memory.
 */
export class AddressPairs implements MachineAddresses {
  /** Pairs that cannot be used, and why. */
  private readonly findings = new Map<string, string>()
  /** Each pair's lock: the tail of the work queued on it. */
  private readonly locks = new Map<string, Promise<void>>()
  /** Work that writes after a request or an event, until it settles. */
  private readonly tasks = new Set<Promise<void>>()
  private stopped = false
  /** Pairs whose A record is wrong and could not be put back, and why. */
  private readonly dnsFindings = new Map<string, string>()
  /** When the last pass, and the last A-record check, began. */
  private lastReconcile: number | undefined
  private lastDns: number | undefined
  /** Accounts whose last reserved-IP read failed, logged once until one works. */
  private readonly failing = new Set<string>()
  /** Pairs whose last settling failed, logged once until one works. */
  private readonly failingPairs = new Set<string>()
  /** Pairs whose last A-record check failed, logged once until one works. */
  private readonly failingDns = new Set<string>()
  /** The reaper's items in flight, by key, run apart from its tick. */
  private readonly reaping = new Map<string, Promise<void>>()
  /** The start pass, which the address routes wait for. */
  private started: Promise<void> = Promise.resolve()

  constructor(private readonly options: AddressPairsOptions) {}

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }
  private now(): number {
    return this.options.database.now()
  }
  private log(line: string): void {
    ;(this.options.log ?? console.log)(line)
  }

  /**
   * Runs `body` holding one pair's lock: every step that reads or changes
   * where a pair is assigned runs under it, one at a time, in order.
   */
  private async locked<T>(name: string, body: () => Promise<T>): Promise<T> {
    const before = this.locks.get(name)
    let done!: () => void
    const mine = new Promise<void>((resolve) => (done = resolve))
    const tail = (before ?? Promise.resolve()).then(async () => await mine)
    this.locks.set(name, tail)
    try {
      await before
      return await body()
    } finally {
      done()
      if (this.locks.get(name) === tail) this.locks.delete(name)
    }
  }

  /** Whether a pair's lock is held: a claim, release or destroy in flight. */
  lockHeld(name: string): boolean {
    return this.locks.has(name)
  }

  /**
   * Runs work that writes, kept until it settles so `stop()` can wait for
   * it; refused once the pool is stopping.
   */
  private async track<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new AddressRefusal(503, 'The master is stopping')
    const task = work()
    const settled = task.then(
      () => undefined,
      () => undefined,
    )
    this.tasks.add(settled)
    void settled.finally(() => this.tasks.delete(settled))
    return await task
  }

  /** Refuses new work, then waits for every tracked piece of work to end. */
  async stop(): Promise<void> {
    this.stopped = true
    while (this.tasks.size > 0) await Promise.all([...this.tasks])
  }

  /** The pool, as stored: by name. */
  pool(): StoredAddressPair[] {
    return storedPairs(this.options.settings.value('addressPairs'))
  }

  /** What in the pool refers to a cloud account, for its removal's refusal. */
  usedBy(account: string): string[] {
    return this.pool()
      .filter((pair) => pair.account === account)
      .map((pair) => `address pair ${pair.name}`)
  }

  /** A pair's open row: a claim, an outside span or a gone span. */
  openRow(name: string): AssignmentRow | undefined {
    return this.db
      .prepare(`SELECT * FROM address_assignments WHERE name=? AND ${OPEN}`)
      .get(name) as AssignmentRow | undefined
  }

  /** Closes a row. */
  private close(id: number, via: ReleaseVia): void {
    this.db
      .prepare(
        "UPDATE address_assignments SET state='released', released_at=?, release_via=? WHERE id=?",
      )
      .run(this.options.database.now(), via, id)
  }

  /**
   * Stores the pool: `storeSetting`'s upsert without its `<area>.create`
   * audit row, since each change audits its own action.
   */
  private store(pairs: StoredAddressPair[], actor: Actor): void {
    pairs.sort(byName)
    this.db
      .prepare(
        'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by',
      )
      .run(
        'addressPairs',
        JSON.stringify({ pairs }),
        this.options.database.now(),
        actor.label,
      )
  }

  /**
   * A DigitalOcean account and its provider: the one named, else the only
   * one there is.
   */
  private digitalOcean(id: string | undefined): {
    id: string
    provider: CloudProvider
  } {
    const accounts = this.options
      .accounts()
      .filter((account) => account.provider === 'digitalocean')
    let chosen = id
    if (chosen == null) {
      if (accounts.length > 1)
        throw new AddressRefusal(
          400,
          `Name the account: ${accounts.map((account) => account.id).join(', ')}`,
        )
      if (accounts.length === 0)
        throw new AddressRefusal(404, 'No DigitalOcean account')
      chosen = accounts[0]!.id
    }
    const provider = accounts.some((account) => account.id === chosen)
      ? this.options.providerOf(chosen)
      : undefined
    if (provider == null)
      throw new AddressRefusal(404, `No DigitalOcean account named ${chosen}`)
    return { id: chosen, provider }
  }

  /** Who holds a reserved IP: nobody, a Mason test machine's droplet, or another droplet. */
  private heldBy(account: string, droplet: string | undefined): AddressHeld {
    if (droplet == null) return 'free'
    return this.db
      .prepare(
        "SELECT 1 FROM test_machines WHERE provider='digitalocean' AND account=? AND provider_id=? LIMIT 1",
      )
      .get(account, droplet) == null
      ? 'outside'
      : 'mason'
  }

  /**
   * Reads the account's reserved IPs, domains and A records now. A provider
   * error is 502 with its sentence.
   */
  private async live(
    account: string,
    provider: CloudProvider,
  ): Promise<LiveRead> {
    let ips: ReservedIp[]
    const names = new Map<string, { domain: string; records: ARecord[] }>()
    try {
      if (
        provider.reservedIps == null ||
        provider.domains == null ||
        provider.aRecords == null
      )
        throw new ProviderError(
          `Account ${account} cannot list reserved IPs and A records`,
          'other',
        )
      ips = await provider.reservedIps()
      for (const domain of await provider.domains())
        for (const record of await provider.aRecords(domain)) {
          const entry = names.get(record.name) ?? { domain, records: [] }
          entry.records.push(record)
          names.set(record.name, entry)
        }
    } catch (error) {
      if (error instanceof ProviderError)
        throw new AddressRefusal(502, error.message)
      throw error
    }
    const reserved = new Map(ips.map((ip) => [ip.ip, ip]))
    const hosts = this.options.hostAddresses?.()
    // Every VM host's addresses, each host's facts read once.
    const owners = hosts?.owners() ?? new Map<string, AddressPairHost>()
    const pool = this.pool()
    const out: LiveRead = {
      account,
      candidates: [],
      skipped: [],
      found: new Map(),
    }
    for (const [name, { domain, records }] of names) {
      if (
        !records.some(
          (record) => reserved.has(record.data) || owners.has(record.data),
        )
      )
        continue
      if (records.length > 1) {
        out.skipped.push({
          name,
          reason: `${name} has ${records.length} A records`,
        })
        continue
      }
      const record = records[0]!
      const ip = reserved.get(record.data)
      const inPool = pool.some((pair) => pair.name === name)
      if (ip == null) {
        // One of a VM host's public addresses.
        const host = owners.get(record.data)!
        const region = hostRegion(host.name)
        out.candidates.push({
          name,
          ip: record.data,
          region,
          domain,
          inPool,
          held: hosts!.held(host.fingerprint, record.data),
          host: { ...host },
        })
        out.found.set(name, {
          ip: record.data,
          region,
          domain,
          record,
          host: host.fingerprint,
        })
        continue
      }
      const candidate: AddressCandidate = {
        name,
        ip: ip.ip,
        region: ip.region,
        domain,
        inPool,
        held: this.heldBy(account, ip.dropletId),
      }
      out.candidates.push(candidate)
      out.found.set(name, { ip: ip.ip, region: ip.region, domain, record })
    }
    out.candidates.sort(byName)
    out.skipped.sort(byName)
    return out
  }

  /** `GET /api/v2/addresses/candidates`: what could join the pool from an account. */
  async candidates(account: string | undefined): Promise<AddressCandidates> {
    const chosen = this.digitalOcean(account)
    const { candidates, skipped } = await this.live(chosen.id, chosen.provider)
    return { account: chosen.id, candidates, skipped }
  }

  /**
   * `POST /api/v2/addresses`: adds the named candidates, all or none, each
   * re-read live; one `addressPair.import` audit row per name.
   */
  async import(actor: Actor, body: unknown): Promise<AddressPairsAnswer> {
    const input = (body ?? {}) as { account?: unknown; names?: unknown }
    if (input.account != null && typeof input.account !== 'string')
      throw new AddressRefusal(400, 'account is a cloud account ID')
    if (
      !Array.isArray(input.names) ||
      input.names.length === 0 ||
      input.names.some(
        (name) => typeof name !== 'string' || name === '' || name.length > 253,
      )
    )
      throw new AddressRefusal(400, 'names is a list of DNS names')
    const names = input.names as string[]
    for (const [index, name] of names.entries())
      if (names.indexOf(name) !== index)
        throw new AddressRefusal(400, `${name} is named twice`)
    const chosen = this.digitalOcean(
      (input.account ?? undefined) as string | undefined,
    )
    const inPool = (pool: StoredAddressPair[]): void => {
      for (const name of names)
        if (pool.some((pair) => pair.name === name))
          throw new AddressRefusal(409, `${name} is already in the pool`)
    }
    inPool(this.pool())
    const live = await this.live(chosen.id, chosen.provider)
    const adding = (pool: StoredAddressPair[]): StoredAddressPair[] => {
      const out: StoredAddressPair[] = []
      for (const name of names) {
        const found = live.found.get(name)
        if (found == null)
          throw new AddressRefusal(
            422,
            `${name} is not an A record of a reserved IP or of a Proxmox host's public address in ${chosen.id}`,
          )
        const other = [...pool, ...out].find((pair) => pair.ip === found.ip)
        if (other != null)
          throw new AddressRefusal(
            409,
            `${found.ip} is already in the pool as ${other.name}`,
          )
        out.push({
          name,
          ip: found.ip,
          account: chosen.id,
          region: found.region,
          domain: found.domain,
          label: found.record.label,
          recordId: found.record.id,
          addedAt: this.options.database.now(),
          addedBy: actor.label,
          ...(found.host == null ? {} : { host: found.host }),
        })
      }
      return out
    }
    // Checked against the pool as it is now: it may have changed while the
    // provider answered.
    this.options.database.transaction(() => {
      const pool = this.pool()
      inPool(pool)
      const added = adding(pool)
      this.store([...pool, ...added], actor)
      for (const pair of added)
        this.options.database.audit(actor, 'addressPair.import', pair.name)
    })
    return this.list(false)
  }

  /**
   * `DELETE /api/v2/addresses/:name`: a pair no machine holds leaves the
   * pool; DigitalOcean is not asked.
   */
  remove(actor: Actor, name: string): AddressRemoved {
    this.options.database.transaction(() => {
      const pool = this.pool()
      if (!pool.some((pair) => pair.name === name))
        throw new AddressRefusal(404, `No address pair ${name}`)
      const open = this.openRow(name)
      if (
        open != null &&
        (open.state === 'pending' || open.state === 'assigned')
      )
        throw new AddressRefusal(
          409,
          `Release ${name} from ${open.machine} first`,
        )
      this.store(
        pool.filter((pair) => pair.name !== name),
        actor,
      )
      this.options.database.audit(actor, 'addressPair.remove', name)
      if (open != null) this.close(open.id, 'removed')
    })
    this.findings.delete(name)
    this.dnsFindings.delete(name)
    return { removed: name }
  }

  /** A host pair's host, by its node's current name (its fingerprint once it is no VM host). */
  private hostView(host: string): AddressPairHost {
    return {
      fingerprint: host,
      name: this.options.hostAddresses?.()?.hostName(host) ?? host,
    }
  }

  /**
   * Why a pair is `invalid` while its address is gone: the reserved IP
   * deleted, or the address no longer one of its host's.
   */
  private goneReason(pair: StoredAddressPair): string {
    return pair.host == null
      ? `the reserved IP ${pair.ip} is gone`
      : `${pair.ip} is no longer a public address of ${this.hostView(pair.host).name}`
  }

  /** One pool pair, as the listing answers it. */
  private view(pair: StoredAddressPair): AddressPair {
    const out: AddressPair = {
      name: pair.name,
      ip: pair.ip,
      account: pair.account,
      region: this.regionOf(pair),
      ...(pair.host == null ? {} : { host: this.hostView(pair.host) }),
      state: 'free',
    }
    const row = this.openRow(pair.name)
    if (row?.state === 'pending' || row?.state === 'assigned') {
      out.state = row.state
      out.machine = row.machine!
      if (row.assigned_at != null) out.assignedAt = row.assigned_at
    } else if (row?.state === 'outside') out.state = 'outside'
    else if (row?.state === 'gone') {
      out.state = 'invalid'
      out.reason = this.goneReason(pair)
    } else if (pair.host != null) {
      // A host pair is assigned while an open lease holds its address, even
      // once its machine's claim closed at the start of its teardown, until
      // the VM is gone; outside while a VM holds it with no lease.
      const hosts = this.options.hostAddresses?.()
      const lease = hosts?.leaseOn(pair.host, pair.ip)
      if (lease != null) {
        out.state = 'assigned'
        // A pool machine's id is no test machine's: it is named apart.
        if (lease.holder.kind === 'test') out.machine = lease.holder.id
        else out.poolMachine = hosts!.label(lease.holder)
        out.assignedAt = lease.heldAt
      } else if (hosts?.held(pair.host, pair.ip) === 'outside')
        out.state = 'outside'
      else {
        // No VM gets the address while the host has no default route on
        // its public bridge.
        const lost = hosts?.routeLost(pair.host)
        if (lost != null) {
          out.state = 'invalid'
          out.reason = lost
        }
      }
    }
    const finding =
      this.findings.get(pair.name) ?? this.dnsFindings.get(pair.name)
    if (finding != null) {
      out.state = 'invalid'
      out.reason = finding
    }
    if (pair.labels != null && pair.labels.length > 0)
      out.labels = [...pair.labels]
    return out
  }

  /**
   * `GET /api/v2/addresses`: every pool pair by name, or only the free ones;
   * with `label`, only the pairs carrying it.
   */
  list(available: boolean, label?: string): AddressPairsAnswer {
    return {
      pairs: this.pool()
        .filter((pair) => label == null || hasLabel(pair, label))
        .map((pair) => this.view(pair))
        .filter((pair) => !available || pair.state === 'free'),
    }
  }

  /**
   * `PUT /api/v2/addresses/:name/labels`: replaces a pair's labels, in any
   * state; `[]` clears them. One `addressPair.labels` audit row; answers
   * the pair.
   */
  setLabels(actor: Actor, name: string, body: unknown): AddressPair {
    const labels = pairLabels(body)
    this.options.database.transaction(() => {
      const pool = this.pool()
      const pair = pool.find((entry) => entry.name === name)
      if (pair == null) throw new AddressRefusal(404, `No address pair ${name}`)
      if (labels.length > 0) pair.labels = labels
      else delete pair.labels
      this.store(pool, actor)
      this.options.database.audit(actor, 'addressPair.labels', name)
    })
    return this.view(this.pair(name)!)
  }

  /**
   * Records that DigitalOcean has a pair's reserved IP on a droplet that is
   * no Mason test machine: an open `outside` row, kept when it names the same
   * droplet; one for another droplet, or a `gone` row, is closed first.
   */
  markOutside(name: string, droplet: string, actor: Actor): void {
    this.options.database.transaction(() => {
      const pair = this.pool().find((entry) => entry.name === name)
      if (pair == null) throw new Error(`No address pair ${name}`)
      const open = this.openRow(name)
      if (open?.state === 'outside' && open.droplet === droplet) return
      if (open?.state === 'pending' || open?.state === 'assigned')
        throw new Error(`${name} is held by ${open.machine}`)
      if (open != null) this.close(open.id, 'reconcile')
      this.db
        .prepare(
          "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at) VALUES(?,?,?,NULL,?,'outside',?,'reconcile',?)",
        )
        .run(
          name,
          pair.ip,
          pair.account,
          droplet,
          actor.label,
          this.options.database.now(),
        )
    })
  }

  /** Marks a pair unusable, with why. */
  markInvalid(name: string, reason: string): void {
    this.findings.set(name, reason)
  }

  /** Drops a pair's finding and closes its open `outside` or `gone` row. */
  clearFinding(name: string): void {
    this.findings.delete(name)
    this.options.database.transaction(() => {
      const open = this.openRow(name)
      if (open?.state === 'outside' || open?.state === 'gone')
        this.close(open.id, 'reconcile')
    })
  }

  /** A pool pair by name. */
  private pair(name: string): StoredAddressPair | undefined {
    return this.pool().find((pair) => pair.name === name)
  }

  /** A pair's state, as the listing answers it. */
  private stateOf(pair: StoredAddressPair): AddressPair['state'] {
    return this.view(pair).state
  }

  /**
   * The regions where the pool has a pair that is not `invalid` for a
   * provider's account: a DigitalOcean account's reserved IPs, or a VM
   * host's (`host:<fingerprint>`) addresses.
   */
  usableRegions(account: string): Set<string> {
    return this.regionsWhere(account, (state) => state !== 'invalid')
  }

  /**
   * Whether a pool pair is a provider's: a host pair its VM host's
   * (`host:<fingerprint>`), any other its DigitalOcean account's.
   */
  private forAccount(
    pair: StoredAddressPair,
    account: string | undefined,
  ): boolean {
    const host = hostOf(account)
    return host != null
      ? pair.host === host
      : pair.host == null && pair.account === account
  }

  /** A pair's region: a host pair's is its host's, from the node's current name. */
  private regionOf(pair: StoredAddressPair): string {
    if (pair.host == null) return pair.region
    const name = this.options.hostAddresses?.()?.hostName(pair.host)
    return name == null ? pair.region : hostRegion(name)
  }

  /** The address-pair pool's addresses on a VM host, each with its pair's name. */
  hostIps(host: string): Map<string, string> {
    return new Map(
      this.pool()
        .filter((pair) => pair.host === host)
        .map((pair) => [pair.ip, pair.name]),
    )
  }

  /** The regions of an account's pool pairs (carrying `label` when given) whose state passes `test`. */
  private regionsWhere(
    account: string,
    test: (state: AddressPair['state']) => boolean,
    label?: string,
  ): Set<string> {
    return new Set(
      this.pool()
        .filter(
          (pair) =>
            this.forAccount(pair, account) &&
            (label == null || hasLabel(pair, label)) &&
            test(this.stateOf(pair)),
        )
        .map((pair) => this.regionOf(pair)),
    )
  }

  /** The first `free` pair, by name, in an account and region, carrying `label` when given. */
  private firstFree(
    account: string,
    region: string,
    label?: string,
  ): StoredAddressPair | undefined {
    return this.pool().find(
      (pair) =>
        this.forAccount(pair, account) &&
        this.regionOf(pair) === region &&
        (label == null || hasLabel(pair, label)) &&
        this.stateOf(pair) === 'free',
    )
  }

  /** Whether a claim is a host pair's: its pair's, or its machine on a VM host. */
  private onHost(row: AssignmentRow): boolean {
    return (
      this.pair(row.name)?.host != null ||
      (row.machine != null &&
        hostOf(this.machineRow(row.machine)?.account) != null)
    )
  }

  /** A machine's open claim: `pending` or `assigned`. */
  claimOf(machine: string): AssignmentRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM address_assignments WHERE machine=? AND state IN ('pending','assigned')",
      )
      .get(machine) as AssignmentRow | undefined
  }

  private machineRow(id: string): MachineRow | undefined {
    return this.db.prepare('SELECT * FROM test_machines WHERE id=?').get(id) as
      | MachineRow
      | undefined
  }

  /** An account's provider, able to assign reserved IPs. */
  private cloud(account: string): ReservedIps {
    const provider = this.options.providerOf(account)
    if (
      provider?.reservedIp == null ||
      provider.assignReservedIp == null ||
      provider.unassignReservedIp == null
    )
      throw new ProviderError(
        `Account ${account} cannot assign reserved IPs`,
        'other',
      )
    return provider as ReservedIps
  }

  /** Writes a pair's `pending` row for a machine. */
  private pending(
    pair: StoredAddressPair,
    machine: string,
    actor: Actor,
    via: 'request' | 'create',
  ): void {
    this.db
      .prepare(
        "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at) VALUES(?,?,?,?,NULL,'pending',?,?,?)",
      )
      .run(
        pair.name,
        pair.ip,
        pair.account,
        machine,
        actor.label,
        via,
        this.now(),
      )
  }

  /**
   * Under the pair's lock, with its `pending` row written: reads the IP
   * from DigitalOcean now, refuses one on another droplet (the row
   * `released` with `failed` and the pair marked `outside`), assigns it to
   * the droplet unless it is there already, no action still running on it,
   * and records the claim. Answers when it was assigned. An IP still on the
   * droplet of a Mason machine being torn down is not refused: that
   * machine's release has closed its claim, and the assign moves the IP
   * (DigitalOcean's 422 while that droplet settles is asked again).
   */
  private async assign(
    row: AssignmentRow,
    droplet: string,
    actor: Actor,
  ): Promise<number> {
    const cloud = this.cloud(row.account)
    const live = await cloud.reservedIp(row.ip)
    const elsewhere = live?.dropletId
    if (elsewhere != null && elsewhere !== droplet) {
      const holder = this.dropletMachine(row.account, elsewhere)
      if (holder == null || LIVE.includes(holder.state)) {
        this.options.database.transaction(() => {
          this.close(row.id, 'failed')
          this.markOutside(row.name, elsewhere, actor)
        })
        throw new AddressRefusal(
          409,
          `Address pair ${row.name} is assigned outside Mason`,
        )
      }
    }
    // A locked IP on the droplet is an assign not done yet: the call waits for it.
    if (elsewhere !== droplet || live?.locked === true) {
      // Known before it is sent: an assign whose answer is lost may take.
      this.db
        .prepare('UPDATE address_assignments SET droplet=? WHERE id=?')
        .run(droplet, row.id)
      await cloud.assignReservedIp(row.ip, droplet)
    }
    return this.assigned(row, droplet, actor)
  }

  /** Records a claim `assigned` to a droplet (or a VM, by its name) and audits it. */
  private assigned(row: AssignmentRow, droplet: string, actor: Actor): number {
    const at = this.now()
    this.options.database.transaction(() => {
      this.db
        .prepare(
          "UPDATE address_assignments SET state='assigned', droplet=?, assigned_at=? WHERE id=?",
        )
        .run(droplet, at, row.id)
      this.options.database.audit(
        actor,
        'addressPair.claim',
        `${row.name} ${row.machine}`,
      )
    })
    return at
  }

  /**
   * Why a machine cannot take a pair now (a 404 or 409), or the pair it
   * takes: the named one, else the first free one in its account and region.
   */
  private claimable(
    machine: MachineRow,
    name: string | undefined,
  ): StoredAddressPair {
    const id = machine.id
    if (hostOf(machine.account) != null)
      throw new AddressRefusal(
        409,
        `Machine ${id} is on a VM host: its address is set when it is made`,
      )
    if (!CLAIMABLE.includes(machine.state))
      throw new AddressRefusal(409, `Machine ${id} is ${machine.state}`)
    const account = machine.account
    if (
      machine.provider !== 'digitalocean' ||
      account == null ||
      machine.provider_id == null ||
      !this.pool().some(
        (pair) =>
          pair.host == null &&
          pair.account === account &&
          pair.region === machine.region,
      )
    )
      throw new AddressRefusal(409, `Machine ${id} cannot take an address pair`)
    const open = this.claimOf(id)
    if (open != null)
      throw new AddressRefusal(409, `Machine ${id} already has ${open.name}`)
    if (name == null) {
      const free = this.firstFree(account, machine.region)
      if (free == null)
        throw new AddressRefusal(
          409,
          `No free address pair in ${machine.region}`,
        )
      return free
    }
    const pair = this.pair(name)
    if (pair == null) throw new AddressRefusal(404, `No address pair ${name}`)
    if (pair.host != null)
      throw new AddressRefusal(
        409,
        `Address pair ${name} is a public address of ${this.hostView(pair.host).name}; machine ${id} is in ${machine.region}`,
      )
    if (pair.account !== account)
      throw new AddressRefusal(
        409,
        `Address pair ${name} belongs to account ${pair.account}; machine ${id} to ${account}`,
      )
    if (pair.region !== machine.region)
      throw new AddressRefusal(
        409,
        `Address pair ${name} is in ${pair.region}; machine ${id} is in ${machine.region}`,
      )
    const state = this.stateOf(pair)
    if (state !== 'free')
      throw new AddressRefusal(409, `Address pair ${name} is ${state}`)
    return pair
  }

  /**
   * `POST /api/v2/test-machines/:id/address`: assigns a pool pair to a live
   * machine the actor may reach (the route checks access) and records it.
   */
  async claim(
    actor: Actor,
    id: string,
    name: string | undefined,
  ): Promise<AddressClaim> {
    return await this.track(async () => {
      // A named pair is checked under its lock, so a claim of a pair whose
      // release is in flight waits for it; with no name, the first free one,
      // picked again when another took it before its lock was had.
      for (;;) {
        const answer = await this.claimOnce(actor, id, name)
        if (answer != null) return answer
      }
    })
  }

  /** One try of `claim`: undefined when no name was given and the pair picked was taken meanwhile. */
  private async claimOnce(
    actor: Actor,
    id: string,
    name: string | undefined,
  ): Promise<AddressClaim | undefined> {
    const first = this.machineRow(id)
    if (first == null) throw new AddressRefusal(404, `No test machine ${id}`)
    const chosen = name ?? this.claimable(first, undefined).name
    return await this.locked(chosen, async () => {
      const machine = this.machineRow(id)!
      const pair = this.claimable(machine, name)
      if (pair.name !== chosen) return undefined
      this.pending(pair, id, actor, 'request')
      const row = this.claimOf(id)!
      let assignedAt: number
      try {
        assignedAt = await this.assign(row, machine.provider_id!, actor)
      } catch (error) {
        if (error instanceof AddressRefusal) throw error
        if (this.claimOf(id)?.state === 'pending') this.close(row.id, 'failed')
        if (error instanceof ProviderError)
          throw new AddressRefusal(502, error.message)
        throw error
      }
      return {
        name: pair.name,
        ip: pair.ip,
        region: pair.region,
        machine: id,
        assignedAt,
      }
    })
  }

  /**
   * `DELETE /api/v2/test-machines/:id/address`: unassigns the machine's pair
   * at DigitalOcean, only while DigitalOcean still has it on the machine's
   * droplet, and closes its claim. An IP moved elsewhere is left where it
   * is, for the next pass to mark `outside`.
   */
  async release(actor: Actor, id: string): Promise<AddressReleased> {
    return await this.track(async () => {
      // A VM host's machine keeps its address for its life: destroy releases it.
      if (hostOf(this.machineRow(id)?.account) != null)
        throw new AddressRefusal(
          409,
          `Machine ${id} is on a VM host: its address is set when it is made`,
        )
      const open = this.claimOf(id)
      if (open == null)
        throw new AddressRefusal(404, `Machine ${id} has no address pair`)
      return await this.locked(open.name, async () => {
        const row = this.claimOf(id)
        if (row == null)
          throw new AddressRefusal(404, `Machine ${id} has no address pair`)
        // A `pending` claim with a droplet had an assign sent, which may have
        // taken although its answer was lost.
        if (row.droplet != null)
          try {
            await this.unassignFromDroplet(row)
          } catch (error) {
            if (error instanceof ProviderError)
              throw new AddressRefusal(502, error.message)
            throw error
          }
        this.options.database.transaction(() => {
          this.close(row.id, 'request')
          this.options.database.audit(
            actor,
            'addressPair.release',
            `${row.name} ${id}`,
          )
        })
        return { released: row.name }
      })
    })
  }

  /**
   * Listens for test machines' teardowns: each one's pair is released
   * without holding the teardown up.
   */
  listen(machines: EventEmitter): void {
    machines.on('destroying', (id: string) => {
      if (this.claimOf(id) == null) return
      this.track(async () => {
        await this.destroyed(id)
      }).catch((error: unknown) =>
        this.log(
          `The address pair of test machine ${id} was not released: ${(error as Error).message}`,
        ),
      )
    })
  }

  /**
   * Unassigns a claim's IP only while DigitalOcean still has it on the
   * droplet, or is still moving it there: the unassign takes the IP off
   * whichever droplet holds it, so one moved outside Mason is never taken
   * off its new droplet. The unassign checks the droplet again once any
   * action holding the IP (a move under way) has finished.
   */
  private async unassignFromDroplet(row: AssignmentRow): Promise<void> {
    const { droplet } = row
    if (droplet == null) return
    const cloud = this.cloud(row.account)
    const live = await cloud.reservedIp(row.ip)
    if (live?.dropletId === droplet || live?.locked === true)
      await cloud.unassignReservedIp(row.ip, droplet)
  }

  /**
   * A machine's teardown started: under its pair's lock, an assigned IP
   * still on the machine's droplet is unassigned (best effort: DigitalOcean
   * also drops it with the droplet) and the claim is closed with the word
   * the machine's reason gives.
   */
  private async destroyed(id: string): Promise<void> {
    const open = this.claimOf(id)
    if (open == null) return
    await this.locked(open.name, async () => {
      const row = this.claimOf(id)
      if (row == null) return
      const via = releaseVia(this.machineRow(id)?.reason ?? null)
      // A host pair's address goes with its VM: its lease is released once
      // the VM is gone, and DigitalOcean is never asked.
      if (row.state === 'assigned' && !this.onHost(row))
        try {
          await this.unassignFromDroplet(row)
        } catch (error) {
          this.log(
            `Address pair ${row.name} could not be unassigned from test machine ${id}; DigitalOcean drops it with the droplet: ${(error as Error).message}`,
          )
        }
      this.options.database.transaction(() => {
        this.close(row.id, via)
        this.options.database.audit(
          masterActor(`master ${via}`),
          'addressPair.release',
          `${row.name} ${id}`,
        )
      })
    })
  }

  /**
   * The filter a request with a pair resolves through (`MachineAddresses`).
   * A named pair must be free and, with `region`, in that region (422); with
   * `addressPairLabel` only free pairs carrying the label count.
   */
  filter(request: MachineRequest): OfferFilter | undefined {
    if (request.addressPair !== true) return undefined
    const label = request.addressPairLabel
    const refusal = (platform: string): string =>
      label == null
        ? `No free address pair in a region that offers ${platform}`
        : `No free address pair labelled ${label} in a region that offers ${platform}`
    const name = request.addressPairName
    if (name == null) {
      // Each account's regions with a free pair, read once per request.
      const free = new Map<string, Set<string>>()
      const freeIn = (account: string): Set<string> => {
        let regions = free.get(account)
        if (regions == null) {
          regions = this.regionsWhere(
            account,
            (state) => state === 'free',
            label,
          )
          free.set(account, regions)
        }
        return regions
      }
      return {
        holds: (provider, offer): boolean =>
          provider.account != null &&
          (provider.name === 'digitalocean' ||
            hostOf(provider.account) != null) &&
          freeIn(provider.account).has(offer.region),
        refusal,
      }
    }
    const pair = this.pair(name)
    if (pair == null) throw new MachineRefusal(422, `No address pair ${name}`)
    const state = this.stateOf(pair)
    if (state !== 'free')
      throw new MachineRefusal(422, `Address pair ${name} is ${state}`)
    const region = this.regionOf(pair)
    if (request.region != null && request.region !== region)
      throw new MachineRefusal(
        422,
        `Address pair ${name} is in ${region}, not ${request.region}`,
      )
    return {
      // A host pair's machine is on its host only.
      holds: (provider, offer): boolean =>
        pair.host != null
          ? hostOf(provider.account) === pair.host
          : provider.name === 'digitalocean' &&
            provider.account === pair.account &&
            offer.region === pair.region,
      refusal,
    }
  }

  /**
   * Holds a pair for a machine being made, inside its create transaction:
   * the named one, else the first free one in the offer's account and
   * region (carrying `addressPairLabel` when given). None free now is a 422
   * and nothing is written.
   */
  hold(
    id: string,
    request: MachineRequest,
    provider: MachineProvider,
    offer: PlatformOffer,
    actor: Actor,
  ): void {
    const account = provider.account
    const name = request.addressPairName
    const pair =
      name != null
        ? this.pair(name)
        : account == null
          ? undefined
          : this.firstFree(account, offer.region, request.addressPairLabel)
    if (name != null) {
      if (pair == null) throw new MachineRefusal(422, `No address pair ${name}`)
      const { state, reason } = this.view(pair)
      if (state !== 'free')
        throw new MachineRefusal(
          422,
          `Address pair ${name} is ${state}${reason == null ? '' : `: ${reason}`}`,
        )
    }
    const none = new MachineRefusal(
      422,
      request.addressPairLabel == null
        ? `No free address pair in a region that offers ${offer.os} ${offer.version}`
        : `No free address pair labelled ${request.addressPairLabel} in a region that offers ${offer.os} ${offer.version}`,
    )
    if (
      pair == null ||
      !this.forAccount(pair, account) ||
      (pair.host == null && pair.region !== offer.region)
    )
      throw none
    this.pending(pair, id, actor, 'create')
    // A host pair's address is leased with it, in the same transaction: the
    // VM is made with it.
    if (pair.host != null) {
      const hosts = this.options.hostAddresses?.()
      if (hosts == null) throw none
      try {
        hosts.lease(pair.host, { kind: 'test', id }, { pair: pair.name })
      } catch (error) {
        if (error instanceof NoFreeAddress) throw none
        throw error
      }
    }
  }

  /**
   * Assigns a machine's held pair once its address is known; an assigned
   * one is left as it is. Throws the sentence the machine is destroyed
   * with when it cannot.
   */
  async attach(id: string): Promise<void> {
    const open = this.claimOf(id)
    if (open?.state !== 'pending') return
    await this.track(async () => {
      await this.locked(open.name, async () => {
        const row = this.claimOf(id)
        if (row?.state !== 'pending') return
        const droplet = this.machineRow(id)?.provider_id
        if (droplet == null)
          throw new Error(
            `test machine ${id} has no droplet to assign ${row.name} to`,
          )
        // A host pair's address went into the VM's network at create.
        if (this.onHost(row))
          this.assigned(row, droplet, masterActor('master create'))
        else await this.assign(row, droplet, masterActor('master create'))
      })
    })
  }

  /**
   * A machine's droplet is being replaced: under its pair's lock, an
   * assigned DigitalOcean IP still on the old droplet is unassigned, and the
   * claim goes back to `pending` with no droplet, for `attach` to assign to
   * the new one. A host pair's address goes into the new VM at create, so
   * its claim only goes back. A pending claim, or none, is left alone.
   * Throws why the IP could not be unassigned.
   */
  async detach(id: string): Promise<void> {
    const open = this.claimOf(id)
    if (open?.state !== 'assigned') return
    await this.track(async () => {
      await this.locked(open.name, async () => {
        const row = this.claimOf(id)
        if (row?.state !== 'assigned') return
        if (!this.onHost(row)) await this.unassignFromDroplet(row)
        this.options.database.transaction(() => {
          this.db
            .prepare(
              "UPDATE address_assignments SET state='pending', droplet=NULL, assigned_at=NULL WHERE id=? AND state='assigned'",
            )
            .run(row.id)
          this.options.database.audit(
            masterActor('master replace'),
            'addressPair.detach',
            `${row.name} ${id}`,
          )
        })
      })
    })
  }

  /** The init script's `MASON_ADDRESS_NAME` and `MASON_ADDRESS_IP`. */
  initEnv(id: string): Record<string, string> | undefined {
    const pair = this.pairOf(id)
    return pair == null
      ? undefined
      : { MASON_ADDRESS_NAME: pair.name, MASON_ADDRESS_IP: pair.ip }
  }

  /** The pair a machine holds, pending or assigned. */
  pairOf(id: string): { name: string; ip: string } | undefined {
    const row = this.claimOf(id)
    return row == null ? undefined : { name: row.name, ip: row.ip }
  }

  /** The pair each machine holds, pending or assigned, by machine id, in one query. */
  openPairs(): Map<string, { name: string; ip: string }> {
    return new Map(
      (
        this.db
          .prepare(
            "SELECT machine,name,ip FROM address_assignments WHERE machine IS NOT NULL AND state IN ('pending','assigned')",
          )
          .all() as Array<{ machine: string; name: string; ip: string }>
      ).map(({ machine, name, ip }) => [machine, { name, ip }]),
    )
  }

  /**
   * Records that a pair's address is gone (DigitalOcean no longer has its
   * reserved IP, or its host no longer lists it): the pair
   * is `invalid`, with an open `gone` row from now (an open one is kept;
   * an open `outside` row is closed with `reconcile` first).
   */
  markGone(name: string): void {
    const pair = this.pair(name)
    if (pair == null) throw new Error(`No address pair ${name}`)
    this.markInvalid(name, this.goneReason(pair))
    this.options.database.transaction(() => {
      const open = this.openRow(name)
      if (open?.state === 'gone') return
      if (open?.state === 'pending' || open?.state === 'assigned')
        throw new Error(`${name} is held by ${open.machine}`)
      if (open != null) this.close(open.id, 'reconcile')
      this.db
        .prepare(
          "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at) VALUES(?,?,?,NULL,NULL,'gone','master reconcile','reconcile',?)",
        )
        .run(name, pair.ip, pair.account, this.now())
    })
  }

  /**
   * Starts the pool: one reconcile pass now, run as the reaper's
   * `reconcile` item so no tick starts another beside it. The address
   * routes wait for its settling half (`ready()`), so a state DigitalOcean
   * changed while the master was down is right before they answer; its
   * A-record checks go on after.
   */
  start(): void {
    let settled!: () => void
    this.started = new Promise<void>((resolve) => (settled = resolve))
    this.background(
      'reconcile',
      'The address pairs could not be reconciled at start',
      async () => {
        try {
          await this.reconcile(settled)
        } finally {
          settled()
        }
      },
    )
    if (!this.reaping.has('reconcile')) settled()
  }

  /** Resolves once the start pass has settled every pair. */
  async ready(): Promise<void> {
    await this.started
  }

  /** The Mason test machine on a droplet of an account, the latest one. */
  private dropletMachine(
    account: string,
    droplet: string,
  ): MachineRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM test_machines WHERE provider='digitalocean' AND account=? AND provider_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(account, droplet) as MachineRow | undefined
  }

  /**
   * One reconcile pass: per account with pool pairs, its reserved IPs read
   * once, then each pair settled under its lock (a pair whose lock is held
   * is skipped this pass); `settled` is called once every pair has been.
   * Then, at start and every ten minutes, each pair's A record is checked
   * and put back under its lock, a pair whose lock is held left for the
   * next pass. A failing account read, or a pair that
   * fails to settle or to be checked, is logged once and keeps its state;
   * the other pairs go on all the same. The A records count as checked
   * only when every pair's check ran.
   */
  async reconcile(settled?: () => void): Promise<void> {
    const now = this.now()
    this.lastReconcile = now
    const dns = this.lastDns == null || now - this.lastDns >= DNS_CHECK_MS
    const pool = this.pool()
    // Host pairs from their hosts' stored facts: never among reserved IPs.
    for (const pair of pool.filter((entry) => entry.host != null)) {
      if (this.lockHeld(pair.name)) continue
      try {
        await this.locked(pair.name, async () => {
          this.settleHost(pair)
          await Promise.resolve()
        })
        this.failingPairs.delete(pair.name)
      } catch (error) {
        if (!this.failingPairs.has(pair.name))
          this.log(
            `Address pair ${pair.name} could not be reconciled; it keeps its state: ${(error as Error).message}`,
          )
        this.failingPairs.add(pair.name)
      }
    }
    const reserved = pool.filter((pair) => pair.host == null)
    const accounts = [...new Set(reserved.map((pair) => pair.account))]
    for (const account of accounts) {
      const provider = this.options.providerOf(account)
      if (provider?.reservedIps == null) continue
      let snapshot: Map<string, ReservedIp>
      try {
        snapshot = new Map(
          (await provider.reservedIps()).map((ip) => [ip.ip, ip]),
        )
        this.failing.delete(account)
      } catch (error) {
        if (!this.failing.has(account))
          this.log(
            `The reserved IPs of ${account} could not be read; its address pairs keep their states: ${(error as Error).message}`,
          )
        this.failing.add(account)
        continue
      }
      for (const pair of reserved.filter(
        (entry) => entry.account === account,
      )) {
        if (this.lockHeld(pair.name)) continue
        try {
          await this.locked(pair.name, async () => {
            await this.settle(pair, snapshot, provider)
          })
          this.failingPairs.delete(pair.name)
        } catch (error) {
          if (!this.failingPairs.has(pair.name))
            this.log(
              `Address pair ${pair.name} could not be reconciled; it keeps its state: ${(error as Error).message}`,
            )
          this.failingPairs.add(pair.name)
        }
      }
    }
    settled?.()
    if (!dns) return
    let checked = true
    for (const account of new Set(pool.map((pair) => pair.account))) {
      const provider = this.options.providerOf(account)
      if (provider == null) continue
      for (const pair of pool.filter(
        (entry) =>
          entry.account === account &&
          (entry.host != null || provider.reservedIps != null),
      )) {
        if (this.lockHeld(pair.name)) {
          checked = false
          continue
        }
        try {
          await this.locked(pair.name, async () => {
            await this.checkDns(pair, provider)
          })
          this.failingDns.delete(pair.name)
        } catch (error) {
          checked = false
          if (!this.failingDns.has(pair.name))
            this.log(
              `The A record of address pair ${pair.name} could not be checked: ${(error as Error).message}`,
            )
          this.failingDns.add(pair.name)
        }
      }
    }
    if (checked) this.lastDns = now
  }

  /**
   * Settles one host pair, under its lock, from its host's stored facts: a
   * `pending` claim of a machine that is up is `assigned` (its address went
   * into the VM at create); an address its host no longer lists (or a host
   * removed) makes the pair `invalid`, with an open `gone` row; and one
   * listed again closes that row and drops the finding. A host still a
   * node that reports no VM-host facts for now changes nothing. Its lease
   * and an outside VM are read by `view` as they are.
   */
  private settleHost(stored: StoredAddressPair): void {
    const pair = this.pair(stored.name)
    if (pair?.ip !== stored.ip || pair.host == null) return
    const name = pair.name
    const addresses = this.options.hostAddresses?.()
    const listed =
      addresses == null ? false : addresses.listsAddress(pair.host, pair.ip)
    this.options.database.transaction(() => {
      const open = this.openRow(name)
      if (open?.state === 'pending' || open?.state === 'assigned') {
        const machine = this.machineRow(open.machine!)
        // A machine torn down is the destroy listener's or the reaper
        // item's; a pending row of a machine still creating, attach's.
        if (
          open.state === 'pending' &&
          machine != null &&
          CLAIMABLE.includes(machine.state) &&
          machine.provider_id != null
        )
          this.assigned(
            open,
            machine.provider_id,
            masterActor('master reconcile'),
          )
        return
      }
      // A host that reports no facts for now keeps its pairs as they are.
      if (listed === undefined) return
      if (!listed) {
        if (open?.state === 'gone')
          this.markInvalid(name, this.goneReason(pair))
        else this.markGone(name)
        return
      }
      if (open?.state === 'gone') {
        this.close(open.id, 'reconcile')
        this.findings.delete(name)
      }
    })
  }

  /**
   * Settles one pair, under its lock: the rules are applied to the
   * account's snapshot, and when they call for a change in the database,
   * to a live read of the IP instead, since a claim or release may have
   * finished after the snapshot was taken.
   */
  private async settle(
    stored: StoredAddressPair,
    snapshot: Map<string, ReservedIp>,
    provider: CloudProvider,
  ): Promise<void> {
    const pair = this.pair(stored.name)
    if (pair?.ip !== stored.ip) return
    const where = (ip: ReservedIp | undefined): Where =>
      ip == null
        ? undefined
        : ip.dropletId == null
          ? {}
          : { dropletId: ip.dropletId }
    let steps = this.steps(pair, where(snapshot.get(pair.ip)))
    if (steps.some((step) => step.write)) {
      if (provider.reservedIp == null) return
      const live = where(await provider.reservedIp(pair.ip))
      // The pair may have left the pool while DigitalOcean answered.
      if (this.pair(stored.name)?.ip !== stored.ip) return
      steps = this.steps(pair, live)
    }
    this.options.database.transaction(() => {
      for (const step of steps) step.run()
    })
  }

  /**
   * What reconciliation does to one pair, given where DigitalOcean has its
   * IP: a claim the IP left is released (`outside`); an orphaned `pending`
   * claim is settled; then, by where the IP is, the pair is marked gone,
   * outside, or assigned to the Mason machine whose droplet has it.
   */
  private steps(pair: StoredAddressPair, where: Where): Step[] {
    const name = pair.name
    const actor = masterActor('master reconcile')
    const out: Step[] = []
    let open = this.openRow(name)
    if (open?.state === 'pending' || open?.state === 'assigned') {
      const row = open
      const machine = this.machineRow(row.machine!)
      // A machine torn down, or gone, is the destroy listener's or the
      // reaper item's; a pending row of a machine still creating, attach's.
      if (machine == null || !LIVE.includes(machine.state)) return out
      if (row.state === 'pending') {
        if (!CLAIMABLE.includes(machine.state)) return out
        const droplet = machine.provider_id
        if (droplet != null && where?.dropletId === droplet) {
          out.push({
            write: true,
            run: () => {
              this.db
                .prepare(
                  "UPDATE address_assignments SET state='assigned', droplet=?, assigned_at=? WHERE id=?",
                )
                .run(droplet, this.now(), row.id)
              this.options.database.audit(
                actor,
                'addressPair.claim',
                `${name} ${machine.id}`,
              )
            },
          })
          return out
        }
        out.push({
          write: true,
          run: () => {
            this.close(row.id, 'failed')
            this.log(
              `The claim of ${name} for test machine ${machine.id} never finished; it is closed`,
            )
          },
        })
      } else {
        if (where?.dropletId != null && where.dropletId === row.droplet)
          return out
        out.push({
          write: true,
          run: () => {
            this.close(row.id, 'outside')
            this.options.database.audit(
              actor,
              'addressPair.release',
              `${name} ${row.machine}`,
            )
          },
        })
      }
      open = undefined
    }
    if (where == null) {
      if (open?.state === 'gone')
        out.push({
          write: false,
          run: () =>
            this.markInvalid(name, `the reserved IP ${pair.ip} is gone`),
        })
      else out.push({ write: true, run: () => this.markGone(name) })
      return out
    }
    if (open?.state === 'gone') {
      const gone = open
      out.push({
        write: true,
        run: () => {
          this.close(gone.id, 'reconcile')
          this.findings.delete(name)
        },
      })
      open = undefined
    }
    const droplet = where.dropletId
    if (droplet == null) {
      if (open?.state === 'outside')
        out.push({ write: true, run: () => this.clearFinding(name) })
      return out
    }
    const holder = this.dropletMachine(pair.account, droplet)
    // On a Mason machine being torn down: DigitalOcean drops it with the droplet.
    if (holder != null && !LIVE.includes(holder.state)) return out
    const marked = open?.state === 'outside' && open.droplet === droplet
    if (holder == null) {
      if (!marked)
        out.push({
          write: true,
          run: () => this.markOutside(name, droplet, actor),
        })
      return out
    }
    // An outside row on a live Mason machine with no claim is taken up as
    // its claim below, whichever path marked it.
    if (this.claimOf(holder.id) != null) {
      if (marked) return out
      // Someone outside Mason gave a machine that holds a pair a second one.
      out.push({
        write: true,
        run: () => {
          this.markOutside(name, droplet, actor)
          this.log(
            `Address pair ${name} is on test machine ${holder.id}, which holds another pair; it is left there and marked outside`,
          )
        },
      })
      return out
    }
    const outside = open
    out.push({
      write: true,
      run: () => {
        if (outside != null) this.close(outside.id, 'reconcile')
        this.db
          .prepare(
            "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,assigned_at) VALUES(?,?,?,?,?,'assigned',?,'reconcile',?,?)",
          )
          .run(
            name,
            pair.ip,
            pair.account,
            holder.id,
            droplet,
            actor.label,
            this.now(),
            this.now(),
          )
        this.options.database.audit(
          actor,
          'addressPair.claim',
          `${name} ${holder.id}`,
        )
      },
    })
    return out
  }

  /**
   * Checks a pair's A records: exactly one, holding its IP. One holding
   * another address is updated back, none is recreated (its new id
   * stored), each fix audited `addressPair.dnsFix`. Several records, or a
   * fix refused, or a read refused for want of access or of the zone, make
   * the pair `invalid` until a later check finds the record right; any
   * other read failure is thrown. A pair whose reserved IP is gone, as
   * recorded or as a live read just before a write finds it, is left
   * alone: the account no longer owns the address, so no name is written
   * for it.
   */
  private async checkDns(
    pair: StoredAddressPair,
    provider: CloudProvider,
  ): Promise<void> {
    if (provider.dnsRecords == null) return
    const name = pair.name
    if (this.openRow(name)?.state === 'gone' || this.findings.has(name)) return
    const unfixable = (error: ProviderError): void => {
      this.dnsFindings.set(
        name,
        `${name} could not be put back: ${error.message}`,
      )
      this.log(
        `The A record of address pair ${name} could not be put back: ${error.message}`,
      )
    }
    let records: DnsRecord[]
    try {
      records = await provider.dnsRecords(pair.domain, name)
    } catch (error) {
      // Any other read failure leaves the check unrun, for the next pass.
      if (
        !(error instanceof ProviderError) ||
        (error.kind !== 'auth' && error.kind !== 'missing')
      )
        throw error
      unfixable(error)
      return
    }
    if (this.pair(name)?.ip !== pair.ip) return
    if (records.length > 1) {
      this.dnsFindings.set(name, `${name} has ${records.length} A records`)
      return
    }
    const record = records[0]
    if (record?.data === pair.ip) {
      this.dnsFindings.delete(name)
      return
    }
    // This pass may not have read the IP (its account's read failed, its
    // settle threw, or its lock was held): a name is written only for an
    // address the pool still owns, a reserved IP of the account or one of
    // a host pair's host's addresses (never looked up among reserved IPs).
    if (pair.host != null) {
      if (
        this.options.hostAddresses?.()?.hasAddress(pair.host, pair.ip) !== true
      )
        return
    } else {
      if (provider.reservedIp == null) return
      if ((await provider.reservedIp(pair.ip)) == null) return
      if (this.pair(name)?.ip !== pair.ip) return
    }
    const actor = masterActor('master reconcile')
    try {
      if (record != null) {
        if (provider.updateDnsRecord == null)
          throw new ProviderError(
            `Account ${pair.account} cannot write DNS records`,
            'other',
          )
        await provider.updateDnsRecord(pair.domain, record.id, pair.ip)
        this.options.database.audit(actor, 'addressPair.dnsFix', name)
        this.log(
          `The A record of address pair ${name} held ${record.data}; it is put back to ${pair.ip}`,
        )
      } else {
        if (provider.createDnsRecord == null)
          throw new ProviderError(
            `Account ${pair.account} cannot write DNS records`,
            'other',
          )
        const made = await provider.createDnsRecord(
          pair.domain,
          pair.label,
          pair.ip,
        )
        this.options.database.transaction(() => {
          const pool = this.pool()
          const entry = pool.find((other) => other.name === name)
          if (entry != null) {
            entry.recordId = made.id
            this.store(pool, actor)
          }
          this.options.database.audit(actor, 'addressPair.dnsFix', name)
        })
        this.options.database.edited()
        this.log(
          `The A record of address pair ${name} was gone; it is made again for ${pair.ip}`,
        )
      }
      this.dnsFindings.delete(name)
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      unfixable(error)
    }
  }

  /** Open claims whose machine is destroyed or gone: a teardown's release missed. */
  private missed(): AssignmentRow[] {
    return this.db
      .prepare(
        "SELECT a.* FROM address_assignments a LEFT JOIN test_machines m ON m.id=a.machine WHERE a.state IN ('pending','assigned') AND (m.id IS NULL OR m.state='destroyed') ORDER BY a.id",
      )
      .all() as unknown as AssignmentRow[]
  }

  /**
   * Releases a claim whose machine is gone, under its pair's lock: the IP
   * is unassigned only when DigitalOcean still has it on that droplet, and
   * the row is closed with `missed`, even when the account has no provider
   * or the unassign fails (logged: DigitalOcean drops the IP with the
   * droplet), so the pair is never stuck on a destroyed machine.
   */
  private async reapMissed(id: number): Promise<void> {
    const first = this.db
      .prepare('SELECT name FROM address_assignments WHERE id=?')
      .get(id) as { name: string } | undefined
    if (first == null) return
    await this.locked(first.name, async () => {
      const row = this.db
        .prepare(
          "SELECT * FROM address_assignments WHERE id=? AND state IN ('pending','assigned')",
        )
        .get(id) as AssignmentRow | undefined
      if (row == null) return
      if (row.state === 'assigned' && !this.onHost(row))
        try {
          await this.unassignFromDroplet(row)
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error
          this.log(
            `Address pair ${row.name} could not be unassigned from test machine ${row.machine}; DigitalOcean drops it with the droplet: ${error.message}`,
          )
        }
      this.options.database.transaction(() => {
        this.close(row.id, 'missed')
        this.options.database.audit(
          masterActor('master missed'),
          'addressPair.release',
          `${row.name} ${row.machine}`,
        )
      })
    })
  }

  /**
   * Starts one of the reaper's items apart from its tick, so a slow pass or
   * unassign never holds up the test machines' sources; an item already
   * running is not started again. Its failure is logged here.
   */
  private background(
    key: string,
    failed: string,
    work: () => Promise<void>,
  ): void {
    if (this.stopped || this.reaping.has(key)) return
    this.reaping.set(
      key,
      this.track(work)
        .catch((error: unknown) =>
          this.log(`${failed}: ${(error as Error).message}`),
        )
        .finally(() => this.reaping.delete(key)),
    )
  }

  /** Resolves once the reaper's items in flight have ended. */
  async reaped(): Promise<void> {
    while (this.reaping.size > 0) await Promise.all([...this.reaping.values()])
  }

  /**
   * The reaper's `addressPairs` source: a reconcile pass when a minute has
   * passed since the last, and each open claim whose machine is gone. Each
   * runs apart from the reaper's tick (`reaped()` waits for them).
   */
  reapSource(): ReapSource<AddressReapItem> {
    return {
      kind: 'addressPairs',
      due: (now): AddressReapItem[] => {
        const items: AddressReapItem[] = this.missed().map((row) => ({
          kind: 'missed',
          id: row.id,
        }))
        if (
          this.lastReconcile == null ||
          now - this.lastReconcile >= RECONCILE_MS
        )
          items.push({ kind: 'reconcile' })
        return items
      },
      reap: async (item): Promise<void> => {
        if (item.kind === 'reconcile')
          this.background(
            'reconcile',
            'The address pairs could not be reconciled',
            async () => {
              await this.reconcile()
            },
          )
        else
          this.background(
            `missed ${item.id}`,
            `The address pair claim ${item.id} could not be released`,
            async () => {
              await this.reapMissed(item.id)
            },
          )
        await Promise.resolve()
      },
    }
  }

  /**
   * Each pool pair's hours in `[start, end)` by where it was, from when it
   * joined the pool: its claims from `assigned_at`, its outside and gone
   * spans from when a pass saw them, each clipped to that window; what is
   * left is unassigned, at $5 a month (672 hours) up to $5.
   */
  private spendOf(start: number, end: number): AddressPairSpend[] {
    const out: AddressPairSpend[] = []
    for (const pair of this.pool()) {
      // A host pair's address is the host's, at no charge.
      if (pair.host != null) continue
      const from = Math.max(pair.addedAt, start)
      if (from >= end) continue
      let assigned = 0
      let outside = 0
      let gone = 0
      for (const row of this.db
        .prepare(
          'SELECT machine,droplet,created_at,assigned_at,released_at FROM address_assignments WHERE name=? AND ip=?',
        )
        .all(pair.name, pair.ip) as Array<
        Pick<
          AssignmentRow,
          'machine' | 'droplet' | 'created_at' | 'assigned_at' | 'released_at'
        >
      >) {
        const to = row.released_at ?? end
        if (row.machine != null) {
          if (row.assigned_at != null)
            assigned += hoursWithin(row.assigned_at, to, from, end)
        } else if (row.droplet != null)
          outside += hoursWithin(row.created_at, to, from, end)
        else gone += hoursWithin(row.created_at, to, from, end)
      }
      const unassigned = Math.max(
        0,
        hoursWithin(from, end, from, end) - assigned - outside - gone,
      )
      out.push({
        name: pair.name,
        ip: pair.ip,
        account: pair.account,
        unassignedHours: round(unassigned),
        assignedHours: round(assigned),
        outsideHours: round(outside),
        goneHours: round(gone),
        dollars: Math.min(
          RESERVED_IP_MONTH,
          (RESERVED_IP_MONTH * unassigned) / RESERVED_IP_HOURS,
        ),
      })
    }
    return out
  }

  /**
   * The pool's charges in a span, one row per pair (kind `addressPairs`).
   * They are not registered with `CloudSpend`, so they never count against
   * `cloud.monthlyBudget`.
   */
  spendRows(start: number, end: number): SpendRow[] {
    return this.spendOf(start, end).map((pair) => ({
      kind: 'addressPairs',
      owner: 'address pool',
      item: pair.name,
      hours: pair.unassignedHours,
      dollars: pair.dollars,
    }))
  }

  /** This month's pool dollars, up to now: the budget answer's `addressPairs`. */
  monthDollars(now = this.now()): number {
    const total = this.spendRows(
      monthStart(now),
      Math.min(now, monthEnd(now)),
    ).reduce((sum, row) => sum + row.dollars, 0)
    return round(total)
  }

  /** `GET /api/v2/addresses/spend`: a month's pairs (UTC; this month by default). */
  spend(month: string | undefined): AddressSpend {
    const now = this.now()
    const name = month ?? monthOf(now)
    const match = /^(\d{4})-(\d{2})$/.exec(name)
    const monthIndex = match == null ? NaN : Number(match[2]) - 1
    if (match == null || monthIndex < 0 || monthIndex > 11)
      throw new Error('month is YYYY-MM')
    const start = Date.UTC(Number(match[1]), monthIndex)
    const end = Math.min(monthEnd(start), Math.max(now, start))
    const pairs = this.spendOf(start, end)
    return {
      month: name,
      pairs: pairs.map((pair) => ({ ...pair, dollars: round(pair.dollars) })),
      total: round(pairs.reduce((sum, pair) => sum + pair.dollars, 0)),
    }
  }
}
