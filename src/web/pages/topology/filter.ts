// What the map's search and filters let through, pure: each object's place
// in the six groups and the words a search reads, what each group offers and
// how many each choice would show, and the objects then drawn, those that
// match with everything they are under.
import {
  childrenOf,
  isBig,
  MASTER,
  nameOrder,
  type Kind,
  type MapObject,
  type StateGroup,
} from './model.js'

export const GROUPS = [
  'kind',
  'state',
  'type',
  'node',
  'os',
  'provider',
] as const
export type Group = (typeof GROUPS)[number]

/** What each group is called. */
export const GROUP_TITLES: Readonly<Record<Group, string>> = {
  kind: 'Show only',
  state: 'State',
  type: 'Device type',
  node: 'Node',
  os: 'Node platform',
  provider: 'Pools run on',
}

/** What is asked for: choices within a group are "or", and the groups and the search "and". */
export interface Filter extends Readonly<Record<Group, readonly string[]>> {
  text: string
}

export const NO_FILTER: Filter = {
  text: '',
  kind: [],
  state: [],
  type: [],
  node: [],
  os: [],
  provider: [],
}

/** The search as it is matched. */
const wanted = (filter: Filter): string => filter.text.trim().toLowerCase()

/** How many filters are on: each choice, and the search. */
export const activeCount = (filter: Filter): number =>
  GROUPS.reduce((count, group) => count + filter[group].length, 0) +
  (wanted(filter) === '' ? 0 : 1)

/** What of an object shows on the map besides its picture, its name and its badge. */
export interface Labels {
  detail: boolean
  cpu: boolean
  state: boolean
  address: boolean
}
export const FIRST_LABELS: Labels = {
  detail: true,
  cpu: true,
  state: false,
  address: false,
}

export interface Option {
  value: string
  label: string
}

/** The kinds as they are chosen: what is under a pool counts as its kind. */
const KIND_OPTIONS: readonly Option[] = [
  { value: 'node', label: 'Nodes' },
  { value: 'host', label: 'Hosts' },
  { value: 'account', label: 'Cloud accounts' },
  { value: 'device', label: 'Devices' },
  { value: 'browserPool', label: 'Browser pools' },
  { value: 'vmPool', label: 'VM pools' },
]
const STATE_OPTIONS: ReadonlyArray<Option & { value: StateGroup }> = [
  { value: 'free', label: 'Free or idle' },
  { value: 'use', label: 'In use' },
  { value: 'changing', label: 'Starting or changing' },
  { value: 'attention', label: 'Needs attention' },
  { value: 'offline', label: 'Offline' },
]

/** An object's place in each group, and what a search reads of it. */
type Facts = Partial<Record<Group, string>> & { words: string }

const kindOf = (object: MapObject, parent: MapObject | undefined): Kind => {
  switch (object.kind) {
    case 'machine':
    case 'vm':
      return parent?.kind === 'browserPool' ? 'browserPool' : 'vmPool'
    case 'browser':
    case 'browsers':
      return 'browserPool'
    default:
      return object.kind
  }
}

/**
 * The computer an object is on: itself, or the one its branch starts at; the
 * master for what hangs from it, but not for what hangs loose.
 */
function computerOf(
  object: MapObject,
  byId: ReadonlyMap<string, MapObject>,
): string | undefined {
  let top = object
  while (top.parent != null && top.parent !== MASTER)
    top = byId.get(top.parent) ?? { ...top, loose: true, parent: MASTER }
  return top.kind === 'node' || top.kind === 'host'
    ? top.id
    : top.kind === 'account' || top.loose
      ? undefined
      : MASTER
}

/** What each object but the master, which no filter shows or hides, is filtered by. */
function factsOf(objects: readonly MapObject[]): Map<string, Facts> {
  const byId = new Map(objects.map((object) => [object.id, object]))
  const facts = new Map<string, Facts>()
  for (const object of objects) {
    if (object.kind === 'master') continue
    const { id, kind, name, detail, platform, address, state } = object
    const parent = object.parent == null ? undefined : byId.get(object.parent)
    const computer = computerOf(object, byId)
    const own = kind === 'browsers' ? 'On the node' : object.provider
    const provider =
      own ??
      (parent?.kind === 'browsers'
        ? 'On the node'
        : isBig(kind)
          ? undefined
          : parent?.provider)
    facts.set(id, {
      kind: kindOf(object, parent),
      ...(state != null && { state: state.group }),
      ...(kind === 'device' && platform != null && { type: platform }),
      ...(kind === 'browser' && { type: 'Web browser' }),
      ...(computer != null && { node: computer }),
      ...((kind === 'node' || kind === 'host') &&
        platform != null && { os: platform }),
      ...(provider != null && { provider }),
      words: [name, detail, platform, address, state?.word]
        .filter((word) => word != null)
        // No search runs on from one of them into the next.
        .join('\n')
        .toLowerCase(),
    })
  }
  return facts
}

const byLabel = (a: Option, b: Option): number =>
  nameOrder.compare(a.label, b.label)

export type Offer = Readonly<Record<Group, readonly Option[]>>

/** What each group offers; a choice whose last object has left stays while it is on. */
function offerOf(
  objects: readonly MapObject[],
  facts: ReadonlyMap<string, Facts>,
  filter: Filter,
  before: Offer | undefined,
): Offer {
  const names = new Map(objects.map(({ id, name }) => [id, name]))
  const found = (group: Group): Option[] => {
    const values = new Set<string>()
    for (const fact of facts.values())
      if (fact[group] != null) values.add(fact[group])
    const label = (value: string): string =>
      group === 'node' ? names.get(value)! : value
    return [
      ...[...values].map((value) => ({ value, label: label(value) })),
      ...(before?.[group] ?? []).filter(
        ({ value }) => !values.has(value) && filter[group].includes(value),
      ),
    ].sort(byLabel)
  }
  return {
    kind: KIND_OPTIONS,
    state: STATE_OPTIONS,
    type: found('type'),
    node: found('node'),
    os: found('os'),
    provider: found('provider'),
  }
}

/** Whether an object passes the search and every group but `except`. */
const passes = (facts: Facts, filter: Filter, except?: Group): boolean =>
  facts.words.includes(wanted(filter)) &&
  GROUPS.every((group) => {
    const value = facts[group]
    return (
      group === except ||
      filter[group].length === 0 ||
      (value != null && filter[group].includes(value))
    )
  })

export interface View {
  filter: Filter
  /** Whether what is not there for good shows at all. */
  temporary: boolean
  /** What does not pass stays, faint, instead of leaving. */
  faint: boolean
}

export interface Filtered {
  /** The objects drawn, each after its parent. */
  objects: readonly MapObject[]
  /** Those drawn faint. */
  faint: ReadonlySet<string>
  /** Those a match lies under, while anything is asked for. */
  over: ReadonlySet<string>
  offer: Offer
  /** How many objects each choice would show, with the other groups as they are. */
  counts: Readonly<Record<Group, ReadonlyMap<string, number>>>
  /** How many match, of how many, the master in neither. */
  matched: number
  total: number
}

const NONE: ReadonlySet<string> = new Set()

/** The objects there for good: none that is temporary, nor what is under one. */
function lasting(objects: readonly MapObject[]): MapObject[] {
  const gone = new Set<string>()
  return objects.filter(({ id, parent, temporary }) => {
    const goes = temporary || (parent != null && gone.has(parent))
    if (goes) gone.add(id)
    return !goes
  })
}

/** The map's objects as a view shows them. */
export function filterObjects(
  objects: readonly MapObject[],
  { filter, temporary, faint }: View,
  before?: Offer,
): Filtered {
  const facts = factsOf(objects)
  const there = temporary ? objects : lasting(objects)
  const on = activeCount(filter) > 0
  const counts: Record<Group, Map<string, number>> = {
    kind: new Map(),
    state: new Map(),
    type: new Map(),
    node: new Map(),
    os: new Map(),
    provider: new Map(),
  }
  const byId = new Map(there.map((object) => [object.id, object]))
  const kept = new Set<string>([MASTER])
  const above = new Set<string>()
  let matched = 0
  let total = 0
  for (const object of there) {
    const fact = facts.get(object.id)
    if (fact == null) continue
    total += 1
    for (const group of GROUPS) {
      const value = fact[group]
      // A pool is one, however many machines it has.
      const counted =
        group !== 'kind' || !object.temporary || object.kind === 'device'
      if (value != null && counted && passes(fact, filter, group))
        counts[group].set(value, (counts[group].get(value) ?? 0) + 1)
    }
    if (!passes(fact, filter)) continue
    matched += 1
    kept.add(object.id)
    for (
      let { parent } = object;
      parent != null && !above.has(parent);
      parent = byId.get(parent)?.parent
    ) {
      above.add(parent)
      kept.add(parent)
    }
  }
  const passing = there.filter(({ id }) => kept.has(id))
  return {
    objects: on && !faint ? passing : there,
    faint:
      on && faint
        ? new Set(there.filter(({ id }) => !kept.has(id)).map(({ id }) => id))
        : NONE,
    over: on ? above : NONE,
    offer: offerOf(objects, facts, filter, before),
    counts,
    matched,
    total,
  }
}

/** An object's family: everything it is under, and everything under it. */
export function familyOf(
  id: string,
  objects: readonly MapObject[],
): Set<string> {
  const byId = new Map(objects.map((object) => [object.id, object]))
  const children = childrenOf(objects)
  const family = new Set<string>()
  for (
    let over = byId.get(id);
    over != null;
    over = over.parent == null ? undefined : byId.get(over.parent)
  )
    family.add(over.id)
  const add = (one: string): void => {
    for (const child of children.get(one) ?? []) {
      family.add(child.id)
      add(child.id)
    }
  }
  add(id)
  return family
}
