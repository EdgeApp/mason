import {
  CPU_CLASSES,
  type TestMachineCapabilities,
  type TestMachineCpuClass,
  type TestMachinePlatform,
  type TestMachineResolution,
} from '../../shared/api/testMachines.js'
import {
  CAPABILITIES,
  providerLabel,
  type Capabilities,
  type GatheredOffers,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
  type ProviderFailure,
  type SizeOffer,
} from './providers.js'
import { compareVersions, parseRange } from './versions.js'

/** DigitalOcean's raw catalog pages, as its API answers them. */
export interface DigitalOceanPages {
  regions: Array<{ slug: string; name: string; available: boolean }>
  sizes: Array<{
    slug: string
    description?: string
    vcpus: number
    /** MB. */
    memory: number
    /** GB. */
    disk: number
    price_monthly: number
    price_hourly: number
    regions: string[]
    available: boolean
  }>
  images: Array<{
    slug: string | null
    name: string
    distribution: string
    regions?: string[]
  }>
}

/** What DigitalOcean can do for a machine in every region it lists. */
const DIGITALOCEAN_CAPABILITIES: Capabilities = {
  publicIp: true,
  addressPair: true,
  snapshot: true,
}

/**
 * A distribution image's platform from its slug, `<distro>-<parts>-x64`:
 * `ubuntu-24-04-x64` is ubuntu 24.04, `centos-stream-9-x64` centos-stream 9.
 * Another arch, or a slug of another shape, is none.
 */
export function platformOfSlug(
  slug: string,
): { os: string; version: string; arch: 'x64'; lts?: true } | undefined {
  const match = /^([a-z]+(?:-[a-z]+)*)-([0-9]+(?:-[0-9]+)*)-x64$/.exec(slug)
  if (match == null) return undefined
  const os = match[1]!
  const parts = match[2]!.split('-')
  const version = parts.join('.')
  return {
    os,
    version,
    arch: 'x64',
    ...(isLts(os, version) ? { lts: true } : {}),
  }
}

/** Ubuntu's long-term releases: an even year's `.04`. */
export function isLts(os: string, version: string): boolean {
  const [year, month] = version.split('.').map(Number)
  return os === 'ubuntu' && year != null && year % 2 === 0 && month === 4
}

/**
 * A DigitalOcean size slug's CPU class: `s-…-amd` premium-amd, `s-…-intel`
 * premium-intel, other `s-…` regular, `c-…`/`c2-…` cpu-optimized
 * (cpu-optimized-intel with `-intel`), `g-…`/`gd-…` general-purpose,
 * `m-…`/`m3-…`/`m6-…` memory-optimized, `so-…`/`so1_5-…` storage-optimized,
 * `gpu-…` gpu, anything else other.
 */
export function cpuClassOf(slug: string): TestMachineCpuClass {
  const prefix = slug.split('-', 1)[0]!
  const intel = slug.endsWith('-intel')
  switch (prefix) {
    case 's':
      return slug.endsWith('-amd')
        ? 'premium-amd'
        : intel
          ? 'premium-intel'
          : 'regular'
    case 'c':
    case 'c2':
      return intel ? 'cpu-optimized-intel' : 'cpu-optimized'
    case 'g':
    case 'gd':
      return 'general-purpose'
    case 'm':
    case 'm3':
    case 'm6':
      return 'memory-optimized'
    case 'so':
    case 'so1_5':
      return 'storage-optimized'
    case 'gpu':
      return 'gpu'
    default:
      return 'other'
  }
}

/** The 400 sentence for a CPU class that is not one of `CPU_CLASSES`. */
export const CPU_CLASS_REFUSAL = `cpuClass is one of ${CPU_CLASSES.join(', ')}`

/** A request's `cpuClass`, checked: one of `CPU_CLASSES`, else 400 listing them. */
export function cpuClassFrom(value: unknown): TestMachineCpuClass {
  if (
    typeof value !== 'string' ||
    !(CPU_CLASSES as readonly string[]).includes(value)
  )
    throw new Error(CPU_CLASS_REFUSAL)
  return value as TestMachineCpuClass
}

/**
 * DigitalOcean's platforms: one offer per distribution image and region
 * where the region is available and lists the image, with the available
 * sizes offered there, in the API's region order. An image with no slug,
 * another arch or an unparsable slug is skipped and counted.
 */
export function digitalOceanPlatforms(
  pages: DigitalOceanPages,
): PlatformCatalog {
  const regions = pages.regions
    .filter((region) => region.available)
    .map((region) => region.slug)
  const sizes = pages.sizes.filter((size) => size.available)
  const offers: PlatformOffer[] = []
  let skipped = 0
  const images = pages.images.flatMap((image) => {
    const platform = image.slug == null ? undefined : platformOfSlug(image.slug)
    if (platform == null) {
      skipped++
      return []
    }
    return [{ image, platform }]
  })
  for (const region of regions)
    for (const { image, platform } of images) {
      if (image.regions != null && !image.regions.includes(region)) continue
      const here: SizeOffer[] = sizes
        .filter((size) => size.regions.includes(region))
        .map((size) => ({
          slug: size.slug,
          cores: size.vcpus,
          memoryGb: size.memory / 1024,
          diskGb: size.disk,
          priceHourly: size.price_hourly,
          cpuClass: cpuClassOf(size.slug),
        }))
      if (here.length === 0) continue
      offers.push({
        ...platform,
        image: image.slug!,
        region,
        sizes: here,
        capabilities: { ...DIGITALOCEAN_CAPABILITIES },
        reach: 'inbound',
      })
    }
  return { offers, skipped }
}

/** A region slug, as DigitalOcean's (`sfo3`) and the fixture provider's (`fixture-a`) read. */
export const REGION_SLUG = /^[a-z][a-z0-9-]{0,39}$/

/** The 400 sentence for a region that is not a slug. */
export const REGION_REFUSAL = 'region is a region slug, as sfo3'

/** A request's `region`, checked: a slug, else 400 `region is a region slug, as sfo3`. */
export function regionOf(value: unknown): string {
  if (typeof value !== 'string' || !REGION_SLUG.test(value))
    throw new Error(REGION_REFUSAL)
  return value
}

/** What a test-machine request asks for, as resolution reads it. */
export interface PlatformRequest {
  os: string
  /** A version range; `*` when none is given. */
  version: string
  arch?: string
  lts?: boolean
  minCores?: number
  minMemoryGb?: number
  minDiskGb?: number
  publicIp?: boolean
  addressPair?: boolean
  snapshot?: boolean
  /** Only this region's offers count; none there is 422 `No region <region> offers <os>@<range>`. */
  region?: string
  /** Only sizes of this CPU class count; none meeting the minimums is 422 `No <class> size has …`. */
  cpuClass?: TestMachineCpuClass
}

/** A request no offer satisfies: 422, with the reason that cut the last candidate. */
export class NoPlatform extends Error {}

/**
 * A further test an offer must pass, after the capability flags: the
 * address pool's, which keeps the offers whose account and region have a
 * free pair. `refusal` is the 422 sentence when none is left, given the
 * platform (`ubuntu 24.04`).
 */
export interface OfferFilter {
  holds(provider: MachineProvider, offer: PlatformOffer): boolean
  refusal(platform: string): string
}

/** The platform a request resolved to: the offer, the provider and the size. */
export interface Resolved {
  provider: MachineProvider
  offer: PlatformOffer
  size: SizeOffer
  answer: TestMachineResolution
}

/** The minimums a request asks, as a class refusal names them: `4 cores, 8 GB of memory`. */
const minimumsText = (request: PlatformRequest): string =>
  (
    [
      [request.minCores, 'cores'],
      [request.minMemoryGb, 'GB of memory'],
      [request.minDiskGb, 'GB of disk'],
    ] as const
  )
    .flatMap(([minimum, unit]) =>
      minimum == null ? [] : [`${minimum} ${unit}`],
    )
    .join(', ')

/** `<os>@<range>`, as the request reads. */
const requestText = (request: PlatformRequest): string =>
  `${request.os}@${request.version}`

/**
 * Resolves a request over the providers that answered, in the provider
 * order: the platforms whose os and arch match (x64 by default), whose
 * version is in range and, for `lts`, is LTS; with `region`, only their
 * offers in that region; the newest version left, so a region resolves to
 * its own newest; among its offers whose region has every capability the
 * request sets, the cheapest size meeting the minimums (of `cpuClass`,
 * when the request gives one), ties going to the
 * `regions` order, then the provider order, then the provider's own region
 * order. `accept`, when given, narrows the offers after the capability
 * flags.
 */
export function resolve(
  request: PlatformRequest,
  gathered: Pick<GatheredOffers, 'answered'>,
  regions: string[] = [],
  accept?: OfferFilter,
): Resolved {
  const range = parseRange(request.version)
  const arch = request.arch ?? 'x64'
  let candidates = gathered.answered.flatMap(({ provider, catalog }, rank) =>
    catalog.offers
      .map((offer, index) => ({ provider, offer, rank, index }))
      .filter(
        ({ offer }) =>
          offer.os === request.os &&
          offer.arch === arch &&
          range.holds(offer.version) &&
          (request.lts !== true || offer.lts === true),
      ),
  )
  if (candidates.length === 0)
    throw new NoPlatform(
      `No platform satisfies ${requestText(request)}${request.lts === true ? ' (LTS)' : ''}${arch === 'x64' ? '' : ` on ${arch}`}`,
    )
  const region = request.region
  if (region != null) {
    candidates = candidates.filter(({ offer }) => offer.region === region)
    if (candidates.length === 0)
      throw new NoPlatform(`No region ${region} offers ${requestText(request)}`)
  }
  const newest = candidates.reduce((best, entry) =>
    compareVersions(entry.offer.version, best.offer.version) > 0 ? entry : best,
  ).offer.version
  let offers = candidates.filter(
    ({ offer }) => compareVersions(offer.version, newest) === 0,
  )
  const named = `${request.os} ${offers[0]!.offer.version}`
  for (const flag of CAPABILITIES) {
    if (request[flag] !== true) continue
    offers = offers.filter(({ offer }) => offer.capabilities[flag])
    if (offers.length === 0)
      throw new NoPlatform(`No region offers ${flag} for ${named}`)
  }
  if (accept != null) {
    offers = offers.filter(({ provider, offer }) =>
      accept.holds(provider, offer),
    )
    if (offers.length === 0) throw new NoPlatform(accept.refusal(named))
  }
  let sizes = offers.flatMap((entry) =>
    entry.offer.sizes.map((size) => ({ ...entry, size })),
  )
  const minimums: Array<[keyof SizeOffer, number | undefined, string]> = [
    ['cores', request.minCores, 'cores'],
    ['memoryGb', request.minMemoryGb, 'GB of memory'],
    ['diskGb', request.minDiskGb, 'GB of disk'],
  ]
  const cpuClass = request.cpuClass
  if (cpuClass != null) {
    sizes = sizes.filter(({ size }) => size.cpuClass === cpuClass)
    const asked = minimums.filter(([, minimum]) => minimum != null)
    if (sizes.length === 0 && asked.length === 0)
      throw new NoPlatform(
        `No ${cpuClass} size for ${named}${region == null ? '' : ` in ${region}`}`,
      )
  }
  for (const [field, minimum, unit] of minimums) {
    if (minimum == null) continue
    sizes = sizes.filter(({ size }) => (size[field] as number) >= minimum)
    if (sizes.length === 0)
      throw new NoPlatform(
        cpuClass == null
          ? `No size has ${minimum} ${unit} for ${named}`
          : `No ${cpuClass} size has ${minimumsText(request)} for ${named}${region == null ? '' : ` in ${region}`}`,
      )
  }
  const preference = (region: string): number => {
    const index = regions.indexOf(region)
    return index === -1 ? regions.length : index
  }
  sizes.sort(
    (a, b) =>
      a.size.priceHourly - b.size.priceHourly ||
      preference(a.offer.region) - preference(b.offer.region) ||
      a.rank - b.rank ||
      a.index - b.index,
  )
  const { provider, offer, size } = sizes[0]!
  return {
    provider,
    offer,
    size,
    answer: {
      version: offer.version,
      provider: providerLabel(provider),
      region: offer.region,
      size: size.slug,
      cpuClass: size.cpuClass,
      cores: size.cores,
      memoryGb: size.memoryGb,
      diskGb: size.diskGb,
      priceHourly: size.priceHourly,
      capabilities: { ...offer.capabilities },
    },
  }
}

/**
 * Every platform the answering providers offer, once each: its
 * capabilities are the union over its regions, its providers the labels
 * that offer it. With `region`, only the offers in that region count;
 * with `cpuClass`, only the offers with a size of that class, and only
 * those sizes. Sorted by os, then newest version first.
 */
export function listPlatforms(
  gathered: Pick<GatheredOffers, 'answered'>,
  region?: string,
  cpuClass?: TestMachineCpuClass,
): TestMachinePlatform[] {
  const out = new Map<string, TestMachinePlatform>()
  for (const { provider, catalog } of gathered.answered)
    for (const offer of catalog.offers) {
      if (region != null && offer.region !== region) continue
      const sizes =
        cpuClass == null
          ? offer.sizes
          : offer.sizes.filter((size) => size.cpuClass === cpuClass)
      if (cpuClass != null && sizes.length === 0) continue
      const key = `${offer.os}\n${offer.version}\n${offer.arch}`
      let platform = out.get(key)
      if (platform == null) {
        platform = {
          os: offer.os,
          version: offer.version,
          arch: offer.arch,
          ...(offer.lts == null ? {} : { lts: offer.lts }),
          capabilities: {
            publicIp: false,
            addressPair: false,
            snapshot: false,
          },
          providers: [],
          cpuClasses: [],
        }
        out.set(key, platform)
      }
      for (const size of sizes)
        if (!platform.cpuClasses.includes(size.cpuClass))
          platform.cpuClasses.push(size.cpuClass)
      const capabilities: TestMachineCapabilities = platform.capabilities
      for (const flag of CAPABILITIES)
        capabilities[flag] = capabilities[flag] || offer.capabilities[flag]
      const label = providerLabel(provider)
      if (!platform.providers.includes(label)) platform.providers.push(label)
    }
  for (const platform of out.values())
    platform.cpuClasses.sort(
      (a, b) => CPU_CLASSES.indexOf(a) - CPU_CLASSES.indexOf(b),
    )
  return [...out.values()].sort(
    (a, b) =>
      a.os.localeCompare(b.os) ||
      compareVersions(b.version, a.version) ||
      a.arch.localeCompare(b.arch),
  )
}

/** The 502 sentence when no asked provider answered. */
export function noneAnswered(failed: ProviderFailure[]): string {
  const first = failed[0]!
  return `No test-machine provider answered: ${providerLabel({ name: first.provider, ...(first.account == null ? {} : { account: first.account }) })}: ${first.reason}`
}

/** What `snapshotOffers` reads of a snapshot: its platform, regions and provider id. */
export interface SnapshotPlatform {
  os: string
  version: string
  arch: string
  /** The regions DigitalOcean keeps the snapshot in. */
  regions: string[]
  /** The provider's id for the snapshot, the image a machine is made from. */
  image: string
}

/**
 * A snapshot's platform offered in each of its regions the account's
 * catalog lists, in the snapshot's region order: that region's sizes,
 * capabilities and reach (from the catalog's first offer there), the
 * snapshot's provider id as the image, and `lts` as the catalog sets it.
 * It needs no base image of the platform in the catalog. A region the
 * catalog lacks is left out.
 */
export function snapshotOffers(
  catalog: PlatformCatalog,
  snapshot: SnapshotPlatform,
): PlatformOffer[] {
  return snapshot.regions.flatMap((region) => {
    const here = catalog.offers.find((offer) => offer.region === region)
    if (here == null) return []
    return [
      {
        os: snapshot.os,
        version: snapshot.version,
        arch: snapshot.arch,
        ...(isLts(snapshot.os, snapshot.version) ? { lts: true } : {}),
        image: snapshot.image,
        region,
        sizes: here.sizes.map((size) => ({ ...size })),
        capabilities: { ...here.capabilities },
        reach: here.reach,
      },
    ]
  })
}
