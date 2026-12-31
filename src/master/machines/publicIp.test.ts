import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { LinkError } from '../../link/link.js'
import type { ProxmoxFacts, VmHostFacts } from '../../shared/api/vmHosts.js'
import { FakeCloud } from '../../test/fakeCloud.js'
import { FakeMachine } from '../../test/fakeMachine.js'
import { FakeVmHost } from '../../test/fakeVmHost.js'
import { firewallOff } from '../../vmhost/proxmoxCatalog.js'
import { withAddressPairs } from '../addresses/capabilities.js'
import { AddressPairs } from '../addresses/pairs.js'
import { addressPairsArea } from '../addresses/settings.js'
import {
  HostAddresses,
  type LeaseHolder,
  type LeaseReleaseVia,
  type LeaseRow,
} from '../addresses/hostAddresses.js'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
} from '../cloud/digitalocean.js'
import { VmHostProvider } from '../cloud/vmhost.js'
import { MasterDatabase } from '../database.js'
import { OnwardConnections } from '../relay/onward.js'
import { localOperator, type Actor } from '../roles.js'
import { Settings } from '../settings.js'
import type { RemoteVmHost } from '../vmhosts.js'
import { readinessCommand } from './bootstrap.js'
import {
  chooser,
  MachineRefusal,
  TestMachines,
  type Choose,
  type SnapshotUse,
} from './machines.js'
import {
  MachineProviders,
  type MachineProvider,
  type PlatformOffer,
  type TesterPool,
} from './providers.js'
import { CloudSpend } from './spend.js'
import { vmHostMachineProvider, vmHostOffers } from './vmHostProvider.js'
import { hostPool } from '../../test/testerPools.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'tmip-'),
  )

/** vmh4's three additional addresses, in numeric order, with their virtual MACs. */
const ADDRESSES = [
  { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' },
  { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' },
  { ip: '198.51.100.173', mac: '02:50:56:01:0c:84' },
]

/** vmh4 as it reports itself: one Ubuntu template, its public bridge and three addresses. */
const vmh4 = (): ProxmoxFacts => ({
  backend: 'proxmox',
  pveVersion: '9.1.1',
  node: 'vmh4',
  cluster: 'dclab',
  arch: 'x64',
  setUp: true,
  storage: 'local',
  bridge: 'vmnet',
  storages: [],
  bridges: ['vmbr0', 'vmnet'],
  cores: 16,
  freeCores: 16,
  maxCpus: 8,
  memoryGb: 128,
  subscribableGb: 100,
  freeMemoryGb: 100,
  keptGb: 28,
  zfsCacheGb: 0,
  diskGb: 900,
  freeDiskGb: 600,
  vms: [],
  images: [
    {
      id: '9000',
      label: 'Ubuntu 24.04',
      os: 'linux',
      ref: 'mason-ubuntu-2404',
      minDiskGb: 4,
      pulled: true,
    },
  ],
  distros: [],
  wan: {
    bridge: 'vmbr0',
    cidr: '198.51.100.143/26',
    gateway: '198.51.100.129',
    addresses: ADDRESSES,
  },
})

const lease: Actor = {
  role: 'manager',
  label: 'key:k1',
  keyId: 'k1',
  creator: 7,
  permissions: ['testMachines.lease'],
}

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 20_000
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await delay(5)
  }
}

const HOST = 'fake-vm-host'
const ACCOUNT = `host:${HOST}`
const POOL = hostPool('vmh4-tests', { account: ACCOUNT })

interface Rig {
  machines: TestMachines
  database: MasterDatabase
  fake: FakeVmHost
  addresses: HostAddresses
  machine: FakeMachine
  /** Each spec the test machines handed the VM host's provider. */
  specs: MachineSpec[]
  /** Each release: the holder, how, and whether the VM was still on the node. */
  releases: Array<[string, LeaseReleaseVia, boolean]>
  /** The next create fails at the provider. */
  failCreate: { error?: Error }
  /** A droplet account's provider, offered beside the host while set. */
  droplet: { offers?: PlatformOffer[]; made: MachineSpec[] }
  /** The SQL every statement prepared while recording. */
  prepared: string[]
  /** vmh4's provider, as the test machines list it. */
  host: MachineProvider
  /** The address pool, when the rig has one: example-ip.test's names on vmh4's addresses. */
  pairs?: AddressPairs
  /** The pool's DigitalOcean account, whose domain holds the A records. */
  cloud?: FakeCloud
}

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

/**
 * vmh4 as a test-machine provider: VMs on a fake Proxmox node through the
 * pools' provider, each reached through the host's link at one fake machine,
 * and its addresses leased through HostAddresses over its live facts.
 */
async function rig(options: { pairs?: boolean } = {}): Promise<Rig> {
  const machine = new FakeMachine()
  await machine.start()
  // The VM's route check, which the fake machine answers as a VM would.
  machine.overrides.set(readinessCommand({ os: 'ubuntu' }), 'pass')
  const fake = new FakeVmHost(root())
  fake.kind = 'proxmox'
  fake.firstBoot = 'first-boot 0\n'
  fake.reported = vmh4()
  const vms = new VmHostProvider(fake as unknown as RemoteVmHost, {
    firstBootPollMs: 5,
  })
  const inner = vmHostMachineProvider(vms, 'vmh4', 'm0')
  const specs: MachineSpec[] = []
  const failCreate: Rig['failCreate'] = {}
  const provider: MachineProvider = {
    ...inner,
    create: async (spec, offer) => {
      specs.push(spec)
      if (failCreate.error != null) throw failCreate.error
      machine.bootstrap(spec.userData)
      return await inner.create(spec, offer)
    },
    tunnel: (): Duplex => connect({ host: '127.0.0.1', port: machine.port }),
  }
  const droplet: Rig['droplet'] = { made: [] }
  const dropletProvider: MachineProvider = {
    name: 'digitalocean',
    account: 'do-a',
    platforms: async () =>
      await Promise.resolve({ offers: droplet.offers ?? [], skipped: 0 }),
    create: async (spec) => {
      droplet.made.push(spec)
      return await Promise.resolve({
        id: '501',
        name: spec.name,
        status: 'new' as const,
        tags: spec.tags,
      })
    },
    get: async () => await Promise.resolve(undefined),
    destroy: async () => undefined,
    priceHourly: async () => await Promise.resolve(0.00893),
    list: async () => await Promise.resolve([]),
  }
  const clock = { now: Date.UTC(2026, 11, 12, 9) }
  const prepared: string[] = []
  const db = new DatabaseSync(':memory:')
  const real = db.prepare.bind(db)
  db.prepare = ((sql: string): StatementSync => {
    prepared.push(sql)
    return real(sql)
  }) as typeof db.prepare
  const database = new MasterDatabase(db, () => clock.now)
  const releases: Rig['releases'] = []
  let pairs: AddressPairs | undefined
  const addresses = new HostAddresses({
    database,
    host: (fingerprint): { name: string; facts: VmHostFacts } | undefined =>
      fingerprint === HOST
        ? { name: 'vmh4', facts: { ...fake.reported!, vms: fake.ledger() } }
        : undefined,
    hosts: (): string[] => [HOST],
    pairs: (fingerprint): Map<string, string> =>
      pairs?.hostIps(fingerprint) ?? new Map(),
  })
  let cloud: FakeCloud | undefined
  if (options.pairs === true) {
    const settings = new Settings(database)
    settings.register('addressPairs', addressPairsArea)
    const account = new FakeCloud(root())
    account.domains_.add('example-ip.test')
    account.addRecord('example-ip.test', 'sample1', '198.51.100.136')
    account.addRecord('example-ip.test', 'sample2', '198.51.100.173')
    account.addRecord('example-ip.test', 'sample3', '198.51.100.135')
    cloud = account
    pairs = new AddressPairs({
      database,
      settings,
      accounts: (): CloudAccount[] => [
        { id: 'do-a', name: 'do-a', provider: 'digitalocean', key: 'k' },
      ],
      providerOf: (id): CloudProvider | undefined =>
        id === 'do-a' ? account : undefined,
      hostAddresses: (): HostAddresses => addresses,
    })
  }
  const release = addresses.release.bind(addresses)
  addresses.release = (
    holder: LeaseHolder,
    via: LeaseReleaseVia,
  ): string | undefined => {
    releases.push([holder.id, via, fake.vms.has(`mason-m0-${holder.id}`)])
    return release(holder, via)
  }
  const machines = new TestMachines({
    database,
    providers: new MachineProviders({
      fixture: (): MachineProvider | undefined =>
        droplet.offers == null ? undefined : dropletProvider,
      accounts: (): CloudAccount[] => [],
      testerPools: (): TesterPool[] => [POOL],
      providerOf: (): undefined => undefined,
      vmHosts: (): MachineProvider[] => [
        pairs == null ? provider : withAddressPairs(provider, pairs),
      ],
    }),
    setting: (): undefined => undefined,
    budget: (): number => 100,
    spend: new CloudSpend({ now: (): number => clock.now }),
    onward: new OnwardConnections(),
    masterId: 'm0',
    sleep: async (ms): Promise<void> => {
      clock.now += ms
      await delay(1)
    },
    hostAddresses: (): HostAddresses => addresses,
    addresses: (): AddressPairs | undefined => pairs,
  })
  pairs?.listen(machines)
  stops.push(async () => {
    await machines.stop()
    await pairs?.stop()
    await machine.close()
  })
  return {
    machines,
    database,
    fake,
    addresses,
    machine,
    specs,
    releases,
    failCreate,
    droplet,
    prepared,
    host: provider,
    ...(pairs == null ? {} : { pairs }),
    ...(cloud == null ? {} : { cloud }),
  }
}

const ubuntu = (
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  platform: { os: 'ubuntu', version: '24.04' },
  ttlMinutes: 30,
  purpose: 'U3',
  ...extra,
})

const leasesOf = (r: Rig): LeaseRow[] =>
  r.database.db
    .prepare('SELECT * FROM host_address_leases ORDER BY id')
    .all() as unknown as LeaseRow[]

const stored = (r: Rig, id: string): { publicIp: boolean } =>
  JSON.parse(r.machines.row(id)!.capabilities) as { publicIp: boolean }

const ready = async (r: Rig, id: string): Promise<void> => {
  await until(() => r.machines.row(id)?.state === 'ready', `${id} ready`)
}

describe('Test machines with public addresses on Proxmox hosts', () => {
  it('U3.6, U3.9 a publicIp machine leases an address, is made with it and open inbound rules, answers it, and its init script reads MASON_PUBLIC_IP', async () => {
    const r = await rig()
    const made = await r.machines.create(
      lease,
      ubuntu({
        publicIp: true,
        initScript: '#!/bin/bash\necho "$MASON_PUBLIC_IP"\n',
      }),
    )
    assert.deepEqual(
      [made.provider, made.region, made.address, made.capabilities.publicIp],
      ['proxmox host:fake-vm-host', 'local-vmh4', '198.51.100.135', true],
    )
    assert.equal(stored(r, made.id).publicIp, true)
    assert.deepEqual(r.specs[0]!.wan, { ip: '198.51.100.135', inbound: 'open' })
    await until(() => r.fake.created.length === 1, 'the VM made')
    // Passed on unchanged as the VM's create.
    assert.deepEqual(r.fake.created[0]!.wan, {
      ip: '198.51.100.135',
      inbound: 'open',
    })
    assert.equal(r.fake.created[0]!.name, `mason-m0-${made.id}`)
    await until(
      () => r.machines.row(made.id)?.state !== 'creating',
      'the init script',
    )
    await ready(r, made.id)
    assert(
      r.machine.commands.includes(
        "env MASON_PUBLIC_IP='198.51.100.135' bash -l -c '/root/.mason-init'",
      ),
      r.machine.commands.join('\n'),
    )
    // Its VM reaches the host's link at vm:<name>; its answer is its address.
    const row = r.machines.row(made.id)!
    assert.equal(row.address, `vm:mason-m0-${made.id}`)
    const answered = r.machines.get(lease, made.id)
    assert.deepEqual(
      [answered.address, answered.capabilities.publicIp],
      ['198.51.100.135', true],
    )
    assert.equal(r.machines.list(lease, false)[0]!.address, '198.51.100.135')
    assert.deepEqual(r.machines.wanOf(made.id), {
      ip: '198.51.100.135',
      inbound: 'open',
    })
  })

  it('U3.10 a request without publicIp on the same host takes no lease, and stores and answers publicIp false', async () => {
    const r = await rig()
    const offers = vmHostOffers(vmh4(), 'vmh4', [POOL])
    assert.equal(offers[0]!.capabilities.publicIp, true)
    const made = await r.machines.create(
      lease,
      ubuntu({ initScript: '#!/bin/bash\ntrue\n' }),
    )
    assert.equal(made.provider, 'proxmox host:fake-vm-host')
    assert.equal(made.capabilities.publicIp, false)
    assert.equal(made.address, undefined)
    assert.equal(stored(r, made.id).publicIp, false)
    assert.equal(r.specs[0]!.wan, undefined)
    await ready(r, made.id)
    assert.equal(r.fake.created[0]!.wan, undefined)
    assert.deepEqual(leasesOf(r), [])
    assert(
      r.machine.commands.includes("bash -l -c '/root/.mason-init'"),
      r.machine.commands.join('\n'),
    )
    assert.equal(r.machines.wanOf(made.id), undefined)
    assert.equal(r.machines.get(lease, made.id).address, undefined)
  })

  it('U3.4 the lease is released only once the VM is gone: a failed destroy keeps it, and a failed create releases it create-failed', async () => {
    const r = await rig()
    const made = await r.machines.create(lease, ubuntu({ publicIp: true }))
    await ready(r, made.id)
    // The node does not answer the destroy: the machine stays destroying
    // and keeps its address.
    r.fake.failing.destroy = new Error('pvesh timed out')
    await r.machines.destroy(lease, made.id)
    await r.machines.settled(made.id)
    assert.equal(r.machines.row(made.id)!.state, 'destroying')
    assert.equal(
      r.addresses.addressOf({ kind: 'test', id: made.id })?.ip,
      '198.51.100.135',
    )
    assert.deepEqual(r.releases, [])
    assert.deepEqual(r.addresses.free(HOST), [
      '198.51.100.136',
      '198.51.100.173',
    ])
    // The teardown's retry destroys it; then, with the VM gone, the address is free.
    delete r.fake.failing.destroy
    const teardown = r.machines
      .reapSources()
      .find((source) => source.kind === 'testMachines teardown')!
    for (const id of await teardown.due(0)) await teardown.reap(id)
    assert.equal(r.machines.row(made.id)!.state, 'destroyed')
    assert.deepEqual(r.releases, [[made.id, 'destroy', false]])
    assert.deepEqual(
      leasesOf(r).map((row) => [row.holder, row.release_via]),
      [[made.id, 'destroy']],
    )
    assert.equal(r.machines.get(lease, made.id).address, undefined)
    // A create the provider fails: the machine is destroyed create-failed,
    // and its lease with it.
    r.failCreate.error = new ProviderError('the clone failed', 'other')
    const failed = await r.machines.create(lease, ubuntu({ publicIp: true }))
    assert.equal(failed.address, '198.51.100.136')
    await until(
      () => r.machines.row(failed.id)?.state === 'destroyed',
      'the failed machine destroyed',
    )
    assert.match(r.machines.row(failed.id)!.reason!, /^create-failed: /)
    assert.deepEqual(r.releases.at(-1), [failed.id, 'create-failed', false])
    assert.deepEqual(
      r.addresses.free(HOST),
      ADDRESSES.map((entry) => entry.ip),
    )
  })

  it('U3.4 a create whose link dropped keeps its lease until the node has destroyed the VM by name', async () => {
    const r = await rig()
    // Every attempt's link drops: the node may be making the VM still.
    r.failCreate.error = new ProviderError('The link closed', 'unavailable')
    r.fake.failing.destroy = new Error(
      'mason-m0-x is still being made; it is removed once it is, so ask again',
    )
    const made = await r.machines.create(lease, ubuntu({ publicIp: true }))
    await until(
      () => r.machines.row(made.id)?.state === 'destroying',
      'the machine given up on',
    )
    await r.machines.settled(made.id)
    assert.equal(r.machines.row(made.id)!.state, 'destroying')
    assert.equal(
      r.addresses.addressOf({ kind: 'test', id: made.id })?.ip,
      made.address,
    )
    assert.deepEqual(r.releases, [])
    // The teardown's retry destroys it by name; then the address is free.
    delete r.fake.failing.destroy
    const teardown = r.machines
      .reapSources()
      .find((source) => source.kind === 'testMachines teardown')!
    for (const id of await teardown.due(0)) await teardown.reap(id)
    assert.equal(r.machines.row(made.id)!.state, 'destroyed')
    assert.deepEqual(r.releases, [[made.id, 'create-failed', false]])
  })

  it('U3.4 a create whose link closed, which the node may have made, is destroyed by name before its lease goes, and waits while its host is not known', async () => {
    const r = await rig()
    // The node makes the VM, but the link drops before it answers, and
    // the host is not known when the teardown runs (its worker restarting):
    // the teardown fails, and the address stays leased.
    const name = r.host.name
    const listed = r.host as { name: string }
    r.fake.create = async (spec): Promise<never> => {
      r.fake.add({ name: spec.name })
      // No provider by its name: as while it reports no VM-host facts.
      listed.name = 'gone'
      return await Promise.reject(new LinkError('Link closed', 'closed'))
    }
    const made = await r.machines.create(lease, ubuntu({ publicIp: true }))
    await until(
      () => r.machines.row(made.id)?.state === 'destroying',
      'the machine given up on',
    )
    await r.machines.settled(made.id)
    assert.equal(r.machines.row(made.id)!.state, 'destroying')
    assert(r.fake.vms.has(`mason-m0-${made.id}`))
    assert.deepEqual(r.releases, [])
    // Known again: the teardown's retry destroys the VM, then frees it.
    listed.name = name
    const teardown = r.machines
      .reapSources()
      .find((source) => source.kind === 'testMachines teardown')!
    for (const id of await teardown.due(0)) await teardown.reap(id)
    assert.equal(r.machines.row(made.id)!.state, 'destroyed')
    assert.equal(r.fake.vms.has(`mason-m0-${made.id}`), false)
    assert.deepEqual(r.releases, [[made.id, 'create-failed', false]])
  })

  it('U3.2, U3.8 creates past the last free address are 422, a full host gives way to a droplet, and a destroy then a create gets the released address', async () => {
    const r = await rig()
    const first = await r.machines.create(lease, ubuntu({ publicIp: true }))
    await r.machines.create(lease, ubuntu({ publicIp: true }))
    // Two creates race for the last address: one wins, one is refused.
    const raced = await Promise.allSettled([
      r.machines.create(lease, ubuntu({ publicIp: true })),
      r.machines.create(lease, ubuntu({ publicIp: true })),
    ])
    const won = raced.filter((result) => result.status === 'fulfilled')
    const lost = raced.filter((result) => result.status === 'rejected')
    assert.equal(won.length, 1)
    assert.equal(won[0]!.value.address, '198.51.100.173')
    assert.equal(lost.length, 1)
    const refusal = lost[0]!.reason as MachineRefusal
    assert(refusal instanceof MachineRefusal)
    assert.deepEqual(
      [refusal.status, refusal.message],
      [
        422,
        'No free public address in a region that offers ubuntu 24.04 in the tester pools',
      ],
    )
    assert.equal(
      (
        r.database.db
          .prepare('SELECT COUNT(*) AS n FROM test_machines')
          .get() as { n: number }
      ).n,
      3,
    )
    // A full host and a droplet account: the droplet, with no lease.
    r.droplet.offers = [
      {
        ...vmHostOffers(vmh4(), 'vmh4', [POOL])[0]!,
        pool: undefined,
        hostRoom: undefined,
        region: 'fra1',
        image: 'ubuntu-24-04-x64',
        reach: 'inbound',
        sizes: [
          {
            slug: 's-1vcpu-1gb',
            cores: 1,
            memoryGb: 1,
            diskGb: 25,
            priceHourly: 0.00893,
            cpuClass: 'regular',
          },
        ],
      },
    ]
    const elsewhere = await r.machines.create(lease, ubuntu({ publicIp: true }))
    assert.deepEqual(
      [elsewhere.provider, elsewhere.region],
      ['digitalocean do-a', 'fra1'],
    )
    assert.equal(r.droplet.made[0]!.wan, undefined)
    assert.equal(leasesOf(r).length, 3)
    r.droplet.offers = undefined
    // A destroy, then at once a create: it gets the address just released.
    await r.machines.destroy(lease, first.id)
    await r.machines.settled(first.id)
    const next = await r.machines.create(lease, ubuntu({ publicIp: true }))
    assert.equal(next.address, '198.51.100.135')
  })

  it('U3.19 a host whose datacenter firewall is off offers no address: a publicIp request goes to a droplet, and one without stays on the host', async () => {
    const r = await rig()
    const off = firewallOff('vmh4')
    r.fake.reported = {
      ...vmh4(),
      wan: { ...vmh4().wan!, cidr: null, gateway: null, refusal: off },
    }
    assert.deepEqual(r.addresses.free(HOST), [])
    r.droplet.offers = [
      {
        ...vmHostOffers(vmh4(), 'vmh4', [POOL])[0]!,
        pool: undefined,
        hostRoom: undefined,
        region: 'fra1',
        image: 'ubuntu-24-04-x64',
        reach: 'inbound',
        sizes: [
          {
            slug: 's-1vcpu-1gb',
            cores: 1,
            memoryGb: 1,
            diskGb: 25,
            priceHourly: 0.00893,
            cpuClass: 'regular',
          },
        ],
      },
    ]
    const elsewhere = await r.machines.create(lease, ubuntu({ publicIp: true }))
    assert.deepEqual(
      [elsewhere.provider, elsewhere.region],
      ['digitalocean do-a', 'fra1'],
    )
    assert.equal(r.droplet.made[0]!.wan, undefined)
    assert.equal(r.specs.length, 0)
    const plain = await r.machines.create(lease, ubuntu())
    assert.notEqual(plain.provider, 'digitalocean do-a')
    assert.equal(r.specs.length, 1)
    assert.equal(r.specs[0]!.wan, undefined)
    assert.equal(leasesOf(r).length, 0)
  })

  it('U3.11 a machine made from a snapshot of a public-address machine takes its own lease, or none without publicIp', async () => {
    const r = await rig()
    const source = await r.machines.create(lease, ubuntu({ publicIp: true }))
    await ready(r, source.id)
    const vm = `mason-m0-${source.id}`
    await r.fake.stop(vm)
    await r.fake.snapshot(vm, 'mason-tm-m0-ts-1', { keep: true })
    // The snapshot holds no address of its own.
    assert.equal(r.fake.vms.get('mason-tm-m0-ts-1')!.wanIp, undefined)
    const offer = vmHostOffers(vmh4(), 'vmh4', [POOL])[0]!
    const host = r.host
    r.machines.useSnapshots({
      resolveFrom: async (
        _snapshot,
        request,
        accept,
      ): Promise<{ snapshot: string; choose: Choose }> =>
        await Promise.resolve({
          snapshot: 'ts-1',
          choose: chooser(
            {
              os: 'ubuntu',
              version: '24.04',
              ...(request.publicIp == null
                ? {}
                : { publicIp: request.publicIp }),
            },
            {
              answered: [
                {
                  provider: host,
                  catalog: {
                    offers: [{ ...offer, image: 'mason-tm-m0-ts-1' }],
                    skipped: 0,
                  },
                },
              ],
              failed: [],
              pools: [POOL.name],
            },
            [],
            accept,
          ),
        }),
      use: (): void => undefined,
      find: (): { account: string } => ({ account: ACCOUNT }),
    } satisfies SnapshotUse)
    const copy = await r.machines.create(lease, {
      fromSnapshot: 'ts-1',
      ttlMinutes: 30,
      purpose: 'U3',
      publicIp: true,
    })
    assert.equal(copy.address, '198.51.100.136')
    await until(() => r.fake.created.length === 2, 'the clone made')
    assert.deepEqual(r.fake.created[1]!.from, 'mason-tm-m0-ts-1')
    assert.deepEqual(r.fake.created[1]!.wan, {
      ip: '198.51.100.136',
      inbound: 'open',
    })
    const plain = await r.machines.create(lease, {
      fromSnapshot: 'ts-1',
      ttlMinutes: 30,
      purpose: 'U3',
    })
    assert.equal(plain.address, undefined)
    assert.equal(plain.capabilities.publicIp, false)
    await until(() => r.fake.created.length === 3, 'the second clone made')
    assert.equal(r.fake.created[2]!.wan, undefined)
    assert.equal(r.fake.vms.get(`mason-m0-${plain.id}`)!.wanIp, undefined)
  })

  it('U3.15 the listing reads every lease in one query and shows the address on the leased machines only', async () => {
    const r = await rig()
    const insert = r.database.db.prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,host_key,machine_key,state,created_at,expires_at)
       VALUES(?,'key:k1','test','[]','{}','ubuntu','24.04','x64','proxmox',?,'local-vmh4','1c-1g-10d',1,1,10,0,'{}','inbound',?,?,'h','m','ready',?,?)`,
    )
    for (let i = 0; i < 50; i++) {
      const id = `tm-list${String(i).padStart(5, '0')}`
      insert.run(
        id,
        ACCOUNT,
        `mason-m0-${id}`,
        `vm:mason-m0-${id}`,
        i,
        10_000_000_000_000,
      )
      if (i % 20 === 7) r.addresses.lease(HOST, { kind: 'test', id })
    }
    r.prepared.length = 0
    const listed = r.machines.list(lease, true)
    assert.equal(listed.length, 50)
    assert.equal(
      r.prepared.filter((sql) => sql.includes('host_address_leases')).length,
      1,
    )
    assert.deepEqual(
      listed
        .filter((machine) => machine.address != null)
        .map((machine) => [machine.id, machine.address]),
      [
        ['tm-list00047', '198.51.100.173'],
        ['tm-list00027', '198.51.100.136'],
        ['tm-list00007', '198.51.100.135'],
      ],
    )
  })

  it('U4.5, U4.14, U3.9 a request naming or labelling a host pair is made on its host with the pair’s address; publicIp never takes a pool pair’s', async () => {
    const r = await rig({ pairs: true })
    const pairs = r.pairs!
    await pairs.import(localOperator, {
      names: ['sample1.example-ip.test', 'sample3.example-ip.test'],
    })
    pairs.setLabels(localOperator, 'sample3.example-ip.test', {
      labels: ['ci'],
    })
    // publicIp takes the one address no pair keeps, then none is left.
    const open = await r.machines.create(lease, ubuntu({ publicIp: true }))
    assert.equal(open.address, '198.51.100.173')
    await assert.rejects(
      r.machines.create(lease, ubuntu({ publicIp: true })),
      (error: unknown) =>
        error instanceof MachineRefusal &&
        error.status === 422 &&
        error.message ===
          'No free public address in a region that offers ubuntu 24.04 in the tester pools',
    )
    // By name: the pair's address, its MAC, and the pair's environment.
    const named = await r.machines.create(
      lease,
      ubuntu({
        addressPair: true,
        addressPairName: 'sample1.example-ip.test',
        initScript: '#!/bin/bash\necho "$MASON_ADDRESS_NAME"\n',
      }),
    )
    assert.deepEqual(
      [
        named.provider,
        named.address,
        named.capabilities.publicIp,
        named.addressPair,
      ],
      [
        'proxmox host:fake-vm-host',
        '198.51.100.136',
        true,
        { name: 'sample1.example-ip.test', ip: '198.51.100.136' },
      ],
    )
    assert.equal(stored(r, named.id).publicIp, true)
    await ready(r, named.id)
    const made = r.fake.created.find(
      (vm) => vm.name === `mason-m0-${named.id}`,
    )!
    assert.deepEqual(made.wan, { ip: '198.51.100.136', inbound: 'open' })
    assert.deepEqual(
      r.fake.vms.get(`mason-m0-${named.id}`)!.wanIp,
      '198.51.100.136',
    )
    assert(
      r.machine.commands.includes(
        "env MASON_ADDRESS_NAME='sample1.example-ip.test' MASON_ADDRESS_IP='198.51.100.136' MASON_PUBLIC_IP='198.51.100.136' bash -l -c '/root/.mason-init'",
      ),
      r.machine.commands.join('\n'),
    )
    // Attached on the VM, asking DigitalOcean nothing.
    assert.deepEqual(
      [pairs.claimOf(named.id)?.state, pairs.claimOf(named.id)?.droplet],
      ['assigned', `mason-m0-${named.id}`],
    )
    assert.deepEqual(r.cloud!.ipCalls, [])
    // Taken: by name it is 422; by label, the labelled one.
    await assert.rejects(
      r.machines.create(
        lease,
        ubuntu({
          addressPair: true,
          addressPairName: 'sample1.example-ip.test',
        }),
      ),
      /Address pair sample1.example-ip.test is assigned/,
    )
    const labelled = await r.machines.create(
      lease,
      ubuntu({ addressPair: true, addressPairLabel: 'ci' }),
    )
    assert.equal(labelled.address, '198.51.100.135')
    await assert.rejects(
      r.machines.create(lease, ubuntu({ addressPair: true })),
      /No free address pair in a region that offers ubuntu 24.04/,
    )
    assert.deepEqual(
      leasesOf(r).map((row) => [row.ip, row.holder, row.pair]),
      [
        ['198.51.100.173', open.id, null],
        ['198.51.100.136', named.id, 'sample1.example-ip.test'],
        ['198.51.100.135', labelled.id, 'sample3.example-ip.test'],
      ],
    )
    // The claim and release routes refuse it.
    await assert.rejects(
      pairs.release(lease, named.id),
      new RegExp(
        `Machine ${named.id} is on a VM host: its address is set when it is made`,
      ),
    )
    // The same for a machine with a public address and no pair.
    await assert.rejects(
      pairs.claim(lease, open.id, undefined),
      new RegExp(
        `Machine ${open.id} is on a VM host: its address is set when it is made`,
      ),
    )
  })

  it('U4.8 a host pair stays assigned from its teardown until its VM is gone, then the next request for it gets the same address', async () => {
    const r = await rig({ pairs: true })
    const pairs = r.pairs!
    await pairs.import(localOperator, { names: ['sample1.example-ip.test'] })
    const request = ubuntu({
      addressPair: true,
      addressPairName: 'sample1.example-ip.test',
    })
    const first = await r.machines.create(lease, request)
    await ready(r, first.id)
    // The node does not answer the destroy: the claim closes, the lease stays.
    r.fake.failing.destroy = new Error('pvesh timed out')
    await r.machines.destroy(lease, first.id)
    await r.machines.settled(first.id)
    await until(() => pairs.claimOf(first.id) == null, 'the claim closed')
    const state = (): [string, string | undefined] => {
      const pair = pairs.list(false).pairs[0]!
      return [pair.state, pair.machine]
    }
    assert.deepEqual(state(), ['assigned', first.id])
    await assert.rejects(
      r.machines.create(lease, request),
      (error: unknown) =>
        error instanceof MachineRefusal &&
        error.status === 422 &&
        error.message === 'Address pair sample1.example-ip.test is assigned',
    )
    // The teardown's retry destroys the VM: the pair is free again.
    delete r.fake.failing.destroy
    const teardown = r.machines
      .reapSources()
      .find((source) => source.kind === 'testMachines teardown')!
    for (const id of await teardown.due(0)) await teardown.reap(id)
    assert.equal(r.machines.row(first.id)!.state, 'destroyed')
    assert.deepEqual(state(), ['free', undefined])
    const second = await r.machines.create(lease, request)
    assert.equal(second.address, '198.51.100.136')
    await ready(r, second.id)
    assert.deepEqual(
      r.fake.vms.get(`mason-m0-${second.id}`)!.wanIp,
      '198.51.100.136',
    )
    assert.deepEqual(r.cloud!.ipCalls, [])
  })
})
