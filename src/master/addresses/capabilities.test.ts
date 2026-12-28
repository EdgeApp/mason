import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, it } from 'mocha'
import { FakeCloud } from '../../test/fakeCloud.js'
import { seedAccountA, seedAccountB } from '../../test/addressRig.js'
import type { CloudAccount } from '../cloud/accounts.js'
import type {
  CloudProvider,
  MachineSpec,
  ProviderMachine,
} from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import {
  MachineProviders,
  providerLabel,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
  type TesterPool,
} from '../machines/providers.js'
import { localOperator } from '../roles.js'
import { Settings } from '../settings.js'
import { withAddressPairs } from './capabilities.js'
import { AddressPairs } from './pairs.js'
import { addressPairsArea } from './settings.js'
import { cloudPool } from '../../test/testerPools.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'caps-'))

const offer = (region: string): PlatformOffer => ({
  os: 'ubuntu',
  version: '24.04',
  arch: 'x64',
  lts: true,
  image: 'ubuntu-24-04-x64',
  region,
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
})

/** A cloud's test-machine side: ubuntu 24.04 in nyc3 and sfo3, counting calls. */
class Inner {
  calls: string[] = []
  async platforms(): Promise<PlatformCatalog> {
    return await Promise.resolve({
      offers: [offer('nyc3'), offer('sfo3')],
      skipped: 2,
    })
  }
  async create(spec: MachineSpec): Promise<ProviderMachine> {
    this.calls.push(`create ${spec.name} ${spec.image}`)
    return await Promise.resolve({
      id: '1',
      name: spec.name,
      status: 'new',
      tags: [],
    })
  }
  async get(id: string): Promise<ProviderMachine | undefined> {
    this.calls.push(`get ${id}`)
    return await Promise.resolve(undefined)
  }
  async destroy(id: string): Promise<void> {
    this.calls.push(`destroy ${id}`)
    await Promise.resolve()
  }
  async priceHourly(size: string): Promise<number> {
    this.calls.push(`price ${size}`)
    return await Promise.resolve(0.5)
  }
  async list(tag: string): Promise<ProviderMachine[]> {
    this.calls.push(`list ${tag}`)
    return await Promise.resolve([])
  }
}

/** Every region the inner provider offers, in its one size. */
const POOLS = [cloudPool('nyc3'), cloudPool('sfo3', { region: 'sfo3' })]

const flags = async (
  provider: MachineProvider,
): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await provider.platforms(POOLS)).offers.map((entry) => [
      entry.region,
      (['publicIp', 'addressPair', 'snapshot'] as const)
        .filter((flag) => entry.capabilities[flag])
        .join(' '),
    ]),
  )

describe('Address-pair capabilities', () => {
  let database: MasterDatabase
  let pairs: AddressPairs
  let clouds: Record<string, FakeCloud>
  const account = (id: string): CloudAccount => ({
    id,
    name: id,
    provider: 'digitalocean',
    key: `key-${id}`,
  })

  beforeEach(async () => {
    const dir = root()
    database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master.sqlite')),
      () => 1796032800000,
    )
    const settings = new Settings(database)
    settings.register('addressPairs', addressPairsArea)
    clouds = { 'do-a': new FakeCloud(dir), 'do-b': new FakeCloud(dir) }
    seedAccountA(clouds['do-a']!)
    seedAccountB(clouds['do-b']!)
    pairs = new AddressPairs({
      database,
      settings,
      accounts: (): CloudAccount[] => [account('do-a'), account('do-b')],
      providerOf: (id): CloudProvider | undefined => clouds[id],
    })
    // do-a's pool: two pairs in nyc3. do-b has none.
    await pairs.import(localOperator, {
      account: 'do-a',
      names: ['pair-1.example.com', 'pair-2.example.com'],
    })
  })

  const machineSide = (id: string, inner: Inner): MachineProvider => ({
    name: 'digitalocean',
    account: id,
    platforms: async (): Promise<PlatformCatalog> => await inner.platforms(),
    create: async (spec): Promise<ProviderMachine> => await inner.create(spec),
    get: async (machine): Promise<ProviderMachine | undefined> =>
      await inner.get(machine),
    destroy: async (machine): Promise<void> => {
      await inner.destroy(machine)
    },
    priceHourly: async (slug): Promise<number> => await inner.priceHourly(slug),
    list: async (tag): Promise<ProviderMachine[]> => await inner.list(tag),
  })

  it('sets addressPair per account and region from the pool, and passes publicIp and snapshot through', async () => {
    const a = withAddressPairs(machineSide('do-a', new Inner()), pairs)
    const b = withAddressPairs(machineSide('do-b', new Inner()), pairs)
    assert.deepEqual(await flags(a), {
      nyc3: 'publicIp addressPair snapshot',
      sfo3: 'publicIp snapshot',
    })
    // An account with no pool pair offers publicIp without addressPair.
    assert.deepEqual(await flags(b), {
      nyc3: 'publicIp snapshot',
      sfo3: 'publicIp snapshot',
    })
    assert.equal((await a.platforms(POOLS)).skipped, 2)
    // A pair that is invalid does not count; a held or outside one does.
    pairs.markOutside('pair-1.example.com', '999', localOperator)
    pairs.markInvalid('pair-2.example.com', 'the reserved IP is gone')
    assert.equal((await flags(a)).nyc3, 'publicIp addressPair snapshot')
    pairs.markInvalid('pair-1.example.com', 'drifted')
    assert.equal((await flags(a)).nyc3, 'publicIp snapshot')
    pairs.clearFinding('pair-2.example.com')
    assert.equal((await flags(a)).nyc3, 'publicIp addressPair snapshot')
    // A provider with no account has no pair.
    const accountless = withAddressPairs(
      { ...machineSide('do-a', new Inner()), account: undefined },
      pairs,
    )
    assert.equal('account' in accountless, false)
    assert.equal((await flags(accountless)).nyc3, 'publicIp snapshot')
  })

  it('leaves everything but the offers to the inner provider', async () => {
    const inner = new Inner()
    const wrapped = withAddressPairs(machineSide('do-a', inner), pairs)
    assert.equal(providerLabel(wrapped), 'digitalocean do-a')
    const spec: MachineSpec = {
      name: 'tm-a',
      region: 'nyc3',
      size: 's-1',
      image: 'ubuntu-24-04-x64',
      tags: [],
      userData: '',
    }
    assert.equal((await wrapped.create(spec, offer('nyc3'))).name, 'tm-a')
    assert.equal(await wrapped.get('7'), undefined)
    await wrapped.destroy('7')
    assert.equal(await wrapped.priceHourly('s-1'), 0.5)
    assert.deepEqual(await wrapped.list('mason-tm-m0'), [])
    assert.deepEqual(inner.calls, [
      'create tm-a ubuntu-24-04-x64',
      'get 7',
      'destroy 7',
      'price s-1',
      'list mason-tm-m0',
    ])
    // A member the wrapper does not know is kept.
    const extended = { ...machineSide('do-a', inner), extra: 'kept' }
    assert.equal(
      (withAddressPairs(extended, pairs) as typeof extended).extra,
      'kept',
    )
  })

  it('reads the pool once per listing, not once per offer', async () => {
    const asked: string[] = []
    const counted = withAddressPairs(machineSide('do-a', new Inner()), {
      usableRegions: (account): Set<string> => {
        asked.push(account)
        return pairs.usableRegions(account)
      },
    })
    assert.deepEqual(await flags(counted), {
      nyc3: 'publicIp addressPair snapshot',
      sfo3: 'publicIp snapshot',
    })
    assert.deepEqual(asked, ['do-a'])
  })

  it('wraps each DigitalOcean account MachineProviders lists, never the fixture provider; without wrap the list is as it was', async () => {
    const cloudOf = (id: string): CloudProvider =>
      ({
        platforms: async (): Promise<PlatformCatalog> =>
          await new Inner().platforms(),
        id,
      }) as unknown as CloudProvider
    const fixture: MachineProvider = {
      ...machineSide('unused', new Inner()),
      name: 'fixture',
      account: undefined,
    }
    const options = {
      fixture: (): MachineProvider => fixture,
      accounts: (): CloudAccount[] => [account('do-a'), account('do-b')],
      testerPools: (): TesterPool[] =>
        ['do-a', 'do-b'].map((id) => cloudPool(id, { account: id })),
      providerOf: cloudOf,
    }
    const wrapped: string[] = []
    const list = new MachineProviders({
      ...options,
      wrap: (provider): MachineProvider => {
        wrapped.push(providerLabel(provider))
        return withAddressPairs(provider, pairs)
      },
    }).list()
    assert.deepEqual(wrapped, ['digitalocean do-a', 'digitalocean do-b'])
    assert.equal(list[0], fixture)
    assert.deepEqual(await flags(list[1]!), {
      nyc3: 'publicIp addressPair snapshot',
      sfo3: 'publicIp snapshot',
    })
    // The fixture's flags are its own file's.
    assert.equal((await flags(list[0]!)).nyc3, 'publicIp addressPair snapshot')
    const plain = new MachineProviders(options).list()
    assert.deepEqual(plain.map(providerLabel), list.map(providerLabel))
    for (const provider of plain.slice(1))
      assert.deepEqual(await flags(provider), {
        nyc3: 'publicIp addressPair snapshot',
        sfo3: 'publicIp addressPair snapshot',
      })
  })
})
