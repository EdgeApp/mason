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
 * A request that tester pools fit, every one of them full: 503, naming
 * each. The same request may be sent again once a place frees.
 */
export class PoolsFull extends Error {
  constructor(reasons: string[]) {
    super(`No room for this test machine: ${reasons.join(', ')}`)
  }
}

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
 * Resolves a request over the offers of the providers that answered: the
 * platforms whose os and arch match (x64 by default), whose version is in
 * range and, for `lts`, is LTS; with `region`, only their offers in that
 * region; the newest version with an offer whose region has every
 * capability the request sets and a size that meets the minimums (of
 * `cpuClass`, when the request gives one); that version's cheapest such
 * size. When no version has one, the newest's reason is the refusal. Equal prices go to the fewer cores, the less memory, the smaller
 * disk, then the `regions` order, the pools' listed order, and the
 * provider's own order. `accept`, when given, narrows the offers after the
 * capability flags. With `full` (the pools at their maximum, each with it),
 * those pools and the ones whose host has no room are passed over, for an
 * older version in range too, and when nothing else fits it is `PoolsFull`;
 * without it, how full they are
 * does not matter.
 */
export function resolve(
  request: PlatformRequest,
  gathered: Pick<GatheredOffers, 'answered'> &
    Partial<Pick<GatheredOffers, 'pools'>>,
  regions: string[] = [],
  accept?: OfferFilter,
  full?: ReadonlyMap<string, PoolLimit>,
): Resolved {
  const pools = gathered.pools ?? []
  let versions: Candidate[][]
  try {
    versions = fitting(request, gathered, accept)
  } catch (error) {
    // The fixture provider alone has no pools to name.
    if (error instanceof NoPlatform && pools.length > 0)
      throw new NoPlatform(`${error.message} in the tester pools`)
    throw error
  }
  const listed = (order: string[], name: string): number => {
    const index = order.indexOf(name)
    return index === -1 ? order.length : index
  }
  // The fixture provider's offers, of no pool, come before the pools'.
  const poolRank = (pool: string | undefined): number =>
    pool == null ? -1 : listed(pools, pool)
  const cheapest = (a: Candidate, b: Candidate): number =>
    a.size.priceHourly - b.size.priceHourly ||
    a.size.cores - b.size.cores ||
    a.size.memoryGb - b.size.memoryGb ||
    a.size.diskGb - b.size.diskGb ||
    listed(regions, a.offer.region) - listed(regions, b.offer.region) ||
    poolRank(a.offer.pool) - poolRank(b.offer.pool) ||
    a.rank - b.rank ||
    a.index - b.index
  const why = ({ offer }: Candidate): string | undefined => {
    if (full == null || offer.pool == null) return undefined
    const limit = full.get(offer.pool)
    if (typeof limit === 'number')
      return `${offer.pool} is at its ${limit}-machine limit`
    return limit === 'host' || offer.hostFull === true
      ? `${offer.pool}'s host is full`
      : undefined
  }
  const ordered = versions.flatMap((sizes) => sizes.sort(cheapest))
  const chosen = ordered.find((candidate) => why(candidate) == null)
  if (chosen == null)
    throw new PoolsFull([
      ...new Set(ordered.map((candidate) => why(candidate)!)),
    ])
  const { provider, offer, size } = chosen
  return {
    provider,
    offer,
    size,
    answer: {
      version: offer.version,
      provider: providerLabel(provider),
      region: offer.region,
      ...(offer.pool == null ? {} : { pool: offer.pool }),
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

/** Why a pool makes no machine now: it is at this maximum, or its `host` has no room. */
export type PoolLimit = number | 'host'

/** An offer in one of its sizes, with its place in the providers' answers. */
interface Candidate {
  provider: MachineProvider
  offer: PlatformOffer
  size: SizeOffer
  /** The provider's place among those that answered, and the offer's in its catalog. */
  rank: number
  index: number
}

/**
 * Every offer and size that meets a request, full or not, by version, the
 * newest first; when none does, the newest version's `NoPlatform`.
 */
function fitting(
  request: PlatformRequest,
  gathered: Pick<GatheredOffers, 'answered'>,
  accept: OfferFilter | undefined,
): Candidate[][] {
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
  candidates.sort((a, b) => compareVersions(b.offer.version, a.offer.version))
  const versions: Array<Array<Omit<Candidate, 'size'>>> = []
  for (const candidate of candidates) {
    const last = versions.at(-1)
    if (
      last != null &&
      compareVersions(last[0]!.offer.version, candidate.offer.version) === 0
    )
      last.push(candidate)
    else versions.push([candidate])
  }
  let refusal: NoPlatform | undefined
  const fit = versions.flatMap((offers) => {
    try {
      return [fittingSizes(request, offers, accept)]
    } catch (error) {
      if (!(error instanceof NoPlatform)) throw error
      refusal ??= error
      return []
    }
  })
  if (fit.length === 0) throw refusal!
  return fit
}

/** One version's offers and sizes that meet a request; `NoPlatform` when none does. */
function fittingSizes(
  request: PlatformRequest,
  offers: Array<Omit<Candidate, 'size'>>,
  accept: OfferFilter | undefined,
): Candidate[] {
  const region = request.region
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
  return sizes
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
 * catalog lists, in the snapshot's region order, once per pool there: that
 * pool's size, the region's capabilities and reach (from the pool's first
 * offer there), the snapshot's provider id as the image, and `lts` as the
 * catalog sets it. It needs no base image of the platform in the catalog. A
 * region the catalog lacks is left out, and so is a macOS pool for a Linux
 * snapshot and the other way round.
 */
export function snapshotOffers(
  catalog: PlatformCatalog,
  snapshot: SnapshotPlatform,
): PlatformOffer[] {
  const macos = snapshot.os === 'macos'
  return snapshot.regions.flatMap((region) => {
    const pools = new Map<string | undefined, PlatformOffer>()
    for (const offer of catalog.offers)
      if (
        offer.region === region &&
        (offer.os === 'macos') === macos &&
        !pools.has(offer.pool)
      )
        pools.set(offer.pool, offer)
    return [...pools.values()].map((here) => ({
      os: snapshot.os,
      version: snapshot.version,
      arch: snapshot.arch,
      ...(isLts(snapshot.os, snapshot.version) ? { lts: true } : {}),
      image: snapshot.image,
      region,
      sizes: here.sizes.map((size) => ({ ...size })),
      capabilities: { ...here.capabilities },
      reach: here.reach,
      ...(here.pool == null ? {} : { pool: here.pool }),
      ...(here.hostFull == null ? {} : { hostFull: here.hostFull }),
      ...(here.hostRoom == null ? {} : { hostRoom: here.hostRoom }),
    }))
  })
}
