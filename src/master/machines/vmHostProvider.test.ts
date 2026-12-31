import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { LinkError } from '../../link/link.js'
import type {
  ProxmoxFacts,
  TartFacts,
  VmImageOffer,
} from '../../shared/api/vmHosts.js'
import { FakeMachine } from '../../test/fakeMachine.js'
import { FakeVmHost } from '../../test/fakeVmHost.js'
import {
  cloneIdentity,
  LINUX_MACHINE_ID_RESET,
  MACOS_BEFORE_COPY,
  MACOS_UPDATE_PROMPTS_OFF,
} from '../../vmhost/identity.js'
import type { CloudAccount } from '../cloud/accounts.js'
import {
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import {
  firstBootError,
  firstBootStatus,
  IdentityResetFailed,
  proxmoxFirstBoot,
  VmHostProvider,
} from '../cloud/vmhost.js'
import { MasterDatabase } from '../database.js'
import { OnwardConnections } from '../relay/onward.js'
import type { Actor } from '../roles.js'
import { VmHostUnavailable, type RemoteVmHost } from '../vmhosts.js'
import { readinessCommand } from './bootstrap.js'
import { PoolsFull, resolve } from './catalog.js'
import { TestMachines } from './machines.js'
import {
  MachineProviders,
  providerLabel,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
  type TesterPool,
} from './providers.js'
import { testMachinesArea } from './settings.js'
import { CloudSpend } from './spend.js'
import {
  hostRegion,
  vmHostMachineProvider,
  vmHostOffers,
} from './vmHostProvider.js'
import { hostPool } from '../../test/testerPools.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'tmvm-'),
  )

const image = (
  id: string,
  os: 'linux' | 'darwin',
  minDiskGb: number,
): VmImageOffer => ({
  id,
  label: id,
  os,
  ref: `ghcr.io/cirruslabs/${id}:latest`,
  minDiskGb,
  pulled: true,
})

/** macmini's facts: 10 cores, 58 GB, 290 GB of disk free, Tart installed. */
const tart = (extra: Partial<TartFacts> = {}): TartFacts => ({
  backend: 'tart',
  tartVersion: '2.43.0',
  brew: true,
  cores: 10,
  freeCores: 10,
  memoryGb: 64,
  subscribableGb: 58,
  freeMemoryGb: 58,
  keptGb: 6,
  diskGb: 994,
  freeDiskGb: 290,
  macosGuests: 0,
  maxMacosGuests: 2,
  vms: [],
  images: [
    image('ubuntu', 'linux', 20),
    image('debian', 'linux', 20),
    image('macos-tahoe-base', 'darwin', 50),
  ],
  ...extra,
})

/** lanpve2's facts: 12 cores, 5 for Mason, one Ubuntu template. */
const proxmox = (extra: Partial<ProxmoxFacts> = {}): ProxmoxFacts => ({
  backend: 'proxmox',
  pveVersion: '9.1.1',
  node: 'lanpve2',
  cluster: null,
  arch: 'x64',
  setUp: true,
  storage: 'local-zfs',
  bridge: 'vmbr0',
  storages: [],
  bridges: ['vmbr0'],
  cores: 12,
  freeCores: 12,
  maxCpus: 5,
  memoryGb: 62,
  subscribableGb: 29,
  freeMemoryGb: 29,
  keptGb: 13,
  zfsCacheGb: 6,
  diskGb: 900,
  freeDiskGb: 40,
  vms: [],
  images: [
    {
      id: '109',
      label: 'Ubuntu 24.04',
      os: 'linux',
      ref: 'mason-ubuntu-2404',
      minDiskGb: 4,
      pulled: true,
    },
    {
      id: '120',
      label: 'someone else’s',
      os: 'linux',
      ref: 'mason-centos',
      minDiskGb: 10,
      pulled: true,
    },
  ],
  distros: [],
  ...extra,
})

/** A Mac's Linux and macOS pools. */
const MAC_POOLS = [
  hostPool('linux', { cpus: 2, memoryGb: 4 }),
  hostPool('macs', { macos: true, cpus: 2, memoryGb: 4, diskGb: 50 }),
]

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
    await delay(10)
  }
}

const vmHost = (fake: FakeVmHost): RemoteVmHost =>
  fake as unknown as RemoteVmHost

describe('Test machines on VM hosts', () => {
  /** An offer's platform, image, pool, size and whether its host is full. */
  const brief = (offers: PlatformOffer[]): string[] =>
    offers.map(
      (offer) =>
        `${offer.pool}: ${offer.os} ${offer.version} ${offer.arch}${offer.lts === true ? ' lts' : ''} ${offer.image} ${offer.sizes.map((size) => `${size.slug} $${size.priceHourly}`).join(' ')}${offer.hostFull === true ? ' full' : ''}`,
    )
  const on = (
    name: string,
    offers: PlatformOffer[],
  ): { provider: MachineProvider; catalog: PlatformCatalog } => ({
    provider: { name, account: 'host:fp' } as MachineProvider,
    catalog: { offers, skipped: 0 },
  })

  it('U8 names a host’s region, and offers each pool’s one size at $0', () => {
    assert.equal(hostRegion('macmini'), 'local-macmini')
    assert.equal(hostRegion('Paul’s MacBook Pro'), 'local-paul-s-macbook-pro')
    assert.equal(hostRegion('—'), 'local-host')
    assert.equal(hostRegion('x'.repeat(60)), `local-${'x'.repeat(34)}`)
    const pools = [
      hostPool('small', { cpus: 2, memoryGb: 4 }),
      hostPool('large', { cpus: 8, memoryGb: 16, diskGb: 45 }),
    ]
    const offers = vmHostOffers(tart(), 'macmini', pools)
    assert.deepEqual(brief(offers), [
      'small: ubuntu 24.04 arm64 lts ubuntu 2c-4g-20d $0',
      'large: ubuntu 24.04 arm64 lts ubuntu 8c-16g-45d $0',
    ])
    assert.deepEqual(offers[0]!.sizes, [
      {
        slug: '2c-4g-20d',
        cores: 2,
        memoryGb: 4,
        diskGb: 20,
        priceHourly: 0,
        cpuClass: 'regular',
      },
    ])
    assert.deepEqual(
      [offers[0]!.region, offers[0]!.reach],
      ['local-macmini', 'inbound'],
    )
    assert.deepEqual(offers[0]!.capabilities, {
      publicIp: false,
      addressPair: false,
      snapshot: true,
    })
    assert.deepEqual(vmHostOffers(tart(), 'macmini', []), [])
    // A request gets the smallest pool that meets it, in the pool's size.
    const size = (request: Record<string, number>): string => {
      const { answer } = resolve(
        { os: 'ubuntu', version: '*', arch: 'arm64', ...request },
        { answered: [on('tart', offers)], pools: ['small', 'large'] },
      )
      return `${answer.pool} ${answer.size} ${answer.region} ${answer.provider}`
    }
    assert.equal(size({}), 'small 2c-4g-20d local-macmini tart host:fp')
    assert.equal(
      size({ minCores: 3 }),
      'large 8c-16g-45d local-macmini tart host:fp',
    )
    assert.throws(() => size({ minCores: 9 }), {
      message: 'No size has 9 cores for ubuntu 24.04 in the tester pools',
    })
  })

  it('U8 a macOS pool offers macOS only, and any other pool Linux only; none smaller than macOS needs, none without Tart', () => {
    const linux = hostPool('linux', { diskGb: 90, cpus: 4, memoryGb: 8 })
    const mac = hostPool('mac', {
      macos: true,
      cpus: 2,
      memoryGb: 4,
      diskGb: 50,
    })
    const both = [linux, mac]
    assert.deepEqual(brief(vmHostOffers(tart(), 'macmini', both)), [
      'linux: ubuntu 24.04 arm64 lts ubuntu 4c-8g-90d $0',
      'mac: macos 26 arm64 macos-tahoe-base 2c-4g-50d $0',
    ])
    // Two macOS VMs, Apple's limit, fill the Mac for macOS alone.
    assert.deepEqual(
      brief(vmHostOffers(tart({ macosGuests: 2 }), 'macmini', both)),
      [
        'linux: ubuntu 24.04 arm64 lts ubuntu 4c-8g-90d $0',
        'mac: macos 26 arm64 macos-tahoe-base 2c-4g-50d $0 full',
      ],
    )
    assert.deepEqual(
      vmHostOffers(tart({ tartVersion: null }), 'macmini', both),
      [],
    )
    // Less than macOS runs with, or than the image's disk: no offer.
    for (const small of [{ cpus: 1 }, { memoryGb: 3 }, { diskGb: 40 }])
      assert.deepEqual(
        vmHostOffers(tart(), 'macmini', [
          hostPool('mac', {
            macos: true,
            cpus: 2,
            memoryGb: 4,
            diskGb: 50,
            ...small,
          }),
        ]),
        [],
      )
  })

  it('U8 a host with too little free is full, and one too small in total offers nothing', () => {
    const pool = hostPool('vms', { cpus: 4, memoryGb: 18, diskGb: 40 })
    const offers = (extra: Partial<ProxmoxFacts>): string[] =>
      brief(vmHostOffers(proxmox(extra), 'lanpve2', [pool]))
    const free = 'vms: ubuntu 24.04 x64 lts 109 4c-18g-40d $0'
    assert.deepEqual(offers({}), [free])
    assert.deepEqual(
      offers({ freeCores: 4, freeMemoryGb: 18, freeDiskGb: 40 }),
      [free],
    )
    assert.deepEqual(offers({ freeCores: 3 }), [`${free} full`])
    assert.deepEqual(offers({ freeMemoryGb: 17 }), [`${free} full`])
    assert.deepEqual(offers({ freeDiskGb: 30 }), [`${free} full`])
    // More than a Mason VM may have, or than Mason may use, whatever is free.
    assert.deepEqual(offers({ maxCpus: 3 }), [])
    assert.deepEqual(offers({ subscribableGb: 17 }), [])
    assert.deepEqual(offers({ diskGb: 39, freeDiskGb: 39 }), [])
    // Storage the host could not read is no room now, not too little ever.
    assert.deepEqual(offers({ diskGb: 0, freeDiskGb: 0 }), [`${free} full`])
    assert.deepEqual(offers({ setUp: false }), [])

    // A request passes over the full host to the next pool, or is told of it.
    const full = vmHostOffers(proxmox({ freeCores: 3 }), 'lanpve2', [pool])
    const paid: PlatformOffer = {
      ...full[0]!,
      hostFull: undefined,
      pool: 'droplets',
      region: 'sfo3',
      sizes: [{ ...full[0]!.sizes[0]!, slug: 's-4', priceHourly: 0.05 }],
    }
    const request = { os: 'ubuntu', version: '*' }
    const pools = ['vms', 'droplets']
    const answer = (
      offers: PlatformOffer[],
      full?: Map<string, number>,
    ): string | undefined =>
      resolve(
        request,
        { answered: [on('proxmox', offers)], pools },
        [],
        undefined,
        full,
      ).answer.pool
    assert.equal(answer([...full, paid], new Map()), 'droplets')
    // What a request would get ignores how full the pools are.
    assert.equal(answer([...full, paid]), 'vms')
    assert.throws(
      () => answer(full, new Map()),
      (error: unknown) =>
        error instanceof PoolsFull &&
        error.message === "No room for this test machine: vms's host is full",
    )
  })

  it('U6.4 makes, lists, reaches and destroys a VM named for the master and the machine, through the pools’ provider', async () => {
    const fake = new FakeVmHost(root())
    fake.reported = tart()
    let clock = 0
    let asked = 0
    const facts = fake.facts.bind(fake)
    fake.facts = async (): ReturnType<FakeVmHost['facts']> => {
      asked++
      return await facts()
    }
    const cloud = new VmHostProvider(vmHost(fake), { now: (): number => clock })
    const provider = vmHostMachineProvider(cloud, 'macmini', 'm0')
    const pools = MAC_POOLS
    try {
      assert.deepEqual(
        [provider.name, provider.account],
        ['tart', 'host:fake-vm-host'],
      )
      // Requests at once, or within 5 s, share one read of the host's facts.
      const [catalog] = await Promise.all([
        provider.platforms(pools),
        provider.platforms(pools),
        provider.platforms(pools),
      ])
      clock += 4999
      await provider.platforms(pools)
      assert.equal(asked, 1)
      clock += 1
      await provider.platforms(pools)
      assert.equal(asked, 2)
      // A failed read is asked again by the next caller.
      clock += 5000
      fake.online = false
      await assert.rejects(provider.platforms(pools), /offline/)
      fake.online = true
      await provider.platforms(pools)
      assert.equal(asked, 4)
      assert.deepEqual(
        catalog.offers.map((offer) => offer.os),
        ['ubuntu', 'macos'],
      )
      const spec: MachineSpec = {
        name: 'tm-abc',
        region: 'local-macmini',
        size: '2c-2g-20d',
        image: 'ubuntu',
        tags: ['mason-tm', 'mason-tm-m0'],
        userData: 'echo tm-abc > /etc/mason-machine\n',
      }
      const made = await provider.create(spec, catalog.offers[0]!)
      assert.deepEqual(
        [made.id, made.name, made.status],
        ['mason-m0-tm-abc', 'tm-abc', 'new'],
      )
      assert.deepEqual(fake.created.at(-1), {
        name: 'mason-m0-tm-abc',
        image: 'ubuntu',
        cpus: 2,
        memoryGb: 2,
        diskGb: 20,
      })
      // Active once its first-boot script ran over SSH as root, on port 22.
      let got: ProviderMachine | undefined
      for (let tries = 0; got?.status !== 'active' && tries < 100; tries++) {
        got = await provider.get('mason-m0-tm-abc')
        await delay(5)
      }
      assert.deepEqual(
        [got!.status, got!.address, got!.port],
        ['active', 'vm:mason-m0-tm-abc', 22],
      )
      // First an identity of its own: a new machine ID, its name as host name.
      assert.deepEqual(
        fake.scripts.slice(-2).map((entry) => [entry.script, entry.asRoot]),
        [
          [cloneIdentity('linux', 'mason-m0-tm-abc'), true],
          [spec.userData, true],
        ],
      )
      assert.equal(fake.vms.get('mason-m0-tm-abc')!.hostName, 'mason-m0-tm-abc')
      // An identity that cannot be set is a failed setup; its first boot never runs.
      fake.failIdentity = 'mv: cannot move: Read-only file system'
      await provider.create(
        { ...spec, name: 'tm-bad', tags: ['mason-tm', 'mason-tm-m0'] },
        catalog.offers[0]!,
      )
      let failed: unknown
      for (let tries = 0; failed == null && tries < 100; tries++) {
        await provider.get('mason-m0-tm-bad').catch((error: unknown) => {
          failed = error
        })
        await delay(5)
      }
      assert(failed instanceof ProviderError, String(failed))
      assert.equal(
        (failed as ProviderError).message,
        'Its identity could not be set (1): mv: cannot move: Read-only file system',
      )
      assert.equal(
        fake.scripts.filter((entry) => entry.name === 'mason-m0-tm-bad').length,
        1,
      )
      fake.failIdentity = undefined
      await provider.destroy('mason-m0-tm-bad')
      // A Mac's identity runs as admin, and keeps update prompts off its screen.
      await provider.create(
        {
          ...spec,
          name: 'tm-mac',
          image: 'macos-tahoe-base',
          size: '2c-4g-50d',
        },
        catalog.offers[1]!,
      )
      await until(
        () => fake.scripts.some((entry) => entry.name === 'mason-m0-tm-mac'),
        'the Mac’s first script',
      )
      assert.deepEqual(
        fake.scripts.find((entry) => entry.name === 'mason-m0-tm-mac'),
        {
          name: 'mason-m0-tm-mac',
          script:
            cloneIdentity('darwin', 'mason-m0-tm-mac') +
            MACOS_UPDATE_PROMPTS_OFF,
          asRoot: false,
        },
      )
      await provider.destroy('mason-m0-tm-mac')
      // Listed by the master's tag, under the machine's id; a pool's VM is not one.
      fake.add({ name: 'mason-m0-pool-1' })
      fake.add({ name: 'mason-m9-tm-xyz' })
      const listed = await provider.list('mason-tm-m0')
      assert.deepEqual(
        listed.map((entry) => [entry.id, entry.name, entry.port]),
        [['mason-m0-tm-abc', 'tm-abc', 22]],
      )
      assert.deepEqual(await provider.list('mason-tm'), [])
      assert.equal(await provider.priceHourly('2c-2g-20d'), 0)
      // Its port is reached through the host.
      assert.throws(
        () => provider.tunnel!('mason-m0-tm-abc', 22),
        /has nothing on port 22/,
      )
      assert.deepEqual(fake.tunnels.at(-1), ['mason-m0-tm-abc', 22, false])
      await provider.destroy('mason-m0-tm-abc')
      assert.equal(await provider.get('mason-m0-tm-abc'), undefined)
      // A Proxmox node's provider is named for it.
      const node = Object.assign(new FakeVmHost(root()), {
        backend: (): 'proxmox' => 'proxmox' as const,
      })
      assert.equal(
        vmHostMachineProvider(
          new VmHostProvider(node as unknown as RemoteVmHost),
          'lanpve2',
          'm0',
        ).name,
        'proxmox',
      )
    } finally {
      await fake.close()
    }
  })

  it('U6.5 snapshots a stopped VM and keeps it, after clearing a Linux machine ID, and restores and restarts it', async () => {
    const fake = new FakeVmHost(root())
    const cloud = new VmHostProvider(vmHost(fake))
    try {
      fake.add({ name: 'mason-m0-tm-a', machineId: 'id-a' })
      fake.add({ name: 'mason-m0-tm-mac', os: 'darwin' })
      // A running VM is not copied: a stop snapshot turns it off first.
      await assert.rejects(
        cloud.startSnapshot('mason-m0-tm-a', 'mason-tm-m0-s1'),
        (error: unknown) =>
          error instanceof ProviderError && /mode stop/.test(error.message),
      )
      await cloud.shutdown('mason-m0-tm-a')
      assert.deepEqual(fake.scripts.at(-1), {
        name: 'mason-m0-tm-a',
        script: LINUX_MACHINE_ID_RESET,
        asRoot: true,
      })
      assert.deepEqual(
        [
          fake.vms.get('mason-m0-tm-a')!.machineId,
          fake.vms.get('mason-m0-tm-a')!.state,
        ],
        ['', 'stopped'],
      )
      // A macOS VM keeps its identity (each clone gets a new serial number);
      // only Setup Assistant is kept off its clones' logins,
      // before a pool's snapshot and a test machine's alike.
      await cloud.resetIdentity('mason-m0-tm-mac')
      assert.deepEqual(fake.scripts.at(-1), {
        name: 'mason-m0-tm-mac',
        script: MACOS_BEFORE_COPY,
        asRoot: false,
      })
      const before = fake.scripts.length
      await cloud.shutdown('mason-m0-tm-mac')
      assert.equal(fake.scripts.length, before + 1)
      assert.deepEqual(fake.scripts.at(-1), {
        name: 'mason-m0-tm-mac',
        script: MACOS_BEFORE_COPY,
        asRoot: false,
      })
      assert.equal(fake.vms.get('mason-m0-tm-mac')!.state, 'stopped')
      // A failed reset fails the shutdown, which the snapshot answers with a power-off.
      fake.add({ name: 'mason-m0-tm-b' })
      fake.failReset = true
      await assert.rejects(
        cloud.shutdown('mason-m0-tm-b'),
        /The machine ID reset exited 1: read-only file system/,
      )
      fake.failReset = false
      // So does a reset that cannot run at all: no SSH login or guest agent.
      fake.failing.provision = new Error(
        "mason-m0-tm-b's guest agent did not answer: 500 QEMU guest agent is not running",
      )
      await assert.rejects(
        cloud.shutdown('mason-m0-tm-b'),
        (error: unknown) =>
          error instanceof IdentityResetFailed &&
          /did not run: .*guest agent did not answer/.test(error.message),
      )
      delete fake.failing.provision
      assert.equal(fake.vms.get('mason-m0-tm-b')!.state, 'running')
      const action = await cloud.startSnapshot(
        'mason-m0-tm-a',
        'mason-tm-m0-s1',
      )
      assert.match(action.actionId, /^vmhost-\d+-\d+$/)
      await cloud.waitAction(action.actionId)
      assert.equal(fake.vms.get('mason-tm-m0-s1')!.snapshot, true)
      assert.equal(fake.vms.get('mason-m0-tm-a')!.state, 'stopped')
      assert.deepEqual(
        (await cloud.snapshots()).map((entry) => entry.name),
        ['mason-tm-m0-s1'],
      )
      // An action this provider did not start, as after a master restart, fails.
      await assert.rejects(
        cloud.waitAction(action.actionId),
        /cut off by a master restart/,
      )
      // Off, then on again.
      assert.equal((await cloud.get('mason-m0-tm-a'))!.status, 'off')
      await cloud.powerOn('mason-m0-tm-a')
      assert.deepEqual(fake.started, ['mason-m0-tm-a'])
      assert.equal((await cloud.get('mason-m0-tm-a'))!.status, 'active')
      // Restored in place: the VM's name, the snapshot's disk, a new MAC address.
      const mac = fake.vms.get('mason-m0-tm-a')!.mac
      const restore = await cloud.startRestore(
        'mason-m0-tm-a',
        'mason-tm-m0-s1',
      )
      await cloud.waitAction(restore.actionId)
      assert.deepEqual(fake.restores, [['mason-m0-tm-a', 'mason-tm-m0-s1']])
      assert.notEqual(fake.vms.get('mason-m0-tm-a')!.mac, mac)
      const missing = await cloud.startRestore('mason-m0-tm-a', 'mason-none')
      await assert.rejects(
        cloud.waitAction(missing.actionId),
        /did not make mason-none/,
      )
      // An offline host is unavailable.
      fake.online = false
      await assert.rejects(
        cloud.powerOn('mason-m0-tm-a'),
        (error: unknown) =>
          error instanceof ProviderError && error.kind === 'unavailable',
      )
      await assert.rejects(
        cloud.startSnapshot('mason-m0-tm-a', 'mason-tm-m0-s2'),
        (error: unknown) =>
          error instanceof ProviderError && error.kind === 'unavailable',
      )
      await assert.rejects(
        cloud.shutdown('mason-m0-tm-a'),
        (error: unknown) =>
          error instanceof ProviderError && error.kind === 'unavailable',
      )
    } finally {
      await fake.close()
    }
  })

  it('U6 answers the route check for the VM’s OS, with no metadata step', () => {
    const provider = vmHostMachineProvider(
      {
        host: { backend: () => 'tart', fingerprint: 'fp' },
      } as unknown as VmHostProvider,
      'macmini',
      'm0',
    )
    assert.equal(
      provider.readinessCheck?.(
        { os: 'macos', version: '15', arch: 'arm64' },
        'vm:mason-m0-tm-x',
      ),
      readinessCommand({ os: 'macos' }),
    )
    assert.equal(
      provider.readinessCheck?.(
        { os: 'ubuntu', version: '24.04', arch: 'arm64' },
        'vm:mason-m0-tm-x',
      ),
      readinessCommand({ os: 'ubuntu' }),
    )
  })

  it('U6 lists the accounts and VM hosts with a tester pool, once each in the pools’ order, and every one for machines already made', () => {
    const host = (account: string): MachineProvider =>
      ({ name: 'tart', account }) as MachineProvider
    let read = 0
    const make = (...accounts: string[]): MachineProviders =>
      new MachineProviders({
        accounts: () => [
          { id: 'do', provider: 'digitalocean' } as CloudAccount,
        ],
        testerPools: (): TesterPool[] =>
          accounts.map((account, index) => hostPool(`p${index}`, { account })),
        providerOf: () => ({}) as CloudProvider,
        vmHosts: (): MachineProvider[] => {
          read++
          return [host('host:a'), host('host:b')]
        },
      })
    const listed = (...accounts: string[]): string[] =>
      make(...accounts)
        .list()
        .map(providerLabel)
    assert.deepEqual(listed('host:b', 'do', 'host:b'), [
      'tart host:b',
      'digitalocean do',
    ])
    assert.equal(read, 1)
    assert.deepEqual(listed('host:gone'), [])
    // No pool on a host: the hosts are not read.
    read = 0
    assert.deepEqual(listed('do'), ['digitalocean do'])
    assert.deepEqual(listed(), [])
    assert.equal(read, 0)
    assert.equal(make('host:b').all().length, 3)
    assert.deepEqual([make().any(), make('do').any()], [false, true])
    // The setting no longer says where.
    const context = { actor: lease, now: 0 }
    const area = testMachinesArea()
    assert.throws(
      () => area.validate({ accounts: ['do'] }, undefined, context),
      {
        message: 'testMachines.accounts is not a setting: label a pool tester',
      },
    )
    assert.deepEqual(
      area.validate(
        { regions: ['nyc3'], maxTtlMinutes: 60 },
        undefined,
        context,
      ),
      { regions: ['nyc3'], maxTtlMinutes: 60 },
    )
  })

  it('U6.11 an x64 request goes to a Proxmox node at $0, and to DigitalOcean without one', () => {
    const doOffer: PlatformOffer = {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      lts: true,
      image: 'ubuntu-24-04-x64',
      region: 'sfo3',
      sizes: [
        {
          slug: 's-2vcpu-2gb',
          cores: 2,
          memoryGb: 2,
          diskGb: 60,
          priceHourly: 0.01786,
          cpuClass: 'regular',
        },
      ],
      capabilities: { publicIp: true, addressPair: true, snapshot: true },
      reach: 'inbound',
    }
    const digitalocean = {
      provider: { name: 'digitalocean', account: 'do' } as MachineProvider,
      catalog: { offers: [doOffer], skipped: 0 },
    }
    const lanpve2 = {
      provider: { name: 'proxmox', account: 'host:e2' } as MachineProvider,
      catalog: {
        offers: vmHostOffers(proxmox(), 'lanpve2', [
          hostPool('vms', { cpus: 2, memoryGb: 2 }),
        ]),
        skipped: 0,
      },
    }
    const request = {
      os: 'ubuntu',
      version: '*',
      minCores: 2,
      minMemoryGb: 2,
    }
    const local = resolve(request, { answered: [digitalocean, lanpve2] })
    assert.deepEqual(
      [local.answer.provider, local.answer.region, local.answer.size],
      ['proxmox host:e2', 'local-lanpve2', '2c-2g-20d'],
    )
    assert.equal(local.answer.priceHourly, 0)
    const cloud = resolve(request, { answered: [digitalocean] })
    assert.deepEqual(
      [cloud.answer.provider, cloud.answer.region, cloud.answer.size],
      ['digitalocean do', 'sfo3', 's-2vcpu-2gb'],
    )
    // A public address is DigitalOcean's alone.
    const reachable = resolve(
      { ...request, publicIp: true },
      { answered: [digitalocean, lanpve2] },
    )
    assert.equal(reachable.answer.provider, 'digitalocean do')
  })

  it('U6.12 a Proxmox VM runs its identity and first boot through cloud-init, and is active, or failed, as its guest agent reports', async () => {
    const fake = new FakeVmHost(root())
    fake.kind = 'proxmox'
    fake.add({ name: 'mason-pool-t', snapshot: true, state: 'stopped' })
    const cloud = new VmHostProvider(vmHost(fake), { firstBootPollMs: 5 })
    const spec = (name: string): MachineSpec => ({
      name,
      region: 'local-lanpve2',
      size: '2c-2g-20d',
      image: 'mason-pool-t',
      tags: [],
      userData: '#!/bin/bash\necho first boot\n',
    })
    const settle = async (id: string): Promise<unknown> => {
      for (let tries = 0; tries < 200; tries++) {
        const got = await cloud.get(id).catch((error: unknown) => error)
        if (!(got instanceof Object && 'status' in got && got.status === 'new'))
          return got
        await delay(5)
      }
      return undefined
    }
    await cloud.create(spec('mason-pool-t-1'))
    // Its cloud-init script sets its identity, then runs the pool's.
    assert.equal(
      fake.created.at(-1)!.userData,
      proxmoxFirstBoot('mason-pool-t-1', spec('x').userData),
    )
    // New while the guest agent says it runs; active once it succeeded.
    assert.equal((await cloud.get('mason-pool-t-1'))!.status, 'new')
    assert.equal(fake.scripts.at(-1)!.script, firstBootStatus('mason-pool-t-1'))
    fake.firstBoot = 'first-boot 0\nfirst boot\n'
    const active = (await settle('mason-pool-t-1')) as ProviderMachine
    assert.deepEqual(
      [active.status, active.address],
      ['active', 'vm:mason-pool-t-1'],
    )
    // A failed install or identity is a failed setup at once, with its last line.
    fake.firstBoot =
      'first-boot 1\ninstall.sh: EdgeApp/mason has no 2.5.0 release\n'
    await cloud.create(spec('mason-pool-t-2'))
    const failed = await settle('mason-pool-t-2')
    assert(failed instanceof ProviderError, String(failed))
    assert.deepEqual(
      [failed.kind, failed.message],
      [
        'setup',
        'Its first-boot script exited 1: install.sh: EdgeApp/mason has no 2.5.0 release',
      ],
    )
    fake.firstBoot = 'identity 1\nmv: cannot move: Read-only file system\n'
    await cloud.create(spec('mason-pool-t-3'))
    assert.equal(
      ((await settle('mason-pool-t-3')) as Error).message,
      'Its identity could not be set (1): mv: cannot move: Read-only file system',
    )
    // A link that drops or a host that fails to answer ends nothing: the
    // watch asks again; an agent that never answered ends it.
    fake.firstBoot = 'running\n'
    await cloud.create(spec('mason-pool-t-5'))
    for (const failure of [
      new LinkError('Link closed', 'closed'),
      new LinkError('vmhost.provision timed out', 'timeout'),
      new Error('Proxmox answered 500: got timeout'),
    ]) {
      fake.failing.provision = failure
      await delay(30)
    }
    delete fake.failing.provision
    assert.equal((await cloud.get('mason-pool-t-5'))!.status, 'new')
    fake.firstBoot = 'first-boot 0\n'
    assert.equal(
      ((await settle('mason-pool-t-5')) as ProviderMachine).status,
      'active',
    )
    fake.firstBoot = 'running\n'
    await cloud.create(spec('mason-pool-t-6'))
    fake.failing.provision = new LinkError(
      "mason-pool-t-6's guest agent did not answer: 500 QEMU guest agent is not running",
    )
    const silent = await settle('mason-pool-t-6')
    delete fake.failing.provision
    assert(silent instanceof ProviderError, String(silent))
    assert.match(silent.message, /did not report: .*guest agent did not answer/)
    await cloud.destroy('mason-pool-t-5')
    await cloud.destroy('mason-pool-t-6')
    // A destroyed VM is no longer followed.
    fake.firstBoot = 'running\n'
    await cloud.create(spec('mason-pool-t-4'))
    await cloud.destroy('mason-pool-t-4')
    await delay(30)
    const probes = fake.scripts.filter(
      (entry) => entry.name === 'mason-pool-t-4',
    ).length
    await delay(30)
    assert.equal(
      fake.scripts.filter((entry) => entry.name === 'mason-pool-t-4').length,
      probes,
    )
    assert.equal(firstBootError('running\n'), undefined)
  })

  it('U6.13 a Proxmox first boot logs both steps and records how it ended, under its own name', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'first-boot-')))
    const guest = path.join(dir, 'root')
    for (const sub of ['etc', 'var/lib/dbus'])
      mkdirSync(path.join(guest, sub), { recursive: true })
    writeFileSync(path.join(guest, 'etc/hosts'), '127.0.1.1 ubuntu\n')
    const boot = (name: string, userData: string): string =>
      proxmoxFirstBoot(name, userData).replaceAll(
        '/var/lib/mason-first-boot',
        path.join(dir, 'boot'),
      )
    const run = (script: string): void => {
      spawnSync('/bin/bash', ['-c', script], {
        env: { MASON_IDENTITY_ROOT: guest, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      })
    }
    run(boot('mason-pool-t-5', "#!/bin/bash\nset -e\necho 'it ran'\nexit 3\n"))
    const read = (file: string): string =>
      readFileSync(path.join(dir, 'boot', file), 'utf8')
    assert.equal(read('mason-pool-t-5.exit'), 'first-boot 3\n')
    assert.match(read('mason-pool-t-5.log'), /it ran/)
    assert.equal(
      readFileSync(path.join(guest, 'etc/hostname'), 'utf8'),
      'mason-pool-t-5\n',
    )
    // The pool's script, heredocs and all, reaches the VM unchanged.
    run(
      boot(
        'mason-pool-t-6',
        '#!/bin/bash\ncat > "$MASON_IDENTITY_ROOT/p" <<\'MASON_PAIRING\'\n{"a": "$b"}\nMASON_PAIRING\n',
      ),
    )
    assert.equal(read('mason-pool-t-6.exit'), 'first-boot 0\n')
    assert.equal(readFileSync(path.join(guest, 'p'), 'utf8'), '{"a": "$b"}\n')
    // Each VM reads only its own: an earlier VM's result is under its name.
    assert.equal(read('mason-pool-t-5.exit'), 'first-boot 3\n')
    assert.throws(() => proxmoxFirstBoot('bad name', ''), /not a Mason VM name/)
  })

  describe('a machine on a VM host', () => {
    const stops: Array<() => Promise<void>> = []
    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop()
    })

    /** A Mac's provider whose VMs are one fake machine, reached only through its tunnel. */
    async function rig(
      budget = 0,
      tunnelFailures = 0,
    ): Promise<{
      machines: TestMachines
      machine: FakeMachine
      creates: MachineSpec[]
      tunnels: Array<[string, number]>
      spend: CloudSpend
    }> {
      const machine = new FakeMachine()
      await machine.start()
      const creates: MachineSpec[] = []
      const tunnels: Array<[string, number]> = []
      const offers = vmHostOffers(tart(), 'macmini', MAC_POOLS)
      const provider: MachineProvider = {
        name: 'tart',
        account: 'host:fp',
        platforms: async () => await Promise.resolve({ offers, skipped: 0 }),
        create: async (spec: MachineSpec, offer: PlatformOffer) => {
          creates.push(spec)
          if (offer.os === 'ubuntu') machine.bootstrap(spec.userData)
          return await Promise.resolve({
            id: `mason-m0-${spec.name}`,
            name: spec.name,
            status: 'active',
            tags: spec.tags,
            address: `vm:mason-m0-${spec.name}`,
            port: 22,
          })
        },
        get: async () => await Promise.resolve(undefined),
        destroy: async () => undefined,
        priceHourly: async () => await Promise.resolve(0),
        list: async () => await Promise.resolve([]),
        tunnel: (id: string, port: number): Duplex => {
          tunnels.push([id, port])
          // The host's worker restarting: its link is down for a moment.
          if (tunnels.length <= tunnelFailures)
            throw new VmHostUnavailable('macmini is not connected')
          return connect({ host: '127.0.0.1', port: machine.port })
        },
      }
      const clock = { now: Date.UTC(2026, 11, 11, 12) }
      const database = new MasterDatabase(
        new DatabaseSync(':memory:'),
        () => clock.now,
      )
      const spend = new CloudSpend({ now: (): number => clock.now })
      const machines = new TestMachines({
        database,
        providers: new MachineProviders({
          accounts: (): CloudAccount[] => [],
          testerPools: (): TesterPool[] => MAC_POOLS,
          providerOf: (): undefined => undefined,
          vmHosts: (): MachineProvider[] => [provider],
        }),
        setting: (): undefined => undefined,
        // Spent: a VM host's machine costs nothing, so it is made anyway.
        budget: (): number => budget,
        spend,
        onward: new OnwardConnections(),
        masterId: 'm0',
        sleep: async (ms): Promise<void> => {
          clock.now += ms
          await delay(1)
        },
      })
      stops.push(async () => {
        await machines.stop()
        await machine.close()
      })
      return { machines, machine, creates, tunnels, spend }
    }

    it('U6.7 resolves to the Mac at $0, bootstraps as root and is reached through the host’s tunnel; macOS gets its own bootstrap', async () => {
      const r = await rig()
      const made = await r.machines.create(lease, {
        platform: { os: 'ubuntu', arch: 'arm64' },
        minCores: 2,
        minMemoryGb: 4,
        ttlMinutes: 30,
        purpose: 'E9',
      })
      assert.deepEqual(
        [made.provider, made.region, made.size, made.platform.arch],
        ['tart host:fp', 'local-macmini', '2c-4g-20d', 'arm64'],
      )
      await until(
        () => r.machines.row(made.id)?.state === 'ready',
        'the machine ready',
      )
      const row = r.machines.row(made.id)!
      assert.deepEqual(
        [row.address, row.port, row.reach],
        [`vm:mason-m0-${made.id}`, 22, 'inbound'],
      )
      assert.deepEqual(r.tunnels[0], [`mason-m0-${made.id}`, 22])
      // Its size's class is the host's one; its VM address is no address of its own.
      const view = r.machines.view(row)
      assert.equal(view.cpuClass, 'regular')
      assert.equal(view.address, undefined)
      assert.ok(r.machine.connections > 0)
      // A macOS machine's first-boot script runs as admin with sudo.
      await r.machines.create(lease, {
        platform: { os: 'macos', arch: 'arm64' },
        ttlMinutes: 30,
        purpose: 'E9',
      })
      const userData = r.creates.at(-1)!.userData
      assert.match(userData, /sudo dscl \. -create \/Users\/root Password '\*'/)
      assert.match(
        userData,
        /launchctl kickstart -k system\/com\.openssh\.sshd/,
      )
    })

    it('U6.15 a host whose link is down when the machine is first reached is tried again, and the machine comes up', async () => {
      const r = await rig(0, 2)
      const made = await r.machines.create(lease, {
        platform: { os: 'ubuntu', arch: 'arm64' },
        ttlMinutes: 30,
        purpose: 'E9',
      })
      await until(
        () => r.machines.row(made.id)?.state === 'ready',
        'the machine ready',
      )
      assert.ok(r.tunnels.length > 2)
    })

    it('U6.14 a spend that cannot be read holds back no VM host’s machine', async () => {
      const r = await rig(100)
      // DigitalOcean cannot be asked what this month cost.
      r.spend.register({
        kind: 'testMachines',
        spends: () => true,
        rows: async () => {
          throw new Error('DigitalOcean answered 503')
        },
      })
      const made = await r.machines.create(lease, {
        platform: { os: 'ubuntu', arch: 'arm64' },
        ttlMinutes: 30,
        purpose: 'E9',
      })
      assert.equal(made.provider, 'tart host:fp')
    })
  })

  it('deletes a snapshot the host no longer has as already gone, and passes other failures on', async () => {
    const answer = { error: new Error('mason-ab-p-snap is not a snapshot') }
    const cloud = new VmHostProvider({
      deleteSnapshot: async (): Promise<void> => {
        await Promise.resolve()
        throw answer.error
      },
    } as unknown as RemoteVmHost)
    await cloud.deleteSnapshot('mason-ab-p-snap')
    answer.error = new Error('mason-ab-p-snap is not a snapshot on this node')
    await cloud.deleteSnapshot('mason-ab-p-snap')
    answer.error = new Error('disk busy')
    await assert.rejects(cloud.deleteSnapshot('mason-ab-p-snap'), /disk busy/)
  })
})
