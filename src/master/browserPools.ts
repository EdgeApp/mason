import type { Pools } from './cloud/pools.js'
import { defaultSettings } from './nodeBrowsers.js'
import type { NodeDevices, PoolBrowsers } from './nodeDevices.js'

export interface BrowserPoolsOptions {
  pools: Pick<Pools, 'browserNodes' | 'pruneProbes' | 'ownerOf' | 'pool'>
  /** Pushes a node its browsers again. */
  nodeDevices: Pick<NodeDevices, 'schedulePush'>
  log: (line: string) => void
}

/**
 * The browser pools' side of the master: the browsers each pool machine's
 * node is pushed, and the pushes a pool edit makes.
 */
export class BrowserPools {
  constructor(private readonly options: BrowserPoolsOptions) {}

  /**
   * The `cloud` area changed, after Device Farm's push: the probe records
   * of pools gone or changed are dropped, and every ready browser pool
   * machine is pushed its pool's counts again. Never throws, since the save
   * is already stored when it runs.
   */
  cloudChanged(): void {
    try {
      // A pool that now starts another image or size has no record yet.
      this.options.pools.pruneProbes()
      for (const fingerprint of this.options.pools.browserNodes())
        this.options.nodeDevices.schedulePush(fingerprint)
    } catch (error) {
      this.failed('cloud change', error)
    }
  }

  /**
   * The browsers a pool machine's node is pushed, read at each push: its
   * pool's counts, or none once its pool is gone. Undefined for any other
   * node.
   */
  poolBrowsers(fingerprint: string): PoolBrowsers | undefined {
    const pool = this.options.pools.ownerOf(fingerprint)
    if (pool == null) return undefined
    // Its pool is gone: its engine withdraws every browser.
    const counts = defaultSettings(this.options.pools.pool(pool)?.browsers)
    return { pool, counts }
  }

  private failed(what: string, error: unknown): void {
    this.options.log(
      `Browser pools: the ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
