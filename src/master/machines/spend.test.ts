import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'mocha'
import {
  BudgetRefusal,
  CloudSpend,
  hoursWithin,
  monthEnd,
  monthOf,
  monthStart,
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
        return [{ kind: 'pools', owner: 'pool a', dollars: 2.5 }]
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
          { kind: 'testMachines', owner: 'key:k1', dollars: 1, hours: 2 },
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
        await Promise.resolve([{ kind: 'pools', owner: 'x', dollars: 2 }]),
    })
    assert.equal(await whole.total(), 2)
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
          await Promise.resolve([{ kind, owner: kind, dollars }]),
      })
    return spend
  }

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

  it('U3.2 refuses past the budget with 409 and the sentence, allows $0 under it, and answers 503 naming a source it cannot read', async () => {
    const clock = { now }
    const spend = fixed(clock, [{ kind: 'pools', dollars: 19 }])
    await assert.rejects(
      spend.checkBudget(20, 'testMachines', 1.5),
      (error) => {
        assert(error instanceof BudgetRefusal)
        assert.equal(error.status, 409)
        assert.equal(error.message, 'The monthly cloud budget of $20 is spent')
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
