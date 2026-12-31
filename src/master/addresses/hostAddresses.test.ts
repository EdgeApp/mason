import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import type { Link } from '../../link/link.js'
import {
  asVmHostViews,
  type ProxmoxFacts,
  type VmHostFacts,
  type VmLedgerEntry,
} from '../../shared/api/vmHosts.js'
import { Conflict } from '../api.js'
import { BACKUP_LEAVES_OUT } from '../backupParts.js'
import { MasterDatabase } from '../database.js'
import { resolve } from '../machines/catalog.js'
import type { MachineRequest } from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import { vmHostOffers } from '../machines/vmHostProvider.js'
import { MASTER_SCHEMA, migrateMaster } from '../schema.js'
import { VmHosts } from '../vmhosts.js'

type GatheredOffers = Parameters<typeof resolve>[1]
import {
  HostAddresses,
  LEASE_RECONCILE_MS,
  NoFreeAddress,
  type LeaseRow,
} from './hostAddresses.js'
import { hostPool } from '../../test/testerPools.js'

const POOL = hostPool('vmh4-tests')

const VMH4 = 'fp-vmh4'
const VMH3 = 'fp-vmh3'
/** vmh4's three additional addresses, in numeric order, with their virtual MACs. */
const ADDRESSES = [
  { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' },
  { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' },
  { ip: '198.51.100.173', mac: '02:50:56:01:0c:84' },
]

/** vmh4 as it reports itself: its public bridge vmbr0 and three addresses. */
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

const vm = (
  name: string,
  vmid: number,
  wanIps: string[] = [],
): VmLedgerEntry => ({
  name,
  os: 'linux',
  cpus: 1,
  memoryMb: 1024,
  running: true,
  mason: name.startsWith('mason-'),
  vmid,
  wanIps,
})

interface Rig {
  database: MasterDatabase
  addresses: HostAddresses
  facts: Map<string, VmHostFacts>
  clock: { now: number }
  logs: string[]
}

function rig(): Rig {
  const clock = { now: Date.UTC(2026, 11, 12, 9) }
  const database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  const facts = new Map<string, VmHostFacts>([[VMH4, vmh4()]])
  const logs: string[] = []
  const addresses = new HostAddresses({
    database,
    host: (fingerprint): { name: string; facts: VmHostFacts } | undefined => {
      const found = facts.get(fingerprint)
      return found == null
        ? undefined
        : { name: fingerprint === VMH4 ? 'vmh4' : 'vmh3', facts: found }
    },
    log: (line): void => {
      logs.push(line)
    },
  })
  return { database, addresses, facts, clock, logs }
}

const leases = (r: Rig): LeaseRow[] =>
  r.database.db
    .prepare('SELECT * FROM host_address_leases ORDER BY id')
    .all() as unknown as LeaseRow[]

/** A `test_machines` row on vmh4 in a state, its VM named as the provider names it. */
function testMachine(r: Rig, id: string, state: string): void {
  r.database.db
    .prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,host_key,machine_key,state,created_at,expires_at)
       VALUES(?,'key:k1','test','[]','{}','ubuntu','24.04','x64','proxmox',?,'local-vmh4','1c-1g-10d',1,1,10,0,'{}','inbound',?,?,'h','m',?,1,2)`,
    )
    .run(id, `host:${VMH4}`, `mason-m0-${id}`, `vm:mason-m0-${id}`, state)
}

/** A `cloud_machines` row of pool `ci` in a state; answers its id. */
function poolMachine(r: Rig, state: string): string {
  return String(
    r.database.db
      .prepare(
        "INSERT INTO cloud_machines(pool,provider_id,size,state,created_at,account) VALUES('ci',?,'2c-4g-20d',?,1,?)",
      )
      .run(`mason-m0-ci-${state}`, state, `host:${VMH4}`).lastInsertRowid,
  )
}

/** A released lease of an address, as an earlier machine left it. */
function released(r: Rig, ip: string, at: number, holder = 'tm-old'): void {
  r.database.db
    .prepare(
      "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at,released_at,release_via) VALUES(?,?,'test',?,?,?,'destroy')",
    )
    .run(VMH4, ip, holder, at - 1000, at)
}

/** The plan details of a query. */
const planOf = (db: DatabaseSync, sql: string, ...params: string[]): string[] =>
  (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string
    }>
  ).map((step) => step.detail)

const request = (extra: Partial<MachineRequest>): MachineRequest => ({
  os: 'ubuntu',
  version: '24.04',
  ttlMinutes: 30,
  purpose: 'U3',
  labels: [],
  ...extra,
})

describe('VM hosts’ public addresses (HostAddresses)', () => {
  it('U3.1 leases never-used addresses first, in the facts’ order, then the one with the oldest latest release', () => {
    const r = rig()
    const t0 = r.clock.now
    // .135 was released long ago, then again recently; .173 once, in between.
    released(r, '198.51.100.135', t0 - 50_000)
    released(r, '198.51.100.135', t0 - 1_000)
    released(r, '198.51.100.173', t0 - 20_000)
    assert.equal(
      r.addresses.lease(VMH4, { kind: 'test', id: 'tm-a' }),
      '198.51.100.136',
    )
    // .173's latest release is older than .135's latest.
    assert.equal(
      r.addresses.lease(VMH4, { kind: 'test', id: 'tm-b' }),
      '198.51.100.173',
    )
    assert.equal(
      r.addresses.lease(VMH4, { kind: 'test', id: 'tm-c' }),
      '198.51.100.135',
    )
    assert.deepEqual(r.addresses.free(VMH4), [])
    const open = leases(r).filter((row) => row.released_at == null)
    assert.deepEqual(
      open.map((row) => [row.holder, row.ip, row.held_at]),
      [
        ['tm-a', '198.51.100.136', t0],
        ['tm-b', '198.51.100.173', t0],
        ['tm-c', '198.51.100.135', t0],
      ],
    )
    // Released, the address goes back to the free list and is the one
    // released last, so it is given last.
    r.clock.now += 60_000
    assert.equal(
      r.addresses.release({ kind: 'test', id: 'tm-b' }, 'destroy'),
      '198.51.100.173',
    )
    assert.equal(
      r.addresses.release({ kind: 'test', id: 'tm-b' }, 'destroy'),
      undefined,
    )
    assert.deepEqual(r.addresses.free(VMH4), ['198.51.100.173'])
    assert.deepEqual(r.logs, [
      'Released 198.51.100.173 of vmh4 from test machine tm-b (destroy)',
    ])
    // With no lease at all, the facts’ order.
    const fresh = rig()
    assert.equal(
      fresh.addresses.lease(VMH4, { kind: 'pool', id: '7' }),
      '198.51.100.135',
    )
  })

  it('U3.2 two leases race for the last address: one wins, the other throws NoFreeAddress and writes nothing', () => {
    const r = rig()
    r.addresses.lease(VMH4, { kind: 'test', id: 'tm-a' })
    r.addresses.lease(VMH4, { kind: 'test', id: 'tm-b' })
    // Both resolved while .173 was free; the creates' transactions run one at a time.
    const winner = r.database.transaction(() =>
      r.addresses.lease(VMH4, { kind: 'test', id: 'tm-c' }),
    )
    assert.equal(winner, '198.51.100.173')
    const before = leases(r).length
    assert.throws(
      () =>
        r.database.transaction(() =>
          r.addresses.lease(VMH4, { kind: 'test', id: 'tm-d' }),
        ),
      (error: unknown) =>
        error instanceof NoFreeAddress &&
        error.message === `No public address of ${VMH4} is free`,
    )
    assert.equal(leases(r).length, before)
    assert.equal(r.addresses.addressOf({ kind: 'test', id: 'tm-d' }), undefined)
  })

  it('U3.3 the unique index refuses a second open lease of one address, but not a released one', () => {
    const r = rig()
    r.addresses.lease(VMH4, { kind: 'test', id: 'tm-a' })
    const insert = r.database.db.prepare(
      "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES(?,?,'test',?,1)",
    )
    assert.throws(
      () => insert.run(VMH4, '198.51.100.135', 'tm-b'),
      /UNIQUE constraint failed/,
    )
    // Another host may hold the same text, and a released row is history.
    insert.run(VMH3, '198.51.100.135', 'tm-b')
    released(r, '198.51.100.135', 5)
    assert.throws(
      () =>
        r.database.db
          .prepare(
            "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES(?,?,'vm',?,1)",
          )
          .run(VMH4, '198.51.100.136', 'x'),
      /CHECK constraint failed/,
    )
  })

  it('U3.5 free() leaves out addresses a VM holds with no lease and is empty without a gateway; reconcile reads only the stored facts', async () => {
    const r = rig()
    // VM 101 (not Mason's) holds .136 by its MAC; a Mason VM the stray
    // sweep has yet to remove holds .173.
    r.facts.set(
      VMH4,
      vmh4({
        vms: [
          vm('someones', 101, ['198.51.100.136']),
          vm('mason-m0-tm-stray', 102, ['198.51.100.173']),
        ],
      }),
    )
    assert.deepEqual(r.addresses.free(VMH4), ['198.51.100.135'])
    r.facts.set(
      VMH4,
      vmh4({
        wan: { ...vmh4().wan!, cidr: null, gateway: null },
      }),
    )
    assert.deepEqual(r.addresses.free(VMH4), [])
    assert.throws(
      () => r.addresses.lease(VMH4, { kind: 'test', id: 'tm-x' }),
      NoFreeAddress,
    )
    r.facts.set(VMH4, vmh4({ wan: null }))
    assert.deepEqual(r.addresses.free(VMH4), [])
    r.facts.delete(VMH4)
    assert.deepEqual(r.addresses.free(VMH4), [])

    // Reconcile, over VmHosts as the runtime wires it: stored facts only.
    const stored = new Map<string, VmHostFacts>()
    let asked = 0
    const link = {
      request: async (): Promise<unknown> => {
        asked++
        return await Promise.resolve(stored.get(VMH4))
      },
    } as unknown as Link
    const hosts = new VmHosts({
      nodes: {
        list: (): Array<{
          fingerprint: string
          name: string
          role: string
        }> => [{ fingerprint: VMH4, name: 'vmh4', role: 'worker' }],
        get: (
          fingerprint,
        ): { fingerprint: string; name: string; role: string } | undefined =>
          fingerprint === VMH4
            ? { fingerprint: VMH4, name: 'vmh4', role: 'worker' }
            : undefined,
        link: (): Link => link,
      },
      vmHost: (fingerprint): VmHostFacts | undefined => stored.get(fingerprint),
    })
    const addresses = new HostAddresses({
      database: r.database,
      host: (fingerprint): { name: string; facts: VmHostFacts } | undefined =>
        hosts.named(fingerprint),
    })
    testMachine(r, 'tm-live', 'ready')
    testMachine(r, 'tm-gone', 'destroyed')
    testMachine(r, 'tm-dying', 'destroyed')
    const pool = poolMachine(r, 'destroyed')
    stored.set(
      VMH4,
      vmh4({
        // tm-dying's VM is still on the node: its destroy has yet to happen.
        vms: [
          vm('mason-m0-tm-live', 201, ['198.51.100.135']),
          vm('mason-m0-tm-dying', 202, ['198.51.100.136']),
        ],
      }),
    )
    const insert = r.database.db.prepare(
      'INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES(?,?,?,?,1)',
    )
    insert.run(VMH4, '198.51.100.135', 'test', 'tm-live')
    insert.run(VMH4, '198.51.100.136', 'test', 'tm-dying')
    insert.run(VMH4, '198.51.100.173', 'test', 'tm-gone')
    insert.run(VMH3, '203.0.113.14', 'pool', pool)
    insert.run(VMH3, '203.0.113.34', 'test', 'tm-unknown')
    const source = addresses.reapSource()
    const due = await source.due(r.clock.now)
    assert.equal(due.length, 3)
    for (const id of due) await source.reap(id)
    // At most once a minute.
    assert.deepEqual(await source.due(r.clock.now + 1000), [])
    assert.equal(asked, 0)
    assert.deepEqual(
      leases(r).map((row) => [row.holder, row.release_via]),
      [
        ['tm-live', null],
        ['tm-dying', null],
        ['tm-gone', 'reconcile'],
        [pool, 'reconcile'],
        ['tm-unknown', 'reconcile'],
      ],
    )
    // Once its VM is gone from the stored facts, the destroyed holder's lease goes too.
    stored.set(
      VMH4,
      vmh4({ vms: [vm('mason-m0-tm-live', 201, ['198.51.100.135'])] }),
    )
    assert.equal(addresses.reconcile(), 1)
    assert.deepEqual(await source.due(r.clock.now + LEASE_RECONCILE_MS), [])
    assert.equal(addresses.reconcile(), 0)
    assert.equal(asked, 0)
    assert.deepEqual(addresses.free(VMH4), ['198.51.100.136', '198.51.100.173'])
  })

  it('U3.7 and U3.8 offers carry publicIp only on a Proxmox host with addresses and a gateway; a publicIp request resolves where one is free', () => {
    const r = rig()
    const capability = (facts: ProxmoxFacts): boolean[] =>
      vmHostOffers(facts, 'vmh4', [POOL]).map(
        (offer) => offer.capabilities.publicIp,
      )
    assert.deepEqual(capability(vmh4()), [true])
    assert.deepEqual(capability(vmh4({ wan: null })), [false])
    assert.deepEqual(
      capability(vmh4({ wan: { ...vmh4().wan!, gateway: null } })),
      [false],
    )
    assert.deepEqual(
      capability(vmh4({ wan: { ...vmh4().wan!, addresses: [] } })),
      [false],
    )
    const host: MachineProvider = {
      name: 'proxmox',
      account: `host:${VMH4}`,
    } as MachineProvider
    const droplet: MachineProvider = {
      name: 'digitalocean',
      account: 'do-a',
    } as MachineProvider
    const dropletOffer: PlatformOffer = {
      ...vmHostOffers(vmh4(), 'vmh4', [POOL])[0]!,
      region: 'fra1',
      image: 'ubuntu-24-04-x64',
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
    }
    const gathered = (withDroplet: boolean): GatheredOffers => ({
      answered: [
        ...(withDroplet
          ? [
              {
                provider: droplet,
                catalog: { offers: [dropletOffer], skipped: 0 },
              },
            ]
          : []),
        {
          provider: host,
          catalog: { offers: vmHostOffers(vmh4(), 'vmh4', [POOL]), skipped: 0 },
        },
      ],
    })
    const asked = request({ publicIp: true })
    const platform = { os: 'ubuntu', version: '24.04', publicIp: true }
    const filter = r.addresses.filter(asked)!
    const free = resolve(platform, gathered(true), [], filter)
    assert.deepEqual(
      [free.provider.account, free.offer.region, free.size.priceHourly],
      [`host:${VMH4}`, 'local-vmh4', 0],
    )
    // A full host is skipped for the droplet.
    for (const id of ['tm-a', 'tm-b', 'tm-c'])
      r.addresses.lease(VMH4, { kind: 'test', id })
    const full = resolve(
      platform,
      gathered(true),
      [],
      r.addresses.filter(asked),
    )
    assert.equal(full.provider.account, 'do-a')
    assert.throws(
      () => resolve(platform, gathered(false), [], r.addresses.filter(asked)),
      {
        message: 'No free public address in a region that offers ubuntu 24.04',
      },
    )
    // No filter without publicIp, or with a pair (the pool's filter).
    assert.equal(r.addresses.filter(request({})), undefined)
    assert.equal(
      r.addresses.filter(request({ publicIp: true, addressPair: true })),
      undefined,
    )
  })

  it('U3.12 a node’s removal is refused while a live machine leases its addresses, and releases them host-removed once every holder is in teardown', () => {
    const r = rig()
    r.facts.set(
      VMH3,
      vmh4({
        node: 'vmh3',
        wan: {
          bridge: 'vmbr0',
          cidr: '203.0.113.2/26',
          gateway: '203.0.113.1',
          addresses: [{ ip: '203.0.113.14', mac: '02:50:56:00:c1:14' }],
        },
      }),
    )
    testMachine(r, 'tm-live', 'ready')
    const pool = poolMachine(r, 'ready')
    r.addresses.lease(VMH4, { kind: 'test', id: 'tm-live' })
    r.addresses.lease(VMH4, { kind: 'pool', id: pool })
    r.addresses.lease(VMH3, { kind: 'test', id: 'tm-elsewhere' })
    assert.throws(
      () => r.database.transaction(() => r.addresses.removing(VMH4, 'vmh4')),
      (error: unknown) =>
        error instanceof Conflict &&
        error.message ===
          `vmh4 leases public addresses to test machine tm-live, ci · ${pool}; destroy them first`,
    )
    // A refused removal releases nothing.
    assert.equal(leases(r).filter((row) => row.released_at != null).length, 0)
    r.database.db
      .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
      .run(Number(pool))
    assert.throws(() => r.addresses.removing(VMH4, 'vmh4'), {
      message:
        'vmh4 leases public addresses to test machine tm-live; destroy it first',
    })
    r.database.db
      .prepare("UPDATE test_machines SET state='destroying' WHERE id='tm-live'")
      .run()
    r.database.transaction(() => r.addresses.removing(VMH4, 'vmh4'))
    assert.deepEqual(
      leases(r).map((row) => [row.host, row.holder, row.release_via]),
      [
        [VMH4, 'tm-live', 'host-removed'],
        [VMH4, pool, 'host-removed'],
        [VMH3, 'tm-elsewhere', null],
      ],
    )
    assert.deepEqual(r.logs, [
      'Released 2 public address lease(s) of vmh4, which was removed',
    ])
  })

  it('U3.13 migration 54 adds the table and indexes to a schema 53 database; the backup carries it; the lease choice seeks each address', () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'hal-'),
    )
    const file = path.join(root, 'master.sqlite')
    const db = new DatabaseSync(file)
    migrateMaster(db)
    db.exec(`DROP TABLE host_address_leases;
      UPDATE meta SET value='53' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 54)
    assert.deepEqual(
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE tbl_name='host_address_leases' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
      [
        'host_address_leases',
        'host_address_leases_latest',
        'host_address_leases_open',
        'host_address_leases_open_holder',
      ],
    )
    const clock = { now: 1_800_000_000_000 }
    const database = new MasterDatabase(db, () => clock.now)
    const facts = vmh4()
    const prepared: string[] = []
    const real = db.prepare.bind(db)
    db.prepare = ((sql: string): StatementSync => {
      prepared.push(sql)
      return real(sql)
    }) as typeof db.prepare
    const addresses = new HostAddresses({
      database,
      host: (): { name: string; facts: VmHostFacts } => ({
        name: 'vmh4',
        facts,
      }),
    })
    const insert = real(
      "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at,released_at,release_via) VALUES(?,?,'test',?,1,?,'destroy')",
    )
    // In one transaction: a thousand of their own take seconds on a slow disk.
    db.exec('BEGIN')
    for (let i = 0; i < 1000; i++)
      insert.run(VMH4, ADDRESSES[i % 3]!.ip, `tm-${i}`, 1000 + i)
    db.exec('COMMIT')
    // Three open test leases, on another host.
    ;['tm-a', 'tm-b', 'tm-c'].forEach((id, i) =>
      real(
        "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES('fp-other',?,'test',?,1)",
      ).run(`203.0.113.${10 + i}`, id),
    )
    assert.deepEqual(
      [...addresses.openTest()],
      [
        ['tm-a', '203.0.113.10'],
        ['tm-b', '203.0.113.11'],
        ['tm-c', '203.0.113.12'],
      ],
    )
    // Each address's latest release, one seek on (host, ip) each.
    const choice =
      'SELECT released_at FROM host_address_leases WHERE host=? AND ip=? ORDER BY released_at DESC LIMIT 1'
    const plan = planOf(db, choice, VMH4, ADDRESSES[0]!.ip)
    assert.deepEqual(plan, [
      'SEARCH host_address_leases USING COVERING INDEX host_address_leases_latest (host=? AND ip=?)',
    ])
    const gets: string[] = []
    const statement = real(choice)
    const counted = new Proxy(statement, {
      get: (target, key): unknown =>
        key === 'get'
          ? (...args: unknown[]): unknown => {
              gets.push(String(args[1]))
              return (target.get as (...a: unknown[]) => unknown)(...args)
            }
          : (Reflect.get(target, key) as unknown),
    })
    db.prepare = ((sql: string): StatementSync => {
      prepared.push(sql)
      return sql === choice ? counted : real(sql)
    }) as typeof db.prepare
    // tm-999 released .135 last (1999); .136 at 1997 is the oldest latest.
    assert.equal(
      addresses.lease(VMH4, { kind: 'test', id: 'tm-new' }),
      '198.51.100.136',
    )
    assert.deepEqual(
      gets,
      ADDRESSES.map((entry) => entry.ip),
    )
    assert(!prepared.some((sql) => /GROUP BY/i.test(sql)), prepared.join('\n'))
    // Every read by host of the open leases (free, view, the wan routes'
    // guard, the node removal) seeks the partial unique index: never a
    // (host) range over the history, never a scan.
    prepared.length = 0
    addresses.free(VMH4)
    addresses.view(VMH4)
    addresses.leasedTo(VMH4, ADDRESSES[0]!.ip)
    database.transaction(() => {
      addresses.removing('fp-none', 'none')
    })
    const reads = prepared.filter((sql) => /host=\?/.test(sql))
    assert.equal(reads.length, 5, reads.join('\n'))
    for (const sql of reads) {
      const details = planOf(
        db,
        sql,
        ...sql
          .split('?')
          .slice(1)
          .map(() => VMH4),
      )
      assert(
        details.some(
          (detail) =>
            detail.startsWith(
              'SEARCH l USING INDEX host_address_leases_open (host=?',
            ) ||
            detail.startsWith(
              'SEARCH host_address_leases USING INDEX host_address_leases_open (host=?',
            ),
        ) &&
          !details.some((detail) =>
            /^SCAN (l|host_address_leases)\b/.test(detail),
          ),
        `${sql}\n${details.join('\n')}`,
      )
    }
    // stale(), the reconcile's read each minute: the open rows only, never a
    // scan of every lease ever written.
    prepared.length = 0
    addresses.stale()
    const staleRead = prepared.find((sql) => /COALESCE\(m\.state/.test(sql))!
    const staleDetails = planOf(db, staleRead)
    assert(
      staleDetails.some((detail) =>
        detail.startsWith('SCAN l USING INDEX host_address_leases_open'),
      ) && !staleDetails.some((detail) => /^SCAN l$/.test(detail)),
      `${staleRead}\n${staleDetails.join('\n')}`,
    )
    // openTest(): the partial (holder_kind, holder) index, open rows only.
    assert.deepEqual(
      planOf(
        db,
        "SELECT holder, ip FROM host_address_leases WHERE holder_kind='test' AND released_at IS NULL",
      ),
      [
        'SEARCH host_address_leases USING INDEX host_address_leases_open_holder (holder_kind=?)',
      ],
    )
    const open = addresses.openTest()
    assert.equal(open.size, 4)
    assert.equal(open.get('tm-new'), '198.51.100.136')
    assert.equal(
      (
        real(
          "SELECT COUNT(*) AS n FROM host_address_leases INDEXED BY host_address_leases_open_holder WHERE holder_kind='test' AND released_at IS NULL",
        ).get() as { n: number }
      ).n,
      4,
    )
    // The leases are in the backup.
    assert(!BACKUP_LEAVES_OUT.tables.includes('host_address_leases'))
    const copy = path.join(root, 'backup.sqlite')
    real('VACUUM INTO ?').run(copy)
    const backup = new DatabaseSync(copy)
    assert.equal(
      (
        backup
          .prepare('SELECT COUNT(*) AS n FROM host_address_leases')
          .get() as { n: number }
      ).n,
      1004,
    )
    backup.close()
    db.close()
  })

  it('U3.16 view lists each address with its MAC and holder: free, a test machine’s lease, and an outside VM by its vmid; the cleaner keeps them', () => {
    const r = rig()
    r.facts.set(VMH4, vmh4({ vms: [vm('someones', 101, ['198.51.100.173'])] }))
    r.addresses.lease(VMH4, { kind: 'test', id: 'tm-a' })
    const view = r.addresses.view(VMH4)
    assert.deepEqual(view, [
      {
        ip: '198.51.100.135',
        mac: '02:50:56:01:0c:f3',
        holder: { kind: 'test', id: 'tm-a' },
      },
      {
        ip: '198.51.100.136',
        mac: '02:50:56:01:0c:64',
        holder: { kind: 'free' },
      },
      {
        ip: '198.51.100.173',
        mac: '02:50:56:01:0c:84',
        holder: { kind: 'outside', vmid: 101 },
      },
    ])
    assert.equal(
      r.addresses.leasedTo(VMH4, '198.51.100.135'),
      'test machine tm-a',
    )
    assert.equal(r.addresses.leasedTo(VMH4, '198.51.100.136'), undefined)
    // A pool machine's lease names its pool.
    const pool = poolMachine(r, 'ready')
    r.addresses.lease(VMH4, { kind: 'pool', id: pool })
    assert.deepEqual(r.addresses.view(VMH4)![1]!.holder, {
      kind: 'pool',
      pool: 'ci',
      id: pool,
    })
    assert.equal(r.addresses.leasedTo(VMH4, '198.51.100.136'), `ci · ${pool}`)
    // An outside VM with no vmid (a ledger from before it) still holds it.
    r.facts.set(
      VMH4,
      vmh4({
        vms: [{ ...vm('someones', 101, ['198.51.100.173']), vmid: undefined }],
      }),
    )
    assert.deepEqual(r.addresses.view(VMH4)![2]!.holder, { kind: 'outside' })
    // No addresses: no listing.
    r.facts.set(VMH4, vmh4({ wan: null }))
    assert.equal(r.addresses.view(VMH4), undefined)
    r.facts.set(VMH4, vmh4({ wan: { ...vmh4().wan!, addresses: [] } }))
    assert.equal(r.addresses.view(VMH4), undefined)
    // Through the web's cleaner, every holder and the facts' ledger fields stay.
    const answer = [
      {
        fingerprint: VMH4,
        name: 'vmh4',
        online: true,
        facts: vmh4({ vms: [vm('someones', 101, ['198.51.100.173'])] }),
        addresses: view,
      },
      {
        fingerprint: VMH3,
        name: 'vmh3',
        online: false,
        facts: vmh4({ node: 'vmh3', wan: null }),
      },
    ]
    const cleaned = asVmHostViews(JSON.parse(JSON.stringify(answer)))
    assert.deepEqual(JSON.parse(JSON.stringify(cleaned)), answer)
    assert.deepEqual(
      asVmHostViews([
        {
          ...answer[0],
          addresses: [
            {
              ip: '198.51.100.136',
              mac: '02:50:56:01:0c:64',
              holder: { kind: 'pool', pool: 'ci', id: '4' },
            },
          ],
        },
      ])[0]!.addresses,
      [
        {
          ip: '198.51.100.136',
          mac: '02:50:56:01:0c:64',
          holder: { kind: 'pool', pool: 'ci', id: '4' },
        },
      ],
    )
    assert.throws(() =>
      asVmHostViews([
        {
          ...answer[0],
          addresses: [{ ip: 'x', mac: 'y', holder: { kind: 'someone' } }],
        },
      ]),
    )
  })
})
