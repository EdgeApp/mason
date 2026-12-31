import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'mocha'
import {
  BudgetRefusal,
  budgetSpent,
  CloudSpend,
  hoursWithin,
  monthEnd,
  monthOf,
  monthStart,
  spendByAccount,
  type ChargedRow,
  type SpendRow,
} from './spend.js'

describe('Cloud spend', () => {
  const now = Date.UTC(2026, 11, 15, 6)

  it('totals every source, awaiting one that answers later; a failing one is none in the rows and refuses the total', async () => {
    const lines: string[] = []
    const spend = new CloudSpend({
      now: (): number => now,
      log: (line): void => {
        lines.push(line)
      },
    })
    const spans: Array<[number, number]> = []
    spend.register({
      kind: 'pools',
      spends: () => false,
      rows: async (start, end) => {
        spans.push([start, end])
        await delay(10)
        return [
          {
            kind: 'pools',
            account: 'do',
            category: 'buildPools',
            owner: 'pool a',
            dollars: 2.5,
          },
        ]
      },
    })
    spend.register({
      kind: 'broken',
      spends: () => false,
      rows: async () => await Promise.reject(new Error('no prices')),
    })
    spend.register({
      kind: 'testMachines',
      spends: () => false,
      rows: async () =>
        await Promise.resolve([
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars: 1,
            hours: 2,
          },
        ]),
    })
    await assert.rejects(
      spend.total(),
      /^Error: The cloud spend of broken \(no prices\) could not be read$/,
    )
    assert.deepEqual(spans[0], [Date.UTC(2026, 11, 1), now])
    assert.deepEqual(lines, [])
    assert.deepEqual(
      (await spend.month()).map((row) => [row.kind, row.dollars]),
      [
        ['pools', 2.5],
        ['testMachines', 1],
      ],
    )
    assert.deepEqual(spans[1], [Date.UTC(2026, 11, 1), now])
    assert.deepEqual(lines, [
      'Cloud spend of broken could not be read: no prices',
    ])
    assert.deepEqual(
      (await spend.rows(0, 1)).map((row) => row.kind),
      ['pools', 'testMachines'],
    )
    const whole = new CloudSpend({ now: (): number => now })
    whole.register({
      kind: 'pools',
      spends: () => true,
      rows: async () =>
        await Promise.resolve([
          {
            kind: 'pools',
            account: 'do',
            category: 'buildPools',
            owner: 'x',
            dollars: 2,
          },
        ]),
    })
    assert.equal(await whole.total(), 2)
  })

  it('U8 reports the charges with their callers and the kinds it could not read, from one read of each; the budget asks for no caller', async () => {
    const lines: string[] = []
    const spend = new CloudSpend({
      now: (): number => now,
      log: (line): void => {
        lines.push(line)
      },
    })
    const asked: unknown[] = []
    let down = true
    spend.register({
      kind: 'testMachines',
      spends: () => true,
      rows: async (_start, _end, options) => {
        asked.push(options)
        return await Promise.resolve([
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines' as const,
            owner: 'key:k1',
            dollars: 1,
          },
        ])
      },
    })
    spend.register({
      kind: 'pools',
      spends: () => true,
      rows: async () =>
        down
          ? await Promise.reject(new Error('no prices'))
          : await Promise.resolve([]),
    })
    const { rows, unread } = await spend.report(0, now)
    assert.deepEqual(
      rows.map((row) => row.owner),
      ['key:k1'],
    )
    assert.deepEqual(unread, ['pools'])
    assert.deepEqual(lines, [
      'Cloud spend of pools could not be read: no prices',
    ])
    assert.deepEqual(asked, [{ callers: true }])
    down = false
    assert.deepEqual((await spend.report(0, now)).unread, [])
    asked.length = 0
    await spend.spent()
    await spend.until(now)
    await spend.month()
    ;(await spend.checkBudget(100, 'testMachines', 0)).release()
    assert.deepEqual(asked, [undefined, undefined, undefined, undefined])
  })

  it('says whether any source spends this month, a source that cannot say counting as one that does', () => {
    const spend = new CloudSpend({ now: (): number => now })
    assert.equal(spend.spends(), false)
    const starts: number[] = []
    const answer = { spends: false, throws: false }
    spend.register({
      kind: 'pools',
      spends: (start) => {
        starts.push(start)
        return false
      },
      rows: async () => await Promise.resolve([]),
    })
    spend.register({
      kind: 'testMachines',
      spends: () => {
        if (answer.throws) throw new Error('no table')
        return answer.spends
      },
      rows: async () => await Promise.resolve([]),
    })
    assert.equal(spend.spends(), false)
    assert.deepEqual(starts, [Date.UTC(2026, 11, 1)])
    answer.spends = true
    assert.equal(spend.spends(), true)
    answer.spends = false
    answer.throws = true
    assert.equal(spend.spends(), true)
  })

  /** A spend over fixed rows, on a clock the test moves. */
  const fixed = (
    clock: { now: number },
    rows: Array<{ kind: string; dollars: number }>,
  ): CloudSpend => {
    const spend = new CloudSpend({ now: (): number => clock.now })
    for (const { kind, dollars } of rows)
      spend.register({
        kind,
        spends: () => true,
        rows: async () =>
          await Promise.resolve([
            {
              kind,
              owner: kind,
              account: 'do',
              category: 'testMachines',
              dollars,
            },
          ]),
      })
    return spend
  }

  it('U15 splits the charges by account and category, largest first, leaving out reservations and charges of nothing', () => {
    const asked: string[] = []
    const nameOf = (owner: string): string => {
      asked.push(owner)
      return `<${owner}>`
    }
    const pool = (item: string, dollars: number): SpendRow => ({
      kind: 'pools',
      owner: `pool ${item}`,
      item,
      account: 'do',
      category: 'buildPools',
      dollars,
    })
    const vm = (owner: string, dollars: number, account = 'do'): SpendRow => ({
      kind: 'testMachines',
      owner,
      item: 'tm-a',
      account,
      category: 'testMachines',
      dollars,
    })
    const split = spendByAccount(
      [
        vm('key:a', 1),
        pool('small', 1),
        pool('large', 2),
        pool('small', 0.5),
        vm('key:a', 0.25),
        {
          kind: 'testSnapshots',
          owner: 'instance',
          item: 'ts-a@sfo3',
          account: 'do',
          category: 'testMachines',
          dollars: 0.125,
        },
        vm('key:a', 0, 'host:fp'),
        {
          kind: 'deviceFarm',
          owner: 'key:a',
          account: 'aws',
          category: 'deviceFarm',
          dollars: 3,
        },
        { kind: 'pending', owner: 'testMachines', dollars: 9 },
      ],
      nameOf,
    )
    assert.deepEqual(split, {
      do: {
        total: 4.875,
        categories: {
          buildPools: {
            dollars: 3.5,
            items: [
              { name: 'large', dollars: 2 },
              { name: 'small', dollars: 1.5 },
            ],
          },
          testMachines: {
            dollars: 1.375,
            items: [
              { name: '<key:a>', dollars: 1.25 },
              { name: 'VM snapshots', dollars: 0.125 },
            ],
          },
        },
      },
      aws: {
        total: 3,
        categories: {
          deviceFarm: {
            dollars: 3,
            items: [{ name: 'Phone sessions', dollars: 3 }],
          },
        },
      },
    })
    assert.deepEqual(Object.keys(split.do!.categories), [
      'buildPools',
      'testMachines',
    ])
    assert.deepEqual(asked, ['key:a'])
    // Twenty owners: the eight listed are the only ones named.
    asked.length = 0
    const many = spendByAccount(
      Array.from({ length: 20 }, (_, index) => vm(`key:${index}`, 1)),
      nameOf,
    ).do!.categories.testMachines!
    assert.equal(many.items.length, 8)
    assert.deepEqual(many.more, { count: 12, dollars: 12 })
    assert.equal(asked.length, 8)
    assert.deepEqual(spendByAccount([], nameOf), {})
  })

  it('U3.1 adds live reservations to the total and lists them as pending, until released or past their two minutes; $0 reserves nothing', async () => {
    const clock = { now }
    const spend = fixed(clock, [
      { kind: 'pools', dollars: 10 },
      { kind: 'testMachines', dollars: 5 },
      { kind: 'testStorage', dollars: 1 },
      { kind: 'deviceFarm', dollars: 2 },
    ])
    assert.equal(await spend.total(), 18)
    const held = spend.reserve('testMachines', 3)
    assert.equal(await spend.total(), 21)
    assert.deepEqual(
      (await spend.month()).filter((row) => row.kind === 'pending'),
      [{ kind: 'pending', owner: 'testMachines', dollars: 3 }],
    )
    held.release()
    held.release()
    assert.equal(await spend.total(), 18)
    spend.reserve('testMachines', 3)
    clock.now += 119_999
    assert.equal(await spend.total(), 21)
    clock.now += 1
    assert.equal(await spend.total(), 18)
    assert.deepEqual(
      (await spend.month()).filter((row) => row.kind === 'pending'),
      [],
    )
    // A $0 check, and a $0 or negative hold, list nothing.
    const none = await spend.checkBudget(100, 'testStorage', 0)
    none.release()
    spend.reserve('testSnapshots', 0).release()
    spend.reserve('testSnapshots', -1)
    assert.deepEqual(
      (await spend.month()).filter((row) => row.kind === 'pending'),
      [],
    )
    assert.equal(await spend.total(), 18)
  })

  it('U2 reads the charged sum and the total with reservations at once, and a month up to a day without them', async () => {
    const clock = { now }
    const spend = new CloudSpend({ now: (): number => clock.now })
    const spans: Array<[number, number]> = []
    const broken: { error?: Error } = {}
    const row = (dollars: number): ChargedRow => ({
      kind: 'pools',
      owner: 'pool a',
      account: 'do',
      category: 'buildPools',
      dollars,
    })
    spend.register({
      kind: 'pools',
      spends: () => true,
      rows: async (start, end) => {
        spans.push([start, end])
        return await Promise.resolve([row(10), row(2)])
      },
    })
    spend.register({
      kind: 'testMachines',
      spends: () => true,
      rows: async () => {
        if (broken.error != null) throw broken.error
        return await Promise.resolve([row(3)])
      },
    })
    spend.reserve('testMachines', 4)
    assert.deepEqual(await spend.spent(), { total: 19, charged: 15 })
    assert.equal(await spend.until(Date.UTC(2026, 11, 11)), 15)
    assert.deepEqual(spans, [
      [Date.UTC(2026, 11, 1), now],
      [Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 11)],
    ])
    broken.error = new Error('no prices')
    for (const read of [spend.spent(), spend.until(Date.UTC(2026, 11, 11))])
      await assert.rejects(
        read,
        /^Error: The cloud spend of testMachines \(no prices\) could not be read$/,
      )
  })

  it('U4 a spent budget’s sentence names the next month’s first day and who can raise it; at $0 no reset helps', () => {
    const raise =
      'an administrator can raise it in Settings, under Cloud budget'
    const last = Date.UTC(2026, 11, 31, 23, 59, 59, 999)
    for (const [at, reset] of [
      [now, '2027-01-01'],
      [last, '2027-01-01'],
      [last + 1, '2027-02-01'],
      [Date.UTC(2027, 1, 28, 12), '2027-03-01'],
    ] as const)
      assert.equal(
        budgetSpent(1000, at),
        `The monthly cloud budget of $1000 is spent. It resets on ${reset} at 00:00 UTC; ${raise}`,
      )
    assert.equal(
      budgetSpent(0, now),
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
  })

  it('U3.2 refuses past the budget with 409 and the sentence, allows $0 under it, and answers 503 naming a source it cannot read', async () => {
    const clock = { now }
    const spend = fixed(clock, [{ kind: 'pools', dollars: 19 }])
    await assert.rejects(
      spend.checkBudget(20, 'testMachines', 1.5),
      (error) => {
        assert(error instanceof BudgetRefusal)
        assert.equal(error.status, 409)
        assert.equal(
          error.message,
          'The monthly cloud budget of $20 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
        )
        return true
      },
    )
    await spend.checkBudget(20, 'testMachines', 0)
    const held = await spend.checkBudget(20, 'testMachines', 1)
    assert.equal(await spend.total(), 20)
    // Exactly at the budget is spent.
    await assert.rejects(
      spend.checkBudget(20, 'testSnapshots', 0),
      (error) => error instanceof BudgetRefusal && error.status === 409,
    )
    held.release()
    spend.register({
      kind: 'broken',
      spends: () => true,
      rows: async () => await Promise.reject(new Error('the meter is down')),
    })
    await assert.rejects(spend.checkBudget(20, 'testStorage', 0), (error) => {
      assert(error instanceof BudgetRefusal)
      assert.equal(error.status, 503)
      assert.equal(
        error.message,
        'The monthly cloud budget cannot be checked: The cloud spend of broken (the meter is down) could not be read',
      )
      return true
    })
  })

  it('U3.3 checks one at a time: of two concurrent $1 checks under $1.01, one reserves and one is refused', async () => {
    const clock = { now }
    const spend = new CloudSpend({ now: (): number => clock.now })
    let reads = 0
    spend.register({
      kind: 'slow',
      spends: () => true,
      rows: async () => {
        reads++
        await delay(10)
        return []
      },
    })
    const results = await Promise.allSettled([
      spend.checkBudget(1.01, 'testMachines', 1),
      spend.checkBudget(1.01, 'testMachines', 1),
    ])
    assert.equal(reads, 2)
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      1,
    )
    const refused = results.find((result) => result.status === 'rejected')
    assert(refused?.reason instanceof BudgetRefusal)
    assert.equal(refused.reason.status, 409)
    assert.equal(await spend.total(), 1)
    // A refused check does not stop the next one.
    assert.equal((await spend.checkBudget(5, 'testMachines', 1)) != null, true)
  })

  it('splits time at the month', () => {
    assert.equal(monthStart(now), Date.UTC(2026, 11, 1))
    assert.equal(monthEnd(now), Date.UTC(2027, 0, 1))
    assert.equal(monthOf(now), '2026-12')
    const start = monthStart(now)
    assert.equal(
      hoursWithin(start - 3_600_000, start + 7_200_000, start, now),
      2,
    )
    assert.equal(
      hoursWithin(start - 7_200_000, start - 3_600_000, start, now),
      0,
    )
  })
})
