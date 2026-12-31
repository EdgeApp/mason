import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { after, before, beforeEach, describe, it } from 'mocha'
import {
  FakePushService,
  type FakeBrowser,
  type FakePushAnswer,
} from '../../test/fakePushService.js'
import { PushRig } from '../../test/pushRig.js'
import { localOperator } from '../roles.js'
import type { PushNotice } from './sender.js'
import { EndpointGone, shortId, subscriptionId } from './subscriptions.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const START = Date.UTC(2026, 11, 2, 12)

const notice = (
  occasion: string,
  more: Partial<PushNotice> = {},
): PushNotice => ({
  notice: 'cloudBudget',
  occasion,
  passes: [],
  title: 'Mason cloud budget',
  body: `The ${occasion} text`,
  path: '/cloud',
  permission: 'settings.read',
  expiresAt: Date.UTC(2027, 0, 1),
  ...more,
})

describe('Sending pop-ups', () => {
  const service = new FakePushService()
  before(async () => await service.start())
  after(async () => await service.close())
  beforeEach(() => {
    service.requests.length = 0
    service.pushes.length = 0
    service.problems.length = 0
    service.answer = (): FakePushAnswer => 201
  })
  const until = async (check: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 5_000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  /** A rig with one manager's browser. */
  const one = async (
    options = {},
  ): Promise<{ r: PushRig; id: number; browser: FakeBrowser }> => {
    const r = new PushRig(service, START, options)
    const id = await r.person('mia')
    return { r, id, browser: r.turnOn(id) }
  }

  it('U15 sends each browser of a manager or an administrator one encrypted message, and nobody else’s', async () => {
    const { r, browser } = await one()
    const second = r.turnOn(await r.person('root', 'admin'))
    const none = r.turnOn(await r.person('dev', 'developer'))
    r.sender.offer(notice('2026-12:80', { passes: ['2026-12:50'] }))
    // Nothing is sent in the caller's turn.
    assert.equal(service.requests.length, 0)
    await r.settled()
    for (const to of [browser, second]) {
      const mine = service.pushes.filter((push) => push.browser === to)
      assert.equal(mine.length, 1)
      assert.deepEqual(mine[0]!.message, {
        title: 'Mason cloud budget',
        body: 'The 2026-12:80 text',
        path: '/cloud',
        tag: 'cloudBudget',
      })
      const { headers } = mine[0]!
      assert.equal(headers.ttl, String(28 * 24 * 60 * 60))
      assert.equal(headers.topic, 'masonCloudBudget')
      assert.equal(headers.urgency, 'normal')
      assert.match(
        headers.authorization!,
        new RegExp(`k=${r.subscriptions.key().publicKey}$`),
      )
      assert.deepEqual(r.deliveries(to), [
        '2026-12:50 passed',
        '2026-12:80 sent',
      ])
    }
    // One token per push service.
    assert.equal(
      new Set(service.pushes.map((push) => push.headers.authorization)).size,
      1,
    )
    assert.deepEqual(r.deliveries(none), [])
    assert.deepEqual(service.problems, [])
    // Offered again, and again after a restart, it goes to nobody.
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    await r.sender.stop()
    r.boot()
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    assert.equal(service.requests.length, 2)
    // No text is kept once it is sent.
    assert.equal(
      r.database.db
        .prepare(
          'SELECT COUNT(*) n FROM push_deliveries WHERE message IS NOT NULL',
        )
        .get()!.n,
      0,
    )
  })

  it('U15 asks for the seconds left in the month, and makes a new token before the old one ends', async () => {
    const { r, id } = await one()
    r.sender.offer(notice('2026-12:80', { expiresAt: START + 90 * MINUTE }))
    await r.settled()
    assert.equal(service.pushes[0]!.headers.ttl, '5400')
    const tokens = (): number =>
      new Set(service.pushes.map((push) => push.headers.authorization)).size
    for (const [hours, count] of [
      [10, 1],
      [2, 2],
    ] as const) {
      r.turnOn(id)
      r.clock.advance(hours * HOUR)
      r.sender.offer(notice('2026-12:80'))
      await r.settled()
      assert.equal(tokens(), count, `after ${hours} hours more`)
    }
    assert.deepEqual(service.problems, [])
  })

  it('U15 a browser its push service no longer knows is removed, with what is due to it; the others stay', async () => {
    for (const status of [404, 410]) {
      const { r, id, browser } = await one()
      const other = r.turnOn(id)
      service.answer = (to): FakePushAnswer => (to === browser ? status : 201)
      r.sender.offer(notice('2026-12:80'))
      await r.settled()
      assert.deepEqual(
        r.database.db
          .prepare('SELECT id FROM push_subscriptions')
          .all()
          .map((row) => row.id),
        [subscriptionId(other.endpoint)],
      )
      assert.deepEqual(r.deliveries(browser), ['2026-12:80 gone'])
      assert.deepEqual(r.deliveries(other), ['2026-12:80 sent'])
      // The dead address does not come back.
      assert.throws(() => r.turnOn(id, browser), EndpointGone)
      const audit = r.database.db
        .prepare("SELECT target,via FROM audit WHERE action='push.off'")
        .all()
        .map((row) => `${row.target} by ${row.via}`)
      assert.deepEqual(audit, [
        `${id} ${shortId(subscriptionId(browser.endpoint))} by master`,
      ])
    }
  })

  it('U15 tries again after 1, 5, 15 and 60 minutes, then hourly, and gives up 24 hours after the first try', async () => {
    for (const answer of [429, 503] as const) {
      service.requests.length = 0
      const { r, browser } = await one()
      service.answer = (): FakePushAnswer => answer
      // The master was off for two days before the first try.
      r.sender.offer(notice('2026-12:80'))
      r.clock.time += 2 * DAY
      await r.settled()
      const first = r.clock.now()
      const at = [0]
      while (r.deliveries(browser)[0] === '2026-12:80 due') {
        const [wait] = r.clock.pending()
        await r.advance(wait!)
        if (service.requests.length > at.length)
          at.push((r.clock.now() - first) / MINUTE)
      }
      assert.deepEqual(
        at,
        [0, 1, 6, 21, ...Array.from({ length: 23 }, (_, i) => 81 + i * 60)],
        String(answer),
      )
      assert.deepEqual(r.deliveries(browser), ['2026-12:80 failed'])
      await r.advance(2 * DAY)
      assert.equal(service.requests.length, at.length)
      // One line for all of them, that names no endpoint.
      assert.deepEqual(r.logs, [
        `The push service ${new URL(service.origin).host} answered ${answer}: Mason tries again (browser ${shortId(subscriptionId(browser.endpoint))})`,
      ])
    }
  })

  it('U15 waits as long as Retry-After says, from 1 minute to 6 hours, and never past the month', async () => {
    for (const [after, wait] of [
      ['5', MINUTE],
      ['600', 10 * MINUTE],
      ['999999', 6 * HOUR],
      [new Date(START + 2 * HOUR).toUTCString(), 2 * HOUR],
      ['soon', MINUTE],
    ] as const) {
      const { r, browser } = await one()
      service.answer = (): FakePushAnswer => ({
        status: 503,
        headers: { 'retry-after': after },
      })
      r.sender.offer(notice('2026-12:80'))
      await r.settled()
      assert.equal(
        r.database.db.prepare('SELECT due_at FROM push_deliveries').get()!
          .due_at,
        START + wait,
        after,
      )
      service.answer = (): FakePushAnswer => 201
      const before = service.requests.length
      await r.advance(wait - 1)
      assert.equal(service.requests.length, before, after)
      await r.advance(1)
      assert.deepEqual(r.deliveries(browser), ['2026-12:80 sent'], after)
    }
    const { r, browser } = await one()
    service.answer = (): FakePushAnswer => 503
    r.sender.offer(notice('2026-12:80', { expiresAt: START + MINUTE }))
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 failed'])
  })

  it('U15 a message whose month, or whose day of tries, ended while the master was off is not sent', async () => {
    const { r, browser } = await one()
    service.answer = (): FakePushAnswer => 503
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    await r.sender.stop()
    r.clock.time += DAY
    r.boot()
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 failed'])
    await r.sender.stop()
    r.sender.offer(notice('2026-12:95'))
    r.clock.time = Date.UTC(2027, 0, 1)
    r.boot()
    await r.settled()
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:80 failed',
      '2026-12:95 failed',
    ])
    assert.equal(service.requests.length, 1)
  })

  it('U15 a push service that cannot be reached is tried again', async () => {
    const { r, id } = await one()
    r.options.services = [service.origin, 'https://127.0.0.1:1']
    const away = service.subscribe()
    away.endpoint = 'https://127.0.0.1:1/send/secret-path'
    r.turnOn(id, away)
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    assert.deepEqual(r.deliveries(away), ['2026-12:80 due'])
    assert.deepEqual(r.clock.pending(), [MINUTE])
    assert.match(
      r.logs.join('\n'),
      /^The push service 127\.0\.0\.1:1 cannot be reached \(\w+\): Mason tries again \(browser [0-9a-f]{8}\)$/,
    )
  })

  it('U15 a request that got no answer is not sent again: it may have arrived', async () => {
    const { r, browser } = await one({ timeouts: { answer: 200 } })
    service.answer = (): FakePushAnswer => 'hold'
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 unknown'])
    service.answer = (): FakePushAnswer => 201
    await r.advance(2 * DAY)
    assert.equal(service.requests.length, 1)
    assert.match(r.logs[0]!, /gave no answer \(TimeoutError\)/)
  })

  it('U15 any other answer ends the message, is logged once per service and status, and leaves the subscription', async () => {
    const { r, id, browser } = await one()
    const other = r.turnOn(id)
    const answers: FakePushAnswer[] = [
      { status: 302, headers: { location: `${service.origin}/elsewhere` } },
      400,
      401,
      403,
      413,
    ]
    for (const [i, answer] of answers.entries()) {
      service.answer = (): FakePushAnswer => answer
      r.sender.offer(notice(`2026-12:${i + 1}`))
      await r.settled()
      const state = `2026-12:${i + 1} failed`
      assert.equal(r.deliveries(browser).at(-1), state)
      assert.equal(r.deliveries(other).at(-1), state)
    }
    await r.advance(2 * DAY)
    assert.equal(service.requests.length, 2 * answers.length)
    assert(service.requests.every(({ path }) => path !== '/elsewhere'))
    assert.deepEqual(
      r.logs.map((line) => /refused a pop-up with (\d+)/.exec(line)?.[1]),
      ['302', '400', '401', '403', '413'],
    )
    for (const secret of [browser.endpoint, new URL(browser.endpoint).pathname])
      assert(!r.logs.join('\n').includes(secret))
    assert.equal(
      r.database.db.prepare('SELECT COUNT(*) n FROM push_subscriptions').get()!
        .n,
      2,
    )
  })

  it('U15 an address that is not public is sent nothing and tried again for a day; one no longer known is over', async () => {
    const named = `https://push.test:${new URL(service.origin).port}`
    const { r, id, browser } = await one({
      services: [service.origin, named],
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    })
    const inside = service.subscribe()
    inside.endpoint = `${named}/send/x`
    r.turnOn(id, inside)
    r.options.services = [named]
    service.connections = 0
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    // Another network's answer: the next lookup may give the real address.
    assert.deepEqual(r.deliveries(inside), ['2026-12:80 due'])
    assert.deepEqual(r.clock.pending(), [MINUTE])
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 failed'])
    assert.match(
      r.logs.join('\n'),
      /cannot be reached \(push\.test has an address that is not public\): Mason tries again/,
    )
    // Each try checks the address again, and none is opened.
    await r.advance(2 * DAY)
    assert.deepEqual(r.deliveries(inside), ['2026-12:80 failed'])
    assert.equal(service.connections, 0)
    assert.match(r.logs.join('\n'), /does not know this browser's push service/)
  })

  it('U15 what was being sent when the master stopped short becomes unknown at the start, and is not sent; what was due is', async () => {
    const { r, id, browser } = await one()
    const other = r.turnOn(id)
    r.sender.offer(notice('2026-12:80'))
    // The master dies between the claim and the answer.
    await r.sender.stop()
    r.database.db
      .prepare(
        "UPDATE push_deliveries SET state='sending',due_at=NULL,attempts=1 WHERE subscription=?",
      )
      .run(subscriptionId(browser.endpoint))
    r.boot()
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 unknown'])
    assert.deepEqual(r.deliveries(other), ['2026-12:80 sent'])
    assert.deepEqual(service.texts(browser), [])
    assert.equal(service.texts(other).length, 1)
  })

  it('U15 a right lost between queueing and sending sends nothing', async () => {
    const loses: Record<string, (r: PushRig, id: number) => unknown> = {
      role: (r, id) =>
        r.database.db
          .prepare("UPDATE accounts SET role='developer' WHERE id=?")
          .run(id),
      disabled: (r, id) =>
        r.database.db
          .prepare('UPDATE accounts SET disabled=1 WHERE id=?')
          .run(id),
      removed: (r, id) =>
        r.database.db
          .prepare('UPDATE accounts SET removed_at=1 WHERE id=?')
          .run(id),
      subscription: (r) =>
        r.database.db.prepare('DELETE FROM push_subscriptions').run(),
      people: async (r, id) =>
        await r.people.update(localOperator, id, { role: 'developer' }),
    }
    for (const [name, lose] of Object.entries(loses)) {
      const { r, id, browser } = await one()
      service.answer = (): FakePushAnswer => 503
      r.sender.offer(notice('2026-12:80'))
      await r.settled()
      assert.deepEqual(r.deliveries(browser), ['2026-12:80 due'], name)
      const before = service.requests.length
      service.answer = (): FakePushAnswer => 201
      await lose(r, id)
      await r.advance(HOUR)
      assert.equal(service.requests.length, before, name)
      assert.deepEqual(r.deliveries(browser), [], name)
    }
  })

  it('U15 sends at most 4 at once', async () => {
    const { r, id } = await one()
    for (let i = 0; i < 8; i++) r.turnOn(id)
    const held: ServerResponse[] = []
    service.answer = (): FakePushAnswer => (res) => void held.push(res)
    r.sender.offer(notice('2026-12:80'))
    const states = (state: string): number =>
      Number(
        r.database.db
          .prepare('SELECT COUNT(*) n FROM push_deliveries WHERE state=?')
          .get(state)!.n,
      )
    await until(() => held.length === 4, '4 requests')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(service.requests.length, 4)
    assert.deepEqual([states('sending'), states('due')], [4, 5])
    // One that ends lets the next one go.
    held.shift()!.writeHead(201).end()
    await until(() => service.requests.length === 5, 'the fifth')
    assert.equal(states('sending'), 4)
    service.answer = (): FakePushAnswer => 201
    for (const res of held) res.writeHead(201).end()
    await r.settled()
    assert.equal(states('sent'), 9)
  })

  it('U15 a stop gives a request under way a moment, then ends it as unknown, and sends nothing after', async () => {
    const { r, id, browser } = await one({ timeouts: { stop: 100 } })
    service.answer = (): FakePushAnswer => 'hold'
    r.sender.offer(notice('2026-12:80'))
    await until(() => service.pushes.length === 1, 'the request')
    const from = Date.now()
    await r.sender.stop()
    const took = Date.now() - from
    assert(took >= 90 && took < 3_000, `${took} ms`)
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 unknown'])
    r.turnOn(id)
    r.sender.offer(notice('2026-12:80'))
    r.clock.advance(DAY)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(service.requests.length, 1)
    // The stop is no failure of the push service.
    assert.deepEqual(r.logs, [])
    // One that is answered in that moment is sent.
    r.boot()
    let held: ServerResponse | undefined
    service.answer = (): FakePushAnswer => (res) => {
      held = res
    }
    await until(() => held != null, 'the second browser’s request')
    const stopping = r.sender.stop()
    held!.writeHead(201).end()
    await stopping
    assert.equal(
      r.database.db
        .prepare("SELECT COUNT(*) n FROM push_deliveries WHERE state='sent'")
        .get()!.n,
      1,
    )
  })

  it('U15 a newer notice takes the place of one still due, also of one being tried', async () => {
    const { r, browser } = await one()
    service.answer = (): FakePushAnswer => 503
    r.sender.offer(notice('2026-12:80'))
    await r.settled()
    service.answer = (): FakePushAnswer => 201
    r.sender.offer(notice('2026-12:95', { passes: ['2026-12:80'] }))
    await r.settled()
    assert.deepEqual(r.deliveries(browser), [
      '2026-12:80 passed',
      '2026-12:95 sent',
    ])
    for (const [change, left] of [
      [
        (): void =>
          r.sender.offer(notice('2027-01:80', { passes: ['2027-01:50'] })),
        ['2027-01:50 passed', '2027-01:80 sent'],
      ],
      [(): void => r.sender.withdraw('cloudBudget'), []],
      [(): void => r.sender.offer(notice('2027-01:50')), ['2027-01:50 sent']],
    ] as const) {
      r.database.db.exec('DELETE FROM push_deliveries')
      const held: ServerResponse[] = []
      service.answer = (): FakePushAnswer => (res) => void held.push(res)
      r.sender.offer(notice(left.length === 1 ? '2027-01:80' : '2027-01:50'))
      await until(() => held.length === 1, 'the request')
      service.answer = (): FakePushAnswer => 201
      change()
      held[0]!.writeHead(503).end()
      await r.settled()
      assert.deepEqual(r.deliveries(browser), left)
    }
    // Withdrawn while due, it is gone too.
    service.answer = (): FakePushAnswer => 503
    r.sender.offer(notice('2027-02:80'))
    await r.settled()
    r.sender.withdraw('cloudBudget')
    assert.deepEqual(r.deliveries(browser), ['2027-01:50 sent'])
  })

  it('U15 a retry before the first check after a start keeps its place', async () => {
    const { r, browser } = await one()
    r.sender.offer(notice('2026-12:80'))
    await r.sender.stop()
    service.answer = (): FakePushAnswer => 503
    r.boot()
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 due'])
    assert.deepEqual(r.clock.pending(), [MINUTE])
  })

  it('U15 a database that fails is logged once and tried again a minute later; a result it cannot keep is never sent twice', async () => {
    const { r, browser } = await one()
    const { db } = r.database
    db.exec(
      "CREATE TRIGGER broken BEFORE UPDATE ON push_deliveries WHEN new.state='sending' BEGIN SELECT RAISE(ABORT,'disk'); END",
    )
    r.sender.offer(notice('2026-12:80'))
    const turn = async (): Promise<void> => {
      for (let i = 0; i < 5; i++)
        await new Promise((resolve) => setImmediate(resolve))
    }
    await turn()
    r.clock.advance(MINUTE)
    await turn()
    assert.deepEqual(r.logs, ['Pop-ups cannot be sent: disk'])
    assert.equal(service.requests.length, 0)
    db.exec('DROP TRIGGER broken')
    db.exec(
      "CREATE TRIGGER broken BEFORE UPDATE ON push_deliveries WHEN new.state='sent' BEGIN SELECT RAISE(ABORT,'disk'); END",
    )
    r.clock.advance(MINUTE)
    await until(() => r.logs.length === 2, 'the second line')
    assert.equal(r.logs[1], "A pop-up's result could not be kept: disk")
    r.clock.advance(DAY)
    await turn()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 sending'])
    await r.sender.stop()
    db.exec('DROP TRIGGER broken')
    r.boot()
    await r.settled()
    assert.deepEqual(r.deliveries(browser), ['2026-12:80 unknown'])
    assert.equal(service.requests.length, 1)
  })
})
