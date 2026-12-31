import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { beforeEach, describe, it } from 'mocha'
import { FakeCloud } from '../../test/fakeCloud.js'
import { firewallOff } from '../../vmhost/proxmoxCatalog.js'
import {
  asAddressCandidates,
  asAddressPairs,
} from '../../shared/api/addresses.js'
import type {
  ProxmoxFacts,
  VmHostFacts,
  VmLedgerEntry,
} from '../../shared/api/vmHosts.js'
import type { CloudAccount } from '../cloud/accounts.js'
import type { CloudProvider } from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import { MachineRefusal, type MachineRequest } from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import { vmHostOffers } from '../machines/vmHostProvider.js'
import type { Actor } from '../roles.js'
import { Settings } from '../settings.js'
import { withAddressPairs } from './capabilities.js'
import { HostAddresses } from './hostAddresses.js'
import { AddressPairs, AddressRefusal, DNS_CHECK_MS } from './pairs.js'
import { addressPairsArea } from './settings.js'
import { hostPool } from '../../test/testerPools.js'

const POOL = hostPool('vmh4-tests')

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'hpair-'),
  )

const VMH4 = 'fp-vmh4'
const VMH3 = 'fp-vmh3'
/** vmh4's three additional addresses, as example-ip.test's A records name them. */
const SAMPLE1 = '198.51.100.136'
const SAMPLE2 = '198.51.100.173'
const SAMPLE3 = '198.51.100.135'
const ADDRESSES = [
  { ip: SAMPLE3, mac: '02:50:56:01:0c:f3' },
  { ip: SAMPLE1, mac: '02:50:56:01:0c:64' },
  { ip: SAMPLE2, mac: '02:50:56:01:0c:84' },
]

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

const vm = (name: string, vmid: number, wanIps: string[]): VmLedgerEntry => ({
  name,
  os: 'linux',
  cpus: 1,
  memoryMb: 1024,
  running: true,
  mason: name.startsWith('mason-'),
  vmid,
  wanIps,
})

const manager: Actor = { role: 'admin', label: 'key:manage' }
const lease: Actor = {
  role: 'manager',
  label: 'key:k1',
  keyId: 'k1',
  permissions: ['testMachines.lease'],
}

const refused =
  (status: number, message: string) =>
  (error: unknown): boolean => {
    assert(
      error instanceof AddressRefusal || error instanceof MachineRefusal,
      String(error),
    )
    assert.equal(error.message, message)
    assert.equal(error.status, status)
    return true
  }

const request = (extra: Partial<MachineRequest>): MachineRequest => ({
  os: 'ubuntu',
  version: '24.04',
  ttlMinutes: 30,
  purpose: 'U4',
  labels: [],
  ...extra,
})

/** vmh4 as a test-machine provider's identity, as the pool sees it. */
const hostProvider = (host = VMH4): MachineProvider => ({
  name: 'proxmox',
  account: `host:${host}`,
  platforms: async () =>
    await Promise.resolve({
      offers: vmHostOffers(vmh4(), host === VMH4 ? 'vmh4' : 'vmh3', [POOL]),
      skipped: 0,
    }),
  create: async () => await Promise.reject(new Error('not here')),
  get: async () => await Promise.resolve(undefined),
  destroy: async () => undefined,
  priceHourly: async () => await Promise.resolve(0),
  list: async () => await Promise.resolve([]),
})

const offer = (): PlatformOffer => vmHostOffers(vmh4(), 'vmh4', [POOL])[0]!

describe('Address pairs on host addresses', () => {
  let clock: number
  let database: MasterDatabase
  let cloud: FakeCloud
  let facts: Map<string, VmHostFacts>
  let names: Map<string, string>
  /** Nodes the master no longer has. */
  let removed: Set<string>
  let hosts: HostAddresses
  let pairs: AddressPairs
  let logs: string[]

  beforeEach(() => {
    clock = Date.UTC(2026, 11, 1)
    database = new MasterDatabase(new DatabaseSync(':memory:'), () => clock)
    const settings = new Settings(database)
    settings.register('addressPairs', addressPairsArea)
    cloud = new FakeCloud(root())
    // example-ip.test: a reserved IP's name, vmh4's three, and one name on two.
    cloud.addReservedIp('203.0.113.10', 'nyc3')
    cloud.domains_.add('example-ip.test')
    cloud.addRecord('example-ip.test', 'do-1', '203.0.113.10')
    cloud.addRecord('example-ip.test', 'sample1', SAMPLE1)
    cloud.addRecord('example-ip.test', 'sample2', SAMPLE2)
    cloud.addRecord('example-ip.test', 'sample3', SAMPLE3)
    cloud.addRecord('example-ip.test', 'both', SAMPLE1)
    cloud.addRecord('example-ip.test', 'both', SAMPLE2)
    cloud.addRecord('example-ip.test', 'www', '198.51.100.5')
    facts = new Map([[VMH4, vmh4()]])
    names = new Map([
      [VMH4, 'vmh4'],
      [VMH3, 'vmh3'],
    ])
    logs = []
    removed = new Set()
    hosts = new HostAddresses({
      database,
      host: (fp): { name: string; facts: VmHostFacts } | undefined => {
        const found = facts.get(fp)
        return found == null
          ? undefined
          : { name: names.get(fp)!, facts: found }
      },
      hosts: (): string[] => [...facts.keys()],
      pairs: (fp): Map<string, string> => pairs.hostIps(fp),
      node: (fp): boolean => names.has(fp) && !removed.has(fp),
    })
    const accounts: CloudAccount[] = [
      { id: 'do-a', name: 'do-a', provider: 'digitalocean', key: 'k' },
    ]
    pairs = new AddressPairs({
      database,
      settings,
      accounts: (): CloudAccount[] => accounts,
      providerOf: (id): CloudProvider | undefined =>
        id === 'do-a' ? cloud : undefined,
      hostAddresses: (): HostAddresses => hosts,
      log: (line): void => {
        logs.push(line)
      },
    })
  })

  const importAll = async (...labels: string[]): Promise<void> => {
    await pairs.import(manager, {
      names: labels.map((label) => `${label}.example-ip.test`),
    })
  }
  const pairOf = (
    label: string,
  ): ReturnType<AddressPairs['list']>['pairs'][number] =>
    pairs.list(false).pairs.find((p) => p.name === `${label}.example-ip.test`)!
  const rows = (): Array<Record<string, unknown>> =>
    database.db
      .prepare(
        'SELECT name,machine,droplet,state,release_via FROM address_assignments ORDER BY id',
      )
      .all()
      .map((row) => ({ ...row }))
  /** A `test_machines` row on a host, its VM named as the provider names it. */
  const machine = (id: string, state: string, host = VMH4): void => {
    database.db
      .prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,host_key,machine_key,state,created_at,expires_at)
         VALUES(?,'key:k1','test','[]','{}','ubuntu','24.04','x64','proxmox',?,'local-vmh4','1c-1g-10d',1,1,10,0,'{}','inbound',?,?,'h','m',?,1,2)`,
      )
      .run(id, `host:${host}`, `mason-m0-${id}`, `vm:mason-m0-${id}`, state)
  }
  /** Holds a pair for a machine as its create does: in one transaction with the row. */
  const hold = (id: string, extra: Partial<MachineRequest>): void => {
    database.transaction(() => {
      machine(id, 'creating')
      pairs.hold(
        id,
        request({ addressPair: true, ...extra }),
        hostProvider(),
        offer(),
        lease,
      )
    })
  }

  it('U4.1 candidates list a host address’s A record with its host and holder beside reserved IPs, and skip a name with two', async () => {
    facts.set(VMH4, vmh4({ vms: [vm('someones', 150, [SAMPLE2])] }))
    // A Mason machine leases .135, sample3's address.
    assert.equal(hosts.lease(VMH4, { kind: 'test', id: 'tm-a' }), SAMPLE3)
    await importAll('sample1')
    const host = { fingerprint: VMH4, name: 'vmh4' }
    const answer = await pairs.candidates(undefined)
    assert.deepEqual(answer, {
      account: 'do-a',
      candidates: [
        {
          name: 'do-1.example-ip.test',
          ip: '203.0.113.10',
          region: 'nyc3',
          domain: 'example-ip.test',
          inPool: false,
          held: 'free',
        },
        {
          name: 'sample1.example-ip.test',
          ip: SAMPLE1,
          region: 'local-vmh4',
          domain: 'example-ip.test',
          inPool: true,
          held: 'free',
          host,
        },
        {
          name: 'sample2.example-ip.test',
          ip: SAMPLE2,
          region: 'local-vmh4',
          domain: 'example-ip.test',
          inPool: false,
          held: 'outside',
          host,
        },
        {
          name: 'sample3.example-ip.test',
          ip: SAMPLE3,
          region: 'local-vmh4',
          domain: 'example-ip.test',
          inPool: false,
          held: 'mason',
          host,
        },
      ],
      skipped: [
        {
          name: 'both.example-ip.test',
          reason: 'both.example-ip.test has 2 A records',
        },
      ],
    })
    // Through the web's cleaner, each host stays.
    assert.deepEqual(
      JSON.parse(JSON.stringify(asAddressCandidates(answer))),
      JSON.parse(JSON.stringify(answer)),
    )
    // No VM host lists them: only the reserved IP's name.
    facts.clear()
    assert.deepEqual(
      (await pairs.candidates('do-a')).candidates.map((c) => c.name),
      ['do-1.example-ip.test'],
    )
  })

  it('U4.2 the import stores host and local-<node>; the listing answers the node’s current name, and the cleaner keeps it', async () => {
    await importAll('sample1', 'do-1')
    const stored = pairs.pool()
    assert.deepEqual(
      stored.map((pair) => [pair.name, pair.region, pair.host, pair.account]),
      [
        ['do-1.example-ip.test', 'nyc3', undefined, 'do-a'],
        ['sample1.example-ip.test', 'local-vmh4', VMH4, 'do-a'],
      ],
    )
    const listed = pairs.list(false)
    assert.deepEqual(listed.pairs, [
      {
        name: 'do-1.example-ip.test',
        ip: '203.0.113.10',
        account: 'do-a',
        region: 'nyc3',
        state: 'free',
      },
      {
        name: 'sample1.example-ip.test',
        ip: SAMPLE1,
        account: 'do-a',
        region: 'local-vmh4',
        host: { fingerprint: VMH4, name: 'vmh4' },
        state: 'free',
      },
    ])
    assert.deepEqual(
      JSON.parse(JSON.stringify(asAddressPairs(listed))),
      JSON.parse(JSON.stringify(listed)),
    )
    // The node renamed: its name and region follow.
    names.set(VMH4, 'sample')
    assert.deepEqual(
      [pairOf('sample1').host, pairOf('sample1').region],
      [{ fingerprint: VMH4, name: 'sample' }, 'local-sample'],
    )
    // The pool's host pairs, by address, for free() and the listing.
    assert.deepEqual(
      [...pairs.hostIps(VMH4)],
      [[SAMPLE1, 'sample1.example-ip.test']],
    )
    assert.deepEqual(pairs.usedBy('do-a'), [
      'address pair do-1.example-ip.test',
      'address pair sample1.example-ip.test',
    ])
  })

  it('U4.3 reconcile never looks a host pair up among reserved IPs, makes it invalid when its address or host goes, and recovers it', async () => {
    await importAll('sample1', 'sample2')
    // The account's reserved IPs cannot be read: host pairs settle all the same.
    const reserved = cloud.reservedIps.bind(cloud)
    cloud.reservedIps = async (): Promise<never> =>
      await Promise.reject(new Error('DigitalOcean is down'))
    await pairs.reconcile()
    assert.deepEqual(cloud.ipCalls, [])
    assert.equal(pairOf('sample1').state, 'free')
    cloud.reservedIps = reserved
    // sample1's address leaves the host.
    facts.set(
      VMH4,
      vmh4({
        wan: {
          ...vmh4().wan!,
          addresses: ADDRESSES.filter((a) => a.ip !== SAMPLE1),
        },
      }),
    )
    await pairs.reconcile()
    assert.deepEqual(
      [pairOf('sample1').state, pairOf('sample1').reason],
      ['invalid', `${SAMPLE1} is no longer a public address of vmh4`],
    )
    assert.equal(pairOf('sample2').state, 'free')
    assert.deepEqual(rows(), [
      {
        name: 'sample1.example-ip.test',
        machine: null,
        droplet: null,
        state: 'gone',
        release_via: null,
      },
    ])
    // A second pass keeps the one gone row; sample2 keeps vmh4 usable.
    await pairs.reconcile()
    assert.equal(rows().length, 1)
    assert.deepEqual(
      pairs.usableRegions(`host:${VMH4}`),
      new Set(['local-vmh4']),
    )
    // Back on the host, with a lease holding it: assigned, and the finding gone.
    facts.set(VMH4, vmh4())
    hosts.lease(
      VMH4,
      { kind: 'test', id: 'tm-b' },
      {
        pair: 'sample1.example-ip.test',
      },
    )
    await pairs.reconcile()
    assert.deepEqual(
      [pairOf('sample1').state, pairOf('sample1').machine],
      ['assigned', 'tm-b'],
    )
    assert.equal(pairOf('sample1').reason, undefined)
    assert.deepEqual(rows()[0]!.release_via, 'reconcile')
    hosts.release({ kind: 'test', id: 'tm-b' }, 'destroy')
    assert.equal(pairOf('sample1').state, 'free')
    // The node reports no VM-host facts for now (its worker restarted before
    // its helper answered): its pairs keep their state.
    facts.delete(VMH4)
    await pairs.reconcile()
    assert.deepEqual(
      pairs.list(false).pairs.map((pair) => pair.state),
      ['free', 'free'],
    )
    assert.equal(rows().length, 1)
    // The host removed: both invalid, named by fingerprint; back, both recover.
    removed.add(VMH4)
    await pairs.reconcile()
    assert.deepEqual(
      pairs
        .list(false)
        .pairs.map((pair) => [pair.state, pair.reason, pair.host]),
      [
        [
          'invalid',
          `${SAMPLE1} is no longer a public address of ${VMH4}`,
          { fingerprint: VMH4, name: VMH4 },
        ],
        [
          'invalid',
          `${SAMPLE2} is no longer a public address of ${VMH4}`,
          { fingerprint: VMH4, name: VMH4 },
        ],
      ],
    )
    // After a restart the finding is the gone row's.
    const fresh = new AddressPairs({
      database,
      settings: new Settings(database),
      accounts: (): CloudAccount[] => [],
      providerOf: (): undefined => undefined,
      hostAddresses: (): HostAddresses => hosts,
    })
    assert.equal(
      fresh.list(false).pairs[0]!.reason,
      `${SAMPLE1} is no longer a public address of ${VMH4}`,
    )
    assert.deepEqual(pairs.usableRegions(`host:${VMH4}`), new Set())
    removed.delete(VMH4)
    facts.set(VMH4, vmh4())
    await pairs.reconcile()
    assert.deepEqual(
      pairs.list(false).pairs.map((pair) => pair.state),
      ['free', 'free'],
    )
    assert.deepEqual(cloud.ipCalls, [])
  })

  it('U4.4 the DNS fix puts a host pair’s drifted A record back without a reserved-IP read, and writes none for an address its host left', async () => {
    await importAll('sample1', 'sample2', 'do-1')
    await pairs.reconcile()
    cloud.dnsCalls.length = 0
    cloud.ipCalls.length = 0
    // Drifted records: sample1 points elsewhere, sample2's was deleted.
    const one = cloud.records('example-ip.test', 'sample1.example-ip.test')[0]!
    cloud.setRecord('example-ip.test', one.id, '198.51.100.7')
    const two = cloud.records('example-ip.test', 'sample2.example-ip.test')[0]!
    cloud.removeRecord('example-ip.test', two.id)
    clock += DNS_CHECK_MS
    await pairs.reconcile()
    assert.deepEqual(
      cloud.dnsCalls.filter((call) => call !== 'list'),
      [`update ${one.id} ${SAMPLE1}`, `create sample2 ${SAMPLE2}`],
    )
    // Only the reserved IP's pair was ever read.
    assert(!cloud.ipCalls.some((call) => call.includes('198.51.100.')))
    assert.equal(
      cloud.records('example-ip.test', 'sample1.example-ip.test')[0]!.data,
      SAMPLE1,
    )
    // sample1's record drifts again, and its address leaves vmh4 after the
    // pass settled the pairs, before their A records are checked: not written.
    cloud.setRecord('example-ip.test', one.id, '198.51.100.7')
    cloud.dnsCalls.length = 0
    clock += DNS_CHECK_MS
    await pairs.reconcile(() => {
      facts.set(
        VMH4,
        vmh4({
          wan: {
            ...vmh4().wan!,
            addresses: ADDRESSES.filter((a) => a.ip !== SAMPLE1),
          },
        }),
      )
    })
    assert.deepEqual(
      cloud.dnsCalls.filter((call) => call !== 'list'),
      [],
    )
    // The next pass finds it gone, and checks no record of it.
    clock += DNS_CHECK_MS
    cloud.dnsCalls.length = 0
    await pairs.reconcile()
    assert.equal(pairOf('sample1').state, 'invalid')
    assert.deepEqual(cloud.dnsCalls, ['list', 'list'])
  })

  it('U4.5, U4.11 filter and the wrapper resolve a host pair to its host only; a named pair not free is 422', async () => {
    await importAll('sample1', 'sample3', 'do-1')
    pairs.setLabels(manager, 'sample3.example-ip.test', { labels: ['ci'] })
    const vmh3 = hostProvider(VMH3)
    const droplet: MachineProvider = {
      ...hostProvider(),
      name: 'digitalocean',
      account: 'do-a',
    }
    const nyc3 = { ...offer(), region: 'nyc3' }
    const fixture: MachineProvider = { ...hostProvider(), name: 'fixture' }
    delete fixture.account
    const named = pairs.filter(
      request({
        addressPair: true,
        addressPairName: 'sample1.example-ip.test',
      }),
    )!
    assert.deepEqual(
      [
        named.holds(hostProvider(), offer()),
        named.holds(vmh3, { ...offer(), region: 'local-vmh3' }),
        named.holds(droplet, nyc3),
      ],
      [true, false, false],
    )
    const labelled = pairs.filter(
      request({ addressPair: true, addressPairLabel: 'ci' }),
    )!
    assert.deepEqual(
      [labelled.holds(hostProvider(), offer()), labelled.holds(droplet, nyc3)],
      [true, false],
    )
    const any = pairs.filter(request({ addressPair: true }))!
    assert.deepEqual(
      [
        any.holds(hostProvider(), offer()),
        any.holds(vmh3, { ...offer(), region: 'local-vmh3' }),
        any.holds(droplet, nyc3),
        any.holds(fixture, nyc3),
      ],
      [true, false, true, false],
    )
    assert.throws(
      () =>
        pairs.filter(
          request({
            addressPair: true,
            addressPairName: 'sample1.example-ip.test',
            region: 'nyc3',
          }),
        ),
      refused(
        422,
        'Address pair sample1.example-ip.test is in local-vmh4, not nyc3',
      ),
    )
    // Held by a VM with no lease: outside, and refused by name.
    facts.set(VMH4, vmh4({ vms: [vm('someones', 150, [SAMPLE1])] }))
    assert.throws(
      () =>
        pairs.filter(
          request({
            addressPair: true,
            addressPairName: 'sample1.example-ip.test',
          }),
        ),
      refused(422, 'Address pair sample1.example-ip.test is outside'),
    )
    facts.set(VMH4, vmh4())
    // The wrapper sets addressPair on vmh4's offers only, while a pair is usable.
    const wrapped = withAddressPairs(hostProvider(), pairs)
    assert.deepEqual(
      (await wrapped.platforms([POOL])).offers.map(
        (o) => o.capabilities.addressPair,
      ),
      [true],
    )
    assert.equal(wrapped.account, `host:${VMH4}`)
    assert.deepEqual(
      (await withAddressPairs(vmh3, pairs).platforms([POOL])).offers.map(
        (o) => o.capabilities.addressPair,
      ),
      [false],
    )
    assert.deepEqual(pairs.usableRegions('do-a'), new Set(['nyc3']))
  })

  it('U4.6, U4.7 hold writes the pending row and the lease in one transaction, a refusal neither, and attach marks it assigned with no provider call', async () => {
    await importAll('sample1', 'sample3')
    hold('tm-a', { addressPairName: 'sample1.example-ip.test' })
    assert.deepEqual(rows(), [
      {
        name: 'sample1.example-ip.test',
        machine: 'tm-a',
        droplet: null,
        state: 'pending',
        release_via: null,
      },
    ])
    assert.deepEqual(
      database.db
        .prepare('SELECT host, ip, holder, pair FROM host_address_leases')
        .all()
        .map((row) => ({ ...row })),
      [
        {
          host: VMH4,
          ip: SAMPLE1,
          holder: 'tm-a',
          pair: 'sample1.example-ip.test',
        },
      ],
    )
    assert.deepEqual(pairs.pairOf('tm-a'), {
      name: 'sample1.example-ip.test',
      ip: SAMPLE1,
    })
    assert.equal(pairOf('sample1').state, 'pending')
    // Its address is no longer free; the pair's other address is kept too.
    assert.deepEqual(hosts.free(VMH4), [SAMPLE2])
    // No gateway: the free pairs are invalid, saying why, the host offers
    // no pair, and a request naming one is refused with that reason;
    // neither row nor lease is written.
    facts.set(VMH4, vmh4({ wan: { ...vmh4().wan!, gateway: null } }))
    assert.deepEqual(
      [pairOf('sample3').state, pairOf('sample3').reason],
      ['invalid', "vmbr0 no longer holds vmh4's default route"],
    )
    assert.equal(pairOf('sample1').state, 'pending')
    assert.deepEqual(
      pairs.list(true).pairs.map((pair) => pair.name),
      [],
    )
    assert.throws(
      () => hold('tm-b', { addressPairName: 'sample3.example-ip.test' }),
      refused(
        422,
        "Address pair sample3.example-ip.test is invalid: vmbr0 no longer holds vmh4's default route",
      ),
    )
    assert.throws(
      () => hold('tm-b', { addressPair: true }),
      refused(422, 'No free address pair in a region that offers ubuntu 24.04'),
    )
    // The facts' own refusal (the firewall off) is the reason the pair gives.
    facts.set(
      VMH4,
      vmh4({
        wan: {
          ...vmh4().wan!,
          cidr: null,
          gateway: null,
          refusal: firewallOff('vmh4'),
        },
      }),
    )
    assert.deepEqual(
      [pairOf('sample3').state, pairOf('sample3').reason],
      ['invalid', firewallOff('vmh4')],
    )
    assert.deepEqual(hosts.free(VMH4), [])
    // Without the host addresses, none either.
    facts.set(VMH4, vmh4())
    const lone = new AddressPairs({
      database,
      settings: new Settings(database),
      accounts: (): CloudAccount[] => [],
      providerOf: (): undefined => undefined,
    })
    assert.throws(
      () =>
        database.transaction(() => {
          machine('tm-c', 'creating')
          lone.hold(
            'tm-c',
            request({ addressPair: true }),
            hostProvider(),
            offer(),
            lease,
          )
        }),
      refused(422, 'No free address pair in a region that offers ubuntu 24.04'),
    )
    assert.deepEqual(
      [
        rows().length,
        (
          database.db
            .prepare(
              "SELECT COUNT(*) AS n FROM test_machines WHERE id IN ('tm-b','tm-c')",
            )
            .get() as { n: number }
        ).n,
        (
          database.db
            .prepare('SELECT COUNT(*) AS n FROM host_address_leases')
            .get() as { n: number }
        ).n,
      ],
      [1, 0, 1],
    )
    // The VM is up: attach records it on the VM, asking no provider.
    database.db
      .prepare("UPDATE test_machines SET state='initializing' WHERE id='tm-a'")
      .run()
    await pairs.attach('tm-a')
    assert.deepEqual(rows()[0], {
      name: 'sample1.example-ip.test',
      machine: 'tm-a',
      droplet: 'mason-m0-tm-a',
      state: 'assigned',
      release_via: null,
    })
    assert.deepEqual(cloud.ipCalls, [])
    assert.deepEqual(pairs.initEnv('tm-a'), {
      MASON_ADDRESS_NAME: 'sample1.example-ip.test',
      MASON_ADDRESS_IP: SAMPLE1,
    })
    // A pending row a restart left on a machine that is up: reconcile assigns it.
    hold('tm-d', { addressPairName: 'sample3.example-ip.test' })
    database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id='tm-d'")
      .run()
    await pairs.reconcile()
    assert.equal(pairOf('sample3').state, 'assigned')
    assert.equal(rows()[1]!.droplet, 'mason-m0-tm-d')
    assert.deepEqual(cloud.ipCalls, [])
  })

  it('U4.9 the claim and release routes on a VM host machine are 409, and a DigitalOcean machine cannot claim a host pair', async () => {
    await importAll('sample1', 'do-1')
    machine('tm-a', 'ready')
    const sentence =
      'Machine tm-a is on a VM host: its address is set when it is made'
    await assert.rejects(
      pairs.claim(lease, 'tm-a', undefined),
      refused(409, sentence),
    )
    await assert.rejects(
      pairs.claim(lease, 'tm-a', 'sample1.example-ip.test'),
      refused(409, sentence),
    )
    await assert.rejects(pairs.release(lease, 'tm-a'), refused(409, sentence))
    database.db
      .prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,host_key,machine_key,state,created_at,expires_at)
         VALUES('tm-do','key:k1','test','[]','{}','ubuntu','24.04','x64','digitalocean','do-a','nyc3','s-1vcpu-1gb',1,1,25,0.01,'{}','inbound','601','h','m','ready',1,2)`,
      )
      .run()
    await assert.rejects(
      pairs.claim(lease, 'tm-do', 'sample1.example-ip.test'),
      refused(
        409,
        'Address pair sample1.example-ip.test is a public address of vmh4; machine tm-do is in nyc3',
      ),
    )
    assert.deepEqual(rows(), [])
  })

  it('U4.10 a pair whose address a pool machine leases names it in poolMachine, never in machine', async () => {
    const id = String(
      database.db
        .prepare(
          "INSERT INTO cloud_machines(pool,provider_id,size,state,created_at,account) VALUES('pve-public',NULL,'2c-4g-20d','creating',1,'vmhost:fp')",
        )
        .run().lastInsertRowid,
    )
    assert.equal(hosts.lease(VMH4, { kind: 'pool', id }), SAMPLE3)
    await importAll('sample3')
    const pair = pairOf('sample3')
    assert.deepEqual(
      [pair.state, pair.machine, pair.poolMachine],
      ['assigned', undefined, `pve-public · ${id}`],
    )
    hosts.release({ kind: 'pool', id }, 'destroy')
    assert.deepEqual(
      [pairOf('sample3').state, pairOf('sample3').poolMachine],
      ['free', undefined],
    )
  })

  it('U4.10, U4.14, U4.15 an address an anonymous lease holds shows assigned until it is released; free() and the listing keep pool pairs', async () => {
    // A publicIp machine leases .135 before sample3 is imported.
    assert.equal(hosts.lease(VMH4, { kind: 'test', id: 'tm-x' }), SAMPLE3)
    await importAll('sample3', 'sample1')
    assert.deepEqual(
      [pairOf('sample3').state, pairOf('sample3').machine],
      ['assigned', 'tm-x'],
    )
    const named = request({
      addressPair: true,
      addressPairName: 'sample3.example-ip.test',
    })
    assert.throws(
      () => pairs.filter(named),
      refused(422, 'Address pair sample3.example-ip.test is assigned'),
    )
    // Its VM gone, the lease released: free.
    hosts.release({ kind: 'test', id: 'tm-x' }, 'destroy')
    assert.equal(pairOf('sample3').state, 'free')
    // free() and a publicIp request leave the pool's addresses out.
    assert.deepEqual(hosts.free(VMH4), [SAMPLE2])
    const publicIp = hosts.filter(request({ publicIp: true }))!
    assert.equal(publicIp.holds(hostProvider(), offer()), true)
    assert.deepEqual(hosts.view(VMH4), [
      {
        ...ADDRESSES[0]!,
        holder: { kind: 'pair', name: 'sample3.example-ip.test' },
      },
      {
        ...ADDRESSES[1]!,
        holder: { kind: 'pair', name: 'sample1.example-ip.test' },
      },
      { ...ADDRESSES[2]!, holder: { kind: 'free' } },
    ])
    await importAll('sample2')
    assert.deepEqual(hosts.free(VMH4), [])
    assert.equal(
      hosts.filter(request({ publicIp: true }))!.holds(hostProvider(), offer()),
      false,
    )
    assert.throws(
      () =>
        database.transaction(() => {
          hosts.lease(VMH4, { kind: 'test', id: 'tm-y' })
        }),
      /No public address of fp-vmh4 is free/,
    )
    // A pair's own lease names it; a leased pair shows its machine in the listing.
    assert.equal(
      hosts.lease(
        VMH4,
        { kind: 'test', id: 'tm-z' },
        {
          pair: 'sample2.example-ip.test',
        },
      ),
      SAMPLE2,
    )
    assert.deepEqual(hosts.view(VMH4)![2]!.holder, { kind: 'test', id: 'tm-z' })
    assert.throws(
      () =>
        hosts.lease(
          VMH4,
          { kind: 'test', id: 'tm-w' },
          {
            pair: 'sample2.example-ip.test',
          },
        ),
      /Address pair sample2.example-ip.test is not free on fp-vmh4/,
    )
    assert.throws(
      () => hosts.lease(VMH4, { kind: 'test', id: 'tm-w' }, { pair: 'nope' }),
      /Address pair nope is not free/,
    )
    assert.equal(hosts.leaseOn(VMH4, SAMPLE2)?.holder.id, 'tm-z')
    assert.equal(hosts.held(VMH4, SAMPLE2), 'mason')
    assert.equal(hosts.hostName(VMH3), undefined)
  })

  it('U4.12 spend leaves host pairs out: only the DigitalOcean pair is charged', async () => {
    await importAll('sample1', 'do-1')
    clock = Date.UTC(2026, 11, 15)
    const spend = pairs.spend('2026-12')
    assert.deepEqual(
      spend.pairs.map((pair) => pair.name),
      ['do-1.example-ip.test'],
    )
    assert(spend.total > 0)
    assert.equal(spend.total, pairs.monthDollars())
    assert.deepEqual(
      pairs.spendRows(Date.UTC(2026, 11, 1), clock).map((row) => row.item),
      ['do-1.example-ip.test'],
    )
  })

  it('U13 a host pair’s detach only puts its claim back to pending, asking no provider, and attach takes it again', async () => {
    await importAll('sample1')
    hold('tm-a', { addressPairName: 'sample1.example-ip.test' })
    await pairs.attach('tm-a')
    assert.equal(pairs.claimOf('tm-a')?.state, 'assigned')
    await pairs.detach('tm-a')
    assert.deepEqual(
      [pairs.claimOf('tm-a')?.state, pairs.claimOf('tm-a')?.droplet],
      ['pending', null],
    )
    await pairs.attach('tm-a')
    assert.equal(pairs.claimOf('tm-a')?.state, 'assigned')
    assert.deepEqual(cloud.ipCalls, [])
  })

  it('U4.13 a host pair’s teardown, through destroyed() and through reapMissed, closes its claim without asking DigitalOcean; a DigitalOcean pair still unassigns', async () => {
    await importAll('sample1', 'sample3', 'do-1')
    const machines = new EventEmitter()
    pairs.listen(machines)
    hold('tm-a', { addressPairName: 'sample1.example-ip.test' })
    database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id='tm-a'")
      .run()
    await pairs.attach('tm-a')
    database.db
      .prepare("UPDATE test_machines SET state='destroying' WHERE id='tm-a'")
      .run()
    machines.emit('destroying', 'tm-a')
    const end = Date.now() + 5000
    while (pairs.claimOf('tm-a') != null && Date.now() < end) await delay(5)
    assert.equal(rows()[0]!.release_via, 'destroy')
    // The lease still holds it until the VM is gone.
    assert.deepEqual(
      [pairOf('sample1').state, pairOf('sample1').machine],
      ['assigned', 'tm-a'],
    )
    // A machine destroyed with its claim still open: the reaper's item.
    hold('tm-b', { addressPairName: 'sample3.example-ip.test' })
    database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id='tm-b'")
      .run()
    await pairs.attach('tm-b')
    database.db
      .prepare("UPDATE test_machines SET state='destroyed' WHERE id='tm-b'")
      .run()
    const source = pairs.reapSource()
    const due = (await source.due(clock)).filter(
      (item) => item.kind === 'missed',
    )
    assert.equal(due.length, 1)
    await source.reap(due[0]!)
    await pairs.reaped()
    assert.equal(rows()[1]!.release_via, 'missed')
    assert.deepEqual(cloud.ipCalls, [])
    // A DigitalOcean pair's teardown asks DigitalOcean.
    database.db
      .prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,host_key,machine_key,state,created_at,expires_at)
         VALUES('tm-do','key:k1','test','[]','{}','ubuntu','24.04','x64','digitalocean','do-a','nyc3','s-1vcpu-1gb',1,1,25,0.01,'{}','inbound','601','h','m','ready',1,2)`,
      )
      .run()
    await pairs.claim(lease, 'tm-do', 'do-1.example-ip.test')
    cloud.ipCalls.length = 0
    machines.emit('destroying', 'tm-do')
    while (pairs.claimOf('tm-do') != null && Date.now() < end) await delay(5)
    assert.deepEqual(cloud.ipCalls, [
      'read 203.0.113.10',
      'unassign 203.0.113.10',
    ])
    assert.deepEqual(logs, [])
  })
})
