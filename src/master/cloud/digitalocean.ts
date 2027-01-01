import {
  digitalOceanPlatforms,
  type DigitalOceanPages,
} from '../machines/catalog.js'
import type { PlatformCatalog } from '../machines/providers.js'
import { pause } from '../pause.js'

/**
 * The cloud providers pools use. DigitalOcean is the first: its API token
 * lives only in the master's `cloud` settings.
 */

export interface MachineSpec {
  name: string
  region: string
  size: string
  /** A base image slug, or a snapshot's provider ID. */
  image: string
  tags: string[]
  /** First-boot data: the installer and the pairing file. */
  userData: string
  /** Limits a provider enforces itself (NoMac): longest life and idle time. */
  limits?: { maxSeconds?: number; idleSeconds?: number }
  /**
   * A VM host's public address for the machine, and whose inbound rules it
   * gets: `open` for a test machine, `pool` for a pool's. Always named, so a
   * pool machine never falls back on the open rules. A pool's carries the
   * master's link and mesh ports, which its rules open.
   */
  wan?: {
    ip: string
    inbound: 'open' | 'pool'
    ports?: { link: number; mesh: number }
  }
}

export interface ProviderMachine {
  id: string
  name: string
  status: 'new' | 'active' | 'off' | 'archive'
  /** The public address once assigned; tests add a port. */
  address?: string
  port?: number
  tags: string[]
}

export interface ProviderSnapshot {
  id: string
  name: string
  sizeGb: number
  createdAt: number
  /** The regions it can make machines in (DigitalOcean's `regions`). */
  regions?: string[]
  /** The smallest disk a machine made from it may have (`min_disk_size`). */
  minDiskGb?: number
}

/** A droplet action posted and not waited for: its id and when it started. */
export interface ProviderAction {
  actionId: string
  startedAt: number
}

/** One of a droplet's actions, as the provider lists them. */
export interface ProviderActionEntry extends ProviderAction {
  /** `snapshot`, `restore`, `power_off`, … */
  type: string
  /** `in-progress`, `completed` or `errored`. */
  status: string
}

/** How long a droplet action may run, from its own start: an hour. */
export const ACTION_MS = 3_600_000

/** How long a graceful shutdown may take before a power-off replaces it. */
export const SHUTDOWN_MS = 120_000

/**
 * Whether a provider call failed for now only: rate-limited, or the
 * provider unreachable or failing (a 5xx). A poll that fails so is
 * missed, not the end of a wait.
 */
export const isTransient = (error: unknown): boolean =>
  error instanceof ProviderError &&
  (error.kind === 'rate' || error.kind === 'unavailable')

/**
 * Whether DigitalOcean refused a droplet action because the droplet has
 * another one still running (a 422, "Droplet already has a pending
 * event"): the same action may be posted again once that one ends.
 */
export const isPendingEvent = (error: unknown): boolean =>
  error instanceof ProviderError && error.code === 'pending_event'

/**
 * Whether an unassign of a reserved IP outlasted its 90 s: the IP stayed
 * locked by another action, or the unassign itself is still running. It may
 * be asked again, which waits for either and is done once the IP is off its
 * droplet.
 */
export const isUnassignLate = (error: unknown): boolean =>
  error instanceof ProviderError && error.code === 'unassign_timeout'

/**
 * The same of an assign. Asked again, it waits for the one still running and
 * is done once the IP is on its droplet.
 */
export const isAssignLate = (error: unknown): boolean =>
  error instanceof ProviderError && error.code === 'assign_timeout'

/** Why a provider call failed: quota, rate limit, a region down, the token, or something else. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind:
      | 'quota'
      | 'rate'
      | 'unavailable'
      | 'auth'
      | 'missing'
      /** The machine started, and its first-boot setup failed. */
      | 'setup'
      /** The provider has no machine to spare for the account now. */
      | 'capacity'
      | 'other',
    /** The provider's own error code, when it gives one. */
    readonly code?: string,
    /** The HTTP status the provider answered, when it answered one. */
    readonly status?: number,
    /** How long the provider asked to wait before the next try, when it said. */
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

/** A machine its provider answers has failed for good, not a read of it that failed. */
export class MachineFailed extends ProviderError {}

/**
 * How long a 429 or 503 asks to wait: `Retry-After` (delta-seconds or an
 * HTTP date), else, on a 429 whose `ratelimit-remaining` is 0 (the hourly
 * allowance spent), `ratelimit-reset` (Unix seconds). DigitalOcean sends
 * `ratelimit-reset` on every answer, as when the window's oldest request
 * expires, so it says nothing about a 503 or a per-minute burst 429. Never
 * below 0; undefined when no header says.
 */
export function retryAfterMs(
  headers: Headers,
  now: number,
  status = 429,
): number | undefined {
  const after = headers.get('retry-after')?.trim()
  if (after != null && after !== '') {
    if (/^\d+$/.test(after)) return Number(after) * 1000
    const at = Date.parse(after)
    if (Number.isFinite(at)) return Math.max(0, at - now)
  }
  if (status !== 429 || headers.get('ratelimit-remaining')?.trim() !== '0')
    return undefined
  const reset = headers.get('ratelimit-reset')?.trim()
  if (reset != null && /^\d+$/.test(reset))
    return Math.max(0, Number(reset) * 1000 - now)
  return undefined
}

/** What a provider offers a new machine, for the pool form. */
export interface Catalog {
  regions: Array<{ slug: string; name: string }>
  sizes: Array<{
    slug: string
    description: string
    /** Dollars per month. */
    priceMonthly: number
    regions: string[]
  }>
  images: Array<{ slug: string; name: string }>
}

/** What one of a provider's sizes costs and is; a provider that does not say how large it is leaves that out. */
export interface SizeFacts {
  /** Dollars per hour. */
  priceHourly: number
  cores?: number
  memoryGb?: number
  diskGb?: number
}

export interface CloudProvider {
  /** False for a provider that keeps no snapshots; machines are then simply destroyed. */
  readonly supportsSnapshots?: boolean
  /** How long a machine may take to boot and pair, when longer than usual. */
  readonly pairTimeoutMs?: number
  /**
   * Clears a machine's guest identity before its snapshot, when its own
   * scrub did not: a VM host's clones are the same disk again.
   */
  resetIdentity?(id: string): Promise<void>
  /** Regions, sizes and base images a pool may use. */
  catalog?(): Promise<Catalog>
  create(spec: MachineSpec): Promise<ProviderMachine>
  get(id: string): Promise<ProviderMachine | undefined>
  /** Machines carrying a tag. */
  list(tag: string): Promise<ProviderMachine[]>
  /** Powers a machine off; an aborted `signal` ends the wait at once. */
  powerOff(id: string, signal?: AbortSignal): Promise<void>
  /** Takes a snapshot and waits until it is complete. */
  snapshot(id: string, name: string): Promise<ProviderSnapshot>
  destroy(id: string): Promise<void>
  snapshots(): Promise<ProviderSnapshot[]>
  hasSnapshot(id: string): Promise<boolean>
  deleteSnapshot(id: string): Promise<void>
  /** A size's price in dollars per hour. */
  priceHourly(size: string): Promise<number>
  /**
   * Reads every size's price and shape now, by slug, in one call; what
   * `priceHourly` answers from then on.
   */
  sizeFacts?(): Promise<Map<string, SizeFacts>>
  /** Ensures a firewall that admits each rule's TCP port only from its sources, to machines tagged `tag`. */
  firewall(name: string, rules: FirewallRule[], tag: string): Promise<void>
  /** Deletes a firewall by name; a missing one is not an error. */
  deleteFirewall?(name: string): Promise<void>
  /** The domains the account's DNS holds. */
  domains?(): Promise<string[]>
  /** A records for a full name in one of those domains. */
  dnsRecords?(domain: string, fqdn: string): Promise<DnsRecord[]>
  createDnsRecord?(
    domain: string,
    name: string,
    address: string,
  ): Promise<DnsRecord>
  updateDnsRecord?(domain: string, id: string, address: string): Promise<void>
  deleteDnsRecord?(domain: string, id: string): Promise<void>
  /** Spaces access keys: their ids (access keys), names and grants. */
  spacesKeys?(): Promise<Array<{ id: string; name: string }>>
  /** Makes a Spaces key; its secret is returned only now. */
  createSpacesKey?(
    name: string,
    grants: SpacesGrant[],
  ): Promise<{ id: string; secret: string }>
  deleteSpacesKey?(id: string): Promise<void>
  /** The platforms test machines can be made on, with each region's capabilities. */
  platforms?(): Promise<PlatformCatalog>
  /** The account's reserved IPs, every page. */
  reservedIps?(): Promise<ReservedIp[]>
  /** One reserved IP; undefined when the account has no such IP. */
  reservedIp?(ip: string): Promise<ReservedIp | undefined>
  /** Assigns a reserved IP to a droplet and waits until it is done. */
  assignReservedIp?(ip: string, dropletId: string): Promise<void>
  /**
   * Unassigns a reserved IP and waits; an IP on no droplet, or none at all,
   * is done, and so is one that, once no action holds it, is on another
   * droplet than `fromDroplet` (when given).
   */
  unassignReservedIp?(ip: string, fromDroplet?: string): Promise<void>
  /** Every A record of a domain, every page. */
  aRecords?(domain: string): Promise<ARecord[]>
  /** Posts a snapshot action and answers its id without waiting for it. */
  startSnapshot?(id: string, name: string): Promise<ProviderAction>
  /**
   * Posts a restore of a machine from a snapshot of it, without waiting;
   * on a VM host, `wan` is the public address the machine keeps.
   */
  startRestore?(
    id: string,
    snapshotId: string,
    options?: { wan?: MachineSpec['wan'] },
  ): Promise<ProviderAction>
  /** Posts a copy of a snapshot to another region, without waiting; `waitAction` waits for it. */
  startTransfer?(snapshotId: string, region: string): Promise<ProviderAction>
  /**
   * Waits for an action until it completes; throws when it errors, when it
   * has run `limitMs` (an hour) from its own start, or with `signal`'s
   * reason when the signal aborts. A poll the provider rate-limits or fails
   * is missed, and the wait goes on.
   */
  waitAction?(
    actionId: string,
    signal?: AbortSignal,
    limitMs?: number,
  ): Promise<void>
  /** A machine's actions, every page. */
  dropletActions?(id: string): Promise<ProviderActionEntry[]>
  /** Powers a machine on and waits; an aborted `signal` ends the wait. */
  powerOn?(id: string, signal?: AbortSignal): Promise<void>
  /**
   * Shuts a machine down gracefully (its OS flushes and unmounts its
   * disks) and waits; throws when the shutdown errors or is not done
   * within `SHUTDOWN_MS` of its start.
   */
  shutdown?(id: string, signal?: AbortSignal): Promise<void>
}

/** A reserved IP: its region, the droplet it is on, and whether an action holds it. */
export interface ReservedIp {
  ip: string
  region: string
  dropletId?: string
  /** An action on it is in progress. */
  locked: boolean
}

/** An A record of a domain: `name` is the full name, `label` the provider's relative one (`@` for the domain). */
export interface ARecord {
  id: string
  name: string
  label: string
  data: string
}

/**
 * A reserved IPv4 that is on no droplet, dollars a month: DigitalOcean
 * bills it by the hour up to this cap. An assigned one costs nothing.
 */
export const RESERVED_IP_MONTH = 5

/** A Spaces key's right on a bucket; an empty bucket with fullaccess is every bucket. */
export interface SpacesGrant {
  bucket: string
  permission: 'read' | 'readwrite' | 'fullaccess'
}

/** An A record: its id and the address it holds. */
export interface DnsRecord {
  id: string
  data: string
}

/** One inbound TCP port and the addresses it admits. */
export interface FirewallRule {
  port: number
  sources: string[]
}

/** Snapshot storage, dollars per GB per month. */
export const SNAPSHOT_GB_MONTH = 0.06

/**
 * Spaces storage, dollars per GiB per month: DigitalOcean's price beyond the
 * subscription's included 250 GiB. The subscription itself is not counted.
 */
export const SPACES_GB_MONTH = 0.02

/** A snapshot as DigitalOcean lists it. */
interface DropletSnapshot {
  id: number | string
  name: string
  size_gigabytes: number
  created_at: string
  regions?: string[]
  min_disk_size?: number
}

const snapshotOf = (snapshot: DropletSnapshot): ProviderSnapshot => ({
  id: String(snapshot.id),
  name: snapshot.name,
  sizeGb: snapshot.size_gigabytes,
  createdAt: Date.parse(snapshot.created_at),
  ...(snapshot.regions == null ? {} : { regions: snapshot.regions }),
  ...(snapshot.min_disk_size == null
    ? {}
    : { minDiskGb: snapshot.min_disk_size }),
})

/** An action as DigitalOcean answers it. */
interface DropletAction {
  id: number
  status: string
  type?: string
  started_at?: string
}

interface Droplet {
  id: number
  name: string
  status: ProviderMachine['status']
  tags?: string[]
  networks?: { v4?: Array<{ ip_address: string; type: string }> }
}

/** How long the catalog pages are kept: ten minutes. */
const PAGES_MS = 600_000

/** How often a reserved IP's action is polled, and how long it may take. */
const RESERVED_IP_POLL_MS = 2000
const RESERVED_IP_ACTION_MS = 90_000
/** How long an assign DigitalOcean refuses with 422 is asked again. */
const RESERVED_IP_SETTLE_MS = 300_000

interface ReservedIpBody {
  ip: string
  region?: { slug?: string }
  droplet?: { id: number } | null
  locked?: boolean
}

export class DigitalOcean implements CloudProvider {
  private prices: Map<string, number> | undefined
  /** The catalog pages `catalog()` and `platforms()` share, while fresh. */
  private pages: { at: number; pages: Promise<DigitalOceanPages> } | undefined
  constructor(
    private readonly token: string,
    private readonly api = 'https://api.digitalocean.com/v2',
    private readonly wait = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  private async call<T>(
    method: string,
    route: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    const unreachable = (error: unknown): ProviderError =>
      new ProviderError(
        `DigitalOcean is unreachable: ${(error as Error).message}`,
        'unavailable',
      )
    let response: Response
    try {
      response = await fetch(`${this.api}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body == null ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body == null ? {} : { body: JSON.stringify(body) }),
        signal:
          signal == null
            ? AbortSignal.timeout(60_000)
            : AbortSignal.any([AbortSignal.timeout(60_000), signal]),
      })
    } catch (error) {
      signal?.throwIfAborted()
      throw unreachable(error)
    }
    if (response.status === 204) return undefined as T
    let text = ''
    try {
      text = await response.text()
    } catch (error) {
      signal?.throwIfAborted()
      // An answer cut off is no answer; a refusal's status still decides its kind.
      if (response.ok) throw unreachable(error)
    }
    if (response.ok) return (text === '' ? {} : JSON.parse(text)) as T
    // A refusal's body may be an edge's HTML page: its status still decides the kind.
    let parsed: { message?: string } = {}
    try {
      if (text !== '') parsed = JSON.parse(text) as { message?: string }
    } catch {
      parsed = {}
    }
    if (typeof parsed !== 'object' || parsed == null) parsed = {}
    const message =
      `DigitalOcean ${method} ${route.split('?')[0]}: ${response.status} ${parsed.message ?? ''}`.trim()
    const status = response.status
    const wait =
      status === 429 || status === 503
        ? retryAfterMs(response.headers, this.now(), status)
        : undefined
    const refusal = (kind: ProviderError['kind']): ProviderError =>
      new ProviderError(message, kind, undefined, status, wait)
    if (status === 401 || status === 403) throw refusal('auth')
    if (status === 404) throw refusal('missing')
    if (status === 429) throw refusal('rate')
    if (status === 422 && /limit|quota/i.test(parsed.message ?? ''))
      throw refusal('quota')
    if (status === 422 && /pending event/i.test(parsed.message ?? ''))
      throw new ProviderError(message, 'other', 'pending_event', status)
    if (status >= 500) throw refusal('unavailable')
    throw refusal('other')
  }

  private machine(droplet: Droplet): ProviderMachine {
    const address = droplet.networks?.v4?.find(
      (network) => network.type === 'public',
    )?.ip_address
    return {
      id: String(droplet.id),
      name: droplet.name,
      status: droplet.status,
      tags: droplet.tags ?? [],
      ...(address == null ? {} : { address }),
    }
  }

  async create(spec: MachineSpec): Promise<ProviderMachine> {
    const image = /^\d+$/.test(spec.image) ? Number(spec.image) : spec.image
    const { droplet } = await this.call<{ droplet: Droplet }>(
      'POST',
      '/droplets',
      {
        name: spec.name,
        region: spec.region,
        size: spec.size,
        image,
        tags: spec.tags,
        user_data: spec.userData,
        ipv6: false,
        monitoring: false,
      },
    )
    return this.machine(droplet)
  }

  async get(id: string): Promise<ProviderMachine | undefined> {
    try {
      return this.machine(
        (await this.call<{ droplet: Droplet }>('GET', `/droplets/${id}`))
          .droplet,
      )
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing')
        return undefined
      throw error
    }
  }

  async list(tag: string): Promise<ProviderMachine[]> {
    const out: ProviderMachine[] = []
    for (let page = 1; ; page++) {
      const { droplets, links } = await this.call<{
        droplets: Droplet[]
        links?: { pages?: { next?: string } }
      }>(
        'GET',
        `/droplets?tag_name=${encodeURIComponent(tag)}&per_page=200&page=${page}`,
      )
      out.push(...droplets.map((droplet) => this.machine(droplet)))
      if (links?.pages?.next == null) return out
    }
  }

  /** Waits `ms`, or throws `signal`'s reason as soon as it aborts. */
  private async pause(ms: number, signal?: AbortSignal): Promise<void> {
    await pause(ms, { signal, sleep: this.wait })
    signal?.throwIfAborted()
  }

  /** Posts a droplet action; answers its id and start without waiting. */
  private async postAction(
    id: string,
    body: object,
    signal?: AbortSignal,
    on = 'droplets',
  ): Promise<ProviderAction> {
    const { action } = await this.call<{ action: DropletAction }>(
      'POST',
      `/${on}/${id}/actions`,
      body,
      signal,
    )
    const started =
      action.started_at == null ? NaN : Date.parse(action.started_at)
    return {
      actionId: String(action.id),
      startedAt: Number.isNaN(started) ? this.now() : started,
    }
  }

  /**
   * Polls an action every 5 s until it completes. It fails when the action
   * errors, and when `limitMs` (an hour) has passed since the action's
   * own `started_at` (else since the first poll), so a wait resumed later
   * gets only what is left of the hour; `limitMs` / 5 s polls are the
   * limit too. A poll the provider rate-limits or does not answer (a 429,
   * a 5xx, a fetch error) is a missed poll: the action runs on regardless,
   * so the wait goes on.
   */
  private async waitFor(
    actionId: string,
    what: string,
    signal?: AbortSignal,
    limitMs = ACTION_MS,
  ): Promise<void> {
    const first = this.now()
    let started = first
    for (let polls = 1; ; polls++) {
      let state: DropletAction | undefined
      try {
        state = (
          await this.call<{ action: DropletAction }>(
            'GET',
            `/actions/${actionId}`,
            undefined,
            signal,
          )
        ).action
      } catch (error) {
        if (!isTransient(error)) throw error
      }
      if (state?.status === 'completed') return
      if (state?.status === 'errored')
        throw new ProviderError(`${what} failed`, 'other')
      if (state != null) {
        const parsed =
          state.started_at == null ? NaN : Date.parse(state.started_at)
        started = Number.isNaN(parsed) ? first : parsed
      }
      if (this.now() - started >= limitMs || polls >= limitMs / 5000)
        throw new ProviderError(`${what} did not finish`, 'unavailable')
      await this.pause(5000, signal)
    }
  }

  private async action(
    id: string,
    body: object,
    signal?: AbortSignal,
    limitMs = ACTION_MS,
  ): Promise<void> {
    const { actionId } = await this.postAction(id, body, signal)
    await this.waitFor(
      actionId,
      `DigitalOcean action ${JSON.stringify(body)}`,
      signal,
      limitMs,
    )
  }

  async powerOff(id: string, signal?: AbortSignal): Promise<void> {
    await this.action(id, { type: 'power_off' }, signal)
  }

  async shutdown(id: string, signal?: AbortSignal): Promise<void> {
    await this.action(id, { type: 'shutdown' }, signal, SHUTDOWN_MS)
  }

  async powerOn(id: string, signal?: AbortSignal): Promise<void> {
    await this.action(id, { type: 'power_on' }, signal)
  }

  async startSnapshot(id: string, name: string): Promise<ProviderAction> {
    return await this.postAction(id, { type: 'snapshot', name })
  }

  async startRestore(id: string, snapshotId: string): Promise<ProviderAction> {
    return await this.postAction(id, {
      type: 'restore',
      image: Number(snapshotId),
    })
  }

  /** DigitalOcean's image `transfer` action: the snapshot is copied to `region`. */
  async startTransfer(
    snapshotId: string,
    region: string,
  ): Promise<ProviderAction> {
    return await this.postAction(
      snapshotId,
      { type: 'transfer', region },
      undefined,
      'images',
    )
  }

  async waitAction(
    actionId: string,
    signal?: AbortSignal,
    limitMs = ACTION_MS,
  ): Promise<void> {
    await this.waitFor(
      actionId,
      `DigitalOcean action ${actionId}`,
      signal,
      limitMs,
    )
  }

  async dropletActions(id: string): Promise<ProviderActionEntry[]> {
    const out: ProviderActionEntry[] = []
    for (let page = 1; ; page++) {
      const { actions, links } = await this.call<{
        actions: DropletAction[]
        links?: { pages?: { next?: string } }
      }>('GET', `/droplets/${id}/actions?per_page=200&page=${page}`)
      out.push(
        ...actions.map((action) => ({
          actionId: String(action.id),
          type: action.type ?? '',
          status: action.status,
          startedAt:
            action.started_at == null ? NaN : Date.parse(action.started_at),
        })),
      )
      if (links?.pages?.next == null) return out
    }
  }

  async snapshot(id: string, name: string): Promise<ProviderSnapshot> {
    await this.action(id, { type: 'snapshot', name })
    const { snapshots } = await this.call<{
      snapshots: DropletSnapshot[]
    }>('GET', `/droplets/${id}/snapshots?per_page=200`)
    const made = snapshots.filter((snapshot) => snapshot.name === name).pop()
    if (made == null)
      throw new ProviderError(
        `Snapshot ${name} is missing after it completed`,
        'other',
      )
    return snapshotOf(made)
  }

  async destroy(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/droplets/${id}`)
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'missing'))
        throw error
    }
  }

  async snapshots(): Promise<ProviderSnapshot[]> {
    const out: ProviderSnapshot[] = []
    for (let page = 1; ; page++) {
      const { snapshots, links } = await this.call<{
        snapshots: DropletSnapshot[]
        links?: { pages?: { next?: string } }
      }>('GET', `/snapshots?resource_type=droplet&per_page=200&page=${page}`)
      out.push(...snapshots.map(snapshotOf))
      if (links?.pages?.next == null) return out
    }
  }

  async hasSnapshot(id: string): Promise<boolean> {
    try {
      await this.call('GET', `/snapshots/${id}`)
      return true
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing')
        return false
      throw error
    }
  }

  async deleteSnapshot(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/snapshots/${id}`)
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'missing'))
        throw error
    }
  }

  /**
   * The regions, sizes and distribution images, every page, kept for ten
   * minutes. A failure is not kept: the next call asks again.
   */
  private async catalogPages(): Promise<DigitalOceanPages> {
    const cached = this.pages
    if (cached != null && this.now() - cached.at < PAGES_MS)
      return await cached.pages
    const all = async <T>(route: string, field: string): Promise<T[]> => {
      const out: T[] = []
      for (let page = 1; ; page++) {
        const body = await this.call<
          Record<string, unknown> & { links?: { pages?: { next?: string } } }
        >(
          'GET',
          `${route}${route.includes('?') ? '&' : '?'}per_page=200&page=${page}`,
        )
        out.push(...((body[field] ?? []) as T[]))
        if (body.links?.pages?.next == null) return out
      }
    }
    const pages = (async (): Promise<DigitalOceanPages> => {
      const settled = await Promise.allSettled([
        all<DigitalOceanPages['regions'][number]>('/regions', 'regions'),
        all<DigitalOceanPages['sizes'][number]>('/sizes', 'sizes'),
        all<DigitalOceanPages['images'][number]>(
          '/images?type=distribution',
          'images',
        ),
      ])
      // The first failure in this order, so the reason does not depend on
      // which request answered first.
      for (const result of settled)
        if (result.status === 'rejected') throw result.reason
      const [regions, sizes, images] = settled.map(
        (result) => (result as PromiseFulfilledResult<unknown[]>).value,
      )
      return {
        regions: regions as DigitalOceanPages['regions'],
        sizes: sizes as DigitalOceanPages['sizes'],
        images: images as DigitalOceanPages['images'],
      }
    })()
    const entry = { at: this.now(), pages }
    this.pages = entry
    try {
      return await pages
    } catch (error) {
      if (this.pages === entry) this.pages = undefined
      throw error
    }
  }

  /** Available regions and sizes, and distribution images with a slug. */
  async catalog(): Promise<Catalog> {
    const { regions, sizes, images } = await this.catalogPages()
    return {
      regions: regions
        .filter((region) => region.available)
        .map((region) => ({ slug: region.slug, name: region.name })),
      sizes: sizes
        .filter((size) => size.available)
        .map((size) => ({
          slug: size.slug,
          description: size.description ?? size.slug,
          priceMonthly: size.price_monthly,
          regions: size.regions,
        })),
      images: images
        .filter((image) => image.slug != null)
        .map((image) => ({
          slug: image.slug!,
          name: `${image.distribution} ${image.name}`,
        })),
    }
  }

  /**
   * The distribution images as platforms per region, with the sizes each
   * region offers; publicIp, addressPair and snapshot everywhere.
   */
  async platforms(): Promise<PlatformCatalog> {
    return digitalOceanPlatforms(await this.catalogPages())
  }

  async sizeFacts(): Promise<Map<string, SizeFacts>> {
    const { sizes } = await this.call<{
      sizes: Array<{
        slug: string
        price_hourly: number
        vcpus: number
        memory: number
        disk: number
      }>
    }>('GET', '/sizes?per_page=200')
    // A size no longer listed keeps its price: a machine of it may have run
    // this month.
    this.prices = new Map([
      ...(this.prices ?? []),
      ...sizes.map((entry): [string, number] => [
        entry.slug,
        entry.price_hourly,
      ]),
    ])
    return new Map(
      sizes.map((entry) => [
        entry.slug,
        {
          priceHourly: entry.price_hourly,
          cores: entry.vcpus,
          memoryGb: entry.memory / 1024,
          diskGb: entry.disk,
        },
      ]),
    )
  }

  async priceHourly(size: string): Promise<number> {
    if (this.prices == null) await this.sizeFacts()
    const price = this.prices?.get(size)
    if (price == null)
      throw new ProviderError(`DigitalOcean has no size ${size}`, 'other')
    return price
  }

  async firewall(
    name: string,
    rules: FirewallRule[],
    tag: string,
  ): Promise<void> {
    const body = {
      name,
      inbound_rules: rules.map((rule) => ({
        protocol: 'tcp',
        ports: String(rule.port),
        sources: { addresses: rule.sources },
      })),
      outbound_rules: [
        {
          protocol: 'tcp',
          ports: 'all',
          destinations: { addresses: ['0.0.0.0/0', '::/0'] },
        },
        {
          protocol: 'udp',
          ports: 'all',
          destinations: { addresses: ['0.0.0.0/0', '::/0'] },
        },
        {
          protocol: 'icmp',
          destinations: { addresses: ['0.0.0.0/0', '::/0'] },
        },
      ],
      tags: [tag],
    }
    // DigitalOcean refuses a firewall for a tag no resource has yet; creating
    // a tag that exists is harmless.
    await this.call('POST', '/tags', { name: tag })
    const { firewalls } = await this.call<{
      firewalls: Array<{ id: string; name: string }>
    }>('GET', '/firewalls?per_page=200')
    const existing = firewalls.find((firewall) => firewall.name === name)
    if (existing == null) await this.call('POST', '/firewalls', body)
    else await this.call('PUT', `/firewalls/${existing.id}`, body)
  }

  async domains(): Promise<string[]> {
    const out: string[] = []
    for (let page = 1; ; page++) {
      const { domains, links } = await this.call<{
        domains: Array<{ name: string }>
        links?: { pages?: { next?: string } }
      }>('GET', `/domains?per_page=200&page=${page}`)
      out.push(...domains.map((domain) => domain.name))
      if (links?.pages?.next == null) return out
    }
  }

  async dnsRecords(domain: string, fqdn: string): Promise<DnsRecord[]> {
    const { domain_records } = await this.call<{
      domain_records: Array<{ id: number; data: string }>
    }>(
      'GET',
      `/domains/${encodeURIComponent(domain)}/records?type=A&name=${encodeURIComponent(fqdn)}&per_page=200`,
    )
    return domain_records.map((record) => ({
      id: String(record.id),
      data: record.data,
    }))
  }

  async createDnsRecord(
    domain: string,
    name: string,
    address: string,
  ): Promise<DnsRecord> {
    const { domain_record } = await this.call<{
      domain_record: { id: number; data: string }
    }>('POST', `/domains/${encodeURIComponent(domain)}/records`, {
      type: 'A',
      name,
      data: address,
      ttl: 300,
    })
    return { id: String(domain_record.id), data: domain_record.data }
  }

  async updateDnsRecord(
    domain: string,
    id: string,
    address: string,
  ): Promise<void> {
    await this.call(
      'PUT',
      `/domains/${encodeURIComponent(domain)}/records/${id}`,
      { data: address },
    )
  }

  async deleteDnsRecord(domain: string, id: string): Promise<void> {
    try {
      await this.call(
        'DELETE',
        `/domains/${encodeURIComponent(domain)}/records/${id}`,
      )
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'missing'))
        throw error
    }
  }

  async spacesKeys(): Promise<Array<{ id: string; name: string }>> {
    const out: Array<{ id: string; name: string }> = []
    for (let page = 1; ; page++) {
      const { keys, links } = await this.call<{
        keys: Array<{ access_key: string; name: string }>
        links?: { pages?: { next?: string } }
      }>('GET', `/spaces/keys?per_page=200&page=${page}`)
      out.push(...keys.map((key) => ({ id: key.access_key, name: key.name })))
      if (links?.pages?.next == null) return out
    }
  }

  async createSpacesKey(
    name: string,
    grants: SpacesGrant[],
  ): Promise<{ id: string; secret: string }> {
    const { key } = await this.call<{
      key: { access_key: string; secret_key: string }
    }>('POST', '/spaces/keys', { name, grants })
    return { id: key.access_key, secret: key.secret_key }
  }

  async deleteSpacesKey(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/spaces/keys/${encodeURIComponent(id)}`)
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'missing'))
        throw error
    }
  }

  async deleteFirewall(name: string): Promise<void> {
    const { firewalls } = await this.call<{
      firewalls: Array<{ id: string; name: string }>
    }>('GET', '/firewalls?per_page=200')
    for (const firewall of firewalls.filter((entry) => entry.name === name))
      await this.call('DELETE', `/firewalls/${firewall.id}`)
  }
  private reservedIpOf(body: ReservedIpBody): ReservedIp {
    return {
      ip: body.ip,
      region: body.region?.slug ?? '',
      ...(body.droplet == null ? {} : { dropletId: String(body.droplet.id) }),
      locked: body.locked === true,
    }
  }

  async reservedIps(): Promise<ReservedIp[]> {
    const out: ReservedIp[] = []
    for (let page = 1; ; page++) {
      const { reserved_ips, links } = await this.call<{
        reserved_ips: ReservedIpBody[]
        links?: { pages?: { next?: string } }
      }>('GET', `/reserved_ips?per_page=200&page=${page}`)
      out.push(...reserved_ips.map((ip) => this.reservedIpOf(ip)))
      if (links?.pages?.next == null) return out
    }
  }

  async reservedIp(ip: string): Promise<ReservedIp | undefined> {
    try {
      const { reserved_ip } = await this.call<{ reserved_ip: ReservedIpBody }>(
        'GET',
        `/reserved_ips/${encodeURIComponent(ip)}`,
      )
      return this.reservedIpOf(reserved_ip)
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing')
        return undefined
      throw error
    }
  }

  /**
   * Runs an action on a reserved IP: waits while another action holds it,
   * then posts this one and polls it to `completed`, all within 90 s. An
   * assign DigitalOcean answers 422 (a droplet still settling) is posted
   * again every 2 s for up to 5 minutes from the first try, and the 90 s
   * start again from the last refusal. `skip` says, from the IP as it is,
   * that there is nothing to do.
   */
  private async reservedIpAction(
    ip: string,
    body: { type: 'assign'; droplet_id: number } | { type: 'unassign' },
    skip: (current: ReservedIp | undefined) => boolean,
  ): Promise<void> {
    let deadline = this.now() + RESERVED_IP_ACTION_MS
    const settleBy = this.now() + RESERVED_IP_SETTLE_MS
    const late = (): ProviderError =>
      new ProviderError(
        `DigitalOcean ${body.type} of reserved IP ${ip} did not finish in 90 s`,
        'other',
        `${body.type}_timeout`,
      )
    let action: { id: number; status: string }
    for (;;) {
      for (;;) {
        const current = await this.reservedIp(ip)
        if (skip(current)) return
        if (current == null)
          throw new ProviderError(
            `DigitalOcean has no reserved IP ${ip}`,
            'missing',
          )
        if (!current.locked) break
        if (this.now() >= deadline) throw late()
        await this.wait(RESERVED_IP_POLL_MS)
      }
      try {
        action = (
          await this.call<{ action: { id: number; status: string } }>(
            'POST',
            `/reserved_ips/${encodeURIComponent(ip)}/actions`,
            body,
          )
        ).action
        break
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        if (error.kind === 'missing' && skip(undefined)) return
        // A droplet just made refuses an assign (422, unprocessable) until
        // its own create has settled, which can take well over 90 s.
        if (
          body.type === 'assign' &&
          error.kind === 'other' &&
          error.status === 422 &&
          this.now() < settleBy
        ) {
          await this.wait(RESERVED_IP_POLL_MS)
          deadline = this.now() + RESERVED_IP_ACTION_MS
          continue
        }
        throw error
      }
    }
    for (;;) {
      if (action.status === 'completed') return
      // The reserved-IP actions API answers a failed action as `error`
      // (an unassign while the droplet is being deleted, say).
      if (action.status === 'errored' || action.status === 'error')
        throw new ProviderError(
          `DigitalOcean ${body.type} of reserved IP ${ip} failed`,
          'other',
        )
      if (this.now() >= deadline) throw late()
      await this.wait(RESERVED_IP_POLL_MS)
      action = (
        await this.call<{ action: { id: number; status: string } }>(
          'GET',
          `/reserved_ips/${encodeURIComponent(ip)}/actions/${action.id}`,
        )
      ).action
    }
  }

  async assignReservedIp(ip: string, dropletId: string): Promise<void> {
    await this.reservedIpAction(
      ip,
      { type: 'assign', droplet_id: Number(dropletId) },
      (current) =>
        current != null && !current.locked && current.dropletId === dropletId,
    )
  }

  async unassignReservedIp(ip: string, fromDroplet?: string): Promise<void> {
    // The unassign takes the IP off whichever droplet holds it, so the
    // droplet is checked on the read after any lock clears: an IP moved
    // meanwhile to another droplet stays there.
    await this.reservedIpAction(
      ip,
      { type: 'unassign' },
      (current) =>
        current == null ||
        (!current.locked &&
          (current.dropletId == null ||
            (fromDroplet != null && current.dropletId !== fromDroplet))),
    )
  }

  async aRecords(domain: string): Promise<ARecord[]> {
    const out: ARecord[] = []
    for (let page = 1; ; page++) {
      const { domain_records, links } = await this.call<{
        domain_records: Array<{ id: number; name: string; data: string }>
        links?: { pages?: { next?: string } }
      }>(
        'GET',
        `/domains/${encodeURIComponent(domain)}/records?type=A&per_page=200&page=${page}`,
      )
      out.push(
        ...domain_records.map((record) => ({
          id: String(record.id),
          name: record.name === '@' ? domain : `${record.name}.${domain}`,
          label: record.name,
          data: record.data,
        })),
      )
      if (links?.pages?.next == null) return out
    }
  }

  /** Managed OpenSearch's offer: regions, versions and each layout's sizes. */
  async databaseOptions(): Promise<DatabaseOptions> {
    const { options } = await this.call<{
      options: { opensearch?: Partial<DatabaseOptions> }
    }>('GET', '/databases/options')
    const opensearch = options.opensearch ?? {}
    return {
      regions: opensearch.regions ?? [],
      versions: opensearch.versions ?? [],
      layouts: opensearch.layouts ?? [],
    }
  }

  /** Creates a database cluster; it starts `creating`. */
  async createDatabase(spec: DatabaseSpec): Promise<ManagedDatabase> {
    const { database } = await this.call<{ database: RawDatabase }>(
      'POST',
      '/databases',
      spec,
    )
    return managedDatabase(database)
  }

  /** A database cluster's state and connection. */
  async database(id: string): Promise<ManagedDatabase> {
    const { database } = await this.call<{ database: RawDatabase }>(
      'GET',
      `/databases/${encodeURIComponent(id)}`,
    )
    return managedDatabase(database)
  }

  /** Limits a database cluster's trusted sources to these IPv4 addresses. */
  async databaseFirewall(id: string, addresses: string[]): Promise<void> {
    await this.call('PUT', `/databases/${encodeURIComponent(id)}/firewall`, {
      rules: addresses.map((value) => ({ type: 'ip_addr', value })),
    })
  }

  /** The PEM of a database cluster's CA; undefined when it has none. */
  async databaseCa(id: string): Promise<string | undefined> {
    try {
      const { ca } = await this.call<{ ca?: { certificate?: string } }>(
        'GET',
        `/databases/${encodeURIComponent(id)}/ca`,
      )
      if (ca?.certificate == null || ca.certificate === '') return undefined
      return Buffer.from(ca.certificate, 'base64').toString('utf8')
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing')
        return undefined
      throw error
    }
  }

  /** Deletes a database cluster; one already gone counts as deleted. */
  async deleteDatabase(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/databases/${encodeURIComponent(id)}`)
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'missing'))
        throw error
    }
  }
}

/** `GET /databases/options`' `options.opensearch`. */
export interface DatabaseOptions {
  regions: string[]
  versions: string[]
  layouts: Array<{ num_nodes: number; sizes: string[] }>
}

/** `POST /databases`' body. */
export interface DatabaseSpec {
  name: string
  engine: 'opensearch'
  version: string
  region: string
  size: string
  num_nodes: number
  tags: string[]
}

/** A Managed Database cluster as Mason reads it. */
export interface ManagedDatabase {
  id: string
  name: string
  /** `creating`, `online`, `resizing`, `migrating` or `forking`. */
  status: string
  connection?: { host: string; port: number; user: string; password: string }
}

interface RawDatabase {
  id: string
  name: string
  status: string
  connection?: {
    host?: string
    port?: number
    user?: string
    password?: string
  }
}

function managedDatabase(raw: RawDatabase): ManagedDatabase {
  const c = raw.connection
  return {
    id: String(raw.id),
    name: raw.name,
    status: raw.status,
    ...(c?.host == null || c.host === '' || c.port == null
      ? {}
      : {
          connection: {
            host: c.host,
            port: Number(c.port),
            user: c.user ?? '',
            password: c.password ?? '',
          },
        }),
  }
}
