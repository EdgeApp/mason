import type { BrowserCounts } from '../../shared/api/testDevices.js'
import type { PoolSetting } from './pools.js'

/**
 * What a pool machine was made with (`cloud_machines.made_with`, JSON): it
 * keeps this until it retires, whatever its pool is saved as meanwhile.
 * The row's `browsers` flag is its role.
 */
export interface MadeWith {
  /** The node type, labels and stage slots it pairs with. */
  type: string
  labels: string[]
  slots: number
  provider: PoolSetting['provider']
  /** The pool's `maxHoursPerNode` then. */
  hours: number
  /**
   * A browser machine's browsers: its pool's counts, as last saved while
   * the pool offered browsers.
   */
  browsers?: BrowserCounts
}

/** What a machine made by a pool as it is set now is made with. */
export const madeBy = (pool: PoolSetting): MadeWith => ({
  type: pool.type,
  labels: pool.labels,
  slots: pool.slots,
  provider: pool.provider,
  hours: pool.maxHoursPerNode,
  ...(pool.browsers == null ? {} : { browsers: pool.browsers }),
})

/** A row's `made_with`; undefined for a machine from before it was kept. */
export const readMade = (text: string | null): MadeWith | undefined =>
  text == null ? undefined : (JSON.parse(text) as MadeWith)
