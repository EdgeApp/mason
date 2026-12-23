import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  HOLDER_INTERVAL_MS,
  HOLDER_KEEP_MS,
  HOLDER_SQL,
  HOLDER_WAIT_MS,
  HolderGone,
  holderInterval,
  HolderSessions,
  UNREACHED_KEEP_MS,
} from './holders.js'
import { Reaper } from './machines/reaper.js'
import { NodeDevices } from './nodeDevices.js'
import type { NodeRecord, NodeRegistry } from './nodes.js'
import { Forbidden, localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** The nth holder session id. */
const hs = (n: number): string => `hs_${String(n).padStart(26, '0')}`
const START = 1_800_000_000_000
const LIMIT = 2 * HOLDER_INTERVAL_MS

const alice: Actor = { role: 'manager', label: 'key:1' }
const bob: Actor = { role: 'manager', label: 'key:2' }

interface Call {
  sub: string
  holderIds: string[]
}
type Answer = (call: Call) => unknown

/** A node's link: it records each `testDevices.endHolderLeases` and answers it. */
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
    return await this.answer(params as Call)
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
  const holders = new HolderSessions({
    database,
    nodes: devices,
    machines: {
      holderMachines: (ids): Map<string, string[]> =>
        new Map(
          ids.flatMap((id) => {
            const list = machines.get(id)
            return list == null ? [] : [[id, list]]
          }),
        ),
      destroyHolder: async (ids): Promise<void> => {
        if (ids.includes('tm-broken')) throw new Error('no destroy')
        destroyed.push(...ids)
        await Promise.resolve()
      },
    },
    ...options,
    log,
  })
  const db = database.db
  const nodes = Object.fromEntries(
    nodeNames.map((name) => [name, new FakeNode()]),
  )
  /** Inserts sessions as rows, `hs(from)` on. */
  const insert = (
    from: number,
    count: number,
    row: { lastSeen?: number; endedAt?: number; reapedAt?: number },
  ): string[] => {
    const statement = db.prepare(
      'INSERT INTO holders(id,sub,started_at,last_seen_at,ended_at,ended_via,reaped_at) VALUES(?,?,?,?,?,?,?)',
    )
    return database.transaction(() =>
      Array.from({ length: count }, (_, index) => {
        const id = hs(from + index)
        statement.run(
          id,
          alice.label,
          START,
          row.lastSeen ?? START,
          row.endedAt ?? null,
          row.endedAt == null ? null : 'end',
          row.reapedAt ?? null,
        )
        return id
      }),
    )
  }
  const owe = (node: string, ids: string[], since = clock.now): void =>
    database.transaction(() => {
      for (const id of ids)
        db.prepare('INSERT INTO holder_unreached VALUES(?,?,?)').run(
          node,
          id,
          since,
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
  return {
    clock,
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
    // Another caller learns no more of an ended one.
    assert.throws(() => r.holders.heartbeat(bob, hs(1), {}), Forbidden)
  })

  it('a session is alive 120 s after its last beat and reaped just after', async () => {
    const r = rig()
    r.clock.now += LIMIT
    r.beat(1)
    r.clock.now += 119_000
    await r.tick()
    r.clock.now = START + LIMIT + LIMIT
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

  it('a master just started reaps nothing until clients had two intervals to beat it', async () => {
    const r = rig()
    // Beats from before this master started.
    r.insert(1, 2, { lastSeen: START - 3_600_000 })
    r.holders.assertLive(alice, hs(1))
    r.clock.now += LIMIT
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

  it('reaps a session’s machines though a node is away, and asks that node once it is back', async () => {
    const r = rig(['away'])
    r.beat(1)
    r.machines.set(hs(1), ['tm-a'])
    r.clock.now += LIMIT + 1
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

  it('a machine that cannot be destroyed is logged and stops no other session’s', async () => {
    const r = rig()
    r.beat(1)
    r.clock.now += 1
    r.beat(2)
    r.machines.set(hs(1), ['tm-broken'])
    r.machines.set(hs(2), ['tm-b'])
    r.clock.now += LIMIT + 1
    await r.tick()
    assert.deepEqual(r.destroyed, ['tm-b'])
    assert.match(r.logs.join('\n'), /were not all destroyed.*no destroy/)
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
    r.clock.now += LIMIT + 1
    await r.tick()
    assert.equal(r.holders.get(alice, hs(900), false).endedVia, 'missed')
    assert.deepEqual(r.destroyed, ['tm-new'])
  })

  it('takes at most 200 first reaps, oldest first, and 200 retries a node', async () => {
    const r = rig(['w1'])
    r.clock.now += LIMIT + 1_000
    for (let n = 0; n < 150; n++) r.insert(n, 1, { lastSeen: START - n })
    for (let n = 200; n < 300; n++) r.insert(n, 1, { endedAt: START - n })
    const due = r.holders.dueFirst(r.clock.now)
    assert.equal(due.missed.length, 150)
    assert.equal(due.missed[0]!.id, hs(149))
    assert.equal(due.ended.length, HOLDER_BATCH - 150)
    assert.equal(due.ended[0]!.id, hs(299))
    r.owe('w1', r.insert(1000, 250, { endedAt: START, reapedAt: START }))
    assert.equal(r.holders.dueRetry('w1').length, HOLDER_BATCH)
    assert.equal(r.holders.dueRetry('w2').length, 0)
  })

  it('forgets what a node is owed after 24 hours and a reaped session after 30 days', async () => {
    const r = rig(['away'])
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
      [HOLDER_SQL.missed, 'holders_seen', [1, 200]],
      [HOLDER_SQL.unreaped, 'holders_unreaped', [200]],
      [
        HOLDER_SQL.retry,
        'sqlite_autoindex_holder_unreached_1',
        ['w1', '[]', 200],
      ],
      [HOLDER_SQL.dropUnreached, 'holder_unreached_since', [1]],
      [HOLDER_SQL.dropReaped, 'holders_seen', [1, 1]],
    ] as Array<[string, string, Array<string | number>]>) {
      const text = plan(sql, ...values)
      assert.match(text, new RegExp(`USING (COVERING )?INDEX ${index}`), text)
      assert.doesNotMatch(text, /SCAN (holders|holder_unreached|h|u)\b/, text)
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
    r.clock.now += LIMIT + 1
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
    r.clock.now += LIMIT + 1
    await r.tick()
    assert.equal(r.owed('slow').length, 50)
    await r.tick()
    assert.equal(r.nodes.slow!.calls.length, 1, 'no second call for the sub')
    // A session of the same caller ended now gets no call, and is owed.
    r.beat(90)
    assert.deepEqual((await r.holders.end(alice, hs(90))).ended, {
      leases: [],
      machines: [],
      ending: [],
      unreached: ['slow'],
    })
    // Another caller's gets its own, and is told the node is still ending.
    r.beat(91, bob)
    assert.deepEqual((await r.holders.end(bob, hs(91))).ended.ending, ['slow'])
    assert.equal(r.nodes.slow!.calls.length, 2)
    const seen = watch(r.db)
    release[0]!({ ended: [], holders: {} })
    await delay(5)
    assert.equal(seen.begins, 1)
    assert.deepEqual(seen.loose, [])
    assert.equal(seen.run.filter((sql) => sql.startsWith('DELETE')).length, 1)
    assert.deepEqual(r.owed('slow'), [`slow ${hs(90)}`, `slow ${hs(91)}`])
    // The next tick asks for what is left of the caller that is free again.
    await r.tick()
    assert.deepEqual(r.nodes.slow!.calls[2], {
      sub: 'key:1',
      holderIds: [hs(90)],
    })
    // A late failure clears nothing.
    release[1]!(null)
    await delay(5)
    assert.equal(r.owed('slow').length, 2)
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

  it('reads MASON_TEST_HOLDER_INTERVAL_MS only with --test-endpoints, and refuses under 1000', () => {
    const env = { MASON_TEST_HOLDER_INTERVAL_MS: '1500' }
    assert.equal(holderInterval(false, env), HOLDER_INTERVAL_MS)
    assert.equal(holderInterval(true, env), 1500)
    assert.equal(holderInterval(true, {}), HOLDER_INTERVAL_MS)
    for (const text of ['999', '1000.5', 'soon'])
      assert.throws(
        () => holderInterval(true, { MASON_TEST_HOLDER_INTERVAL_MS: text }),
        /1000 or more/,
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
