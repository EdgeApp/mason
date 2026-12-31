import type {
  LoadPoint,
  TestMachineMonitor,
} from '../shared/api/testMachines.js'

/** How far back the readings go. */
const HOUR_MS = 60 * 60_000
/** An hour of readings, one every 2 minutes. */
const POINTS = 30
/** A reading this close to the last one takes its place: a node sends its latest again on each link. */
const SAME_MS = 60_000

/** What is kept of a reading. */
interface Kept {
  at: number
  cpuPercent?: number
  memoryPercent: number
  receivedKbps?: number
  sentKbps?: number
}

const figure = (value: number | undefined): number | null =>
  value == null ? null : Number(value.toFixed(1))

/**
 * The last hour of machines' readings, by a key of the caller's, in memory
 * alone: about 5 KB a machine, and none after a restart.
 */
export class LoadHistory {
  private readonly machines = new Map<string, Kept[]>()

  /** `now` is the master's clock, which the readings' `at` is by. */
  constructor(private readonly now: () => number) {}

  add(key: string, reading: TestMachineMonitor): void {
    const { at, memoryUsedBytes: used, memoryTotalBytes: total } = reading
    const kept = this.machines.get(key) ?? []
    // The clock went back: what it dated ahead would hold every later
    // reading off until it is there again.
    while (kept.length > 0 && kept.at(-1)!.at > this.now()) kept.pop()
    const last = kept.at(-1)
    if (last != null && at < last.at) return
    if (last != null && at - last.at < SAME_MS) kept.pop()
    kept.push({
      at,
      memoryPercent: total > 0 ? Math.min(100, (used / total) * 100) : 0,
      cpuPercent: reading.cpuPercent,
      receivedKbps: reading.receivedKbps,
      sentKbps: reading.sentKbps,
    })
    if (kept.length > POINTS) kept.shift()
    this.machines.set(key, kept)
  }

  /** A machine's readings of the last hour, oldest first. */
  points(key: string): LoadPoint[] {
    const now = this.now()
    return (this.machines.get(key) ?? [])
      .filter(({ at }) => now - at <= HOUR_MS)
      .map((point) => [
        Math.max(0, Math.round((now - point.at) / 1000)),
        figure(point.cpuPercent),
        figure(point.memoryPercent),
        figure(point.receivedKbps),
        figure(point.sentKbps),
      ])
  }

  delete(key: string): void {
    this.machines.delete(key)
  }
}
