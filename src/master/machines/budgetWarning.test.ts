import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  budgetLevel,
  budgetSummary,
  budgetWarning,
  earlyEnd,
} from './budgetWarning.js'

describe('The budget warning', () => {
  const day = (date: number, hour = 0): number => Date.UTC(2026, 11, date, hour)

  it('U1 is at the highest share passed: 50, 80, 95, then 100 at the whole budget or a $0 one', () => {
    const at = (spent: number): number | undefined =>
      budgetLevel({ spent, budget: 100, now: day(5) })
    for (const [spent, level] of [
      [0, undefined],
      [49.99, undefined],
      [50, 50],
      [79.99, 50],
      [80, 80],
      [94.99, 80],
      [95, 95],
      [99.99, 95],
      [100, 100],
      [140, 100],
    ] as const)
      assert.equal(at(spent), level, `$${spent}`)
    assert.equal(budgetLevel({ spent: 0, budget: 0, now: day(20) }), 100)
    // The upper three do not ask the day.
    for (const [spent, level] of [
      [80, 80],
      [95, 95],
      [100, 100],
    ] as const)
      assert.equal(budgetLevel({ spent, budget: 100, now: day(25) }), level)
  })

  it('U1 warns at half only when it was reached on days 1 to 10, UTC', () => {
    const half = (now: number, early?: number, budget = 100): unknown =>
      budgetLevel({ spent: 50, budget, now, early })
    assert.equal(earlyEnd(day(28, 5)), day(11))
    assert.equal(half(day(1)), 50)
    assert.equal(half(day(11) - 1), 50)
    // From day 11, what was spent by the end of day 10 decides.
    assert.equal(half(day(11)), undefined)
    assert.equal(half(day(11), 49.99), undefined)
    assert.equal(half(day(11), 50), 50)
    assert.equal(half(day(31, 23), 50), 50)
    // A budget cut or raised on day 20 is judged against what it is now.
    assert.equal(half(day(20), 30, 60), 80)
    assert.equal(
      budgetLevel({ spent: 100, budget: 200, now: day(20), early: 90 }),
      undefined,
    )
    assert.equal(
      budgetLevel({ spent: 100, budget: 200, now: day(20), early: 100 }),
      50,
    )
  })

  it('U1 says the dollars, the threshold and the day the budget runs out at this rate', () => {
    const text = (
      spent: number,
      now: number,
      level: 50 | 80 | 95,
      budget = 1000,
    ): string => budgetWarning({ spent, budget, now, level })
    // $812.40 in 15.4 days: $1000 in 18.96.
    assert.equal(
      text(812.4, day(16) + 0.4 * 86_400_000, 80),
      'Cloud spend this month is $812.40 of the $1000 budget, past 80%; at this rate it is spent on 2026-12-19 (UTC)',
    )
    assert.equal(
      text(960, day(31), 95),
      'Cloud spend this month is $960.00 of the $1000 budget, past 95%; at this rate it lasts until the reset on 2027-01-01 (UTC)',
    )
    const runsOut = (
      year: number,
      month: number,
      days: number,
      spent: number,
    ): string =>
      /at this rate it (.*) \(UTC\)$/.exec(
        text(spent, Date.UTC(year, month, 1) + days * 86_400_000, 50),
      )![1]!
    // Half the budget in half the month lands on the reset itself.
    assert.equal(
      runsOut(2027, 1, 14, 500),
      'lasts until the reset on 2027-03-01',
    )
    assert.equal(runsOut(2027, 1, 14, 501), 'is spent on 2027-02-28')
    assert.equal(
      runsOut(2027, 3, 15, 500),
      'lasts until the reset on 2027-05-01',
    )
    assert.equal(runsOut(2027, 3, 15, 501), 'is spent on 2027-04-30')
    assert.equal(
      runsOut(2027, 0, 15.5, 500),
      'lasts until the reset on 2027-02-01',
    )
    assert.equal(runsOut(2027, 0, 15.5, 501), 'is spent on 2027-01-31')
    assert.equal(runsOut(2026, 11, 10, 500), 'is spent on 2026-12-21')
    // The month's first moments: today.
    assert.match(text(500, day(1), 50), /is spent on 2026-12-01 \(UTC\)$/)
    assert.match(text(500, day(1) + 900, 50), /is spent on 2026-12-01 \(UTC\)$/)
  })

  it('U5 sums the month up to the cent: what is left, nothing left at the budget, or how far over', () => {
    for (const [spent, budget, words] of [
      [812.4, 1000, '$812.40 of $1000 spent this month, $187.60 left'],
      [100, 100, '$100.00 of $100 spent this month, $0.00 left'],
      [100.001, 100, '$100.00 of $100 spent this month, $0.00 left'],
      [212, 200, '$212.00 of $200 spent this month, $12.00 over'],
      [3, 0, '$3.00 of $0 spent this month, $3.00 over'],
    ] as const)
      assert.equal(budgetSummary(spent, budget), words)
  })
})
