/**
 * Cloud spend across every kind of resource the master pays for: the
 * pools' machines and snapshots, test machines and their snapshots, test
 * storage and Device Farm. One monthly budget covers the total, and every
 * create checks it through `CloudSpend.checkBudget`.
 */

import {
  SPEND_CATEGORIES,
  type AccountSpend,
  type CategorySpend,
  type SpendCategory,
} from '../../shared/api/admin.js'

/** One charge this month: whose it is and how much. */
export interface SpendRow {
  /** The source's kind: `pools`, `testMachines`, … */
  kind: string
  /** Who it is charged to: a key, an account, the local operator, or `pools`. */
  owner: string
  /** The project it ran for, when one is known. */
  project?: string
  /** What its maker labelled it; filled in only for `callers`. */
  labels?: string[]
  dollars: number
  hours?: number
  /** The resource it is for: a machine's or snapshot's id, or a pool's or Space's name. */
  item?: string
  /** The pools' machine it is for, by its row's id; filled in only for `callers`. */
  poolMachine?: number
  /** The cloud account charged; none on a reservation. */
  account?: string
  /** What it is for; none on a reservation. */
  category?: SpendCategory
}

/** A source's own charge: always some account's, for something. */
export interface ChargedRow extends SpendRow {
  account: string
  category: SpendCategory
}

/** What a read of the charges asks for beside their dollars. */
export interface SpendOptions {
  /**
   * Who and what each charge was for: a snapshot's taker, with its source
   * machine's labels and project, the labels of the rest, and which pool
   * machine. Only the spend report asks: the budget's reads need none of it.
   */
  callers?: boolean
}

/** A kind of resource that costs money, priced over a span of time. */
export interface SpendSource {
  kind: string
  /** The charges between `monthStart` and `end` (milliseconds). */
  rows(
    monthStart: number,
    end: number,
    options?: SpendOptions,
  ): Promise<ChargedRow[]>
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

/** `YYYY-MM-DD` of `time`, UTC. */
export const dayOf = (time: number): string =>
  new Date(time).toISOString().slice(0, 10)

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

/** Dollars to a millionth, as every answer rounds them. */
export const roundDollars = (value: number): number =>
  Math.round(value * 1e6) / 1e6

/** The dollars of `lines` together. */
export const spendSum = (lines: ReadonlyArray<{ dollars: number }>): number =>
  lines.reduce((total, line) => total + line.dollars, 0)

/** The most of a category's items an answer lists. */
const ITEMS_SHOWN = 8

/** What a charge is listed under in its category. */
function itemOf(row: SpendRow): { key: string; owner?: string } {
  if (row.category === 'deviceFarm') return { key: 'Phone sessions' }
  if (row.kind === 'testSnapshots') return { key: 'VM snapshots' }
  if (row.category === 'testMachines')
    return { key: `owner ${row.owner}`, owner: row.owner }
  return { key: row.item ?? row.owner }
}

/**
 * Splits a month's charges by account, then category, in one pass.
 * Reservations are no account's, and a charge of nothing makes no entry.
 * `nameOf` names a test machine's owner, asked only for the owners listed.
 */
export function spendByAccount(
  rows: SpendRow[],
  nameOf: (owner: string) => string,
): Record<string, AccountSpend> {
  interface Line {
    owner?: string
    dollars: number
  }
  const accounts = new Map<string, Map<SpendCategory, Map<string, Line>>>()
  for (const row of rows) {
    if (row.account == null || row.category == null || row.dollars === 0)
      continue
    let categories = accounts.get(row.account)
    if (categories == null) accounts.set(row.account, (categories = new Map()))
    let lines = categories.get(row.category)
    if (lines == null) categories.set(row.category, (lines = new Map()))
    const { key, owner } = itemOf(row)
    const line = lines.get(key)
    if (line == null) lines.set(key, { owner, dollars: row.dollars })
    else line.dollars += row.dollars
  }
  const categorySpend = (lines: Map<string, Line>): CategorySpend => {
    const sorted = [...lines]
      .map(([key, line]) => ({ key, ...line }))
      .sort((a, b) => b.dollars - a.dollars || a.key.localeCompare(b.key))
    const rest = sorted.slice(ITEMS_SHOWN)
    return {
      dollars: roundDollars(spendSum(sorted)),
      items: sorted.slice(0, ITEMS_SHOWN).map(({ key, owner, dollars }) => ({
        name: owner == null ? key : nameOf(owner),
        dollars: roundDollars(dollars),
      })),
      ...(rest.length === 0
        ? {}
        : {
            more: { count: rest.length, dollars: roundDollars(spendSum(rest)) },
          }),
    }
  }
  return Object.fromEntries(
    [...accounts].map(([account, categories]) => [
      account,
      {
        total: roundDollars(
          spendSum(
            [...categories.values()].flatMap((lines) => [...lines.values()]),
          ),
        ),
        categories: Object.fromEntries(
          SPEND_CATEGORIES.flatMap((category) => {
            const lines = categories.get(category)
            return lines == null ? [] : [[category, categorySpend(lines)]]
          }),
        ),
      },
    ]),
  )
}

/** Where an administrator raises the budget, as the refusal says it. */
const BUDGET_PLACE = 'in Settings, under Cloud budget'

/**
 * The one sentence of a budget spent in `now`'s month, for every kind of
 * create: when it resets, and who can raise it. No reset opens a $0 budget.
 */
export const budgetSpent = (budget: number, now: number): string =>
  `The monthly cloud budget of $${budget} is spent. ` +
  (budget === 0
    ? 'An'
    : `It resets on ${dayOf(monthEnd(now))} at 00:00 UTC; an`) +
  ` administrator can raise it ${BUDGET_PLACE}`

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
    return (await this.logged(start, end)).rows
  }

  /**
   * The span's charges with their callers, and the kinds whose spend could
   * not be read, from one read of each source.
   */
  async report(
    start: number,
    end: number,
  ): Promise<{ rows: SpendRow[]; unread: string[] }> {
    const { rows, failed } = await this.logged(start, end, { callers: true })
    return { rows, unread: failed.map(({ kind }) => kind) }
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
      const now = this.options.now()
      let spent: number
      try {
        spent = await this.total(now)
      } catch (error) {
        throw new BudgetRefusal(503, budgetUnreadable((error as Error).message))
      }
      if (spent >= budget || (dollars > 0 && spent + dollars > budget))
        throw new BudgetRefusal(409, budgetSpent(budget, now))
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
   * Dollars spent this month, up to `now`, across every source, from one
   * read: `charged`, and `total` with the live reservations. Rejects, naming
   * the source, when one cannot be read.
   */
  async spent(
    now = this.options.now(),
  ): Promise<{ total: number; charged: number }> {
    const charged = await this.charged(
      monthStart(now),
      Math.min(now, monthEnd(now)),
    )
    return {
      charged,
      total: this.pending(now).reduce((sum, row) => sum + row.dollars, charged),
    }
  }

  /** `spent`'s total: what the budget is checked against. */
  async total(now = this.options.now()): Promise<number> {
    return (await this.spent(now)).total
  }

  /**
   * Dollars charged from the start of the month `end` is in up to `end`,
   * without reservations. Rejects as `spent` does.
   */
  async until(end: number): Promise<number> {
    return await this.charged(monthStart(end), end)
  }

  /** Every source's charges in a span; rejects, naming the source, when one cannot be read. */
  private async charged(start: number, end: number): Promise<number> {
    const { rows, failed } = await this.read(start, end)
    if (failed.length > 0)
      throw new Error(
        `The cloud spend of ${failed.map(({ kind, error }) => `${kind} (${error.message})`).join(', ')} could not be read`,
      )
    return rows.reduce((sum, row) => sum + row.dollars, 0)
  }

  /** `read`, with a log line for each source that could not be read. */
  private async logged(
    start: number,
    end: number,
    options?: SpendOptions,
  ): ReturnType<CloudSpend['read']> {
    const read = await this.read(start, end, options)
    for (const { kind, error } of read.failed)
      this.options.log?.(
        `Cloud spend of ${kind} could not be read: ${error.message}`,
      )
    return read
  }

  private async read(
    start: number,
    end: number,
    options?: SpendOptions,
  ): Promise<{
    rows: SpendRow[]
    failed: Array<{ kind: string; error: Error }>
  }> {
    const rows: SpendRow[] = []
    const failed: Array<{ kind: string; error: Error }> = []
    for (const source of this.sources)
      try {
        rows.push(...(await source.rows(start, end, options)))
      } catch (error) {
        failed.push({
          kind: source.kind,
          error: error instanceof Error ? error : new Error(String(error)),
        })
      }
    return { rows, failed }
  }
}
