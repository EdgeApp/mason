import type { EventEmitter } from 'node:events'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type ARecord,
  type CloudProvider,
  type ReservedIp,
} from '../cloud/digitalocean.js'
import type { MasterDatabase } from '../database.js'
import type { OfferFilter } from '../machines/catalog.js'
import {
  MachineRefusal,
  type MachineAddresses,
  type MachineRequest,
  type MachineRow,
} from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import type { Actor } from '../roles.js'
import type { Settings } from '../settings.js'
import { storedPairs, type StoredAddressPair } from './settings.js'
import type {
  AddressCandidate,
  AddressCandidates,
  AddressClaim,
  AddressHeld,
  AddressPair,
  AddressPairs as AddressPairsAnswer,
  AddressReleased,
  AddressRemoved,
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
  log?: (line: string) => void
}

/** A provider that can read, assign and unassign reserved IPs. */
type ReservedIps = Required<
  Pick<CloudProvider, 'reservedIp' | 'assignReservedIp' | 'unassignReservedIp'>
>

/** The master's own actors, as its audit rows name them. */
const masterActor = (label: string): Actor => ({ role: 'admin', label })

/** The states a machine can take a pair in. */
const CLAIMABLE = ['initializing', 'ready', 'init-failed']

/** A machine that is not being torn down. */
const LIVE = ['creating', ...CLAIMABLE]

/** Orders by name. */
const byName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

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

/** What a live read of an account found: the candidates, and each one's record. */
interface LiveRead extends AddressCandidates {
  found: Map<
    string,
    { ip: string; region: string; domain: string; record: ARecord }
  >
}

const OPEN = "state IN ('pending','assigned','outside','gone')"

/**
 * The pool of DNS/IP address pairs: reserved IPs of a DigitalOcean account
 * that already have an A record in one of its domains, imported by an
 * administrator. The pool is the `addressPairs` setting, written here only;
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
    const pool = this.pool()
    const out: LiveRead = {
      account,
      candidates: [],
      skipped: [],
      found: new Map(),
    }
    for (const [name, { domain, records }] of names) {
      if (!records.some((record) => reserved.has(record.data))) continue
      if (records.length > 1) {
        out.skipped.push({
          name,
          reason: `${name} has ${records.length} A records`,
        })
        continue
      }
      const record = records[0]!
      const ip = reserved.get(record.data)!
      const candidate: AddressCandidate = {
        name,
        ip: ip.ip,
        region: ip.region,
        domain,
        inPool: pool.some((pair) => pair.name === name),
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
            `${name} is not an A record of a reserved IP in ${chosen.id}`,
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
    return { removed: name }
  }

  /** One pool pair, as the listing answers it. */
  private view(pair: StoredAddressPair): AddressPair {
    const out: AddressPair = {
      name: pair.name,
      ip: pair.ip,
      account: pair.account,
      region: pair.region,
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
      out.reason = `the reserved IP ${pair.ip} is gone`
    }
    const finding = this.findings.get(pair.name)
    if (finding != null) {
      out.state = 'invalid'
      out.reason = finding
    }
    return out
  }

  /** `GET /api/v2/addresses`: every pool pair by name, or only the free ones. */
  list(available: boolean): AddressPairsAnswer {
    return {
      pairs: this.pool()
        .map((pair) => this.view(pair))
        .filter((pair) => !available || pair.state === 'free'),
    }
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

  /** The regions where the pool has a pair that is not `invalid` in an account. */
  usableRegions(account: string): Set<string> {
    return this.regionsWhere(account, (state) => state !== 'invalid')
  }

  /** The regions of an account's pool pairs whose state passes `test`. */
  private regionsWhere(
    account: string,
    test: (state: AddressPair['state']) => boolean,
  ): Set<string> {
    return new Set(
      this.pool()
        .filter((pair) => pair.account === account && test(this.stateOf(pair)))
        .map((pair) => pair.region),
    )
  }

  /** The first `free` pair, by name, in an account and region. */
  private firstFree(
    account: string,
    region: string,
  ): StoredAddressPair | undefined {
    return this.pool().find(
      (pair) =>
        pair.account === account &&
        pair.region === region &&
        this.stateOf(pair) === 'free',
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
   * the droplet unless it is there already, and records the claim. Answers
   * when it was assigned. An IP still on the droplet of a Mason machine
   * being torn down is not refused: that machine's release has closed its
   * claim, and the assign moves the IP (DigitalOcean's 422 while that
   * droplet settles is asked again).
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
    if (elsewhere !== droplet) await cloud.assignReservedIp(row.ip, droplet)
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
    if (!CLAIMABLE.includes(machine.state))
      throw new AddressRefusal(409, `Machine ${id} is ${machine.state}`)
    const account = machine.account
    if (
      machine.provider !== 'digitalocean' ||
      account == null ||
      machine.provider_id == null ||
      !this.pool().some(
        (pair) => pair.account === account && pair.region === machine.region,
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
   * is.
   */
  async release(actor: Actor, id: string): Promise<AddressReleased> {
    return await this.track(async () => {
      const open = this.claimOf(id)
      if (open == null)
        throw new AddressRefusal(404, `Machine ${id} has no address pair`)
      return await this.locked(open.name, async () => {
        const row = this.claimOf(id)
        if (row == null)
          throw new AddressRefusal(404, `Machine ${id} has no address pair`)
        if (row.state === 'assigned')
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
   * claim's droplet: the unassign takes the IP off whichever droplet holds
   * it, so one moved outside Mason is never taken off its new droplet. The
   * unassign checks the droplet again once any action holding the IP (a
   * move under way) has finished.
   */
  private async unassignFromDroplet(row: AssignmentRow): Promise<void> {
    if (row.droplet == null) return
    const cloud = this.cloud(row.account)
    const live = await cloud.reservedIp(row.ip)
    if (live?.dropletId === row.droplet)
      await cloud.unassignReservedIp(row.ip, row.droplet)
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
      if (row.state === 'assigned')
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

  /** The filter a request with a pair resolves through (`MachineAddresses`). */
  filter(request: MachineRequest): OfferFilter | undefined {
    if (request.addressPair !== true) return undefined
    const refusal = (platform: string): string =>
      `No free address pair in a region that offers ${platform}`
    const name = request.addressPairName
    if (name == null) {
      // Each account's regions with a free pair, read once per request.
      const free = new Map<string, Set<string>>()
      const freeIn = (account: string): Set<string> => {
        let regions = free.get(account)
        if (regions == null) {
          regions = this.regionsWhere(account, (state) => state === 'free')
          free.set(account, regions)
        }
        return regions
      }
      return {
        holds: (provider, offer): boolean =>
          provider.name === 'digitalocean' &&
          provider.account != null &&
          freeIn(provider.account).has(offer.region),
        refusal,
      }
    }
    const pair = this.pair(name)
    if (pair == null) throw new MachineRefusal(422, `No address pair ${name}`)
    const state = this.stateOf(pair)
    if (state !== 'free')
      throw new MachineRefusal(422, `Address pair ${name} is ${state}`)
    return {
      holds: (provider, offer): boolean =>
        provider.name === 'digitalocean' &&
        provider.account === pair.account &&
        offer.region === pair.region,
      refusal,
    }
  }

  /**
   * Holds a pair for a machine being made, inside its create transaction:
   * the named one, else the first free one in the offer's account and
   * region. None free now is a 422 and nothing is written.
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
          : this.firstFree(account, offer.region)
    if (name != null) {
      const state = pair == null ? undefined : this.stateOf(pair)
      if (pair == null) throw new MachineRefusal(422, `No address pair ${name}`)
      if (state !== 'free')
        throw new MachineRefusal(422, `Address pair ${name} is ${state}`)
    }
    if (
      pair == null ||
      pair.account !== account ||
      pair.region !== offer.region
    )
      throw new MachineRefusal(
        422,
        `No free address pair in a region that offers ${offer.os} ${offer.version}`,
      )
    this.pending(pair, id, actor, 'create')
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
        await this.assign(row, droplet, masterActor('master create'))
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
}
