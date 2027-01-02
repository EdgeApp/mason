import { DatabaseSync } from 'node:sqlite'
import { MasterDatabase } from '../master/database.js'
import {
  Pools,
  type CloudSetting,
  type PoolSetting,
  type PoolsOptions,
} from '../master/cloud/pools.js'
import type { CloudProvider, SizeFacts } from '../master/cloud/digitalocean.js'
import type { RemoteVmHost } from '../master/vmhosts.js'

/** A pool for `unitPools`: its name, type and provider, the rest defaulted. */
export type UnitPool = Partial<PoolSetting> &
  Pick<PoolSetting, 'name' | 'type' | 'provider'>

/** In-memory pools whose machines are never made, only counted. */
type Release =
  | { repository: string; version: string }
  | { reason: string; pending: boolean }

export interface UnitPools {
  pools: Pools
  master: MasterDatabase
  /** The pools a machine was started for, in order. */
  created: string[]
  /** VM hosts (by fingerprint) whose link is down. */
  offline: Set<string>
  /** The architecture each Proxmox host reports, by fingerprint. */
  arch: Map<string, 'x64' | 'arm64'>
  /** The VM hosts whose architecture was read, in order. */
  archReads: string[]
  setting: CloudSetting
  /** Moves its clock. */
  clock: { now: number }
  /** What each paid account answers for its sizes: an error fails the read. */
  sizes: Map<string, Record<string, SizeFacts> | Error>
  /** The most Macs each NoMac account runs at once; one not in it has not been said. */
  mostMacs: Map<string, number>
  /** The NoMac accounts whose start hit the limit, in order. */
  limitsReached: string[]
  /** The paid accounts whose prices were read, in order. */
  priceReads: string[]
  /** Reads the prices that are due, as a pass does. */
  readPrices(): Promise<void>
  /** Backs a pool off with a reason, as a provider's refusal would. */
  backOff(pool: string, reason: string): void
  /** Holds a VM host account until it is reconciled. */
  unreconcile(account: string): void
  /** Adds a ready machine to a pool. */
  machine(pool: string): void
  /** Adds a machine being made to a pool, started for a stage (`<job>/<stage>`) or none. */
  starting(pool: string, owner?: string): void
  /** Makes the master's release unready: still checked (`pending`) or refused; none restores it. */
  release(answer?: { reason: string; pending: boolean }): void
}

/**
 * Pools over an in-memory master database: a VM host pool's account is
 * `host:<name>-host`, registered, online and answering; a DigitalOcean or
 * NoMac pool's is `do`, with a key. The installer is always ready and a
 * create only records its pool: for tests of which pool is asked.
 */
export function unitPools(
  pools: UnitPool[],
  extra: { monthlyBudget?: number } = {},
): UnitPools {
  const clock = { now: Date.UTC(2026, 11, 13) }
  const master = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  const sizes: UnitPools['sizes'] = new Map()
  const priceReads: string[] = []
  const mostMacs = new Map<string, number>()
  const limitsReached: string[] = []
  const setting: CloudSetting = {
    monthlyBudget: extra.monthlyBudget ?? 100,
    pools: pools.map((pool) => ({
      account:
        pool.provider === 'tart' || pool.provider === 'proxmox'
          ? `host:${pool.name}-host`
          : 'do',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image:
        pool.provider === 'nomac'
          ? 'macos'
          : pool.provider === 'tart'
            ? 'ubuntu'
            : 'ubuntu-24-04-x64',
      labels: [],
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 10,
      maxHoursPerNode: 4,
      ...pool,
    })),
  }
  const offline = new Set<string>()
  const arch = new Map<string, 'x64' | 'arm64'>()
  const archReads: string[] = []
  const made = new Pools({
    master,
    registry: {
      get: (fingerprint: string) => ({ name: fingerprint }),
      link: (fingerprint: string) =>
        offline.has(fingerprint) ? undefined : {},
    },
    setting: () => setting,
    accountKey: (account: string) =>
      account === 'do' || sizes.has(account) ? account : undefined,
    macLimits: {
      most: (account: string) => mostMacs.get(account),
      read: async () => await Promise.resolve(),
      reached: (account: string) => limitsReached.push(account),
    },
    // An account's key is its own id here.
    provider: (account: string) =>
      ({
        sizeFacts: async (): Promise<Map<string, SizeFacts>> => {
          priceReads.push(account)
          const answer = sizes.get(account) ?? {}
          if (answer instanceof Error) throw answer
          return await Promise.resolve(new Map(Object.entries(answer)))
        },
      }) as unknown as CloudProvider,
    vmHost: () => ({}) as RemoteVmHost,
    vmHostArch: (fingerprint: string) => {
      archReads.push(fingerprint)
      return arch.get(fingerprint)
    },
    busy: () => false,
    masterId: 'abc',
  } as unknown as PoolsOptions)
  const created: string[] = []
  const inner = made as unknown as {
    installer: () => Release
    create: (pool: PoolSetting) => Promise<void>
    backoff: Map<string, { until: number; reason: string }>
    unreconciled: Set<string>
    startedFor: Map<number, string>
    readPrices: () => Promise<void>
  }
  let release: { reason: string; pending: boolean } | undefined
  inner.installer = (): Release =>
    release ?? { repository: 'EdgeApp/mason', version: '2.8.0' }
  inner.create = async (pool): Promise<void> => {
    created.push(pool.name)
    await Promise.resolve()
  }
  return {
    pools: made,
    master,
    created,
    offline,
    arch,
    archReads,
    setting,
    clock,
    sizes,
    mostMacs,
    limitsReached,
    priceReads,
    readPrices: async () => await inner.readPrices(),
    backOff: (pool, reason) =>
      inner.backoff.set(pool, { until: clock.now + 60_000, reason }),
    unreconcile: (account) => inner.unreconciled.add(account),
    machine: (pool) =>
      master.db
        .prepare(
          "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES(?,'ready','s-1vcpu-1gb',0)",
        )
        .run(pool),
    starting: (pool, owner): void => {
      const id = Number(
        master.db
          .prepare(
            "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES(?,'creating','s-1vcpu-1gb',0)",
          )
          .run(pool).lastInsertRowid,
      )
      if (owner != null) inner.startedFor.set(id, owner)
    },
    release: (answer): void => {
      release = answer
    },
  }
}
