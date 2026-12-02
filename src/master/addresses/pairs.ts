import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type ARecord,
  type CloudProvider,
  type ReservedIp,
} from '../cloud/digitalocean.js'
import type { MasterDatabase } from '../database.js'
import type { Actor } from '../roles.js'
import type { Settings } from '../settings.js'
import { storedPairs, type StoredAddressPair } from './settings.js'
import type {
  AddressCandidate,
  AddressCandidates,
  AddressHeld,
  AddressPair,
  AddressPairs as AddressPairsAnswer,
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
export class AddressPairs {
  /** Pairs that cannot be used, and why. */
  private readonly findings = new Map<string, string>()

  constructor(private readonly options: AddressPairsOptions) {}

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }

  /** The pool, as stored. */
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
    pairs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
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
    const byName = (a: { name: string }, b: { name: string }): number =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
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
}
