import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { CPU_CLASSES } from '../../shared/api/testMachines.js'
import {
  CPU_CLASS_REFUSAL,
  cpuClassFrom,
  cpuClassOf,
  digitalOceanPlatforms,
  isLts,
  listPlatforms,
  noneAnswered,
  NoPlatform,
  platformOfSlug,
  PoolsFull,
  regionOf,
  REGION_REFUSAL,
  resolve,
  snapshotOffers,
  type DigitalOceanPages,
  type OfferFilter,
  type PlatformRequest,
  type Resolved,
} from './catalog.js'
import type {
  Capabilities,
  MachineProvider,
  PlatformCatalog,
  PlatformOffer,
} from './providers.js'

/** A recorded images page (trimmed): six families, an unslugged and an ARM image. */
const images: DigitalOceanPages['images'] = [
  {
    slug: 'gpu-h100x1-base',
    name: 'NVIDIA AI/ML Ready Image',
    distribution: 'Ubuntu',
    regions: ['nyc1'],
  },
  {
    slug: 'rockylinux-9-x64',
    name: 'Rocky Linux 9 x64',
    distribution: 'Rocky Linux',
    regions: ['nyc1', 'ams3'],
  },
  {
    slug: 'fedora-44-x64',
    name: '44 x64',
    distribution: 'Fedora',
    regions: ['nyc1'],
  },
  {
    slug: 'debian-12-x64',
    name: '12 x64',
    distribution: 'Debian',
    regions: ['nyc1', 'ams3'],
  },
  {
    slug: 'almalinux-9-x64',
    name: 'AlmaLinux 9',
    distribution: 'AlmaLinux',
    regions: ['nyc1'],
  },
  {
    slug: 'centos-stream-9-x64',
    name: '9 Stream x64',
    distribution: 'CentOS',
    regions: ['nyc1'],
  },
  {
    slug: 'ubuntu-22-04-x64',
    name: '22.04 (LTS) x64',
    distribution: 'Ubuntu',
    regions: ['nyc1', 'ams3'],
  },
  {
    slug: 'ubuntu-24-04-x64',
    name: '24.04 (LTS) x64',
    distribution: 'Ubuntu',
    regions: ['nyc1', 'ams3'],
  },
  {
    slug: 'ubuntu-24-10-x64',
    name: '24.10 x64',
    distribution: 'Ubuntu',
    regions: ['nyc1', 'ams3'],
  },
  // Only in ams3: a region without the image offers none.
  {
    slug: 'ubuntu-25-04-x64',
    name: '25.04 x64',
    distribution: 'Ubuntu',
    regions: ['ams3'],
  },
  { slug: null, name: 'Custom', distribution: 'Unknown', regions: ['nyc1'] },
  {
    slug: 'ubuntu-24-04-arm64',
    name: '24.04 arm64',
    distribution: 'Ubuntu',
    regions: ['nyc1'],
  },
]
const size = (
  slug: string,
  vcpus: number,
  memory: number,
  disk: number,
  price: number,
  regions = ['nyc1', 'ams3', 'sfo1'],
  available = true,
): DigitalOceanPages['sizes'][number] => ({
  slug,
  vcpus,
  memory,
  disk,
  price_monthly: price * 672,
  price_hourly: price,
  regions,
  available,
})
const pages: DigitalOceanPages = {
  regions: [
    { slug: 'nyc1', name: 'New York 1', available: true },
    { slug: 'sfo1', name: 'San Francisco 1', available: false },
    { slug: 'ams3', name: 'Amsterdam 3', available: true },
  ],
  sizes: [
    size('s-1vcpu-512mb-10gb', 1, 512, 10, 0.00595),
    size('s-2vcpu-4gb', 2, 4096, 80, 0.03571),
    // Cheaper, and unavailable: never offered.
    size('s-2vcpu-4gb-gone', 2, 4096, 80, 0.001, ['nyc1', 'ams3'], false),
    size('s-4vcpu-8gb', 4, 8192, 160, 0.07143),
    size('s-4vcpu-8gb-big', 4, 8192, 320, 0.09),
  ],
  images,
}

const all: Capabilities = { publicIp: true, addressPair: true, snapshot: true }
const provider = (
  name: string,
  catalog: PlatformCatalog,
  account?: string,
): MachineProvider => ({
  name,
  ...(account == null ? {} : { account }),
  platforms: async (): Promise<PlatformCatalog> => catalog,
  create: async (): Promise<never> => {
    throw new Error('not here')
  },
  get: async () => undefined,
  destroy: async () => undefined,
  priceHourly: async () => 0,
  list: async () => [],
})
const digitalocean = (
  catalog = digitalOceanPlatforms(pages),
): MachineProvider => provider('digitalocean', catalog, 'do')
/** A provider and its catalog, for `resolve`, which reads the answered list. */
const answered = (
  ...entries: Array<[MachineProvider, PlatformCatalog]>
): {
  answered: Array<{ provider: MachineProvider; catalog: PlatformCatalog }>
} => ({
  answered: entries.map(([entry, catalog]) => ({ provider: entry, catalog })),
})
const doCatalog = digitalOceanPlatforms(pages)
const doOnly = answered([digitalocean(doCatalog), doCatalog])
const ask = (
  request: Partial<PlatformRequest> & { os: string },
  from = doOnly,
  regions?: string[],
): Resolved => resolve({ version: '*', ...request }, from, regions)
const refused = (fn: () => unknown, sentence: string): void =>
  assert.throws(fn, (error: Error) => {
    assert(error instanceof NoPlatform)
    assert.equal(error.message, sentence)
    return true
  })

describe('The DigitalOcean platform catalog and resolution', () => {
  it('parses each distribution family from its slug; LTS is Ubuntu’s even .04', () => {
    assert.deepEqual(platformOfSlug('ubuntu-24-04-x64'), {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      lts: true,
    })
    assert.deepEqual(platformOfSlug('debian-12-x64'), {
      os: 'debian',
      version: '12',
      arch: 'x64',
    })
    assert.deepEqual(platformOfSlug('centos-stream-9-x64'), {
      os: 'centos-stream',
      version: '9',
      arch: 'x64',
    })
    assert.equal(platformOfSlug('rockylinux-9-x64')?.os, 'rockylinux')
    assert.equal(platformOfSlug('almalinux-9-x64')?.os, 'almalinux')
    assert.equal(platformOfSlug('fedora-44-x64')?.version, '44')
    assert.equal(platformOfSlug('ubuntu-24-04-arm64'), undefined)
    assert.equal(platformOfSlug('gpu-h100x1-base'), undefined)
    assert(isLts('ubuntu', '22.04'))
    assert(isLts('ubuntu', '24.04'))
    assert(!isLts('ubuntu', '24.10'))
    assert(!isLts('ubuntu', '25.04'))
    assert(!isLts('debian', '12'))
    assert(!isLts('ubuntu', '24'))
  })

  it('offers each image in each available region that has it, with the sizes there, and counts what it skips', () => {
    const { offers, skipped } = doCatalog
    assert.equal(skipped, 3)
    const families = [...new Set(offers.map((offer) => offer.os))].sort()
    assert.deepEqual(families, [
      'almalinux',
      'centos-stream',
      'debian',
      'fedora',
      'rockylinux',
      'ubuntu',
    ])
    assert(offers.every((offer) => offer.region !== 'sfo1'))
    assert(offers.every((offer) => offer.reach === 'inbound'))
    assert(offers.every((offer) => offer.arch === 'x64'))
    assert.deepEqual(
      offers
        .filter((offer) => offer.os === 'ubuntu' && offer.version === '25.04')
        .map((offer) => offer.region),
      ['ams3'],
    )
    const debian = offers.find((offer) => offer.os === 'debian')!
    assert.equal(debian.lts, undefined)
    assert.deepEqual(debian.capabilities, all)
    assert.deepEqual(
      debian.sizes.map((entry) => entry.slug),
      ['s-1vcpu-512mb-10gb', 's-2vcpu-4gb', 's-4vcpu-8gb', 's-4vcpu-8gb-big'],
    )
    assert.deepEqual(debian.sizes[0], {
      slug: 's-1vcpu-512mb-10gb',
      cores: 1,
      memoryGb: 0.5,
      diskGb: 10,
      priceHourly: 0.00595,
      cpuClass: 'regular',
    })
    // A region with no size there offers nothing.
    assert.deepEqual(
      digitalOceanPlatforms({
        ...pages,
        sizes: [size('x', 1, 1024, 10, 1, ['ams3'])],
      })
        .offers.map((offer) => offer.region)
        .filter((region) => region === 'nyc1'),
      [],
    )
    // An image without its region list is offered in every region.
    assert.equal(
      digitalOceanPlatforms({
        ...pages,
        images: [{ slug: 'debian-13-x64', name: '13', distribution: 'Debian' }],
      }).offers.length,
      2,
    )
  })

  it('lists each platform once, its capabilities the union over regions and its providers', () => {
    const fixtureCatalog: PlatformCatalog = {
      offers: [
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          lts: true,
          image: 'vm-a',
          region: 'fixture',
          sizes: [
            {
              slug: 'vm-a',
              cores: 2,
              memoryGb: 4,
              diskGb: 40,
              priceHourly: 0,
              cpuClass: 'regular',
            },
          ],
          capabilities: { publicIp: false, addressPair: true, snapshot: false },
          reach: 'inbound',
          entry: 'vm-a',
        },
      ],
      skipped: 0,
    }
    const fixture = provider('fixture', fixtureCatalog)
    const both = listPlatforms(
      answered([fixture, fixtureCatalog], [digitalocean(doCatalog), doCatalog]),
    )
    assert.deepEqual(
      both.map((platform) => `${platform.os} ${platform.version}`),
      [
        'almalinux 9',
        'centos-stream 9',
        'debian 12',
        'fedora 44',
        'rockylinux 9',
        'ubuntu 25.04',
        'ubuntu 24.10',
        'ubuntu 24.04',
        'ubuntu 22.04',
      ],
    )
    assert.deepEqual(
      both.find((platform) => platform.version === '24.04'),
      {
        os: 'ubuntu',
        version: '24.04',
        arch: 'x64',
        lts: true,
        capabilities: all,
        providers: ['fixture', 'digitalocean do'],
        cpuClasses: ['regular'],
      },
    )
    assert.equal(
      both.find((platform) => platform.os === 'debian')!.lts,
      undefined,
    )
  })

  it('resolves the newest version in range, LTS when asked, and the cheapest size meeting the minimums', () => {
    const newest = ask({ os: 'ubuntu', version: '>=24.04 <26' })
    assert.equal(newest.answer.version, '25.04')
    assert.equal(newest.answer.region, 'ams3')
    assert.equal(newest.answer.size, 's-1vcpu-512mb-10gb')
    assert.equal(newest.provider.account, 'do')
    assert.equal(newest.offer.image, 'ubuntu-25-04-x64')
    const lts = ask({ os: 'ubuntu', version: '>=24.04 <26', lts: true })
    assert.equal(lts.answer.version, '24.04')
    const sized = ask({
      os: 'ubuntu',
      version: '^24',
      lts: true,
      minCores: 2,
      minMemoryGb: 4,
    })
    // The unavailable cheaper size is never offered.
    assert.deepEqual(sized.answer, {
      version: '24.04',
      provider: 'digitalocean do',
      region: 'nyc1',
      size: 's-2vcpu-4gb',
      cpuClass: 'regular',
      cores: 2,
      memoryGb: 4,
      diskGb: 80,
      priceHourly: 0.03571,
      capabilities: all,
    })
    assert.equal(
      ask({ os: 'debian', minDiskGb: 200 }).answer.size,
      's-4vcpu-8gb-big',
    )
    assert.equal(
      ask({ os: 'debian', minMemoryGb: 8 }).answer.size,
      's-4vcpu-8gb',
    )
  })

  it('breaks price ties by the regions setting, then the provider order, then the provider’s region order', () => {
    assert.equal(ask({ os: 'debian' }).answer.region, 'nyc1')
    assert.equal(ask({ os: 'debian' }, doOnly, ['ams3']).answer.region, 'ams3')
    assert.equal(
      ask({ os: 'debian' }, doOnly, ['lon1', 'nyc1']).answer.region,
      'nyc1',
    )
    const second = digitalOceanPlatforms({
      ...pages,
      regions: [{ slug: 'fra1', name: 'Frankfurt 1', available: true }],
      sizes: [size('s-1vcpu-512mb-10gb', 1, 512, 10, 0.00595, ['fra1'])],
      images: [{ slug: 'debian-12-x64', name: '12', distribution: 'Debian' }],
    })
    const two = answered(
      [provider('digitalocean', second, 'two'), second],
      [digitalocean(doCatalog), doCatalog],
    )
    assert.equal(ask({ os: 'debian' }, two).answer.provider, 'digitalocean two')
    assert.equal(ask({ os: 'debian' }, two, ['ams3']).answer.region, 'ams3')
  })

  it('U7 takes the cheapest pool, then the smaller, then the regions setting, then the pools’ order; a full one is passed over', () => {
    const entry = (
      pool: string,
      size: [cores: number, memoryGb: number, diskGb: number, price: number],
      extra: Partial<PlatformOffer> = {},
    ): PlatformOffer => ({
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      image: 'i',
      region: 'nyc1',
      sizes: [
        {
          slug: `s-${size.join('-')}`,
          cores: size[0],
          memoryGb: size[1],
          diskGb: size[2],
          priceHourly: size[3],
          cpuClass: 'regular',
        },
      ],
      capabilities: all,
      reach: 'inbound',
      pool,
      ...extra,
    })
    const pick = (
      offers: PlatformOffer[],
      options: {
        request?: Partial<PlatformRequest>
        pools?: string[]
        regions?: string[]
        full?: Map<string, number>
      } = {},
    ): string | undefined => {
      const catalog = { offers, skipped: 0 }
      return resolve(
        { os: 'ubuntu', version: '*', ...options.request },
        {
          ...answered([digitalocean(catalog), catalog]),
          pools: options.pools ?? offers.map((offer) => offer.pool!),
        },
        options.regions ?? [],
        undefined,
        options.full,
      ).answer.pool
    }
    const paid = entry('paid', [1, 1, 10, 0.01])
    // A larger free pool before a smaller paid one.
    assert.equal(pick([paid, entry('free', [4, 18, 40, 0])]), 'free')
    // Equal prices: fewer cores, less memory, the smaller disk.
    assert.equal(
      pick([entry('a', [4, 4, 40, 0]), entry('b', [2, 8, 80, 0])]),
      'b',
    )
    assert.equal(
      pick([entry('a', [2, 8, 40, 0]), entry('b', [2, 4, 80, 0])]),
      'b',
    )
    assert.equal(
      pick([entry('a', [2, 4, 80, 0]), entry('b', [2, 4, 40, 0])]),
      'b',
    )
    // Equal sizes: the regions setting, then the pools' listed order.
    const twins = [
      entry('a', [2, 4, 40, 0]),
      entry('b', [2, 4, 40, 0], { region: 'ams3' }),
    ]
    assert.equal(pick(twins), 'a')
    assert.equal(pick(twins, { pools: ['b', 'a'] }), 'b')
    assert.equal(pick(twins, { regions: ['ams3'] }), 'b')
    assert.equal(pick(twins, { request: { region: 'ams3' } }), 'b')

    // A full pool is passed over for the next price.
    const three = [
      paid,
      entry('middle', [4, 8, 80, 0.05]),
      entry('host', [4, 18, 40, 0], { hostFull: true }),
    ]
    const full = new Map<string, number>()
    assert.equal(pick(three, { full }), 'paid')
    full.set('paid', 2)
    assert.equal(pick(three, { full }), 'middle')
    // With no map, how full they are does not matter.
    assert.equal(pick(three), 'host')
    full.set('middle', 3)
    assert.throws(
      () => pick(three, { full }),
      (error: unknown) =>
        error instanceof PoolsFull &&
        error.message ===
          "No room for this test machine: host's host is full, paid is at its 2-machine limit, middle is at its 3-machine limit",
    )
    // Only the pools that fit are named.
    assert.throws(() => pick(three, { full, request: { minMemoryGb: 9 } }), {
      message: "No room for this test machine: host's host is full",
    })
    // What fits no pool, full or not, is refused for good.
    assert.throws(
      () => pick(three, { full, request: { minCores: 32 } }),
      (error: unknown) =>
        error instanceof NoPlatform &&
        error.message ===
          'No size has 32 cores for ubuntu 24.04 in the tester pools',
    )

    // An older version in range serves when the newest cannot: its pools
    // are full, or too small.
    const versions = [
      entry('new', [2, 4, 40, 0.02], { version: '24.10' }),
      entry('old', [8, 16, 80, 0]),
    ]
    const version = (
      request: Partial<PlatformRequest>,
      over?: Map<string, number>,
    ): string | undefined => pick(versions, { request, full: over })
    assert.equal(version({}), 'new')
    assert.equal(version({ minCores: 8 }), 'old')
    assert.equal(version({}, new Map([['new', 1]])), 'old')
    assert.throws(
      () =>
        version(
          {},
          new Map([
            ['new', 1],
            ['old', 2],
          ]),
        ),
      {
        message:
          'No room for this test machine: new is at its 1-machine limit, old is at its 2-machine limit',
      },
    )
    assert.throws(() => version({ minCores: 16 }), {
      message: 'No size has 16 cores for ubuntu 24.10 in the tester pools',
    })
  })

  it('with a region, resolves among that region’s offers alone, its own newest version first', () => {
    // 25.04 is only in ams3: nyc1's newest is 24.10.
    assert.equal(ask({ os: 'ubuntu' }).answer.version, '25.04')
    const nyc1 = ask({ os: 'ubuntu', region: 'nyc1' })
    assert.equal(nyc1.answer.version, '24.10')
    assert.equal(nyc1.answer.region, 'nyc1')
    const ams3 = ask({ os: 'ubuntu', region: 'ams3' })
    assert.deepEqual(
      [ams3.answer.version, ams3.answer.region],
      ['25.04', 'ams3'],
    )
    // The region wins over the regions setting's preference.
    assert.equal(
      ask({ os: 'debian', region: 'nyc1' }, doOnly, ['ams3']).answer.region,
      'nyc1',
    )
    // Without one, the price ties and the preference are unchanged.
    assert.equal(ask({ os: 'debian' }, doOnly, ['ams3']).answer.region, 'ams3')
    // The minimums and flags still apply inside the region.
    assert.equal(
      ask({ os: 'debian', region: 'ams3', minCores: 4 }).answer.size,
      's-4vcpu-8gb',
    )
    // A region with no offer of the request, or none at all, is refused.
    refused(
      () => ask({ os: 'fedora', version: '44', region: 'ams3' }),
      'No region ams3 offers fedora@44',
    )
    refused(
      () => ask({ os: 'debian', region: 'sfo1' }),
      'No region sfo1 offers debian@*',
    )
    // A request nothing satisfies anywhere names the platform first.
    refused(
      () => ask({ os: 'debian', version: '>=99', region: 'ams3' }),
      'No platform satisfies debian@>=99',
    )
  })

  it('with a region, lists only the platforms offered there', () => {
    const names = (region?: string): string[] =>
      listPlatforms(doOnly, region).map(
        (platform) => `${platform.os} ${platform.version}`,
      )
    assert.deepEqual(names('ams3'), [
      'debian 12',
      'rockylinux 9',
      'ubuntu 25.04',
      'ubuntu 24.10',
      'ubuntu 24.04',
      'ubuntu 22.04',
    ])
    assert.equal(names('nyc1').includes('ubuntu 25.04'), false)
    assert.equal(names('nyc1').includes('fedora 44'), true)
    assert.deepEqual(names('sfo1'), [])
    assert.equal(names().length, names('nyc1').length + 1)
  })

  it('names each DigitalOcean size slug’s CPU class', () => {
    const cases: Array<[string, string]> = [
      ['s-1vcpu-1gb', 'regular'],
      ['s-4vcpu-8gb', 'regular'],
      ['s-4vcpu-8gb-240gb-intel', 'premium-intel'],
      ['s-4vcpu-8gb-intel', 'premium-intel'],
      ['s-4vcpu-8gb-amd', 'premium-amd'],
      ['c-4', 'cpu-optimized'],
      ['c2-4vcpu-8gb', 'cpu-optimized'],
      ['c-4-intel', 'cpu-optimized-intel'],
      ['c2-4vcpu-8gb-intel', 'cpu-optimized-intel'],
      ['g-2vcpu-8gb', 'general-purpose'],
      ['gd-2vcpu-8gb', 'general-purpose'],
      ['m-2vcpu-16gb', 'memory-optimized'],
      ['m3-2vcpu-16gb', 'memory-optimized'],
      ['m6-2vcpu-16gb', 'memory-optimized'],
      ['so-2vcpu-16gb', 'storage-optimized'],
      ['so1_5-2vcpu-16gb', 'storage-optimized'],
      ['gpu-h100x1-80gb', 'gpu'],
      ['512mb', 'other'],
      ['vm-a', 'other'],
      ['', 'other'],
    ]
    for (const [slug, cpuClass] of cases)
      assert.equal(cpuClassOf(slug), cpuClass, slug)
    // Every class but other is named by some slug above.
    assert.deepEqual(
      [...new Set(cases.map(([, cpuClass]) => cpuClass))].sort(),
      [...CPU_CLASSES].sort(),
    )
    // The catalog carries each size's class.
    const classed = digitalOceanPlatforms({
      ...pages,
      sizes: [size('s-4vcpu-8gb-amd', 4, 8192, 160, 0.08)],
    })
    assert.equal(classed.offers[0]!.sizes[0]!.cpuClass, 'premium-amd')
  })

  it('reads a CPU class as one of the classes, else refuses it listing them', () => {
    for (const cpuClass of CPU_CLASSES)
      assert.equal(cpuClassFrom(cpuClass), cpuClass)
    for (const value of ['fast', 'Regular', '', 7, null])
      assert.throws(
        () => cpuClassFrom(value),
        (error: Error) =>
          error.message === CPU_CLASS_REFUSAL &&
          error.message ===
            'cpuClass is one of regular, premium-amd, premium-intel, cpu-optimized, cpu-optimized-intel, general-purpose, memory-optimized, storage-optimized, gpu, other',
      )
  })

  it('with a CPU class, resolves to the cheapest size of that class meeting the minimums', () => {
    const classPages: DigitalOceanPages = {
      ...pages,
      sizes: [
        size('s-2vcpu-4gb', 2, 4096, 80, 0.03571),
        size('s-4vcpu-8gb', 4, 8192, 160, 0.07143),
        size('s-2vcpu-4gb-amd', 2, 4096, 80, 0.04167),
        size('s-4vcpu-8gb-amd', 4, 8192, 160, 0.08333),
        size('s-8vcpu-16gb-amd', 8, 16384, 320, 0.16667),
        size('s-4vcpu-8gb-intel', 4, 8192, 160, 0.08333, ['ams3']),
      ],
    }
    const classCatalog = digitalOceanPlatforms(classPages)
    const from = answered([digitalocean(classCatalog), classCatalog])
    const pick = (request: Partial<PlatformRequest>): Resolved =>
      ask({ os: 'debian', ...request }, from)
    // Without a class the pick is unchanged: the cheapest of any class.
    assert.deepEqual(
      [pick({}).answer.size, pick({}).answer.cpuClass],
      ['s-2vcpu-4gb', 'regular'],
    )
    // The class's cheapest wins over a cheaper size of another class.
    const amd = pick({ cpuClass: 'premium-amd' })
    assert.deepEqual(
      [amd.answer.size, amd.answer.cpuClass, amd.size.cpuClass],
      ['s-2vcpu-4gb-amd', 'premium-amd', 'premium-amd'],
    )
    // The minimums apply within the class: the old runner's choice.
    assert.equal(
      pick({ cpuClass: 'premium-amd', minCores: 4, minMemoryGb: 8 }).answer
        .size,
      's-4vcpu-8gb-amd',
    )
    assert.equal(
      pick({ cpuClass: 'regular', minCores: 4 }).answer.size,
      's-4vcpu-8gb',
    )
    // A class offered only in another region: the region narrows first.
    assert.equal(pick({ cpuClass: 'premium-intel' }).answer.region, 'ams3')
    refused(
      () => pick({ cpuClass: 'premium-intel', region: 'nyc1' }),
      'No premium-intel size for debian 12 in nyc1',
    )
    // None of the class, or none meeting the minimums, is refused naming it.
    refused(
      () => pick({ cpuClass: 'cpu-optimized' }),
      'No cpu-optimized size for debian 12',
    )
    refused(
      () => pick({ cpuClass: 'premium-amd', minCores: 16, minMemoryGb: 8 }),
      'No premium-amd size has 16 cores, 8 GB of memory for debian 12',
    )
    refused(
      () => pick({ cpuClass: 'premium-amd', minDiskGb: 999, region: 'ams3' }),
      'No premium-amd size has 999 GB of disk for debian 12 in ams3',
    )
    refused(
      () => pick({ cpuClass: 'cpu-optimized', minCores: 2 }),
      'No cpu-optimized size has 2 cores for debian 12',
    )
    // Without a class the minimums' sentence is unchanged.
    refused(() => pick({ minCores: 16 }), 'No size has 16 cores for debian 12')
    // The listing names the classes each platform is offered in.
    const debian = listPlatforms(from).find(
      (platform) => platform.os === 'debian',
    )!
    assert.deepEqual(debian.cpuClasses, [
      'regular',
      'premium-amd',
      'premium-intel',
    ])
  })

  it('reads a region as a slug, else refuses it', () => {
    assert.equal(regionOf('sfo3'), 'sfo3')
    assert.equal(regionOf('fixture-a'), 'fixture-a')
    for (const value of ['', 'SFO3', '3sfo', 'sfo 3', 'a'.repeat(41), 7, null])
      assert.throws(
        () => regionOf(value),
        (error: Error) =>
          error.message === 'region is a region slug, as sfo3' &&
          error.message === REGION_REFUSAL,
      )
  })

  it('keeps only regions with every capability the request sets', () => {
    const marked: PlatformCatalog = {
      offers: doCatalog.offers.map(
        (offer): PlatformOffer =>
          offer.region === 'nyc1'
            ? { ...offer, capabilities: { ...all, addressPair: false } }
            : offer,
      ),
      skipped: 0,
    }
    const from = answered([digitalocean(marked), marked])
    assert.equal(ask({ os: 'debian' }, from).answer.region, 'nyc1')
    const paired = ask({ os: 'debian', addressPair: true }, from)
    assert.equal(paired.answer.region, 'ams3')
    assert.equal(paired.answer.capabilities.addressPair, true)
    assert.equal(
      ask({ os: 'debian', publicIp: true, snapshot: true }, from).answer.region,
      'nyc1',
    )
    const none: PlatformCatalog = {
      offers: doCatalog.offers.map((offer) => ({
        ...offer,
        capabilities: { ...all, snapshot: false },
      })),
      skipped: 0,
    }
    refused(
      () =>
        ask(
          { os: 'debian', snapshot: true },
          answered([digitalocean(none), none]),
        ),
      'No region offers snapshot for debian 12',
    )
  })

  it('refuses with the reason that cut the last candidate', () => {
    refused(
      () => ask({ os: 'debian', version: '>=99' }),
      'No platform satisfies debian@>=99',
    )
    refused(() => ask({ os: 'windows' }), 'No platform satisfies windows@*')
    refused(
      () => ask({ os: 'debian', version: '12', lts: true }),
      'No platform satisfies debian@12 (LTS)',
    )
    refused(
      () => ask({ os: 'ubuntu', arch: 'arm64' }),
      'No platform satisfies ubuntu@* on arm64',
    )
    refused(
      () => ask({ os: 'ubuntu', version: '24.04', minCores: 64 }),
      'No size has 64 cores for ubuntu 24.04',
    )
    refused(
      () => ask({ os: 'ubuntu', version: '24.04', minMemoryGb: 128 }),
      'No size has 128 GB of memory for ubuntu 24.04',
    )
    refused(
      () => ask({ os: 'ubuntu', version: '24.04', minDiskGb: 500 }),
      'No size has 500 GB of disk for ubuntu 24.04',
    )
    refused(
      () => ask({ os: 'ubuntu' }, answered()),
      'No platform satisfies ubuntu@*',
    )
    assert.throws(
      () => ask({ os: 'ubuntu', version: 'latest' }),
      /Version range latest is invalid/,
    )
  })

  it('narrows the offers by an accept filter after the capability flags, and refuses with its sentence', () => {
    // ams3 is dearer than nyc1 for every size, and only ams3 has a free pair.
    const dearer: PlatformCatalog = {
      offers: doCatalog.offers.map(
        (offer): PlatformOffer =>
          offer.region === 'ams3'
            ? {
                ...offer,
                sizes: offer.sizes.map((entry) => ({
                  ...entry,
                  priceHourly: entry.priceHourly * 2,
                })),
              }
            : offer,
      ),
      skipped: 0,
    }
    const from = answered([digitalocean(dearer), dearer])
    const seen: string[] = []
    const ams3: OfferFilter = {
      holds: (entry, offer): boolean => {
        seen.push(`${entry.account} ${offer.region}`)
        return offer.region === 'ams3'
      },
      refusal: (platform): string =>
        `No free address pair in a region that offers ${platform}`,
    }
    // Without a filter, resolution is what it was: the cheaper region.
    assert.deepEqual(
      resolve({ os: 'debian', version: '*' }, from, [], undefined),
      resolve({ os: 'debian', version: '*' }, from),
    )
    assert.equal(ask({ os: 'debian' }, from).answer.region, 'nyc1')
    const paired = resolve(
      { os: 'debian', version: '*', addressPair: true },
      from,
      [],
      ams3,
    )
    assert.equal(paired.answer.region, 'ams3')
    assert.deepEqual(seen.sort(), ['do ams3', 'do nyc1'])
    // publicIp alone needs no pair: the cheaper region still wins.
    assert.equal(
      ask({ os: 'debian', publicIp: true }, from).answer.region,
      'nyc1',
    )
    // The filter runs after the flags: a flag no region has is its own sentence.
    const noPair: PlatformCatalog = {
      offers: doCatalog.offers.map((offer) => ({
        ...offer,
        capabilities: { ...all, addressPair: false },
      })),
      skipped: 0,
    }
    refused(
      () =>
        resolve(
          { os: 'debian', version: '*', addressPair: true },
          answered([digitalocean(noPair), noPair]),
          [],
          ams3,
        ),
      'No region offers addressPair for debian 12',
    )
    const nowhere: OfferFilter = { ...ams3, holds: (): boolean => false }
    refused(
      () =>
        resolve(
          { os: 'debian', version: '*', addressPair: true },
          from,
          [],
          nowhere,
        ),
      'No free address pair in a region that offers debian 12',
    )
  })

  it('skips a fixture entry without publicIp when the request asks for it', () => {
    const vm: PlatformCatalog = {
      offers: [
        {
          os: 'debian',
          version: '12',
          arch: 'x64',
          image: 'vm',
          region: 'fixture',
          sizes: [
            {
              slug: 'vm',
              cores: 1,
              memoryGb: 1,
              diskGb: 10,
              priceHourly: 0,
              cpuClass: 'regular',
            },
          ],
          capabilities: {
            publicIp: false,
            addressPair: false,
            snapshot: false,
          },
          reach: 'inbound',
          entry: 'vm',
        },
      ],
      skipped: 0,
    }
    const from = answered(
      [provider('fixture', vm), vm],
      [digitalocean(doCatalog), doCatalog],
    )
    assert.equal(ask({ os: 'debian' }, from).answer.provider, 'fixture')
    assert.equal(
      ask({ os: 'debian', publicIp: true }, from).answer.provider,
      'digitalocean do',
    )
  })

  it('U11 offers a snapshot’s platform once per pool in its regions, macOS from macOS pools alone', () => {
    const at = (
      pool: string,
      region: string,
      os = 'ubuntu',
      extra: Partial<PlatformOffer> = {},
    ): PlatformOffer => ({
      os,
      version: '1',
      arch: 'x64',
      image: 'base',
      region,
      sizes: [],
      capabilities: all,
      reach: 'inbound',
      pool,
      ...extra,
    })
    const catalog = {
      skipped: 0,
      offers: [
        at('a', 'nyc1'),
        at('a', 'nyc1', 'debian'),
        at('b', 'nyc1', 'ubuntu', { hostFull: true }),
        at('c', 'ams3'),
        at('mac', 'nyc1', 'macos'),
      ],
    }
    const offered = (os: string): unknown[] =>
      snapshotOffers(catalog, {
        os,
        version: '12',
        arch: 'x64',
        image: 'snap',
        regions: ['sfo1', 'ams3', 'nyc1'],
      }).map((offer) => [offer.pool, offer.region, offer.image, offer.hostFull])
    assert.deepEqual(offered('debian'), [
      ['c', 'ams3', 'snap', undefined],
      ['a', 'nyc1', 'snap', undefined],
      ['b', 'nyc1', 'snap', true],
    ])
    assert.deepEqual(offered('macos'), [['mac', 'nyc1', 'snap', undefined]])
  })

  it('names the first failed provider when none answered', () => {
    assert.equal(
      noneAnswered([
        {
          provider: 'digitalocean',
          account: 'a',
          kind: 'auth',
          reason: 'DigitalOcean GET /regions: 401 no',
        },
        { provider: 'fixture', kind: 'other', reason: 'later' },
      ]),
      'No test-machine provider answered: digitalocean a: DigitalOcean GET /regions: 401 no',
    )
    assert.equal(
      noneAnswered([{ provider: 'fixture', kind: 'other', reason: 'gone' }]),
      'No test-machine provider answered: fixture: gone',
    )
  })

  it('offers a snapshot’s platform in each of its regions the catalog lists, with that region’s sizes and capabilities, and its id as image', () => {
    const marked: PlatformCatalog = {
      offers: doCatalog.offers.map(
        (offer): PlatformOffer =>
          offer.region === 'ams3'
            ? { ...offer, capabilities: { ...all, addressPair: false } }
            : offer,
      ),
      skipped: 0,
    }
    const snapshot = {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      regions: ['ams3', 'sfo1', 'lon1', 'nyc1'],
      image: '7123456',
    }
    const offers = snapshotOffers(marked, snapshot)
    // sfo1 is unavailable and lon1 unknown: left out; the snapshot's order kept.
    assert.deepEqual(
      offers.map((offer) => offer.region),
      ['ams3', 'nyc1'],
    )
    const nyc1 = doCatalog.offers.find((offer) => offer.region === 'nyc1')!
    assert.deepEqual(offers[1], {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      lts: true,
      image: '7123456',
      region: 'nyc1',
      sizes: nyc1.sizes,
      capabilities: all,
      reach: 'inbound',
    })
    assert.equal(offers[0]!.capabilities.addressPair, false)
    // Copies: changing an offer leaves the catalog alone.
    offers[1]!.sizes[0]!.priceHourly = 99
    assert.notEqual(nyc1.sizes[0]!.priceHourly, 99)
    // No base image of the platform is needed, and lts is isLts's.
    const old = snapshotOffers(marked, {
      ...snapshot,
      version: '25.04',
      regions: ['nyc1'],
    })
    assert.equal(old.length, 1)
    assert.equal('lts' in old[0]!, false)
    assert.deepEqual(
      snapshotOffers(marked, { ...snapshot, regions: ['lon1'] }),
      [],
    )
    // resolve reads them as any offers: the disk floor, the capabilities.
    const from = answered([digitalocean(marked), { offers, skipped: 0 }])
    const resolved = ask(
      { os: 'ubuntu', version: '24.04', minDiskGb: 100 },
      from,
    )
    assert.equal(resolved.offer.image, '7123456')
    assert.equal(resolved.size.slug, 's-4vcpu-8gb')
    assert.equal(
      ask({ os: 'ubuntu', version: '24.04', addressPair: true }, from).offer
        .region,
      'nyc1',
    )
  })
})
