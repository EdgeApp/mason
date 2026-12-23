import type { Duplex } from 'node:stream'
import type { ProviderMachine } from '../cloud/digitalocean.js'
import {
  HOST_ACCOUNT,
  localSize,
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
  MachineProvider,
  PlatformCatalog,
  PlatformOffer,
  SizeOffer,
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

/** `min`, then doubling below `max`, then `max` itself; none when `max` is below `min`. */
function doubling(min: number, max: number): number[] {
  const out: number[] = []
  for (let value = min; value < max; value *= 2) out.push(value)
  if (max >= min) out.push(max)
  return out
}

/** Disk sizes up to which a request's disk is its own, rounded up to 10 GB. */
const FINE_DISK_GB = 200

/**
 * Disk sizes from the image's own up to the free disk: 10 GB steps up to
 * 200 GB, then doubling, and the whole free disk (in tens) last. A large
 * disk adds a few sizes, not one per 10 GB of it.
 */
function diskSteps(minDiskGb: number, freeDiskGb: number): number[] {
  const most = Math.floor(freeDiskGb / 10) * 10
  const out: number[] = []
  let gb = Math.max(10, Math.ceil(minDiskGb / 10) * 10)
  for (; gb <= Math.min(most, FINE_DISK_GB); gb += 10) out.push(gb)
  for (gb = Math.max(gb, FINE_DISK_GB * 2); gb < most; gb *= 2) out.push(gb)
  if (out.length > 0 && out.at(-1)! < most) out.push(most)
  return out
}

/**
 * A host's sizes for one image, smallest first, so a request gets the
 * smallest that meets it: vCPUs and memory doubling from the image's least
 * (2 and 4 GB for macOS, else 1 and 1) up to what the host can give a new VM
 * now, and disk from the image's own size up to the free disk (a request's
 * `minDiskGb`, rounded up to 10 up to 200 GB). All at $0.
 */
export function hostSizes(
  free: { cores: number; memoryGb: number; diskGb: number },
  minDiskGb: number,
  least: { cpus: number; memoryGb: number } = { cpus: 1, memoryGb: 1 },
): SizeOffer[] {
  const disks = diskSteps(minDiskGb, free.diskGb)
  const sizes: SizeOffer[] = []
  for (const cores of doubling(least.cpus, Math.floor(free.cores)))
    for (const memoryGb of doubling(least.memoryGb, Math.floor(free.memoryGb)))
      for (const diskGb of disks)
        sizes.push({
          slug: localSize({ cpus: cores, memoryGb, diskGb }),
          cores,
          memoryGb,
          diskGb,
          priceHourly: 0,
          cpuClass: 'regular',
        })
  return sizes
}

function offer(
  platform: { os: string; version: string; arch: string },
  image: string,
  region: string,
  sizes: SizeOffer[],
  publicIp = false,
): PlatformOffer[] {
  if (sizes.length === 0) return []
  return [
    {
      ...platform,
      ...(isLts(platform.os, platform.version) ? { lts: true } : {}),
      image,
      region,
      sizes,
      capabilities: { ...CAPABILITIES, publicIp },
      reach: 'inbound',
    },
  ]
}

/**
 * A Mac's offers: one per catalog image whose release is known (Ubuntu as
 * `ubuntu`, macOS as `macos`), on arm64; macOS only while the Mac runs
 * fewer than two macOS VMs, Apple's limit.
 */
function tartOffers(facts: TartFacts, region: string): PlatformOffer[] {
  if (facts.tartVersion == null) return []
  const free = {
    cores: facts.freeCores,
    memoryGb: facts.freeMemoryGb,
    diskGb: facts.freeDiskGb,
  }
  return facts.images.flatMap((image) => {
    const entry = imageById(image.id)
    if (entry?.version == null) return []
    const macos = entry.os === 'darwin'
    if (macos && facts.macosGuests >= facts.maxMacosGuests) return []
    return offer(
      { os: macos ? 'macos' : image.id, version: entry.version, arch: 'arm64' },
      image.id,
      region,
      hostSizes(free, image.minDiskGb, imageMinimums(image.id)),
    )
  })
}

/**
 * A Proxmox node's offers: one per Mason template, on the node's
 * architecture, with `publicIp` while it has addresses and a gateway (what
 * it can give; a request resolves only where one is free).
 */
function proxmoxOffers(facts: ProxmoxFacts, region: string): PlatformOffer[] {
  if (!facts.setUp) return []
  const publicIp = givesPublicIp(facts)
  const free = {
    cores: Math.min(facts.freeCores, facts.maxCpus),
    memoryGb: facts.freeMemoryGb,
    diskGb: facts.freeDiskGb,
  }
  return facts.images.flatMap((image) => {
    const distro = distroByTemplate(image.ref)
    if (distro == null) return []
    return offer(
      { os: distro.os, version: distro.version, arch: facts.arch },
      image.id,
      region,
      hostSizes(free, image.minDiskGb),
      publicIp,
    )
  })
}

/** A VM host's test-machine offers, from its facts. */
export function vmHostOffers(
  facts: VmHostFacts,
  hostName: string,
): PlatformOffer[] {
  const region = hostRegion(hostName)
  return facts.backend === 'proxmox'
    ? proxmoxOffers(facts, region)
    : tartOffers(facts, region)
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
  const prefix = `mason-${masterId}-`
  const machine = (made: ProviderMachine): ProviderMachine => ({
    ...made,
    ...(made.address == null ? {} : { port: 22 }),
  })
  return {
    name: host.backend() === 'proxmox' ? 'proxmox' : 'tart',
    account: `${HOST_ACCOUNT}${host.fingerprint}`,
    platforms: async (): Promise<PlatformCatalog> => ({
      offers: vmHostOffers(await vms.facts(), hostName),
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
    readinessCheck: (platform): string =>
      readinessCommand({ os: platform.os }),
  }
}
