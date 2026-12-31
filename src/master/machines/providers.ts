import type { Duplex } from 'node:stream'
import type { TestMachineCpuClass } from '../../shared/api/testMachines.js'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { HOST_ACCOUNT } from '../../shared/api/vmHosts.js'
import { readinessCommand } from './bootstrap.js'
import { cpuClassOf } from './catalog.js'

/**
 * What a provider can do for a machine in a region, besides making it: give
 * it a public address, a DNS/IP address pair (P10p), and snapshots (P10s).
 */
export interface Capabilities {
  publicIp: boolean
  addressPair: boolean
  snapshot: boolean
}

/** The capability names, in the order requests and answers list them. */
export const CAPABILITIES = ['publicIp', 'addressPair', 'snapshot'] as const

/** A size a platform can be made in. */
export interface SizeOffer {
  slug: string
  cores: number
  memoryGb: number
  diskGb: number
  /** Dollars per hour. */
  priceHourly: number
  /** Its CPU class: `cpuClassOf(slug)` for DigitalOcean, the entry's for the fixture provider. */
  cpuClass: TestMachineCpuClass
}

/**
 * A pool labelled `tester`, as test machines use it: where it makes them,
 * and the one size it makes.
 */
export interface TesterPool {
  name: string
  /** A cloud account's id, or a VM host's `host:<fingerprint>`. */
  account: string
  region: string
  /** The provider's slug. */
  size: string
  /** A VM host pool's vCPUs, memory and disk. */
  cpus?: number
  memoryGb?: number
  diskGb?: number
  /** Whether it makes macOS VMs, which only a request for macOS gets; any other serves Linux. */
  macos: boolean
}

/**
 * One platform in one region: the image that makes it, the sizes it can be
 * made in there, what the region can do for it, and how the master reaches
 * the machine (`inbound`: it dials the machine's address; `outbound`: the
 * machine's agent dials the master).
 */
export interface PlatformOffer {
  os: string
  /** The catalog's own text, `24.04`. */
  version: string
  arch: string
  /** Ubuntu's long-term releases; absent for other systems. */
  lts?: boolean
  /** The provider's image for it. */
  image: string
  region: string
  sizes: SizeOffer[]
  capabilities: Capabilities
  reach: 'inbound' | 'outbound'
  /** The fixture provider's entry the offer is. */
  entry?: string
  /** The tester pool that makes it; none for the fixture provider's. */
  pool?: string
  /** The pool's VM host has no room for its size now, though it can hold it. */
  hostFull?: boolean
  /** That host's free room when it was read, for the machines begun since. */
  hostRoom?: HostFree
}

/** A VM host's free room as its last facts have it. */
export interface HostFree {
  cores: number
  memoryGb: number
  /** How many more macOS VMs it may run. */
  macos: number
  /** Every VM those facts count, one still starting included, by name. */
  vms: ReadonlySet<string>
}

/** A provider's offers, and how many of its images were not a platform. */
export interface PlatformCatalog {
  offers: PlatformOffer[]
  skipped: number
}

/**
 * What test machines use of a provider. `account` is the cloud account it
 * runs in (none for the fixture provider).
 */
export interface MachineProvider {
  name: string
  account?: string
  /**
   * What the tester pools of its account can make: an offer per platform
   * and pool, in the pool's one size. The fixture provider has no pools,
   * and answers its own entries.
   */
  platforms(pools: TesterPool[]): Promise<PlatformCatalog>
  create(spec: MachineSpec, offer: PlatformOffer): Promise<ProviderMachine>
  get(id: string): Promise<ProviderMachine | undefined>
  destroy(id: string): Promise<void>
  priceHourly(size: string): Promise<number>
  list(tag: string): Promise<ProviderMachine[]>
  /** A size's CPU class, when the slug alone does not tell it (the fixture provider's entries). */
  cpuClassOf?(size: string): TestMachineCpuClass
  /**
   * A stream to a machine's port, for a provider whose machines only it
   * reaches (a VM host's, at `vm:<name>`, through the host's link).
   */
  tunnel?(id: string, port: number): Duplex
  /**
   * Destroys what a create for the machine `name` made, by its name and
   * with no listing first; nothing made is destroyed already. A VM host's,
   * which fails while the host is still making the VM.
   */
  destroyNamed?(name: string): Promise<void>
  /**
   * The command a machine must exit 0 from on each fresh onward
   * connection before it is ready (`readinessCommand`), for the row's
   * platform and address; none makes the handshake alone the check.
   */
  readinessCheck?(
    platform: { os: string; version: string; arch: string },
    address: string | undefined,
  ): string | undefined
}

/**
 * A cloud account's catalog narrowed to its tester pools: each platform of
 * a pool's region in the pool's size. A pool whose size is not sold in its
 * region has none.
 */
export function poolOffers(
  catalog: PlatformCatalog,
  pools: TesterPool[],
): PlatformCatalog {
  return {
    ...catalog,
    offers: pools.flatMap((pool) =>
      catalog.offers.flatMap((offer) => {
        if (offer.region !== pool.region) return []
        const sizes = offer.sizes.filter((size) => size.slug === pool.size)
        return sizes.length === 0 ? [] : [{ ...offer, sizes, pool: pool.name }]
      }),
    ),
  }
}

/** A cloud provider as test machines use it: every offer is inbound. */
export function machineProvider(
  cloud: CloudProvider,
  account: string,
): MachineProvider {
  return {
    name: 'digitalocean',
    account,
    platforms: async (pools): Promise<PlatformCatalog> => {
      if (cloud.platforms == null)
        throw new ProviderError(
          `Cloud account ${account} lists no platforms`,
          'other',
        )
      return poolOffers(await cloud.platforms(), pools)
    },
    create: async (spec, offer): Promise<ProviderMachine> =>
      await cloud.create({ ...spec, image: offer.image }),
    get: async (id): Promise<ProviderMachine | undefined> =>
      await cloud.get(id),
    destroy: async (id): Promise<void> => {
      await cloud.destroy(id)
    },
    priceHourly: async (size): Promise<number> => await cloud.priceHourly(size),
    list: async (tag): Promise<ProviderMachine[]> => await cloud.list(tag),
    // The droplet's route, and its metadata service's public IPv4 against
    // the address the master dials.
    readinessCheck: (platform, address): string =>
      readinessCommand({
        os: platform.os,
        ...(address == null ? {} : { metadataAddress: address }),
      }),
  }
}

/** How a provider is named in answers: `digitalocean do-test`, `fixture`. */
export const providerLabel = (provider: {
  name: string
  account?: string
}): string =>
  provider.account == null
    ? provider.name
    : `${provider.name} ${provider.account}`

/** A provider that did not answer a request, and why. */
export interface ProviderFailure {
  provider: string
  account?: string
  kind: ProviderError['kind']
  reason: string
}

/** Every provider's offers for one request, in the provider order. */
export interface GatheredOffers {
  answered: Array<{ provider: MachineProvider; catalog: PlatformCatalog }>
  failed: ProviderFailure[]
  /** How many providers were asked. */
  asked: number
  /** The tester pools' names, in their listed order. */
  pools: string[]
}

/** The 409 sentence when nowhere may make a test machine. */
export const NO_TESTER_POOL =
  'No pool serves test machines: add the tester label to a pool'

export interface MachineProvidersOptions {
  /** The fixture provider, on a `--test-endpoints` master given a fixture file. */
  fixture?: () => MachineProvider | undefined
  /** The cloud accounts, in their stored order. */
  accounts: () => CloudAccount[]
  /** The pools labelled `tester`, in their listed order. */
  testerPools: () => TesterPool[]
  /** A cloud account's provider, while it has a key (`Pools.providerOf`). */
  providerOf: (account: string) => CloudProvider | undefined
  /**
   * Wraps each DigitalOcean account's provider (the address pool sets its
   * offers' `addressPair`); the fixture provider is never wrapped.
   */
  wrap?: (provider: MachineProvider) => MachineProvider
  /**
   * The VM hosts' providers (`host:<fingerprint>`), in node order, each
   * already wrapped as it needs (the address pool's, for host pairs).
   */
  vmHosts?: () => MachineProvider[]
}

/**
 * The providers of test machines. New ones are made by the fixture
 * provider, when the master runs it, and in the tester pools' accounts and
 * VM hosts. An account with no key is left out.
 */
export class MachineProviders {
  constructor(private readonly options: MachineProvidersOptions) {}

  /**
   * The providers new machines are made by: the fixture provider, then that
   * of each account or VM host with a tester pool, once each, in the pools'
   * listed order.
   */
  list(): MachineProvider[] {
    const accounts = new Set(
      this.options.testerPools().map((pool) => pool.account),
    )
    if (accounts.size === 0) return this.fixture()
    const made = [...this.accounts(accounts), ...this.hosts(accounts)]
    return [
      ...this.fixture(),
      ...[...accounts].flatMap((account) =>
        made.filter((provider) => provider.account === account),
      ),
    ]
  }

  /**
   * Every provider a machine can be in, whatever the pools say: they govern
   * where new machines are made, while a machine made before they changed
   * is still torn down, restarted and swept in its own account.
   */
  all(): MachineProvider[] {
    return [...this.fixture(), ...this.accounts(), ...this.hosts()]
  }

  /** The tester pools of an account or VM host. */
  poolsOf(account: string | undefined): TesterPool[] {
    return this.options.testerPools().filter((pool) => pool.account === account)
  }

  /** Whether a pool is a tester pool of the account still. */
  serves(pool: string, account: string | undefined): boolean {
    return this.poolsOf(account).some((entry) => entry.name === pool)
  }

  /** Whether anything makes new machines: a tester pool, or the fixture provider. */
  any(): boolean {
    return (
      this.options.testerPools().length > 0 || this.options.fixture?.() != null
    )
  }

  private fixture(): MachineProvider[] {
    const fixture = this.options.fixture?.()
    return fixture == null ? [] : [fixture]
  }

  /** The DigitalOcean accounts' providers (`only` these), in stored order. */
  private accounts(only?: Set<string>): MachineProvider[] {
    return this.options.accounts().flatMap((account) => {
      if (account.provider !== 'digitalocean') return []
      if (only != null && !only.has(account.id)) return []
      const cloud = this.options.providerOf(account.id)
      if (cloud == null) return []
      const provider = machineProvider(cloud, account.id)
      return [this.options.wrap?.(provider) ?? provider]
    })
  }

  /** The VM hosts' providers (`only` these), in node order. */
  private hosts(only?: Set<string>): MachineProvider[] {
    if (
      only != null &&
      ![...only].some((account) => account.startsWith(HOST_ACCOUNT))
    )
      return []
    return (this.options.vmHosts?.() ?? []).filter(
      (host) => only == null || only.has(host.account ?? ''),
    )
  }

  /**
   * The CPU class of a size a machine or snapshot was made in, from the
   * stored slug: the fixture provider's entry's class, else the slug's
   * (`cpuClassOf`). Nothing is stored for it, so a fixture machine's class
   * follows the fixture file the master runs with now: a master restarted
   * without the entry (or with its class changed) answers the slug's class
   * (`regular` for a fixture name) or the new one. A DigitalOcean slug's
   * class never changes; a VM host's size is `regular`.
   */
  cpuClass(provider: string, size: string): TestMachineCpuClass {
    // A VM host's sizes are its own vCPUs, all one class.
    if (provider === 'tart' || provider === 'proxmox') return 'regular'
    const fixture =
      provider === 'fixture' ? this.options.fixture?.() : undefined
    return fixture?.cpuClassOf?.(size) ?? cpuClassOf(size)
  }

  /**
   * Asks each of `list` for what its tester pools make, all at once (with
   * `vmHostsOnly`, only the VM hosts). One that fails is left out of this request only and
   * named in `failed`; nothing is cached here.
   */
  async gather(
    options: { vmHostsOnly?: boolean } = {},
  ): Promise<GatheredOffers> {
    const providers = this.list().filter(
      (provider) =>
        options.vmHostsOnly !== true ||
        provider.account?.startsWith(HOST_ACCOUNT) === true,
    )
    const settled = await Promise.allSettled(
      providers.map(
        async (provider) =>
          await provider.platforms(this.poolsOf(provider.account)),
      ),
    )
    const answered: GatheredOffers['answered'] = []
    const failed: ProviderFailure[] = []
    settled.forEach((result, i) => {
      const provider = providers[i]!
      if (result.status === 'fulfilled') {
        answered.push({ provider, catalog: result.value })
        return
      }
      const error = result.reason as unknown
      failed.push({
        provider: provider.name,
        ...(provider.account == null ? {} : { account: provider.account }),
        kind: error instanceof ProviderError ? error.kind : 'other',
        reason: error instanceof Error ? error.message : String(error),
      })
    })
    return {
      answered,
      failed,
      asked: providers.length,
      pools: this.options.testerPools().map((pool) => pool.name),
    }
  }
}
