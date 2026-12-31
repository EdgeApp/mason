import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { readinessCommand } from './bootstrap.js'
import { resolve } from './catalog.js'
import {
  machineProvider,
  MachineProviders,
  providerLabel,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
  type TesterPool,
} from './providers.js'
import { cloudPool } from '../../test/testerPools.js'

const none = { publicIp: false, addressPair: false, snapshot: false }
const offer = (
  version: string,
  extra: Partial<PlatformOffer> = {},
): PlatformOffer => ({
  os: 'ubuntu',
  version,
  arch: 'x64',
  image: `ubuntu-${version.replace('.', '-')}-x64`,
  region: 'nyc1',
  sizes: [
    {
      slug: 's-1',
      cores: 1,
      memoryGb: 1,
      diskGb: 25,
      priceHourly: 0.01,
      cpuClass: 'regular',
    },
  ],
  capabilities: { publicIp: true, addressPair: true, snapshot: true },
  reach: 'inbound',
  ...extra,
})

/** A cloud provider whose platforms() answers or rejects as the test says. */
class FakeCloud {
  calls: string[] = []
  answer: () => Promise<PlatformCatalog> = async () => ({
    offers: [offer('24.04')],
    skipped: 1,
  })
  constructor(readonly label: string) {}
  async platforms(): Promise<PlatformCatalog> {
    this.calls.push('platforms')
    return await this.answer()
  }
  async create(spec: MachineSpec): Promise<ProviderMachine> {
    this.calls.push(`create ${spec.image}`)
    return { id: '1', name: spec.name, status: 'new', tags: spec.tags }
  }
  async get(id: string): Promise<ProviderMachine | undefined> {
    this.calls.push(`get ${id}`)
    return undefined
  }
  async destroy(id: string): Promise<void> {
    this.calls.push(`destroy ${id}`)
  }
  async priceHourly(size: string): Promise<number> {
    this.calls.push(`price ${size}`)
    return 0.5
  }
  async list(tag: string): Promise<ProviderMachine[]> {
    this.calls.push(`list ${tag}`)
    return []
  }
}

const account = (
  id: string,
  provider: CloudAccount['provider'] = 'digitalocean',
): CloudAccount => ({ id, name: id, provider, key: `key-${id}` })

/** A tester pool where the fake cloud offers its platform. */
const pool = (name: string, extra: Partial<TesterPool> = {}): TesterPool =>
  cloudPool(name, { region: 'nyc1', ...extra })

const fixture = (catalog: PlatformCatalog): MachineProvider => ({
  name: 'fixture',
  platforms: async () => catalog,
  create: async () => ({ id: 'vm', name: 'vm', status: 'active', tags: [] }),
  get: async () => undefined,
  destroy: async () => undefined,
  priceHourly: async () => 0,
  list: async () => [],
})

const providers = (options: {
  accounts: CloudAccount[]
  /** Each account's pool, every account's when absent. */
  pools?: TesterPool[]
  clouds: Record<string, FakeCloud | undefined>
  fixture?: MachineProvider
}): MachineProviders =>
  new MachineProviders({
    ...(options.fixture == null ? {} : { fixture: () => options.fixture }),
    accounts: () => options.accounts,
    testerPools: () =>
      options.pools ??
      options.accounts.map(({ id }) => pool(id, { account: id })),
    providerOf: (id) =>
      options.clouds[id] as unknown as CloudProvider | undefined,
  })

describe('Test-machine providers', () => {
  it('orders the fixture provider first, then each DigitalOcean account with a key', () => {
    const clouds = {
      a: new FakeCloud('a'),
      b: new FakeCloud('b'),
      mac: new FakeCloud('mac'),
    }
    const list = providers({
      accounts: [
        account('a'),
        account('nokey'),
        account('mac', 'nomac'),
        account('b'),
      ],
      clouds,
      fixture: fixture({ offers: [], skipped: 0 }),
    }).list()
    assert.deepEqual(list.map(providerLabel), [
      'fixture',
      'digitalocean a',
      'digitalocean b',
    ])
    // The pools name the accounts, once each, and their order; an unknown or NoMac one is left out.
    const named = providers({
      accounts: [account('a'), account('mac', 'nomac'), account('b')],
      clouds,
      pools: ['b', 'gone', 'mac', 'a', 'b'].map((id, index) =>
        pool(`p${index}`, { account: id }),
      ),
    }).list()
    assert.deepEqual(named.map(providerLabel), [
      'digitalocean b',
      'digitalocean a',
    ])
    assert.deepEqual(providers({ accounts: [], clouds: {} }).list(), [])
  })

  it('lists each failing provider with its kind, resolves over the others, and asks again next time', async () => {
    const kinds: Array<ProviderError['kind']> = [
      'quota',
      'rate',
      'unavailable',
      'auth',
      'missing',
      'setup',
      'capacity',
      'other',
    ]
    for (const kind of kinds) {
      const bad = new FakeCloud('bad')
      bad.answer = async (): Promise<never> => {
        throw new ProviderError(`DigitalOcean GET /regions: ${kind}`, kind)
      }
      const set = providers({
        accounts: [account('bad')],
        clouds: { bad },
        fixture: fixture({
          offers: [
            offer('24.04', {
              region: 'fixture',
              entry: 'vm-a',
              capabilities: none,
            }),
          ],
          skipped: 0,
        }),
      })
      const gathered = await set.gather()
      assert.equal(gathered.asked, 2)
      assert.deepEqual(gathered.failed, [
        {
          provider: 'digitalocean',
          account: 'bad',
          kind,
          reason: `DigitalOcean GET /regions: ${kind}`,
        },
      ])
      const resolved = resolve({ os: 'ubuntu', version: '>=24.04' }, gathered)
      assert.equal(resolved.answer.provider, 'fixture')
      assert.equal(resolved.offer.entry, 'vm-a')
      // Not cached: the next request asks again.
      await set.gather()
      assert.deepEqual(bad.calls, ['platforms', 'platforms'])
    }
    const thrower = new FakeCloud('t')
    thrower.answer = async (): Promise<never> => {
      throw new TypeError('fetch failed')
    }
    const gathered = await providers({
      accounts: [account('t')],
      clouds: { t: thrower },
    }).gather()
    assert.deepEqual(gathered.failed, [
      {
        provider: 'digitalocean',
        account: 't',
        kind: 'other',
        reason: 'fetch failed',
      },
    ])
    assert.equal(gathered.answered.length, 0)
    const odd = new FakeCloud('o')
    odd.answer = (): Promise<never> => Promise.reject(new Error('down'))
    assert.equal(
      (
        await providers({
          accounts: [account('o')],
          clouds: { o: odd },
        }).gather()
      ).failed[0]!.reason,
      'down',
    )
  })

  it('carries each offer’s reach: DigitalOcean’s inbound, a fixture entry’s its own, both from one fixture provider', async () => {
    const set = providers({
      accounts: [account('a')],
      clouds: { a: new FakeCloud('a') },
      fixture: fixture({
        offers: [
          offer('24.04', {
            region: 'fixture',
            entry: 'vm-a',
            reach: 'inbound',
            capabilities: none,
          }),
          offer('24.04', {
            region: 'fixture',
            entry: 'vm-b',
            reach: 'outbound',
            capabilities: none,
          }),
        ],
        skipped: 0,
      }),
    })
    const gathered = await set.gather()
    assert.deepEqual(
      gathered.answered.flatMap((entry) =>
        entry.catalog.offers.map(
          (o) =>
            `${providerLabel(entry.provider)} ${o.entry ?? '-'} ${o.reach}`,
        ),
      ),
      [
        'fixture vm-a inbound',
        'fixture vm-b outbound',
        'digitalocean a - inbound',
      ],
    )
    // The fixture's price 0 wins; its first entry breaks the tie.
    assert.equal(
      resolve({ os: 'ubuntu', version: '*' }, gathered).offer.entry,
      'vm-a',
    )
  })

  it('U6 asks only the accounts with a tester pool, once each, and offers each pool’s one size', async () => {
    const a = new FakeCloud('a')
    const b = new FakeCloud('b')
    const large = {
      ...offer('24.04').sizes[0]!,
      slug: 's-2',
      cores: 2,
      priceHourly: 0.02,
    }
    a.answer = async (): Promise<PlatformCatalog> => ({
      offers: [
        offer('24.04', { sizes: [...offer('24.04').sizes, large] }),
        offer('24.04', { region: 'sfo3' }),
      ],
      skipped: 2,
    })
    const accounts = [account('a'), account('b')]
    const set = providers({
      accounts,
      clouds: { a, b },
      pools: [
        pool('large', { account: 'a', size: 's-2' }),
        pool('small', { account: 'a' }),
        // Not sold where the pool is: no offer.
        pool('unsold', { account: 'a', region: 'sfo3', size: 's-2' }),
      ],
    })
    const gathered = await set.gather()
    assert.deepEqual([a.calls, b.calls], [['platforms'], []])
    assert.deepEqual(gathered.pools, ['large', 'small', 'unsold'])
    assert.equal(gathered.asked, 1)
    assert.deepEqual(
      gathered.answered[0]!.catalog.offers.map((o) => [
        o.pool,
        o.region,
        o.sizes.map((size) => size.slug),
      ]),
      [
        ['large', 'nyc1', ['s-2']],
        ['small', 'nyc1', ['s-1']],
      ],
    )
    assert.equal(gathered.answered[0]!.catalog.skipped, 2)
    assert.equal(
      resolve({ os: 'ubuntu', version: '*' }, gathered).answer.pool,
      'small',
    )
    assert.equal(set.any(), true)
    const bare = providers({ accounts, clouds: { a, b }, pools: [] })
    assert.equal(bare.any(), false)
    assert.deepEqual(await bare.gather(), {
      answered: [],
      failed: [],
      asked: 0,
      pools: [],
    })
    // The fixture provider makes machines with no pool.
    assert.equal(
      providers({
        accounts: [],
        clouds: {},
        pools: [],
        fixture: fixture({ offers: [], skipped: 0 }),
      }).any(),
      true,
    )
  })

  it('wraps a cloud provider for test machines', async () => {
    const cloud = new FakeCloud('a')
    const wrapped = machineProvider(cloud as unknown as CloudProvider, 'a')
    assert.equal(wrapped.name, 'digitalocean')
    assert.equal(wrapped.account, 'a')
    assert.equal((await wrapped.platforms([])).skipped, 1)
    const machine = await wrapped.create(
      {
        name: 'tm-x',
        region: 'nyc1',
        size: 's-1',
        image: '',
        tags: ['mason-tm'],
        userData: '',
      },
      offer('24.04'),
    )
    assert.equal(machine.name, 'tm-x')
    await wrapped.get('1')
    await wrapped.destroy('1')
    assert.equal(await wrapped.priceHourly('s-1'), 0.5)
    await wrapped.list('mason-tm')
    assert.deepEqual(cloud.calls, [
      'platforms',
      'create ubuntu-24-04-x64',
      'get 1',
      'destroy 1',
      'price s-1',
      'list mason-tm',
    ])
    // The droplet's route, and its metadata service against the row's address.
    const platform = { os: 'ubuntu', version: '24.04', arch: 'x64' }
    assert.equal(
      wrapped.readinessCheck?.(platform, '203.0.113.5'),
      readinessCommand({ os: 'ubuntu', metadataAddress: '203.0.113.5' }),
    )
    assert.equal(
      wrapped.readinessCheck?.(platform, undefined),
      readinessCommand({ os: 'ubuntu' }),
    )
    const bare = machineProvider({} as CloudProvider, 'b')
    await assert.rejects(
      bare.platforms([]),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.kind === 'other' &&
        error.message === 'Cloud account b lists no platforms',
    )
  })
})
