import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { FakeCloud } from '../../test/fakeCloud.js'
import { RelayRig, type RigKey } from '../../test/relayRig.js'
import { run } from '../../test/ssh2ProxyClient.js'
import { Conflict, NotFound } from '../api.js'
import { isPendingEvent } from '../cloud/digitalocean.js'
import type { TestMachinesOptions } from './machines.js'
import {
  snapshotRequest,
  TestSnapshots,
  type SnapshotRow,
} from './snapshots.js'
import { CloudSpend, type SpendRow } from './spend.js'
import type { TestMachinesSetting } from './settings.js'

const HOUR = 3_600_000

/** The tests' clock: `wait` resolves only when the test advances past it. */
class Clock {
  private waiters: Array<{ at: number; wake: () => void }> = []
  constructor(private readonly base: { now: number }) {}
  now = (): number => this.base.now
  wait = async (ms: number): Promise<void> =>
    await new Promise<void>((wake) =>
      this.waiters.push({ at: this.base.now + ms, wake }),
    )
  advance(ms: number): void {
    this.base.now += ms
    const due = this.waiters.filter((waiter) => waiter.at <= this.base.now)
    this.waiters = this.waiters.filter((waiter) => waiter.at > this.base.now)
    for (const waiter of due) waiter.wake()
  }
}

interface Rig {
  relay: RelayRig
  clock: Clock
  cloud: FakeCloud
  spend: CloudSpend
  snapshots: TestSnapshots
  setting: TestMachinesSetting
  budget: { dollars: number }
  lease: RigKey
  other: RigKey
  manage: RigKey
  dev: RigKey
  /** Another TestSnapshots on the same database and cloud, as after a restart. */
  restart(): TestSnapshots
}

const rigs: Rig[] = []
const extra: TestSnapshots[] = []
afterEach(async () => {
  for (const snapshots of extra.splice(0)) await snapshots.stop()
  for (const r of rigs.splice(0)) {
    await r.snapshots.stop()
    await r.relay.close()
  }
})

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'ts-'),
  )

function rig(machines: Partial<TestMachinesOptions> = {}): Rig {
  const relay = new RelayRig({
    machines: { syncTimeoutMs: 300, syncGiveUpMs: 600, ...machines },
  })
  const clock = new Clock(relay.clock)
  const cloud = new FakeCloud(root(), clock)
  const spend = new CloudSpend({ now: clock.now })
  spend.register(relay.machines.spendSource())
  const setting: TestMachinesSetting = {}
  const budget = { dollars: 200 }
  const make = (): TestSnapshots =>
    new TestSnapshots({
      database: relay.database,
      machines: relay.machines,
      cloudOf: (account) => (account === 'do-test' ? cloud : undefined),
      setting: () => setting,
      budget: () => budget.dollars,
      spend,
      masterId: 'm0',
      log: (line) => relay.logs.push(line),
      sleep: clock.wait,
    })
  const out: Rig = {
    relay,
    clock,
    cloud,
    spend,
    snapshots: make(),
    setting,
    budget,
    lease: relay.key('manager', ['testMachines.lease']),
    other: relay.key('manager', ['testMachines.lease']),
    manage: relay.key('admin'),
    dev: relay.key('developer'),
    restart: () => {
      const made = make()
      extra.push(made)
      return made
    },
  }
  rigs.push(out)
  return out
}

/** A ready machine on the account do-test, with the snapshot capability and a droplet. */
async function machine(
  r: Rig,
  key: RigKey = r.lease,
  options: { snapshot?: boolean; provider?: string; account?: string } = {},
): Promise<string> {
  const id = await r.relay.machine(key.actor)
  r.relay.database.db
    .prepare(
      'UPDATE test_machines SET provider=?, account=?, capabilities=? WHERE id=?',
    )
    .run(
      options.provider ?? 'digitalocean',
      options.provider === 'fixture' ? null : (options.account ?? 'do-test'),
      JSON.stringify({
        publicIp: true,
        addressPair: true,
        snapshot: options.snapshot ?? true,
      }),
      id,
    )
  r.cloud.addDroplet(id)
  return id
}

const row = (r: Rig, id: string): SnapshotRow => r.snapshots.row(id)!
const machineState = (r: Rig, id: string): string | undefined =>
  r.relay.machines.row(id)?.state

async function settled(
  r: Rig,
  id: string,
  state: string,
  ms = 20_000,
): Promise<void> {
  await r.relay.until(
    () => r.snapshots.row(id)?.state === state,
    `${id} ${state}`,
    ms,
    () =>
      `${r.snapshots.row(id)?.state} ${r.snapshots.row(id)?.reason}; ${r.relay.logs.join('; ')}`,
  )
}

async function rejects(
  promise: Promise<unknown> | (() => unknown),
  type: new (...args: never[]) => Error,
  message: string | RegExp,
): Promise<void> {
  await assert.rejects(
    async () => await (typeof promise === 'function' ? promise() : promise),
    (error: Error) => {
      assert(
        error instanceof type,
        `${error.constructor.name}: ${error.message}`,
      )
      if (typeof message === 'string') assert.equal(error.message, message)
      else assert.match(error.message, message)
      return true
    },
  )
}

const audits = (
  r: Rig,
): Array<{ action: string; target: string; via: string }> =>
  r.relay.database.db
    .prepare(
      "SELECT action,target,via FROM audit WHERE action LIKE 'testSnapshot.%' ORDER BY id",
    )
    .all()
    .map((entry) => ({ ...entry })) as Array<{
    action: string
    target: string
    via: string
  }>

describe('Snapshots of test machines', function () {
  this.timeout(60_000)

  it('takes a live snapshot: sync first, the machine stays ready and its session open; the record has no owner', async () => {
    const r = rig()
    const id = await machine(r)
    const client = await r.relay.client(
      id,
      await r.relay.cert(r.lease.actor, id),
    )
    const edits = r.relay.database.edits.size
    let edited = 0
    r.relay.database.edits.add(() => edited++)
    const taken = await r.snapshots.take(r.lease.actor, id, {
      name: 'first',
      ttlHours: 48,
    })
    assert.match(taken.id, /^ts-[a-z2-7]{10}$/)
    assert.equal(taken.state, 'creating')
    assert.equal(taken.creator, r.lease.actor.label)
    assert.equal('owner' in taken, false)
    assert.equal(taken.expiresAt, r.clock.now() + 48 * HOUR)
    assert.equal(taken.ttlHours, 48)
    await settled(r, taken.id, 'available')
    const done = r.snapshots.get(taken.id)
    assert.deepEqual(done.regions, ['nyc3'])
    assert.equal(done.sizeGb, 2.5)
    assert.equal(done.minDiskGb, 25)
    assert.equal(done.priorState, undefined)
    assert.equal(done.provider, 'digitalocean do-test')
    assert.equal(done.mode, 'live')
    assert.equal(typeof done.completedAt, 'number')
    for (const hidden of ['providerId', 'actionId', 'provider_id', 'action_id'])
      assert.equal(hidden in done, false)
    assert.match(row(r, taken.id).provider_id!, /^snap-/)
    assert.equal(row(r, taken.id).provider_name, `mason-tm-m0-${taken.id}`)
    assert.equal(machineState(r, id), 'ready')
    assert.equal((await run(client, 'echo kept')).stdout, 'kept\n')
    assert.deepEqual(r.relay.fake(id).commands.slice(-2), ['sync', 'echo kept'])
    assert.deepEqual(
      r.cloud.actionCalls.filter(
        (call) =>
          !call.startsWith('waitAction') && !call.startsWith('dropletActions'),
      ),
      [`startSnapshot ${id}`],
    )
    assert.deepEqual(audits(r), [
      {
        action: 'testSnapshot.create',
        target: taken.id,
        via: r.lease.actor.label,
      },
    ])
    // An audited snapshot is not a settings edit.
    assert.equal(edited, 0)
    assert.equal(r.relay.database.edits.size, edits + 1)
    const columns = r.relay.database.db
      .prepare('PRAGMA table_info(test_snapshots)')
      .all() as Array<{ name: string }>
    assert.equal(
      columns.some((column) => column.name === 'owner'),
      false,
    )
    client.end()
  })

  it('takes a stop snapshot: snapshotting, power off, snapshot, power on, back to its prior state', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.holdActions.add('snapshot')
    const taken = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await r.relay.until(
      () => row(r, taken.id).action_id != null,
      'the action id',
    )
    assert.equal(machineState(r, id), 'snapshotting')
    assert.equal(r.snapshots.get(taken.id).priorState, 'ready')
    assert.equal((await r.cloud.get(id))?.status, 'off')
    // The action id is on the row before the action completes.
    assert.equal(row(r, taken.id).state, 'creating')
    r.cloud.release(row(r, taken.id).action_id!)
    await settled(r, taken.id, 'available')
    await r.relay.until(() => machineState(r, id) === 'ready', 'ready again')
    assert.equal((await r.cloud.get(id))?.status, 'active')
    assert.deepEqual(
      r.cloud.actionCalls.filter(
        (call) =>
          !call.startsWith('waitAction') && !call.startsWith('dropletActions'),
      ),
      [`shutdown ${id}`, `startSnapshot ${id}`, `powerOn ${id}`],
    )
    // A live snapshot carries no prior state.
    r.cloud.holdActions.clear()
    const live = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, live.id, 'available')
    assert.equal(r.snapshots.get(live.id).priorState, undefined)
  })

  it('powers a stop snapshot’s droplet off when its graceful shutdown errors or outlasts its bound', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.errorActions.add('shutdown')
    const errored = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, errored.id, 'available')
    await r.relay.until(() => machineState(r, id) === 'ready', 'ready again')
    assert.deepEqual(
      r.cloud.actionCalls.filter(
        (call) =>
          !call.startsWith('waitAction') && !call.startsWith('dropletActions'),
      ),
      [
        `shutdown ${id}`,
        `powerOff ${id}`,
        `startSnapshot ${id}`,
        `powerOn ${id}`,
      ],
    )
    assert(
      r.relay.logs.some((line) =>
        line.startsWith(
          `Graceful shutdown of droplet ${id} failed, so it is powered off: DigitalOcean action`,
        ),
      ),
    )
    r.cloud.errorActions.clear()
    r.cloud.holdActions.add('shutdown')
    const calls = r.cloud.actionCalls.length
    const slow = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await r.relay.until(
      () => r.cloud.actionCalls.includes(`shutdown ${id}`, calls),
      'the shutdown',
    )
    await delay(20)
    assert.equal(r.cloud.actionCalls.includes(`powerOff ${id}`, calls), false)
    r.clock.advance(2 * 60_000)
    await r.relay.until(
      () => r.cloud.actionCalls.includes(`powerOff ${id}`, calls),
      'the power-off',
    )
    // DigitalOcean refuses the power-off while its shutdown still runs; it is posted again every 5 s.
    const powerOffs = (from: number): number =>
      r.cloud.actionCalls
        .slice(from)
        .filter((call) => call === `powerOff ${id}`).length
    await r.relay.until(() => {
      r.clock.advance(5000)
      return powerOffs(calls) >= 3
    }, 'the power-off posted again')
    assert.equal(row(r, slow.id).state, 'creating')
    // The shutdown DigitalOcean gave up on ends errored.
    const shutdown = [...r.cloud.actions.values()].find(
      (action) =>
        action.droplet === id &&
        action.type === 'shutdown' &&
        action.status === 'in-progress',
    )!
    r.cloud.release(shutdown.actionId, 'errored')
    await r.relay.until(() => {
      r.clock.advance(5000)
      return row(r, slow.id).state === 'available'
    }, 'available once the power-off is taken')
    await r.relay.until(
      () => machineState(r, id) === 'ready',
      'ready once more',
    )

    // A shutdown that completes during the retries needs no power-off.
    const before = r.cloud.actionCalls.length
    const powerOffActions = (): number =>
      [...r.cloud.actions.values()].filter(
        (action) => action.droplet === id && action.type === 'power_off',
      ).length
    const taken = powerOffActions()
    const late = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await r.relay.until(
      () => r.cloud.actionCalls.includes(`shutdown ${id}`, before),
      'the shutdown',
    )
    await delay(20)
    r.clock.advance(2 * 60_000)
    await r.relay.until(
      () => r.cloud.actionCalls.includes(`powerOff ${id}`, before),
      'the refused power-off',
    )
    const completing = [...r.cloud.actions.values()].find(
      (action) =>
        action.droplet === id &&
        action.type === 'shutdown' &&
        action.status === 'in-progress',
    )!
    r.cloud.release(completing.actionId)
    await r.relay.until(() => {
      r.clock.advance(5000)
      return row(r, late.id).state === 'available'
    }, 'available after the shutdown')
    // Its one power-off post was refused, and none was posted after.
    assert.equal(powerOffs(before), 1)
    assert.equal(powerOffActions(), taken)
    await r.relay.until(
      () => machineState(r, id) === 'ready',
      'ready after the late shutdown',
    )
  })

  it('misses a failed poll of an action and a failed listing, and still ends the snapshot available', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.failPolls = 2
    r.cloud.failListings = 1
    const taken = await r.snapshots.take(r.lease.actor, id, {})
    await r.relay.until(() => {
      r.clock.advance(5000)
      return row(r, taken.id).state !== 'creating'
    }, 'settled')
    assert.equal(row(r, taken.id).state, 'available', row(r, taken.id).reason!)
    assert.equal(r.cloud.missedPolls, 2)
    assert.equal(r.cloud.failListings, 0)
    assert.equal(machineState(r, id), 'ready')
  })

  it('makes each power-on read and the power-on again past a 429 or a 5xx, and a stop snapshot still ends its machine ready and powered on', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.holdActions.add('snapshot')
    const taken = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await r.relay.until(
      () => row(r, taken.id).action_id != null,
      'the action id',
    )
    r.cloud.failDropletActions = 2
    r.cloud.failGets = 2
    r.cloud.failPowerOns = 1
    const calls = r.cloud.actionCalls.length
    r.cloud.release(row(r, taken.id).action_id!)
    await r.relay.until(() => {
      r.clock.advance(5000)
      return machineState(r, id) !== 'snapshotting'
    }, 'out of the hold')
    assert.equal(row(r, taken.id).state, 'available', row(r, taken.id).reason!)
    assert.equal(
      machineState(r, id),
      'ready',
      r.relay.machines.row(id)!.reason!,
    )
    assert.equal((await r.cloud.get(id))?.status, 'active')
    assert.equal(r.cloud.failDropletActions, 0)
    assert.equal(r.cloud.failGets, 0)
    assert.equal(r.cloud.failPowerOns, 0)
    assert.deepEqual(
      r.cloud.actionCalls
        .slice(calls)
        .filter((call) => !call.startsWith('waitAction')),
      [
        `dropletActions ${id}`,
        `dropletActions ${id}`,
        `dropletActions ${id}`,
        `powerOn ${id}`,
        `powerOn ${id}`,
      ],
    )
    assert(!r.relay.logs.some((line) => line.startsWith('Power-on of')))
  })

  it('resumes an init-failed machine to init-failed with its old reason, and one that never answers SSH to init-failed', async () => {
    const r = rig()
    const id = await machine(r)
    r.relay.database.db
      .prepare(
        "UPDATE test_machines SET state='init-failed', reason='the init script exited 3' WHERE id=?",
      )
      .run(id)
    const first = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, first.id, 'available')
    await r.relay.until(() => machineState(r, id) === 'init-failed', 'back')
    assert.equal(r.relay.machines.row(id)!.reason, 'the init script exited 3')
    assert.equal(r.snapshots.get(first.id).priorState, 'init-failed')

    const second = await machine(r)
    r.relay.fake(second).down = true
    r.relay.fake(second).drop()
    r.relay.onward.close(second)
    const taken = await r.snapshots.take(r.lease.actor, second, {
      mode: 'stop',
    })
    await settled(r, taken.id, 'available')
    await r.relay.until(
      () => r.relay.logs.some((line) => line.startsWith(`sync on ${second}`)),
      'the failed sync',
    )
    assert.equal(machineState(r, second), 'snapshotting')
    r.clock.advance(15 * 60_000)
    await r.relay.until(
      () => machineState(r, second) === 'init-failed',
      'unreachable',
    )
    assert.equal(
      r.relay.machines.row(second)!.reason,
      `The stop snapshot ${taken.id} left the machine unreachable`,
    )
    assert.equal(r.snapshots.get(taken.id).state, 'available')
  })

  it('goes on past a failing sync, one killed at its timeout and one whose channel never closes', async () => {
    const r = rig()
    const id = await machine(r)
    r.relay.fake(id).overrides.set('sync', 'fail')
    const failing = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, failing.id, 'available')
    assert(r.relay.logs.includes(`sync on ${id} failed: exit 1`))

    r.relay.fake(id).overrides.set('sync', 'hang')
    const hung = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, hung.id, 'available')
    assert(r.relay.logs.includes(`sync on ${id} timed out after 0.3 s`))

    r.relay.fake(id).overrides.set('sync', 'deaf')
    const deaf = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, deaf.id, 'available')
    assert(r.relay.logs.includes(`sync on ${id} gave up after 0.6 s`))
    assert.equal(machineState(r, id), 'ready')
  })

  it('keeps a relay session and the onward connection through a sync that never answers', async () => {
    const r = rig()
    const id = await machine(r)
    const client = await r.relay.client(
      id,
      await r.relay.cert(r.lease.actor, id),
    )
    assert.equal((await run(client, 'echo before')).stdout, 'before\n')
    r.relay.fake(id).overrides.set('sync', 'deaf')
    let closed = false
    client.on('close', () => (closed = true))
    const taken = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, taken.id, 'available')
    assert(r.relay.logs.includes(`sync on ${id} gave up after 0.6 s`))
    assert.equal(closed, false)
    assert.equal(r.relay.onward.has(id), true)
    assert.equal((await run(client, 'echo after')).stdout, 'after\n')
    client.end()
  })

  it('stops at once while a sync hangs: the row stays creating with no action and the provider hears nothing', async () => {
    const r = rig({ syncTimeoutMs: 60_000, syncGiveUpMs: 80_000 })
    const alone = await machine(r)
    const shared = await machine(r)
    const client = await r.relay.client(
      shared,
      await r.relay.cert(r.lease.actor, shared),
    )
    // The session holds the onward connection from its first channel.
    assert.equal((await run(client, 'echo before')).stdout, 'before\n')
    r.relay.fake(alone).overrides.set('sync', 'deaf')
    r.relay.fake(shared).overrides.set('sync', 'deaf')
    const one = await r.snapshots.take(r.lease.actor, alone, {})
    const two = await r.snapshots.take(r.lease.actor, shared, {})
    await r.relay.until(
      () =>
        r.relay.fake(alone).commands.includes('sync') &&
        r.relay.fake(shared).commands.includes('sync'),
      'both syncs',
    )
    const started = Date.now()
    await r.snapshots.stop()
    assert(Date.now() - started < 1000, 'stop waited on the sync')
    for (const id of [one.id, two.id]) {
      assert.equal(row(r, id).state, 'creating')
      assert.equal(row(r, id).action_id, null)
    }
    assert.deepEqual(r.cloud.actionCalls, [])
    await r.relay.until(
      () => !r.relay.onward.has(alone),
      'the unshared connection ends',
    )
    assert.equal(r.relay.onward.has(shared), true)
    assert.equal((await run(client, 'echo still')).stdout, 'still\n')
    client.end()
  })

  it('fails on a provider error, an errored action and an action past its hour, and resumes a stop snapshot’s machine', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.failStart = 'rate'
    const refused = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, refused.id, 'failed')
    assert.equal(r.snapshots.get(refused.id).reason, 'Fake rate')
    await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
    r.cloud.failStart = undefined
    r.cloud.errorActions.add('snapshot')
    const errored = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, errored.id, 'failed')
    assert.match(
      r.snapshots.get(errored.id).reason!,
      /^DigitalOcean action \d+ failed$/,
    )
    await r.relay.until(() => machineState(r, id) === 'ready', 'resumed again')
    assert.equal((await r.cloud.get(id))?.status, 'active')
    r.cloud.errorActions.clear()
    r.cloud.holdActions.add('snapshot')
    const slow = await r.snapshots.take(r.lease.actor, id, {})
    await r.relay.until(() => row(r, slow.id).action_id != null, 'the action')
    r.clock.advance(HOUR)
    await settled(r, slow.id, 'failed')
    assert.match(r.snapshots.get(slow.id).reason!, /did not finish$/)
  })

  it('logs a power-on that fails and still resumes; a stop snapshot of a machine destroyed before the hold fails with no provider call', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.errorActions.add('power_on')
    const taken = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, taken.id, 'available')
    await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
    assert(
      r.relay.logs.some((line) =>
        line.startsWith(`Power-on of ${id} failed: DigitalOcean action`),
      ),
    )
    r.cloud.errorActions.clear()

    const gone = await machine(r)
    r.relay.fake(gone).overrides.set('sync', 'hang')
    const calls = r.cloud.actionCalls.length
    const late = await r.snapshots.take(r.lease.actor, gone, { mode: 'stop' })
    await r.relay.until(
      () => r.relay.fake(gone).commands.includes('sync'),
      'sync',
    )
    await r.relay.machines.destroy(r.lease.actor, gone)
    await settled(r, late.id, 'failed')
    assert.equal(
      r.snapshots.get(late.id).reason,
      `Test machine ${gone} is destroying`,
    )
    assert.equal(r.cloud.actionCalls.length, calls)
  })

  it('checks names, the TTL, the mode and the fields', async () => {
    for (const [body, sentence] of [
      [{ name: 'x'.repeat(61) }, `Snapshot name ${'x'.repeat(61)} is invalid`],
      [{ name: 'Upper' }, 'Snapshot name Upper is invalid'],
      [{ name: 'ts-mine' }, 'Snapshot name ts-mine is invalid'],
      [{ name: '-dash' }, 'Snapshot name -dash is invalid'],
      [{ ttlHours: 0 }, 'ttlHours is a whole number of hours from 1 to 720'],
      [{ ttlHours: 721 }, 'ttlHours is a whole number of hours from 1 to 720'],
      [{ ttlHours: 1.5 }, 'ttlHours is a whole number of hours from 1 to 720'],
      [{ mode: 'pause' }, 'mode is live or stop'],
      [{ owner: 'me' }, 'A snapshot request has no field owner'],
      [[], 'A snapshot request is a JSON object'],
    ] as const)
      assert.throws(() => snapshotRequest(body), { message: sentence })
    assert.deepEqual(snapshotRequest(undefined), { mode: 'live' })
    assert.deepEqual(
      snapshotRequest({ name: 'a.b_c-9', ttlHours: 720, mode: 'stop' }),
      {
        name: 'a.b_c-9',
        ttlHours: 720,
        mode: 'stop',
      },
    )
  })

  it('names a snapshot by default with the machine and the minute, then -2 and -3; refuses a taken explicit name', async () => {
    const r = rig()
    const id = await machine(r)
    const stamp = new Date(r.clock.now())
      .toISOString()
      .slice(0, 16)
      .replace(/[-T:]/g, '')
    const names: string[] = []
    for (let i = 0; i < 3; i++) {
      const taken = await r.snapshots.take(r.lease.actor, id, {})
      await settled(r, taken.id, 'available')
      names.push(taken.name)
    }
    assert.deepEqual(names, [
      `${id}-${stamp}`,
      `${id}-${stamp}-2`,
      `${id}-${stamp}-3`,
    ])
    const mine = await r.snapshots.take(r.lease.actor, id, { name: 'mine' })
    await settled(r, mine.id, 'available')
    const theirs = await machine(r, r.other)
    await rejects(
      r.snapshots.take(r.other.actor, theirs, { name: 'mine' }),
      Conflict,
      `Snapshot name mine is taken by ${mine.id}`,
    )
    r.cloud.holdActions.add('snapshot')
    const pending = await r.snapshots.take(r.lease.actor, id, {
      name: 'pending',
    })
    await rejects(
      r.snapshots.take(r.other.actor, theirs, { name: 'pending' }),
      Conflict,
      `Snapshot name pending is taken by ${pending.id}`,
    )
  })

  it('frees a name when its snapshot fails or is deleted, and finds a name among live snapshots only', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.errorActions.add('snapshot')
    const failed = await r.snapshots.take(r.lease.actor, id, { name: 'n' })
    await settled(r, failed.id, 'failed')
    await rejects(() => r.snapshots.get('n'), NotFound, 'No snapshot n')
    await rejects(
      () => r.snapshots.delete(r.lease.actor, 'n'),
      NotFound,
      'No snapshot n',
    )
    assert.equal(r.snapshots.get(failed.id).state, 'failed')
    r.cloud.errorActions.clear()
    const again = await r.snapshots.take(r.lease.actor, id, { name: 'n' })
    assert.equal(row(r, failed.id).state, 'failed')
    assert.equal(row(r, again.id).state, 'creating')
    assert.equal(r.snapshots.get('n').id, again.id)
    await settled(r, again.id, 'available')
    // Deleted by another key; the name is free for anyone.
    r.snapshots.delete(r.other.actor, 'n')
    await settled(r, again.id, 'deleted')
    await rejects(() => r.snapshots.get('n'), NotFound, 'No snapshot n')
    const theirs = await machine(r, r.other)
    const reused = await r.snapshots.take(r.other.actor, theirs, { name: 'n' })
    await settled(r, reused.id, 'available')
    // A deleting row holds no name either.
    r.cloud.failDeleteSnapshot = 'unavailable'
    r.snapshots.delete(r.lease.actor, reused.id)
    await r.relay.until(
      () => row(r, reused.id).delete_attempts === 1,
      'one failed delete',
    )
    assert.equal(row(r, reused.id).state, 'deleting')
    assert.equal(r.snapshots.get(reused.id).deletedVia, 'request')
    const third = await r.snapshots.take(r.lease.actor, id, { name: 'n' })
    assert.equal(r.snapshots.get('n').id, third.id)
  })

  it('applies the TTL: the request’s, else the setting’s at each read, else 168 hours; reads leave the expiry alone', async () => {
    const r = rig()
    const id = await machine(r)
    const plain = await r.snapshots.take(r.lease.actor, id, {})
    assert.equal(row(r, plain.id).ttl_hours, null)
    assert.equal(plain.ttlHours, 168)
    assert.equal(plain.expiresAt, r.clock.now() + 168 * HOUR)
    await settled(r, plain.id, 'available')
    r.setting.snapshotTtlHours = 24
    assert.equal(r.snapshots.get(plain.id).ttlHours, 24)
    const set = await r.snapshots.take(r.lease.actor, id, {})
    assert.equal(set.expiresAt, r.clock.now() + 24 * HOUR)
    await settled(r, set.id, 'available')
    const long = await r.snapshots.take(r.lease.actor, id, { ttlHours: 720 })
    assert.equal(long.expiresAt, r.clock.now() + 720 * HOUR)
    await settled(r, long.id, 'available')
    r.clock.advance(HOUR)
    r.snapshots.list()
    r.snapshots.get(plain.id)
    await rejects(
      r.snapshots.take(r.lease.actor, id, { ttlHours: 0 }),
      Error,
      'ttlHours is a whole number of hours from 1 to 720',
    )
    assert.equal(r.snapshots.get(plain.id).expiresAt, plain.expiresAt)
  })

  it('refuses a provider without snapshots, a machine that is not ready, a busy one, and a spent budget, in that order', async () => {
    const r = rig()
    const fixture = await machine(r, r.lease, { provider: 'fixture' })
    const noKey = await machine(r, r.lease, { account: 'do-nokey' })
    const noFlag = await machine(r, r.lease, { snapshot: false })
    for (const id of [fixture, noKey, noFlag])
      await rejects(
        r.snapshots.take(r.lease.actor, id, {}),
        Conflict,
        `Test machine ${id}'s provider takes no snapshots`,
      )
    const id = await machine(r)
    for (const state of [
      'creating',
      'destroying',
      'destroyed',
      'initializing',
    ]) {
      r.relay.database.db
        .prepare('UPDATE test_machines SET state=? WHERE id=?')
        .run(state, id)
      await rejects(
        r.snapshots.take(r.lease.actor, id, {}),
        Conflict,
        `Test machine ${id} is ${state}`,
      )
    }
    r.relay.database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id=?")
      .run(id)
    r.cloud.holdActions.add('snapshot')
    const first = await r.snapshots.take(r.lease.actor, id, {})
    await rejects(
      r.snapshots.take(r.lease.actor, id, {}),
      Conflict,
      `Test machine ${id} is busy: snapshot ${first.id} is being taken`,
    )
    // A snapshot asked for during a stop snapshot is busy, not "is snapshotting".
    const stopped = await machine(r)
    const stop = await r.snapshots.take(r.lease.actor, stopped, {
      mode: 'stop',
    })
    await r.relay.until(
      () => machineState(r, stopped) === 'snapshotting',
      'held',
    )
    await rejects(
      r.snapshots.take(r.lease.actor, stopped, {}),
      Conflict,
      `Test machine ${stopped} is busy: snapshot ${stop.id} is being taken`,
    )
    // The budget: after the provider refusal, before busy.
    r.spend.register({
      kind: 'pools',
      rows: async (): Promise<SpendRow[]> =>
        await Promise.resolve([
          { kind: 'pools', owner: 'pools', dollars: 200 },
        ]),
    })
    await rejects(
      r.snapshots.take(r.lease.actor, fixture, {}),
      Conflict,
      `Test machine ${fixture}'s provider takes no snapshots`,
    )
    await rejects(
      r.snapshots.take(r.lease.actor, id, {}),
      Conflict,
      'The monthly cloud budget of $200 is spent',
    )
    const fresh = await machine(r)
    const before = r.snapshots.list().length
    await rejects(
      r.snapshots.take(r.lease.actor, fresh, { mode: 'stop' }),
      Conflict,
      'The monthly cloud budget of $200 is spent',
    )
    assert.equal(r.snapshots.list().length, before)
    assert.equal(machineState(r, fresh), 'ready')
  })

  it('writes one row for two requests released together after the budget check', async () => {
    const r = rig()
    const id = await machine(r)
    const second = await machine(r)
    const third = await machine(r)
    let release!: () => void
    let waiting = 0
    let gate = new Promise<void>((resolve) => (release = resolve))
    r.spend.register({
      kind: 'gate',
      rows: async (): Promise<SpendRow[]> => {
        waiting++
        await gate
        return []
      },
    })
    const settle = async (
      promise: Promise<unknown>,
    ): Promise<{ made: boolean; error?: Error }> =>
      await promise.then(
        () => ({ made: true }),
        (error: Error) => ({ made: false, error }),
      )
    r.cloud.holdActions.add('snapshot')
    const both = [
      settle(r.snapshots.take(r.lease.actor, id, {})),
      settle(r.snapshots.take(r.lease.actor, id, {})),
    ]
    await r.relay.until(() => waiting === 2, 'both at the budget')
    release()
    const answers = await Promise.all(both)
    assert.equal(answers.filter((answer) => answer.made).length, 1)
    const refused = answers.find((answer) => !answer.made)!.error!
    assert(refused instanceof Conflict)
    assert.match(
      refused.message,
      new RegExp(`^Test machine ${id} is busy: snapshot ts-`),
    )
    assert.equal(r.snapshots.list({ machine: id }).length, 1)

    waiting = 0
    gate = new Promise<void>((resolve) => (release = resolve))
    const named = [
      settle(r.snapshots.take(r.lease.actor, second, { name: 'same' })),
      settle(r.snapshots.take(r.manage.actor, third, { name: 'same' })),
    ]
    await r.relay.until(() => waiting === 2, 'both at the budget again')
    release()
    const results = await Promise.all(named)
    assert.equal(results.filter((answer) => answer.made).length, 1)
    const error = results.find((answer) => !answer.made)!.error!
    assert(error instanceof Conflict)
    assert.match(error.message, /^Snapshot name same is taken by ts-/)
    assert.equal(
      (
        r.relay.database.db
          .prepare("SELECT COUNT(*) AS n FROM test_snapshots WHERE name='same'")
          .get() as { n: number }
      ).n,
      1,
    )
  })

  it('lets only who may reach a machine snapshot it; every lease caller reads and deletes every snapshot', async () => {
    const r = rig()
    const id = await machine(r)
    await rejects(
      r.snapshots.take(r.other.actor, id, {}),
      NotFound,
      `No test machine ${id}`,
    )
    await rejects(
      r.snapshots.take(r.other.actor, 'tm-aaaaaaaaaa', {}),
      NotFound,
      'No test machine tm-aaaaaaaaaa',
    )
    const byManage = await r.snapshots.take(r.manage.actor, id, {
      name: 'managed',
    })
    assert.equal(byManage.creator, r.manage.actor.label)
    await settled(r, byManage.id, 'available')
    const mine = await r.snapshots.take(r.lease.actor, id, { name: 'mine' })
    await settled(r, mine.id, 'available')
    const theirs = await machine(r, r.other)
    const other = await r.snapshots.take(r.other.actor, theirs, {})
    await settled(r, other.id, 'available')
    assert.deepEqual(
      r.snapshots
        .list()
        .map((entry) => entry.id)
        .sort(),
      [other.id, mine.id, byManage.id].sort(),
    )
    assert.deepEqual(
      r.snapshots
        .list({ machine: id })
        .map((entry) => entry.name)
        .sort(),
      ['managed', 'mine'],
    )
    assert.equal(r.snapshots.get('mine').id, mine.id)
    assert.equal(r.snapshots.get(mine.id).name, 'mine')
    const deleting = r.snapshots.delete(r.other.actor, 'mine')
    assert.equal(deleting.state, 'deleting')
    await settled(r, mine.id, 'deleted')
    assert.deepEqual(r.cloud.deletedSnapshots, [row(r, mine.id).provider_id])
    assert.equal(
      r.snapshots.list().some((entry) => entry.id === mine.id),
      false,
    )
    assert.equal(
      r.snapshots.list({ deleted: true }).some((entry) => entry.id === mine.id),
      true,
    )
    assert.equal(r.snapshots.get(mine.id).deletedVia, 'request')
    assert.deepEqual(audits(r).at(-1), {
      action: 'testSnapshot.delete',
      target: mine.id,
      via: r.other.actor.label,
    })
    // Deleting again answers it as it is.
    assert.equal(r.snapshots.delete(r.lease.actor, mine.id).state, 'deleted')
  })

  it('refuses to delete a snapshot being taken; deletes a failed one with no provider id at once; leaves a refused delete deleting', async () => {
    const r = rig()
    const id = await machine(r)
    r.cloud.holdActions.add('snapshot')
    const creating = await r.snapshots.take(r.lease.actor, id, {})
    await rejects(
      () => r.snapshots.delete(r.other.actor, creating.id),
      Conflict,
      `Snapshot ${creating.id} is creating`,
    )
    await r.relay.until(
      () => row(r, creating.id).action_id != null,
      'the action',
    )
    r.cloud.release(row(r, creating.id).action_id!, 'errored')
    await settled(r, creating.id, 'failed')
    const deleted = r.snapshots.delete(r.other.actor, creating.id)
    assert.equal(deleted.state, 'deleted')
    assert.equal(deleted.deletedVia, 'request')
    assert.deepEqual(r.cloud.deletedSnapshots, [])
    r.cloud.holdActions.clear()
    const kept = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, kept.id, 'available')
    r.cloud.failDeleteSnapshot = 'unavailable'
    r.snapshots.delete(r.lease.actor, kept.id)
    await r.relay.until(
      () => row(r, kept.id).delete_attempts === 1,
      'a failed delete',
    )
    assert.equal(row(r, kept.id).state, 'deleting')
    assert(
      r.relay.logs.includes(
        `Snapshot ${kept.id} could not be deleted: Fake unavailable`,
      ),
    )
    // Asked again, the delete runs again.
    r.cloud.failDeleteSnapshot = undefined
    r.snapshots.delete(r.lease.actor, kept.id)
    await settled(r, kept.id, 'deleted')
    // A snapshot in use by a machine being made from it.
    const used = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, used.id, 'available')
    r.relay.database.db
      .prepare(
        "UPDATE test_machines SET state='creating', from_snapshot=? WHERE id=?",
      )
      .run(used.id, id)
    await rejects(
      () => r.snapshots.delete(r.lease.actor, used.id),
      Conflict,
      `Snapshot ${used.id} is in use by ${id}`,
    )
  })

  it('leaves a snapshot when its machine is destroyed', async () => {
    const r = rig()
    const id = await machine(r)
    const taken = await r.snapshots.take(r.lease.actor, id, {})
    await settled(r, taken.id, 'available')
    await r.relay.machines.destroy(r.lease.actor, id)
    assert.equal(r.snapshots.get(taken.id).state, 'available')
    assert.equal(r.snapshots.get(taken.id).machine, id)
  })

  it('fakes DigitalOcean’s droplet actions on the test’s clock', async () => {
    const clock = new Clock({ now: 10 * HOUR })
    const cloud = new FakeCloud(root(), clock)
    cloud.addDroplet('d1', 'sfo3')
    const done = await cloud.startSnapshot('d1', 'one')
    await cloud.waitAction(done.actionId)
    assert.deepEqual(
      (await cloud.snapshots()).map((entry) => [entry.name, entry.regions]),
      [['one', ['sfo3']]],
    )
    cloud.errorActions.add('restore')
    const bad = await cloud.startRestore('d1', 'snap-x')
    await assert.rejects(cloud.waitAction(bad.actionId), /failed$/)
    cloud.errorActions.clear()
    cloud.holdActions.add('restore')
    const held = await cloud.startRestore('d1', 'snap-y')
    cloud.setActionStart(held.actionId, clock.now() - HOUR + 5000)
    const waiting = cloud.waitAction(held.actionId)
    await delay(5)
    clock.advance(5000)
    await assert.rejects(waiting, /did not finish$/)
    // The held action still runs: DigitalOcean refuses another on the droplet until it ends.
    await assert.rejects(
      cloud.startRestore('d1', 'snap-z'),
      (error: unknown) =>
        isPendingEvent(error) && /422 .*pending event/.test(String(error)),
    )
    cloud.release(held.actionId, 'errored')
    const later = await cloud.startRestore('d1', 'snap-z')
    const resumed = cloud.waitAction(later.actionId)
    cloud.release(later.actionId)
    await resumed
    assert.deepEqual(cloud.restoredOf('d1'), ['snap-z'])
    assert.deepEqual(
      (await cloud.dropletActions('d1')).map((action) => action.type),
      ['snapshot', 'restore', 'restore', 'restore'],
    )
    await assert.rejects(cloud.startSnapshot('d9', 'x'), /404/)
    await assert.rejects(cloud.dropletActions('d9'), /404/)
    await assert.rejects(cloud.waitAction('999'), /No action 999/)
    const controller = new AbortController()
    const stuck = await cloud.startRestore('d1', 'snap-w')
    const aborted = cloud.waitAction(stuck.actionId, controller.signal)
    controller.abort(new Error('stop'))
    await assert.rejects(aborted, { message: 'stop' })
    cloud.release(stuck.actionId, 'errored')
    cloud.release(stuck.actionId)
    assert.equal(cloud.actions.get(stuck.actionId)!.status, 'errored')
  })

  describe('after a master restart', () => {
    it('resumes a saved action, live and stop, and never fails it for the restart', async () => {
      const r = rig()
      const id = await machine(r)
      const stopped = await machine(r)
      r.cloud.holdActions.add('snapshot')
      const live = await r.snapshots.take(r.lease.actor, id, {})
      const stop = await r.snapshots.take(r.lease.actor, stopped, {
        mode: 'stop',
      })
      await r.relay.until(
        () =>
          row(r, live.id).action_id != null &&
          row(r, stop.id).action_id != null,
        'both actions',
      )
      await r.snapshots.stop()
      const calls = r.cloud.actionCalls.length
      assert.equal(row(r, live.id).state, 'creating')
      assert.equal(machineState(r, id), 'ready')
      assert.equal(machineState(r, stopped), 'snapshotting')
      assert.equal(r.cloud.actionCalls.length, calls)
      const next = r.restart()
      void next.recover()
      await r.relay.until(
        () =>
          r.relay.logs.includes(
            `Resuming snapshot ${live.id} (action ${row(r, live.id).action_id})`,
          ) &&
          r.relay.logs.includes(
            `Resuming snapshot ${stop.id} (action ${row(r, stop.id).action_id})`,
          ),
        'the resume lines',
      )
      r.cloud.release(row(r, live.id).action_id!)
      r.cloud.release(row(r, stop.id).action_id!)
      await settled(r, live.id, 'available')
      await settled(r, stop.id, 'available')
      assert.equal(row(r, live.id).size_gb, 2.5)
      assert.equal(row(r, live.id).min_disk_gb, 25)
      await r.relay.until(() => machineState(r, stopped) === 'ready', 'resumed')
      assert(r.cloud.actionCalls.includes(`powerOn ${stopped}`))
      assert.equal(machineState(r, id), 'ready')
    })

    it('adopts an unsaved action from the droplet’s list, from 60 s before the row on, unclaimed, earliest first', async () => {
      const r = rig()
      const id = await machine(r)
      const insert = (
        name: string,
        createdAt: number,
        mode = 'live',
      ): string => {
        const sid = `ts-${name.padEnd(10, 'a')}`
        r.relay.database.db
          .prepare(
            `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
             VALUES(?,?,?,'key:x','digitalocean','do-test',?,'ubuntu','24.04','x64','fake','nyc3',?,'creating',?,?)`,
          )
          .run(
            sid,
            name,
            id,
            `mason-tm-m0-${sid}`,
            mode,
            createdAt,
            createdAt + HOUR,
          )
        return sid
      }
      const now = r.clock.now()
      // Each row has its own droplet's list: one at a time.
      const cases: Array<[string, number, string, boolean]> = [
        ['after', now, 'snapshot', true],
        ['half', now - 500, 'snapshot', true],
        ['fifty', now - 50_000, 'snapshot', true],
        ['ninety', now - 90_000, 'snapshot', false],
        ['restore', now, 'restore', false],
      ]
      for (const [name, startedAt, type, adopted] of cases) {
        const sid = insert(name, now + 400)
        const actionId = r.cloud.addAction(id, type, startedAt, 'completed', {
          name: `mason-tm-m0-${sid}`,
        })
        if (type === 'snapshot' && adopted)
          r.cloud.snapshotList.set(`snap-${name}`, {
            id: `snap-${name}`,
            name: `mason-tm-m0-${sid}`,
            sizeGb: 1,
            createdAt: now,
            regions: ['nyc3'],
            minDiskGb: 25,
            from: id,
          })
        const next = r.restart()
        await next.recover()
        if (adopted) {
          await settled(r, sid, 'available')
          assert.equal(row(r, sid).action_id, actionId)
          assert(
            r.relay.logs.includes(
              `Resuming snapshot ${sid} (adopted action ${actionId})`,
            ),
          )
        } else {
          await settled(r, sid, 'failed')
          assert.equal(
            row(r, sid).reason,
            'The master restarted before the action was sent',
          )
          assert(
            r.relay.logs.includes(`No action to resume for snapshot ${sid}`),
          )
        }
        await next.stop()
        r.cloud.actions.delete(actionId)
      }
      // An action another row holds is not adopted.
      const held = insert('claimed', now + 400)
      const claimed = r.cloud.addAction(id, 'snapshot', now, 'completed')
      r.relay.database.db
        .prepare("UPDATE test_snapshots SET action_id=? WHERE name='after'")
        .run(claimed)
      await r.restart().recover()
      await settled(r, held, 'failed')
    })

    it('fails a row with no action and resumes its stop machine; fails an errored action; gives an old action what is left of its hour', async () => {
      const r = rig()
      const id = await machine(r)
      r.cloud.holdActions.add('shutdown')
      const stop = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
      await r.relay.until(
        () => r.cloud.actionCalls.includes(`shutdown ${id}`),
        'the shutdown',
      )
      await r.snapshots.stop()
      assert.equal(row(r, stop.id).action_id, null)
      assert.equal(machineState(r, id), 'snapshotting')
      const calls = r.cloud.actionCalls.length
      r.cloud.holdActions.clear()
      // DigitalOcean still reports the droplet active for a while after its power-off.
      r.cloud.offLagMs = 20_000
      await r.restart().recover()
      await settled(r, stop.id, 'failed')
      assert.equal(
        row(r, stop.id).reason,
        'The master restarted before the action was sent',
      )
      assert(
        r.relay.logs.includes(`No action to resume for snapshot ${stop.id}`),
      )
      // Recovery waits out the power-off still running, then for the droplet to report off.
      await r.relay.until(
        () => r.cloud.actionCalls.slice(calls).includes(`dropletActions ${id}`),
        'the power state read',
      )
      assert.equal(machineState(r, id), 'snapshotting')
      const shutdown = [...r.cloud.actions.values()].find(
        (action) => action.droplet === id && action.type === 'shutdown',
      )!
      r.cloud.release(shutdown.actionId)
      assert.equal((await r.cloud.get(id))?.status, 'active')
      await r.relay.until(() => {
        r.clock.advance(5000)
        return r.cloud.actionCalls.slice(calls).includes(`powerOn ${id}`)
      }, 'powered on')
      await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
      assert.equal((await r.cloud.get(id))?.status, 'active')
      r.cloud.offLagMs = 0

      const other = await machine(r)
      r.cloud.holdActions.add('snapshot')
      const running = r.restart()
      const errored = await running.take(r.lease.actor, other, {})
      const old = await running.take(r.lease.actor, id, {})
      await r.relay.until(
        () =>
          row(r, errored.id).action_id != null &&
          row(r, old.id).action_id != null,
        'the actions',
      )
      await running.stop()
      const first = r.restart()
      r.cloud.setActionStart(
        row(r, old.id).action_id!,
        r.clock.now() - 50 * 60_000,
      )
      r.cloud.release(row(r, errored.id).action_id!, 'errored')
      void first.recover()
      await settled(r, errored.id, 'failed')
      assert.match(row(r, errored.id).reason!, /failed$/)
      await r.relay.until(
        () =>
          r.relay.logs.some((line) =>
            line.startsWith(`Resuming snapshot ${old.id}`),
          ),
        'resumed',
      )
      r.clock.advance(9 * 60_000)
      await delay(50)
      assert.equal(row(r, old.id).state, 'creating')
      r.clock.advance(60_000)
      await settled(r, old.id, 'failed')
      assert.match(row(r, old.id).reason!, /did not finish$/)
    })

    it('asks the droplet’s actions again past a 5xx for a stop snapshot restarted before its action; any other refusal fails it; its machine leaves the hold either way', async () => {
      const r = rig()
      const id = await machine(r)
      let current = r.snapshots
      const stopped = async (): Promise<string> => {
        r.cloud.holdActions.add('shutdown')
        const stop = await current.take(r.lease.actor, id, {
          mode: 'stop',
        })
        await r.relay.until(
          () =>
            [...r.cloud.actions.values()].some(
              (action) =>
                action.droplet === id &&
                action.type === 'shutdown' &&
                action.status === 'in-progress',
            ),
          'the shutdown',
        )
        await current.stop()
        current = r.restart()
        r.cloud.holdActions.clear()
        for (const action of r.cloud.actions.values())
          if (action.droplet === id && action.status === 'in-progress')
            r.cloud.release(action.actionId)
        assert.equal(row(r, stop.id).action_id, null)
        assert.equal(machineState(r, id), 'snapshotting')
        return stop.id
      }

      const missed = await stopped()
      r.cloud.failDropletActions = 3
      await current.recover()
      await r.relay.until(() => {
        r.clock.advance(5000)
        return machineState(r, id) === 'ready'
      }, 'out of the hold')
      assert.equal(r.cloud.failDropletActions, 0)
      assert.equal(
        row(r, missed).reason,
        'The master restarted before the action was sent',
      )
      assert(
        r.relay.logs.includes(`No action to resume for snapshot ${missed}`),
      )

      const refused = await stopped()
      r.cloud.failDropletActions = 1
      r.cloud.actionsFailure = 'auth'
      await current.recover()
      await settled(r, refused, 'failed')
      const reason = `Snapshot ${refused} cannot be resumed: DigitalOcean GET /droplets/${id}/actions: failed (auth)`
      assert.equal(row(r, refused).reason, reason)
      assert(r.relay.logs.includes(reason))
      await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
      assert.equal((await r.cloud.get(id))?.status, 'active')
      assert(
        !r.relay.logs.some((line) =>
          line.startsWith('A test snapshot task failed'),
        ),
      )
    })

    it('resumes a held machine with no open row, and settles a snapshot whose droplet is gone', async () => {
      const r = rig()
      const id = await machine(r)
      r.relay.fake(id).down = true
      r.relay.fake(id).drop()
      r.relay.onward.close(id)
      const stop = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
      await settled(r, stop.id, 'available')
      await r.relay.until(
        () => r.cloud.actionCalls.includes(`powerOn ${id}`),
        'powered on',
      )
      await r.snapshots.stop()
      assert.equal(machineState(r, id), 'snapshotting')
      assert.equal(row(r, stop.id).state, 'available')
      const calls = r.cloud.actionCalls.length
      r.relay.fake(id).down = false
      await r.restart().recover()
      await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
      assert.equal(
        r.cloud.actionCalls
          .slice(calls)
          .some((call) => call.startsWith('powerOn')),
        false,
      )
      assert.equal(row(r, stop.id).state, 'available')

      // Droplets gone: listed by name is available, else failed.
      const gone = await machine(r)
      for (const [name, listed] of [
        ['listed', true],
        ['unlisted', false],
      ] as const) {
        const sid = `ts-${name.padEnd(10, 'b')}`
        r.relay.database.db
          .prepare(
            `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
             VALUES(?,?,?,'key:x','digitalocean','do-test',?,'ubuntu','24.04','x64','fake','nyc3','live','creating',?,?)`,
          )
          .run(
            sid,
            name,
            gone,
            `mason-tm-m0-${sid}`,
            r.clock.now(),
            r.clock.now() + HOUR,
          )
        if (listed)
          r.cloud.snapshotList.set('snap-listed', {
            id: 'snap-listed',
            name: `mason-tm-m0-${sid}`,
            sizeGb: 3,
            createdAt: r.clock.now(),
            from: gone,
          })
      }
      await r.cloud.destroy(gone)
      await r.restart().recover()
      await settled(r, 'ts-listedbbbb', 'available')
      await settled(r, 'ts-unlistedbb', 'failed')
    })

    it('fails a snapshot whose account has no key, with the log line, and its stop machine leaves the hold with no power-on', async () => {
      const r = rig()
      const id = await machine(r)
      const stopped = await machine(r)
      r.relay.database.db
        .prepare(
          `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
           VALUES('ts-nokeyaaaaa','k',?,'key:x','digitalocean','do-gone','mason-tm-m0-ts-nokeyaaaaa','ubuntu','24.04','x64','fake','nyc3','live','creating',0,1)`,
        )
        .run(id)
      r.relay.database.db
        .prepare(
          `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,prior_state,created_at,expires_at)
           VALUES('ts-nokeystopa','s',?,'key:x','digitalocean','do-gone','mason-tm-m0-ts-nokeystopa','ubuntu','24.04','x64','fake','nyc3','stop','creating','ready',0,1)`,
        )
        .run(stopped)
      r.relay.database.db
        .prepare(
          "UPDATE test_machines SET state='snapshotting', account='do-gone' WHERE id=?",
        )
        .run(stopped)
      const calls = r.cloud.actionCalls.length
      void r.restart().recover()
      await settled(r, 'ts-nokeyaaaaa', 'failed')
      await settled(r, 'ts-nokeystopa', 'failed')
      for (const sid of ['ts-nokeyaaaaa', 'ts-nokeystopa']) {
        const reason = `Snapshot ${sid} cannot be resumed: cloud account do-gone has no key`
        assert.equal(row(r, sid).reason, reason)
        assert(r.relay.logs.includes(reason))
      }
      await r.relay.until(
        () => machineState(r, stopped) === 'ready',
        'the stop machine resumed',
      )
      assert.deepEqual(r.cloud.actionCalls.slice(calls), [])
      // Neither machine is busy any more: a snapshot can be taken of each.
      r.relay.database.db
        .prepare("UPDATE test_machines SET account='do-test' WHERE id=?")
        .run(stopped)
      await snapshotOf(r, id, 'after')
      await snapshotOf(r, stopped, 'after-stop')
    })
  })

  it('ends a relay session when a stop snapshot holds its machine', async () => {
    const r = rig()
    const id = await machine(r)
    const client = await r.relay.client(
      id,
      await r.relay.cert(r.lease.actor, id),
    )
    r.cloud.holdActions.add('snapshot')
    const closed = once(client, 'close')
    const stop = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await closed
    assert.equal(machineState(r, id), 'snapshotting')
    await r.relay.until(() => row(r, stop.id).action_id != null, 'the action')
    r.cloud.release(row(r, stop.id).action_id!)
    await settled(r, stop.id, 'available')
  })
})

/** An available snapshot of a machine, taken by `key`. */
async function snapshotOf(
  r: Rig,
  machineId: string,
  name: string,
  key: RigKey = r.lease,
): Promise<string> {
  const taken = await r.snapshots.take(key.actor, machineId, { name })
  await settled(r, taken.id, 'available')
  return taken.id
}
