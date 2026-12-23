import type { Duplex } from 'node:stream'
import type { ProviderMachine } from '../cloud/digitalocean.js'
import {
  HOST_ACCOUNT,
  localSize,
  testVmName,
  type VmHostProvider,
} from '../cloud/vmhost.js'
import type {
  ProxmoxFacts,
  TartFacts,
  VmHostFacts,
} from '../../shared/api/vmHosts.js'
import { imageById, imageMinimums } from '../../vmhost/images.js'
import { distroByTemplate } from '../../vmhost/proxmoxCatalog.js'
import { readinessCommand } from './bootstrap.js'
import { isLts } from './catalog.js'
import type {
  Capabilities,
  HostFree,
  MachineProvider,
  PlatformCatalog,
  PlatformOffer,
  TesterPool,
} from './providers.js'

/**
 * A test machine on a VM host: no pair; snapshots are the host's copies; a
 * public address only on a Proxmox node with addresses and a gateway.
 */
const CAPABILITIES: Capabilities = {
  publicIp: false,
  addressPair: false,
  snapshot: true,
}

/** Whether a Proxmox node can give a machine one of its public addresses. */
const givesPublicIp = (facts: ProxmoxFacts): boolean =>
  facts.wan != null &&
  facts.wan.gateway != null &&
  facts.wan.addresses.length > 0

/** `local-<host>`: a VM host's one region, from its node name. */
export function hostRegion(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `local-${slug === '' ? 'host' : slug}`.slice(0, 40).replace(/-+$/, '')
}

/** What a host can give its VMs in all, and a new one now. */
interface HostRoom {
  most: { cores: number; memoryGb: number; diskGb: number }
  free: { cores: number; memoryGb: number; diskGb: number }
  /** How many more macOS VMs the host may run. */
  macos: number
  vms: HostFree['vms']
}

/** The names of the VMs a host's facts count. */
const namesOf = (facts: VmHostFacts): Set<string> =>
  new Set(facts.vms.map((vm) => vm.name))

/**
 * One image's offers, one per pool that makes it, in the pool's size at $0:
 * none from a pool smaller than the image needs or larger than the host
 * can ever hold. A host that only has no room now is `hostFull`.
 */
function offers(
  platform: { os: string; version: string; arch: string },
  image: { id: string; minDiskGb: number },
  least: { cpus: number; memoryGb: number },
  region: string,
  room: HostRoom,
  pools: TesterPool[],
  publicIp = false,
): PlatformOffer[] {
  const macos = platform.os === 'macos'
  const hostRoom: HostFree = {
    cores: room.free.cores,
    memoryGb: room.free.memoryGb,
    macos: room.macos,
    vms: room.vms,
  }
  return pools.flatMap((pool): PlatformOffer[] => {
    const { cpus, memoryGb, diskGb } = pool
    if (cpus == null || memoryGb == null || diskGb == null) return []
    if (pool.macos !== macos) return []
    if (
      cpus < least.cpus ||
      memoryGb < least.memoryGb ||
      diskGb < image.minDiskGb ||
      cpus > room.most.cores ||
      memoryGb > room.most.memoryGb ||
      // A host whose storage was not read says 0: full, not too small.
      (room.most.diskGb > 0 && diskGb > room.most.diskGb)
    )
      return []
    const hostFull =
      cpus > room.free.cores ||
      memoryGb > room.free.memoryGb ||
      diskGb > room.free.diskGb ||
      (macos && room.macos <= 0)
    return [
      {
        ...platform,
        ...(isLts(platform.os, platform.version) ? { lts: true } : {}),
        image: image.id,
        region,
        sizes: [
          {
            slug: localSize({ cpus, memoryGb, diskGb }),
            cores: cpus,
            memoryGb,
            diskGb,
            priceHourly: 0,
            cpuClass: 'regular',
          },
        ],
        capabilities: { ...CAPABILITIES, publicIp },
        reach: 'inbound',
        pool: pool.name,
        ...(hostFull ? { hostFull } : {}),
        hostRoom,
      },
    ]
  })
}

/**
 * A Mac's offers: its catalog images whose release is known (Ubuntu as
 * `ubuntu`, macOS as `macos`), on arm64. Two macOS VMs, Apple's limit,
 * fill it for macOS.
 */
function tartOffers(
  facts: TartFacts,
  region: string,
  pools: TesterPool[],
): PlatformOffer[] {
  if (facts.tartVersion == null) return []
  const room: HostRoom = {
    most: {
      cores: facts.cores,
      memoryGb: facts.subscribableGb,
      diskGb: facts.diskGb,
    },
    free: {
      cores: facts.freeCores,
      memoryGb: facts.freeMemoryGb,
      diskGb: facts.freeDiskGb,
    },
    macos: facts.maxMacosGuests - facts.macosGuests,
    vms: namesOf(facts),
  }
  return facts.images.flatMap((image) => {
    const entry = imageById(image.id)
    if (entry?.version == null) return []
    return offers(
      {
        os: entry.os === 'darwin' ? 'macos' : image.id,
        version: entry.version,
        arch: 'arm64',
      },
      image,
      imageMinimums(image.id),
      region,
      room,
      pools,
    )
  })
}

/**
 * A Proxmox node's offers: its Mason templates, on the node's architecture,
 * with `publicIp` while it has addresses and a gateway (what it can give; a
 * request resolves only where one is free).
 */
function proxmoxOffers(
  facts: ProxmoxFacts,
  region: string,
  pools: TesterPool[],
): PlatformOffer[] {
  if (!facts.setUp) return []
  const publicIp = givesPublicIp(facts)
  const room: HostRoom = {
    most: {
      cores: facts.maxCpus,
      memoryGb: facts.subscribableGb,
      diskGb: facts.diskGb,
    },
    free: {
      cores: Math.min(facts.freeCores, facts.maxCpus),
      memoryGb: facts.freeMemoryGb,
      diskGb: facts.freeDiskGb,
    },
    macos: 0,
    vms: namesOf(facts),
  }
  return facts.images.flatMap((image) => {
    const distro = distroByTemplate(image.ref)
    if (distro == null) return []
    return offers(
      { os: distro.os, version: distro.version, arch: facts.arch },
      image,
      { cpus: 1, memoryGb: 1 },
      region,
      room,
      pools,
      publicIp,
    )
  })
}

/** What a VM host's tester pools can make, from its facts. */
export function vmHostOffers(
  facts: VmHostFacts,
  hostName: string,
  pools: TesterPool[],
): PlatformOffer[] {
  const region = hostRegion(hostName)
  return facts.backend === 'proxmox'
    ? proxmoxOffers(facts, region, pools)
    : tartOffers(facts, region, pools)
}

/**
 * A VM host as a test-machine provider (`tart` or `proxmox`, account
 * `host:<fingerprint>`), over the pools' provider for the host: its VMs
 * are named `mason-<masterId>-<tm id>` and reached on port 22 at
 * `vm:<name>`, through the host's link. On a Mac the first-boot script
 * runs over SSH, as a pool's does; on a Proxmox node it is the VM's
 * cloud-init user data. Machines cost nothing.
 */
export function vmHostMachineProvider(
  vms: VmHostProvider,
  hostName: string,
  masterId: string,
): MachineProvider {
  const host = vms.host
  const prefix = testVmName(masterId)
  const machine = (made: ProviderMachine): ProviderMachine => ({
    ...made,
    ...(made.address == null ? {} : { port: 22 }),
  })
  return {
    name: host.backend() === 'proxmox' ? 'proxmox' : 'tart',
    account: `${HOST_ACCOUNT}${host.fingerprint}`,
    platforms: async (pools): Promise<PlatformCatalog> => ({
      offers: vmHostOffers(await vms.facts(), hostName, pools),
      skipped: 0,
    }),
    create: async (spec, offer): Promise<ProviderMachine> => ({
      ...(await vms.create({
        ...spec,
        name: `${prefix}${spec.name}`,
        image: offer.image,
      })),
      name: spec.name,
    }),
    get: async (id): Promise<ProviderMachine | undefined> => {
      const found = await vms.get(id)
      return found == null ? undefined : machine(found)
    },
    destroy: async (id): Promise<void> => {
      await vms.destroy(id)
    },
    destroyNamed: async (name): Promise<void> => {
      await vms.destroy(`${prefix}${name}`)
    },
    priceHourly: async (): Promise<number> => 0,
    // Listed by name: a VM's name is the master's prefix and the machine's id.
    list: async (tag): Promise<ProviderMachine[]> =>
      tag === `mason-tm-${masterId}`
        ? (await vms.list(`${prefix}tm`)).map((vm) => ({
            ...machine(vm),
            name: vm.name.slice(prefix.length),
          }))
        : [],
    tunnel: (id, port): Duplex => vms.tunnel(id, port),
    // A VM has no metadata service: its default route only.
    readinessCheck: (platform): string => readinessCommand({ os: platform.os }),
  }
}
