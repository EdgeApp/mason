/**
 * The reaper: on a timer, each registered source names what is due (a
 * machine past its TTL, one stuck creating, an orphan the provider still
 * lists) and reaps each item. Later work registers more kinds (snapshots,
 * address pairs, Spaces).
 */

/** A kind of resource the reaper ends. */
export interface ReapSource<T = unknown> {
  kind: string
  /** What is due now. */
  due(now: number): Promise<T[]> | T[]
  /** Ends one item. */
  reap(item: T): Promise<void>
}

/** The reaper's tick when nothing sets it: 30 seconds. */
export const REAPER_MS = 30_000

/**
 * The tick: `MASON_TEST_REAPER_MS` on a master started with
 * `--test-endpoints` (1000 or more), else 30 s. Without
 * `--test-endpoints` the variable is ignored.
 */
export function reaperTick(
  testEndpoints: boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const text = env.MASON_TEST_REAPER_MS
  if (!testEndpoints || text == null || text === '') return REAPER_MS
  const ms = Number(text)
  if (!Number.isInteger(ms) || ms < 1000)
    throw new Error(
      `MASON_TEST_REAPER_MS is ${text}: it is a whole number of milliseconds, 1000 or more`,
    )
  return ms
}

export class Reaper {
  private readonly sources: ReapSource[] = []
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private stopped = false

  constructor(
    private readonly options: {
      now: () => number
      tickMs?: number
      log?: (line: string) => void
    },
  ) {}

  register<T>(source: ReapSource<T>): void {
    this.sources.push(source as ReapSource)
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  /** One pass over every source; a failing source or item never stops the next. */
  tick(): Promise<void> {
    return (this.running ??= this.pass().finally(() => {
      this.running = undefined
    }))
  }

  private async pass(): Promise<void> {
    for (const source of this.sources) {
      if (this.stopped) return
      let items: unknown[]
      try {
        items = await source.due(this.options.now())
      } catch (error) {
        this.log(
          `The reaper could not list ${source.kind}: ${(error as Error).message}`,
        )
        continue
      }
      for (const item of items) {
        if (this.stopped) return
        try {
          await source.reap(item)
        } catch (error) {
          this.log(
            `The reaper could not end a ${source.kind} item: ${(error as Error).message}`,
          )
        }
      }
    }
  }

  /** Ticks at start and then every tick. */
  start(): void {
    this.stopped = false
    void this.tick()
    this.timer = setInterval(() => {
      void this.tick()
    }, this.options.tickMs ?? REAPER_MS)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    await this.running
  }
}
