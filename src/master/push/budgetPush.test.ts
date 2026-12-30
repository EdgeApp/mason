import assert from 'node:assert/strict'
import type { StatementSync } from 'node:sqlite'
import { after, before, beforeEach, describe, it } from 'mocha'
import {
  FakePushService,
  type FakePushAnswer,
} from '../../test/fakePushService.js'
import { PushRig } from '../../test/pushRig.js'
import { Pools, type PoolsOptions } from '../cloud/pools.js'
import { CloudSpend } from '../machines/spend.js'
import { BudgetPush } from './budgetPush.js'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** Real pools whose spend is one figure, and the budget's pop-ups after each pass, as the master wires them. */
class Rig extends PushRig {
  budget = 100
  dollars = 0
  broken: Error | undefined
  pools!: Pools
  budgetPush!: BudgetPush

  constructor(service: FakePushService, start = Date.UTC(2026, 11, 5)) {
    super(service, start)
    this.start()
  }
  /** The parts that a restart makes anew. */
  start(): void {
    const spend = new CloudSpend({ now: (): number => this.clock.now() })
    spend.register({
      kind: 'testMachines',
      spends: () => true,
      rows: async () => {
        await Promise.resolve()
        if (this.broken != null) throw this.broken
        return [
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars: this.dollars,
          },
        ]
      },
    })
    this.pools = new Pools({
      master: this.database,
      registry: {},
      setting: () => ({ monthlyBudget: this.budget, pools: [] }),
      accountKey: () => undefined,
      busy: () => false,
      masterId: 'abc',
      spend,
      log: () => undefined,
      afterPass: () => this.budgetPush.check(),
    } as unknown as PoolsOptions)
    this.budgetPush = new BudgetPush({
      standing: (): ReturnType<Pools['budgetStanding']> =>
        this.pools.budgetStanding(),
      turnedOn: (): number => this.subscriptions.turnedOn,
      sender: this.sender,
      log: (line): void => void this.logs.push(line),
    })
  }
  async restart(): Promise<void> {
    await this.sender.stop()
    this.boot()
    this.start()
  }
  /** One pass with that much spent, and everything it had sent. */
  async pass(dollars = this.dollars): Promise<void> {
    this.dollars = dollars
    await this.pools.tick()
    await this.settled()
  }
}

describe('The cloud budget’s pop-ups', () => {
  const service = new FakePushService()
  before(async () => await service.start())
  after(async () => await service.close())
  beforeEach(() => {
    service.requests.length = 0
    service.pushes.length = 0
    service.problems.length = 0
    service.answer = (): FakePushAnswer => 201
  })
  const levels = (texts: string[]): string[] =>
    texts.map((text) => /past \d+%|is spent(?=\. )/.exec(text)?.[0] ?? text)

  it('U16 sends 50%, 80%, 95% and the spent budget once each, in the notice’s own words, through restarts', async () => {
    const r = new Rig(service)
    const id = await r.person('mia')
    const browser = r.turnOn(id)
    const said: string[] = []
    await r.pass(49)
    assert.equal(service.requests.length, 0)
    for (const dollars of [50, 80, 95, 100]) {
      await r.pass(dollars)
      said.push(r.pools.notice()!)
      assert.deepEqual(service.texts(browser), said)
      await r.pass(dollars + 1)
      await r.restart()
      await r.pass()
      await r.pass()
      assert.deepEqual(service.texts(browser), said)
    }
    assert.deepEqual(levels(said), [
      'past 50%',
      'past 80%',
      'past 95%',
      'is spent',
    ])
    assert.deepEqual(
      new Set(
        service.pushes.map(({ message }) =>
          JSON.stringify({ ...message, body: '' }),
        ),
      ),
      new Set([
        JSON.stringify({
          title: 'Mason cloud budget',
          body: '',
          path: '/cloud',
          tag: 'cloudBudget',
        }),
      ]),
    )
    // The next month starts over.
    r.clock.time = Date.UTC(2027, 0, 3)
    await r.pass(10)
    assert.equal(service.texts(browser).length, 4)
    await r.pass(85)
    assert.match(service.texts(browser)[4]!, /past 80%/)
    assert.deepEqual(r.deliveries(browser).slice(-2), [
      '2027-01:50 passed',
      '2027-01:80 sent',
    ])
  })

  it('U16 a month that jumps from 40% to 96% sends one', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    await r.pass(40)
    await r.pass(96)
    assert.deepEqual(levels(service.texts(browser)), ['past 95%'])
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:50 passed',
      '2026-12:80 passed',
      '2026-12:95 sent',
    ])
  })

  it('U16 a $0 budget sends its one in each month', async () => {
    const r = new Rig(service)
    r.budget = 0
    const browser = r.turnOn(await r.person('mia'))
    await r.pass()
    await r.pass()
    r.clock.time = Date.UTC(2027, 0, 1)
    await r.pass()
    await r.pass()
    assert.deepEqual(
      r.deliveries(browser).filter((row) => /sent/.test(row)),
      ['2026-12:100 sent', '2027-01:100 sent'],
    )
    assert.equal(service.requests.length, 2)
  })

  it('U16 a raised budget repeats nothing: not a threshold reached again, not one that a higher had passed; a higher one not sent yet still is', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    await r.pass(80)
    r.budget = 1000
    await r.pass()
    await r.pass(800)
    assert.equal(service.requests.length, 1)
    // 96% to 87%.
    await r.pass(960)
    r.budget = 1100
    await r.pass()
    assert.equal(r.pools.budgetLevel(), 80)
    assert.deepEqual(levels(service.texts(browser)), ['past 80%', 'past 95%'])
    await r.pass(1100)
    assert.equal(levels(service.texts(browser))[2], 'is spent')
    assert.equal(service.requests.length, 3)
  })

  it('U16 a raise drops what is still due for a threshold no longer reached, which is sent when spend reaches it again', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    service.answer = (): FakePushAnswer => 503
    await r.pass(80)
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:50 passed',
      '2026-12:80 due',
    ])
    r.budget = 1000
    await r.pass()
    assert.deepEqual(r.deliveries(browser), ['2026-12:50 passed'])
    service.answer = (): FakePushAnswer => 201
    await r.advance(DAY)
    assert.equal(service.requests.length, 1)
    await r.pass(810)
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:50 passed',
      '2026-12:80 sent',
    ])
  })

  it('U16 while the spend cannot be read nothing is sent, and nothing due is dropped', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    service.answer = (): FakePushAnswer => 503
    await r.pass(80)
    r.broken = new Error('the meter is down')
    await r.pass(100)
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:50 passed',
      '2026-12:80 due',
    ])
    assert.equal(service.requests.length, 1)
    r.broken = undefined
    service.answer = (): FakePushAnswer => 201
    await r.pass(80)
    await r.advance(MINUTE)
    assert.deepEqual(levels(service.texts(browser)), ['past 80%', 'past 80%'])
  })

  it('U16 a browser turned on while a warning stands gets that one at the next pass, once', async () => {
    const r = new Rig(service)
    const id = await r.person('mia')
    const first = r.turnOn(id)
    await r.pass(85)
    const late = r.turnOn(id)
    await r.pass()
    // Its renewal is no new browser.
    r.clock.advance(2 * DAY)
    r.turnOn(id, late)
    await r.pass()
    assert.equal(service.texts(first).length, 1)
    assert.deepEqual(levels(service.texts(late)), ['past 80%'])
  })

  it('U16 a pass in which nothing changed runs no statement for the pop-ups', async () => {
    const r = new Rig(service)
    r.turnOn(await r.person('mia'))
    for (const dollars of [10, 85]) {
      await r.pass(dollars)
      const { db } = r.database
      const prepare = db.prepare.bind(db)
      const run: string[] = []
      db.prepare = (sql: string): StatementSync => {
        run.push(sql)
        return prepare(sql)
      }
      await r.pools.tick()
      await r.pools.tick()
      db.prepare = prepare
      assert.deepEqual(
        run.filter((sql) => /push_/.test(sql)),
        [],
      )
    }
  })

  it('U16 a push service that is down or hangs holds up no pass and leaves its result alone', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    for (const [answer, dollars, level, requests] of [
      ['hold', 85, 80, 1],
      [503, 96, 95, 2],
    ] as const) {
      service.answer = (): FakePushAnswer => answer
      r.dollars = dollars
      const from = Date.now()
      await r.pools.tick()
      const deadline = from + 5_000
      while (service.requests.length < requests && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5))
      assert.equal(service.requests.length, requests)
      // The held request is still under way.
      await r.pools.tick()
      const took = Date.now() - from
      assert(took < 2_000, `${took} ms`)
      assert.equal(r.pools.budgetLevel(), level)
      assert.equal(r.pools.budgetReason(), undefined)
    }
    // Once the 503 is in.
    while (r.clock.pending().length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(r.deliveries(browser).slice(1), [
      '2026-12:80 sending',
      '2026-12:95 due',
    ])
    service.dropHeld()
    await r.settled()
  })

  it('U16 a check that fails is logged once, leaves the pass as it was, and is tried at the next', async () => {
    const r = new Rig(service)
    const browser = r.turnOn(await r.person('mia'))
    const { sender } = r
    const offer = sender.offer.bind(sender)
    sender.offer = (): void => {
      throw new Error('the disk is full')
    }
    await r.pass(85)
    await r.pass()
    assert.equal(r.pools.budgetLevel(), 80)
    assert.deepEqual(r.logs, [
      "The cloud budget's pop-ups could not be queued: the disk is full",
    ])
    sender.offer = offer
    await r.pass()
    assert.equal(service.texts(browser).length, 1)
  })
})
