/**
 * Cloud spend across every kind of resource the master pays for: the
 * pools' machines and snapshots, test machines, and what later work
 * registers (snapshots of test machines, address pairs, Spaces). One
 * monthly budget covers the total.
 */

/** One charge this month: whose it is and how much. */
export interface SpendRow {
  /** The source's kind: `pools`, `testMachines`, … */
  kind: string
  /** Who it is charged to: a key, an account, the local operator, or `pools`. */
  owner: string
  /** The project it ran for, when one is known. */
  project?: string
  dollars: number
  hours?: number
  /** The resource it is for: a machine id. */
  item?: string
}

/** A kind of resource that costs money, priced over a span of time. */
export interface SpendSource {
  kind: string
  /** The charges between `monthStart` and `end` (milliseconds). */
  rows(monthStart: number, end: number): Promise<SpendRow[]>
}

/** The first millisecond of `now`'s month, UTC. */
export const monthStart = (now: number): number => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

/** The first millisecond of the month after `now`'s, UTC. */
export const monthEnd = (now: number): number => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
}

/** `YYYY-MM` of `now`, UTC. */
export const monthOf = (now: number): string =>
  new Date(now).toISOString().slice(0, 7)

/** The hours of `[from, to)` that fall inside `[start, end)`. */
export function hoursWithin(
  from: number,
  to: number,
  start: number,
  end: number,
): number {
  return Math.max(0, Math.min(to, end) - Math.max(from, start)) / 3_600_000
}

/**
 * The registered spend sources, asked in registration order. A source
 * that throws is logged and counted as no rows, so one never hides the
 * others' spend.
 */
export class CloudSpend {
  private readonly sources: SpendSource[] = []
  constructor(
    private readonly options: {
      now: () => number
      log?: (line: string) => void
    },
  ) {}

  register(source: SpendSource): void {
    this.sources.push(source)
  }

  async rows(start: number, end: number): Promise<SpendRow[]> {
    const out: SpendRow[] = []
    for (const source of this.sources)
      try {
        out.push(...(await source.rows(start, end)))
      } catch (error) {
        this.options.log?.(
          `Cloud spend of ${source.kind} could not be read: ${(error as Error).message}`,
        )
      }
    return out
  }

  /** Dollars spent this month, up to `now`, across every source. */
  async total(now = this.options.now()): Promise<number> {
    const rows = await this.rows(monthStart(now), Math.min(now, monthEnd(now)))
    return rows.reduce((sum, row) => sum + row.dollars, 0)
  }

  /** This month's dollars of one kind. */
  async totalOf(kind: string, now = this.options.now()): Promise<number> {
    const rows = await this.rows(monthStart(now), Math.min(now, monthEnd(now)))
    return rows
      .filter((row) => row.kind === kind)
      .reduce((sum, row) => sum + row.dollars, 0)
  }
}
