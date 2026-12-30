/**
 * When the month's cloud spend warns managers and administrators, and what
 * the warning says. Days are counted in UTC, the clock the budget resets on.
 */

import { monthEnd, monthStart } from './spend.js'

/** The highest share of the budget that warns now, in percent; 100 is spent. */
export type BudgetLevel = 50 | 80 | 95 | 100

const DAY_MS = 86_400_000

/** The first millisecond after day 10 of `now`'s month: half the budget spent by then warns. */
export const earlyEnd = (now: number): number => monthStart(now) + 10 * DAY_MS

/**
 * The level this month's spend is at. Half the budget is one only when it
 * was reached on days 1 to 10. `early` is the month's spend up to the end of
 * day 10; none on those days, or while it is not read.
 */
export function budgetLevel(m: {
  spent: number
  budget: number
  now: number
  early?: number
}): BudgetLevel | undefined {
  const { spent, budget, now, early } = m
  if (spent >= budget) return 100
  const past = (percent: number, dollars: number): boolean =>
    dollars * 100 >= budget * percent
  if (past(95, spent)) return 95
  if (past(80, spent)) return 80
  if (!past(50, spent)) return undefined
  return now < earlyEnd(now) || (early != null && past(50, early))
    ? 50
    : undefined
}

/** `YYYY-MM-DD`, UTC. */
const dayOf = (time: number): string =>
  new Date(time).toISOString().slice(0, 10)

/**
 * The warning at a level under the whole budget, with the day the budget
 * runs out at the month's rate so far, or that it lasts until the reset.
 */
export function budgetWarning(m: {
  spent: number
  budget: number
  now: number
  level: 50 | 80 | 95
}): string {
  const { spent, budget, now, level } = m
  const start = monthStart(now)
  const reset = monthEnd(now)
  const out = start + ((now - start) * budget) / spent
  return (
    `Cloud spend this month is $${spent.toFixed(2)} of the $${budget} budget, past ${level}%; at this rate it ` +
    (out < reset
      ? `is spent on ${dayOf(out)} (UTC)`
      : `lasts until the reset on ${dayOf(reset)} (UTC)`)
  )
}
