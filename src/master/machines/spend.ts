/**
 * Cloud spend across every kind of resource the master pays for: the
 * pools' machines and snapshots, test machines and their snapshots, test
 * storage and Device Farm. One monthly budget covers the total, and every
 * create checks it through `CloudSpend.checkBudget`.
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

/** The one sentence of a spent budget, for every kind of create. */
export const budgetSpent = (budget: number): string =>
  `The monthly cloud budget of $${budget} is spent`

/** The one sentence of a budget whose spend cannot be read. */
export const budgetUnreadable = (reason: string): string =>
  `The monthly cloud budget cannot be checked: ${reason}`

/**
 * A create the one budget refuses: 409 when it is spent (or would be by
 * the create's reservation), 503 when the spend cannot be read.
 */
export class BudgetRefusal extends Error {
  constructor(
    readonly status: 409 | 503,
    message: string,
  ) {
    super(message)
    this.name = 'BudgetRefusal'
  }
}

/** Dollars held against the budget for a create that has not written its row yet. */
export interface Reservation {
  /** Drops the hold now; later calls do nothing. */
  release(): void
}

const NO_RESERVATION: Reservation = { release: (): void => undefined }

/**
 * The registered spend sources, asked in registration order. In the
 * reports a source that throws is logged and counted as no rows, so one
 * never hides the others' spend; the budget's total fails closed instead,
 * since a spend it cannot read may be past the budget.
 */
export class CloudSpend {
  private readonly sources: SpendSource[] = []
  private readonly reservations = new Set<{
    kind: string
    dollars: number
    until: number
  }>()
  /** The checks in flight, one at a time. */
  private checking: Promise<unknown> = Promise.resolve()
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

  /**
   * Holds `dollars` against the budget for `kind` for `ttlMs`, or until
   * `release()`: a create's price before its row exists. Only a hold above
   * $0 exists.
   */
  reserve(kind: string, dollars: number, ttlMs = 120_000): Reservation {
    if (!(dollars > 0)) return NO_RESERVATION
    const held = { kind, dollars, until: this.options.now() + ttlMs }
    this.reservations.add(held)
    return {
      release: (): void => {
        this.reservations.delete(held)
      },
    }
  }

  /**
   * Checks the budget for a create of `kind` costing `dollars` up front,
   * and reserves them. Checks run one at a time, so concurrent creates
   * each see the ones before them. Throws `BudgetRefusal`: 503 when the
   * spend cannot be read, 409 when it is spent or `dollars` would pass it.
   */
  async checkBudget(
    budget: number,
    kind: string,
    dollars: number,
  ): Promise<Reservation> {
    const check = this.checking.then(async (): Promise<Reservation> => {
      let spent: number
      try {
        spent = await this.total()
      } catch (error) {
        throw new BudgetRefusal(503, budgetUnreadable((error as Error).message))
      }
      if (spent >= budget || (dollars > 0 && spent + dollars > budget))
        throw new BudgetRefusal(409, budgetSpent(budget))
      return this.reserve(kind, dollars)
    })
    this.checking = check.catch(() => undefined)
    return await check
  }

  /** The live reservations' rows: `pending`, owned by their kind. */
  private pending(now: number): SpendRow[] {
    const rows: SpendRow[] = []
    for (const held of this.reservations)
      if (held.until <= now) this.reservations.delete(held)
      else
        rows.push({ kind: 'pending', owner: held.kind, dollars: held.dollars })
    return rows
  }

  /**
   * This month's rows up to `now`, as `rows` reads them, and the live
   * reservations as `pending` rows.
   */
  async month(now = this.options.now()): Promise<SpendRow[]> {
    return [
      ...(await this.rows(monthStart(now), Math.min(now, monthEnd(now)))),
      ...this.pending(now),
    ]
  }

  /**
   * Dollars spent this month, up to `now`, across every source, and the
   * live reservations. Rejects, naming the source, when one cannot be read.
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
    return [...rows, ...this.pending(now)].reduce(
      (sum, row) => sum + row.dollars,
      0,
    )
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
