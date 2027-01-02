import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'mocha'
import { LinkError, type Link } from '../link/link.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import {
  asHolderAnswer,
  asHolderEndAnswer,
  asHolderList,
  isHolderId,
} from '../shared/api/holders.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { Conflict, NotFound } from './api.js'
import { MasterDatabase } from './database.js'
import {
  HOLDER_BATCH,
  HOLDER_GAP_MS,
  HOLDER_INTERVAL_MS,
  HOLDER_KEEP_MS,
  HOLDER_LATE,
  HOLDER_LOOK_MS,
  HOLDER_SQL,
  HOLDER_WAIT_MS,
  HolderGone,
  holderInterval,
  HolderSessions,
  UNREACHED_KEEP_MS,
} from './holders.js'
import { END_HOLDER_MACHINES } from './machines/machines.js'
import { Reaper } from './machines/reaper.js'
import { NodeDevices } from './nodeDevices.js'
import type { NodeRecord, NodeRegistry } from './nodes.js'
import { Forbidden, localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'
import { LEASE_MAX_MINUTES } from './testDevicesSettings.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** The nth holder session id. */
const hs = (n: number): string => `hs_${String(n).padStart(26, '0')}`
const START = 1_800_000_000_000
/** Two intervals, and the time a late beat has. */
const LIMIT = (2 + HOLDER_LATE) * HOLDER_INTERVAL_MS

const alice: Actor = { role: 'manager', label: 'key:1' }
const bob: Actor = { role: 'manager', label: 'key:2' }

interface Call {
  sub: string
  holderIds: string[]
}
type Answer = (call: Call) => unknown

/**
 * A node's link: it records each `testDevices.endHolderLeases` and answers
 * it, as a node that ended them all unless `answer` says otherwise.
 */
class FakeNode {
  closed = false
  readonly calls: Call[] = []
  readonly timeouts: Array<number | undefined> = []
  answer: Answer = (): unknown => ({ ended: [], holders: {} })
  async request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (method === 'testDevices.seed') return { seed: null }
    if (method !== 'testDevices.endHolderLeases')
      return { revision: 1, appliedAt: 1 }
    this.calls.push(params as Call)
    this.timeouts.push(timeoutMs)
    const answer = await this.answer(params as Call)
    return answer == null ? answer : { owed: [], failed: [], ...answer }
  }
}

class FakeRegistry extends EventEmitter {
  readonly nodes: string[] = []
  readonly links = new Map<string, FakeNode>()
  private record(name: string): NodeRecord {
    return { fingerprint: name, name, host: '192.0.2.1' } as NodeRecord
  }
  list(): NodeRecord[] {
    return this.nodes.map((name) => this.record(name))
  }
  get(name: string): NodeRecord | undefined {
    return this.nodes.includes(name) ? this.record(name) : undefined
  }
  link(name: string): Link | undefined {
    return this.links.get(name) as unknown as Link | undefined
  }
  connect(name: string, node: FakeNode): void {
    this.links.set(name, node)
    this.emit('connected', name, node)
  }
}

type Row = { lastSeen?: number; endedAt?: number; reapedAt?: number }

// Its shape is its return; the tests read it whole.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function rig(nodeNames: string[] = [], options: { waitMs?: number } = {}) {
  const clock = { now: START }
  const database = new MasterDatabase(
    new DatabaseSync(path.join(root('holders-'), 'master.sqlite')),
    () => clock.now,
  )
  const registry = new FakeRegistry()
  registry.nodes.push(...nodeNames)
  const logs: string[] = []
  const log = (line: string): void => {
    logs.push(line)
  }
  const devices = new NodeDevices({
    master: database,
    registry: registry as unknown as NodeRegistry,
    settings: new Settings(database),
    fingerprint: 'master',
    own: (): { name: string } => ({ name: 'main' }),
    log,
  })
  devices.listen()
  const machines = new Map<string, string[]>()
  const destroyed: string[] = []
  const db = database.db
  const holders = new HolderSessions({
    database,
    nodes: devices,
    machines: {
      // Every reaped session's machines, once each, as the real one marks them.
      endHolderMachines: (): Map<string, string[]> => {
        assert(db.isTransaction, 'marked in the reap’s own transaction')
        const found = new Map<string, string[]>()
        for (const [id, list] of machines) {
          const session = db
            .prepare('SELECT reaped_at FROM holders WHERE id=?')
            .get(id)
          if (session?.reaped_at == null) continue
          if (list.includes('tm-broken')) throw new Error('no destroy')
          found.set(id, list)
        }
        for (const id of found.keys()) machines.delete(id)
        return found
      },
      tearDown: (ids): void => {
        assert(!db.isTransaction, 'torn down once that has committed')
        destroyed.push(...ids)
      },
    },
    ...options,
    log,
  })
  const nodes = Object.fromEntries(
    nodeNames.map((name) => [name, new FakeNode()]),
  )
  /** Inserts sessions as rows, `hs(from)` on, in one transaction. */
  const insert = (
    from: number,
    count: number,
    row: Row | ((n: number) => Row),
  ): string[] => {
    const statement = db.prepare(
      'INSERT INTO holders(id,sub,started_at,last_seen_at,ended_at,ended_via,reaped_at) VALUES(?,?,?,?,?,?,?)',
    )
    return database.transaction(() =>
      Array.from({ length: count }, (_, index) => {
        const id = hs(from + index)
        const of = typeof row === 'function' ? row(from + index) : row
        statement.run(
          id,
          alice.label,
          START,
          of.lastSeen ?? START,
          of.endedAt ?? null,
          of.endedAt == null ? null : 'end',
          of.reapedAt ?? null,
        )
        return id
      }),
    )
  }
  /** Records that a node is owed these sessions, in one transaction. */
  const owe = (
    node: string,
    ids: string[],
    since: number | ((index: number) => number) = clock.now,
  ): void =>
    database.transaction(() => {
      for (const [index, id] of ids.entries())
        db.prepare('INSERT INTO holder_unreached VALUES(?,?,?)').run(
          node,
          id,
          typeof since === 'function' ? since(index) : since,
        )
    })
  const owed = (node?: string): string[] =>
    (
      db
        .prepare(
          'SELECT node,holder_id FROM holder_unreached WHERE ? IS NULL OR node=? ORDER BY node,holder_id',
        )
        .all(node ?? null, node ?? null) as Array<{
        node: string
        holder_id: string
      }>
    ).map((row) => `${row.node} ${row.holder_id}`)
  const audits = (): string[] =>
    db
      .prepare(
        "SELECT action,target,via FROM audit WHERE action LIKE 'holder.%'",
      )
      .all()
      .map((row) => `${row.via} ${row.action} ${row.target}`)
  /** Time that passes on a master that is awake: it looks at its clock all along. */
  const pass = (ms: number): void => {
    for (let left = ms; left > 0; left -= HOLDER_LOOK_MS) {
      clock.now += Math.min(left, HOLDER_LOOK_MS)
      holders.look()
    }
  }
  return {
    clock,
    pass,
    database,
    db,
    registry,
    devices,
    holders,
    nodes,
    machines,
    destroyed,
    logs,
    insert,
    owe,
    owed,
    audits,
    connect: (name: string): FakeNode => {
      registry.connect(name, nodes[name]!)
      return nodes[name]!
    },
    tick: async (): Promise<void> => await holders.tick(clock.now),
    beat: (n: number, actor = alice): void => {
      holders.heartbeat(actor, hs(n), {})
    },
  }
}

/** Records each `BEGIN` and each write made outside a transaction, and each statement's text. */
function watch(db: DatabaseSync): {
  begins: number
  loose: string[]
  run: string[]
} {
  const seen = { begins: 0, loose: [] as string[], run: [] as string[] }
  const exec = db.exec.bind(db)
  db.exec = (sql: string): void => {
    if (sql.startsWith('BEGIN')) seen.begins++
    exec(sql)
  }
  const prepare = db.prepare.bind(db)
  db.prepare = ((sql: string) => {
    const statement = prepare(sql)
    for (const name of ['run', 'get', 'all'] as const) {
      const original = statement[name].bind(statement) as (
        ...args: unknown[]
      ) => unknown
      Object.assign(statement, {
        [name]: (...args: unknown[]): unknown => {
          seen.run.push(sql)
          if (!/^\s*SELECT/i.test(sql) && !db.isTransaction)
            seen.loose.push(sql)
          return original(...args)
        },
      })
    }
    return statement
  }) as typeof db.prepare
  return seen
}

describe('Holder sessions', () => {
  it('a first beat starts a session and the next keep it; another caller’s is refused, an ended one is gone', async () => {
    const r = rig()
    const first = r.holders.heartbeat(alice, hs(1), {
      label: ' agent\u0007 a ',
    })
    assert.deepEqual(first, {
      id: hs(1),
      sub: 'key:1',
      label: 'agent a',
      startedAt: START,
      lastSeenAt: START,
      intervalSec: 60,
      missedLimit: 2,
    })
    r.clock.now += 60_000
    // A beat with no label keeps the one it has.
    const second = r.holders.heartbeat(alice, hs(1), undefined)
    assert.equal(second.lastSeenAt, START + 60_000)
    assert.equal(second.startedAt, START)
    assert.equal(second.label, 'agent a')
    assert.throws(() => r.holders.heartbeat(alice, hs(1), { label: 7 }), /text/)
    assert.throws(() => r.holders.heartbeat(bob, hs(1), {}), Forbidden)
    assert.throws(() => r.holders.get(bob, hs(1), false), Forbidden)
    assert.equal(r.holders.get(bob, hs(1), true).id, hs(1))
    assert.throws(() => r.holders.get(bob, hs(9), true), NotFound)
    await assert.rejects(r.holders.end(bob, hs(1)), Forbidden)
    await assert.rejects(r.holders.end(alice, hs(9)), NotFound)
    const { holder } = await r.holders.end(alice, hs(1))
    assert.equal(holder.endedVia, 'end')
    assert.equal(holder.endedAt, r.clock.now)
    assert.throws(() => r.holders.heartbeat(alice, hs(1), {}), HolderGone)
    await assert.rejects(r.holders.end(alice, hs(1)), HolderGone)
    // Ended for its own caller alone; an id never beaten has not ended.
    assert.equal(r.holders.ended(alice, hs(1)), true)
    assert.equal(r.holders.ended(bob, hs(1)), false)
    assert.equal(r.holders.ended(alice, hs(9)), false)
    assert.throws(() => r.holders.assertLive(alice, hs(1)), HolderGone)
    assert.throws(() => r.holders.assertLive(bob, hs(1)), Conflict)
    assert.throws(() => r.holders.assertLive(alice, hs(9)), Conflict)
    r.beat(2)
    assert.equal(r.holders.ended(alice, hs(2)), false)
    // Another caller learns no more of an ended one.
    assert.throws(() => r.holders.heartbeat(bob, hs(1), {}), Forbidden)
  })

  it('a session is alive 135 s after its last beat and reaped just after', async () => {
    const r = rig()
    r.pass(LIMIT)
    r.beat(1)
    r.pass(134_000)
    await r.tick()
    r.pass(1_000)
    r.holders.assertLive(alice, hs(1))
    await r.tick()
    assert.equal(r.holders.get(alice, hs(1), false).endedAt, undefined)
    r.clock.now += 1
    assert.throws(() => r.holders.assertLive(alice, hs(1)), Conflict)
    await r.tick()
    const view = r.holders.get(alice, hs(1), false)
    assert.equal(view.endedVia, 'missed')
    assert.equal(view.endedAt, r.clock.now)
    assert.deepEqual(r.audits(), [
      `reaper holder holder.reap ${hs(1)} leases=0 machines=0 nodesOwed=0`,
    ])
  })

  it('a session whose one beat is lost lives on the next, though it is late', async () => {
    const r = rig()
    r.pass(LIMIT)
    for (let n = 0; n < 3; n++) {
      r.beat(1)
      // The beat at 60 s is lost. The one at 120 s takes 14 s to arrive.
      r.pass(120_001)
      await r.tick()
      r.pass(13_999)
      await r.tick()
      r.holders.assertLive(alice, hs(1))
    }
    r.beat(1)
    // With no more beats it is reaped within 3 minutes, however the ticks fall.
    r.pass(LIMIT)
    await r.tick()
    r.pass(30_000)
    await r.tick()
    const { endedAt, lastSeenAt } = r.holders.get(alice, hs(1), false)
    assert(endedAt! - lastSeenAt < 170_000, `${endedAt! - lastSeenAt}`)
  })

  it('a master just started reaps nothing until clients had two intervals and a late beat’s time to beat it', async () => {
    const r = rig()
    // Beats from before this master started.
    r.insert(1, 2, { lastSeen: START - 3_600_000 })
    r.holders.assertLive(alice, hs(1))
    r.pass(LIMIT)
    await r.tick()
    assert.equal(r.holders.list(alice, {}).holders.length, 2)
    r.beat(1)
    r.clock.now += 1
    await r.tick()
    assert.deepEqual(
      r.holders.list(alice, {}).holders.map((holder) => holder.id),
      [hs(1)],
    )
  })

  it('ending a session reaps at once: its leases on every node, its machines, and what each node said', async () => {
    const r = rig(['w1', 'w2', 'away'])
    r.connect('w1').answer = ({ holderIds }): unknown => ({
      ended: ['l-1', 'l-2'],
      holders: { [holderIds[0]!]: 2 },
    })
    r.connect('w2').answer = (): never => {
      throw new Error('engine down')
    }
    r.beat(1)
    r.machines.set(hs(1), ['tm-a', 'tm-b'])
    let edits = 0
    r.database.edits.add(() => edits++)
    const { ended } = await r.holders.end(alice, hs(1))
    assert.deepEqual(ended, {
      leases: ['l-1', 'l-2'],
      machines: ['tm-a', 'tm-b'],
      ending: [],
      unreached: ['w2', 'away'],
    })
    assert.deepEqual(r.nodes.w1!.calls, [{ sub: 'key:1', holderIds: [hs(1)] }])
    assert.deepEqual(r.nodes.w1!.timeouts, [300_000])
    assert.deepEqual(r.destroyed, ['tm-a', 'tm-b'])
    assert.deepEqual(r.owed(), [`away ${hs(1)}`, `w2 ${hs(1)}`])
    assert.deepEqual(r.audits(), [
      `key:1 holder.end ${hs(1)} leases=2 machines=2 nodesOwed=2`,
    ])
    // A node that failed is asked again on the next tick, one away is not.
    r.nodes.w2!.answer = (): unknown => ({ ended: ['l-3'], holders: {} })
    await r.tick()
    assert.equal(r.nodes.w2!.calls.length, 2)
    assert.equal(r.nodes.w1!.calls.length, 1)
    assert.deepEqual(r.owed(), [`away ${hs(1)}`])
    assert.equal(edits, 0, 'no beat, end or tick is a settings edit')
  })

  it('one lease that does not end keeps its own session owed, not the others its node ended in the same call', async () => {
    const r = rig(['w1'])
    r.connect('w1').answer = (): unknown => ({
      ended: ['l-1', 'l-2', 'l-3'],
      holders: { [hs(1)]: 1, [hs(2)]: 2 },
      owed: [hs(1)],
      failed: ['l-4 (status 500)'],
    })
    r.beat(1)
    r.beat(2)
    r.pass(LIMIT + 1)
    // One owed from before goes in the same call.
    r.owe('w1', r.insert(3, 1, { endedAt: START, reapedAt: START }))
    await r.tick()
    assert.equal(r.nodes.w1!.calls.length, 1)
    assert.equal(r.nodes.w1!.calls[0]!.holderIds.length, 3)
    assert.deepEqual(r.owed(), [`w1 ${hs(1)}`])
    assert.deepEqual(r.audits().sort(), [
      `reaper holder holder.reap ${hs(1)} leases=1 machines=0 nodesOwed=1`,
      `reaper holder holder.reap ${hs(2)} leases=2 machines=0 nodesOwed=0`,
    ])
    // Asked again for that one alone, and kept while it lasts.
    await r.tick()
    assert.deepEqual(r.nodes.w1!.calls[1]!.holderIds, [hs(1)])
    assert.deepEqual(r.owed(), [`w1 ${hs(1)}`])
    r.nodes.w1!.answer = (): unknown => ({ ended: ['l-4'], holders: {} })
    await r.tick()
    assert.deepEqual(r.owed(), [])
    await r.tick()
    assert.equal(r.nodes.w1!.calls.length, 3)
  })

  it('a session’s end answers the leases a node ended and names the node that has one left', async () => {
    const r = rig(['w1'], { waitMs: 30 })
    const left = (): unknown => ({
      ended: ['l-1', 'l-2'],
      holders: { [hs(1)]: 2 },
      owed: [hs(1)],
      failed: ['l-3 (status 500)'],
    })
    r.connect('w1').answer = left
    r.beat(1)
    assert.deepEqual((await r.holders.end(alice, hs(1))).ended, {
      leases: ['l-1', 'l-2'],
      machines: [],
      ending: [],
      unreached: ['w1'],
    })
    assert.deepEqual(r.audits(), [
      `key:1 holder.end ${hs(1)} leases=2 machines=0 nodesOwed=1`,
    ])
    // An answer that comes late clears no more than it did.
    let release!: (answer: unknown) => void
    r.nodes.w1!.answer = async (): Promise<unknown> =>
      await new Promise((resolve) => (release = resolve))
    r.owe('w1', r.insert(2, 1, { endedAt: START, reapedAt: START }))
    await r.tick()
    assert.equal(r.owed().length, 2)
    release(left())
    await delay(5)
    assert.deepEqual(r.owed(), [`w1 ${hs(1)}`])
  })

  it('reaps a session’s machines though a node is away, and asks that node once it is back', async () => {
    const r = rig(['away'])
    r.beat(1)
    r.machines.set(hs(1), ['tm-a'])
    r.pass(LIMIT + 1)
    await r.tick()
    assert.deepEqual(r.destroyed, ['tm-a'])
    const reaped = r.db
      .prepare('SELECT reaped_at FROM holders WHERE id=?')
      .get(hs(1))
    assert.equal(reaped?.reaped_at, r.clock.now)
    assert.deepEqual(r.owed(), [`away ${hs(1)}`])
    const away = r.connect('away')
    await r.tick()
    assert.deepEqual(away.calls, [{ sub: 'key:1', holderIds: [hs(1)] }])
    assert.deepEqual(r.owed(), [])
    await r.tick()
    assert.equal(away.calls.length, 1)
    assert.deepEqual(r.destroyed, ['tm-a'], 'its machines are destroyed once')
  })

  it('a pass whose machines cannot be marked reaps nothing, and the next one does it all', async () => {
    const r = rig(['w1'])
    r.connect('w1')
    r.beat(1)
    r.machines.set(hs(1), ['tm-broken'])
    r.pass(LIMIT + 1)
    await assert.rejects(r.tick(), /no destroy/)
    const row = (): unknown =>
      r.db.prepare('SELECT reaped_at FROM holders WHERE id=?').get(hs(1))!
        .reaped_at
    assert.equal(row(), null, 'still to be reaped')
    assert.deepEqual(r.audits(), [])
    r.machines.set(hs(1), ['tm-a'])
    await r.tick()
    assert.equal(row(), r.clock.now)
    assert.deepEqual(r.destroyed, ['tm-a'])
    assert.equal(r.nodes.w1!.calls.length, 2, 'its node is asked again too')
    assert.equal(r.audits().length, 1)
  })

  it('a machine a session left held is destroyed by a later pass, and named in no other session’s answer', async () => {
    const r = rig()
    r.beat(1)
    r.beat(2)
    assert.deepEqual((await r.holders.end(alice, hs(1))).ended.machines, [])
    // Its snapshot is done.
    r.machines.set(hs(1), ['tm-held'])
    assert.deepEqual((await r.holders.end(alice, hs(2))).ended.machines, [])
    assert.deepEqual(r.destroyed, ['tm-held'])
    r.machines.set(hs(2), ['tm-later'])
    await r.tick()
    assert.deepEqual(r.destroyed, ['tm-held', 'tm-later'])
  })

  it('a master that slept, stalled or had its clock set ahead gives every session the whole limit to beat again', async () => {
    for (const wake of ['tick', 'create', 'timer'] as const) {
      const r = rig()
      r.pass(LIMIT + 1)
      r.beat(1)
      r.beat(2)
      // Asleep: nothing runs, and no beat is heard.
      r.clock.now += LIMIT + 60_000
      // Whatever looks first after it wakes, no session is dead.
      if (wake === 'create') r.holders.assertLive(alice, hs(1))
      if (wake === 'timer') r.holders.look()
      await r.tick()
      r.holders.assertLive(alice, hs(1))
      assert.match(
        r.logs.join('\n'),
        /the clock moved 195 s between two looks; every session has 135 s to beat again/,
      )
      r.pass(60_000)
      r.beat(1)
      r.pass(LIMIT - 60_000)
      await r.tick()
      assert.equal(r.holders.list(alice, {}).holders.length, 2, wake)
      // The one whose client is gone is reaped just after the grace.
      r.pass(1)
      await r.tick()
      assert.deepEqual(
        r.holders.list(alice, {}).holders.map(({ id }) => id),
        [hs(1)],
        wake,
      )
    }
  })

  it('time between looks up to the gap is ordinary, and more restarts the grace', async () => {
    const r = rig()
    r.pass(LIMIT + 1)
    r.beat(1)
    for (let n = 0; n < 4; n++) {
      r.clock.now += HOLDER_GAP_MS
      r.holders.look()
    }
    r.pass(LIMIT - 4 * HOLDER_GAP_MS)
    assert.deepEqual(r.logs, [])
    r.clock.now += 1
    assert.throws(() => r.holders.assertLive(alice, hs(1)), Conflict)
    r.clock.now += HOLDER_GAP_MS + 1
    r.holders.assertLive(alice, hs(1))
  })

  it('a clock set back keeps no dead session until it is there again', async () => {
    const r = rig()
    r.pass(LIMIT + 1)
    r.beat(1)
    r.clock.now -= 86_400_000
    await r.tick()
    r.pass(LIMIT)
    await r.tick()
    assert.equal(r.holders.list(alice, {}).holders.length, 1)
    r.pass(1)
    await r.tick()
    assert.equal(r.holders.get(alice, hs(1), false).endedVia, 'missed')
  })

  it('looks at its clock on a timer, until it stops', async () => {
    const clock = mock.timers
    clock.enable({ apis: ['setInterval'] })
    try {
      const r = rig()
      r.clock.now += LIMIT
      clock.tick(HOLDER_LOOK_MS)
      assert.equal(r.logs.length, 1)
      r.holders.stop()
      r.clock.now += LIMIT
      clock.tick(HOLDER_LOOK_MS * 3)
      assert.equal(r.logs.length, 1)
    } finally {
      clock.reset()
    }
  })

  it('200 sessions owed to a node that is away cost it no call and no read, and one call once it is back', async () => {
    const r = rig(['away'])
    r.owe('away', r.insert(1, 200, { endedAt: START, reapedAt: START }))
    const seen = watch(r.db)
    await r.tick()
    assert.equal(seen.run.filter((sql) => sql === HOLDER_SQL.retry).length, 0)
    assert.equal(r.nodes.away!.calls.length, 0)
    r.connect('away')
    await r.tick()
    assert.equal(seen.run.filter((sql) => sql === HOLDER_SQL.retry).length, 1)
    assert.deepEqual(
      r.nodes.away!.calls.map((call) => call.holderIds.length),
      [200],
    )
    assert.deepEqual(r.owed(), [])
  })

  it('a node too old to know the call is asked again only once it reconnects', async () => {
    const r = rig(['old'])
    r.connect('old').answer = (): never => {
      throw new LinkError('not allowed', 'not_allowed')
    }
    r.beat(1)
    assert.deepEqual((await r.holders.end(alice, hs(1))).ended.unreached, [
      'old',
    ])
    await r.tick()
    await r.tick()
    assert.equal(r.nodes.old!.calls.length, 1)
    r.nodes.old!.answer = (): unknown => ({ ended: [], holders: {} })
    r.connect('old')
    await r.tick()
    assert.equal(r.nodes.old!.calls.length, 2)
    assert.deepEqual(r.owed(), [])
  })

  it('250 sessions owed to a node that is away delay no new reap', async () => {
    const r = rig(['away'])
    r.owe('away', r.insert(1, 250, { endedAt: START, reapedAt: START }))
    r.beat(900)
    r.machines.set(hs(900), ['tm-new'])
    r.pass(LIMIT + 1)
    await r.tick()
    assert.equal(r.holders.get(alice, hs(900), false).endedVia, 'missed')
    assert.deepEqual(r.destroyed, ['tm-new'])
  })

  it('takes at most 200 first reaps, oldest first, and 200 retries a node', async () => {
    const r = rig(['w1'])
    r.pass(LIMIT + 1_000)
    r.insert(0, 150, (n) => ({ lastSeen: START - n }))
    r.insert(200, 100, (n) => ({ endedAt: START - n }))
    const due = r.holders.dueFirst(r.clock.now)
    assert.equal(due.missed.length, 150)
    assert.equal(due.missed[0]!.id, hs(149))
    assert.equal(due.ended.length, HOLDER_BATCH - 150)
    assert.equal(due.ended[0]!.id, hs(299))
    r.owe('w1', r.insert(1000, 250, { endedAt: START, reapedAt: START }))
    assert.equal(r.holders.dueRetry('w1').length, HOLDER_BATCH)
    assert.equal(r.holders.dueRetry('w2').length, 0)
  })

  it('a node back after long is asked first for the sessions that ended last', async () => {
    const r = rig(['away'])
    // The ids are in no order of time, as real ones are not.
    const at = (n: number): number => START + ((n * 7) % 500)
    const ids = r.insert(1, 500, (n) => ({ endedAt: at(n), reapedAt: at(n) }))
    r.owe('away', ids, (index) => at(index + 1))
    const newest = ids
      .map((id, index) => ({ id, at: at(index + 1) }))
      .sort((a, b) => b.at - a.at)
      .map(({ id }) => id)
    const away = r.connect('away')
    for (const from of [0, 200, 400]) {
      await r.tick()
      assert.deepEqual(
        away.calls.at(-1)!.holderIds,
        newest.slice(from, from + HOLDER_BATCH),
      )
    }
    assert.deepEqual(r.owed(), [])
    assert.equal(away.calls.length, 3)
  })

  it('forgets what a node is owed once no lease can be left there, and a reaped session after 30 days', async () => {
    const r = rig(['away'])
    // The longest lease, 7 days, granted just before its session ended.
    assert(UNREACHED_KEEP_MS > LEASE_MAX_MINUTES * 60_000)
    const now = (r.clock.now += HOLDER_KEEP_MS * 2)
    const [stale, fresh] = r.insert(1, 2, { endedAt: now, reapedAt: now })
    r.owe('away', [stale!], now - UNREACHED_KEEP_MS - 1)
    r.owe('away', [fresh!], now - UNREACHED_KEEP_MS)
    const old = now - HOLDER_KEEP_MS
    r.insert(10, 1, { endedAt: old - 1, reapedAt: old - 1 })
    r.insert(11, 1, { endedAt: old - 1, reapedAt: old })
    // Ended long ago and never reaped: kept, and reaped by this pass.
    r.insert(12, 1, { endedAt: old - 1 })
    await r.tick()
    assert.deepEqual(r.owed(), [`away ${hs(2)}`, `away ${hs(12)}`])
    const left = r.db.prepare('SELECT id FROM holders ORDER BY id').all()
    assert.deepEqual(
      left.map((row) => row.id),
      [1, 2, 11, 12].map(hs),
    )
  })

  it('every query of a tick is a range on an index', () => {
    const r = rig()
    const plan = (sql: string, ...values: Array<string | number>): string =>
      r.db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...values)
        .map((row) => String(row.detail))
        .join('\n')
    for (const [sql, index, values] of [
      [HOLDER_SQL.ahead, 'holders_seen', [1, 1]],
      [HOLDER_SQL.missed, 'holders_seen', [1, 200]],
      [END_HOLDER_MACHINES, 'test_machines_state', []],
      [HOLDER_SQL.unreaped, 'holders_unreaped', [200]],
      [HOLDER_SQL.retry, 'holder_unreached_newest', ['w1', '[]', 200]],
      [HOLDER_SQL.dropUnreached, 'holder_unreached_since', [1]],
      [HOLDER_SQL.dropReaped, 'holders_seen', [1, 1]],
    ] as Array<[string, string, Array<string | number>]>) {
      const text = plan(sql, ...values)
      assert.match(text, new RegExp(`USING (COVERING )?INDEX ${index}`), text)
      assert.doesNotMatch(
        text,
        /SCAN (holders|holder_unreached|test_\w+|h|u)\b/,
        text,
      )
      // In the index's order, so the limit bounds what is read, too.
      assert.doesNotMatch(text, /TEMP B-TREE/, text)
    }
  })

  it('lists live sessions, and ended ones a page at a time, the caller’s own or everyone’s', () => {
    const r = rig()
    r.beat(1)
    r.clock.now++
    r.beat(2)
    r.beat(3, bob)
    // Two ended at the same time: the id breaks the tie across a page.
    r.insert(10, 2, { endedAt: START + 5, reapedAt: START + 5 })
    r.insert(12, 1, { endedAt: START + 6, reapedAt: START + 6 })
    const ids = (query: Parameters<HolderSessions['list']>[1]): string[] =>
      r.holders.list(alice, query).holders.map((holder) => holder.id)
    assert.deepEqual(ids({}), [hs(2), hs(1)])
    assert.deepEqual(ids({ all: true }), [hs(2), hs(3), hs(1)])
    assert.deepEqual(ids({ ended: true }), [hs(12), hs(11), hs(10)])
    const page = r.holders.list(alice, { ended: true, limit: 2 })
    assert.deepEqual(
      page.holders.map((holder) => holder.id),
      [hs(12), hs(11)],
    )
    const cursor = page.nextCursor!
    const last = r.holders.list(alice, { ended: true, limit: 2, cursor })
    assert.deepEqual(
      last.holders.map((holder) => holder.id),
      [hs(10)],
    )
    assert.equal(last.nextCursor, undefined)
    assert.deepEqual(r.holders.list(bob, { ended: true }).holders, [])
    for (const limit of [0, 101, 1.5, NaN])
      assert.throws(() => ids({ ended: true, limit }), /limit is/)
    assert.throws(() => ids({ ended: true, cursor: 'x' }), /cursor is/)
  })

  it('a tick that reaps 200 sessions with two nodes away commits twice and writes nothing outside', async () => {
    const r = rig(['a', 'b', 'up'])
    r.connect('up')
    // Its link's first push is written before the count starts.
    await delay(10)
    r.insert(1, 200, { lastSeen: START - 1 })
    r.pass(LIMIT + 1)
    let edits = 0
    r.database.edits.add(() => edits++)
    const seen = watch(r.db)
    await r.tick()
    assert.equal(seen.begins, 2)
    assert.deepEqual(seen.loose, [])
    assert.equal(r.owed().length, 400)
    assert.equal(
      seen.run.filter((sql) => sql.includes('INTO holder_unreached')).length,
      1,
    )
    assert.deepEqual(
      r.nodes.up!.calls.map((call) => call.holderIds.length),
      [200],
    )
    assert.equal(edits, 0)
  })

  it('a node that takes longer than the wait stays owed, gets no second call, and its late answer clears it', async () => {
    const r = rig(['slow'], { waitMs: 30 })
    const release: Array<(answer: unknown) => void> = []
    r.connect('slow').answer = async (): Promise<unknown> =>
      await new Promise((resolve) => release.push(resolve))
    r.insert(1, 50, { lastSeen: START - 1 })
    r.pass(LIMIT + 1)
    await r.tick()
    assert.equal(r.owed('slow').length, 50)
    await r.tick()
    assert.equal(r.nodes.slow!.calls.length, 1, 'no second call for them')
    // Another session of the same caller waits for none of theirs.
    r.beat(90)
    r.nodes.slow!.answer = ({ holderIds }): unknown => ({
      ended: ['l-90'],
      holders: { [holderIds[0]!]: 1 },
    })
    assert.deepEqual((await r.holders.end(alice, hs(90))).ended, {
      leases: ['l-90'],
      machines: [],
      ending: [],
      unreached: [],
    })
    assert.deepEqual(r.nodes.slow!.calls[1]!.holderIds, [hs(90)])
    // One that takes long is told so, and stays owed when it fails late.
    r.nodes.slow!.answer = async (): Promise<unknown> =>
      await new Promise((resolve) => release.push(resolve))
    r.beat(91, bob)
    assert.deepEqual((await r.holders.end(bob, hs(91))).ended.ending, ['slow'])
    assert.equal(r.nodes.slow!.calls.length, 3)
    const seen = watch(r.db)
    release[0]!({ ended: [], holders: {} })
    await delay(5)
    assert.equal(seen.begins, 1)
    assert.deepEqual(seen.loose, [])
    assert.equal(seen.run.filter((sql) => sql.startsWith('DELETE')).length, 1)
    assert.deepEqual(r.owed('slow'), [`slow ${hs(91)}`])
    // A late failure clears nothing, and the next tick asks again.
    release[1]!(null)
    await delay(5)
    assert.equal(r.owed('slow').length, 1)
    r.nodes.slow!.answer = (): unknown => ({ ended: [], holders: {} })
    await r.tick()
    assert.deepEqual(r.nodes.slow!.calls[3], {
      sub: 'key:2',
      holderIds: [hs(91)],
    })
    assert.deepEqual(r.owed('slow'), [])
  })

  it('a stopping master ends the wait and records nothing later', async () => {
    const r = rig(['slow'])
    let release!: (answer: unknown) => void
    r.connect('slow').answer = async (): Promise<unknown> =>
      await new Promise((resolve) => (release = resolve))
    r.beat(1)
    const started = Date.now()
    const ending = r.holders.end(alice, hs(1))
    r.holders.stop()
    assert.deepEqual((await ending).ended.ending, ['slow'])
    assert(Date.now() - started < HOLDER_WAIT_MS / 2)
    r.db.close()
    release({ ended: [], holders: {} })
    await delay(5)
    assert.deepEqual(r.logs, [])
  })

  it('a late answer that cannot be recorded is logged', async () => {
    const r = rig(['slow'], { waitMs: 5 })
    let release!: (answer: unknown) => void
    r.connect('slow').answer = async (): Promise<unknown> =>
      await new Promise((resolve) => (release = resolve))
    r.beat(1)
    await r.holders.end(alice, hs(1))
    r.db.exec('DROP TABLE holder_unreached')
    release({ ended: [], holders: {} })
    await delay(5)
    assert.match(r.logs.join('\n'), /slow's late answer was not recorded/)
  })

  it('a pass leaves a session its owner is ending to that request', async () => {
    const r = rig(['slow'], { waitMs: 40 })
    r.connect('slow').answer = async (): Promise<unknown> =>
      await delay(20, { ended: [], holders: {} })
    r.beat(1)
    const ending = r.holders.end(alice, hs(1))
    const reaper = new Reaper({ now: (): number => r.clock.now })
    reaper.register(r.holders.reapSource())
    await reaper.tick()
    await ending
    assert.equal(r.audits().length, 1)
    assert.deepEqual(r.owed(), [])
    // One a stopped master left ended and not reaped is the pass's.
    r.insert(2, 1, { endedAt: START })
    await reaper.tick()
    assert.equal(r.audits().length, 2)
  })

  it('reads MASON_TEST_HOLDER_INTERVAL_MS only with --test-endpoints, and refuses all but whole seconds', () => {
    const env = { MASON_TEST_HOLDER_INTERVAL_MS: '2000' }
    assert.equal(holderInterval(false, env), HOLDER_INTERVAL_MS)
    assert.equal(holderInterval(true, env), 2000)
    assert.equal(holderInterval(true, {}), HOLDER_INTERVAL_MS)
    for (const text of ['0', '999', '1000.5', '1500', 'soon'])
      assert.throws(
        () => holderInterval(true, { MASON_TEST_HOLDER_INTERVAL_MS: text }),
        /whole seconds in milliseconds, 1000 or more/,
      )
  })
})

describe('The holder session routes', function () {
  this.timeout(60_000)
  let c: Cluster
  const keys: Record<string, string> = {}
  before(async () => {
    c = await cluster(root('holders-api-'), {
      masterOptions: { testMachines: { reaperMs: 3_600_000 } },
    })
    const make = (name: string, body: Record<string, unknown>): void => {
      keys[name] = c.master.master!.keys.create(localOperator, {
        name,
        ...body,
      }).token
    }
    make('devices', { role: 'developer', permissions: ['testDevices.lease'] })
    make('machines', { role: 'manager', permissions: ['testMachines.lease'] })
    make('reader', { role: 'developer', permissions: ['testDevices.read'] })
    make('manager', { role: 'manager' })
  })
  after(async () => {
    await c?.close()
  })
  const call = async (
    method: string,
    route: string,
    key: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> =>
    await c.api(method, `/api/v2/holders${route}`, body, keys[key])

  it('beats, reads, lists and ends a session', async () => {
    const beat = await call('POST', `/${hs(1)}/heartbeat`, 'devices', {
      label: 'agent',
    })
    assert.equal(beat.status, 200)
    const { holder } = asHolderAnswer(beat.json)
    assert.equal(holder.label, 'agent')
    assert.equal(holder.intervalSec, 60)
    assert(isHolderId(holder.id))
    // A beat needs no body, and a machines key may beat too.
    assert.equal(
      (await call('POST', `/${hs(2)}/heartbeat`, 'machines')).status,
      200,
    )
    const read = await call('GET', `/${hs(1)}`, 'devices')
    assert.deepEqual(asHolderAnswer(read.json).holder, holder)
    const ids = async (query: string, key: string): Promise<string[]> => {
      const reply = await call('GET', query, key)
      assert.equal(reply.status, 200)
      return asHolderList(reply.json)
        .holders.map((entry) => entry.id)
        .sort()
    }
    assert.deepEqual(await ids('', 'devices'), [hs(1)])
    assert.deepEqual(await ids('?all=0', 'manager'), [])
    assert.deepEqual(await ids('?all=1', 'manager'), [hs(1), hs(2)])
    assert.equal((await call('GET', `/${hs(1)}`, 'manager')).status, 200)
    assert.equal((await call('GET', '?all=1', 'devices')).status, 403)
    const ended = await call('DELETE', `/${hs(1)}`, 'devices')
    assert.equal(ended.status, 200)
    const answer = asHolderEndAnswer(ended.json)
    assert.equal(answer.holder.endedVia, 'end')
    assert.deepEqual(answer.ended, {
      leases: [],
      machines: [],
      ending: [],
      unreached: [],
    })
    assert.deepEqual(await ids('', 'devices'), [])
    assert.deepEqual(await ids('?ended=1&limit=5', 'devices'), [hs(1)])
    for (const [method, route] of [
      ['POST', `/${hs(1)}/heartbeat`],
      ['DELETE', `/${hs(1)}`],
    ] as const) {
      const gone = await call(method, route, 'devices')
      assert.equal(gone.status, 410)
      assert.equal((gone.json as { code: string }).code, 'HOLDER_ENDED')
    }
  })

  it('refuses another key’s session, a key that may lease nothing, a malformed id and a bad query', async () => {
    await call('POST', `/${hs(3)}/heartbeat`, 'devices')
    for (const [method, route, key, status] of [
      ['POST', `/${hs(3)}/heartbeat`, 'machines', 403],
      ['GET', `/${hs(3)}`, 'machines', 403],
      ['DELETE', `/${hs(3)}`, 'machines', 403],
      ['POST', `/${hs(4)}/heartbeat`, 'reader', 403],
      ['GET', '', 'reader', 403],
      ['GET', `/${hs(99)}`, 'devices', 404],
      ['POST', '/hs_SHORT/heartbeat', 'devices', 400],
      ['GET', '?ended=maybe', 'devices', 400],
      ['GET', '?ended=1&limit=1&limit=2', 'devices', 400],
      ['GET', '?ended=1&cursor=zz', 'devices', 400],
    ] as const) {
      const reply = await call(method, route, key)
      assert.equal(reply.status, status, `${method} ${route} ${key}`)
    }
    const bad = await call('DELETE', '/nope', 'devices')
    assert.deepEqual(bad, {
      ...bad,
      status: 400,
      json: {
        error: 'A holder session id is hs_ and 26 lowercase letters or digits',
        code: 'USAGE',
      },
    })
  })

  it('refuses a malformed X-Mason-Holder on any route, naming the header', async () => {
    const send = async (holder: string): Promise<Response> =>
      (await pinnedFetch(
        `${c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')}/api/v2/holders`,
        {
          headers: {
            Authorization: `Bearer ${keys.devices}`,
            'X-Mason-Holder': holder,
          },
        },
        c.master.identity.pin,
      )) as unknown as Response
    const refused = await send('hs_broken')
    assert.equal(refused.status, 400)
    const body = (await refused.json()) as { error: string; code: string }
    assert.match(body.error, /^X-Mason-Holder is/)
    assert.equal(body.code, 'USAGE')
    assert.equal((await send(hs(3))).status, 200)
  })
})
