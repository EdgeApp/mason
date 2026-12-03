import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'mocha'
import {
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
