import type { DatabaseSync } from 'node:sqlite'

/** A pool's live machines: the ones it made for builds and browsers, and the test machines made in it. */
export interface PoolCount {
  machines: number
  tests: number
}

const NONE: PoolCount = { machines: 0, tests: 0 }

/** A pool's name and the most machines it may have. */
interface Limited {
  name: string
  maxNodes: number
}

/**
 * What takes the places of each pool's maximum, which its own machines and
 * the test machines made in it share: the one count that both a build's
 * start and a test machine's create check.
 */
export class PoolRoom {
  constructor(
    private readonly options: {
      db: () => DatabaseSync
      pools: () => Limited[]
      /** Pool machines being retired now, whose places are as good as free. */
      leaving: () => Iterable<number>
      /** Those being retired now that hold their place until they are destroyed. */
      holding: () => Iterable<number>
    },
  ) {}

  /** Every pool's live machines, by name: one grouped query per table. */
  count(): (pool: string) => PoolCount {
    const db = this.options.db()
    const counts = new Map<string, PoolCount>()
    const of = (pool: string): PoolCount => {
      let count = counts.get(pool)
      if (count == null) counts.set(pool, (count = { ...NONE }))
      return count
    }
    // A machine retiring now goes soon, and so does one being snapshotted;
    // one whose destroy failed keeps its place, and one of an earlier
    // setting holds it all the way.
    for (const row of db
      .prepare(
        "SELECT pool,COUNT(*) AS n FROM cloud_machines WHERE state IN ('creating','pairing','ready','retiring','snapshotting') AND NOT (state='retiring' AND id IN (SELECT value FROM json_each(?))) AND NOT (state='snapshotting' AND id NOT IN (SELECT value FROM json_each(?))) GROUP BY pool",
      )
      .all(
        JSON.stringify([...this.options.leaving()]),
        JSON.stringify([...this.options.holding()]),
      ))
      of(String(row.pool)).machines = Number(row.n)
    for (const row of db
      .prepare(
        "SELECT pool,COUNT(*) AS n FROM test_machines WHERE state<>'destroyed' AND pool IS NOT NULL GROUP BY pool",
      )
      .all())
      of(String(row.pool)).tests = Number(row.n)
    return (pool) => counts.get(pool) ?? NONE
  }

  /** The pools at their maximum, each with that maximum. */
  full(): Map<string, number> {
    const count = this.count()
    return new Map(
      this.options.pools().flatMap(({ name, maxNodes }) => {
        const { machines, tests } = count(name)
        return machines + tests >= maxNodes ? [[name, maxNodes]] : []
      }),
    )
  }
}
