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

  it('totals every source, awaiting one that answers later, and counts a failing one as none', async () => {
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
      rows: async (start, end) => {
        spans.push([start, end])
        await delay(10)
        return [{ kind: 'pools', owner: 'pool a', dollars: 2.5 }]
      },
    })
    spend.register({
      kind: 'broken',
      rows: async () => await Promise.reject(new Error('no prices')),
    })
    spend.register({
      kind: 'testMachines',
      rows: async () =>
        await Promise.resolve([
          { kind: 'testMachines', owner: 'key:k1', dollars: 1, hours: 2 },
        ]),
    })
    assert.equal(await spend.total(), 3.5)
    assert.equal(await spend.totalOf('testMachines'), 1)
    assert.deepEqual(spans[0], [Date.UTC(2026, 11, 1), now])
    assert.deepEqual(
      lines[0],
      'Cloud spend of broken could not be read: no prices',
    )
    assert.deepEqual(
      (await spend.rows(0, 1)).map((row) => row.kind),
      ['pools', 'testMachines'],
    )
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
