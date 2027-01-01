import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FakeCloud } from '../../test/fakeCloud.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { fakeEngineBinary, setFakeAdminListing } from '../../test/fakeEngine.js'
import { version } from '../../version.js'
import type { PoolRoom } from './poolRoom.js'
import type { LeaseRequest } from '../../node/testDevices.js'
import { MasterDatabase } from '../database.js'
import {
  cloudArea,
  Pools,
  type CloudSetting,
  type DrainAnswer,
  type PoolsOptions,
} from './pools.js'
import type { CloudProvider, MachineSpec } from './digitalocean.js'

// Rows and API answers are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const admin = { role: 'admin' as const, label: 'paul' }
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NONE = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }

const account = (id: string, provider: string): Json => ({
  id,
  name: id,
  provider,
  key: 'k'.repeat(40),
})

/** A build pool as the page sends it. */
const builds = (extra: Json = {}): Json => ({
  name: 'farm',
  account: 'do',
  region: 'nyc3',
  size: 's-1vcpu-1gb',
  image: 'ubuntu-24-04-x64',
  maxNodes: 1,
  ttlMinutes: 60,
  maxHoursPerNode: 4,
  ...extra,
})
/** The same pool, offering browsers. */
const browsers = (extra: Json = {}): Json =>
  builds({ browsers: { generic: 2 }, ...extra })

interface Rig {
  pools: Pools
  master: MasterDatabase
  clock: { now: number }
  busy: Set<string>
  /** Every machine at the provider now. */
  alive: Set<string>
  /** The most machines at the provider at once. */
  most: number
  snapshots: string[]
  drained: string[]
  drain: { answer: DrainAnswer }
  /** Each node's type, labels and slots, as it paired. */
  nodes: Map<string, Json>
  destroy: { fails: boolean; hold?: Promise<void> }
  /** The most Macs each NoMac account runs at once, once said. */
  mostMacs: Map<string, number>
  /** How often a machine was asked whether it is in use. */
  asked: number
  /** How often the cloud setting was read. */
  settingReads: number
  /** Saves pools as the settings page does. */
  save: (...pools: Json[]) => void
  /** Makes a machine of a pool as it is set now, and pairs it. */
  make: (pool?: string) => Promise<Json>
  /** A pass, and everything it started. */
  pass: () => Promise<void>
  row: (id: number) => Json
  rows: () => Json[]
  /** A new `Pools` over the same database, as after a restart. */
  restart: () => Promise<void>
  stop: () => Promise<void>
}

/** Pools over an in-memory master, a provider that counts its machines, and saves through `cloudArea`. */
function rig(...first: Json[]): Rig {
  const clock = { now: Date.UTC(2026, 11, 13) }
  const master = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  let setting = { monthlyBudget: 1000, pools: [] } as unknown as CloudSetting
  const area = cloudArea(() => [
    account('do', 'digitalocean'),
    account('mac', 'nomac'),
  ])
  let count = 0
  const specs = new Map<string, MachineSpec>()
  const provider = {
    create: async (spec: MachineSpec): Promise<Json> => {
      const id = `vm-${++count}`
      specs.set(id, spec)
      r.alive.add(id)
      r.most = Math.max(r.most, r.alive.size)
      return await Promise.resolve({ id, name: spec.name, status: 'new' })
    },
    get: async (id: string): Promise<Json> =>
      await Promise.resolve(
        r.alive.has(id)
          ? { id, name: id, status: 'active', address: id, port: 1 }
          : undefined,
      ),
    list: async (): Promise<Json[]> => await Promise.resolve([]),
    snapshots: async (): Promise<Json[]> => await Promise.resolve([]),
    hasSnapshot: async (): Promise<boolean> => await Promise.resolve(true),
    powerOff: async (): Promise<void> => await Promise.resolve(),
    snapshot: async (id: string): Promise<Json> => {
      r.snapshots.push(id)
      return await Promise.resolve({ id: `snap-${id}`, sizeGb: 1 })
    },
    deleteSnapshot: async (): Promise<void> => await Promise.resolve(),
    destroy: async (id: string): Promise<void> => {
      await r.destroy.hold
      if (r.destroy.fails) throw new Error('the provider refused')
      r.alive.delete(id)
      await Promise.resolve()
    },
    priceHourly: async (): Promise<number> => await Promise.resolve(0),
  } as unknown as CloudProvider
  const options = {
    master,
    masterId: 'abc',
    registry: {
      get: (fingerprint: string) => r.nodes.get(fingerprint),
      link: () => ({
        request: async (): Promise<Json> =>
          await Promise.resolve({ removed: [], remaining: [] }),
      }),
      addMachine: async (address: string): Promise<Json> => {
        const fingerprint = `fp-${address.split(':')[0]!}`
        r.nodes.set(fingerprint, { fingerprint, name: fingerprint, version })
        return await Promise.resolve({ fingerprint })
      },
      assign: async (fingerprint: string, given: Json): Promise<void> => {
        Object.assign(r.nodes.get(fingerprint), given)
        await Promise.resolve()
      },
      remove: (fingerprint: string) => r.nodes.delete(fingerprint),
    },
    setting: () => {
      r.settingReads++
      return setting
    },
    accountKey: (id: string) => `key-${id}`,
    provider: () => provider,
    macLimits: {
      most: (id: string) => r.mostMacs.get(id),
      read: async () => await Promise.resolve(),
      reached: () => undefined,
    },
    github: () => ({ repository: 'EdgeApp/mason', version }),
    releaseAssets: async (): Promise<string[]> =>
      await Promise.resolve([
        `mason-${version}-linux-x64.tar.gz`,
        `mason-${version}-darwin-arm64.tar.gz`,
      ]),
    busy: (fingerprint: string) => {
      r.asked++
      return r.busy.has(fingerprint)
    },
    drain: async (fingerprint: string): Promise<DrainAnswer> => {
      r.drained.push(fingerprint)
      return await Promise.resolve(r.drain.answer)
    },
    tickMs: HOUR,
  } as unknown as PoolsOptions
  const r: Rig = {
    pools: new Pools(options),
    master,
    clock,
    busy: new Set(),
    alive: new Set(),
    most: 0,
    snapshots: [],
    drained: [],
    drain: { answer: 'withdrawn' },
    nodes: new Map(),
    destroy: { fails: false },
    mostMacs: new Map(),
    asked: 0,
    settingReads: 0,
    save: (...pools) => {
      setting = area.validate(
        { monthlyBudget: 1000, pools },
        setting as never,
        {
          actor: admin,
          now: clock.now,
        },
      ) as unknown as CloudSetting
      r.pools.keepMade()
    },
    make: async (pool = 'farm') => {
      const before = new Set(r.rows().map((row) => row.id as number))
      await (
        r.pools as unknown as {
          create: (pool: Json, installer: Json) => Promise<void>
        }
      ).create(r.pools.pool(pool), { repository: 'EdgeApp/mason', version })
      const made = r.rows().find((row) => !before.has(row.id as number))
      await r.pass()
      return r.row(made.id as number)
    },
    pass: async () => {
      await r.pools.tick()
      // A create a demand started answers in its own turn.
      await new Promise((resolve) => setImmediate(resolve))
    },
    row: (id) =>
      master.db.prepare('SELECT * FROM cloud_machines WHERE id=?').get(id),
    rows: () =>
      master.db
        .prepare(
          "SELECT * FROM cloud_machines WHERE state<>'destroyed' ORDER BY id",
        )
        .all(),
    restart: async () => {
      await r.pools.stop()
      r.pools = new Pools(options)
      r.pools.start()
      await new Promise((resolve) => setImmediate(resolve))
    },
    stop: async () => {
      await r.pools.stop()
    },
  }
  r.save(...first)
  return r
}

/** Two asks a tick apart, so the release's assets are known by the second. */
const release = async (r: Rig, type: string): Promise<void> => {
  r.pools.demand(type, false)
  ;(r.pools as unknown as { installer: (pool: Json) => unknown }).installer(
    r.pools.pools()[0],
  )
  await new Promise((resolve) => setImmediate(resolve))
}
const leases = (
  r: Rig,
  waiting: number,
  paid = waiting,
  listed = false,
): Json =>
  r.pools.browserDemand(
    { generic: { waiting, paidWaiting: paid } },
    () => listed,
  ).generic

describe('A pool saved while its machines live: what a machine was made with', () => {
  it('saves either way with live machines, and a removed pool’s name back with either role', async () => {
    const r = rig(builds())
    const old = await r.make()
    r.save(browsers())
    assert.equal(r.row(old.id).browsers, 0)
    r.save()
    r.save(browsers())
    r.save()
    r.save(builds())
    assert.equal(r.row(old.id).state, 'ready')
    assert.equal(r.pools.listing()[0]!.machines[0]!.madeFor, 'builds')
  })

  it('pairs a machine that was booting during the save as what it was made', async () => {
    const r = rig(
      builds({ type: 'linux', labels: ['builder', 'big'], slots: 3 }),
    )
    const create = (
      r.pools as unknown as {
        create: (pool: Json, installer: Json) => Promise<void>
      }
    ).create.bind(r.pools)
    const installer = { repository: 'EdgeApp/mason', version }
    await create(r.pools.pool('farm'), installer)
    r.save(browsers())
    await create(r.pools.pool('farm'), installer)
    r.save(builds({ type: 'other', labels: [], slots: 5 }))
    await r.pass()
    assert.deepEqual(
      r.rows().map(({ fingerprint }) => {
        const { type, labels, slots } = r.nodes.get(fingerprint)
        return [type, labels, slots]
      }),
      [
        ['linux', ['builder', 'big'], 3],
        ['browsers', [], 0],
      ],
    )
  })

  it('keeps a browser machine’s counts once its pool offers none, follows the pool while it does, across a restart', async () => {
    const r = rig(browsers())
    const old = await r.make()
    const counts = (): unknown => r.pools.countsFor(old.fingerprint)
    assert.deepEqual(counts(), { ...NONE, generic: 2 })
    r.save(browsers({ browsers: { generic: 3, gpu: 1 } }))
    assert.deepEqual(counts(), { ...NONE, generic: 3, gpu: 1 })
    r.save(builds())
    assert.deepEqual(counts(), { ...NONE, generic: 3, gpu: 1 })
    await r.restart()
    assert.deepEqual(counts(), { ...NONE, generic: 3, gpu: 1 })
    assert.deepEqual(r.pools.browserNodes(), [old.fingerprint])
    assert.equal(r.pools.ownerOf(old.fingerprint), 'farm')
    assert.equal(r.pools.keepsBrowsers(), true)
    // Removed: none. Added back as a build pool: its own again.
    r.save()
    assert.equal(counts(), undefined)
    assert.equal(r.pools.keepsBrowsers(), false)
    r.save(builds())
    assert.deepEqual(counts(), { ...NONE, generic: 3, gpu: 1 })
    assert.equal(r.pools.keepsBrowsers(), true)
    r.save(browsers({ browsers: { generic: 1 } }))
    assert.deepEqual(counts(), { ...NONE, generic: 1 })
    assert.equal(r.pools.countsFor('fp-none'), undefined)
    await r.stop()
  })

  it('gives a machine from before the record its pool’s setting at the start, unless the pool now makes the other role', async () => {
    const r = rig(browsers())
    const old = await r.make()
    const forget = (): void => {
      r.master.db.prepare('UPDATE cloud_machines SET made_with=NULL').run()
    }
    forget()
    assert.equal(r.pools.endOf(old.fingerprint), old.ready_at + 4 * HOUR)
    await r.restart()
    assert.deepEqual(JSON.parse(r.row(old.id).made_with), {
      type: 'browsers',
      labels: [],
      slots: 1,
      provider: 'digitalocean',
      hours: 4,
      browsers: { ...NONE, generic: 2 },
    })
    forget()
    r.save(builds())
    assert.equal(r.row(old.id).made_with, null)
    assert.equal(r.pools.countsFor(old.fingerprint), undefined)
    await r.stop()
  })

  it('gives a machine from before the record what its node paired with, so that one of an earlier label makes room', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'] }))
    const old = await r.make()
    r.save(builds({ type: 'linux', labels: ['new'], slots: 2 }))
    r.master.db.prepare('UPDATE cloud_machines SET made_with=NULL').run()
    await r.restart()
    const { type, labels, slots } = JSON.parse(r.row(old.id).made_with)
    assert.deepEqual(
      { type, labels, slots },
      {
        type: 'linux',
        labels: ['old'],
        slots: 1,
      },
    )
    await release(r, 'linux')
    r.pools.demand({ type: 'linux', labels: ['new'] }, true, 'a')
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
    await r.stop()
  })

  it('writes no record that has not changed', async () => {
    const r = rig(browsers())
    await r.make()
    const prepare = r.master.db.prepare.bind(r.master.db)
    let writes = 0
    r.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
      if (sql.startsWith('UPDATE cloud_machines SET made_with')) writes++
      return prepare(sql)
    }
    r.pools.keepMade()
    assert.equal(writes, 0)
    r.save(browsers({ browsers: { generic: 1 } }))
    assert.equal(writes, 1)
  })

  it('writes every changed record of a save in one transaction', async () => {
    const r = rig(browsers({ maxNodes: 3 }))
    for (let n = 0; n < 3; n++) await r.make()
    const begun = r.master.transaction.bind(r.master)
    let transactions = 0
    r.master.transaction = ((work: () => unknown) => {
      transactions++
      return begun(work)
    }) as typeof r.master.transaction
    r.save(browsers({ maxNodes: 3, browsers: { generic: 1 } }))
    assert.equal(transactions, 1)
    for (const row of r.rows())
      assert.equal(JSON.parse(row.made_with).browsers.generic, 1)
  })

  it('ends a leased browser machine by the hours it was made with, lowered or raised since', async () => {
    const r = rig(browsers())
    const old = await r.make()
    r.busy.add(old.fingerprint)
    r.save(browsers({ maxHoursPerNode: 1 }))
    r.clock.now += 2 * HOUR
    await r.pass()
    assert.equal(r.row(old.id).state, 'ready')
    r.save(browsers({ maxHoursPerNode: 20 }))
    assert.equal(r.pools.endOf(old.fingerprint), old.ready_at + 4 * HOUR)
    r.save(builds({ maxHoursPerNode: 1 }))
    assert.equal(r.pools.endOf(old.fingerprint), old.ready_at + 4 * HOUR)
    r.clock.now += 2 * HOUR
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
  })

  it('keeps a NoMac session’s own length in both roles; an idle build machine elsewhere goes by its pool’s hours now', async () => {
    const mac = (extra: Json = {}): Json =>
      builds({ name: 'mac', account: 'mac', ttlMinutes: 1440, ...extra })
    const linux = (extra: Json = {}): Json =>
      builds({ ttlMinutes: 1440, ...extra })
    const r = rig(mac({ maxHoursPerNode: 2 }), linux())
    const session = await r.make('mac')
    const droplet = await r.make('farm')
    r.save(mac({ maxHoursPerNode: 8 }), linux({ maxHoursPerNode: 8 }))
    r.clock.now += 2 * HOUR
    await r.pass()
    assert.equal(r.row(session.id).state, 'destroyed')
    assert.equal(r.row(droplet.id).state, 'ready')
    r.save(linux({ maxHoursPerNode: 1 }))
    r.busy.add(droplet.fingerprint)
    await r.pass()
    assert.equal(r.row(droplet.id).state, 'ready', 'one in use stays')
    r.busy.clear()
    await r.pass()
    assert.equal(r.row(droplet.id).state, 'destroyed')
    // A NoMac browser machine's end, from when its session was made.
    r.save(mac({ maxHoursPerNode: 2, browsers: { generic: 1 } }))
    const web = await r.make('mac')
    r.save(mac({ maxHoursPerNode: 8 }))
    assert.equal(r.pools.endOf(web.fingerprint), web.created_at + 2 * HOUR)
  })

  it('leaves an idle browser machine its own hours when its pool’s are lowered', async () => {
    const r = rig(browsers({ maxHoursPerNode: 24, ttlMinutes: 1000 }))
    const web = await r.make()
    r.save(browsers({ maxHoursPerNode: 1, ttlMinutes: 1000 }))
    r.clock.now += 2 * HOUR
    await r.pass()
    assert.equal(r.row(web.id).state, 'ready')
  })

  it('starts a machine for a stage that the one still pairing cannot take', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 2 }))
    await release(r, 'linux')
    const ask = (label: string): string =>
      r.pools.demand({ type: 'linux', labels: [label] }, true, 'a')!.reason
    assert.equal(ask('old'), 'Starting a farm machine')
    assert.equal(ask('old'), 'Waiting for a farm machine to start')
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 2 }))
    assert.equal(ask('new'), 'Starting a farm machine')
    assert.equal(ask('new'), 'Waiting for a farm machine to start')
  })

  it('waits for the machine still pairing when the label added since is not one the stage needs', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 2 }))
    await release(r, 'linux')
    const on = { type: 'linux', labels: ['old'] }
    r.pools.demand(on, true, 'a')
    r.save(builds({ type: 'linux', labels: ['old', 'extra'], maxNodes: 2 }))
    assert.equal(r.pools.starting(on, 'a'), true)
    assert.equal(
      r.pools.demand(on, true, 'a')!.reason,
      'Waiting for a farm machine to start',
    )
    assert.equal(r.rows().length, 1)
  })

  it('waits for the machine still pairing for it though its pool no longer matches, and starts none in another', async () => {
    const pool = { type: 'linux', labels: ['old'] }
    const spare = builds({ ...pool, name: 'spare' })
    const on = { type: 'linux', labels: ['old'] }
    for (const saved of [
      [browsers({ type: 'linux' }), spare],
      [builds({ type: 'linux', labels: ['new'] }), spare],
      [builds({ type: 'linux', labels: ['new'] })],
    ]) {
      const r = rig(builds(pool), spare)
      await release(r, 'linux')
      assert.equal(r.pools.demand(on, true, 'a')!.pool, 'farm')
      r.save(...saved)
      assert.equal(r.pools.starting(on, 'a'), true)
      const { pool: waits, reason } = r.pools.demand(on, true, 'a')!
      assert.equal(waits, 'farm')
      assert.equal(reason, 'Waiting for a farm machine to start')
      assert.equal(r.rows().length, 1)
      // Another stage's is its own matter.
      assert.equal(r.pools.starting(on, 'b'), false)
      // One whose pool is removed will not pair.
      r.save(spare)
      assert.equal(r.pools.demand(on, true, 'a')!.pool, 'spare')
    }
  })

  it('tells a setup to wait for the machine that boots for it though its pool lost the label', async () => {
    const r = rig(builds({ labels: ['builder', 'setup'] }))
    await release(r, 'cloud')
    assert.equal(r.pools.setupDemand(), 'Starting a farm machine')
    r.save(builds({ labels: ['builder'] }))
    assert.equal(r.pools.setupDemand(), 'Waiting for a farm machine to start')
  })

  it('reads the setting as often for a stage’s ask with five machines pairing as with one', async () => {
    const cost = async (starting: number): Promise<number> => {
      const names = ['a', 'b', 'c', 'd', 'e']
      const r = rig(...names.map((name) => builds({ name, type: name })))
      await release(r, 'a')
      for (const name of names.slice(0, starting)) r.pools.demand(name, true)
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(r.rows().length, starting)
      r.settingReads = 0
      assert.equal(r.pools.starting('a', 'j/1'), false)
      r.pools.demand('a', true, 'j/1')
      return r.settingReads
    }
    assert.equal(await cost(5), await cost(1))
  })

  it('takes the tester role from the machine, not from its pool’s labels now', async () => {
    const r = rig(builds({ labels: ['builder'] }))
    const builder = await r.make()
    r.save(builds({ labels: ['tester', 'setup'], maxNodes: 2 }))
    const tester = await r.make()
    const only = (): boolean[] =>
      [builder, tester].map((row) => r.pools.testsOnly(row.fingerprint))
    assert.deepEqual(only(), [false, true])
    r.save(builds({ labels: ['builder'], maxNodes: 2 }))
    assert.deepEqual(only(), [false, true])
    r.save()
    assert.deepEqual(only(), [false, true])
  })

  it('counts no browser machine being made as one a stage waits for', async () => {
    const r = rig(browsers({ maxNodes: 2, type: 'linux' }))
    await release(r, 'linux')
    assert.match(leases(r, 1).reason, /^Starting 1 farm machine$/)
    r.save(builds({ maxNodes: 2, type: 'linux' }))
    assert.equal(r.pools.starting('linux'), false)
    assert.equal(r.pools.demand('linux')!.reason, 'Starting a farm machine')
    assert.equal(r.pools.starting('linux'), true)
  })

  it('retires a paid machine over the budget though its pool moved to a VM host', async () => {
    const r = rig(builds())
    const old = await r.make()
    const pool = r.pools.pool('farm')!
    Object.assign(pool, { account: 'host:fp-host', provider: 'tart' })
    const why = (over: boolean): string | undefined =>
      (
        r.pools as unknown as {
          retireReason: (row: Json, over: boolean) => string | undefined
        }
      ).retireReason(r.row(old.id), over)
    assert.equal(why(true), 'The monthly budget is spent')
    assert.equal(why(false), undefined)
  })
})

describe('A pool saved while its machines live: making room', () => {
  it('browsers on: the idle build machine goes for a waiting lease, and only then a browser machine is made', async () => {
    const r = rig(builds())
    const old = await r.make()
    r.save(browsers())
    await release(r, 'cloud')
    // Nothing waits: it stays for its idle minutes.
    await r.pass()
    assert.equal(r.row(old.id).state, 'ready')
    assert.equal(leases(r, 1).reason, 'The farm pool is at its 1-machine limit')
    let freed: () => void = () => {}
    r.destroy.hold = new Promise((resolve) => (freed = resolve))
    const pass = r.pass()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.row(old.id).state, 'retiring')
    assert.deepEqual(leases(r, 1), {
      pool: 'farm',
      reason: 'Waiting for a farm machine of its earlier setting to retire',
    })
    assert.equal(r.rows().length, 1, 'its place is not free before its destroy')
    freed()
    await pass
    assert.equal(r.row(old.id).state, 'destroyed')
    assert.equal(leases(r, 1).reason, 'Starting 1 farm machine')
    await r.pass()
    assert.deepEqual(
      r.rows().map((row) => [row.browsers, row.state]),
      [[1, 'ready']],
    )
    assert.equal(r.most, 1)
    assert.deepEqual(r.snapshots, [], 'nothing waits for a snapshot')
  })

  it('browsers off: a leased browser machine stays, an idle one drains and goes for a waiting stage', async () => {
    const r = rig(browsers())
    const old = await r.make()
    r.save(builds({ type: 'linux' }))
    await release(r, 'linux')
    r.busy.add(old.fingerprint)
    for (let pass = 0; pass < 3; pass++) {
      assert.equal(
        r.pools.demand('linux', true, 'j/s')!.reason,
        'The farm pool is at its 1-machine limit',
      )
      await r.pass()
    }
    assert.equal(r.row(old.id).state, 'ready')
    assert.deepEqual(r.drained, [])
    r.busy.clear()
    // A lease lands while it drains: it stays, and is tried again.
    r.drain.answer = 'leased'
    r.pools.demand('linux', true, 'j/s')
    await r.pass()
    assert.equal(r.row(old.id).state, 'ready')
    r.drain.answer = 'withdrawn'
    await r.pass()
    assert.equal(r.drained.length, 1, 'nothing asked since')
    r.pools.demand('linux', true, 'j/s')
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
    assert.equal(
      r.pools.demand('linux', true, 'j/s')!.reason,
      'Starting a farm machine',
    )
    assert.equal(r.most, 1)
  })

  it('takes one machine at a time for waiting stages, the longest idle first, and never one of the pool’s setting now', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 3 }))
    const [first, second] = [await r.make(), await r.make()]
    r.master.db
      .prepare('UPDATE cloud_machines SET last_used=last_used-1 WHERE id=?')
      .run(second.id)
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 3 }))
    const current = await r.make()
    await release(r, 'linux')
    for (const stage of ['a', 'b', 'c', 'a'])
      r.pools.demand({ type: 'linux', labels: ['new'] }, true, stage)
    await r.pass()
    assert.deepEqual(
      [first, second, current].map((row) => r.row(row.id).state),
      ['ready', 'destroyed', 'ready'],
    )
    // With none of an earlier setting left, a full pool is full.
    const u = rig(builds({ type: 'linux' }))
    const only = await u.make()
    await release(u, 'linux')
    u.pools.demand('linux', true, 'a')
    await u.pass()
    assert.equal(u.row(only.id).state, 'ready')
    assert.match(u.pools.demand('linux', true, 'a')!.reason, /at its 1-machine/)
  })

  it('takes as many as waiting leases need, together, and never passes the maximum', async () => {
    const r = rig(builds({ maxNodes: 4 }))
    const old = []
    for (let n = 0; n < 4; n++) old.push(await r.make())
    r.busy.add(old[0].fingerprint)
    r.save(browsers({ maxNodes: 4 }))
    await release(r, 'cloud')
    // Three leases, two browsers a machine: two machines.
    leases(r, 3)
    leases(r, 3)
    await r.pass()
    assert.equal(r.rows().length, 2)
    assert.equal(r.row(old[0].id).state, 'ready')
    assert.equal(leases(r, 3).reason, 'Starting 2 farm machines')
    await r.pass()
    assert.equal(r.most, 4)
    assert.equal(r.rows().filter((row) => row.browsers === 1).length, 2)
  })

  it('holds the place of one whose destroy fails, and picks another for what still waits', async () => {
    const r = rig(builds({ maxNodes: 2 }))
    const [first, second] = [await r.make(), await r.make()]
    r.save(browsers({ maxNodes: 2 }))
    await release(r, 'cloud')
    r.destroy.fails = true
    leases(r, 1)
    await r.pass()
    assert.equal(r.row(first.id).state, 'retiring')
    r.destroy.fails = false
    r.clock.now += MINUTE
    leases(r, 1)
    await r.pass()
    assert.equal(r.row(second.id).state, 'destroyed')
    assert(r.most <= 2, String(r.most))
  })

  it('leaves the old machine alone while a later pool of the stage has room, or the lease may start no paid machine', async () => {
    const r = rig(browsers({ type: 'linux' }), builds({ name: 'spare' }))
    const old = await r.make('farm')
    r.save(
      builds({ type: 'linux' }),
      builds({ name: 'spare', type: 'linux', maxNodes: 2 }),
    )
    await release(r, 'linux')
    assert.equal(r.pools.demand('linux', true, 'a')!.pool, 'spare')
    await r.pass()
    assert.equal(r.row(old.id).state, 'ready')
    const u = rig(builds())
    const kept = await u.make()
    u.save(browsers())
    await release(u, 'cloud')
    leases(u, 1, 0)
    await u.pass()
    assert.equal(u.row(kept.id).state, 'ready')
  })

  it('holds the place of an old machine that retires for its idle minutes or hours, with no snapshot; one of the setting now frees its place at once', async () => {
    for (const later of [
      { ttlMinutes: 1 },
      { maxHoursPerNode: 1, ttlMinutes: 1440 },
    ]) {
      const r = rig(builds({ type: 'linux', labels: ['old'] }))
      const old = await r.make()
      r.save(builds({ type: 'linux', labels: ['new'], ...later }))
      await release(r, 'linux')
      r.clock.now += 61 * MINUTE
      let freed: () => void = () => {}
      r.destroy.hold = new Promise((resolve) => (freed = resolve))
      const pass = r.pass()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(r.row(old.id).state, 'retiring')
      assert.equal(
        r.pools.demand('linux', true, 'a')!.reason,
        'Waiting for a farm machine of its earlier setting to retire',
      )
      assert.equal(r.rows().length, 1)
      freed()
      await pass
      assert.deepEqual(r.snapshots, [])
      assert.equal(
        r.pools.demand('linux', true, 'a')!.reason,
        'Starting a farm machine',
      )
      assert.equal(r.most, 1)
    }
    const r = rig(builds({ type: 'linux', ttlMinutes: 1 }))
    await r.make()
    await release(r, 'linux')
    r.clock.now += 2 * MINUTE
    let freed: () => void = () => {}
    r.destroy.hold = new Promise((resolve) => (freed = resolve))
    const pass = r.pass()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(
      r.pools.demand('linux', true, 'a')!.reason,
      'Starting a farm machine',
    )
    // A save while it goes makes it an earlier one: its place is held again.
    const places = (): number =>
      (r.pools as unknown as { room: PoolRoom }).room.count()('farm').machines
    assert.equal(places(), 1)
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 2 }))
    assert.equal(places(), 2)
    r.save(builds({ type: 'linux', labels: ['builder'], maxNodes: 2 }))
    assert.equal(places(), 1)
    freed()
    await pass
    assert.equal(r.snapshots.length, 1)
  })

  it('makes room when only its image, its size or its host’s architecture differs', () => {
    const earlier = (row: Json, pool: Json): boolean =>
      (
        rig().pools as unknown as {
          earlier: (row: Json, pool: Json) => boolean
        }
      ).earlier(row, pool)
    const pool = {
      name: 'vms',
      type: 'on-prem',
      labels: [],
      slots: 1,
      provider: 'tart',
      account: 'host:fp',
      image: 'macos-tahoe-base',
      size: 's',
      maxHoursPerNode: 4,
    }
    const row = (image: string, size = 's'): Json => ({
      size,
      pool: 'vms',
      browsers: 0,
      account: 'host:fp',
      image,
      made_with: JSON.stringify({
        type: 'on-prem',
        labels: [],
        slots: 1,
        provider: 'tart',
        hours: 4,
      }),
    })
    assert.equal(earlier(row('ubuntu'), pool), true)
    assert.equal(earlier(row('macos-sequoia-base'), pool), true)
    assert.equal(earlier(row('macos-tahoe-base', 'm'), pool), true)
    const moved = { ...pool, account: 'host:other' }
    assert.equal(earlier(row('macos-tahoe-base'), moved), false)
    assert.equal(earlier(row('macos-tahoe-base'), pool), false)
    // A template of the same number on a host of the other architecture.
    const { pools } = rig()
    Object.assign((pools as unknown as { options: Json }).options, {
      vmHostArch: (host: string): string => (host === 'arm' ? 'arm64' : 'x64'),
    })
    const vm = { ...pool, provider: 'proxmox', image: '9000' }
    const on = (host: string): boolean =>
      (
        pools as unknown as { earlier: (row: Json, pool: Json) => boolean }
      ).earlier(
        {
          ...row('9000'),
          made_with: JSON.stringify({
            type: 'on-prem',
            labels: [],
            slots: 1,
            provider: 'proxmox',
            hours: 4,
          }),
        },
        { ...vm, account: `host:${host}` },
      )
    assert.equal(on('arm'), true)
    assert.equal(on('other'), false)
  })

  it('names the live machines an account is still needed for once their pool is gone or has moved', async () => {
    const r = rig(builds())
    const old = await r.make()
    assert.deepEqual(r.pools.usedBy('do'), [], 'its pool names it')
    r.save()
    const named = [`farm machine ${old.id} (it retires once idle)`]
    assert.deepEqual(r.pools.usedBy('do'), named)
    r.save(builds({ account: 'mac' }))
    assert.deepEqual(r.pools.usedBy('do'), named)
    assert.deepEqual(r.pools.usedBy('mac'), [])
    // The provider refuses its destroy for good: the account may go, which writes it off.
    r.destroy.fails = true
    r.save()
    await r.pass()
    assert.equal(r.row(old.id).state, 'retiring')
    await r.pass()
    assert.deepEqual(r.pools.usedBy('do'), [])
  })

  it('takes one old machine for a stage, and one for a lease, that keeps asking while it goes', async () => {
    for (const web of [false, true]) {
      const r = rig((web ? builds : browsers)({ type: 'linux', maxNodes: 3 }))
      for (let n = 0; n < 3; n++) await r.make()
      r.save((web ? browsers : builds)({ type: 'linux', maxNodes: 3 }))
      await release(r, 'linux')
      const ask = (): string =>
        web ? leases(r, 1).reason : r.pools.demand('linux', true, 'a')!.reason
      ask()
      let freed: () => void = () => {}
      r.destroy.hold = new Promise((resolve) => (freed = resolve))
      const pass = r.pass()
      for (let n = 0; n < 20; n++)
        await new Promise((resolve) => setImmediate(resolve))
      assert.match(ask(), /^Waiting for a farm machine of its earlier setting/)
      freed()
      await pass
      assert.match(ask(), /^Starting /)
      await r.pass()
      await r.pass()
      assert.equal(
        r.rows().filter((row) => row.browsers === (web ? 0 : 1)).length,
        2,
      )
    }
  })

  it('takes the excess over a lowered maximum at once', async () => {
    const r = rig(builds({ maxNodes: 4 }))
    for (let n = 0; n < 4; n++) await r.make()
    r.save(browsers({ maxNodes: 1 }))
    await release(r, 'cloud')
    leases(r, 1)
    await r.pass()
    assert.equal(r.rows().length, 0)
    assert.equal(leases(r, 1).reason, 'Starting 1 farm machine')
  })

  it('takes an idle old Mac at its NoMac account’s own limit, below the pool’s maximum, both ways, and never one in use', async () => {
    const at = { name: 'mac', type: 'mac', account: 'mac', maxNodes: 3 }
    for (const web of [true, false]) {
      const r = rig((web ? builds : browsers)(at))
      r.mostMacs.set('mac', 2)
      const old = [await r.make('mac'), await r.make('mac')]
      r.save((web ? browsers : builds)(at))
      await release(r, 'mac')
      const ask = (): string =>
        web ? leases(r, 1).reason : r.pools.demand('mac', true, 'a')!.reason
      for (const row of old) r.busy.add(row.fingerprint)
      const waits =
        'The mac pool waits: NoMac runs at most 2 Macs at once for its account'
      assert.equal(ask(), waits)
      await r.pass()
      assert.equal(ask(), waits)
      assert.equal(r.rows().length, 2)
      r.busy.delete(old[1].fingerprint)
      await r.pass()
      assert.deepEqual(
        old.map((row) => r.row(row.id).state),
        ['ready', 'destroyed'],
      )
      assert.match(ask(), /^Starting /)
      await r.pass()
      assert.equal(r.rows().length, 2)
      assert.equal(r.most, 2)
    }
  })

  it('leaves an old machine on the pool’s earlier account alone when the NoMac account it moved to is at its limit', async () => {
    // With places left in the pool, and with none.
    for (const maxNodes of [3, 1]) {
      const pool = { type: 'linux', maxNodes }
      const r = rig(builds(pool), builds({ name: 'other', account: 'mac' }))
      r.mostMacs.set('mac', 1)
      const old = await r.make('farm')
      await r.make('other')
      r.save(
        builds({ ...pool, account: 'mac', labels: ['new'] }),
        builds({ name: 'other', account: 'mac' }),
      )
      await release(r, 'linux')
      r.pools.demand('linux', true, 'a')
      await r.pass()
      assert.equal(r.row(old.id).state, 'ready')
      // A raised limit leaves a place there, which the old machine's going
      // makes one of the pool's.
      r.mostMacs.set('mac', 2)
      r.pools.demand('linux', true, 'a')
      await r.pass()
      assert.equal(r.row(old.id).state, maxNodes === 1 ? 'destroyed' : 'ready')
    }
  })

  it('takes the Mac on the NoMac account before an older machine on the pool’s earlier one', async () => {
    const pool = { type: 'linux', maxNodes: 2 }
    const r = rig(builds(pool))
    r.mostMacs.set('mac', 1)
    const away = await r.make()
    r.save(builds({ ...pool, account: 'mac' }))
    r.clock.now += MINUTE
    const own = await r.make()
    r.save(builds({ ...pool, account: 'mac', labels: ['new'] }))
    await release(r, 'linux')
    r.pools.demand({ type: 'linux', labels: ['new'] }, true, 'a')
    await r.pass()
    assert.deepEqual(
      [away, own].map((row) => r.row(row.id).state),
      ['ready', 'destroyed'],
    )
  })

  it('takes no more old machines than the NoMac account has places for', async () => {
    const r = rig(builds({ maxNodes: 3 }))
    r.mostMacs.set('mac', 1)
    for (let n = 0; n < 3; n++) await r.make()
    r.save(browsers({ account: 'mac', maxNodes: 3, browsers: { generic: 1 } }))
    await release(r, 'cloud')
    leases(r, 3)
    await r.pass()
    assert.equal(r.rows().length, 2)
  })

  it('tries the other old machine when the Mac’s drain is put off and the account has a place', async () => {
    const r = rig(browsers({ maxNodes: 2 }))
    r.mostMacs.set('mac', 2)
    const away = await r.make()
    r.save(browsers({ account: 'mac', maxNodes: 2 }))
    const own = await r.make()
    r.master.db
      .prepare('UPDATE cloud_machines SET last_used=last_used-1 WHERE id=?')
      .run(own.id)
    r.save(builds({ type: 'linux', account: 'mac', maxNodes: 2 }))
    await release(r, 'linux')
    r.drain.answer = 'unapplied'
    r.pools.demand('linux', true, 'a')
    await r.pass()
    assert.deepEqual(r.drained, [own.fingerprint])
    r.drain.answer = 'withdrawn'
    r.pools.demand('linux', true, 'a')
    await r.pass()
    assert.deepEqual(
      [away, own].map((row) => r.row(row.id).state),
      ['destroyed', 'ready'],
    )
  })

  it('takes no second Mac while NoMac wipes one whose retire is over, until ten minutes pass or it refuses', async () => {
    for (const refused of [false, true]) {
      const at = { name: 'mac', type: 'mac', account: 'mac', maxNodes: 2 }
      const r = rig(builds(at))
      r.mostMacs.set('mac', 2)
      const [first, second] = [await r.make('mac'), await r.make('mac')]
      r.save(browsers(at))
      await release(r, 'mac')
      // As after a restart, or a stop that NoMac failed to answer.
      r.master.db
        .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
        .run(first.id)
      const inner = r.pools as unknown as {
        givingWay: Map<number, string>
        strays: Map<string, Json>
        pickGivingWay: () => void
      }
      const picked = (): number[] => {
        leases(r, 1)
        inner.pickGivingWay()
        return [...inner.givingWay.keys()]
      }
      assert.deepEqual(picked(), [])
      assert.equal(
        leases(r, 1).reason,
        'Waiting for a mac machine of its earlier setting to retire',
      )
      if (refused)
        inner.strays.set(first.provider_id, {
          account: 'mac',
          row: first.id,
          after: r.clock.now + HOUR,
        })
      else {
        r.clock.now += 9 * MINUTE
        assert.deepEqual(picked(), [])
        r.clock.now += MINUTE
      }
      assert.deepEqual(picked(), [second.id])
    }
  })

  it('takes no more paid machines than the leases that may start one need', async () => {
    const names = ['one', 'two']
    const r = rig(...names.map((name) => builds({ name })))
    for (const name of names) await r.make(name)
    r.save(...names.map((name) => browsers({ name, browsers: { generic: 1 } })))
    await release(r, 'cloud')
    leases(r, 3, 1)
    await r.pass()
    assert.equal(r.rows().length, 1)
  })

  it('makes room at once while another pool’s build machine is still retiring', async () => {
    const farm = { type: 'linux', ttlMinutes: 1000 }
    const r = rig(builds({ name: 'other' }), browsers(farm))
    const idle = await r.make('other')
    const old = await r.make()
    r.save(builds({ name: 'other' }), builds(farm))
    await release(r, 'linux')
    r.clock.now += 2 * HOUR
    r.pools.demand('linux', true, 'a')
    let freed: () => void = () => {}
    r.destroy.hold = new Promise((resolve) => (freed = resolve))
    const pass = r.pass()
    for (let n = 0; n < 20; n++)
      await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.row(idle.id).state, 'snapshotting')
    assert.equal(r.row(old.id).state, 'retiring')
    freed()
    await pass
    assert.equal(r.row(old.id).state, 'destroyed')
  })

  it('counts a machine as going no longer than its own retire, though others of its lane still go', async () => {
    const r = rig(browsers({ name: 'aa' }), browsers({ name: 'bb' }))
    const first = await r.make('aa')
    const second = await r.make('bb')
    r.save(builds({ name: 'aa' }), browsers({ name: 'bb' }))
    await release(r, 'cloud')
    let freed: () => void = () => {}
    const held = new Promise<void>((resolve) => (freed = resolve))
    let destroys = 0
    r.destroy = {
      fails: false,
      get hold(): Promise<void> | undefined {
        return ++destroys === 1 ? undefined : held
      },
    }
    r.clock.now += 2 * HOUR
    const pass = r.pass()
    for (let n = 0; n < 40; n++)
      await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.row(first.id).state, 'destroyed')
    assert.equal(r.row(second.id).state, 'snapshotting')
    const { goingPools } = r.pools as unknown as { goingPools: () => string[] }
    assert.deepEqual(goingPools.call(r.pools), [])
    freed()
    await pass
  })

  it('keeps its pick, pass after pass, while the machine’s retire has not been tried', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 2 }))
    const first = await r.make()
    await r.make()
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 2 }))
    await release(r, 'linux')
    const pools = r.pools as unknown as {
      pickGivingWay: () => void
      givingWay: Map<number, string>
    }
    for (let pass = 0; pass < 3; pass++) {
      r.pools.demand({ type: 'linux', labels: ['new'] }, true, 'a')
      pools.pickGivingWay()
      assert.deepEqual([...pools.givingWay.keys()], [first.id])
    }
  })

  it('destroys, after a restart, the machine whose snapshot the last master waited for', async () => {
    const r = rig(builds())
    const old = await r.make()
    r.master.db
      .prepare("UPDATE cloud_machines SET state='snapshotting' WHERE id=?")
      .run(old.id)
    r.save()
    await r.restart()
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
    assert.deepEqual(r.pools.usedBy('do'), [])
  })

  it('tries the next old machine when the first one’s drain is put off', async () => {
    const r = rig(browsers({ type: 'linux', maxNodes: 2 }))
    const first = await r.make()
    const second = await r.make()
    r.save(builds({ type: 'linux', maxNodes: 2 }))
    await release(r, 'linux')
    r.drain = {
      get answer(): DrainAnswer {
        return r.drained.at(-1) === first.fingerprint
          ? 'unapplied'
          : 'withdrawn'
      },
    }
    for (let n = 0; n < 3; n++) {
      r.pools.demand('linux', true, 'a')
      await r.pass()
    }
    assert.equal(r.row(first.id).state, 'ready')
    assert.equal(r.row(second.id).state, 'destroyed')
  })

  it('takes from each full pool what its own browsers per machine ask, in either order', async () => {
    const left = async (
      ...order: string[]
    ): Promise<Record<string, number>> => {
      const r = rig(...order.map((name) => builds({ name, maxNodes: 2 })))
      for (const name of order) for (let n = 0; n < 2; n++) await r.make(name)
      const counts: Record<string, number> = { four: 4, one: 1 }
      r.save(
        ...order.map((name) =>
          browsers({
            name,
            maxNodes: 2,
            browsers: { generic: counts[name] },
          }),
        ),
      )
      await release(r, 'cloud')
      leases(r, 4)
      await r.pass()
      return Object.fromEntries(
        order.map((name) => [
          name,
          r.rows().filter((row) => row.pool === name).length,
        ]),
      )
    }
    assert.deepEqual(await left('four', 'one'), { four: 1, one: 2 })
    assert.deepEqual(await left('one', 'four'), { one: 0, four: 1 })
  })

  it('takes one old machine where one new machine serves two sets’ leases', async () => {
    const r = rig(builds({ maxNodes: 2 }))
    for (let n = 0; n < 2; n++) await r.make()
    r.save(browsers({ maxNodes: 2, browsers: { generic: 2, gpu: 1 } }))
    await release(r, 'cloud')
    const one = { waiting: 1, paidWaiting: 1 }
    r.pools.browserDemand({ gpu: one, generic: one }, () => false)
    await r.pass()
    assert.equal(r.rows().length, 1)
  })

  it('reads nothing more in a pass for leases that wait on a refusing pool, not a full one', async () => {
    const r = rig(browsers())
    await release(r, 'cloud')
    r.pools.poolGate = (): { reason: string; serving: boolean } => ({
      reason: 'Refused',
      serving: false,
    })
    const cost = async (): Promise<number> => {
      const prepare = r.master.db.prepare.bind(r.master.db)
      let queries = 0
      r.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
        queries++
        return prepare(sql)
      }
      await r.pass()
      r.master.db.prepare = prepare
      return queries
    }
    // The first pass also reads what later ones know.
    await r.pass()
    const before = await cost()
    assert.equal(leases(r, 1).reason, 'Refused')
    assert.equal(await cost(), before)
  })

  it('makes room in the full pool though the request’s other pool refuses, for a stage and for a lease', async () => {
    const gate = (r: Rig): void => {
      const known = r.pools.poolGate.bind(r.pools)
      r.pools.poolGate = (pool): ReturnType<typeof known> =>
        pool.name === 'other'
          ? { reason: 'The monthly budget is spent', serving: false }
          : known(pool)
    }
    const r = rig(browsers({ type: 'linux' }))
    const old = await r.make()
    r.save(builds({ type: 'linux' }), builds({ name: 'other', type: 'linux' }))
    await release(r, 'linux')
    gate(r)
    r.pools.demand('linux', true, 'a')
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
    const u = rig(builds())
    const build = await u.make()
    u.save(browsers(), browsers({ name: 'other' }))
    await release(u, 'cloud')
    gate(u)
    leases(u, 1)
    await u.pass()
    assert.equal(u.row(build.id).state, 'destroyed')
  })

  it('makes room at once while another pool’s machine on the account is still retiring', async () => {
    const farm = { type: 'linux', ttlMinutes: 1000 }
    const r = rig(browsers({ name: 'web' }), browsers(farm))
    const idle = await r.make('web')
    const old = await r.make()
    r.save(browsers({ name: 'web' }), builds(farm))
    await release(r, 'linux')
    let freed: () => void = () => {}
    r.destroy.hold = new Promise((resolve) => (freed = resolve))
    const turns = async (): Promise<void> => {
      for (let n = 0; n < 20; n++)
        await new Promise((resolve) => setImmediate(resolve))
    }
    r.clock.now += 2 * HOUR
    const first = r.pools.tick()
    await turns()
    assert.equal(r.row(idle.id).state, 'snapshotting')
    assert.equal(r.row(old.id).state, 'ready')
    r.pools.demand('linux', true, 'a')
    const second = r.pools.tick()
    await turns()
    assert.equal(r.row(old.id).state, 'retiring')
    freed()
    await Promise.all([first, second])
    assert.equal(r.row(old.id).state, 'destroyed')
  })

  it('names, among full pools, the one whose machine goes', async () => {
    const r = rig(
      builds({ type: 'linux' }),
      browsers({ name: 'other', type: 'web' }),
    )
    await r.make('farm')
    const old = await r.make('other')
    r.save(builds({ type: 'linux' }), builds({ name: 'other', type: 'linux' }))
    await release(r, 'linux')
    r.pools.demand('linux', true, 'a')
    let freed: () => void = () => {}
    r.destroy.hold = new Promise((resolve) => (freed = resolve))
    const pass = r.pass()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(r.pools.demand('linux', true, 'a'), {
      pool: 'other',
      reason: 'Waiting for a other machine of its earlier setting to retire',
      serving: true,
      skipped: [
        { pool: 'farm', reason: 'The farm pool is at its 1-machine limit' },
      ],
    })
    freed()
    await pass
    assert.equal(r.row(old.id).state, 'destroyed')
  })

  it('a browser pool saved with another image makes room for a waiting lease', async () => {
    const r = rig(browsers())
    const old = await r.make()
    r.save(browsers({ image: 'debian-13-x64' }))
    await release(r, 'cloud')
    // Its browsers are listed, and none of them will do.
    leases(r, 1, 1, true)
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
    assert.equal(leases(r, 1).reason, 'Starting 1 farm machine')
  })

  it('leaves a browser machine that has just paired to the lease that counts on it', async () => {
    const r = rig(browsers({ browsers: { generic: 1 } }))
    const old = await r.make()
    r.save(browsers({ browsers: { generic: 1 }, image: 'debian-13-x64' }))
    await release(r, 'cloud')
    leases(r, 2)
    await r.pass()
    assert.equal(r.row(old.id).state, 'ready')
    // Once its browsers are listed, those who still wait do not count on them.
    leases(r, 1, 1, true)
    await r.pass()
    assert.equal(r.row(old.id).state, 'destroyed')
  })

  it('counts no longer on an idle old browser machine that lists no browser five minutes after it paired', async () => {
    for (const waiting of [1, 2]) {
      const r = rig(browsers({ browsers: { generic: 1 } }))
      const old = await r.make()
      r.save(browsers({ browsers: { generic: 1 }, image: 'debian-13-x64' }))
      await release(r, 'cloud')
      r.clock.now += 4 * MINUTE
      leases(r, waiting)
      await r.pass()
      assert.equal(r.row(old.id).state, 'ready')
      // In use, or as good as: its view cannot be read.
      r.clock.now += 2 * MINUTE
      r.busy.add(old.fingerprint)
      assert.equal(leases(r, 1).reason, 'Waiting for a farm machine to start')
      r.busy.clear()
      leases(r, waiting)
      await r.pass()
      assert.equal(r.row(old.id).state, 'destroyed')
      leases(r, waiting)
      assert.deepEqual(
        r.rows().map((row) => row.image),
        ['debian-13-x64'],
      )
    }
  })

  it('leaves a picked build machine that takes a stage before its lane looks at it', async () => {
    const r = rig(builds({ maxNodes: 2 }))
    const [first, second] = [await r.make(), await r.make()]
    r.save(browsers({ maxNodes: 2 }))
    await release(r, 'cloud')
    leases(r, 4)
    // Both are picked, then each lane looks again: a stage lands on the first between.
    const busy = r.busy
    const has = busy.has.bind(busy)
    let asks = 0
    busy.has = (fingerprint): boolean => {
      if (++asks === 3) busy.add(first.fingerprint)
      return has(fingerprint)
    }
    await r.pass()
    assert.equal(r.row(first.id).state, 'ready', 'it has a stage')
    assert.equal(r.row(second.id).state, 'destroyed')
    assert.deepEqual(r.drained, [])
  })

  it('a pass reads the live rows and the pools’ counts once more, and asks of each old machine whether it is in use once more, for 1 ask and for 20', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 10 }))
    for (let n = 0; n < 10; n++) r.busy.add((await r.make()).fingerprint)
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 10 }))
    await release(r, 'linux')
    await r.pass()
    const cost = async (asks: number): Promise<[number, number]> => {
      for (let stage = 0; stage < asks; stage++)
        r.pools.demand({ type: 'linux', labels: ['new'] }, true, `j/${stage}`)
      const prepare = r.master.db.prepare.bind(r.master.db)
      let queries = 0
      r.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
        queries++
        return prepare(sql)
      }
      r.asked = 0
      await r.pass()
      r.master.db.prepare = prepare
      return [queries, r.asked]
    }
    const [queries, asked] = await cost(0)
    assert.equal(asked, 10)
    assert.deepEqual(await cost(1), [queries + 3, 20])
    assert.deepEqual(await cost(20), [queries + 3, 20])
  })

  it('asks the database nothing more, and no machine whether it is in use, for a stage that waits at a full pool', async () => {
    const r = rig(builds({ type: 'linux', labels: ['old'], maxNodes: 10 }))
    for (let n = 0; n < 10; n++) r.busy.add((await r.make()).fingerprint)
    await release(r, 'linux')
    const cost = (): [number, number] => {
      const prepare = r.master.db.prepare.bind(r.master.db)
      let queries = 0
      r.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
        queries++
        return prepare(sql)
      }
      r.asked = 0
      for (let stage = 0; stage < 20; stage++)
        r.pools.demand('linux', true, `j/${stage}`)
      r.master.db.prepare = prepare
      return [queries, r.asked]
    }
    const before = cost()
    r.save(builds({ type: 'linux', labels: ['new'], maxNodes: 10 }))
    assert.deepEqual(cost(), before)
    assert.equal(before[1], 0)
  })
})

describe('A pool saved while its machines live: a master and its workers', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  let dir: string
  let home: string
  const pool = (extra: Json = {}): Json =>
    builds({ type: 'farm', labels: ['builder'], ...extra })

  before(async () => {
    dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'live-'),
    )
    cloud = new FakeCloud(dir)
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      coWorker: true,
      // The master's engine lists the browsers and leases; the pool's
      // machines run none.
      engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
      masterOptions: {
        cloud: {
          provider: () => cloud,
          publicAddress: async () => await Promise.resolve(undefined),
          releaseAssets: async () =>
            await Promise.resolve([`mason-${version}-linux-x64.tar.gz`]),
          github: () => ({ repository: 'EdgeApp/mason', version }),
          tickMs: 200,
          log: () => {},
        },
      },
    })
    home = path.join(dir, 'cluster', 'master-daemon')
    const repo = c.repo('fixtures/live')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('work', { on: 'farm', run: work })
}
export async function work(ctx: Stage) {
  const { existsSync, writeFileSync } = await import('node:fs')
  const dir = ${JSON.stringify(dir)}
  writeFileSync(dir + '/started-' + ctx.run.id, 'x')
  while (!existsSync(dir + '/go-' + ctx.run.id))
    await new Promise((resolve) => setTimeout(resolve, 50))
}
`,
    })
    const master = c.master.master!
    await master.settings.set(admin, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'Cloud',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    master.saveProject(admin, 'live', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
  })

  const pools = (): Pools => c.master.master!.pools
  const rows = (): Json[] => pools().machines()
  const save = async (body: Json): Promise<void> => {
    const current = (await c.api('GET', '/api/v2/cloud/pools')).json as Json[]
    const exists = current.some((entry) => entry.name === body.name)
    const answer = exists
      ? await c.api('PUT', `/api/v2/cloud/pools/${body.name}`, body)
      : await c.api('POST', '/api/v2/cloud/pools', body)
    assert(answer.status < 300, answer.text)
  }
  const listed = async (): Promise<Json[]> =>
    (await c.api('GET', '/api/v2/cloud/pools')).json[0].machines
  const request = async (): Promise<string> => {
    const answer = await c.api('POST', '/api/v2/runs', {
      project: 'live',
      branch: 'master',
    })
    assert.equal(answer.status, 202, answer.text)
    return answer.json.id as string
  }
  const go = (id: string): void =>
    writeFileSync(path.join(dir, `go-${id}`), 'x')
  const started = async (id: string): Promise<unknown> =>
    await c.until(
      () => existsSync(path.join(dir, `started-${id}`)),
      40_000,
      `run ${id} to start`,
    )
  const succeeded = async (id: string): Promise<unknown> =>
    await c.until(
      () => (c.master.master!.run(id) as Json).status === 'succeeded',
      40_000,
      `run ${id} to succeed`,
    )
  const ready = async (role: 0 | 1): Promise<Json> =>
    await c.until(
      () =>
        rows().find((row) => row.state === 'ready' && row.browsers === role),
      40_000,
      `a ready machine of role ${role}`,
    )
  const browserPools = (): Json => c.master.master!.browserPools
  /** What the mesh lists: the browsers of a machine, and which are leased. */
  const list = (fingerprint?: string, leased = false): void => {
    const hub =
      fingerprint == null
        ? undefined
        : c.master.master!.registry.get(fingerprint)!.meshName
    const device = `browser-generic-1@${hub}`
    setFakeAdminListing(home, {
      devices:
        hub == null
          ? []
          : [
              {
                id: device,
                platform: 'web',
                kind: 'browser',
                ready: true,
                state: 'ready',
              },
            ],
      leases: leased ? [{ id: 'l1', device }] : [],
    })
    browserPools().requestRefresh()
  }
  /** The pool machines run no engine: a drain's push is answered for them. */
  const drains = (): void => {
    c.master.master!.nodeDevices.pushApplied = async (): Promise<boolean> =>
      await Promise.resolve(true)
  }
  /** A browser lease through the hook `/api/v2/test-devices` calls; a try is granted once the mesh lists a free browser. */
  const lease = (): { granted: () => string | undefined } => {
    let granted: string | undefined
    const res = {
      destroyed: false,
      headersSent: false,
      writableFinished: false,
      once: (): unknown => res,
      on: (): unknown => res,
      off: (): unknown => res,
      removeListener: (): unknown => res,
      writeHead: (): unknown => res,
      end: (): unknown => res,
    }
    void browserPools()
      .hook()
      .lease({
        actor: admin,
        set: 'generic',
        requestId: 'lease-1',
        body: { select: { platform: 'web' } },
        bytes: Buffer.from('{}'),
        forward: async () => {
          const free = [...browserPools().view().nodes.values()]
            .flatMap((node: Json) => node.browsers as Json[])
            .find((browser) => !browser.leased)
          if (free == null)
            return await Promise.resolve({
              status: 404,
              headers: {},
              body: Buffer.from(
                JSON.stringify({
                  ok: false,
                  error: {
                    code: 'DEVICE_NOT_FOUND',
                    message: 'no free device',
                  },
                }),
              ),
            })
          granted = free.id
          return await Promise.resolve({
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                ok: true,
                lease: { id: 'l1', device: free.id },
              }),
            ),
          })
        },
        res,
      } as unknown as LeaseRequest)
    return { granted: () => granted }
  }
  const waits = (pattern: RegExp): Promise<unknown> =>
    c.until(
      () =>
        browserPools()
          .waiters()
          .some((waiter: Json) => pattern.test(String(waiter.reason))),
      20_000,
      `a lease that waits: ${pattern}`,
    )
  const within = (): void =>
    assert(cloud.machines.size <= 1, 'two machines under a maximum of 1')

  it('browsers on, then off again, under a running stage, a leased browser and two master restarts', async () => {
    list()
    drains()
    await save(pool())
    const first = await request()
    await started(first)
    const old = await ready(0)
    const node = (): Json => c.master.master!.registry.get(old.fingerprint)

    // Browsers on, while the stage runs, and a master restart.
    await save(pool({ type: undefined, labels: [], browsers: { generic: 1 } }))
    await c.restartMaster()
    drains()
    assert.deepEqual(
      (await listed()).map((machine) => [machine.state, machine.madeFor]),
      [['ready', 'builds']],
    )
    assert.deepEqual(
      [node().type, node().labels, node().slots],
      ['farm', ['builder'], 1],
    )
    const waiting = lease()
    await waits(/at its 1-machine limit/)
    for (let pass = 0; pass < 3; pass++) await pools().tick()
    assert.equal(rows()[0].id, old.id, 'the machine in use stays')
    assert.equal((c.master.master!.run(first) as Json).status, 'running')

    // The stage ends: its machine goes for the lease, then a browser machine comes.
    go(first)
    await succeeded(first)
    await c.until(
      () => {
        within()
        return rows().some((row) => row.browsers === 1)
      },
      40_000,
      'a browser machine',
    )
    const web = await ready(1)
    assert.equal(c.master.master!.registry.get(web.fingerprint)!.slots, 0)
    list(web.fingerprint)
    await c.until(() => waiting.granted(), 20_000, 'the grant')
    list(web.fingerprint, true)

    // Browsers off, while that browser is leased, and a master restart.
    await save(pool({ browsers: { generic: 0 } }))
    await c.restartMaster()
    drains()
    list(web.fingerprint, true)
    assert.deepEqual(
      c.master.master!.nodeDevices.configFor(web.fingerprint, 1).browsers,
      { ...NONE, generic: 1 },
    )
    assert.equal((await listed())[0].madeFor, 'browsers')
    const second = await request()
    await c.until(
      () =>
        /at its 1-machine limit/.test(
          JSON.stringify((c.master.master!.run(second) as Json).stages),
        ),
      20_000,
      'the stage to wait for the full pool',
    )
    for (let pass = 0; pass < 3; pass++) await pools().tick()
    assert.equal(rows()[0].id, web.id, 'the leased machine stays')
    assert.equal(rows()[0].state, 'ready')

    // The lease ends: it drains, retires, and a build machine takes the stage.
    list(web.fingerprint)
    await c.until(
      () => {
        within()
        return existsSync(path.join(dir, `started-${second}`))
      },
      60_000,
      'the stage on a build machine',
    )
    go(second)
    await succeeded(second)
    assert.deepEqual(
      (await listed()).map((machine) => machine.madeFor),
      ['builds'],
    )
  })
})
