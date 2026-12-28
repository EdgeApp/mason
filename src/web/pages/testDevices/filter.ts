// The Devices tab's filter, as pure functions: how it reads from and writes
// to the page's address (`filterLease`, and `filterType` and `filterNode`
// once per value), which devices match it, and what the filter sheet offers
// with how many devices each option would show.
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import { leaseClass, nodeOf, typeOf, type LeaseClass } from './device.js'

/** What the tab shows only: one lease class, any of the types, any of the nodes. Nothing chosen in a group is no limit. */
export interface DeviceFilter {
  lease: LeaseClass | undefined
  /** Types as the table shows them (`Android device`). */
  types: readonly string[]
  nodes: readonly string[]
}

export const NO_FILTER: DeviceFilter = {
  lease: undefined,
  types: [],
  nodes: [],
}

/** The filter's own names in the address; the page's others are never touched. */
const LEASE = 'filterLease'
const TYPE = 'filterType'
const NODE = 'filterNode'

/** The lease classes, in the order the filter offers them. */
export const LEASE_CLASSES: readonly LeaseClass[] = [
  'free',
  'taken',
  'unavailable',
]

/** A group's values in the address, once each, without empty ones. */
const valuesOf = (params: URLSearchParams, name: string): string[] => [
  ...new Set(params.getAll(name).filter((value) => value !== '')),
]

/**
 * The address's filter. An unknown lease class is ignored; a type or node no
 * device has stays a filter that matches nothing, so a shared link to a node
 * that is away does not show every device.
 */
export function readFilter(params: URLSearchParams): DeviceFilter {
  const lease = params.get(LEASE)
  return {
    lease: LEASE_CLASSES.find((known) => known === lease),
    types: valuesOf(params, TYPE),
    nodes: valuesOf(params, NODE),
  }
}

/** The address with this filter in place of its own, everything else as it was. */
export function writeFilter(
  params: URLSearchParams,
  filter: DeviceFilter,
): URLSearchParams {
  const next = new URLSearchParams(params)
  for (const name of [LEASE, TYPE, NODE]) next.delete(name)
  if (filter.lease != null) next.set(LEASE, filter.lease)
  for (const type of filter.types) next.append(TYPE, type)
  for (const node of filter.nodes) next.append(NODE, node)
  return next
}

/** One text per filter, to key what is drawn for it. */
export const filterKey = (filter: DeviceFilter): string =>
  JSON.stringify([filter.lease ?? '', filter.types, filter.nodes])

/** How many filters are on: each type and node, and the lease class. */
export const activeCount = (filter: DeviceFilter): number =>
  filter.types.length + filter.nodes.length + (filter.lease == null ? 0 : 1)

/** Whether a device passes each group of a filter. */
type Test = (device: EngineDevice) => {
  lease: boolean
  type: boolean
  node: boolean
}

/** A filter's test, its chosen values looked up in sets. */
function testOf(filter: DeviceFilter): Test {
  const types = new Set(filter.types)
  const nodes = new Set(filter.nodes)
  return (device) => ({
    lease: filter.lease == null || leaseClass(device) === filter.lease,
    type: types.size === 0 || types.has(typeOf(device)),
    node: nodes.size === 0 || nodes.has(nodeOf(device)),
  })
}

/** The devices that pass every group of the filter, in their order. */
export function filterDevices(
  devices: readonly EngineDevice[],
  filter: DeviceFilter,
): EngineDevice[] {
  const test = testOf(filter)
  return devices.filter((device) => {
    const passes = test(device)
    return passes.lease && passes.type && passes.node
  })
}

/** The types and nodes the sheet offers, in order. */
export interface FilterOptions {
  types: readonly string[]
  nodes: readonly string[]
}

/** `offered` with the values it lacks after it, sorted; all of them sorted when nothing is offered yet. The same array when it lacks none. */
function withNew(
  offered: readonly string[] | undefined,
  values: Iterable<string>,
): readonly string[] {
  const known = new Set(offered)
  const added = new Set<string>()
  for (const value of values)
    if (value !== '' && !known.has(value)) added.add(value)
  if (offered != null && added.size === 0) return offered
  return [...(offered ?? []), ...[...added].sort((a, b) => a.localeCompare(b))]
}

/**
 * What the sheet offers: every type and node a device has, and the filter's
 * own. With `offered`, what it offered until now: none of those leaves or
 * moves, and a new value goes after the others of its group.
 */
export function offerOptions(
  devices: readonly EngineDevice[],
  filter: DeviceFilter,
  offered?: FilterOptions,
): FilterOptions {
  const types = withNew(offered?.types, [
    ...devices.map(typeOf),
    ...filter.types,
  ])
  const nodes = withNew(offered?.nodes, [
    ...devices.map(nodeOf),
    ...filter.nodes,
  ])
  return offered != null && types === offered.types && nodes === offered.nodes
    ? offered
    : { types, nodes }
}

/** How many devices each option would show, as its group's only choice beside the other groups' own. */
export interface FilterCounts {
  lease: Record<LeaseClass | 'all', number>
  types: ReadonlyMap<string, number>
  nodes: ReadonlyMap<string, number>
  /** How many devices the filter itself shows. */
  total: number
}

/** Counts every option of the sheet, and the filter's own matches, in one pass over the devices. */
export function countMatches(
  devices: readonly EngineDevice[],
  filter: DeviceFilter,
  options: FilterOptions,
): FilterCounts {
  const test = testOf(filter)
  const lease = { all: 0, free: 0, taken: 0, unavailable: 0 }
  const types = new Map(options.types.map((type) => [type, 0]))
  const nodes = new Map(options.nodes.map((node) => [node, 0]))
  const add = (counts: Map<string, number>, value: string): void => {
    const count = counts.get(value)
    if (count != null) counts.set(value, count + 1)
  }
  let total = 0
  for (const device of devices) {
    const passes = test(device)
    if (passes.type && passes.node) {
      lease.all++
      lease[leaseClass(device)]++
    }
    if (passes.lease && passes.node) add(types, typeOf(device))
    if (passes.lease && passes.type) add(nodes, nodeOf(device))
    if (passes.lease && passes.type && passes.node) total++
  }
  return { lease, types, nodes, total }
}
