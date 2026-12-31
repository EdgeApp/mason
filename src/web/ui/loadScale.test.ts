import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import type { LoadPoint } from '../../shared/api/testMachines.js'
import {
  bandwidthTop,
  linePath,
  nearest,
  pointsOf,
  pushed,
  sameReading,
  scaleLabel,
  slideOf,
  WIDTH,
} from './loadScale.js'

/** Readings of these ages in minutes, oldest first, all alike but for `fields`. */
const hour = (
  minutes: number[],
  fields: (
    minute: number,
  ) => Partial<Record<1 | 2 | 3 | 4, number | null>> = () => ({}),
): LoadPoint[] =>
  minutes.map((minute) => {
    const point: LoadPoint = [minute * 60 + 20, 50, 25, 1000, 2000]
    return Object.assign(point, fields(minute))
  })
const full = Array.from({ length: 30 }, (_, n) => 58 - 2 * n)
const tops = (sent: number | null, received: number | null): number =>
  bandwidthTop(pointsOf([[0, null, null, received, sent]]))

describe('The load graph’s arithmetic', () => {
  it('U4 tops the bandwidth scale at the least step that holds the higher line, never under 100 Mbps', () => {
    assert.equal(bandwidthTop([]), 100_000)
    assert.equal(tops(null, null), 100_000)
    const steps = [1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7, 2e7, 5e7, 1e8, 2e8]
    steps.forEach((step, n) => {
      assert.equal(tops(step - 1, 0), step)
      assert.equal(tops(0, step), step, 'at the bound')
      assert.equal(tops(step + 1, 3), steps[n + 1] ?? 5e8, 'past it')
    })
    assert.equal(tops(1, 340_000), 500_000, 'the download is higher')
    assert.equal(tops(340_000, 1), 500_000, 'the upload is higher')
    assert.deepEqual(
      [0, 50_000, 100_000, 250_000, 1e6, 2.5e6, 1e7].map(scaleLabel),
      ['0', '50 Mbps', '100 Mbps', '250 Mbps', '1 Gbps', '2.5 Gbps', '10 Gbps'],
    )
  })

  it('U4 stands 30 readings from edge to edge, each by its time before the newest', () => {
    assert.deepEqual(pointsOf([]), [])
    const points = pointsOf(hour(full))
    assert.equal(points.length, 30)
    assert.equal(points[0]!.x, 0)
    assert.equal(points.at(-1)!.x, WIDTH)
    const step = WIDTH / 29
    points.forEach((point, n) => assert(Math.abs(point.x - n * step) < 1e-9))
    assert.deepEqual(points.at(-1), {
      before: 0,
      x: WIDTH,
      cpu: 50,
      memory: 25,
      received: 1000,
      sent: 2000,
    })
    // A reading later, each is one step to the left.
    assert(Math.abs(pushed(points[5]!, 120).x - points[4]!.x) < 1e-9)
    assert(Math.abs(slideOf(120) - step) < 1e-9)
    assert.equal(slideOf(-60), 0, 'never to the right')
    assert.equal(slideOf(9_000), WIDTH, 'nor past the plot')
  })

  it('U4 breaks a line where readings are over 5 minutes apart, draws a lone one as a dot, and leaves out a missing figure', () => {
    const drawn = (
      minutes: number[],
      fields?: Parameters<typeof hour>[1],
    ): ReturnType<typeof linePath> =>
      linePath(pointsOf(hour(minutes, fields)), 'cpu', 100)
    const count = (path: string, letter: string): number =>
      path.split(letter).length - 1
    assert.deepEqual(drawn([]), { runs: '', dots: '' })
    assert.deepEqual(drawn([0]), { runs: '', dots: 'M300.0 50.0h0' })
    const whole = drawn(full)
    assert.equal(count(whole.runs, 'M'), 1)
    assert.equal(count(whole.runs, 'L'), 29)
    assert.equal(whole.dots, '')
    const five = drawn([9, 7, 2, 0])
    assert.equal(count(five.runs, 'M'), 1, '5 minutes is no gap')
    const six = drawn([10, 8, 2, 0])
    assert.equal(count(six.runs, 'M'), 2)
    assert.equal(six.dots, '')
    const lone = drawn([20, 12, 2, 0])
    assert.equal(count(lone.runs, 'M'), 1)
    assert.equal(count(lone.dots, 'M'), 2, 'two apart from the rest')
    // One figure missing: the line runs on to the next that has it.
    const missing = drawn([4, 2, 0], (minute) =>
      minute === 2 ? { 1: null } : {},
    )
    assert.equal(count(missing.runs, 'M'), 1)
    assert.equal(count(missing.runs, 'L'), 1)
    assert.deepEqual(
      drawn([2, 0], () => ({ 1: null })),
      { runs: '', dots: '' },
    )
    // Kept inside the plot.
    assert.equal(drawn([0], () => ({ 1: 104 })).dots, 'M300.0 0.0h0')
  })

  it('U4 finds the nearest reading, and tells one sent again from a new one', () => {
    const points = pointsOf(hour([20, 2, 0]))
    assert.equal(nearest([], 10), -1)
    assert.equal(nearest(points, 0), 0)
    assert.equal(nearest(points, 180), 0)
    assert.equal(nearest(points, 280), 1)
    assert.equal(nearest(points, 299), 2)
    assert(sameReading(undefined, undefined) && sameReading(5, 5))
    assert(sameReading(100_000, 100_040) && sameReading(100_000, 40_001))
    assert(!sameReading(100_000, 160_000) && !sameReading(undefined, 5))
  })
})
