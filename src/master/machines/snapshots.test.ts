import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { FakeCloud } from '../../test/fakeCloud.js'
import { FakeVmHost } from '../../test/fakeVmHost.js'
import { LINUX_MACHINE_ID_RESET } from '../../vmhost/identity.js'
import { VmHostProvider } from '../cloud/vmhost.js'
import { HostAddresses } from '../addresses/hostAddresses.js'
import type { VmHostFacts } from '../../shared/api/vmHosts.js'
import type { RemoteVmHost } from '../vmhosts.js'
import { FakeMachines, RelayRig, type RigKey } from '../../test/relayRig.js'
import { run } from '../../test/ssh2ProxyClient.js'
import { Conflict, NotFound } from '../api.js'
import {
  isPendingEvent,
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
} from '../cloud/digitalocean.js'
import { HolderSessions } from '../holders.js'
import { localOperator } from '../roles.js'
import { cpuClassOf, type Resolved } from './catalog.js'
import {
  MachineRefusal,
  type MachineAddresses,
  type MachineRow,
  type TestMachinesOptions,
} from './machines.js'
import {
  snapshotRequest,
  TestSnapshots,
  type RestoreRow,
  type SnapshotRow,
  type TransferRow,
} from './snapshots.js'
import {
  poolOffers,
  type MachineProvider,
  type PlatformCatalog,
  type PlatformOffer,
  type SizeOffer,
  type TesterPool,
} from './providers.js'
import { Reaper } from './reaper.js'
import {
  BudgetRefusal,
  CloudSpend,
  type ChargedRow,
  type SpendRow,
} from './spend.js'
import { spendReport, spendSpan } from './spendReport.js'
import type { TestMachineSpendSnapshots } from '../../shared/api/testMachines.js'
import type { TestMachinesSetting } from './settings.js'
import { cloudPool, poolsOver } from '../../test/testerPools.js'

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

/** Sizes in every region of do-test's catalog, cheapest first. */
const SIZES: SizeOffer[] = [
  { slug: 's-10gb', cores: 1, memoryGb: 1, diskGb: 10, priceHourly: 0.005 },
  { slug: 's-50gb', cores: 1, memoryGb: 2, diskGb: 50, priceHourly: 0.01 },
  { slug: 's-160gb', cores: 4, memoryGb: 8, diskGb: 160, priceHourly: 0.07 },
  {
    slug: 's-4vcpu-8gb-amd',
    cores: 4,
    memoryGb: 8,
    diskGb: 160,
    priceHourly: 0.08,
  },
].map((size) => ({ ...size, cpuClass: cpuClassOf(size.slug) }))

/** One base-image offer of do-test's catalog. */
const baseOffer = (
  region: string,
  extra: Partial<PlatformOffer> = {},
): PlatformOffer => ({
  os: 'debian',
  version: '12',
  arch: 'x64',
  image: 'debian-12-x64',
  region,
  sizes: SIZES,
  capabilities: { publicIp: true, addressPair: true, snapshot: true },
  reach: 'inbound',
  ...extra,
})

/**
 * The DigitalOcean account do-test as create-from sees it. Its catalog
 * offers only debian 12 (so a snapshot's platform needs no base image in
 * it), in nyc3 and sfo3; its machines are the rig's fake ones.
 */
class DoTest implements MachineProvider {
  name = 'digitalocean'
  account = 'do-test'
  offers: PlatformOffer[] = [baseOffer('nyc3'), baseOffer('sfo3')]
  /** Each create's spec and offer. */
  readonly made: Array<{ spec: MachineSpec; offer: PlatformOffer }> = []
  /** How many times platforms() was asked. */
  asked = 0
  /** platforms() waits for it. */
  gate: Promise<void> | undefined
  /** create() waits for it. */
  createGate: Promise<void> | undefined
  fail: Error | undefined
  constructor(private readonly fakes: FakeMachines) {}
  platforms = async (pools: TesterPool[]): Promise<PlatformCatalog> => {
    this.asked++
    await this.gate
    if (this.fail != null) throw this.fail
    return poolOffers({ skipped: 0, offers: this.offers }, pools)
  }
  create = async (
    spec: MachineSpec,
    offer: PlatformOffer,
  ): Promise<ProviderMachine> => {
    this.made.push({ spec, offer })
    await this.createGate
    return await this.fakes.create(spec)
  }
  get = async (): Promise<undefined> => await Promise.resolve(undefined)
  destroy = async (id: string): Promise<void> => {
    await this.fakes.destroy(id)
  }
  priceHourly = async (): Promise<number> => await Promise.resolve(0)
  list = async (): Promise<ProviderMachine[]> => await Promise.resolve([])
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
  /** The account do-test as create-from sees it. */
  doTest: DoTest
  /** The providers create-from lists: do-test, unless a test takes it out. */
  providers: MachineProvider[]
  /** The tester pools: one in every size of every region do-test offers, unless set. */
  pools?: TesterPool[]
  /** Another TestSnapshots on the same database and cloud, as after a restart. */
  restart(): TestSnapshots
  /** The VM hosts' providers, by `host:<fingerprint>` account. */
  hosts: Map<string, CloudProvider>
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
  const doTest = new DoTest(relay.provider)
  const providers: MachineProvider[] = [doTest]
  const hosts = new Map<string, CloudProvider>()
  // A pool in every size of every region, sfo3's listed first, unless a
  // test names its own.
  const poolsOf = (account: string | undefined): TesterPool[] =>
    (out.pools ?? poolsOver('do-test', [...doTest.offers].reverse())).filter(
      (pool) => pool.account === account,
    )
  // The machines are made in the same pools.
  const machineOptions = (
    relay.machines as unknown as { options: TestMachinesOptions }
  ).options
  machineOptions.providers.serves = (pool, account): boolean =>
    poolsOf(account).some((entry) => entry.name === pool)
  const make = (): TestSnapshots =>
    new TestSnapshots({
      database: relay.database,
      machines: relay.machines,
      providers: {
        list: (): MachineProvider[] => providers,
        poolsOf,
        cpuClass: (_provider: string, size: string) => cpuClassOf(size),
      },
      cloudOf: (account) =>
        account === 'do-test' ? cloud : hosts.get(account),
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
    doTest,
    providers,
    hosts,
    restart: () => {
      const made = make()
      extra.push(made)
      return made
    },
  }
  // Snapshot storage counts toward the one budget, as the runtime registers it.
  spend.register(out.snapshots.spendSource())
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
    // No image yet: in no region.
    assert.deepEqual(taken.regions, [])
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

  it('stops waiting for a machine that takes the connection and never answers when its signal aborts', async () => {
    const r = rig()
    const id = await machine(r)
    r.relay.database.db
      .prepare("UPDATE test_machines SET state='snapshotting' WHERE id=?")
      .run(id)
    r.relay.fake(id).mute = true
    r.relay.fake(id).drop()
    r.relay.onward.close(id)
    const stop = new AbortController()
    const resumed = r.relay.machines.resume(id, 'ready', {
      waitSsh: true,
      signal: stop.signal,
    })
    await r.relay.until(() => r.relay.onward.has(id), 'the handshake')
    const from = Date.now()
    stop.abort()
    assert.equal(await resumed, 'stopped')
    // Not only once the handshake times out, after 20 s.
    assert(Date.now() - from < 5000, 'the handshake went on')
    assert.equal(machineState(r, id), 'snapshotting')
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
    // Failed before the provider made an image: in no region.
    assert.deepEqual(r.snapshots.get(failed.id).regions, [])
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
      spends: (): boolean => true,
      rows: async (): Promise<ChargedRow[]> =>
        await Promise.resolve([
          {
            kind: 'pools',
            account: 'do',
            category: 'buildPools',
            owner: 'pools',
            dollars: 200,
          },
        ]),
    })
    await rejects(
      r.snapshots.take(r.lease.actor, fixture, {}),
      Conflict,
      `Test machine ${fixture}'s provider takes no snapshots`,
    )
    await rejects(
      r.snapshots.take(r.lease.actor, id, {}),
      BudgetRefusal,
      'The monthly cloud budget of $200 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    const fresh = await machine(r)
    const before = r.snapshots.list().length
    await rejects(
      r.snapshots.take(r.lease.actor, fresh, { mode: 'stop' }),
      BudgetRefusal,
      'The monthly cloud budget of $200 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    assert.equal(r.snapshots.list().length, before)
    assert.equal(machineState(r, fresh), 'ready')
  })

  it('U3.7 refuses a snapshot at a spent budget with 409 and the sentence, and with 503 while the spend cannot be read', async () => {
    const r = rig()
    const id = await machine(r)
    r.budget.dollars = 0
    await assert.rejects(r.snapshots.take(r.lease.actor, id, {}), (error) => {
      assert(error instanceof BudgetRefusal)
      assert.equal(error.status, 409)
      assert.equal(
        error.message,
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      )
      return true
    })
    r.budget.dollars = 200
    r.spend.register({
      kind: 'broken',
      spends: (): boolean => true,
      rows: async (): Promise<ChargedRow[]> =>
        await Promise.reject(new Error('the meter is down')),
    })
    await assert.rejects(r.snapshots.take(r.lease.actor, id, {}), (error) => {
      assert(error instanceof BudgetRefusal)
      assert.equal(error.status, 503)
      assert.equal(
        error.message,
        'The monthly cloud budget cannot be checked: The cloud spend of broken (the meter is down) could not be read',
      )
      return true
    })
    assert.equal(r.snapshots.list({ machine: id }).length, 0)
    // A $0 check reserves nothing.
    assert(!(await r.spend.month()).some((row) => row.kind === 'pending'))
  })

  it('writes one row for two requests that both pass the budget check', async () => {
    const r = rig()
    const id = await machine(r)
    const second = await machine(r)
    const third = await machine(r)
    let release!: () => void
    let waiting = 0
    let gate = new Promise<void>((resolve) => (release = resolve))
    r.spend.register({
      kind: 'gate',
      spends: (): boolean => true,
      rows: async (): Promise<ChargedRow[]> => {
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
    // The budget checks run one at a time: the first holds the second.
    await r.relay.until(() => waiting === 1, 'the first at the budget')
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
    await r.relay.until(() => waiting === 1, 'the first at the budget again')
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

  it('U3.14 a public-address machine on a Proxmox host is restored with its leased address, its MAC and its address kept', async () => {
    const box: { addresses?: HostAddresses } = {}
    const r = rig({ hostAddresses: () => box.addresses })
    const account = 'host:fake-vm-host'
    const id = await machine(r, r.lease, { provider: 'proxmox', account })
    const vm = `mason-m0-${id}`
    r.relay.database.db
      .prepare('UPDATE test_machines SET provider_id=? WHERE id=?')
      .run(vm, id)
    const fake = new FakeVmHost(root())
    fake.kind = 'proxmox'
    fake.reported = {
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
      images: [],
      distros: [],
      wan: {
        bridge: 'vmbr0',
        cidr: '198.51.100.143/26',
        gateway: '198.51.100.129',
        addresses: [
          { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' },
          { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' },
        ],
      },
    }
    // Made with .136, as its create leased it.
    fake.add({
      name: vm,
      machineId: 'id-a',
      ip: '198.51.100.136',
      mac: '02:50:56:01:0c:64',
      wanIp: '198.51.100.136',
    })
    r.hosts.set(account, new VmHostProvider(fake as unknown as RemoteVmHost))
    box.addresses = new HostAddresses({
      database: r.relay.database,
      host: (fingerprint): { name: string; facts: VmHostFacts } | undefined =>
        fingerprint === 'fake-vm-host'
          ? { name: 'vmh4', facts: { ...fake.reported!, vms: fake.ledger() } }
          : undefined,
    })
    r.relay.database.db
      .prepare(
        "INSERT INTO host_address_leases(host,ip,holder_kind,holder,held_at) VALUES('fake-vm-host','198.51.100.136','test',?,1)",
      )
      .run(id)
    const taken = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
    await settled(r, taken.id, 'available')
    await r.relay.until(() => machineState(r, id) === 'ready', 'ready again')
    // The template holds no address of its own.
    assert.equal(fake.vms.get(row(r, taken.id).provider_name)!.wanIp, undefined)
    r.snapshots.restore(r.lease.actor, id, { snapshot: taken.id })
    await restored(r, id, 'done')
    assert.deepEqual(fake.restoredWan, [
      [vm, { ip: '198.51.100.136', inbound: 'open' }],
    ])
    const back = fake.vms.get(vm)!
    assert.deepEqual(
      [back.wanIp, back.ip, back.mac],
      ['198.51.100.136', '198.51.100.136', '02:50:56:01:0c:64'],
    )
    assert.equal(
      r.relay.machines.get(r.lease.actor, id).address,
      '198.51.100.136',
    )
    assert.deepEqual(box.addresses.free('fake-vm-host'), ['198.51.100.135'])
  })

  it('U6.8 a VM host’s machine: stop snapshots only, its machine ID cleared and the VM kept; restored in place; no budget, no spend', async () => {
    const machineBudget = { dollars: 200 }
    const r = rig({ budget: () => machineBudget.dollars })
    const account = 'host:fake-vm-host'
    const id = await machine(r, r.lease, { provider: 'tart', account })
    const vm = `mason-m0-${id}`
    r.relay.database.db
      .prepare('UPDATE test_machines SET provider_id=? WHERE id=?')
      .run(vm, id)
    const fake = new FakeVmHost(root())
    fake.add({ name: vm, machineId: 'id-a' })
    r.hosts.set(account, new VmHostProvider(fake as unknown as RemoteVmHost))
    // A spent budget holds back no VM host's copy: it costs nothing.
    r.budget.dollars = 0
    try {
      await rejects(
        r.snapshots.take(r.lease.actor, id, {}),
        MachineRefusal,
        `Test machine ${id} is a VM, which is copied stopped: ask for mode stop`,
      )
      const taken = await r.snapshots.take(r.lease.actor, id, { mode: 'stop' })
      await settled(r, taken.id, 'available')
      await r.relay.until(() => machineState(r, id) === 'ready', 'ready again')
      const name = row(r, taken.id).provider_name
      assert.equal(row(r, taken.id).provider_id, name)
      assert.equal(fake.vms.get(name)!.snapshot, true)
      assert.deepEqual(
        fake.scripts.map((entry) => [entry.name, entry.script, entry.asRoot]),
        [[vm, LINUX_MACHINE_ID_RESET, true]],
      )
      assert.deepEqual(fake.started, [vm])
      assert.equal(fake.vms.get(vm)!.state, 'running')
      const now = r.clock.now()
      assert.deepEqual(
        await r.snapshots.spendSource().rows(now - 3_600_000, now + 3_600_000),
        [],
      )
      assert.equal(r.snapshots.storedSince(now - 3_600_000), false)
      // Restored in place, under the VM's own name.
      r.snapshots.restore(r.lease.actor, id, { snapshot: taken.id })
      await restored(r, id, 'done')
      assert.deepEqual(fake.restores, [[vm, name]])
      assert.equal(machineState(r, id), 'ready')
      // The budget lets a machine from it through, so its own refusal is
      // the answer, not the spent budget.
      machineBudget.dollars = 0
      await rejects(
        r.relay.machines.create(
          r.other.actor,
          from(taken.id, { platform: { os: 'macos', version: '26' } }),
        ),
        MachineRefusal,
        new RegExp(
          `^Snapshot ${taken.id} is ubuntu .* which does not satisfy macos@26`,
        ),
      )
      machineBudget.dollars = 200
      // A machine ID that stays set refuses the copy: no power-off, no
      // snapshot, and the machine back as it was.
      fake.failReset = true
      const refused = await r.snapshots.take(r.lease.actor, id, {
        mode: 'stop',
      })
      await settled(r, refused.id, 'failed')
      assert.match(
        row(r, refused.id).reason ?? '',
        /The machine ID reset exited 1: read-only file system/,
      )
      assert.equal(fake.vms.has(row(r, refused.id).provider_name), false)
      await r.relay.until(
        () => machineState(r, id) === 'ready',
        'ready after the refusal',
      )
      assert.equal(fake.vms.get(vm)!.state, 'running')
      fake.failReset = false
      // A copy the master started and did not save before a restart has no
      // action a VM host could list: it fails as cut off by the restart.
      const sid = 'ts-unsavedvm'
      r.relay.database.db
        .prepare(
          `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
           VALUES(?,'unsaved',?,'key:x','tart',?,?,'ubuntu','24.04','arm64','2c-2g-20d','local','stop','creating',?,?)`,
        )
        .run(sid, id, account, `mason-tm-m0-${sid}`, now, now + 3_600_000)
      await r.restart().recover()
      await settled(r, sid, 'failed')
      assert.equal(
        row(r, sid).reason,
        'The master restarted before the action was sent',
      )
    } finally {
      await fake.close()
    }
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

/** A machine's latest restore row. */
const restoreOf = (r: Rig, machineId: string): RestoreRow | undefined =>
  r.relay.database.db
    .prepare(
      'SELECT * FROM test_restores WHERE machine=? ORDER BY id DESC LIMIT 1',
    )
    .get(machineId) as RestoreRow | undefined

async function restored(
  r: Rig,
  machineId: string,
  state: string,
  ms = 20_000,
): Promise<RestoreRow> {
  await r.relay.until(
    () => restoreOf(r, machineId)?.state === state,
    `${machineId}'s restore ${state}`,
    ms,
    () =>
      `${restoreOf(r, machineId)?.state} ${restoreOf(r, machineId)?.reason}; ${machineState(r, machineId)}; ${r.relay.logs.join('; ')}`,
  )
  return restoreOf(r, machineId)!
}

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

/** Makes a fake machine refuse SSH until `back`. */
function silence(r: Rig, machineId: string): () => void {
  r.relay.fake(machineId).down = true
  r.relay.fake(machineId).drop()
  r.relay.onward.close(machineId)
  return () => {
    r.relay.fake(machineId).down = false
  }
}

describe('Restoring a test machine in place', function () {
  this.timeout(60_000)

  it('restores from a snapshot another caller took: restoring, its sessions end, then back with the same certificate and done', async () => {
    const r = rig()
    const id = await machine(r)
    const never = r.relay.machines.get(r.lease.actor, id)
    assert.equal('restore' in never, false)
    // The manage key takes it; the owner restores from it.
    const one = await snapshotOf(r, id, 'one', r.manage)
    const cert = await r.relay.cert(r.lease.actor, id)
    const client = await r.relay.client(id, cert)
    assert.equal((await run(client, 'echo up')).stdout, 'up\n')
    const expires = r.relay.machines.row(id)!.expires_at
    r.clock.advance(HOUR)
    r.cloud.holdActions.add('restore')
    const closed = once(client, 'close')
    const answer = r.snapshots.restore(r.lease.actor, id, { snapshot: 'one' })
    assert.equal(answer.state, 'restoring')
    assert.deepEqual(answer.restore, {
      id: restoreOf(r, id)!.id,
      snapshot: one,
      state: 'running',
      startedAt: r.clock.now(),
    })
    // The relay ends the open session within the turn, and refuses a new one.
    await closed
    await assert.rejects(r.relay.client(id, cert))
    // The action id is on the row before the action completes.
    await r.relay.until(
      () => restoreOf(r, id)?.action_id != null,
      'the action id',
    )
    assert.equal(restoreOf(r, id)!.state, 'running')
    assert.equal(restoreOf(r, id)!.prior_state, 'ready')
    assert.equal(restoreOf(r, id)!.actor, r.lease.actor.label)
    assert.equal(machineState(r, id), 'restoring')
    // The snapshot lives a TTL from this use; the machine's expiry stays.
    assert.equal(row(r, one).expires_at, r.clock.now() + 168 * HOUR)
    assert.equal(r.relay.machines.row(id)!.expires_at, expires)
    r.cloud.release(restoreOf(r, id)!.action_id!)
    const done = await restored(r, id, 'done')
    assert.equal(machineState(r, id), 'ready')
    assert.deepEqual(r.cloud.restoredOf(id), [row(r, one).provider_id])
    assert.equal(typeof done.ended_at, 'number')
    const view = r.relay.machines.get(r.lease.actor, id)
    assert.equal(view.state, 'ready')
    assert.deepEqual(view.restore, {
      id: done.id,
      snapshot: one,
      state: 'done',
      startedAt: done.started_at,
      endedAt: done.ended_at,
    })
    assert.equal(view.reason, undefined)
    // The pinned host key is unchanged: the same certificate connects.
    const back = await r.relay.client(id, cert)
    assert.equal((await run(back, 'echo back')).stdout, 'back\n')
    back.end()
    // A manage key restores from one the owner took; the answer is the later row.
    r.cloud.holdActions.clear()
    const two = await snapshotOf(r, id, 'two')
    r.snapshots.restore(r.manage.actor, id, { snapshot: two })
    const second = await restored(r, id, 'done')
    assert.notEqual(second.id, done.id)
    assert.equal(r.relay.machines.get(r.lease.actor, id).restore!.id, second.id)
    assert.equal(
      r.relay.machines
        .list(r.lease.actor, false)
        .find((entry) => entry.id === id)!.restore!.snapshot,
      two,
    )
    // Every machine's list answer carries its own latest restore, or none.
    const unrestored = await machine(r, r.other)
    const everyone = r.relay.machines.list(r.manage.actor, true)
    assert.deepEqual(
      everyone.find((entry) => entry.id === id)!.restore,
      r.relay.machines.get(r.lease.actor, id).restore,
    )
    assert.equal(
      everyone.find((entry) => entry.id === unrestored)!.restore,
      undefined,
    )
    assert.deepEqual(
      r.relay.database.db
        .prepare(
          "SELECT action,target,via FROM audit WHERE action='testMachine.restore' ORDER BY id",
        )
        .all()
        .map((entry) => ({ ...entry })),
      [
        {
          action: 'testMachine.restore',
          target: id,
          via: r.lease.actor.label,
        },
        {
          action: 'testMachine.restore',
          target: id,
          via: r.manage.actor.label,
        },
      ],
    )
  })

  it('puts an init-failed machine back init-failed with its old reason; one SSH never answers is init-failed and the restore failed', async () => {
    const r = rig()
    const id = await machine(r)
    const one = await snapshotOf(r, id, 'one')
    r.relay.database.db
      .prepare(
        "UPDATE test_machines SET state='init-failed', reason='the init script exited 3' WHERE id=?",
      )
      .run(id)
    r.snapshots.restore(r.lease.actor, id, { snapshot: one })
    await restored(r, id, 'done')
    assert.equal(machineState(r, id), 'init-failed')
    assert.equal(r.relay.machines.row(id)!.reason, 'the init script exited 3')
    assert.equal(restoreOf(r, id)!.prior_state, 'init-failed')

    // From ready and from init-failed alike, SSH gone for 15 minutes fails it.
    for (const before of ['ready', 'init-failed'] as const) {
      const quiet = await machine(r)
      const snap = await snapshotOf(r, quiet, `quiet-${before}`)
      if (before === 'init-failed')
        r.relay.database.db
          .prepare(
            "UPDATE test_machines SET state='init-failed', reason='old' WHERE id=?",
          )
          .run(quiet)
      silence(r, quiet)
      r.snapshots.restore(r.lease.actor, quiet, { snapshot: snap })
      await r.relay.until(
        () => r.cloud.restoredOf(quiet).length === 1,
        'the restore action',
      )
      await delay(50)
      r.clock.advance(15 * 60_000)
      const failed = await restored(r, quiet, 'failed')
      const sentence = `Restore from ${snap} left the machine unreachable`
      assert.equal(failed.reason, sentence)
      assert.equal(machineState(r, quiet), 'init-failed')
      assert.equal(r.relay.machines.row(quiet)!.reason, sentence)
      assert.equal(
        r.relay.machines.get(r.lease.actor, quiet).restore!.state,
        'failed',
      )
    }
  })

  it('fails on a provider error and an errored action and still puts the machine back; the answer tells it from a success', async () => {
    const r = rig()
    const id = await machine(r)
    const one = await snapshotOf(r, id, 'one')
    r.cloud.failStart = 'rate'
    r.snapshots.restore(r.lease.actor, id, { snapshot: one })
    const refused = await restored(r, id, 'failed')
    assert.equal(refused.reason, 'Fake rate')
    await r.relay.until(() => machineState(r, id) === 'ready', 'back')
    r.cloud.failStart = undefined
    r.cloud.errorActions.add('restore')
    r.snapshots.restore(r.lease.actor, id, { snapshot: one })
    await r.relay.until(
      () => restoreOf(r, id)!.id !== refused.id,
      'the second restore',
    )
    const errored = await restored(r, id, 'failed')
    assert.match(errored.reason!, /^DigitalOcean action \d+ failed$/)
    await r.relay.until(() => machineState(r, id) === 'ready', 'back again')
    const view = r.relay.machines.get(r.lease.actor, id)
    assert.equal(view.state, 'ready')
    assert.equal(view.restore!.state, 'failed')
    assert.equal(view.restore!.reason, errored.reason)
    assert.equal(view.reason, undefined)
    assert.deepEqual(r.cloud.restoredOf(id), [])
  })

  it('misses a failed poll of the restore action and still ends the restore done', async () => {
    const r = rig()
    const id = await machine(r)
    const one = await snapshotOf(r, id, 'one')
    r.cloud.failPolls = 1
    r.snapshots.restore(r.lease.actor, id, { snapshot: one })
    await r.relay.until(() => {
      r.clock.advance(5000)
      return restoreOf(r, id)?.state !== 'running'
    }, 'the restore ended')
    assert.equal(restoreOf(r, id)!.state, 'done', restoreOf(r, id)!.reason!)
    assert.equal(r.cloud.missedPolls, 1)
    assert.deepEqual(r.cloud.restoredOf(id), [row(r, one).provider_id])
    assert.equal(machineState(r, id), 'ready')
  })

  it('fails a restore whose machine is destroyed during it, and the machine stays destroyed', async () => {
    const r = rig()
    for (const end of ['completed', 'errored'] as const) {
      const id = await machine(r)
      const one = await snapshotOf(r, id, `one-${end}`)
      r.cloud.holdActions.add('restore')
      r.snapshots.restore(r.lease.actor, id, { snapshot: one })
      await r.relay.until(
        () => restoreOf(r, id)?.action_id != null,
        'the action id',
      )
      await r.relay.machines.destroy(r.lease.actor, id)
      r.cloud.release(restoreOf(r, id)!.action_id!, end)
      const failed = await restored(r, id, 'failed')
      assert.equal(
        failed.reason,
        'The machine was destroyed during the restore',
      )
      assert.match(machineState(r, id)!, /^destroy/)
      r.cloud.holdActions.clear()
    }
  })

  it('refuses another machine’s snapshot, one not available, a busy machine both ways, a fixture machine and a caller without the machine', async () => {
    const r = rig()
    const a = await machine(r)
    const b = await machine(r)
    const one = await snapshotOf(r, a, 'one')
    const expires = row(r, one).expires_at
    r.clock.advance(HOUR)
    const refuses = async (
      call: () => unknown,
      type: new (...args: never[]) => Error,
      message: string | RegExp,
    ): Promise<void> => await rejects(call, type, message)
    await refuses(
      () => r.snapshots.restore(r.lease.actor, b, { snapshot: one }),
      MachineRefusal,
      `Snapshot ${one} is of test machine ${a}, not ${b}`,
    )
    await refuses(
      () => r.snapshots.restore(r.lease.actor, b, { snapshot: 'one' }),
      MachineRefusal,
      `Snapshot ${one} is of test machine ${a}, not ${b}`,
    )
    // A caller without the machine: 404, whatever snapshot it names.
    for (const target of [a, 'tm-aaaaaaaaaa'])
      for (const snapshot of [one, 'ts-aaaaaaaaaa'])
        await refuses(
          () => r.snapshots.restore(r.other.actor, target, { snapshot }),
          NotFound,
          `No test machine ${target}`,
        )
    await refuses(
      () =>
        r.snapshots.restore(r.lease.actor, a, { snapshot: 'ts-aaaaaaaaaa' }),
      NotFound,
      'No snapshot ts-aaaaaaaaaa',
    )
    for (const [body, sentence] of [
      [{}, 'A restore request names its snapshot: an id or a name'],
      [
        { snapshot: 7 },
        'A restore request names its snapshot: an id or a name',
      ],
      [{ snapshot: one, mode: 'x' }, 'A restore request has no field mode'],
      [[], 'A restore request is a JSON object'],
    ] as const)
      await refuses(
        () => r.snapshots.restore(r.lease.actor, a, body),
        Error,
        sentence,
      )
    const fixture = await machine(r, r.lease, { provider: 'fixture' })
    await refuses(
      () => r.snapshots.restore(r.lease.actor, fixture, { snapshot: one }),
      Conflict,
      `Test machine ${fixture}'s provider takes no snapshots`,
    )
    // A creating snapshot: of this machine it is busy, of another it is 409 too.
    r.cloud.holdActions.add('snapshot')
    const creating = await r.snapshots.take(r.lease.actor, a, { name: 'busy' })
    await r.relay.until(() => row(r, creating.id).action_id != null, 'taking')
    for (const snapshot of [creating.id, 'busy'])
      await refuses(
        () => r.snapshots.restore(r.lease.actor, a, { snapshot }),
        Conflict,
        `Test machine ${a} is busy: snapshot ${creating.id} is being taken`,
      )
    await refuses(
      () => r.snapshots.restore(r.lease.actor, b, { snapshot: 'busy' }),
      Conflict,
      `Snapshot ${creating.id} is creating`,
    )
    r.cloud.release(row(r, creating.id).action_id!)
    await settled(r, creating.id, 'available')
    // During a stop snapshot (the machine snapshotting): the busy sentence.
    const stop = await r.snapshots.take(r.lease.actor, a, { mode: 'stop' })
    await r.relay.until(() => row(r, stop.id).action_id != null, 'stopping')
    assert.equal(machineState(r, a), 'snapshotting')
    await refuses(
      () => r.snapshots.restore(r.lease.actor, a, { snapshot: one }),
      Conflict,
      `Test machine ${a} is busy: snapshot ${stop.id} is being taken`,
    )
    r.cloud.release(row(r, stop.id).action_id!)
    await settled(r, stop.id, 'available')
    await r.relay.until(() => machineState(r, a) === 'ready', 'back')
    r.cloud.holdActions.clear()
    // A failed or deleted snapshot: 409 by id, 404 by name.
    r.cloud.errorActions.add('snapshot')
    const failed = await r.snapshots.take(r.lease.actor, a, { name: 'bad' })
    await settled(r, failed.id, 'failed')
    r.cloud.errorActions.clear()
    const gone = await snapshotOf(r, a, 'gone')
    r.snapshots.delete(r.lease.actor, gone)
    await settled(r, gone, 'deleted')
    for (const [sid, name, state] of [
      [failed.id, 'bad', 'failed'],
      [gone, 'gone', 'deleted'],
    ] as const) {
      await refuses(
        () => r.snapshots.restore(r.lease.actor, a, { snapshot: sid }),
        Conflict,
        `Snapshot ${sid} is ${state}`,
      )
      await refuses(
        () => r.snapshots.restore(r.lease.actor, a, { snapshot: name }),
        NotFound,
        `No snapshot ${name}`,
      )
    }
    // A machine that is not ready or init-failed.
    r.relay.database.db
      .prepare("UPDATE test_machines SET state='creating' WHERE id=?")
      .run(b)
    const ofB = `ts-${'bbbbbbbbbb'}`
    r.relay.database.db
      .prepare(
        `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_id,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
         VALUES(?,'of-b',?,'key:x','digitalocean','do-test','snap-b','mason-tm-m0-x','ubuntu','24.04','x64','fake','nyc3','live','available',0,1)`,
      )
      .run(ofB, b)
    await refuses(
      () => r.snapshots.restore(r.lease.actor, b, { snapshot: ofB }),
      Conflict,
      `Test machine ${b} is creating`,
    )
    // No refusal renewed the snapshot's expiry, and none wrote a restore.
    assert.equal(row(r, one).expires_at, expires)
    assert.equal(restoreOf(r, a), undefined)
    assert.equal(restoreOf(r, b), undefined)
    // A spent budget does not stop a restore: it costs nothing.
    r.budget.dollars = 0
    r.cloud.holdActions.add('restore')
    const accepted = r.snapshots.restore(r.lease.actor, a, { snapshot: one })
    assert.equal(accepted.state, 'restoring')
    // During the restore: a snapshot is busy, and its snapshot is in use to every caller.
    r.budget.dollars = 200
    await rejects(
      r.snapshots.take(r.lease.actor, a, {}),
      Conflict,
      `Test machine ${a} is busy: restore from ${one} is running`,
    )
    await refuses(
      () => r.snapshots.restore(r.lease.actor, a, { snapshot: one }),
      Conflict,
      `Test machine ${a} is busy: restore from ${one} is running`,
    )
    for (const key of [r.lease, r.other, r.manage])
      await refuses(
        () => r.snapshots.delete(key.actor, one),
        Conflict,
        `Snapshot ${one} is in use by ${a}`,
      )
    await r.relay.until(() => restoreOf(r, a)?.action_id != null, 'restoring')
    r.cloud.release(restoreOf(r, a)!.action_id!)
    await restored(r, a, 'done')
  })

  describe('after a master restart', () => {
    it('resumes a saved restore action; a stop during the action or the SSH wait leaves it running, and the next start finishes it', async () => {
      const r = rig()
      const id = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      r.cloud.holdActions.add('restore')
      r.snapshots.restore(r.lease.actor, id, { snapshot: one })
      await r.relay.until(
        () => restoreOf(r, id)?.action_id != null,
        'the action id',
      )
      const started = Date.now()
      await r.snapshots.stop()
      assert(Date.now() - started < 1000, 'stop waited on the action')
      const first = restoreOf(r, id)!
      assert.equal(first.state, 'running')
      assert.equal(machineState(r, id), 'restoring')
      const calls = r.cloud.actionCalls.length
      await delay(20)
      assert.equal(r.cloud.actionCalls.length, calls)
      const next = r.restart()
      void next.recover()
      await r.relay.until(
        () =>
          r.relay.logs.includes(
            `Resuming restore of ${id} from ${one} (action ${first.action_id})`,
          ),
        'the resume line',
      )
      // DigitalOcean leaves the droplet off: the master powers it on.
      r.cloud.machines.get(id)!.status = 'off'
      r.cloud.release(first.action_id!)
      await restored(r, id, 'done')
      assert.equal(machineState(r, id), 'ready')
      assert(r.cloud.actionCalls.slice(calls).includes(`powerOn ${id}`))

      // A stop during the SSH wait.
      r.cloud.holdActions.clear()
      const back = silence(r, id)
      next.restore(r.lease.actor, id, { snapshot: one })
      await r.relay.until(
        () => r.cloud.restoredOf(id).length === 2,
        'the second action',
      )
      await delay(50)
      const stopping = Date.now()
      await next.stop()
      assert(Date.now() - stopping < 1000, 'stop waited on SSH')
      const second = restoreOf(r, id)!
      assert.equal(second.state, 'running')
      assert.equal(machineState(r, id), 'restoring')
      back()
      await r.restart().recover()
      await r.relay.until(
        () =>
          r.relay.logs.includes(
            `Resuming restore of ${id} from ${one} (action ${second.action_id})`,
          ),
        'the second resume line',
      )
      await restored(r, id, 'done')
      assert.equal(machineState(r, id), 'ready')
    })

    it('adopts an unsaved restore action from 60 s before the row on; fails one with none and puts the machine back', async () => {
      const r = rig()
      const id = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      const insert = (startedAt: number): number => {
        r.relay.database.db
          .prepare("UPDATE test_machines SET state='restoring' WHERE id=?")
          .run(id)
        return Number(
          r.relay.database.db
            .prepare(
              "INSERT INTO test_restores(machine,snapshot,actor,prior_state,state,started_at) VALUES(?,?,'key:x','ready','running',?)",
            )
            .run(id, one, startedAt).lastInsertRowid,
        )
      }
      const now = r.clock.now()
      for (const [label, startedAt] of [
        ['after', now],
        ['half a second before', now - 500],
      ] as const) {
        const rid = insert(now + 400)
        const actionId = r.cloud.addAction(
          id,
          'restore',
          startedAt,
          'completed',
        )
        const next = r.restart()
        await next.recover()
        await restored(r, id, 'done')
        assert.equal(restoreOf(r, id)!.id, rid, label)
        assert.equal(restoreOf(r, id)!.action_id, actionId, label)
        assert(
          r.relay.logs.includes(
            `Resuming restore of ${id} from ${one} (adopted action ${actionId})`,
          ),
          label,
        )
        assert.equal(machineState(r, id), 'ready')
        await next.stop()
      }
      // None to adopt (a snapshot action, and a restore 90 s before, are not).
      r.cloud.addAction(id, 'snapshot', now + 1000, 'completed')
      r.cloud.addAction(id, 'restore', now - 90_000, 'completed')
      insert(now + 400)
      await r.restart().recover()
      const failed = await restored(r, id, 'failed')
      assert.equal(
        failed.reason,
        'The master restarted before the action was sent',
      )
      assert(
        r.relay.logs.includes(`No action to resume for the restore of ${id}`),
      )
      await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
    })

    it('asks the droplet’s actions again past a 429 for a restore with no saved action; any other refusal fails it; its machine leaves the hold either way', async () => {
      const r = rig()
      const id = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      const insert = (): number => {
        r.relay.database.db
          .prepare("UPDATE test_machines SET state='restoring' WHERE id=?")
          .run(id)
        return Number(
          r.relay.database.db
            .prepare(
              "INSERT INTO test_restores(machine,snapshot,actor,prior_state,state,started_at) VALUES(?,?,'key:x','ready','running',?)",
            )
            .run(id, one, r.clock.now()).lastInsertRowid,
        )
      }
      const adopted = insert()
      const actionId = r.cloud.addAction(
        id,
        'restore',
        r.clock.now(),
        'completed',
      )
      r.cloud.failDropletActions = 3
      r.cloud.actionsFailure = 'rate'
      const first = r.restart()
      await first.recover()
      await r.relay.until(() => {
        r.clock.advance(5000)
        return restoreOf(r, id)?.state === 'done'
      }, 'done')
      assert.equal(restoreOf(r, id)!.id, adopted)
      assert.equal(restoreOf(r, id)!.action_id, actionId)
      assert.equal(r.cloud.failDropletActions, 0)
      assert.equal(machineState(r, id), 'ready')
      await first.stop()

      insert()
      r.cloud.failDropletActions = 1
      r.cloud.actionsFailure = 'auth'
      await r.restart().recover()
      const failed = await restored(r, id, 'failed')
      const reason = `The restore of ${id} cannot be resumed: DigitalOcean GET /droplets/${id}/actions: failed (auth)`
      assert.equal(failed.reason, reason)
      assert(r.relay.logs.includes(reason))
      await r.relay.until(() => machineState(r, id) === 'ready', 'resumed')
      assert(
        !r.relay.logs.some((line) =>
          line.startsWith('A test snapshot task failed'),
        ),
      )
    })

    it('fails an errored action and one past its hour from its start, and one whose SSH never answers; each machine is put back', async () => {
      const r = rig()
      const errored = await machine(r)
      const old = await machine(r)
      const quiet = await machine(r)
      const snaps = {
        errored: await snapshotOf(r, errored, 'e'),
        old: await snapshotOf(r, old, 'o'),
        quiet: await snapshotOf(r, quiet, 'q'),
      }
      r.cloud.holdActions.add('restore')
      for (const [mid, sid] of [
        [errored, snaps.errored],
        [old, snaps.old],
        [quiet, snaps.quiet],
      ] as const)
        r.snapshots.restore(r.lease.actor, mid, { snapshot: sid })
      await r.relay.until(
        () =>
          [errored, old, quiet].every(
            (mid) => restoreOf(r, mid)?.action_id != null,
          ),
        'the actions',
      )
      await r.snapshots.stop()
      r.cloud.release(restoreOf(r, errored)!.action_id!, 'errored')
      r.cloud.setActionStart(
        restoreOf(r, old)!.action_id!,
        r.clock.now() - 50 * 60_000,
      )
      silence(r, quiet)
      r.cloud.release(restoreOf(r, quiet)!.action_id!)
      void r.restart().recover()
      const failed = await restored(r, errored, 'failed')
      assert.match(failed.reason!, /^DigitalOcean action \d+ failed$/)
      await r.relay.until(() => machineState(r, errored) === 'ready', 'back')
      await r.relay.until(
        () =>
          r.relay.logs.some((line) =>
            line.startsWith(`Resuming restore of ${old}`),
          ) &&
          r.relay.logs.some((line) =>
            line.startsWith(`Resuming restore of ${quiet}`),
          ),
        'resumed',
      )
      await delay(50)
      r.clock.advance(9 * 60_000)
      await delay(50)
      assert.equal(restoreOf(r, old)!.state, 'running')
      r.clock.advance(60_000)
      const late = await restored(r, old, 'failed')
      assert.match(late.reason!, /did not finish$/)
      await r.relay.until(() => machineState(r, old) === 'ready', 'old back')
      r.clock.advance(5 * 60_000)
      const unreachable = await restored(r, quiet, 'failed')
      assert.equal(
        unreachable.reason,
        `Restore from ${snaps.quiet} left the machine unreachable`,
      )
      assert.equal(machineState(r, quiet), 'init-failed')
    })

    it('fails a restore whose account has no key, with the log line, and its machine leaves the hold with no power-on', async () => {
      const r = rig()
      const id = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      r.cloud.holdActions.add('restore')
      r.snapshots.restore(r.lease.actor, id, { snapshot: one })
      await r.relay.until(
        () => restoreOf(r, id)?.action_id != null,
        'the action id',
      )
      await r.snapshots.stop()
      r.relay.database.db
        .prepare("UPDATE test_machines SET account='do-gone' WHERE id=?")
        .run(id)
      const calls = r.cloud.actionCalls.length
      void r.restart().recover()
      const failed = await restored(r, id, 'failed')
      const reason = `The restore of ${id} cannot be resumed: cloud account do-gone has no key`
      assert.equal(failed.reason, reason)
      assert(r.relay.logs.includes(reason))
      await r.relay.until(
        () => machineState(r, id) === 'ready',
        'the machine resumed',
      )
      assert.deepEqual(r.cloud.actionCalls.slice(calls), [])
    })

    it('ends a running restore whose machine was already back: done in its prior state, even with an earlier restore’s reason; failed otherwise', async () => {
      const r = rig()
      const id = await machine(r)
      const quiet = await machine(r)
      const again = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      const two = await snapshotOf(r, quiet, 'two')
      const three = await snapshotOf(r, again, 'three')
      const insert = (
        machineId: string,
        snapshot: string,
        prior = 'ready',
      ): void => {
        r.relay.database.db
          .prepare(
            `INSERT INTO test_restores(machine,snapshot,actor,prior_state,state,started_at)
             VALUES(?,?,'key:x',?,'running',?)`,
          )
          .run(machineId, snapshot, prior, r.clock.now())
      }
      // The master died after `resume` wrote each machine back, before the row.
      insert(id, one)
      insert(quiet, two)
      r.relay.database.db
        .prepare(
          "UPDATE test_machines SET state='init-failed', reason=? WHERE id=?",
        )
        .run(`Restore from ${two} left the machine unreachable`, quiet)
      // A first restore from `three` left `again` unreachable (its row
      // failed in the same write); a second from `three`, from that
      // init-failed, succeeded and kept the reason.
      r.relay.database.db
        .prepare(
          "UPDATE test_machines SET state='init-failed', reason=? WHERE id=?",
        )
        .run(`Restore from ${three} left the machine unreachable`, again)
      insert(again, three, 'init-failed')
      await r.restart().recover()
      assert.equal((await restored(r, id, 'done')).reason, null)
      assert.equal(
        (await restored(r, quiet, 'failed')).reason,
        `Restore from ${two} left the machine unreachable`,
      )
      assert.equal((await restored(r, again, 'done')).reason, null)
      assert.equal(machineState(r, id), 'ready')
      assert.equal(machineState(r, quiet), 'init-failed')
      assert.equal(machineState(r, again), 'init-failed')
    })

    it('brings a held machine back when its droplet went before the action was saved: a restore and a stop snapshot', async () => {
      const r = rig()
      const restoring = await machine(r)
      const stopping = await machine(r)
      const one = await snapshotOf(r, restoring, 'one')
      const now = r.clock.now()
      const db = r.relay.database.db
      db.prepare("UPDATE test_machines SET state='restoring' WHERE id=?").run(
        restoring,
      )
      db.prepare(
        "INSERT INTO test_restores(machine,snapshot,actor,prior_state,state,started_at) VALUES(?,?,'key:x','ready','running',?)",
      ).run(restoring, one, now)
      db.prepare(
        "UPDATE test_machines SET state='snapshotting' WHERE id=?",
      ).run(stopping)
      db.prepare(
        `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,prior_state,created_at,expires_at)
         VALUES('ts-goneaaaaaa','gone',?,'key:x','digitalocean','do-test','mason-tm-m0-ts-goneaaaaaa','ubuntu','24.04','x64','fake','nyc3','stop','creating','ready',?,?)`,
      ).run(stopping, now, now + HOUR)
      for (const machineId of [restoring, stopping]) {
        silence(r, machineId)
        await r.cloud.destroy(machineId)
      }
      await r.restart().recover()
      assert.equal(
        (await restored(r, restoring, 'failed')).reason,
        'The machine was destroyed during the restore',
      )
      await settled(r, 'ts-goneaaaaaa', 'failed')
      // Out of the hold: unreachable once SSH has not answered for 15 minutes.
      await r.relay.until(() => {
        r.clock.advance(60_000)
        return (
          machineState(r, restoring) === 'init-failed' &&
          machineState(r, stopping) === 'init-failed'
        )
      }, 'both out of the hold')
      assert.equal(
        r.relay.machines.row(restoring)!.reason,
        `Restore from ${one} left the machine unreachable`,
      )
      assert.equal(
        r.relay.machines.row(stopping)!.reason,
        'The stop snapshot ts-goneaaaaaa left the machine unreachable',
      )
      assert.equal(
        restoreOf(r, restoring)!.reason,
        'The machine was destroyed during the restore',
      )
    })

    it('fails a running restore whose machine was destroyed meanwhile', async () => {
      const r = rig()
      const id = await machine(r)
      const one = await snapshotOf(r, id, 'one')
      r.cloud.holdActions.add('restore')
      r.snapshots.restore(r.lease.actor, id, { snapshot: one })
      await r.relay.until(
        () => restoreOf(r, id)?.action_id != null,
        'the action id',
      )
      await r.snapshots.stop()
      r.relay.database.db
        .prepare("UPDATE test_machines SET state='destroyed' WHERE id=?")
        .run(id)
      await r.restart().recover()
      const failed = await restored(r, id, 'failed')
      assert.equal(
        failed.reason,
        'The machine was destroyed during the restore',
      )
      assert.equal(machineState(r, id), 'destroyed')
    })
  })
})

/** A machine row, re-read. */
const machineRow = (r: Rig, id: string): MachineRow => r.relay.machines.row(id)!

/** Every audit row of test machines and snapshots, after the first `skip`. */
const allAudits = (
  r: Rig,
  skip = 0,
): Array<{ action: string; target: string; via: string }> =>
  (
    r.relay.database.db
      .prepare(
        "SELECT action,target,via FROM audit WHERE action LIKE 'testMachine.%' OR action LIKE 'testSnapshot.%' ORDER BY id",
      )
      .all() as Array<{ action: string; target: string; via: string }>
  )
    .slice(skip)
    .map((entry) => ({ ...entry }))

/** A create-from body. */
const from = (
  snapshot: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  fromSnapshot: snapshot,
  ttlMinutes: 30,
  purpose: 'e3',
  ...extra,
})

describe('Making a test machine from a snapshot', function () {
  this.timeout(60_000)

  it('makes a machine on a snapshot another key took: its platform, its own keys, the snapshot as image, no init; renews the expiry; audits create and use', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-one')
    const taken = row(r, s).expires_at
    const before = allAudits(r).length
    r.clock.advance(HOUR)
    const made = await r.relay.machines.create(r.other.actor, from('e3-one'))
    assert.equal(made.state, 'creating')
    assert.equal(made.fromSnapshot, s)
    assert.deepEqual(made.platform, {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
    })
    assert.equal(made.provider, 'digitalocean do-test')
    assert.equal(made.owner, r.other.actor.label)
    // The sliding expiry: now plus the snapshot's TTL.
    assert.equal(row(r, s).expires_at, r.clock.now() + 168 * HOUR)
    assert(row(r, s).expires_at > taken)
    await r.relay.until(
      () => machineRow(r, made.id).state === 'ready',
      `${made.id} ready`,
      20_000,
      () => `${machineRow(r, made.id).state}; ${r.relay.logs.join('; ')}`,
    )
    const madeRow = machineRow(r, made.id)
    const source = machineRow(r, a)
    assert.equal(madeRow.from_snapshot, s)
    assert.equal(
      (JSON.parse(madeRow.request) as { fromSnapshot: string }).fromSnapshot,
      s,
    )
    assert.equal(madeRow.init_script, null)
    assert.equal(madeRow.init_exit, null)
    assert.deepEqual(
      r.relay.machines.logs(r.other.actor, made.id, 0).chunks,
      [],
    )
    // Its own key pairs, in the bootstrap user data it was made with.
    assert.notEqual(madeRow.host_key, source.host_key)
    assert.notEqual(madeRow.machine_key, source.machine_key)
    const { spec, offer } = r.doTest.made[0]!
    assert.equal(spec.image, row(r, s).provider_id)
    assert.equal(offer.image, row(r, s).provider_id)
    assert.equal(spec.name, made.id)
    assert(spec.userData.includes(madeRow.host_key.split(' ')[1]!))
    assert(!spec.userData.includes(source.host_key.split(' ')[1]!))
    // The snapshot's region; the 25 GB disk floor skips the 10 GB size.
    assert.equal(madeRow.region, 'nyc3')
    assert.equal(madeRow.size, 's-50gb')
    assert.deepEqual(allAudits(r, before), [
      {
        action: 'testMachine.create',
        target: made.id,
        via: r.other.actor.label,
      },
      { action: 'testSnapshot.use', target: s, via: r.other.actor.label },
    ])
    // Its answer reads back the same.
    assert.equal(r.relay.machines.view(madeRow).fromSnapshot, s)
    assert.equal('fromSnapshot' in r.relay.machines.view(source), false)
  })

  it('runs an init script only when the request carries one', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-init')
    const made = await r.relay.machines.create(
      r.lease.actor,
      from(s, { initScript: '#!/bin/bash\necho one\necho two\necho three\n' }),
    )
    await r.relay.until(
      () => machineRow(r, made.id).state === 'ready',
      `${made.id} ready`,
      20_000,
      () =>
        `${machineRow(r, made.id).state} ${machineRow(r, made.id).reason}; ${r.relay.logs.join('; ')}`,
    )
    assert.equal(machineRow(r, made.id).init_exit, 0)
    assert.equal(
      r.relay.machines
        .logs(r.lease.actor, made.id, 0)
        .chunks.map((chunk) => chunk.data)
        .join(''),
      'one\ntwo\nthree\n',
    )
  })

  it('resolves over the snapshot’s account, its regions the catalog offers and its disk; the request’s platform must match', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-res')
    const expiry = row(r, s).expires_at
    const setRow = (sql: string, ...values: unknown[]): void => {
      r.relay.database.db
        .prepare(`UPDATE test_snapshots SET ${sql} WHERE id=?`)
        .run(...(values as string[]), s)
    }
    const resolved = async (
      extra: Record<string, unknown> = {},
    ): Promise<{ region: string; size: string; offer: PlatformOffer }> => {
      const { choose } = await r.snapshots.resolveFrom(s, {
        ...from(s),
        labels: [],
        ...extra,
      } as never)
      const resolved = choose(new Map())
      return {
        region: resolved.offer.region,
        size: resolved.size.slug,
        offer: resolved.offer,
      }
    }
    // Only the regions the catalog lists: in the snapshot's order, else the
    // regions setting's.
    setRow('regions=?', JSON.stringify(['ams3', 'sfo3', 'nyc3']))
    assert.equal((await resolved()).region, 'sfo3')
    r.setting.regions = ['nyc3']
    assert.equal((await resolved()).region, 'nyc3')
    r.setting.regions = ['sfo3']
    const there = await resolved()
    assert.equal(there.region, 'sfo3')
    assert.deepEqual(
      { ...there.offer, sizes: undefined },
      {
        os: 'ubuntu',
        version: '24.04',
        arch: 'x64',
        lts: true,
        pool: 'do-test-sfo3-s-50gb',
        image: row(r, s).provider_id,
        region: 'sfo3',
        sizes: undefined,
        capabilities: { publicIp: true, addressPair: true, snapshot: true },
        reach: 'inbound',
      },
    )
    // The disk floor is the snapshot's minimum, or the request's when higher.
    assert.equal(there.size, 's-50gb')
    assert.equal((await resolved({ minDiskGb: 100 })).size, 's-160gb')
    setRow('min_disk_gb=?', 5)
    assert.equal((await resolved()).size, 's-10gb')
    assert.equal((await resolved({ minCores: 2 })).size, 's-160gb')
    // A region without a requested capability is skipped.
    r.doTest.offers = [
      baseOffer('nyc3'),
      baseOffer('sfo3', {
        capabilities: { publicIp: true, addressPair: false, snapshot: true },
      }),
    ]
    assert.equal((await resolved({ addressPair: true })).region, 'nyc3')
    // The request's platform: matched, or each 422.
    assert.equal(
      (
        await resolved({
          os: 'ubuntu',
          version: '>=24.04 <26',
          arch: 'x64',
          lts: true,
        })
      ).region,
      'sfo3',
    )
    const refused = async (
      extra: Record<string, unknown>,
      type: new (...args: never[]) => Error,
      sentence: string,
      status?: number,
    ): Promise<void> => {
      await rejects(resolved(extra), type, sentence)
      if (status != null)
        await assert.rejects(
          resolved(extra),
          (error: MachineRefusal) => error.status === status,
        )
    }
    await refused(
      { os: 'debian', version: '>=12' },
      MachineRefusal,
      `Snapshot ${s} is ubuntu 24.04 x64, which does not satisfy debian@>=12`,
      422,
    )
    await refused(
      { os: 'ubuntu', version: '>=25' },
      MachineRefusal,
      `Snapshot ${s} is ubuntu 24.04 x64, which does not satisfy ubuntu@>=25`,
    )
    await refused(
      { os: 'ubuntu', version: '*', arch: 'arm64' },
      MachineRefusal,
      `Snapshot ${s} is ubuntu 24.04 x64, which does not satisfy ubuntu@* on arm64`,
    )
    await refused(
      { minCores: 64 },
      MachineRefusal,
      'No size has 64 cores for ubuntu 24.04 in the tester pools',
      422,
    )
    r.doTest.offers = [
      baseOffer('nyc3', {
        capabilities: { publicIp: true, addressPair: false, snapshot: true },
      }),
    ]
    await refused(
      { addressPair: true },
      MachineRefusal,
      'No region offers addressPair for ubuntu 24.04 in the tester pools',
      422,
    )
    // An LTS snapshot takes lts; a 25.04 one is refused with the (LTS) sentence.
    setRow('version=?', '25.04')
    assert.equal((await resolved()).offer.lts, undefined)
    await refused(
      { lts: true },
      MachineRefusal,
      'No platform satisfies ubuntu@25.04 (LTS) in the tester pools',
      422,
    )
    // No region of the snapshot is offered now.
    setRow('regions=?', JSON.stringify(['ams3']))
    await refused(
      {},
      MachineRefusal,
      `No tester pool of do-test is in a region of snapshot ${s}: ams3`,
      422,
    )
    // The account: no tester pool, no key, or not answering.
    r.providers.splice(0)
    await refused(
      {},
      Conflict,
      `Snapshot ${s}'s cloud account do-test has no tester pool`,
    )
    setRow('account=?', 'do-gone')
    await refused(
      {},
      Conflict,
      `Snapshot ${s}'s cloud account do-gone has no key`,
    )
    setRow('account=?', 'do-test')
    r.providers.push(r.doTest)
    r.doTest.fail = new Error('catalog down')
    await refused(
      {},
      MachineRefusal,
      'No test-machine provider answered: digitalocean do-test: catalog down',
      502,
    )
    // No refusal or resolution renews the expiry.
    assert.equal(row(r, s).expires_at, expiry)
  })

  it('with a region, resolves there when the snapshot is stored in it, and refuses one it is not in', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-region')
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=? WHERE id=?')
      .run(JSON.stringify(['ams3', 'sfo3', 'nyc3']), s)
    const resolve = async (region: string): Promise<Resolved> => {
      const { choose } = await r.snapshots.resolveFrom(s, {
        ...from(s),
        labels: [],
        region,
      } as never)
      return choose(new Map())
    }
    // sfo3 would win without a region; with one, the machine is made there.
    assert.equal((await resolve('nyc3')).offer.region, 'nyc3')
    assert.equal((await resolve('sfo3')).offer.region, 'sfo3')
    await rejects(
      resolve('fra1'),
      MachineRefusal,
      `Snapshot ${s} is in ams3, sfo3, nyc3, not fra1; copy it there with mason snapshot transfer`,
    )
    await assert.rejects(
      resolve('fra1'),
      (error: MachineRefusal) => error.status === 422,
    )
    // Stored in the region, but the catalog does not offer it there now.
    await rejects(
      resolve('ams3'),
      MachineRefusal,
      'No region ams3 offers ubuntu@24.04 in the tester pools',
    )
    // A snapshot from before regions were kept is in the region it was
    // taken in, for --region as for a copy.
    const taken = r.relay.database.db
      .prepare('SELECT region FROM test_snapshots WHERE id=?')
      .get(s) as { region: string }
    r.relay.database.db
      .prepare(
        "UPDATE test_snapshots SET regions=NULL, region='sfo3' WHERE id=?",
      )
      .run(s)
    assert.deepEqual(r.snapshots.get(s).regions, ['sfo3'])
    assert.equal((await resolve('sfo3')).offer.region, 'sfo3')
    await rejects(
      resolve('nyc3'),
      MachineRefusal,
      `Snapshot ${s} is in sfo3, not nyc3; copy it there with mason snapshot transfer`,
    )
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET region=? WHERE id=?')
      .run(taken.region, s)
    // Through create: the machine is made in the region asked.
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=? WHERE id=?')
      .run(JSON.stringify(['sfo3', 'nyc3']), s)
    const made = await r.relay.machines.create(r.lease.actor, {
      ...from(s),
      region: 'nyc3',
    })
    assert.equal(made.region, 'nyc3')
    assert.equal(made.fromSnapshot, s)
    await r.relay.until(
      () => machineRow(r, made.id).state === 'ready',
      `${made.id} ready`,
      20_000,
      () => `${machineRow(r, made.id).state}; ${r.relay.logs.join('; ')}`,
    )
    assert.equal(r.doTest.made.at(-1)!.offer.region, 'nyc3')
  })

  it('U11 makes a snapshot’s machine in the cheapest pool of its account and regions with its minimum disk', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-pools')
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=? WHERE id=?')
      .run(JSON.stringify(['nyc3']), s)
    const at = (name: string, extra: Partial<TesterPool> = {}): TesterPool =>
      cloudPool(name, { account: 'do-test', size: 's-50gb', ...extra })
    const pools = [
      at('large', { size: 's-160gb' }),
      // 10 GB is under the snapshot's 25.
      at('small-disk', { size: 's-10gb' }),
      at('fits'),
      at('elsewhere', { region: 'sfo3' }),
      at('other-account', { account: 'do-other' }),
    ]
    r.pools = pools
    const made = await r.relay.machines.create(r.lease.actor, from(s))
    assert.deepEqual([made.pool, made.region], ['fits', 'nyc3'])
    const resolve = async (
      full = new Map<string, number>(),
    ): Promise<string | undefined> =>
      (
        await r.snapshots.resolveFrom(s, { ...from(s), labels: [] } as never)
      ).choose(full).answer.pool
    assert.equal(await resolve(new Map([['fits', 1]])), 'large')
    // Full there, it passes to no other account or region.
    await rejects(
      resolve(
        new Map([
          ['fits', 1],
          ['large', 2],
        ]),
      ),
      MachineRefusal,
      'No room for this test machine: fits is at its 1-machine limit, large is at its 2-machine limit',
    )
    r.pools = [pools[1]!]
    await rejects(
      resolve(),
      MachineRefusal,
      'No size has 25 GB of disk for ubuntu 24.04 in the tester pools',
    )
    r.pools = [pools[3]!]
    await rejects(
      resolve(),
      MachineRefusal,
      `No tester pool of do-test is in a region of snapshot ${s}: nyc3`,
    )
    // Pools in its region that make the other system, or no size of it.
    const linux = r.doTest.offers
    r.pools = [{ ...pools[2]!, macos: true }]
    r.doTest.offers = [baseOffer('nyc3', { os: 'macos', version: '26' })]
    await rejects(
      resolve(),
      MachineRefusal,
      `No tester pool of do-test in nyc3 makes Linux machines, as snapshot ${s} needs`,
    )
    r.doTest.offers = linux
    r.pools = [{ ...pools[2]!, size: 'withdrawn' }]
    await rejects(
      resolve(),
      MachineRefusal,
      `No tester pool of do-test in nyc3 has a size that can make snapshot ${s} now`,
    )
  })

  it('U8.5 U8.6 with a CPU class, resolves to the class’s cheapest size, and the snapshot answers its class', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-class')
    // The snapshot names its machine's size and that size's class: the
    // rig's machine is made in size fake, which is no DigitalOcean class.
    const shown = r.snapshots.view(row(r, s))
    assert.deepEqual([shown.size, shown.cpuClass], ['fake', 'other'])
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET size=? WHERE id=?')
      .run('s-2vcpu-4gb-amd', s)
    assert.equal(r.snapshots.view(row(r, s)).cpuClass, 'premium-amd')
    const resolve = async (
      extra: Record<string, unknown>,
    ): Promise<Resolved> => {
      const { choose } = await r.snapshots.resolveFrom(s, {
        ...from(s),
        labels: [],
        ...extra,
      } as never)
      return choose(new Map())
    }
    const plain = await resolve({})
    assert.equal(plain.size.cpuClass, 'regular')
    const amd = await resolve({ cpuClass: 'premium-amd' })
    assert.deepEqual(
      [amd.size.slug, amd.answer.cpuClass],
      ['s-4vcpu-8gb-amd', 'premium-amd'],
    )
    await rejects(
      resolve({ cpuClass: 'gpu' }),
      MachineRefusal,
      'No gpu size has 25 GB of disk for ubuntu 24.04 in the tester pools',
    )
    await rejects(
      resolve({ cpuClass: 'premium-amd', minCores: 8 }),
      MachineRefusal,
      'No premium-amd size has 8 cores, 25 GB of disk for ubuntu 24.04 in the tester pools',
    )
  })

  it('refuses an unknown, deleted or unavailable snapshot and a spent budget, writing nothing and leaving the expiry alone', async () => {
    const budget = { dollars: 200 }
    const r = rig({ budget: () => budget.dollars })
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-ref')
    const expiry = row(r, s).expires_at
    const machines = (): number =>
      (
        r.relay.database.db
          .prepare('SELECT COUNT(*) AS n FROM test_machines')
          .get() as { n: number }
      ).n
    const count = machines()
    const before = allAudits(r).length
    const create = (
      snapshot: string,
      key: RigKey = r.lease,
    ): Promise<unknown> => r.relay.machines.create(key.actor, from(snapshot))
    await rejects(
      create('ts-aaaaaaaaaa'),
      NotFound,
      'No snapshot ts-aaaaaaaaaa',
    )
    await rejects(create('no-such-name'), NotFound, 'No snapshot no-such-name')
    budget.dollars = 0
    await rejects(
      create(s),
      BudgetRefusal,
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
    budget.dollars = 200
    // Being taken.
    r.cloud.holdActions.add('snapshot')
    const pending = await r.snapshots.take(r.lease.actor, a, {
      name: 'e3-held',
    })
    await rejects(
      create('e3-held'),
      Conflict,
      `Snapshot ${pending.id} is creating`,
    )
    // Failed: by id (its name holds nothing).
    await r.relay.until(
      () => row(r, pending.id).action_id != null,
      'the snapshot action posted',
    )
    r.cloud.release(row(r, pending.id).action_id!, 'errored')
    await settled(r, pending.id, 'failed')
    await rejects(
      create(pending.id),
      Conflict,
      `Snapshot ${pending.id} is failed`,
    )
    await rejects(create('e3-held'), NotFound, 'No snapshot e3-held')
    assert.equal(machines(), count)
    assert.deepEqual(allAudits(r, before), [
      {
        action: 'testSnapshot.create',
        target: pending.id,
        via: r.lease.actor.label,
      },
    ])
    assert.equal(row(r, s).expires_at, expiry)
    assert.equal(r.doTest.made.length, 0)
    // Deleted: 404 by id and by name.
    r.snapshots.delete(r.other.actor, s)
    await settled(r, s, 'deleted')
    await rejects(create(s), NotFound, `No snapshot ${s}`)
    await rejects(create('e3-ref'), NotFound, 'No snapshot e3-ref')
    // Without fromSnapshot, a request with no platform is still the 400.
    await assert.rejects(
      r.relay.machines.create(r.lease.actor, { ttlMinutes: 30, purpose: 'x' }),
      /platform is \{os/,
    )
  })

  it('checks the snapshot again inside the insert: a delete while the catalog is asked makes the create 409 with nothing written; a create first makes the delete 409', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-race')
    const count = (
      r.relay.database.db
        .prepare('SELECT COUNT(*) AS n FROM test_machines')
        .get() as { n: number }
    ).n
    const before = allAudits(r).length
    let release!: () => void
    r.doTest.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const creating = r.relay.machines.create(r.lease.actor, from('e3-race'))
    await r.relay.until(() => r.doTest.asked === 1, 'the catalog asked')
    // The delete lands first, and its provider call fails, so it stays deleting.
    r.cloud.failDeleteSnapshot = 'other'
    assert.equal(r.snapshots.delete(r.other.actor, s).state, 'deleting')
    release()
    await rejects(creating, Conflict, `Snapshot ${s} is deleting`)
    assert.equal(
      (
        r.relay.database.db
          .prepare('SELECT COUNT(*) AS n FROM test_machines')
          .get() as { n: number }
      ).n,
      count,
    )
    assert.deepEqual(allAudits(r, before), [
      { action: 'testSnapshot.delete', target: s, via: r.other.actor.label },
    ])
    assert.equal(r.doTest.made.length, 0)
    r.cloud.failDeleteSnapshot = undefined
    r.snapshots.delete(r.other.actor, s)
    await settled(r, s, 'deleted')

    // The other order: the create commits, then the delete is in use.
    r.doTest.gate = undefined
    const t = await snapshotOf(r, a, 'e3-race2')
    let made!: () => void
    r.doTest.createGate = new Promise<void>((resolve) => {
      made = resolve
    })
    const answer = await r.relay.machines.create(r.lease.actor, from(t))
    assert.equal(answer.state, 'creating')
    await rejects(
      () => r.snapshots.delete(r.other.actor, 'e3-race2'),
      Conflict,
      `Snapshot ${t} is in use by ${answer.id}`,
    )
    assert.equal(row(r, t).state, 'available')
    made()
    await r.relay.until(
      () => machineRow(r, answer.id).state === 'ready',
      `${answer.id} ready`,
    )
    // Ready, it no longer holds the snapshot.
    assert.equal(r.snapshots.delete(r.other.actor, t).state, 'deleting')
  })
})

/** A reaper over the snapshots' sources only, on the rig's clock. */
function snapshotReaper(r: Rig): Reaper {
  const reaper = new Reaper({
    now: r.clock.now,
    log: (line): void => {
      r.relay.logs.push(line)
    },
  })
  for (const source of r.snapshots.reapSources()) reaper.register(source)
  return reaper
}

/** Sets a snapshot's expiry. */
const expire = (r: Rig, id: string, at: number): void => {
  r.relay.database.db
    .prepare('UPDATE test_snapshots SET expires_at=? WHERE id=?')
    .run(at, id)
}

/** A provider snapshot nobody recorded, as DigitalOcean would list it. */
const providerSnapshot = (r: Rig, id: string, name: string): void => {
  r.cloud.snapshotList.set(id, {
    id,
    name,
    sizeGb: 1,
    createdAt: r.clock.now(),
    regions: ['nyc3'],
    minDiskGb: 25,
    from: 'elsewhere',
  })
}

/** The spend answer's line of the snapshots stored in a month, from their own source. */
const stored = async (
  r: Rig,
  month: string,
): Promise<TestMachineSpendSnapshots> => {
  const { start, end } = spendSpan(month, r.clock.now())
  const rows = await r.snapshots.spendSource().rows(start, end)
  return spendReport(rows, 'key', { month, nameOf: (owner) => owner }).snapshots
}

describe('Snapshot expiry, the reaper and spend', function () {
  this.timeout(60_000)

  it('narrows a create from a snapshot with an address pair to its regions with a free pair, holds the pair beside the snapshot’s use, and rolls the hold back when the snapshot is gone at the insert', async () => {
    let free = ['nyc3']
    const holds: string[] = []
    // The rig, once made: the stub pool below writes through its database.
    const box: { rig?: Rig } = {}
    const pending = (): number =>
      (
        box
          .rig!.relay.database.db.prepare(
            "SELECT COUNT(*) AS n FROM address_assignments WHERE state='pending'",
          )
          .get() as { n: number }
      ).n
    // The address pool as create sees it: a free pair only in `free`.
    const addresses: MachineAddresses = {
      filter: (request) =>
        request.addressPair === true
          ? {
              holds: (_provider, offer): boolean => free.includes(offer.region),
              refusal: (platform): string =>
                `No free address pair for ${platform}`,
            }
          : undefined,
      hold: (id): void => {
        holds.push(id)
        box
          .rig!.relay.database.db.prepare(
            "INSERT INTO address_assignments(name,ip,account,machine,state,claimed_by,via,created_at) VALUES(?,?,'do-test',?,'pending','key:k1','create',1)",
          )
          // A pair of its own each time: one open row per pair.
          .run(
            `pair-${holds.length}.example.com`,
            `203.0.113.${10 + holds.length}`,
            id,
          )
      },
      attach: async (): Promise<void> => await Promise.resolve(),
      detach: async (): Promise<void> => await Promise.resolve(),
      initEnv: (): undefined => undefined,
      pairOf: (): undefined => undefined,
      openPairs: () => new Map(),
    }
    const r = rig({ addresses: () => addresses })
    box.rig = r
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'e3-pair')
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=? WHERE id=?')
      .run(JSON.stringify(['sfo3', 'nyc3']), s)
    // Without a pair, the snapshot's first region the catalog lists.
    const plain = await r.snapshots.resolveFrom(s, {
      ...from(s),
      labels: [],
    } as never)
    assert.equal(plain.choose(new Map()).offer.region, 'sfo3')
    // With one, its region that has a free pair, held in the insert.
    const made = await r.relay.machines.create(
      r.lease.actor,
      from('e3-pair', { addressPair: true }),
    )
    assert.equal(machineRow(r, made.id).region, 'nyc3')
    assert.equal(machineRow(r, made.id).from_snapshot, s)
    assert.deepEqual(holds, [made.id])
    assert.equal(pending(), 1)
    // No region of the snapshot with a free pair: 422 with the pool's
    // sentence, and nothing held or written.
    free = []
    const machines = (): number =>
      (
        r.relay.database.db
          .prepare('SELECT COUNT(*) AS n FROM test_machines')
          .get() as { n: number }
      ).n
    const count = machines()
    await rejects(
      r.relay.machines.create(
        r.lease.actor,
        from('e3-pair', { addressPair: true }),
      ),
      MachineRefusal,
      /^No free address pair for ubuntu 24\.04/,
    )
    assert.equal(machines(), count)
    assert.deepEqual(holds, [made.id])
    // The snapshot deleted while the catalog is asked: the insert holds the
    // pair, then the snapshot's use throws, and the hold rolls back with
    // the machine's row.
    free = ['nyc3']
    const t = await snapshotOf(r, a, 'e3-pair2')
    let release!: () => void
    r.doTest.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const asked = r.doTest.asked
    const creating = r.relay.machines.create(
      r.lease.actor,
      from('e3-pair2', { addressPair: true }),
    )
    await r.relay.until(() => r.doTest.asked === asked + 1, 'the catalog asked')
    r.cloud.failDeleteSnapshot = 'other'
    assert.equal(r.snapshots.delete(r.other.actor, t).state, 'deleting')
    release()
    await rejects(creating, Conflict, `Snapshot ${t} is deleting`)
    assert.equal(holds.length, 2)
    assert.equal(pending(), 1)
    assert.equal(machines(), count)
    r.cloud.failDeleteSnapshot = undefined
    r.doTest.gate = undefined
  })

  it('deletes an expired available snapshot as ttl; a requested delete is request; an expired failed one is left', async () => {
    const r = rig()
    const a = await machine(r)
    const reaper = snapshotReaper(r)
    const taken = await r.snapshots.take(r.lease.actor, a, {
      name: 'e4-ttl',
      ttlHours: 1,
    })
    await settled(r, taken.id, 'available')
    const providerId = row(r, taken.id).provider_id!
    r.cloud.holdActions.add('snapshot')
    const failing = await r.snapshots.take(r.lease.actor, a, { ttlHours: 1 })
    await r.relay.until(
      () => row(r, failing.id).action_id != null,
      'the action',
    )
    r.cloud.release(row(r, failing.id).action_id!, 'errored')
    await settled(r, failing.id, 'failed')
    r.cloud.holdActions.clear()
    // Not yet: a minute before the expiry.
    r.clock.advance(HOUR - 60_000)
    await reaper.tick()
    assert.equal(row(r, taken.id).state, 'available')
    r.clock.advance(60_000)
    await reaper.tick()
    const gone = r.snapshots.get(taken.id)
    assert.equal(gone.state, 'deleted')
    assert.equal(gone.deletedVia, 'ttl')
    assert.equal('reason' in gone, false)
    assert.equal(gone.deletedAt, r.clock.now())
    assert(r.cloud.deletedSnapshots.includes(providerId))
    assert.equal(row(r, failing.id).state, 'failed')
    assert.equal(row(r, failing.id).deleted_via, null)
    // The name is free again.
    const again = await snapshotOf(r, a, 'e4-ttl', r.manage)
    assert.notEqual(again, taken.id)
    assert.equal(r.snapshots.get('e4-ttl').id, again)
    r.snapshots.delete(r.other.actor, again)
    await settled(r, again, 'deleted')
    assert.equal(r.snapshots.get(again).deletedVia, 'request')
    assert.deepEqual(
      audits(r).filter((entry) => entry.action === 'testSnapshot.delete'),
      [
        { action: 'testSnapshot.delete', target: taken.id, via: 'reaper ttl' },
        {
          action: 'testSnapshot.delete',
          target: again,
          via: r.other.actor.label,
        },
      ],
    )
  })

  it('slides the expiry: a snapshot restored from and made from an hour before it expires outlives that expiry, and goes one TTL after its last use', async () => {
    const r = rig()
    const a = await machine(r)
    const reaper = snapshotReaper(r)
    const s = (
      await r.snapshots.take(r.lease.actor, a, { name: 'slide', ttlHours: 2 })
    ).id
    await settled(r, s, 'available')
    const first = row(r, s).expires_at
    assert.equal(first, r.clock.now() + 2 * HOUR)
    // An hour before the expiry, the machine is restored from it.
    r.clock.advance(HOUR)
    r.snapshots.restore(r.lease.actor, a, { snapshot: 'slide' })
    await restored(r, a, 'done')
    assert.equal(row(r, s).expires_at, r.clock.now() + 2 * HOUR)
    // Then, an hour before that expiry, a machine is made from it.
    r.clock.advance(HOUR)
    const made = await r.relay.machines.create(r.other.actor, from(s))
    await r.relay.until(
      () => machineRow(r, made.id).state === 'ready',
      `${made.id} ready`,
    )
    const last = r.clock.now()
    assert.equal(row(r, s).expires_at, last + 2 * HOUR)
    // Past the first expiry and the restore's: it stays.
    r.clock.advance(60_000)
    assert(r.clock.now() > first)
    await reaper.tick()
    r.clock.advance(HOUR)
    await reaper.tick()
    assert.equal(row(r, s).state, 'available')
    r.clock.advance(last + 2 * HOUR - r.clock.now() - 1)
    await reaper.tick()
    assert.equal(row(r, s).state, 'available')
    r.clock.advance(1)
    await reaper.tick()
    assert.equal(row(r, s).state, 'deleted')
    assert.equal(row(r, s).deleted_via, 'ttl')
  })

  it('has no owner pass: revoking the key that took a snapshot, and disabling its account, delete nothing', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'kept')
    r.relay.database.db
      .prepare(
        "INSERT INTO accounts(id,name,email,role,created_at) VALUES(7,'Dev','dev@example.test','manager',0)",
      )
      .run()
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET creator_account=7 WHERE id=?')
      .run(s)
    r.relay.keys.revoke(localOperator, r.lease.id)
    r.relay.database.db
      .prepare('UPDATE accounts SET disabled=1 WHERE id=7')
      .run()
    const reaper = snapshotReaper(r)
    for (const source of r.relay.machines.reapSources()) reaper.register(source)
    for (let tick = 0; tick < 3; tick++) await reaper.tick()
    assert.equal(row(r, s).state, 'available')
    assert.deepEqual(r.cloud.deletedSnapshots, [])
    assert.equal(
      r.relay.database.db
        .prepare(
          "SELECT COUNT(*) AS n FROM test_snapshots WHERE deleted_via IS NOT NULL AND deleted_via NOT IN ('request','ttl')",
        )
        .get()!.n,
      0,
    )
  })

  it('retries a delete left deleting on each tick, names it in the log from the 10th failure, and ends it deleted', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'stuck')
    const reaper = snapshotReaper(r)
    r.cloud.failDeleteSnapshot = 'unavailable'
    r.snapshots.delete(r.lease.actor, s)
    await r.relay.until(() => row(r, s).delete_attempts === 1, 'one failure')
    const named = (): number =>
      r.relay.logs.filter((line) =>
        line.startsWith(
          `Snapshot ${s} (mason-tm-m0-${s}) is still not deleted`,
        ),
      ).length
    for (let attempt = 2; attempt <= 9; attempt++) {
      await reaper.tick()
      assert.equal(row(r, s).delete_attempts, attempt)
    }
    assert.equal(named(), 0)
    await reaper.tick()
    assert.equal(row(r, s).delete_attempts, 10)
    assert.equal(named(), 1)
    assert(
      r.relay.logs.includes(
        `Snapshot ${s} (mason-tm-m0-${s}) is still not deleted after 10 attempts; delete it at the provider by hand`,
      ),
    )
    await reaper.tick()
    assert.equal(named(), 2)
    assert.equal(row(r, s).state, 'deleting')
    r.cloud.failDeleteSnapshot = undefined
    await reaper.tick()
    assert.equal(row(r, s).state, 'deleted')
    assert.equal(row(r, s).deleted_via, 'request')
    // A deleted row is not retried.
    await reaper.tick()
    assert.equal(named(), 2)
  })

  it('deletes an orphan after two listings; never a creating row’s, a live one’s, a pool’s or another master’s', async () => {
    const r = rig()
    const a = await machine(r)
    const live = await snapshotOf(r, a, 'live')
    // A snapshot whose action failed, but whose disk landed later.
    r.cloud.holdActions.add('snapshot')
    const late = await r.snapshots.take(r.lease.actor, a, {})
    await r.relay.until(() => row(r, late.id).action_id != null, 'the action')
    r.cloud.release(row(r, late.id).action_id!, 'errored')
    await settled(r, late.id, 'failed')
    providerSnapshot(r, '9001', `mason-tm-m0-${late.id}`)
    // A snapshot still being taken, whose disk the provider already lists.
    const creating = await r.snapshots.take(r.lease.actor, a, {})
    await r.relay.until(
      () => row(r, creating.id).action_id != null,
      'the action',
    )
    providerSnapshot(r, '9002', `mason-tm-m0-${creating.id}`)
    providerSnapshot(r, '9003', 'mason-pool-m0-linux-1')
    providerSnapshot(r, '9004', 'mason-tm-m1-ts-aaaaaaaaaa')
    const reaper = snapshotReaper(r)
    await reaper.tick()
    assert.deepEqual(r.cloud.deletedSnapshots, [])
    // Seen in one listing only: an orphan that comes and goes is never deleted.
    providerSnapshot(r, '9005', 'mason-tm-m0-ts-bbbbbbbbbb')
    await reaper.tick()
    assert.deepEqual(r.cloud.deletedSnapshots, ['9001'])
    r.cloud.snapshotList.delete('9005')
    await reaper.tick()
    assert.deepEqual(r.cloud.deletedSnapshots, ['9001'])
    assert.equal(row(r, live).state, 'available')
    assert.equal(row(r, creating.id).state, 'creating')
    assert.equal(row(r, late.id).state, 'failed')
    assert.deepEqual(
      audits(r).filter((entry) => entry.via === 'reaper orphan'),
      [
        {
          action: 'testSnapshot.delete',
          target: `mason-tm-m0-${late.id}`,
          via: 'reaper orphan',
        },
      ],
    )
    assert(
      r.relay.logs.includes(
        `Deleted orphan snapshot mason-tm-m0-${late.id} (digitalocean do-test 9001)`,
      ),
    )
    r.cloud.release(row(r, creating.id).action_id!)
  })

  it('deletes an account’s orphan while a VM host that named a snapshot does not answer', async () => {
    const r = rig()
    const a = await machine(r)
    await snapshotOf(r, a, 'live')
    const away = await snapshotOf(r, a, 'away')
    r.relay.database.db
      .prepare(
        "UPDATE test_snapshots SET account='host:away',state='deleted' WHERE id=?",
      )
      .run(away)
    // Its disk is the host's now, not DigitalOcean's.
    r.cloud.snapshotList.delete(row(r, away).provider_id!)
    r.hosts.set('host:away', {
      snapshots: async (): Promise<never> => {
        await Promise.resolve()
        throw new ProviderError('host:away is offline', 'unavailable')
      },
    } as unknown as CloudProvider)
    providerSnapshot(r, '9001', 'mason-tm-m0-ts-orphanaaaa')
    const reaper = snapshotReaper(r)
    await reaper.tick()
    await reaper.tick()
    assert.deepEqual(r.cloud.deletedSnapshots, ['9001'])
    assert(
      !r.relay.logs.some((line) => line.includes('could not list')),
      r.relay.logs.join('\n'),
    )
  })

  it('skips a snapshot in use, and goes on past a throwing provider to the next source', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'used')
    expire(r, s, r.clock.now() - 1)
    r.relay.database.db
      .prepare(
        "UPDATE test_machines SET state='creating', from_snapshot=? WHERE id=?",
      )
      .run(s, a)
    const reaper = snapshotReaper(r)
    const later: string[] = []
    reaper.register({
      kind: 'later',
      due: () => ['x'],
      reap: async (item) => {
        later.push(item)
        await Promise.resolve()
      },
    })
    await reaper.tick()
    assert.equal(row(r, s).state, 'available')
    // Asked directly, as when a use lands between the listing and the reap.
    const ttl = r.snapshots
      .reapSources()
      .find((source) => source.kind === 'testSnapshots ttl')!
    await ttl.reap(s as never)
    assert.equal(row(r, s).state, 'available')
    r.relay.database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id=?")
      .run(a)
    // The provider throws on the listing and on the delete.
    r.cloud.snapshots = async (): Promise<never> => {
      await Promise.resolve()
      throw new ProviderError('Fake listing failure', 'unavailable')
    }
    r.cloud.failDeleteSnapshot = 'unavailable'
    await reaper.tick()
    assert.equal(row(r, s).state, 'deleting')
    assert.equal(row(r, s).delete_attempts, 1)
    assert(
      r.relay.logs.includes(
        'The reaper could not list testSnapshots orphan: Fake listing failure',
      ),
    )
    assert.deepEqual(later, ['x', 'x'])
    // An unexpired one is not due, nor is one already deleting.
    assert.deepEqual(await ttl.due(r.clock.now()), [])
  })

  it('races a create from an expired snapshot: a tick first makes the create 409 deleting; a create first is in use and renewed', async () => {
    const r = rig()
    const a = await machine(r)
    const reaper = snapshotReaper(r)
    const s = await snapshotOf(r, a, 'race')
    expire(r, s, r.clock.now() - 1)
    const count = (): number =>
      (
        r.relay.database.db
          .prepare('SELECT COUNT(*) AS n FROM test_machines')
          .get() as { n: number }
      ).n
    const before = count()
    let release!: () => void
    r.doTest.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const creating = r.relay.machines.create(r.lease.actor, from('race'))
    await r.relay.until(() => r.doTest.asked === 1, 'the catalog asked')
    // The tick lands while the create waits; its delete fails once, so the
    // snapshot is still deleting when the create commits.
    r.cloud.failDeleteSnapshot = 'unavailable'
    await reaper.tick()
    assert.equal(row(r, s).state, 'deleting')
    release()
    await rejects(creating, Conflict, `Snapshot ${s} is deleting`)
    assert.equal(count(), before)
    assert.equal(r.doTest.made.length, 0)
    r.cloud.failDeleteSnapshot = undefined
    await reaper.tick()
    assert.equal(row(r, s).state, 'deleted')
    assert.equal(row(r, s).deleted_via, 'ttl')

    // The other order: the create commits first.
    r.doTest.gate = undefined
    const t = await snapshotOf(r, a, 'race2')
    expire(r, t, r.clock.now() - 1)
    let made!: () => void
    r.doTest.createGate = new Promise<void>((resolve) => {
      made = resolve
    })
    const answer = await r.relay.machines.create(r.lease.actor, from(t))
    assert.equal(answer.state, 'creating')
    assert.equal(row(r, t).expires_at, r.clock.now() + 168 * HOUR)
    await reaper.tick()
    assert.equal(row(r, t).state, 'available')
    made()
    await r.relay.until(
      () => machineRow(r, answer.id).state === 'ready',
      `${answer.id} ready`,
    )
  })

  it('prices snapshot storage for the instance: size × $0.06 × its share of the month, from completion to deletion, split at months', async () => {
    const r = rig()
    const a = await machine(r)
    r.cloud.snapshotSizeGb = 10
    const half = await snapshotOf(r, a, 'half')
    const spans = await snapshotOf(r, a, 'spans')
    r.cloud.holdActions.add('snapshot')
    const creating = await r.snapshots.take(r.lease.actor, a, {})
    await r.relay.until(
      () => row(r, creating.id).action_id != null,
      'the action',
    )
    const set = (
      id: string,
      completed: number,
      deleted: number | null,
    ): void => {
      r.relay.database.db
        .prepare(
          'UPDATE test_snapshots SET completed_at=?, deleted_at=? WHERE id=?',
        )
        .run(completed, deleted, id)
    }
    const dec = Date.UTC(2026, 11, 1)
    const jan = Date.UTC(2027, 0, 1)
    const nov = Date.UTC(2026, 10, 1)
    // Alive the first half of December.
    set(half, dec, dec + (jan - dec) / 2)
    // Alive from mid-November on.
    set(spans, Date.UTC(2026, 10, 16), null)
    const source = r.snapshots.spendSource()
    assert.equal(source.kind, 'testSnapshots')
    const december = await source.rows(dec, jan)
    const close = (actual: number, expected: number): void =>
      assert(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`)
    assert.deepEqual(
      december.map((entry) => entry.item).sort(),
      [half, spans].sort(),
    )
    for (const entry of december) {
      assert.equal(entry.kind, 'testSnapshots')
      assert.equal(entry.owner, 'instance')
      assert.equal('project' in entry, false)
    }
    const of = (rows: SpendRow[], id: string): SpendRow =>
      rows.find((entry) => entry.item === id)!
    close(of(december, half).dollars, 10 * 0.06 * 0.5)
    close(of(december, half).hours!, 31 * 12)
    close(of(december, spans).dollars, 10 * 0.06)
    // November: half of its 30 days, for the one alive then.
    const november = await source.rows(nov, dec)
    assert.deepEqual(
      november.map((entry) => entry.item),
      [spans],
    )
    close(november[0]!.dollars, 10 * 0.06 * 0.5)
    // A creating one has no size yet, and costs nothing.
    assert(!december.some((entry) => entry.item === creating.id))
    // The line up to now: both, for 1.5 days of December's 31.
    const now = r.clock.now()
    assert.equal(now, Date.UTC(2026, 11, 2, 12))
    const line = await stored(r, '2026-12')
    assert.equal(line.count, 2)
    close(line.dollars, Math.round(2 * 10 * 0.06 * (1.5 / 31) * 1e6) / 1e6)
    assert.deepEqual(await stored(r, '2026-11'), {
      count: 1,
      dollars: 0.3,
      included: true,
    })
    assert.deepEqual(await stored(r, '2027-01'), {
      count: 0,
      dollars: 0,
      included: true,
    })
    // U8: with callers, each is its taker's, its labels and project its machine's.
    r.relay.database.db
      .prepare(
        `UPDATE test_machines SET labels='["sweep","gate"]', project='web' WHERE id=?`,
      )
      .run(a)
    const asked = await source.rows(dec, jan, { callers: true })
    assert.equal(asked.length, 2)
    for (const entry of asked)
      assert.deepEqual(
        [entry.owner, entry.labels, entry.project],
        [r.lease.actor.label, ['sweep', 'gate'], 'web'],
      )
    assert.deepEqual(
      asked.map((entry) => entry.dollars),
      december.map((entry) => entry.dollars),
    )
    // CloudSpend's total counts them beside the machines.
    const machines = (
      await r.relay.machines.spendSource().rows(dec, now)
    ).reduce((sum, entry) => sum + entry.dollars, 0)
    close(await r.spend.total(), machines + 2 * 10 * 0.06 * (1.5 / 31))
    assert(r.snapshots.storedSince(dec))
    set(half, nov, nov + HOUR)
    set(spans, nov, nov + HOUR)
    assert(!r.snapshots.storedSince(dec))
    assert(r.snapshots.storedSince(nov))
    r.cloud.release(row(r, creating.id).action_id!)
  })

  it('refuses a snapshot once snapshot storage alone has spent the budget', async () => {
    const r = rig()
    const a = await machine(r)
    const big = await snapshotOf(r, a, 'big')
    // 1 TB stored since the month began: 1.5 days of December's 31.
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET size_gb=?, completed_at=? WHERE id=?')
      .run(1000, Date.UTC(2026, 11, 1), big)
    r.budget.dollars = 2.9
    assert.equal(
      (
        await r.relay.machines
          .spendSource()
          .rows(Date.UTC(2026, 11, 1), r.clock.now())
      ).reduce((sum, entry) => sum + entry.dollars, 0),
      0,
    )
    assert((await r.spend.total()) >= 2.9)
    await rejects(
      r.snapshots.take(r.lease.actor, a, {}),
      BudgetRefusal,
      'The monthly cloud budget of $2.9 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    r.budget.dollars = 3
    const taken = await r.snapshots.take(r.lease.actor, a, {})
    await settled(r, taken.id, 'available')
  })
})

/** A snapshot's copy rows, oldest first. */
const transfers = (r: Rig, id: string): TransferRow[] =>
  r.relay.database.db
    .prepare(
      'SELECT * FROM test_snapshot_transfers WHERE snapshot=? ORDER BY id',
    )
    .all(id)
    .map((entry) => ({ ...entry })) as unknown as TransferRow[]

/** Waits until a snapshot's latest copy leaves `running`. */
async function copied(r: Rig, id: string, state: string): Promise<void> {
  await r.relay.until(
    () => transfers(r, id).at(-1)?.state === state,
    `${id} copy ${state}`,
    20_000,
    () => `${JSON.stringify(transfers(r, id))}; ${r.relay.logs.join('; ')}`,
  )
}

describe('The end of the holder session a machine was made under', function () {
  this.timeout(60_000)
  const id = (letter: string): string => `hs_${letter.repeat(26)}`

  /** A machine under a live session, and what ends the session. */
  async function held(
    r: Rig,
    letter: string,
  ): Promise<{ machine: string; end: () => Promise<string[]> }> {
    const holder = id(letter)
    const holders = holdersOf(r)
    holders.heartbeat(r.lease.actor, holder, {})
    const made = await machine(r)
    r.relay.database.db
      .prepare('UPDATE test_machines SET holder=? WHERE id=?')
      .run(holder, made)
    return {
      machine: made,
      end: async () =>
        (await holders.end(r.lease.actor, holder)).ended.machines,
    }
  }
  const made = new Map<Rig, HolderSessions>()
  const holdersOf = (r: Rig): HolderSessions => {
    const known = made.get(r)
    if (known != null) return known
    const holders = new HolderSessions({
      database: r.relay.database,
      machines: r.relay.machines,
      nodes: {
        holderNodes: (): string[] => [],
        holderNodeName: (node): string => node,
        holderReachable: (): boolean => false,
        holderBusy: (): string[] => [],
        endHolderLeases: async (): Promise<[]> => await Promise.resolve([]),
      },
      log: (line): void => {
        r.relay.logs.push(line)
      },
    })
    made.set(r, holders)
    return holders
  }
  afterEach(() => {
    for (const holders of made.values()) holders.stop()
    made.clear()
  })
  const reason = (r: Rig, machineId: string): string | null =>
    r.relay.machines.row(machineId)!.reason

  for (const mode of ['live', 'stop'] as const)
    it(`waits for a ${mode} snapshot of it: the snapshot is kept, then the machine goes`, async () => {
      const r = rig()
      const a = await held(r, 'a')
      r.cloud.holdActions.add('snapshot')
      const taken = await r.snapshots.take(r.lease.actor, a.machine, { mode })
      // Its client asks and leaves at once, as a script does.
      assert.deepEqual(await a.end(), [])
      await r.relay.until(
        () => row(r, taken.id).action_id != null,
        'the action',
      )
      const during = mode === 'live' ? 'ready' : 'snapshotting'
      await holdersOf(r).tick(r.clock.now())
      assert.equal(machineState(r, a.machine), during)
      r.cloud.release(row(r, taken.id).action_id!)
      await settled(r, taken.id, 'available')
      await r.relay.until(
        () => machineState(r, a.machine) === 'ready',
        'the machine to be let go',
      )
      await holdersOf(r).tick(r.clock.now())
      assert.equal(machineState(r, a.machine), 'destroying')
      assert.equal(reason(r, a.machine), 'holder gone')
      assert.equal(row(r, taken.id).state, 'available')
    })

  it('waits for a restore of it, and destroys its other machines at once', async () => {
    const r = rig()
    const a = await held(r, 'a')
    const other = await held(r, 'a')
    await snapshotOf(r, a.machine, 'one')
    r.cloud.holdActions.add('restore')
    r.snapshots.restore(r.lease.actor, a.machine, { snapshot: 'one' })
    assert.deepEqual(await a.end(), [other.machine])
    await r.relay.until(
      () => restoreOf(r, a.machine)?.action_id != null,
      'the action',
    )
    await holdersOf(r).tick(r.clock.now())
    assert.equal(machineState(r, a.machine), 'restoring')
    r.cloud.release(restoreOf(r, a.machine)!.action_id!)
    await restored(r, a.machine, 'done')
    await holdersOf(r).tick(r.clock.now())
    assert.equal(machineState(r, a.machine), 'destroying')
  })

  it('tears down a machine whose teardown failed, or whose master stopped before it began, at a later pass', async () => {
    const r = rig()
    const failed = await held(r, 'a')
    const stopped = await held(r, 'b')
    // The rig knows no do-test account, so this one's teardown fails.
    assert.deepEqual(await failed.end(), [failed.machine])
    // The master stops between the commit and the teardown.
    const machines = r.relay.machines
    const tearDown = machines.tearDown.bind(machines)
    machines.tearDown = (): void => undefined
    assert.deepEqual(await stopped.end(), [stopped.machine])
    machines.tearDown = tearDown
    assert.equal(machineState(r, stopped.machine), 'destroying')
    await r.relay.until(
      () => r.relay.logs.some((line) => line.includes('is gone; destroy')),
      'the failed teardown',
    )
    r.relay.database.db.exec(
      "UPDATE test_machines SET provider='fixture', account=NULL",
    )
    const reaper = new Reaper({ now: r.clock.now })
    for (const source of machines.reapSources()) reaper.register(source)
    await reaper.tick()
    for (const { machine: gone } of [failed, stopped]) {
      assert.equal(machineState(r, gone), 'destroyed')
      assert.equal(reason(r, gone), 'holder gone')
    }
  })

  it('leaves a live session’s machine, one of a session this master does not know, and one of none', async () => {
    const r = rig()
    const live = await held(r, 'a')
    const unknown = await held(r, 'b')
    r.relay.database.db.prepare('DELETE FROM holders WHERE id=?').run(id('b'))
    const none = await machine(r)
    await holdersOf(r).tick(r.clock.now())
    for (const kept of [live.machine, unknown.machine, none])
      assert.equal(machineState(r, kept), 'ready')
  })
})

describe('Copying a snapshot to another region: transfer', function () {
  this.timeout(60_000)

  it('U5.1 refuses a bad body, a spent budget first, then none or deleted, not available, already there, being copied, and a region the account lacks', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-refusals')
    for (const [body, sentence] of [
      [[], 'A transfer request is a JSON object'],
      [{ region: 'sfo3', to: 'x' }, 'A transfer request has no field to'],
      [{}, 'region is a region slug, as sfo3'],
      [{ region: 'SFO3' }, 'region is a region slug, as sfo3'],
    ] as const)
      await rejects(
        r.snapshots.transfer(r.lease.actor, s, body),
        Error,
        sentence,
      )
    // The budget is the first check: even an unknown snapshot is 409.
    r.budget.dollars = 0
    await rejects(
      r.snapshots.transfer(r.lease.actor, 'ts-aaaaaaaaaa', { region: 'sfo3' }),
      BudgetRefusal,
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
    r.budget.dollars = 200
    await rejects(
      r.snapshots.transfer(r.lease.actor, 'ts-aaaaaaaaaa', { region: 'sfo3' }),
      NotFound,
      'No snapshot ts-aaaaaaaaaa',
    )
    await rejects(
      r.snapshots.transfer(r.lease.actor, s, { region: 'nyc3' }),
      Conflict,
      `Snapshot ${s} is already in nyc3`,
    )
    await rejects(
      r.snapshots.transfer(r.lease.actor, s, { region: 'fra1' }),
      MachineRefusal,
      'do-test has no region fra1',
    )
    await assert.rejects(
      r.snapshots.transfer(r.lease.actor, s, { region: 'fra1' }),
      (error: MachineRefusal) => error.status === 422,
    )
    r.cloud.holdActions.add('transfer')
    const started = await r.snapshots.transfer(r.lease.actor, s, {
      region: 'sfo3',
    })
    assert.equal(started.transfers?.[0]?.state, 'running')
    for (const region of ['sfo3', 'ams3'])
      await rejects(
        r.snapshots.transfer(r.lease.actor, s, { region }),
        Conflict,
        `Snapshot ${s} is being copied to sfo3`,
      )
    // Not available: being taken, failed, deleted.
    const other = await snapshotOf(r, a, 'u5-other')
    r.cloud.holdActions.add('snapshot')
    const held = await r.snapshots.take(r.lease.actor, a, {})
    await r.relay.until(() => row(r, held.id).action_id != null, 'the action')
    await rejects(
      r.snapshots.transfer(r.lease.actor, held.id, { region: 'sfo3' }),
      Conflict,
      `Snapshot ${held.id} is creating`,
    )
    r.cloud.release(row(r, held.id).action_id!, 'errored')
    await settled(r, held.id, 'failed')
    await rejects(
      r.snapshots.transfer(r.lease.actor, held.id, { region: 'sfo3' }),
      Conflict,
      `Snapshot ${held.id} is failed`,
    )
    r.snapshots.delete(r.lease.actor, held.id)
    await rejects(
      r.snapshots.transfer(r.lease.actor, held.id, { region: 'sfo3' }),
      NotFound,
      `No snapshot ${held.id}`,
    )
    const taking = { id: other }
    // A key that is gone, a provider that copies nothing, a catalog that fails.
    const cloud = r.cloud
    const startTransfer = cloud.startTransfer.bind(cloud)
    Object.assign(cloud, { startTransfer: undefined })
    await rejects(
      r.snapshots.transfer(r.lease.actor, taking.id, { region: 'sfo3' }),
      Conflict,
      `Snapshot ${taking.id}'s provider copies no snapshots`,
    )
    Object.assign(cloud, {
      startTransfer,
      catalog: async (): Promise<never> => {
        throw new ProviderError('DigitalOcean GET /regions: 503', 'unavailable')
      },
    })
    await rejects(
      r.snapshots.transfer(r.lease.actor, taking.id, { region: 'sfo3' }),
      MachineRefusal,
      'Cloud account do-test did not answer: DigitalOcean GET /regions: 503',
    )
    r.relay.database.db
      .prepare("UPDATE test_snapshots SET account='gone' WHERE id=?")
      .run(taking.id)
    await rejects(
      r.snapshots.transfer(r.lease.actor, taking.id, { region: 'sfo3' }),
      Conflict,
      `Snapshot ${taking.id}'s cloud account gone has no key`,
    )
    // Nothing written for a refusal.
    assert.equal(transfers(r, taking.id).length, 0)
    assert.deepEqual(
      audits(r)
        .filter((entry) => entry.action === 'testSnapshot.transfer')
        .map((entry) => entry.target),
      [s],
    )
    r.cloud.release(transfers(r, s)[0]!.action_id!)
    await copied(r, s, 'done')
  })

  it('U5.1 refuses a copy to the region a snapshot from before regions were kept was taken in', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-old')
    r.relay.database.db
      .prepare(
        "UPDATE test_snapshots SET regions=NULL, region='nyc3' WHERE id=?",
      )
      .run(s)
    await rejects(
      r.snapshots.transfer(r.lease.actor, s, { region: 'nyc3' }),
      Conflict,
      `Snapshot ${s} is already in nyc3`,
    )
    assert.equal(transfers(r, s).length, 0)
  })

  it('U5.2 waits six hours for a copy; one past them is done when the provider lists the region, else failed; the listing shows each', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-long')
    const t = await snapshotOf(r, a, 'u5-lost')
    r.cloud.holdActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.snapshots.transfer(r.lease.actor, t, { region: 'sfo3' })
    await r.relay.until(
      () =>
        transfers(r, s)[0]?.action_id != null &&
        transfers(r, t)[0]?.action_id != null,
      'the action ids',
    )
    // Past the hour an action may run: still waited for.
    r.clock.advance(2 * HOUR)
    await delay(50)
    assert.equal(transfers(r, s)[0]!.state, 'running')
    assert.equal(transfers(r, t)[0]!.state, 'running')
    // The provider made the copy of one; its action never says so.
    const image = r.cloud.snapshotList.get(row(r, s).provider_id!)!
    image.regions = [...(image.regions ?? []), 'sfo3']
    r.clock.advance(4 * HOUR)
    await copied(r, s, 'done')
    await copied(r, t, 'failed')
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3', 'sfo3'])
    assert.match(transfers(r, t)[0]!.reason!, /did not finish$/)
    assert.deepEqual(r.snapshots.get(t).regions, ['nyc3'])
    const listed = new Map(
      r.snapshots.list().map((entry) => [entry.id, entry.transfers]),
    )
    assert.equal(listed.get(s)?.[0]?.state, 'done')
    assert.equal(listed.get(t)?.[0]?.state, 'failed')
    assert.deepEqual(listed.get(s), r.snapshots.get(s).transfers)
  })

  it('U5.2 copies a snapshot: running with its action saved, the regions grow, then done; the expiry moved and the copy audited', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-copy')
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3'])
    assert.equal('transfers' in r.snapshots.get(s), false)
    const expiresBefore = row(r, s).expires_at
    r.clock.advance(HOUR)
    r.cloud.holdActions.add('transfer')
    const started = await r.snapshots.transfer(r.lease.actor, 'u5-copy', {
      region: 'sfo3',
    })
    assert.equal(started.id, s)
    assert.deepEqual(started.regions, ['nyc3'])
    assert.deepEqual(started.transfers, [
      { region: 'sfo3', state: 'running', startedAt: r.clock.now() },
    ])
    assert.equal(started.expiresAt, r.clock.now() + 168 * HOUR)
    assert(started.expiresAt > expiresBefore)
    await r.relay.until(
      () => transfers(r, s)[0]?.action_id != null,
      'the action id',
    )
    const providerId = row(r, s).provider_id!
    assert(r.cloud.actionCalls.includes(`startTransfer ${providerId} sfo3`))
    const action = r.cloud.actions.get(transfers(r, s)[0]!.action_id!)!
    assert.deepEqual(action.body, { type: 'transfer', region: 'sfo3' })
    r.clock.advance(5000)
    r.cloud.release(action.actionId)
    await copied(r, s, 'done')
    const done = r.snapshots.get(s)
    assert.deepEqual(done.regions, ['nyc3', 'sfo3'])
    assert.deepEqual(done.transfers, [
      {
        region: 'sfo3',
        state: 'done',
        startedAt: started.transfers![0]!.startedAt,
        endedAt: transfers(r, s)[0]!.ended_at!,
      },
    ])
    assert.equal(transfers(r, s)[0]!.actor, r.lease.actor.label)
    // Newest first in the answer: a second copy of another snapshot's.
    r.cloud.holdActions.clear()
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=\'["sfo3"]\' WHERE id=?')
      .run(s)
    r.clock.advance(1000)
    await r.snapshots.transfer(r.other.actor, s, { region: 'nyc3' })
    await copied(r, s, 'done')
    assert.deepEqual(
      r.snapshots.get(s).transfers!.map((entry) => entry.region),
      ['nyc3', 'sfo3'],
    )
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3', 'sfo3'])
    assert.deepEqual(
      audits(r).filter((entry) => entry.action === 'testSnapshot.transfer'),
      [
        {
          action: 'testSnapshot.transfer',
          target: s,
          via: r.lease.actor.label,
        },
        {
          action: 'testSnapshot.transfer',
          target: s,
          via: r.other.actor.label,
        },
      ],
    )
  })

  it('U5.3 fails a copy whose action errors, or whose start the provider refuses, with the provider’s sentence; the regions stay', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-failed')
    r.cloud.errorActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await copied(r, s, 'failed')
    const failed = transfers(r, s)[0]!
    assert.equal(
      failed.reason,
      `DigitalOcean action ${failed.action_id} failed`,
    )
    assert.equal(failed.ended_at, r.clock.now())
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3'])
    assert.deepEqual(r.snapshots.get(s).transfers![0], {
      region: 'sfo3',
      state: 'failed',
      reason: failed.reason,
      startedAt: failed.started_at,
      endedAt: failed.ended_at,
    })
    r.cloud.errorActions.clear()
    r.cloud.failStart = 'rate'
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await copied(r, s, 'failed')
    assert.equal(transfers(r, s)[1]!.reason, 'Fake rate')
    assert.equal(transfers(r, s)[1]!.action_id, null)
    r.cloud.failStart = undefined
    // The snapshot gone from the listing after the copy completed.
    r.cloud.holdActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.relay.until(
      () => transfers(r, s)[2]?.action_id != null,
      'the action id',
    )
    const name = row(r, s).provider_name
    const image = row(r, s).provider_id!
    r.cloud.release(transfers(r, s)[2]!.action_id!)
    r.cloud.snapshotList.delete(image)
    await copied(r, s, 'failed')
    assert.equal(
      transfers(r, s)[2]!.reason,
      `Snapshot ${name} is missing after its copy to sfo3 completed`,
    )
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3'])
  })

  it('U5.4 asks the listing again past a 429 or a 5xx after the action, and ends the copy done', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-listing')
    r.cloud.failListings = 2
    r.cloud.failPolls = 1
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.relay.until(() => {
      r.clock.advance(5000)
      return transfers(r, s)[0]?.state !== 'running'
    }, 'settled')
    assert.equal(transfers(r, s)[0]!.state, 'done', transfers(r, s)[0]!.reason!)
    assert.equal(r.cloud.failListings, 0)
    assert.equal(r.cloud.missedPolls, 1)
    assert.deepEqual(r.snapshots.get(s).regions, ['nyc3', 'sfo3'])
  })

  it('U5.5 after a restart, resumes a copy with its action, fails one without, and fails one whose account lost its key', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-resume')
    const t = await snapshotOf(r, a, 'u5-unsent')
    const k = await snapshotOf(r, a, 'u5-keyless')
    r.cloud.holdActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.relay.until(
      () => transfers(r, s)[0]?.action_id != null,
      'the action id',
    )
    await r.snapshots.stop()
    // The master died between the row and the post: no action id.
    const insert = r.relay.database.db.prepare(
      "INSERT INTO test_snapshot_transfers(snapshot,region,actor,state,started_at) VALUES(?,'sfo3','key:x','running',?)",
    )
    insert.run(t, r.clock.now())
    insert.run(k, r.clock.now())
    r.relay.database.db
      .prepare("UPDATE test_snapshots SET account='gone' WHERE id=?")
      .run(k)
    assert.equal(transfers(r, s)[0]!.state, 'running')
    const next = r.restart()
    void next.recover()
    const actionId = transfers(r, s)[0]!.action_id!
    await r.relay.until(
      () =>
        r.relay.logs.includes(
          `Resuming the copy of ${s} to sfo3 (action ${actionId})`,
        ),
      'the resume line',
    )
    await copied(r, t, 'failed')
    assert.equal(
      transfers(r, t)[0]!.reason,
      'The master restarted before the action was sent',
    )
    assert(
      r.relay.logs.includes(`No action to resume for the copy of ${t} to sfo3`),
    )
    await copied(r, k, 'failed')
    assert.equal(
      transfers(r, k)[0]!.reason,
      `The copy of ${k} to sfo3 cannot be resumed: cloud account gone has no key`,
    )
    r.cloud.release(actionId)
    await copied(r, s, 'done')
    assert.deepEqual(next.get(s).regions, ['nyc3', 'sfo3'])
    // A resumed action that errors fails the copy.
    await next.transfer(r.lease.actor, t, { region: 'sfo3' })
    await r.relay.until(
      () => transfers(r, t)[1]?.action_id != null,
      'the second action id',
    )
    await next.stop()
    const again = r.restart()
    void again.recover()
    await r.relay.until(
      () =>
        r.relay.logs.some((line) =>
          line.startsWith(`Resuming the copy of ${t}`),
        ),
      'the second resume line',
    )
    r.cloud.release(transfers(r, t)[1]!.action_id!, 'errored')
    await copied(r, t, 'failed')
    assert.match(
      transfers(r, t)[1]!.reason!,
      /^DigitalOcean action \d+ failed$/,
    )
  })

  it('U5.5b after a restart, leaves a sent copy whose account has no key running, and resumes it once the key is back', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-stranded')
    r.cloud.holdActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.relay.until(
      () => transfers(r, s)[0]?.action_id != null,
      'the action id',
    )
    await r.snapshots.stop()
    const setAccount = (account: string): void => {
      r.relay.database.db
        .prepare('UPDATE test_snapshots SET account=? WHERE id=?')
        .run(account, s)
    }
    setAccount('gone')
    const next = r.restart()
    const reaper = new Reaper({
      now: r.clock.now,
      log: (line): void => {
        r.relay.logs.push(line)
      },
    })
    for (const source of next.reapSources()) reaper.register(source)
    void next.recover()
    const reason = `The copy of ${s} to sfo3 cannot be resumed: cloud account gone has no key`
    await r.relay.until(() => r.relay.logs.includes(reason), 'the no-key line')
    assert.equal(transfers(r, s)[0]!.state, 'running')
    // Still running, it holds the snapshot from delete.
    assert.throws(() => next.delete(r.lease.actor, s), Conflict)
    // Without the key, a reaper tick leaves it.
    await reaper.tick()
    assert.equal(transfers(r, s)[0]!.state, 'running')
    const actionId = transfers(r, s)[0]!.action_id!
    setAccount('do-test')
    await reaper.tick()
    await r.relay.until(
      () =>
        r.relay.logs.includes(
          `Resuming the copy of ${s} to sfo3 (action ${actionId})`,
        ),
      'the resume line',
    )
    r.cloud.release(actionId)
    await copied(r, s, 'done')
    assert.deepEqual(next.get(s).regions, ['nyc3', 'sfo3'])
  })

  it('U5.6 holds a snapshot being copied from delete and the TTL reaper until the copy ends', async () => {
    const r = rig()
    const a = await machine(r)
    const reaper = snapshotReaper(r)
    const s = await snapshotOf(r, a, 'u5-held')
    r.cloud.holdActions.add('transfer')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await r.relay.until(
      () => transfers(r, s)[0]?.action_id != null,
      'the action id',
    )
    assert.throws(
      () => r.snapshots.delete(r.lease.actor, s),
      (error: Error) =>
        error instanceof Conflict &&
        error.message === `Snapshot ${s} is being copied to sfo3`,
    )
    // Past its expiry, the reaper leaves it while the copy runs.
    expire(r, s, r.clock.now() - 1)
    await reaper.tick()
    assert.equal(row(r, s).state, 'available')
    r.cloud.release(transfers(r, s)[0]!.action_id!)
    await copied(r, s, 'done')
    await reaper.tick()
    await settled(r, s, 'deleted')
    assert.equal(row(r, s).deleted_via, 'ttl')
  })

  it('U5.7 bills each done copy as storage of its own from its end; the line counts the snapshot once', async () => {
    const r = rig()
    const a = await machine(r)
    r.cloud.snapshotSizeGb = 10
    const s = await snapshotOf(r, a, 'u5-spend')
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await copied(r, s, 'done')
    // A failed copy costs nothing.
    r.cloud.errorActions.add('transfer')
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET regions=\'["nyc3"]\' WHERE id=?')
      .run(s)
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await copied(r, s, 'failed')
    const dec = Date.UTC(2026, 11, 1)
    const jan = Date.UTC(2027, 0, 1)
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET completed_at=? WHERE id=?')
      .run(dec, s)
    // The copy was done a quarter of the way into December.
    r.relay.database.db
      .prepare(
        "UPDATE test_snapshot_transfers SET ended_at=? WHERE snapshot=? AND state='done'",
      )
      .run(dec + (jan - dec) / 4, s)
    const rows = await r.snapshots.spendSource().rows(dec, jan)
    const close = (actual: number, expected: number): void =>
      assert(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`)
    assert.deepEqual(
      rows.map((entry) => entry.item),
      [s, `${s}@sfo3`],
    )
    close(rows[0]!.dollars, 10 * 0.06)
    close(rows[1]!.dollars, 10 * 0.06 * 0.75)
    // U15: the copy is its snapshot's account's too.
    const { account } = row(r, s)
    assert.notEqual(account, null)
    for (const entry of rows)
      assert.deepEqual(
        [entry.account, entry.category],
        [account, 'testMachines'],
      )
    assert.equal(rows[1]!.owner, 'instance')
    assert.equal(rows[1]!.kind, 'testSnapshots')
    // U8: with callers, the copy too is its taker's, under the machine's labels.
    r.relay.database.db
      .prepare(`UPDATE test_machines SET labels='["sweep"]' WHERE id=?`)
      .run(a)
    assert.deepEqual(
      (await r.snapshots.spendSource().rows(dec, jan, { callers: true })).map(
        ({ item, owner, labels, project }) => [item, owner, labels, project],
      ),
      [s, `${s}@sfo3`].map((item) => [
        item,
        r.lease.actor.label,
        ['sweep'],
        undefined,
      ]),
    )
    // Deleted mid-December: both end there.
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET deleted_at=? WHERE id=?')
      .run(dec + (jan - dec) / 2, s)
    const ended = await r.snapshots.spendSource().rows(dec, jan)
    close(ended[0]!.dollars, 10 * 0.06 * 0.5)
    close(ended[1]!.dollars, 10 * 0.06 * 0.25)
    // Up to now, 1.5 days in: the snapshot's 36 hours and the copy's 24.
    r.relay.database.db
      .prepare('UPDATE test_snapshots SET deleted_at=NULL WHERE id=?')
      .run(s)
    const now = r.clock.now()
    r.relay.database.db
      .prepare(
        "UPDATE test_snapshot_transfers SET ended_at=? WHERE snapshot=? AND state='done'",
      )
      .run(dec + HOUR * 12, s)
    const line = await stored(r, '2026-12')
    assert.equal(line.count, 1)
    const hours = (now - dec) / HOUR
    close(
      line.dollars,
      Math.round(((10 * 0.06 * (2 * hours - 12)) / (31 * 24)) * 1e6) / 1e6,
    )
  })

  it('U5.10 makes a machine from the snapshot in the region it was copied to', async () => {
    const r = rig()
    const a = await machine(r)
    const s = await snapshotOf(r, a, 'u5-made')
    await rejects(
      r.snapshots.resolveFrom(s, {
        ...from(s),
        labels: [],
        region: 'sfo3',
      } as never),
      MachineRefusal,
      `Snapshot ${s} is in nyc3, not sfo3; copy it there with mason snapshot transfer`,
    )
    await r.snapshots.transfer(r.lease.actor, s, { region: 'sfo3' })
    await copied(r, s, 'done')
    const made = await r.relay.machines.create(r.lease.actor, {
      ...from(s),
      region: 'sfo3',
    })
    assert.equal(made.region, 'sfo3')
    assert.equal(made.fromSnapshot, s)
    await r.relay.until(
      () => machineRow(r, made.id).state === 'ready',
      `${made.id} ready`,
      20_000,
      () => `${machineRow(r, made.id).state}; ${r.relay.logs.join('; ')}`,
    )
    assert.equal(r.doTest.made.at(-1)!.offer.region, 'sfo3')
  })
})
