import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { StatementSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import {
  asNodeCards,
  asTopology,
  asTopologyLoad,
  asPools,
  TOPOLOGY_PATH,
  topologyLoadPath,
  type Topology,
} from '../shared/api/index.js'
import type { Link } from '../link/link.js'
import { NODE_MONITOR } from '../node/nodeMonitor.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { proofLog } from '../test/proofLog.js'
import { shape } from '../test/readFixture.js'
import { testerRig, type TesterRig } from '../test/testerRig.js'
import { version } from '../version.js'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { nodeViews, runningStage, workerStatus } from './reads.js'
import { localOperator, type Actor } from './roles.js'
import type { Master } from './runtime.js'
import { topology } from './topology.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const directory = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

const READING = {
  ageMs: 0,
  cpuPercent: 42,
  cpuPeakPercent: 61,
  load: [1.9, 2.8, 2.4],
  memoryUsedBytes: 1,
  memoryTotalBytes: 4,
  diskUsedBytes: 1,
  diskTotalBytes: 2,
  receivedKbps: 120,
  sentKbps: 30,
}

/** A row of a table, with the values given. */
function insert(
  master: Master,
  table: string,
  values: Record<string, string | number | null>,
): void {
  const names = Object.keys(values)
  master.database.db
    .prepare(
      `INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`,
    )
    .run(...Object.values(values))
}

const nodeRow = (
  name: string,
  more: Record<string, string | number> = {},
): Record<string, string | number> => ({
  fingerprint: `fp-${name}`,
  public_key: 'k',
  certificate_hash: 'c',
  role: 'worker',
  host: '192.0.2.1',
  port: 9310,
  name,
  added_at: 1,
  ...more,
})

const vmRow = (
  id: string,
  more: Record<string, string | number | null> = {},
): Record<string, string | number | null> => ({
  id,
  owner: 'account:7',
  purpose: `purpose of ${id}`,
  labels: '[]',
  request: '{}',
  os: 'ubuntu',
  version: '24.04',
  arch: 'x64',
  provider: 'digitalocean',
  account: 'do',
  region: 'nyc3',
  size: 's-1vcpu-2gb',
  cores: 1,
  memory_gb: 2,
  disk_gb: 50,
  price_hourly: 0.01,
  capabilities: '{}',
  reach: 'inbound',
  host_key: 'h',
  machine_key: 'm',
  state: 'ready',
  created_at: 5,
  expires_at: 9e12,
  ...more,
})

const cloudMachineRow = (
  pool: string,
  more: Record<string, string | number | null> = {},
): Record<string, string | number | null> => ({
  pool,
  size: 's-1vcpu-2gb',
  state: 'ready',
  created_at: 5,
  ...more,
})

const poolSetting = (name: string, more: Json = {}): Json => ({
  name,
  type: 'linux',
  account: 'do',
  region: 'nyc3',
  size: 's-1vcpu-2gb',
  image: 'ubuntu-24-04-x64',
  labels: ['tester', 'builder'],
  maxNodes: 9,
  ...more,
})

/** Every statement run while `act` does, with how often. */
function statements(master: Master, act: () => unknown): string[] {
  const db = master.database.db
  const seen: string[] = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql: string): StatementSync => {
    const statement = prepare(sql)
    for (const method of ['all', 'get', 'run', 'iterate'] as const) {
      const run = statement[method].bind(statement) as (
        ...values: unknown[]
      ) => never
      statement[method] = (...values: unknown[]): never => {
        seen.push(sql)
        return run(...values)
      }
    }
    return statement
  }
  try {
    act()
  } finally {
    delete (db as { prepare?: unknown }).prepare
  }
  return seen
}

/**
 * A read as the page takes it: its cleaner keeps every field sent, but for
 * the nodes', whose own cleaner leaves out what no page shows.
 */
function whole(json: Json): Topology {
  const { worker, ...own } = json.master
  shape(asTopology, { ...json, master: own, nodes: [] })
  const read = asTopology(json)
  assert.equal(read.nodes.length, json.nodes.length)
  assert.equal(read.master.worker?.name, worker?.name)
  return read
}

const manager: Actor = { role: 'manager', accountId: 7, label: 'account:7' }
const topologyOf = (master: Master, actor = localOperator): Topology =>
  JSON.parse(JSON.stringify(topology(master, actor, version))) as Topology

describe('The topology read, over a whole database', function () {
  this.timeout(60_000)
  let c: Cluster
  let master: Master
  const links = (): Map<string, Link> =>
    (master.registry as unknown as { links: Map<string, Link> }).links

  before(async () => {
    c = await cluster(path.join(directory('topology-'), 'cluster'), {
      coWorker: true,
    })
    master = c.master.master!
    // Rows of runs and machines no project or account here made.
    master.database.db.exec('PRAGMA foreign_keys=OFF')
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'Lab cloud',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    for (const [name, connected] of [
      ['busy', true],
      ['preparing', true],
      ['idle', true],
      ['offline', false],
      ['pooled', true],
      ['cloudy', true],
      ['served', true],
    ] as const) {
      insert(
        master,
        'nodes',
        nodeRow(name, name === 'served' ? { role: 'host' } : {}),
      )
      if (connected)
        links().set(`fp-${name}`, {
          closed: false,
          close: () => undefined,
        } as unknown as Link)
      if (name === 'idle') continue
      insert(master, 'worker_inventory', {
        fingerprint: `fp-${name}`,
        inventory: JSON.stringify({
          version: '2.0.0',
          os: 'macos',
          osVersion: '26.1',
          arch: 'arm64',
          freeDisk: 5,
          ...(name === 'busy' ? {} : { xcodes: [{ version: '26.0' }] }),
          tools: { node: ['24.1.0'] },
          helper: 'missing',
          ...(name === 'offline' ? { quarantine: 'why' } : {}),
          checklist: [{ id: 'helper', title: 'Install the helper' }],
          system: { apt: ['one', 'two'] },
          name: 'as reported',
        }),
        updated: 1,
      })
    }
    for (const [stage, worker, status] of [
      ['compile', 'busy', 'running'],
      ['late', 'busy', 'preparing'],
      ['warm', 'preparing', 'preparing'],
      ['over', 'idle', 'succeeded'],
    ] as const)
      insert(master, 'job_stages', {
        job_id: 'run-1',
        name: stage,
        position: 0,
        kind: 'stage',
        status,
        worker: `fp-${worker}`,
      })
    insert(
      master,
      'cloud_machines',
      cloudMachineRow('pool-0', { fingerprint: 'fp-pooled' }),
    )
    insert(master, 'cloud_hosts', {
      name: 'cloudy',
      account: 'do',
      provider: 'digitalocean',
      region: 'nyc3',
      size: 's',
      image: 'i',
      fingerprint: 'fp-cloudy',
      state: 'ready',
      created_at: 1,
      updated_at: 1,
      role: 'worker',
    })
    for (const [device, unshare] of [
      ['a', 0],
      ['b', 0],
      ['c', 1],
    ] as const)
      insert(master, 'node_devices', {
        node: 'fp-idle',
        device,
        unshare_after_lease: unshare,
        created_at: 1,
        updated_at: 1,
      })
  })
  after(async () => {
    for (const fingerprint of [...links().keys()])
      if (fingerprint.startsWith('fp-')) links().delete(fingerprint)
    await c?.close()
  })

  it('U6 nodeViews answers what each node alone answers, field by field', () => {
    for (const options of [{}, { brief: true }, { brief: true, history: true }])
      assert.deepEqual(
        nodeViews(master, options),
        master.registry.list().map((node) => {
          const stage = runningStage(master, node.fingerprint)
          return {
            ...node,
            checklist: [],
            ...master.nodeDetails(node.fingerprint, options),
            status: workerStatus(master, node),
            ...(stage == null ? {} : { stage }),
            sharedDevices: node.name === 'idle' ? 2 : 0,
          }
        }),
      )
    const views = new Map(
      asNodeCards(JSON.parse(JSON.stringify(nodeViews(master)))).map((node) => [
        node.name,
        node,
      ]),
    )
    const told = (name: string): unknown[] => {
      const { status, stage, managedBy } = views.get(name)!
      return [status, stage, managedBy]
    }
    assert.deepEqual(told('busy'), ['busy', 'run-1 compile', undefined])
    assert.deepEqual(told('preparing'), ['busy', undefined, undefined])
    assert.deepEqual(told('idle'), ['idle', undefined, undefined])
    assert.deepEqual(told('offline'), ['offline', undefined, undefined])
    assert.deepEqual(told('pooled'), ['idle', undefined, 'pool'])
    assert.deepEqual(told('cloudy'), ['idle', undefined, 'cloud'])
    assert.deepEqual(told('served'), ['idle', undefined, undefined])
    assert.deepEqual(views.get('busy')!.inventory!.xcodes, [])
    assert.deepEqual(views.get('offline')!.inventory!.tools, {
      node: ['24.1.0'],
    })
    assert.equal(views.get('idle')!.inventory, undefined)
    const own = [...views.values()].filter(
      (node) => node.managedBy === 'master',
    )
    assert.equal(own.length, 1, 'the worker in the master')
  })

  it('U6 the master’s worker is the master’s, and the master says what it is', async () => {
    const read = whole(topologyOf(master))
    assert.equal(read.master.fingerprint, master.identity.fingerprint)
    assert.equal(read.master.worker?.managedBy, 'master')
    assert.equal(read.master.version, version)
    assert.equal(read.master.name, master.ownName())
    assert(read.master.system.version !== '')
    assert.deepEqual(read.nodes.map((node) => node.name).sort(), [
      'busy',
      'cloudy',
      'idle',
      'offline',
      'pooled',
      'preparing',
      'served',
    ])
    assert.deepEqual(read.accounts, [
      { id: 'do', name: 'Lab cloud', provider: 'digitalocean' },
    ])
    assert.equal(read.host, undefined)
    assert.equal(read.deviceFarmAccount, undefined)
    assert.deepEqual(read.hidden, [])
    master.nodeMonitors.setOwn(READING)
    await master.settings.set(localOperator, 'host', {
      origin: 'https://apps.example.test',
      workerOrigin: 'https://apps.example.test:9320',
    })
    await master.settings.set(localOperator, 'master', {
      origin: 'https://mason.example.test',
    })
    insert(master, 'cloud_hosts', {
      name: 'apps',
      account: 'do',
      provider: 'digitalocean',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'i',
      fingerprint: 'fp-served',
      state: 'ready',
      created_at: 1,
      updated_at: 1,
    })
    const later = topologyOf(master)
    assert.equal(later.master.monitor?.cpuPercent, 42)
    assert.equal(later.master.origin, 'https://mason.example.test')
    assert.deepEqual(later.host, {
      origin: 'https://apps.example.test',
      account: 'do',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
    })
  })

  it('U6 the Device Farm account is named while Device Farm is on', () => {
    const setting = master.deviceFarmSetting.bind(master)
    master.deviceFarmSetting = (): ReturnType<typeof setting> => ({
      ...setting(),
      account: 'farm',
    })
    try {
      assert.equal(topologyOf(master).deviceFarmAccount, 'farm')
    } finally {
      delete (master as { deviceFarmSetting?: unknown }).deviceFarmSetting
    }
  })

  it('U6 a cluster of 60 is read in as many queries as one of 3, each through its index, whatever has ended', async () => {
    const grow = async (from: number, to: number): Promise<void> => {
      for (let n = from; n < to; n++) {
        insert(master, 'nodes', nodeRow(`n${n}`))
        insert(master, 'worker_inventory', {
          fingerprint: `fp-n${n}`,
          inventory: '{"version":"2.0.0","os":"linux","tools":{}}',
          updated: 1,
        })
        insert(master, 'test_machines', vmRow(`tm-${n}`, { pool: `pool-${n}` }))
        insert(
          master,
          'cloud_machines',
          cloudMachineRow(`pool-${n}`, { fingerprint: `fp-n${n}` }),
        )
      }
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 10,
        pools: Array.from({ length: to }, (_, n) => poolSetting(`pool-${n}`)),
      })
    }
    const reads = {
      topology: (): unknown => topologyOf(master),
      nodeViews: (): unknown => nodeViews(master),
      brief: (): unknown => nodeViews(master, { brief: true, history: true }),
    }
    const run = (): Record<string, string[]> =>
      Object.fromEntries(
        Object.entries(reads).map(([name, read]) => [
          name,
          statements(master, read),
        ]),
      )
    await grow(0, 3)
    const few = run()
    assert.equal(topologyOf(master).pools!.length, 3)
    await grow(3, 60)
    const many = run()
    const read = topologyOf(master)
    assert.deepEqual(
      [read.pools!.length, read.vms!.length, read.nodes.length],
      [60, 60, 67],
    )
    assert.deepEqual(many, few)

    // What has ended stays in its tables, and is neither read nor answered.
    const { db } = master.database
    db.exec('BEGIN')
    for (let n = 0; n < 3_000; n++) {
      insert(master, 'job_stages', {
        job_id: `old-${n}`,
        name: 'compile',
        position: 0,
        kind: 'stage',
        status: 'succeeded',
        worker: 'fp-idle',
      })
      insert(
        master,
        'test_machines',
        vmRow(`tm-old-${n}`, { state: 'destroyed', pool: 'pool-1' }),
      )
      insert(
        master,
        'cloud_machines',
        cloudMachineRow('pool-1', {
          state: 'destroyed',
          fingerprint: `fp-old-${n}`,
        }),
      )
      insert(master, 'nodes', nodeRow(`old-${n}`, { removed: 1 }))
      insert(master, 'worker_inventory', {
        fingerprint: `fp-old-${n}`,
        inventory: '{"version":"1.0.0"}',
        updated: 1,
      })
    }
    db.exec('COMMIT')
    assert.deepEqual(run(), few)
    assert.deepEqual(topologyOf(master), read)
    const scans = [...new Set(Object.values(few).flat())].flatMap((sql) =>
      (
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
          detail: string
        }>
      )
        .map((row) => row.detail)
        .filter((detail) => detail.startsWith('SCAN'))
        .map((detail) => `${detail} | ${sql}`),
    )
    const allowed =
      /^SCAN (nodes|cloud_hosts|node_devices|pool_browser_probes|json_each)\b|^SCAN (test_machines|host_address_leases) USING (COVERING )?INDEX \w*(pool|open)/
    assert.deepEqual(
      scans.filter((scan) => !allowed.test(scan)),
      [],
    )
  })

  it('U6 a person reads the purposes of their own VMs alone; an administrator every one', () => {
    for (const row of [
      vmRow('tm-mine', { purpose: 'mine alone', created_at: 1 }),
      vmRow('tm-key', {
        owner: 'key:abc',
        creator_account: 7,
        purpose: 'made by my key',
        created_at: 2,
      }),
      vmRow('tm-theirs', {
        owner: 'account:8',
        creator_account: 8,
        purpose: 'PURPOSE-HIDDEN',
        labels: '["LABEL-HIDDEN"]',
        project: 'PROJECT-HIDDEN',
        address: '198.51.100.77',
        host_key: 'HOSTKEY-HIDDEN',
        machine_key: 'MACHINEKEY-HIDDEN',
        reach_token_hash: 'TOKEN-HIDDEN',
        state: 'init-failed',
        init_exit: 3,
        created_at: 3,
        ready_at: 4,
      }),
    ])
      insert(master, 'test_machines', row)
    const vms = (actor: Actor): Map<string, Json> =>
      new Map(topologyOf(master, actor).vms!.map((vm) => [vm.id, vm]))
    const theirs = vms(manager)
    assert.equal(theirs.size, vms(localOperator).size, 'every live VM')
    assert.deepEqual(
      ['tm-mine', 'tm-key', 'tm-theirs'].map((id) => {
        const { mine, purpose } = theirs.get(id)
        return [mine, purpose]
      }),
      [
        [true, 'mine alone'],
        [true, 'made by my key'],
        [false, undefined],
      ],
    )
    const other = theirs.get('tm-theirs')
    assert.deepEqual(
      [other.state, other.initExit, other.readyAt, other.provider],
      ['init-failed', 3, 4, 'digitalocean do'],
    )
    assert.equal(vms(localOperator).get('tm-theirs').purpose, 'PURPOSE-HIDDEN')
    // A key's own are those it made itself.
    const byKey: Actor = {
      role: 'manager',
      accountId: 7,
      keyId: 'other',
      label: 'key:other',
    }
    assert.equal(vms(byKey).get('tm-key').mine, false)
    for (const [actor, hidden] of [
      [manager, /-HIDDEN|198\.51\.100\.77|account:8/],
      [localOperator, /(?<!PURPOSE)-HIDDEN|198\.51\.100\.77|account:8|key:abc/],
    ] as const)
      assert.doesNotMatch(JSON.stringify(topologyOf(master, actor)), hidden)
  })
})

describe('The topology read, over HTTP', function () {
  this.timeout(120_000)
  let rig: TesterRig
  let master: Master
  const people = {} as Record<
    'admin' | 'manager' | 'developer' | 'tester' | 'other',
    number
  >
  const get = async (
    route: string,
    who: keyof typeof people | { key: string },
    show: (json: Json) => unknown = (json) => json,
  ): Promise<{ status: number; json: Json; text: string }> => {
    const running = rig.c.master
    const session =
      typeof who === 'string'
        ? master.auth.start(people[who], '127.0.0.1').token
        : undefined
    const response = await pinnedFetch(
      running.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
      {
        method: 'GET',
        headers:
          typeof who === 'string'
            ? { cookie: `${MASTER_SESSION_COOKIE}=${session}` }
            : { authorization: `Bearer ${who.key}` },
      },
      running.web!.certificate!.pin,
    )
    const text = await response.text()
    const json = JSON.parse(text) as Json
    proofLog(
      `GET ${route}  (${typeof who === 'string' ? (who === 'other' ? 'another manager' : who) : 'an API key'})`,
      `${response.status} ${JSON.stringify(response.status === 200 ? show(json) : json, null, 1)}`,
    )
    return { status: response.status, json, text }
  }
  /** What the log shows of a whole read. */
  const summary = (json: Json): unknown => ({
    master: { name: 'the master', system: json.master.system.os },
    nodes: json.nodes.map((node: Json) => `${node.name}: ${node.status}`),
    accounts: json.accounts,
    pools: json.pools?.map(
      (pool: Json) => `${pool.name}: ${pool.machines.length} machines`,
    ),
    vms: json.vms?.map((vm: Json) => ({
      state: vm.state,
      size: vm.size,
      pool: vm.pool,
      mine: vm.mine,
      purpose: vm.purpose,
    })),
    hidden: json.hidden,
  })

  before(async () => {
    rig = await testerRig(directory('topology-http-'))
    master = rig.c.master.master!
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: [poolSetting('testers')],
    })
    for (const name of [
      'admin',
      'manager',
      'developer',
      'tester',
      'other',
    ] as const)
      people[name] = (
        await master.people.create(localOperator, {
          name: `Sample ${name}`,
          emails: [`sample.${name}@example.test`],
          role: name === 'other' ? 'manager' : name,
        })
      ).id
  })
  after(async () => {
    await rig?.close()
  })

  it('E3 each role reads the cluster it may see, and a pool machine names its node once it has paired', async () => {
    const actor = (id: number): Actor => ({
      role: 'manager',
      accountId: id,
      label: `account:${id}`,
    })
    const key = master.keys.create(actor(people.manager), {
      role: 'manager',
      name: 'sample key',
      permissions: ['testMachines.lease', 'nodes.read'],
    }).token
    const machine = async (purpose: string, by: Actor): Promise<string> =>
      (
        await master.testMachines.create(by, {
          platform: { os: 'ubuntu', version: '24.04' },
          ttlMinutes: 60,
          purpose,
        })
      ).id
    await machine('try the parser', actor(people.manager))
    const made = await rig.c.api(
      'POST',
      '/api/v2/test-machines',
      {
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes: 60,
        purpose: 'made by a key',
      },
      key,
    )
    assert.equal(made.status, 201, made.text)
    const theirs = await machine('nobody else reads this', actor(people.other))
    await rig.c.until(
      () => master.testMachines.row(theirs)?.state === 'ready',
      20_000,
      'the VM ready',
    )

    const own = await get(TOPOLOGY_PATH, 'manager', summary)
    assert.equal(own.status, 200, own.text)
    const read = whole(own.json)
    assert.equal(read.vms!.length, 3)
    assert.deepEqual(read.vms!.flatMap((vm) => vm.purpose ?? []).sort(), [
      'made by a key',
      'try the parser',
    ])
    assert.doesNotMatch(own.text, /nobody else reads this/)
    const all = await get(TOPOLOGY_PATH, 'admin', summary)
    assert.equal(
      all.json.vms.filter((vm: Json) => vm.purpose != null).length,
      3,
    )
    for (const role of ['developer', 'tester'] as const) {
      assert.equal((await get(TOPOLOGY_PATH, role)).status, 403)
      assert.equal(
        (await get(topologyLoadPath({ master: true }), role)).status,
        403,
      )
    }

    // A pool machine, before and after its node pairs.
    rig.cloud.bootDelayMs = 1_500
    const making = (
      master.pools as unknown as {
        create(pool: Json, installer: Json): Promise<void>
      }
    ).create(master.pools.pool('testers'), {
      repository: 'EdgeApp/mason',
      version,
    })
    const machines = async (): Promise<Json[]> =>
      (
        await get(TOPOLOGY_PATH, 'admin', (json) =>
          json.pools[0].machines.map((entry: Json) => ({
            state: entry.state,
            node:
              entry.fingerprint == null
                ? undefined
                : json.nodes.find(
                    (node: Json) => node.fingerprint === entry.fingerprint,
                  )?.name,
          })),
        )
      ).json.pools[0].machines
    await rig.c.until(
      () => master.pools.machines().length === 1,
      20_000,
      'the machine being made',
    )
    const [before] = await machines()
    assert.equal('fingerprint' in before, false)
    await making
    await rig.c.until(
      () => master.pools.machines()[0]?.state === 'ready',
      30_000,
      'the machine paired',
    )
    const [paired] = await machines()
    assert.equal(paired.id, before.id)
    assert(master.registry.get(paired.fingerprint) != null)
    // The Pools page's read carries it too.
    const pools = await get('/api/v2/cloud/pools', 'manager', () => 'pools')
    assert.equal(
      asPools(pools.json)[0]!.machines[0]!.fingerprint,
      paired.fingerprint,
    )
  })

  it('U6 a key’s permission list leaves parts out, and the answer names them', async () => {
    const keyed = async (permissions: string[]): Promise<Json> => {
      const reply = await get(
        TOPOLOGY_PATH,
        {
          key: master.keys.create(localOperator, {
            role: 'manager',
            permissions,
          }).token,
        },
        summary,
      )
      assert.equal(reply.status, 200, reply.text)
      return reply.json
    }
    await master.settings.set(localOperator, 'host', {
      origin: 'https://apps.example.test',
      workerOrigin: 'https://apps.example.test:9320',
    })
    const bare = await keyed(['nodes.read'])
    assert.deepEqual(bare.hidden, [
      'host',
      'accounts',
      'deviceFarmAccount',
      'pools',
      'vms',
    ])
    assert.deepEqual(Object.keys(bare).sort(), ['hidden', 'master', 'nodes'])
    assert.doesNotMatch(
      JSON.stringify(bare),
      /apps\.example\.test|s-1vcpu-2gb|"testers"|"do"/,
    )
    assert(bare.nodes.length > 0)
    const leasing = await keyed(['nodes.read', 'testMachines.lease'])
    assert.equal(leasing.vms.length, 3)
    assert.equal('pools' in leasing, false)
    const settings = await keyed(['nodes.read', 'settings.read'])
    assert.deepEqual(settings.hidden, ['vms'])
    assert.equal(settings.pools.length, 1)
    assert.equal('vms' in settings, false)
    const { status } = await get(topologyLoadPath({ vm: 'tm-any' }), {
      key: master.keys.create(localOperator, {
        role: 'manager',
        permissions: ['nodes.read'],
      }).token,
    })
    assert.equal(status, 403)
  })

  it('U6 one machine’s load: a node’s, a VM’s, the master’s, and no other', async () => {
    const node = rig.c.fingerprint('pve')
    const link = master.registry.link(node)!
    for (const ageMs of [240_000, 120_000, 0])
      void master.nodeMonitors.methods().events![NODE_MONITOR]!(
        { ...READING, ageMs },
        link,
      )
    master.nodeMonitors.setOwn(READING)
    const load = async (route: string): Promise<Json> => {
      const reply = await get(route, 'manager', (json) => ({
        cpuPercent: json.monitor?.cpuPercent,
        readings: json.history.length,
      }))
      assert.equal(reply.status, 200, reply.text)
      return shape(asTopologyLoad, reply.json)
    }
    const nodes = await load(topologyLoadPath({ node }))
    assert.equal(nodes.history.length, 3)
    assert.equal(nodes.monitor.cpuPercent, 42)
    assert.equal(
      (await load(topologyLoadPath({ master: true }))).history.length > 0,
      true,
    )
    const vm = master.testMachines.topology(localOperator)[0]!.id
    assert.deepEqual(await load(topologyLoadPath({ vm })), { history: [] })
    const refused = async (query: string, status: number): Promise<void> => {
      const reply = await get(`${TOPOLOGY_PATH}/load${query}`, 'manager')
      assert.equal(reply.status, status, `${query}: ${reply.text}`)
    }
    for (const query of [
      '',
      '?node=',
      '?master=2',
      `?vm=${vm}&master=1`,
      '?node=a&node=b',
    ])
      await refused(query, 400)
    await refused('?node=no-such-node', 404)
    await refused('?vm=tm-none', 404)
    master.testMachines.destroy(localOperator, vm)
    await rig.c.until(
      () => master.testMachines.row(vm)?.state === 'destroyed',
      20_000,
      'the VM destroyed',
    )
    await refused(`?vm=${vm}`, 404)
  })
})
