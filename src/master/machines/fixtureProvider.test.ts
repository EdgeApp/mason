import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'mocha'
import { ProviderError } from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import { OnwardConnections } from '../relay/onward.js'
import { localOperator } from '../roles.js'
import { bootstrapFile } from '../../test/fakeMachine.js'
import {
  FixtureProvider,
  fixtureProviderFrom,
  readFixtureFile,
  type FixtureEntry,
} from './fixtureProvider.js'
import { listPlatforms, resolve } from './catalog.js'
import { TestMachines } from './machines.js'
import { MachineProviders } from './providers.js'
import { CloudSpend } from './spend.js'

const dir = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'fixture-'))

/** A command that copies its stdin to a file, which appears only once it is whole. */
const copyTo = (file: string): string[] => [
  process.execPath,
  '-e',
  `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(`${file}.part`)}, fs.readFileSync(0)); fs.renameSync(${JSON.stringify(`${file}.part`)}, ${JSON.stringify(file)})`,
]
/** A command that writes a short file. */
const touch = (file: string): string[] => [
  process.execPath,
  '-e',
  `require('fs').writeFileSync(${JSON.stringify(file)}, 'reset')`,
]

function entries(root: string): FixtureEntry[] {
  return [
    {
      name: 'vm-a',
      platform: { os: 'ubuntu', version: '24.04' },
      cores: 4,
      memoryGb: 8,
      diskGb: 40,
      reach: 'inbound',
      address: '127.0.0.1',
      port: 2222,
      bootstrap: copyTo(path.join(root, 'a.userdata')),
      reset: touch(path.join(root, 'a.reset')),
    },
    {
      name: 'vm-b',
      platform: 'debian@12',
      cores: 2,
      memoryGb: 4,
      diskGb: 20,
      capabilities: { snapshot: true },
      reach: 'outbound',
      masterOrigin: 'https://10.0.0.1:19401',
      bootstrap: copyTo(path.join(root, 'b.userdata')),
    },
  ]
}

describe('The fixture provider', () => {
  it('runs only on a --test-endpoints master given the file', () => {
    const root = dir()
    const file = path.join(root, 'fixture.json')
    writeFileSync(file, JSON.stringify({ machines: entries(root) }))
    assert.equal(
      fixtureProviderFrom(false, { MASON_TEST_MACHINES: file }, () => []),
      undefined,
    )
    assert.equal(
      fixtureProviderFrom(true, {}, () => []),
      undefined,
    )
    assert(
      fixtureProviderFrom(
        true,
        { MASON_TEST_MACHINES: file },
        () => [],
      ) instanceof FixtureProvider,
    )
  })

  it('refuses a file that is not a list of machines', () => {
    const root = dir()
    const cases: Array<[unknown, RegExp]> = [
      [{}, /is not a list of fixture machines/],
      [[{ name: '' }], /every fixture machine has a name/],
      [[entries(root)[0], entries(root)[0]], /vm-a is listed twice/],
      [
        [{ ...entries(root)[0], platform: 'ubuntu' }],
        /platform is <os>@<version>/,
      ],
      [
        [{ ...entries(root)[0], reach: 'sideways' }],
        /reach is inbound or outbound/,
      ],
      [
        [{ ...entries(root)[0], address: undefined }],
        /is inbound and has no address/,
      ],
      [[{ ...entries(root)[0], bootstrap: [] }], /has no bootstrap command/],
      [
        [{ ...entries(root)[0], priceHourly: -1 }],
        /vm-a's priceHourly is a number of dollars/,
      ],
      [
        [{ ...entries(root)[0], priceHourly: '1' }],
        /vm-a's priceHourly is a number of dollars/,
      ],
      [
        [{ ...entries(root)[0], region: 'Fixture A' }],
        /vm-a's region is a region slug, as fixture-a/,
      ],
      [
        [{ ...entries(root)[0], region: 7 }],
        /vm-a's region is a region slug, as fixture-a/,
      ],
      [
        [{ ...entries(root)[0], cpuClass: 'fast' }],
        /vm-a's cpuClass is one of regular, premium-amd, .*, other$/,
      ],
      [
        [{ ...entries(root)[0], cpuClass: 7 }],
        /vm-a's cpuClass is one of regular/,
      ],
      [
        [{ ...entries(root)[0], createFailures: { status: 429 } }],
        /vm-a's createFailures are \{status, retryAfterSeconds\?\}/,
      ],
      [
        [{ ...entries(root)[0], createFailures: [{ status: 404 }] }],
        /status one of 429, 500, 502, 503, 504/,
      ],
      [
        [{ ...entries(root)[0], createFailures: [null] }],
        /vm-a's createFailures are/,
      ],
      [
        [
          {
            ...entries(root)[0],
            createFailures: [{ status: 429, retryAfterSeconds: -1 }],
          },
        ],
        /vm-a's createFailures are/,
      ],
      [
        [
          {
            ...entries(root)[0],
            createFailures: [{ status: 429, retryAfterSeconds: '3' }],
          },
        ],
        /vm-a's createFailures are/,
      ],
    ]
    for (const [value, sentence] of cases) {
      const file = path.join(root, 'bad.json')
      writeFileSync(file, JSON.stringify(value))
      assert.throws(() => readFixtureFile(file), sentence)
    }
  })

  it('offers each free entry with its reach, creates by running bootstrap with the user data, and resets on destroy', async () => {
    const root = dir()
    const inUse: string[] = []
    const provider = new FixtureProvider(entries(root), {
      inUse: (): string[] => inUse,
    })
    const { offers } = await provider.platforms()
    assert.deepEqual(
      offers.map((offer) => [
        offer.entry,
        offer.os,
        offer.version,
        offer.reach,
        offer.lts,
        offer.capabilities.snapshot,
        offer.sizes[0]!.cores,
      ]),
      [
        ['vm-a', 'ubuntu', '24.04', 'inbound', true, false, 4],
        ['vm-b', 'debian', '12', 'outbound', undefined, true, 2],
      ],
    )
    assert.equal(await provider.priceHourly('vm-a'), 0)
    assert.deepEqual(await provider.list(), [])
    assert.equal(provider.masterOrigin('vm-b'), 'https://10.0.0.1:19401')
    const spec = {
      name: 'tm-aaaaaaaaaa',
      region: 'fixture',
      size: 'vm-a',
      image: 'vm-a',
      tags: ['mason-tm'],
      userData: '#!/bin/bash\necho hi\n',
    }
    const made = await provider.create(spec, offers[0]!)
    assert.deepEqual(made, {
      id: 'vm-a',
      name: 'tm-aaaaaaaaaa',
      status: 'active',
      tags: ['mason-tm'],
      address: '127.0.0.1',
      port: 2222,
    })
    assert.equal(
      readFileSync(path.join(root, 'a.userdata'), 'utf8'),
      spec.userData,
    )
    assert.deepEqual(
      (await provider.platforms()).offers.map((offer) => offer.entry),
      ['vm-b'],
    )
    assert.equal((await provider.get('vm-a'))?.status, 'active')
    await assert.rejects(
      provider.create(spec, offers[0]!),
      (error: Error & { kind?: string }) =>
        error.kind === 'capacity' &&
        /was taken since the request resolved/.test(error.message),
    )
    await provider.destroy('vm-a')
    assert.equal(readFileSync(path.join(root, 'a.reset'), 'utf8'), 'reset')
    assert.equal(await provider.get('vm-a'), undefined)
    inUse.push('vm-b')
    assert.deepEqual(
      (await provider.platforms()).offers.map((offer) => offer.entry),
      ['vm-a'],
    )
    await assert.rejects(
      provider.create(spec, { ...offers[0]!, entry: 'vm-z' }),
      /No fixture machine vm-z/,
    )
    await provider.destroy('vm-z')
  })

  it('offers each entry in its region, fixture when it names none, and a request resolves by region', async () => {
    const root = dir()
    const file = path.join(root, 'regions.json')
    const [a, b] = entries(root)
    writeFileSync(
      file,
      JSON.stringify([
        { ...a, region: 'fixture-a' },
        { ...b, name: 'vm-c', platform: 'ubuntu@24.04', region: 'fixture-b' },
        { ...b },
      ]),
    )
    const provider = new FixtureProvider(readFixtureFile(file))
    const { offers } = await provider.platforms()
    assert.deepEqual(
      offers.map((offer) => [offer.entry, offer.region]),
      [
        ['vm-a', 'fixture-a'],
        ['vm-c', 'fixture-b'],
        ['vm-b', 'fixture'],
      ],
    )
    const gathered = {
      answered: [{ provider, catalog: { offers, skipped: 0 } }],
    }
    const ubuntu = { os: 'ubuntu', version: '24.04' }
    // Both are free, so the smaller of the two.
    assert.equal(resolve(ubuntu, gathered).offer.entry, 'vm-c')
    assert.equal(
      resolve({ ...ubuntu, region: 'fixture-a' }, gathered).offer.entry,
      'vm-a',
    )
    assert.equal(
      resolve({ ...ubuntu, region: 'fixture-b' }, gathered).offer.entry,
      'vm-c',
    )
    assert.deepEqual(
      listPlatforms(gathered, 'fixture').map((platform) => platform.os),
      ['debian'],
    )
  })

  it('U8.6 offers each entry’s size in its CPU class, regular when it names none, and answers a machine’s class from its entry', async () => {
    const root = dir()
    const file = path.join(root, 'classes.json')
    const [a, b] = entries(root)
    writeFileSync(
      file,
      JSON.stringify([
        { ...a, region: 'fixture-c', priceHourly: 0.01 },
        {
          ...a,
          name: 'vm-amd',
          region: 'fixture-c',
          cpuClass: 'premium-amd',
          priceHourly: 0.02,
        },
        { ...b },
      ]),
    )
    const provider = new FixtureProvider(readFixtureFile(file))
    const { offers } = await provider.platforms()
    assert.deepEqual(
      offers.map((offer) => [offer.entry, offer.sizes[0]!.cpuClass]),
      [
        ['vm-a', 'regular'],
        ['vm-amd', 'premium-amd'],
        ['vm-b', 'regular'],
      ],
    )
    const gathered = {
      answered: [{ provider, catalog: { offers, skipped: 0 } }],
    }
    const ubuntu = { os: 'ubuntu', version: '24.04', region: 'fixture-c' }
    assert.equal(resolve(ubuntu, gathered).offer.entry, 'vm-a')
    const amd = resolve({ ...ubuntu, cpuClass: 'premium-amd' }, gathered)
    assert.deepEqual(
      [amd.offer.entry, amd.answer.size, amd.answer.cpuClass],
      ['vm-amd', 'vm-amd', 'premium-amd'],
    )
    assert.deepEqual(
      listPlatforms(gathered, 'fixture-c').map(
        (platform) => platform.cpuClasses,
      ),
      [['regular', 'premium-amd']],
    )
    assert.equal(provider.cpuClassOf('vm-amd'), 'premium-amd')
    assert.equal(provider.cpuClassOf('vm-a'), 'regular')
    assert.equal(provider.cpuClassOf('no-such-entry'), 'regular')
    // The providers answer a stored size's class: the entry's for the
    // fixture provider, the slug's for DigitalOcean.
    const providers = new MachineProviders({
      fixture: (): FixtureProvider => provider,
      accounts: (): [] => [],
      testerPools: (): [] => [],
      providerOf: (): undefined => undefined,
    })
    assert.equal(providers.cpuClass('fixture', 'vm-amd'), 'premium-amd')
    assert.equal(
      providers.cpuClass('digitalocean', 's-4vcpu-8gb-amd'),
      'premium-amd',
    )
    assert.equal(providers.cpuClass('digitalocean', 'vm-amd'), 'other')
    const none = new MachineProviders({
      accounts: (): [] => [],
      testerPools: (): [] => [],
      providerOf: (): undefined => undefined,
    })
    assert.equal(none.cpuClass('fixture', 's-1vcpu-1gb'), 'regular')
  })

  it('U3.9 fails an entry’s first creates by its createFailures, as DigitalOcean’s status would, then makes it', async () => {
    const root = dir()
    const [entry] = entries(root)
    const file = path.join(root, 'failures.json')
    writeFileSync(
      file,
      JSON.stringify([
        {
          ...entry,
          createFailures: [
            { status: 429, retryAfterSeconds: 3 },
            { status: 503 },
            { status: 500, retryAfterSeconds: 0 },
            { status: 502 },
            { status: 504 },
          ],
        },
      ]),
    )
    const provider = new FixtureProvider(readFixtureFile(file))
    const [offer] = (await provider.platforms()).offers
    const spec = {
      name: 'tm-aaaaaaaaaa',
      region: 'fixture',
      size: 'vm-a',
      image: 'vm-a',
      tags: [],
      userData: 'data',
    }
    const answers: Array<[string, number, number | undefined]> = []
    for (let i = 0; i < 5; i++) {
      const error = await provider.create(spec, offer!).then(
        () => assert.fail('made'),
        (thrown: unknown) => thrown as ProviderError,
      )
      assert(error instanceof ProviderError)
      assert.equal(
        error.message,
        `Fixture machine vm-a: create answered ${error.status}`,
      )
      answers.push([error.kind, error.status!, error.retryAfterMs])
      // A failed create leaves the entry free.
      assert.equal((await provider.platforms()).offers.length, 1)
    }
    assert.deepEqual(answers, [
      ['rate', 429, 3000],
      ['unavailable', 503, undefined],
      ['unavailable', 500, 0],
      ['unavailable', 502, undefined],
      ['unavailable', 504, undefined],
    ])
    const made = await provider.create(spec, offer!)
    assert.equal(made.address, '127.0.0.1')
    assert.equal(readFileSync(path.join(root, 'a.userdata'), 'utf8'), 'data')
  })

  it('frees the entry when its bootstrap fails', async () => {
    const root = dir()
    const [entry] = entries(root)
    const provider = new FixtureProvider([
      {
        ...entry!,
        bootstrap: [
          process.execPath,
          '-e',
          'console.error("no route"); process.exit(4)',
        ],
      },
    ])
    const [offer] = (await provider.platforms()).offers
    await assert.rejects(
      provider.create(
        {
          name: 'tm-aaaaaaaaaa',
          region: 'fixture',
          size: 'vm-a',
          image: 'vm-a',
          tags: [],
          userData: '',
        },
        offer!,
      ),
      (error: Error & { kind?: string }) =>
        error.kind === 'setup' &&
        /bootstrap failed: .* exited 4: no route/.test(error.message),
    )
    assert.equal((await provider.platforms()).offers.length, 1)
  })

  it('gives a request resolved to the outbound offer the outbound user data', async () => {
    const root = dir()
    const provider = new FixtureProvider(entries(root))
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        fixture: (): FixtureProvider => provider,
        accounts: (): [] => [],
        testerPools: (): [] => [],
        providerOf: (): undefined => undefined,
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: Date.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
      outbound: (offer): { origin: string; pin: string } => ({
        origin: provider.masterOrigin(offer.entry!)!,
        pin: 'sha256/pin',
      }),
      retryMs: 60_000,
    })
    const inbound = await machines.create(localOperator, {
      platform: { os: 'ubuntu' },
      ttlMinutes: 10,
      purpose: 'in',
    })
    const outbound = await machines.create(localOperator, {
      platform: { os: 'debian', version: '12' },
      ttlMinutes: 10,
      purpose: 'out',
    })
    const file = path.join(root, 'b.userdata')
    for (
      let i = 0;
      i < 200 &&
      !(existsSync(file) && existsSync(path.join(root, 'a.userdata')));
      i++
    )
      await delay(20)
    const reach = JSON.parse(
      bootstrapFile(readFileSync(file, 'utf8'), '/etc/mason/reach.json'),
    ) as Record<string, string>
    assert.equal(reach.origin, 'https://10.0.0.1:19401')
    assert.equal(reach.pin, 'sha256/pin')
    assert.equal(reach.id, outbound.id)
    assert.match(machines.row(outbound.id)!.reach_token_hash!, /^[0-9a-f]{64}$/)
    assert.equal(machines.row(outbound.id)!.reach, 'outbound')
    assert(
      !readFileSync(path.join(root, 'a.userdata'), 'utf8').includes(
        '/etc/mason/',
      ),
    )
    assert.equal(machines.row(inbound.id)!.reach, 'inbound')
    await machines.destroy(localOperator, inbound.id)
    await machines.destroy(localOperator, outbound.id)
    await machines.stop()
  })
  it('U3.11 answers an entry’s priceHourly as its size’s price, and a create reserves its first hour; without one, 0 and no reservation', async () => {
    const root = dir()
    const [a, b] = entries(root)
    const provider = new FixtureProvider([{ ...a!, priceHourly: 1 }, b!])
    const { offers } = await provider.platforms()
    assert.deepEqual(
      offers.map((offer) => [offer.entry, offer.sizes[0]!.priceHourly]),
      [
        ['vm-a', 1],
        ['vm-b', 0],
      ],
    )
    assert.equal(await provider.priceHourly('vm-a'), 1)
    assert.equal(await provider.priceHourly('vm-b'), 0)
    assert.equal(await provider.priceHourly('no-such-entry'), 0)
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    const spend = new CloudSpend({ now: Date.now })
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        fixture: (): FixtureProvider => provider,
        accounts: (): [] => [],
        testerPools: (): [] => [],
        providerOf: (): undefined => undefined,
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend,
      onward: new OnwardConnections(),
      masterId: 'm0',
      outbound: (offer): { origin: string; pin: string } => ({
        origin: provider.masterOrigin(offer.entry!)!,
        pin: 'sha256/pin',
      }),
      retryMs: 60_000,
    })
    spend.register(machines.spendSource())
    const pending = async (): Promise<number[]> =>
      (await spend.month())
        .filter((row) => row.kind === 'pending')
        .map((row) => row.dollars)
    const priced = await machines.create(localOperator, {
      platform: { os: 'ubuntu' },
      ttlMinutes: 10,
      purpose: 'priced',
    })
    assert.equal(machines.row(priced.id)!.price_hourly, 1)
    assert.deepEqual(await pending(), [1])
    const free = await machines.create(localOperator, {
      platform: { os: 'debian', version: '12' },
      ttlMinutes: 10,
      purpose: 'free',
    })
    assert.equal(machines.row(free.id)!.price_hourly, 0)
    assert.deepEqual(await pending(), [1])
    await machines.destroy(localOperator, priced.id)
    await machines.destroy(localOperator, free.id)
    await machines.stop()
  })
})
