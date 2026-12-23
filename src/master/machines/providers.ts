import type { Duplex } from 'node:stream'
import type { TestMachineCpuClass } from '../../shared/api/testMachines.js'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { readinessCommand } from './bootstrap.js'
import { cpuClassOf } from './catalog.js'
import type { TestMachinesSetting } from './settings.js'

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
  platforms(): Promise<PlatformCatalog>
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

/** A cloud provider as test machines use it: every offer is inbound. */
export function machineProvider(
  cloud: CloudProvider,
  account: string,
): MachineProvider {
  return {
    name: 'digitalocean',
    account,
    platforms: async (): Promise<PlatformCatalog> => {
      if (cloud.platforms == null)
        throw new ProviderError(
          `Cloud account ${account} lists no platforms`,
          'other',
        )
      return await cloud.platforms()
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
}

export interface MachineProvidersOptions {
  /** The fixture provider, on a `--test-endpoints` master given a fixture file. */
  fixture?: () => MachineProvider | undefined
  /** The cloud accounts, in their stored order. */
  accounts: () => CloudAccount[]
  /** The `testMachines` setting. */
  setting: () => TestMachinesSetting | undefined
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
 * The providers test machines are made in, in order: the fixture provider
 * when the master runs it, then each DigitalOcean account the
 * `testMachines` setting names (by default every DigitalOcean account, in
 * stored order), then the VM hosts: those the setting names, in its order,
 * or every one when it names none. An account with no key is left out; a
 * NoMac account is never one.
 */
export class MachineProviders {
  constructor(private readonly options: MachineProvidersOptions) {}

  list(): MachineProvider[] {
    return this.providers(this.options.setting()?.accounts)
  }

  /**
   * Every provider a machine can be in, whatever the setting names: the
   * setting governs where new machines are made, while a machine made
   * before it changed is still torn down, restarted and swept in its own
   * account.
   */
  all(): MachineProvider[] {
    return this.providers(undefined)
  }

  private providers(named: string[] | undefined): MachineProvider[] {
    const out: MachineProvider[] = []
    const fixture = this.options.fixture?.()
    if (fixture != null) out.push(fixture)
    const accounts = this.options
      .accounts()
      .filter((account) => account.provider === 'digitalocean')
    const ordered =
      named == null
        ? accounts
        : named.flatMap((id) => accounts.filter((entry) => entry.id === id))
    for (const account of ordered) {
      const cloud = this.options.providerOf(account.id)
      if (cloud == null) continue
      const provider = machineProvider(cloud, account.id)
      out.push(this.options.wrap?.(provider) ?? provider)
    }
    const hosts = this.options.vmHosts?.() ?? []
    const hostsNamed = named?.filter((id) => id.startsWith('host:')) ?? []
    if (hostsNamed.length === 0) out.push(...hosts)
    else
      for (const id of hostsNamed)
        out.push(...hosts.filter((host) => host.account === id))
    return out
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
   * Asks every provider for its offers at once (with `vmHostsOnly`, only
   * the VM hosts). One that fails is left out of this request only and
   * named in `failed`; nothing is cached here.
   */
  async gather(
    options: { vmHostsOnly?: boolean } = {},
  ): Promise<GatheredOffers> {
    const providers = this.list().filter(
      (provider) =>
        options.vmHostsOnly !== true ||
        provider.account?.startsWith('host:') === true,
    )
    const settled = await Promise.allSettled(
      providers.map(async (provider) => await provider.platforms()),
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
    return { answered, failed, asked: providers.length }
  }
}
