import {
  hostOf,
  type ProxmoxWanFacts,
  type VmHostAddress,
  type VmHostFacts,
} from '../../shared/api/vmHosts.js'
import { Conflict } from '../api.js'
import type { MasterDatabase } from '../database.js'
import type { OfferFilter } from '../machines/catalog.js'
import type { MachineRequest } from '../machines/machines.js'
import type { ReapSource } from '../machines/reaper.js'

/** No public address of the host is free now; the lease wrote nothing. */
export class NoFreeAddress extends Error {}

/** Who holds a lease: a test machine by its id, or a pool machine by its `cloud_machines` id. */
export interface LeaseHolder {
  kind: 'test' | 'pool'
  id: string
}

/** Why a lease ended. */
export type LeaseReleaseVia =
  | 'destroy'
  | 'create-failed'
  | 'reconcile'
  | 'host-removed'

/** A `host_address_leases` row. */
export interface LeaseRow {
  id: number
  host: string
  ip: string
  holder_kind: 'test' | 'pool'
  holder: string
  pair: string | null
  held_at: number
  released_at: number | null
  release_via: LeaseReleaseVia | null
}

export interface HostAddressesOptions {
  database: MasterDatabase
  /** A VM host's node name and its stored inventory facts (never asked of the node). */
  host: (
    fingerprint: string,
  ) => { name: string; facts: VmHostFacts } | undefined
  log?: (line: string) => void
}

/** How often `reconcile` runs at most, on the reaper's tick. */
export const LEASE_RECONCILE_MS = 60_000

/** States in which a lease's holder is past its teardown, for the node removal. */
const TEST_TEARDOWN = "('destroying','destroyed')"
const POOL_TEARDOWN = "('retiring','destroyed')"

/**
 * The public addresses of Proxmox VM hosts, leased one at a time to the
 * machines made with them. Every read of a host's VMs is its stored
 * inventory facts, which the worker refreshes after each VM create,
 * destroy, stop, restore and snapshot; only the worker's check under the
 * node's lock asks the node itself.
 */
export class HostAddresses {
  private reconciledAt: number | undefined

  constructor(private readonly options: HostAddressesOptions) {}

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }

  /** A host's addresses, when it is a Proxmox node with any. */
  private wan(host: string): ProxmoxWanFacts | undefined {
    const facts = this.options.host(host)?.facts
    if (facts?.backend !== 'proxmox' || facts.wan == null) return undefined
    return facts.wan
  }

  /** The VMs in a host's stored facts. */
  private vms(host: string): VmHostFacts['vms'] {
    return this.options.host(host)?.facts.vms ?? []
  }

  /**
   * A host's open leases, by address. Every open-lease read by host names
   * the partial unique index: the planner would otherwise take the
   * `(host, ip, released_at)` index's range over the host's whole history.
   */
  private openOn(host: string): Map<string, LeaseRow> {
    return new Map(
      (
        this.db
          .prepare(
            'SELECT * FROM host_address_leases INDEXED BY host_address_leases_open WHERE host=? AND released_at IS NULL',
          )
          .all(host) as unknown as LeaseRow[]
      ).map((row) => [row.ip, row]),
    )
  }

  /**
   * The addresses a machine may lease now, in the facts' order: none while
   * the bridge has no gateway; never one with an open lease, nor one a VM
   * holds with none (a VM Mason did not make, or one the stray sweep has
   * yet to remove).
   */
  free(host: string): string[] {
    const wan = this.wan(host)
    if (wan?.gateway == null) return []
    const open = this.openOn(host)
    const held = new Set(this.vms(host).flatMap((vm) => vm.wanIps ?? []))
    return wan.addresses
      .map((entry) => entry.ip)
      .filter((ip) => !open.has(ip) && !held.has(ip))
  }

  /**
   * Leases a free address of the host to a holder, inside the caller's
   * create transaction: a never-used address first, in the facts' order,
   * else the one released longest ago, so a released address waits as long
   * as it can before it is given again. Throws `NoFreeAddress`, writing
   * nothing, when none is free.
   */
  lease(host: string, holder: LeaseHolder): string {
    const free = this.free(host)
    if (free.length === 0)
      throw new NoFreeAddress(`No public address of ${host} is free`)
    // One seek per address on (host, ip): never a scan of the history.
    const latest = this.db.prepare(
      'SELECT released_at FROM host_address_leases WHERE host=? AND ip=? ORDER BY released_at DESC LIMIT 1',
    )
    let chosen = free[0]!
    let chosenAt = Infinity
    for (const ip of free) {
      const row = latest.get(host, ip) as
        | { released_at: number | null }
        | undefined
      const at = row?.released_at ?? -1
      if (at < chosenAt) {
        chosen = ip
        chosenAt = at
      }
    }
    this.db
      .prepare(
        'INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES(?,?,?,?,?)',
      )
      .run(host, chosen, holder.kind, holder.id, this.options.database.now())
    return chosen
  }

  /**
   * Ends a holder's open lease: only once its VM is gone (or was never
   * made). Answers the address it held.
   */
  release(holder: LeaseHolder, via: LeaseReleaseVia): string | undefined {
    const open = this.addressOf(holder)
    if (open == null) return undefined
    this.db
      .prepare(
        'UPDATE host_address_leases SET released_at=?, release_via=? WHERE holder_kind=? AND holder=? AND released_at IS NULL',
      )
      .run(this.options.database.now(), via, holder.kind, holder.id)
    this.options.log?.(
      `Released ${open.ip} of ${this.nameOf(open.host)} from ${this.label(holder)} (${via})`,
    )
    return open.ip
  }

  /** A holder's open lease. */
  addressOf(holder: LeaseHolder): { host: string; ip: string } | undefined {
    return this.db
      .prepare(
        'SELECT host, ip FROM host_address_leases WHERE holder_kind=? AND holder=? AND released_at IS NULL',
      )
      .get(holder.kind, holder.id) as { host: string; ip: string } | undefined
  }

  /** Every open test-machine lease's address, by machine id, in one query. */
  openTest(): Map<string, string> {
    return new Map(
      (
        this.db
          .prepare(
            "SELECT holder, ip FROM host_address_leases WHERE holder_kind='test' AND released_at IS NULL",
          )
          .all() as Array<{ holder: string; ip: string }>
      ).map((row) => [row.holder, row.ip]),
    )
  }

  private nameOf(host: string): string {
    return this.options.host(host)?.name ?? host
  }

  /** `test machine <id>`, or `<pool> · <id>` for a pool machine. */
  private label(holder: LeaseHolder): string {
    if (holder.kind === 'test') return `test machine ${holder.id}`
    return `${this.poolOf(holder.id) ?? 'pool'} · ${holder.id}`
  }

  private poolOf(id: string): string | undefined {
    return (
      this.db
        .prepare('SELECT pool FROM cloud_machines WHERE id=?')
        .get(Number(id)) as { pool: string } | undefined
    )?.pool
  }

  /** Who holds an address of a host by an open lease, as a sentence names it. */
  leasedTo(host: string, ip: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT holder_kind, holder FROM host_address_leases INDEXED BY host_address_leases_open WHERE host=? AND ip=? AND released_at IS NULL',
      )
      .get(host, ip) as
      | { holder_kind: LeaseHolder['kind']; holder: string }
      | undefined
    return row == null
      ? undefined
      : this.label({ kind: row.holder_kind, id: row.holder })
  }

  /**
   * A host's addresses with their virtual MACs and holders, from its stored
   * facts and the open leases; undefined when it has none.
   */
  view(host: string): VmHostAddress[] | undefined {
    const wan = this.wan(host)
    if (wan == null || wan.addresses.length === 0) return undefined
    const open = this.openOn(host)
    const vms = this.vms(host)
    return wan.addresses.map(({ ip, mac }): VmHostAddress => {
      const lease = open.get(ip)
      if (lease != null)
        return {
          ip,
          mac,
          holder:
            lease.holder_kind === 'test'
              ? { kind: 'test', id: lease.holder }
              : {
                  kind: 'pool',
                  pool: this.poolOf(lease.holder) ?? '',
                  id: lease.holder,
                },
        }
      const vm = vms.find((entry) => entry.wanIps?.includes(ip) === true)
      if (vm != null)
        return {
          ip,
          mac,
          holder: {
            kind: 'outside',
            ...(vm.vmid == null ? {} : { vmid: vm.vmid }),
          },
        }
      return { ip, mac, holder: { kind: 'free' } }
    })
  }

  /**
   * The filter a `publicIp` request without a pair resolves through: a VM
   * host's offer holds only while the host has a free address; any other
   * offer (a droplet always has its own address) passes.
   */
  filter(request: MachineRequest): OfferFilter | undefined {
    if (request.publicIp !== true || request.addressPair === true)
      return undefined
    // Each host's free addresses, read once per request.
    const free = new Map<string, boolean>()
    return {
      holds: (provider): boolean => {
        const host = hostOf(provider.account)
        if (host == null) return true
        let any = free.get(host)
        if (any == null) {
          any = this.free(host).length > 0
          free.set(host, any)
        }
        return any
      },
      refusal: (platform): string =>
        `No free public address in a region that offers ${platform}`,
    }
  }

  /**
   * In a node's removal transaction: refused while an open lease's holder
   * is live (a test machine not in teardown, a pool machine not retiring),
   * naming them; otherwise every open lease of the node is released
   * `host-removed`, since a node gone for good never reports its VMs gone.
   */
  removing(host: string, name: string): void {
    const live = this.db
      .prepare(
        `SELECT l.holder_kind, l.holder FROM host_address_leases l INDEXED BY host_address_leases_open
         LEFT JOIN test_machines m ON l.holder_kind='test' AND m.id=l.holder
         LEFT JOIN cloud_machines c ON l.holder_kind='pool' AND c.id=CAST(l.holder AS INTEGER)
         WHERE l.host=? AND l.released_at IS NULL
           AND ((l.holder_kind='test' AND m.state IS NOT NULL AND m.state NOT IN ${TEST_TEARDOWN})
             OR (l.holder_kind='pool' AND c.state IS NOT NULL AND c.state NOT IN ${POOL_TEARDOWN}))
         ORDER BY l.id`,
      )
      .all(host) as Array<{ holder_kind: LeaseHolder['kind']; holder: string }>
    if (live.length > 0) {
      const names = live.map((row) =>
        this.label({ kind: row.holder_kind, id: row.holder }),
      )
      throw new Conflict(
        `${name} leases public addresses to ${names.join(', ')}; destroy ${names.length === 1 ? 'it' : 'them'} first`,
      )
    }
    const released = this.db
      .prepare(
        "UPDATE host_address_leases INDEXED BY host_address_leases_open SET released_at=?, release_via='host-removed' WHERE host=? AND released_at IS NULL",
      )
      .run(this.options.database.now(), host)
    if (Number(released.changes) > 0)
      this.options.log?.(
        `Released ${released.changes} public address lease(s) of ${name}, which was removed`,
      )
  }

  /**
   * Open leases whose holder is destroyed (or gone) and whose VM its host's
   * stored facts no longer list.
   */
  stale(): number[] {
    const rows = this.db
      .prepare(
        `SELECT l.id, l.host, COALESCE(m.provider_id, c.provider_id) AS vm
         FROM host_address_leases l INDEXED BY host_address_leases_open
         LEFT JOIN test_machines m ON l.holder_kind='test' AND m.id=l.holder
         LEFT JOIN cloud_machines c ON l.holder_kind='pool' AND c.id=CAST(l.holder AS INTEGER)
         WHERE l.released_at IS NULL
           AND COALESCE(m.state, c.state, 'destroyed')='destroyed'
         ORDER BY l.id`,
      )
      .all() as Array<{ id: number; host: string; vm: string | null }>
    return rows
      .filter(
        (row) =>
          row.vm == null ||
          !this.vms(row.host).some((entry) => entry.name === row.vm),
      )
      .map((row) => row.id)
  }

  /** Releases every stale lease (`reconcile`), from the stored facts only. */
  reconcile(): number {
    let released = 0
    for (const id of this.stale()) if (this.close(id)) released++
    return released
  }

  private close(id: number): boolean {
    const changed = this.db
      .prepare(
        "UPDATE host_address_leases SET released_at=?, release_via='reconcile' WHERE id=? AND released_at IS NULL",
      )
      .run(this.options.database.now(), id)
    return Number(changed.changes) > 0
  }

  /** The reaper's source: stale leases, looked for at most once a minute. */
  reapSource(): ReapSource<number> {
    return {
      kind: 'hostAddresses reconcile',
      due: (now): number[] => {
        if (
          this.reconciledAt != null &&
          now - this.reconciledAt < LEASE_RECONCILE_MS
        )
          return []
        this.reconciledAt = now
        return this.stale()
      },
      reap: async (id): Promise<void> => {
        this.close(id)
        await Promise.resolve()
      },
    }
  }
}
