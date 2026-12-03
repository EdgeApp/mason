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
  /** Whether it has had anything to charge since `monthStart`, read cheaply (no prices). */
  spends(monthStart: number): boolean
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
 * The registered spend sources, asked in registration order. In the
 * reports a source that throws is logged and counted as no rows, so one
 * never hides the others' spend; the budget's total fails closed instead,
 * since a spend it cannot read may be past the budget.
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
    const { rows, failed } = await this.read(start, end)
    for (const { kind, error } of failed)
      this.options.log?.(
        `Cloud spend of ${kind} could not be read: ${error.message}`,
      )
    return rows
  }

  /**
   * Whether any source has had anything to charge this month, so the
   * budget is worth reading. A source that cannot say is taken to have.
   */
  spends(now = this.options.now()): boolean {
    return this.sources.some((source) => {
      try {
        return source.spends(monthStart(now))
      } catch {
        return true
      }
    })
  }

  /** This month's rows up to `now`, as `rows` reads them. */
  async month(now = this.options.now()): Promise<SpendRow[]> {
    return await this.rows(monthStart(now), Math.min(now, monthEnd(now)))
  }

  /**
   * Dollars spent this month, up to `now`, across every source. Rejects,
   * naming the source, when one cannot be read.
   */
  async total(now = this.options.now()): Promise<number> {
    const { rows, failed } = await this.read(
      monthStart(now),
      Math.min(now, monthEnd(now)),
    )
    if (failed.length > 0)
      throw new Error(
        `The cloud spend of ${failed.map(({ kind, error }) => `${kind} (${error.message})`).join(', ')} could not be read`,
      )
    return rows.reduce((sum, row) => sum + row.dollars, 0)
  }

  private async read(
    start: number,
    end: number,
  ): Promise<{
    rows: SpendRow[]
    failed: Array<{ kind: string; error: Error }>
  }> {
    const rows: SpendRow[] = []
    const failed: Array<{ kind: string; error: Error }> = []
    for (const source of this.sources)
      try {
        rows.push(...(await source.rows(start, end)))
      } catch (error) {
        failed.push({
          kind: source.kind,
          error: error instanceof Error ? error : new Error(String(error)),
        })
      }
    return { rows, failed }
  }
}
