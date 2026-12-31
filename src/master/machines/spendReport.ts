/**
 * A month's cloud charges by who caused them: the key, label or project of
 * `GET /api/v2/test-machines/spend`, over every kind the budget pays for.
 */

import type {
  TestMachineSpend,
  TestMachineSpendBy,
  TestMachineSpendRow,
} from '../../shared/api/testMachines.js'
import {
  monthEnd,
  monthOf,
  roundDollars,
  spendSum,
  type SpendRow,
} from './spend.js'

/** The most rows named: a name is a query, so the rest keep their id alone. */
const NAMED = 8

/** The row of the pools' own charges, which no caller made. */
const POOLS = 'pools'
/** The row of the charges with no label or no project. */
const NONE = 'none'

/** For each pool machine, by id, the part of it each project's stages used. */
export type ProjectShares = ReadonlyMap<number, ReadonlyMap<string, number>>

export interface SpendReportOptions {
  /** `YYYY-MM`, as the answer names it. */
  month: string
  /** Only this caller's charges; every charge when absent. */
  owner?: string
  /** The most rows answered, the largest, with the rest as `more`; every row when absent. */
  limit?: number
  /** The kinds whose spend could not be read. */
  unread?: string[]
  /** How the pools' machines split between projects; all `pools` when absent. */
  shares?: ProjectShares
  /** Who an owner is, asked only for the largest rows by key. */
  nameOf: (owner: string) => string
}

/** The span of `month` (`YYYY-MM`, UTC; `now`'s when absent), up to `now`. */
export function spendSpan(
  month: string | undefined,
  now: number,
): { month: string; start: number; end: number } {
  const name = month ?? monthOf(now)
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(name)
  if (match == null) throw new Error('month is YYYY-MM')
  const start = Date.UTC(Number(match[1]), Number(match[2]) - 1)
  return {
    month: name,
    start,
    end: Math.min(monthEnd(start), Math.max(now, start)),
  }
}

/** The machine a charge is for, when it is for one: only those count in `machines` and `hours`. */
function machineOf(row: SpendRow): string | undefined {
  if (row.poolMachine != null) return `pool ${row.poolMachine}`
  return row.kind === 'testMachines' ? row.item : undefined
}

/** The rows a charge is in, and how much of it: whole in each, but split between projects. */
function partsOf(
  row: SpendRow,
  by: TestMachineSpendBy,
  shares: ProjectShares | undefined,
): Array<[name: string, part: number]> {
  const pools = row.kind === 'pools'
  if (by === 'key') return [[pools ? POOLS : row.owner, 1]]
  if (by === 'label') {
    if (pools) return [[POOLS, 1]]
    const labels = new Set(row.labels)
    return labels.size === 0
      ? [[NONE, 1]]
      : [...labels].map((label) => [label, 1])
  }
  if (!pools) return [[row.project ?? NONE, 1]]
  const used =
    row.poolMachine == null ? undefined : shares?.get(row.poolMachine)
  const parts: Array<[string, number]> = [...(used ?? [])]
  const left = 1 - parts.reduce((sum, [, part]) => sum + part, 0)
  // Less than this is what rounding leaves of a machine used all its life.
  return left > 1e-9 ? [...parts, [POOLS, left]] : parts
}

/** A month's charges as the spend route answers them. */
export function spendReport(
  rows: SpendRow[],
  by: TestMachineSpendBy,
  options: SpendReportOptions,
): TestMachineSpend {
  const { month, owner, limit, unread = [], shares, nameOf } = options
  const seen =
    owner == null ? rows : rows.filter((charge) => charge.owner === owner)
  const groups = new Map<
    string,
    { machines: Set<string>; hours: number; dollars: number }
  >()
  for (const charge of seen) {
    const machine = machineOf(charge)
    // A machine on a VM host costs nothing and is still listed; nothing else is.
    if (machine == null && charge.dollars === 0) continue
    for (const [name, part] of partsOf(charge, by, shares)) {
      let group = groups.get(name)
      if (group == null)
        groups.set(
          name,
          (group = { machines: new Set(), hours: 0, dollars: 0 }),
        )
      if (machine != null) {
        group.machines.add(machine)
        group.hours += (charge.hours ?? 0) * part
      }
      group.dollars += charge.dollars * part
    }
  }
  const sorted = [...groups]
    .map(([name, { machines, hours, dollars }]) => ({
      name,
      machines: machines.size,
      hours: roundDollars(hours),
      dollars: roundDollars(dollars),
    }))
    .sort((a, b) => b.dollars - a.dollars || a.name.localeCompare(b.name))
  // A short list is of who spent something.
  const listed =
    limit == null ? sorted : sorted.filter((group) => group.dollars > 0)
  const shown = listed.slice(0, limit)
  const rest = listed.slice(shown.length)
  // The instance's snapshots, whoever asks.
  const stored = rows.filter(
    (charge) => charge.kind === 'testSnapshots' && (charge.hours ?? 0) > 0,
  )
  return {
    month,
    by,
    rows: shown.map(
      ({ name, ...sums }, index): TestMachineSpendRow => ({
        [by]: name,
        ...(by === 'key' && index < NAMED ? { name: nameOf(name) } : {}),
        ...sums,
      }),
    ),
    ...(rest.length === 0
      ? {}
      : {
          more: { count: rest.length, dollars: roundDollars(spendSum(rest)) },
        }),
    total: roundDollars(spendSum(seen)),
    snapshots: {
      // A copy's row is its snapshot's, not another.
      count: new Set(stored.map((charge) => charge.item!.split('@')[0])).size,
      dollars: roundDollars(spendSum(stored)),
      ...(owner == null ? { included: true } : {}),
    },
    ...(unread.length === 0 ? {} : { unread }),
  }
}
