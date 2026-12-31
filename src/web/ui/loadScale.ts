// The load graph's arithmetic (LoadGraph.tsx): where a reading of the last
// hour stands, the bandwidth scale's top, and the lines' paths. The plot is
// WIDTH by HEIGHT units, stretched to its box.
import type { LoadPoint } from '../../shared/api/testMachines.js'
import { bitRate } from '../../shared/format.js'

/** The plot's units. */
export const WIDTH = 300
export const HEIGHT = 100
/** An hour of readings, one every 2 minutes. */
const SLOTS = 30
const SLOT_SECONDS = 120
/** A line breaks between readings further apart than this. */
export const GAP_MS = 5 * 60_000
/** Two times this close are one reading, sent again after a link drop. */
const SAME_MS = 60_000

/** What a line draws. */
export type Line = 'cpu' | 'memory' | 'sent' | 'received'

/** A reading in its place on the graph. */
export interface Point extends Record<Line, number | null> {
  /** Seconds before the newest reading. */
  before: number
  /** 0 to WIDTH, the newest at WIDTH. */
  x: number
}

const xOf = (before: number): number =>
  WIDTH - (before / (SLOT_SECONDS * (SLOTS - 1))) * WIDTH

/** An hour of readings, oldest first, each in its place. */
export function pointsOf(history: readonly LoadPoint[]): Point[] {
  const newest = history.at(-1)?.[0] ?? 0
  return history.map(([age, cpu, memory, received, sent]) => {
    const before = age - newest
    return { before, x: xOf(before), cpu, memory, sent, received }
  })
}

/** The same point once a newer reading has come `seconds` after the newest. */
export const pushed = (point: Point, seconds: number): Point => ({
  ...point,
  before: point.before + seconds,
  x: xOf(point.before + seconds),
})

/** Whether two readings' times are one reading's. */
export const sameReading = (
  a: number | undefined,
  b: number | undefined,
): boolean => a === b || (a != null && b != null && Math.abs(a - b) < SAME_MS)

/** How far the lines move, in units, as a reading comes `seconds` after the last: at most the whole plot. */
export const slideOf = (seconds: number): number =>
  Math.max(0, Math.min(WIDTH, WIDTH - xOf(seconds)))

/**
 * The top of the bandwidth scale in kbps: the least of 100, 200 and 500 Mbps,
 * 1, 2, 5 and 10 Gbps and so on that holds every upload and download.
 */
export function bandwidthTop(points: readonly Point[]): number {
  const highest = Math.max(
    0,
    ...points.flatMap(({ sent, received }) => [sent ?? 0, received ?? 0]),
  )
  let step = 100_000
  while (step * 5 < highest) step *= 10
  return [step, step * 2].find((top) => top >= highest) ?? step * 5
}

/** A bandwidth on the scale: `100 Mbps`, `2.5 Gbps`, `1 Gbps`, `0`. */
export const scaleLabel = (kbps: number): string =>
  kbps === 0 ? '0' : bitRate(kbps).replace('.0 ', ' ')

/**
 * A line's path: one stretch for each run of readings, a run of one a dot,
 * drawn as a stroke of no length. A reading without the figure is left out.
 * `top` is the figure at the plot's top.
 */
export function linePath(
  points: readonly Point[],
  line: Line,
  top: number,
): { runs: string; dots: string } {
  const runs: string[][] = []
  let last: number | undefined
  for (const point of points) {
    const figure = point[line]
    if (figure == null) continue
    const share = Math.min(1, Math.max(0, figure / top))
    const place = `${point.x.toFixed(1)} ${(HEIGHT * (1 - share)).toFixed(1)}`
    if (last == null || (last - point.before) * 1000 > GAP_MS)
      runs.push([place])
    else runs.at(-1)!.push(place)
    last = point.before
  }
  return {
    runs: runs
      .filter((run) => run.length > 1)
      .map((run) => `M${run.join('L')}`)
      .join(''),
    dots: runs
      .filter((run) => run.length === 1)
      .map((run) => `M${run[0]}h0`)
      .join(''),
  }
}

/** Which point is nearest `x`; -1 with none. */
export function nearest(points: readonly Point[], x: number): number {
  let found = -1
  let least = Infinity
  points.forEach((point, at) => {
    const away = Math.abs(point.x - x)
    if (away > least) return
    least = away
    found = at
  })
  return found
}
