import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { LinkError, type Link } from '../../link/link.js'
import { asPools } from '../../shared/api/nodes.js'
import {
  asVmHostViews,
  type ProxmoxFacts,
  type TartFacts,
  type VmHostFacts,
} from '../../shared/api/vmHosts.js'
import type { VmCreate, VmState } from '../../vmhost/host.js'
import { HostAddresses, type LeaseRow } from '../addresses/hostAddresses.js'
import { MasterDatabase } from '../database.js'
import type { SettingValue } from '../settings.js'
import { VmHosts, type RemoteVmHost } from '../vmhosts.js'
import type { CloudAccount } from './accounts.js'
import { ProviderError } from './digitalocean.js'
import {
  cloudArea,
  Pools,
  type CloudSetting,
  type PoolSetting,
  type PoolsOptions,
} from './pools.js'

const VMH4 = 'fp-vmh4'
const MACMINI = 'fp-macmini'
const BARE = 'fp-vmh3'
/** The rigs' clock; a node's refusal of a destroy is asked again a minute later. */
const clock = { now: Date.UTC(2026, 11, 12, 12) }
const admin = { role: 'admin' as const, label: 'paul' }
/** vmh4's three additional addresses, in numeric order. */
const ADDRESSES = [
  { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' },
  { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' },
  { ip: '198.51.100.173', mac: '02:50:56:01:0c:84' },
]

/** vmh4 as it reports itself: set up, a template, three public addresses. */
const vmh4 = (extra: Partial<ProxmoxFacts> = {}): ProxmoxFacts => ({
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
  ...extra,
})

/** macmini: a Mac with Tart. */
const macmini = (): TartFacts => ({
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
    {
      id: 'ubuntu',
      label: 'Ubuntu',
      os: 'linux',
      ref: 'ghcr.io/cirruslabs/ubuntu:24.04',
      minDiskGb: 20,
      pulled: true,
    },
  ],
})

const ACCOUNTS = [
  { id: 'do', provider: 'digitalocean', name: 'DigitalOcean' },
  { id: 'nomac', provider: 'nomac', name: 'NoMac' },
] as unknown as CloudAccount[]

/** A Proxmox pool on vmh4 as the dashboard sends it. */
const proxmoxInput = (
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: 'pve-public',
  type: 'linux-x64',
  account: `host:${VMH4}`,
  image: '9000',
  cpus: 2,
  memoryGb: 4,
  diskGb: 20,
  ...extra,
})

describe('Proxmox pools with public addresses', () => {
  const hosts = new Map<string, { name: string; facts: VmHostFacts }>()
  const reset = (): void => {
    hosts.clear()
    hosts.set(VMH4, { name: 'vmh4', facts: vmh4() })
    hosts.set(MACMINI, { name: 'macmini', facts: macmini() })
    hosts.set(BARE, { name: 'vmh3', facts: vmh4({ node: 'vmh3', wan: null }) })
  }
  const area = cloudArea(
    () => ACCOUNTS,
    (fingerprint) => hosts.get(fingerprint),
  )
  const validate = (
    pools: Array<Record<string, unknown>>,
    previous?: CloudSetting,
  ): PoolSetting[] =>
    (
      area.validate({ pools }, previous as unknown as SettingValue, {
        actor: admin,
        now: 0,
      }) as unknown as CloudSetting
    ).pools

  it('U5.1 takes publicIp only on a Proxmox node with addresses, and says why not elsewhere', () => {
    reset()
    const [pool] = validate([proxmoxInput({ publicIp: true })])
    assert.equal(pool!.publicIp, true)
    assert.equal(pool!.provider, 'proxmox')
    // Off is no field at all.
    assert.equal('publicIp' in validate([proxmoxInput()])[0]!, false)
    assert.equal(
      'publicIp' in validate([proxmoxInput({ publicIp: false })])[0]!,
      false,
    )
    const refused = (input: Record<string, unknown>, message: string): void =>
      assert.throws(
        () => validate([input]),
        (error: Error) => error.message === message,
      )
    refused(
      {
        name: 'linux-local',
        type: 'linux-arm64',
        account: `host:${MACMINI}`,
        image: 'ubuntu',
        publicIp: true,
      },
      'Pool linux-local: A Tart pool has no public addresses',
    )
    refused(
      {
        name: 'linux-cloud',
        type: 'linux-x64',
        account: 'do',
        region: 'nyc3',
        size: 's-1vcpu-1gb',
        image: 'ubuntu-24-04-x64',
        publicIp: true,
      },
      'Pool linux-cloud: DigitalOcean pool machines always have their own address',
    )
    refused(
      {
        name: 'macos-cloud',
        type: 'macos-arm64',
        account: 'nomac',
        publicIp: true,
      },
      'Pool macos-cloud: NoMac pool machines always have their own address',
    )
    refused(
      proxmoxInput({ account: `host:${BARE}`, publicIp: true }),
      'Pool pve-public: vmh3 has no public addresses',
    )
    refused(
      proxmoxInput({ publicIp: 'yes' }),
      'Pool pve-public: pool.publicIp is true or false',
    )
    // A node with an empty list has none either.
    hosts.set(VMH4, {
      name: 'vmh4',
      facts: vmh4({ wan: { ...vmh4().wan!, addresses: [] } }),
    })
    refused(
      proxmoxInput({ publicIp: true }),
      'Pool pve-public: vmh4 has no public addresses',
    )
    // maxNodes is not capped by the address count.
    reset()
    assert.equal(
      validate([proxmoxInput({ publicIp: true, maxNodes: 10 })])[0]!.maxNodes,
      10,
    )
  })

  it('U5.2 an edit of a stored pool turns publicIp on and off, and keeps it when its node changes otherwise', () => {
    reset()
    const stored = validate([proxmoxInput()])[0]!
    const previous = { monthlyBudget: 200, pools: [stored] }
    // Same shape: kept as stored, with the option as asked.
    const on = validate([proxmoxInput({ publicIp: true })], previous)[0]!
    assert.equal(on.publicIp, true)
    assert.equal(on.size, stored.size)
    const onPrevious = { monthlyBudget: 200, pools: [on] }
    assert.equal(
      'publicIp' in
        validate([proxmoxInput({ publicIp: false })], onPrevious)[0]!,
      false,
    )
    // vmh4 loses its addresses and most of its disk: the stored pool keeps
    // its option and its shape, and can still turn it off.
    hosts.set(VMH4, {
      name: 'vmh4',
      facts: vmh4({ wan: null, freeDiskGb: 5 }),
    })
    const kept = validate([proxmoxInput({ publicIp: true })], onPrevious)[0]!
    assert.equal(kept.publicIp, true)
    assert.equal(kept.diskGb, 20)
    assert.equal(
      'publicIp' in validate([proxmoxInput()], onPrevious)[0]!,
      false,
    )
    // Turning it on now is refused, the shape kept or not.
    assert.throws(
      () => validate([proxmoxInput({ publicIp: true })], previous),
      /vmh4 has no public addresses/,
    )
    // A stored pool's option is checked afresh on another host.
    reset()
    assert.throws(
      () =>
        validate(
          [proxmoxInput({ account: `host:${BARE}`, publicIp: true })],
          onPrevious,
        ),
      /vmh3 has no public addresses/,
    )
    // A stored Tart pool never takes it.
    const tart = validate([
      {
        name: 'linux-local',
        type: 'linux-arm64',
        account: `host:${MACMINI}`,
        image: 'ubuntu',
      },
    ])[0]!
    assert.throws(
      () =>
        validate(
          [
            {
              name: 'linux-local',
              type: 'linux-arm64',
              account: `host:${MACMINI}`,
              image: 'ubuntu',
              publicIp: true,
            },
          ],
          { monthlyBudget: 200, pools: [tart] },
        ),
      /A Tart pool has no public addresses/,
    )
  })

  /** A Pools on vmh4 with a fake node, its leases and its database. */
  function rig(): {
    pools: Pools
    database: MasterDatabase
    addresses: HostAddresses
    created: VmCreate[]
    vms: Set<string>
    destroyFails: { value: boolean }
    /** vmh4 not known while set, as while it reports no VM-host facts. */
    hidden: { value: boolean }
    leaseOpenAtDestroy: Array<boolean>
    setting: CloudSetting
    create: (pool: PoolSetting) => Promise<void>
    leases: () => LeaseRow[]
    /** The pools of a master started again on the same database. */
    restart: () => Pools
  } {
    reset()
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const addresses = new HostAddresses({
      database,
      host: (fingerprint): { name: string; facts: VmHostFacts } | undefined =>
        hosts.get(fingerprint),
    })
    const created: VmCreate[] = []
    const vms = new Set<string>()
    const snapshots = new Set<string>()
    const destroyFails = { value: false }
    const hidden = { value: false }
    const leaseOpenAtDestroy: boolean[] = []
    const holderOf = (name: string): string => name.split('-').at(-1)!
    const host = {
      backend: () => 'proxmox',
      create: async (spec: VmCreate): Promise<VmState> => {
        created.push(spec)
        vms.add(spec.name)
        return await Promise.resolve({ name: spec.name, state: 'running' })
      },
      provision: async () =>
        await Promise.resolve({ code: 0, output: 'first-boot 0' }),
      get: async (name: string): Promise<VmState> =>
        await Promise.resolve({
          name,
          state: vms.has(name) ? 'running' : 'missing',
        }),
      list: async () => await Promise.resolve([]),
      stop: async () => await Promise.resolve(),
      destroy: async (name: string): Promise<void> => {
        leaseOpenAtDestroy.push(
          addresses.addressOf({ kind: 'pool', id: holderOf(name) }) != null,
        )
        if (destroyFails.value) throw new Error('vmh4 failed to answer')
        vms.delete(name)
        await Promise.resolve()
      },
      snapshot: async (_name: string, snapshot: string) => {
        snapshots.add(snapshot)
        return await Promise.resolve({ name: snapshot, diskGb: 4 })
      },
      hasSnapshot: async (snapshot: string) =>
        await Promise.resolve(snapshots.has(snapshot)),
      snapshots: async () => await Promise.resolve([]),
      deleteSnapshot: async () => await Promise.resolve(),
    } as unknown as RemoteVmHost
    const pool = validate([proxmoxInput({ publicIp: true, maxNodes: 5 })])[0]!
    const setting: CloudSetting = { monthlyBudget: 200, pools: [pool] }
    const make = (): Pools =>
      new Pools({
        master: database,
        masterId: 'ab',
        registry: {
          link: (): Link | undefined =>
            ({
              request: async () =>
                await Promise.resolve({
                  removed: ['machine-id'],
                  remaining: [],
                }),
            }) as unknown as Link,
          get: () => undefined,
          remove: () => undefined,
        },
        setting: () => setting,
        accountKey: () => undefined,
        busy: () => false,
        vmHost: () => (hidden.value ? undefined : host),
        hostAddresses: () => addresses,
      } as unknown as PoolsOptions)
    const pools = make()
    const create = async (target: PoolSetting): Promise<void> =>
      await (
        pools as unknown as {
          create: (
            pool: PoolSetting,
            installer: { repository: string; version: string },
          ) => Promise<void>
        }
      ).create(target, { repository: 'EdgeApp/mason', version: '2.6.0' })
    return {
      pools,
      database,
      addresses,
      created,
      vms,
      destroyFails,
      hidden,
      leaseOpenAtDestroy,
      setting,
      create,
      restart: make,
      leases: () =>
        database.db
          .prepare('SELECT * FROM host_address_leases ORDER BY id')
          .all() as unknown as LeaseRow[],
    }
  }

  it('U5.3 a pool machine leases an address with the pool’s inbound rules; none free fails capacity, writes no row and waits five minutes', async () => {
    const r = rig()
    const pool = r.setting.pools[0]!
    await r.create(pool)
    assert.equal(r.created.length, 1)
    assert.deepEqual(r.created[0]!.wan, {
      ip: '198.51.100.135',
      inbound: 'pool',
      ports: { link: 9310, mesh: 9330 },
    })
    const [row] = r.pools.machines()
    assert.equal(row!.state, 'pairing')
    assert.deepEqual(
      r.leases().map((lease) => [lease.ip, lease.holder_kind, lease.holder]),
      [['198.51.100.135', 'pool', String(row!.id)]],
    )
    // A pool without the option takes none.
    const plain = { ...pool, name: 'pve-private', publicIp: undefined }
    await r.create(plain)
    assert.equal(r.created[1]!.wan, undefined)
    assert.equal(r.leases().length, 1)
    // The other two, then none.
    await r.create(pool)
    await r.create(pool)
    assert.deepEqual(
      r.created.slice(2).map((spec) => spec.wan?.ip),
      ['198.51.100.136', '198.51.100.173'],
    )
    const rows = r.database.db
      .prepare('SELECT COUNT(*) AS n FROM cloud_machines')
      .get() as { n: number }
    await r.create(pool)
    assert.equal(r.created.length, 4)
    assert.equal(
      (
        r.database.db
          .prepare('SELECT COUNT(*) AS n FROM cloud_machines')
          .get() as { n: number }
      ).n,
      rows.n,
    )
    assert.deepEqual(r.pools.demand('linux-x64'), {
      pool: 'pve-public',
      skipped: [],
      reason:
        'The cloud provider refused a new pve-public machine (capacity): No public address of vmh4 is free',
      serving: false,
    })
    const backoff = (
      r.pools as unknown as { backoff: Map<string, { until: number }> }
    ).backoff.get('pve-public')!
    assert.equal(backoff.until - r.database.now(), 5 * 60_000)
    // Without the leases (a master that has none), nothing is made either.
    const bare = new Pools({
      master: r.database,
      masterId: 'ab',
      registry: { link: () => undefined, get: () => undefined },
      setting: () => r.setting,
      accountKey: () => undefined,
      busy: () => false,
      vmHost: () => ({}) as RemoteVmHost,
    } as unknown as PoolsOptions)
    await (
      bare as unknown as {
        create: (pool: PoolSetting, installer: unknown) => Promise<void>
      }
    ).create(pool, { repository: 'EdgeApp/mason', version: '2.6.0' })
    assert.match(
      bare.demand('linux-x64')!.reason,
      /\(capacity\): pve-public has no VM host to lease from$/,
    )
  })

  it('U5.3 a create the node refuses releases the lease create-failed', async () => {
    const r = rig()
    const host = (
      r.pools.providerOf(`host:${VMH4}`) as unknown as { host: RemoteVmHost }
    ).host as unknown as { create: () => Promise<never> }
    host.create = async (): Promise<never> => {
      await Promise.resolve()
      throw new ProviderError('No room on vmh4', 'capacity')
    }
    await r.create(r.setting.pools[0]!)
    const [lease] = r.leases()
    assert.equal(lease!.release_via, 'create-failed')
    assert.notEqual(lease!.released_at, null)
    assert.deepEqual(r.pools.machines(), [])
  })

  it('U5.3 a create whose link drops keeps its lease, the row retiring, until the stray sweep has destroyed the VM', async () => {
    const r = rig()
    const host = (
      r.pools.providerOf(`host:${VMH4}`) as unknown as { host: RemoteVmHost }
    ).host as unknown as { create: (spec: VmCreate) => Promise<never> }
    // The node goes on making the VM after the link drops.
    host.create = async (spec: VmCreate): Promise<never> => {
      r.vms.add(spec.name)
      await Promise.resolve()
      throw new LinkError('The link closed', 'closed')
    }
    // Still being made: the node refuses the destroy for now.
    r.destroyFails.value = true
    await r.create(r.setting.pools[0]!)
    const [lease] = r.leases()
    assert.equal(lease!.released_at, null)
    const [row] = r.pools.machines()
    assert.equal(row!.state, 'retiring')
    assert.equal(row!.provider_id, 'mason-pool-ab-pve-public-1')
    assert.match(row!.error!, /The link closed/)
    // The address is not offered again meanwhile.
    assert.equal(r.addresses.free(VMH4).includes(lease!.ip), false)
    assert.equal(
      r.pools.demand('linux-x64')!.reason,
      'Could not create a pve-public machine: The link closed',
    )
    // The next sweep a minute later destroys it; then the address is free,
    // create-failed.
    r.destroyFails.value = false
    clock.now += 60_001
    await (
      r.pools as unknown as { sweepStrays: () => Promise<void> }
    ).sweepStrays()
    assert.equal(r.vms.has('mason-pool-ab-pve-public-1'), false)
    assert.deepEqual(
      r.database.db
        .prepare('SELECT state FROM cloud_machines')
        .all()
        .map((row) => row.state),
      ['destroyed'],
    )
    const [released] = r.leases()
    assert.equal(released!.release_via, 'create-failed')
    assert.notEqual(released!.released_at, null)
  })

  it('U5.3 a create that may have made its VM keeps create-failed across a restart, and waits while its host is not known', async () => {
    const r = rig()
    const host = (
      r.pools.providerOf(`host:${VMH4}`) as unknown as { host: RemoteVmHost }
    ).host as unknown as { create: (spec: VmCreate) => Promise<never> }
    host.create = async (spec: VmCreate): Promise<never> => {
      r.vms.add(spec.name)
      await Promise.resolve()
      throw new LinkError('The link closed', 'closed')
    }
    r.destroyFails.value = true
    await r.create(r.setting.pools[0]!)
    assert.equal(r.pools.machines()[0]!.release_via, 'create-failed')
    // After a restart, while vmh4 is not known: the stray and its row stay,
    // and so does the lease.
    const again = r.restart()
    const sweep = (pools: Pools): Promise<void> =>
      (pools as unknown as { sweepStrays: () => Promise<void> }).sweepStrays()
    r.hidden.value = true
    r.destroyFails.value = false
    await sweep(again)
    assert.equal(again.machines()[0]!.state, 'retiring')
    assert.equal(r.leases()[0]!.released_at, null)
    assert(r.vms.has('mason-pool-ab-pve-public-1'))
    // Known again: destroyed, and released as the create failure it was.
    r.hidden.value = false
    await sweep(again)
    assert.equal(r.vms.has('mason-pool-ab-pve-public-1'), false)
    assert.deepEqual(again.machines(), [])
    assert.equal(r.leases()[0]!.release_via, 'create-failed')
  })

  it('U5.3 a create the master was making when it stopped goes to the stray sweep by its VM’s name, keeping its lease until the VM is destroyed', async () => {
    const r = rig()
    const host = (
      r.pools.providerOf(`host:${VMH4}`) as unknown as { host: RemoteVmHost }
    ).host as unknown as { create: (spec: VmCreate) => Promise<never> }
    // The node is making the VM when the master stops: no answer comes.
    host.create = async (spec: VmCreate): Promise<never> => {
      r.vms.add(spec.name)
      return await new Promise<never>(() => undefined)
    }
    void r.create(r.setting.pools[0]!)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const [row] = r.pools.machines()
    assert.deepEqual([row!.state, row!.provider_id], ['creating', null])
    // The restarted master reconciles; the node still refuses the destroy.
    r.destroyFails.value = true
    const again = r.restart()
    await again.reconcile()
    const [kept] = again.machines()
    assert.deepEqual(
      [kept!.state, kept!.provider_id, kept!.release_via],
      ['retiring', 'mason-pool-ab-pve-public-1', 'create-failed'],
    )
    assert.equal(r.leases()[0]!.released_at, null)
    // The sweep destroys it once the node answers; then the address is free.
    const sweep = (): Promise<void> =>
      (again as unknown as { sweepStrays: () => Promise<void> }).sweepStrays()
    await sweep()
    assert.equal(r.leases()[0]!.released_at, null)
    r.destroyFails.value = false
    clock.now += 60_001
    await sweep()
    assert.equal(r.vms.has('mason-pool-ab-pve-public-1'), false)
    assert.deepEqual(again.machines(), [])
    assert.equal(r.leases()[0]!.release_via, 'create-failed')
  })

  it('U5.4 retirement and destroy release only after the VM is gone; a clone of the pool’s snapshot takes a new lease', async () => {
    const r = rig()
    const pool = r.setting.pools[0]!
    await r.create(pool)
    let [row] = r.pools.machines()
    r.database.db
      .prepare(
        "UPDATE cloud_machines SET state='ready', fingerprint=? WHERE id=?",
      )
      .run('fp-machine', row!.id)
    row = r.pools.machines()[0]!
    // The destroy fails: the machine stays retiring, its lease open.
    r.destroyFails.value = true
    await r.pools.retire(row, 'Idle for 60 minutes')
    assert.equal(r.pools.machines()[0]!.state, 'retiring')
    assert.equal(r.leases()[0]!.released_at, null)
    // The stray sweep destroys it, and only then is the address released.
    r.destroyFails.value = false
    await (
      r.pools as unknown as { sweepStrays: () => Promise<void> }
    ).sweepStrays()
    assert.deepEqual(r.pools.machines(), [])
    assert.deepEqual(r.leaseOpenAtDestroy, [true, true])
    assert.equal(r.leases()[0]!.release_via, 'destroy')
    // The retirement left a snapshot: the next machine is its clone, with
    // an address of its own (the never-used one first).
    const snapshot = r.pools.view().snapshots as Array<{ provider_id: string }>
    assert.equal(snapshot.length, 1)
    await r.create(pool)
    const clone = r.created.at(-1)!
    assert.equal(clone.from, snapshot[0]!.provider_id)
    assert.deepEqual(clone.wan, {
      ip: '198.51.100.136',
      inbound: 'pool',
      ports: { link: 9310, mesh: 9330 },
    })
    // A retirement whose destroy succeeds releases at once, after it.
    const next = r.pools.machines()[0]!
    await r.pools.retire(next, 'Up for 24 hours')
    assert.equal(r.leases()[1]!.release_via, 'destroy')
    assert.deepEqual(r.leaseOpenAtDestroy.slice(2), [true])
  })

  it('U5.4 a restart’s reconcile releases a booting machine’s lease and a gone machine’s', async () => {
    const r = rig()
    const pool = r.setting.pools[0]!
    await r.create(pool)
    await r.create(pool)
    const [booting, ready] = r.pools.machines()
    r.database.db
      .prepare("UPDATE cloud_machines SET state='ready' WHERE id=?")
      .run(ready!.id)
    // The ready machine's VM is gone from the node.
    r.vms.delete(ready!.provider_id!)
    await r.pools.reconcile()
    assert.deepEqual(r.pools.machines(), [])
    const leases = r.leases()
    assert.deepEqual(
      leases.map((lease) => [lease.holder, lease.release_via]),
      [
        [String(booting!.id), 'destroy'],
        [String(ready!.id), 'reconcile'],
      ],
    )
  })

  it('U5.5 and U5.9 the listing reads the open pool leases once and answers publicAddress beside the link address', async () => {
    const r = rig()
    const tart: PoolSetting = {
      ...validate([
        {
          name: 'linux-local',
          type: 'linux-arm64',
          account: `host:${MACMINI}`,
          image: 'ubuntu',
        },
      ])[0]!,
    }
    const cloud = validate([
      {
        name: 'linux-cloud',
        type: 'linux-x64',
        account: 'do',
        region: 'nyc3',
        size: 's-1vcpu-1gb',
        image: 'ubuntu-24-04-x64',
      },
    ])[0]!
    r.setting.pools = [cloud, tart, r.setting.pools[0]!]
    const insert = r.database.db.prepare(
      'INSERT INTO cloud_machines(pool,account,provider_id,address,state,size,created_at) VALUES(?,?,?,?,?,?,1)',
    )
    for (let n = 0; n < 4; n++)
      insert.run(cloud.name, 'do', `d-${n}`, `164.92.1.${n}:9310`, 'ready', 'x')
    for (let n = 0; n < 3; n++)
      insert.run(
        tart.name,
        tart.account,
        `mason-pool-ab-linux-local-${n}`,
        `vm:mason-pool-ab-linux-local-${n}:9310`,
        'ready',
        'x',
      )
    // Three public pool machines, each with its lease.
    const leased: number[] = []
    for (let n = 0; n < 3; n++) {
      const id = Number(
        insert.run(
          'pve-public',
          `host:${VMH4}`,
          `mason-pool-ab-pve-public-${n}`,
          `vm:mason-pool-ab-pve-public-${n}:9310`,
          'ready',
          'x',
        ).lastInsertRowid,
      )
      r.addresses.lease(VMH4, { kind: 'pool', id: String(id) })
      leased.push(id)
    }
    // Count the lease reads.
    const prepare = r.database.db.prepare.bind(r.database.db)
    let reads = 0
    r.database.db.prepare = ((sql: string) => {
      if (sql.includes('host_address_leases')) reads++
      return prepare(sql)
    }) as typeof r.database.db.prepare
    const listing = r.pools.listing()
    r.database.db.prepare = prepare
    assert.equal(reads, 1)
    assert.deepEqual(
      listing.map((pool) => [pool.name, pool.machines.length]),
      [
        ['linux-cloud', 4],
        ['linux-local', 3],
        ['pve-public', 3],
      ],
    )
    const machines = listing[2]!.machines
    assert.deepEqual(
      machines.map((machine) => [
        machine.id,
        machine.address,
        machine.publicAddress,
      ]),
      leased.map((id, n) => [
        id,
        `vm:mason-pool-ab-pve-public-${n}:9310`,
        ADDRESSES[n]!.ip,
      ]),
    )
    assert(listing[0]!.machines.every((m) => m.publicAddress == null))
    assert.equal(listing[2]!.publicIp, true)
    // Through the web's cleaner, both fields stay.
    const cleaned = asPools(JSON.parse(JSON.stringify(listing)))
    assert.equal(cleaned[2]!.publicIp, true)
    assert.equal(cleaned[2]!.machines[0]!.publicAddress, ADDRESSES[0]!.ip)
    assert.equal(cleaned[0]!.publicIp, undefined)
    // A master without leases answers none.
    const bare = new Pools({
      master: r.database,
      masterId: 'ab',
      registry: {},
      setting: () => r.setting,
      accountKey: () => undefined,
      busy: () => false,
    } as unknown as PoolsOptions)
    assert(
      bare
        .listing()
        .every((pool) => pool.machines.every((m) => m.publicAddress == null)),
    )
  })

  it('U5.8 and U5.9 the VM host listing answers a pool machine’s lease as the pool holder, and the cleaner keeps it', async () => {
    const r = rig()
    await r.create(r.setting.pools[0]!)
    const [row] = r.pools.machines()
    const vmHosts = new VmHosts({
      nodes: {
        list: () => [{ fingerprint: VMH4, name: 'vmh4', role: 'worker' }],
        get: () => ({ fingerprint: VMH4, name: 'vmh4', role: 'worker' }),
        link: () => undefined,
      },
      vmHost: (fingerprint: string) => hosts.get(fingerprint)?.facts,
      addresses: (fingerprint: string) => r.addresses.view(fingerprint),
    } as unknown as ConstructorParameters<typeof VmHosts>[0])
    const listed = await vmHosts.list()
    assert.deepEqual(listed[0]!.addresses![0], {
      ip: '198.51.100.135',
      mac: '02:50:56:01:0c:f3',
      holder: { kind: 'pool', pool: 'pve-public', id: String(row!.id) },
    })
    assert.deepEqual(
      asVmHostViews(JSON.parse(JSON.stringify(listed)))[0]!.addresses![0]!
        .holder,
      { kind: 'pool', pool: 'pve-public', id: String(row!.id) },
    )
    assert.equal(
      r.addresses.leasedTo(VMH4, '198.51.100.135'),
      `pve-public · ${row!.id}`,
    )
  })
})
