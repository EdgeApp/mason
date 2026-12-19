import type { EngineClock } from '../node/engine.js'

/** Timers that run only when the test moves the clock. */
export class FakeClock implements EngineClock {
  time = 0
  private timers: Array<{ at: number; run: () => void; id: number }> = []
  private next = 1
  now(): number {
    return this.time
  }
  setTimeout(run: () => void, ms: number): unknown {
    const id = this.next++
    this.timers.push({ at: this.time + ms, run, id })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  /** The waits pending, soonest first, relative to now. */
  pending(): number[] {
    return this.timers
      .map((timer) => timer.at - this.time)
      .sort((a, b) => a - b)
  }
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due == null) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.time = due.at
      due.run()
    }
    this.time = end
  }
}
