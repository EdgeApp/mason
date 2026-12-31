import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  asLoadPoint,
  type TestMachineMonitor,
} from '../shared/api/testMachines.js'
import { LoadHistory } from './loadHistory.js'

const MINUTE = 60_000

/** An hour of readings on a clock of the test's. */
class Bench {
  now = 1_000_000_000
  readonly history = new LoadHistory(() => this.now)
  add(
    fields: Partial<TestMachineMonitor> = {},
    { key = 'granite', age = 0 } = {},
  ): void {
    this.history.add(key, {
      at: this.now - age,
      cpuPeakPercent: 100,
      load: [1, 2, 3],
      memoryUsedBytes: 1,
      memoryTotalBytes: 4,
      diskUsedBytes: 1,
      diskTotalBytes: 2,
      ...fields,
    })
  }
  points(): unknown[] {
    return this.history.points('granite')
  }
  ages(): number[] {
    return this.history.points('granite').map(([age]) => age)
  }
}

describe('U1 The last hour of a machine’s load', () => {
  it('answers ages in whole seconds and figures to one decimal, oldest first, null for one not read', () => {
    const bench = new Bench()
    assert.deepEqual(bench.points(), [])
    bench.add()
    bench.now += 2 * MINUTE
    bench.add({
      cpuPercent: 12.345,
      memoryUsedBytes: 2,
      memoryTotalBytes: 3,
      receivedKbps: 0,
      sentKbps: 1700.06,
    })
    bench.now += 1_499
    const points = bench.history.points('granite')
    assert.deepEqual(points, [
      [121, null, 25, null, null],
      [1, 12.3, 66.7, 0, 1700.1],
    ])
    // They reach a page as they are.
    assert.deepEqual(
      (JSON.parse(JSON.stringify(points)) as unknown[]).map(asLoadPoint),
      points,
    )
  })

  it('keeps 30 readings at most, and answers none over an hour old', () => {
    const bench = new Bench()
    for (let n = 0; n < 40; n++) {
      bench.now += MINUTE
      bench.add()
    }
    assert.deepEqual(
      bench.ages(),
      Array.from({ length: 30 }, (_, n) => (29 - n) * 60),
    )
    bench.now += 31 * MINUTE
    assert.equal(bench.ages().length, 30)
    assert.equal(bench.ages()[0], 3600)
    bench.now += 1
    assert.equal(bench.ages().length, 29)
    bench.now += 60 * MINUTE
    assert.deepEqual(bench.ages(), [])
  })

  it('puts a reading less than a minute from the last in its place, and drops an older one', () => {
    const bench = new Bench()
    bench.add({ cpuPercent: 1 })
    bench.now += 2 * MINUTE
    bench.add({ cpuPercent: 2 })
    // The same again on a new link, dated a moment later by its delay.
    bench.now += 5_000
    bench.add({ cpuPercent: 3 }, { age: 4_000 })
    assert.deepEqual(bench.points(), [
      [125, 1, 25, null, null],
      [4, 3, 25, null, null],
    ])
    bench.add({ cpuPercent: 4 }, { age: 4_001 })
    assert.equal(bench.points().length, 2)
    assert.deepEqual(bench.points()[1], [4, 3, 25, null, null])
    // A minute on, it is one of its own.
    bench.now += 56_000
    bench.add({ cpuPercent: 5 })
    assert.deepEqual(bench.ages(), [181, 60, 0])
  })

  it('goes on after the master’s clock went back', () => {
    const bench = new Bench()
    bench.add()
    bench.now += 30 * MINUTE
    bench.add()
    bench.now -= 20 * MINUTE
    assert.deepEqual(bench.ages(), [600, 0])
    bench.add()
    assert.deepEqual(bench.ages(), [600, 0])
    bench.now += 2 * MINUTE
    bench.add()
    assert.deepEqual(bench.ages(), [720, 120, 0])
  })

  it('counts no memory of a machine that has none, and never over all of it', () => {
    const bench = new Bench()
    bench.add({ memoryUsedBytes: 0, memoryTotalBytes: 0 })
    bench.now += 2 * MINUTE
    bench.add({ memoryUsedBytes: 5 })
    assert.deepEqual(bench.points(), [
      [120, null, 0, null, null],
      [0, null, 100, null, null],
    ])
  })

  it('keeps machines apart, and forgets one alone', () => {
    const bench = new Bench()
    bench.add()
    bench.add({}, { key: 'basalt' })
    bench.history.delete('granite')
    assert.deepEqual(bench.points(), [])
    assert.equal(bench.history.points('basalt').length, 1)
  })
})
