import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { version } from '../../version.js'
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
  /** How often a machine was asked whether it is in use. */
  asked: number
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
    setting: () => setting,
    accountKey: (id: string) => `key-${id}`,
    provider: () => provider,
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
    asked: 0,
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

  it('names the live machines an account is still needed for once their pool is gone or has moved', async () => {
    const r = rig(builds())
    const old = await r.make()
    assert.deepEqual(r.pools.usedBy('do'), [], 'its pool names it')
    r.save()
    assert.deepEqual(r.pools.usedBy('do'), [`farm machine ${old.id}`])
    r.save(builds({ account: 'mac' }))
    assert.deepEqual(r.pools.usedBy('do'), [`farm machine ${old.id}`])
    assert.deepEqual(r.pools.usedBy('mac'), [])
  })
})
