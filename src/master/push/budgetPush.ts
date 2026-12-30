/** The monthly cloud budget's pop-ups: each threshold, once a month, to every browser that is on. */
import { BUDGET_PATH } from '../../shared/routes.js'
import { BUDGET_LEVELS, type BudgetLevel } from '../machines/budgetWarning.js'
import { monthEnd, monthOf } from '../machines/spend.js'
import type { PushSender } from './sender.js'

const NOTICE = 'cloudBudget'

export interface BudgetPushOptions {
  /** `Pools.budgetStanding`. */
  standing: () =>
    | { at: number; warning?: { level: BudgetLevel; text: string } }
    | undefined
  /** `PushSubscriptions.turnedOn`. */
  turnedOn: () => number
  sender: Pick<PushSender, 'offer' | 'withdraw'>
  log: (line: string) => void
}

export class BudgetPush {
  constructor(private readonly options: BudgetPushOptions) {}

  /** What the last check that found something new acted on. */
  private last: { occasion: string | undefined; turnedOn: number } | undefined
  private failure: string | undefined

  /**
   * After each pass: offers the standing warning when it is another one, or
   * when a browser was turned on since. Otherwise it runs no statement. It
   * never throws: a pass does not depend on it.
   */
  check(): void {
    try {
      const { sender } = this.options
      const standing = this.options.standing()
      if (standing == null) return
      const { at, warning } = standing
      const occasionAt = (level: BudgetLevel): string =>
        `${monthOf(at)}:${level}`
      const occasion = warning == null ? undefined : occasionAt(warning.level)
      const turnedOn = this.options.turnedOn()
      const { last } = this
      if (last?.occasion === occasion && last?.turnedOn === turnedOn) return
      if (warning != null)
        sender.offer({
          notice: NOTICE,
          occasion: occasionAt(warning.level),
          passes: BUDGET_LEVELS.filter((level) => level < warning.level).map(
            occasionAt,
          ),
          title: 'Mason cloud budget',
          body: warning.text,
          path: BUDGET_PATH,
          // Who may read the budget.
          permission: 'settings.read',
          expiresAt: monthEnd(at),
        })
      else if (last == null || last.occasion != null) sender.withdraw(NOTICE)
      this.last = { occasion, turnedOn }
      this.failure = undefined
    } catch (error) {
      const reason = `The cloud budget's pop-ups could not be queued: ${(error as Error).message}`
      if (reason !== this.failure) this.options.log(reason)
      this.failure = reason
    }
  }
}
