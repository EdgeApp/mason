// The map's objects, from what the page reads: the topology, the engine's
// devices, the month's cloud spend and the names of lease holders. Pure: the
// same answers give the same objects, in tree order's making (a parent before
// its children), and `sameObject` says which of them need drawing again.
import type {
  CloudBudget,
  NodeCard,
  Pool,
  PoolMachine,
  Topology,
  TopologyMaster,
  TopologyVm,
} from '../../../shared/api/index.js'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import { statusOf, type Treatment } from '../../ui/status.js'
import type { PlatformMarkName } from '../../ui/PlatformMark.js'
import { PROVIDERS } from '../admin/cloud/Cloud.js'
import { nodeAddress, osName } from '../admin/nodes/nodeCards.js'
import {
  leaseState,
  nodeOf,
  typeOf,
  type LeaseState,
} from '../testDevices/device.js'
import type { PictureName } from './pictures.js'

/** The master's id on the map; every other object is under it. */
export const MASTER = 'master'

export type Kind =
  | 'master'
  | 'node'
  | 'host'
  | 'account'
  | 'vmPool'
  | 'browserPool'
  | 'browsers'
  | 'machine'
  | 'vm'
  | 'device'
  | 'browser'

/** What each kind is called, in an object's accessible name. */
export const KINDS: Record<Kind, string> = {
  master: 'Master',
  node: 'Node',
  host: 'Host',
  account: 'Cloud account',
  vmPool: 'VM pool',
  browserPool: 'Browser pool',
  browsers: 'Browsers',
  machine: 'Pool machine',
  vm: 'Temporary VM',
  device: 'Device',
  browser: 'Browser in use',
}

/** The kinds drawn in place, not gathered in a tray. */
const BIG: ReadonlySet<Kind> = new Set<Kind>([
  'master',
  'node',
  'host',
  'account',
  'vmPool',
  'browserPool',
  'browsers',
])
export const isBig = (kind: Kind): boolean => BIG.has(kind)

/** The five things a state comes down to. */
export type StateGroup = 'free' | 'use' | 'changing' | 'attention' | 'offline'

export interface MapState extends Treatment {
  /** Its key in the status table, which a `StatePill` takes. */
  status: string
  group: StateGroup
}

export interface MapObject {
  id: string
  kind: Kind
  /** The object it hangs under; none for the master. */
  parent?: string
  name: string
  /** Its system, model or count; absent until it is known. */
  detail?: string
  /** `CPU 42%`, while its machine has a reading. */
  cpu?: string
  state?: MapState
  /** Where it is reached, without a port, when the page is told. */
  address?: string
  /** Whose machines a pool makes: a provider, or `VM host` for a computer of the cluster. */
  provider?: string
  /** Its platform in words: `macOS`, `Android`. */
  platform?: string
  /** The mark on its corner, for a picture that has none of its own. */
  mark?: PlatformMarkName
  picture: PictureName
  /** Not there for good: a pool's machine, a VM, a browser or phone in use. */
  temporary: boolean
  /** What it belongs to is not in the read: it hangs from the master by a dashed line. */
  loose: boolean
}

/** Whether two objects draw the same. */
export const sameObject = (a: MapObject, b: MapObject): boolean =>
  a === b ||
  (a.id === b.id &&
    a.kind === b.kind &&
    a.parent === b.parent &&
    a.name === b.name &&
    a.detail === b.detail &&
    a.cpu === b.cpu &&
    a.state?.icon === b.state?.icon &&
    a.state?.tone === b.state?.tone &&
    a.state?.word === b.state?.word &&
    a.address === b.address &&
    a.provider === b.provider &&
    a.platform === b.platform &&
    a.mark === b.mark &&
    a.picture === b.picture &&
    a.temporary === b.temporary &&
    a.loose === b.loose)

/** A state: its treatment in the status table, the word when it is another, and its group. */
const state = (key: string, group: StateGroup, word?: string): MapState => ({
  ...statusOf(key),
  status: key,
  ...(word == null ? {} : { word }),
  group,
})

/** Every state a node, a pool machine and a VM can be in. */
const MACHINE_STATES: Readonly<Record<string, MapState>> = {
  idle: state('idle', 'free'),
  busy: state('busy', 'use'),
  offline: state('offline', 'offline'),
  ready: state('ready', 'free'),
  creating: state('creating', 'changing'),
  installing: state('installing', 'changing'),
  initializing: state('setting_up', 'changing'),
  pairing: state('pairing', 'changing'),
  updating: state('updating', 'changing'),
  snapshotting: state('busy', 'changing', 'Snapshotting'),
  restoring: state('busy', 'changing', 'Restoring'),
  retiring: state('retiring', 'changing'),
  removing: state('removing', 'changing'),
  destroying: state('removing', 'changing'),
  destroyed: state('removed', 'changing'),
  error: state('error', 'attention'),
  'init-failed': state('error', 'attention', 'Init failed'),
}

/** A machine's state; one this page does not know is changing, in its own word. */
export const machineState = (key: string): MapState =>
  Object.hasOwn(MACHINE_STATES, key)
    ? MACHINE_STATES[key]!
    : state(key, 'changing')

/** Every lease state of a device, in the Devices tab's words. */
const DEVICE_STATES: Readonly<Record<LeaseState, MapState>> = {
  free: state('idle', 'free', 'Free'),
  taken: { ...state('busy', 'use', 'Taken'), icon: 'lock' },
  busy: state('busy', 'use'),
  preparing: { ...state('busy', 'changing', 'Preparing'), icon: 'schedule' },
  notReady: state('attention', 'attention', 'Not ready'),
  noAddress: state('unconfirmed', 'attention', 'Unavailable'),
  offline: state('offline', 'offline'),
}

/** The mark of a computer's system. */
const systemMark = (os: string | undefined): PlatformMarkName | undefined =>
  os == null
    ? undefined
    : os === 'macos' || os === 'darwin'
      ? 'apple'
      : os === 'windows'
        ? 'windows'
        : 'linux'

/** `macOS 26.1 arm64`: a system, its version and its architecture. */
export const systemLine = (
  os: string | undefined,
  version: string | undefined,
  arch: string | undefined,
): string | undefined =>
  os == null
    ? undefined
    : [osName(os), version ?? '', arch ?? '']
        .filter((part) => part !== '')
        .join(' ')

const cpuLine = (
  monitor: { cpuPercent?: number } | undefined,
): string | undefined =>
  monitor?.cpuPercent == null
    ? undefined
    : `CPU ${Math.round(monitor.cpuPercent)}%`

/** An address as the map shows it: no scheme, port or path. */
export function bareAddress(address: string | undefined): string | undefined {
  if (address == null || address === '') return undefined
  return /^(?:[a-z+]+:\/\/)?(\[[^\]]*\]|[^:/\s]+)(?::\d+)?\/?$/i.exec(
    address,
  )?.[1]
}

/** Only the fields that have a value, as `exactOptionalPropertyTypes` and `sameObject` want them. */
function given<T extends object>(fields: {
  [K in keyof T]?: T[K] | undefined
}): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>
}

/** A VM's size: the provider's name for it, else its processors and memory. */
export const sizeLine = (
  size: string,
  cores: number | undefined,
  memoryGb: number | undefined,
): string | undefined =>
  size !== ''
    ? size
    : cores == null || memoryGb == null
      ? undefined
      : `${cores} vCPU · ${memoryGb} GB`

/** Whether the engine lists this device as a browser. */
export const isBrowser = (device: Pick<EngineDevice, 'platform'>): boolean =>
  device.platform === 'web'

/** Whether a device is a phone rented from AWS Device Farm. */
const isRented = (device: EngineDevice): boolean =>
  (device.localId ?? device.id).startsWith('df-')

function devicePicture(device: EngineDevice): PictureName {
  const virtual = device.kind === 'simulator' || device.kind === 'emulator'
  switch (device.platform) {
    case 'android':
      return virtual ? 'emulator' : 'android'
    case 'ipados':
      return virtual ? 'simulator' : 'ipad'
    case 'tvos':
      return 'tv'
    case 'macos':
      return 'macScreen'
    case 'ios':
      return virtual ? 'simulator' : 'iphone'
    default:
      return 'device'
  }
}

const nodeId = (fingerprint: string): string => `node:${fingerprint}`
const accountId = (id: string): string => `account:${id}`
const poolId = (name: string): string => `pool:${name}`
const machineId = (machine: PoolMachine): string => `machine:${machine.id}`

export interface MapInput {
  topology: Topology
  /** The engine's devices; none until its listing answers. */
  devices?: readonly EngineDevice[] | undefined
  budget?: CloudBudget | undefined
  /** The holders' names known so far, by their `sub`. */
  names?: Readonly<Record<string, string>> | undefined
}

/** What an object is, as its details have it: the part of its id that says which, without its kind. */
export const keyOf = (id: string): string => id.slice(id.indexOf(':') + 1)

/** The names of the holders whose browsers are on the map, once each, in order. */
export const browserHolders = (
  devices: readonly EngineDevice[] = [],
): string[] =>
  [
    ...new Set(
      devices.flatMap((device) =>
        isBrowser(device) && device.lease?.holder != null
          ? [device.lease.holder]
          : [],
      ),
    ),
  ].sort()

function masterObject(master: TopologyMaster): MapObject {
  const { worker, system } = master
  return {
    id: MASTER,
    kind: 'master',
    name: master.name,
    picture: 'master',
    temporary: false,
    loose: false,
    ...given<MapObject>({
      detail: systemLine(system.os, system.version, system.arch),
      cpu: cpuLine(master.monitor),
      // The worker inside its process is no object of its own.
      state: worker == null ? undefined : machineState(worker.status),
      address: bareAddress(master.origin),
      platform: osName(system.os),
      mark: systemMark(system.os),
    }),
  }
}

function nodeObject(node: NodeCard): MapObject {
  const { inventory } = node
  const mark = systemMark(inventory?.os)
  const host = node.role === 'host'
  return {
    id: nodeId(node.fingerprint),
    kind: host ? 'host' : 'node',
    parent: MASTER,
    name: node.name,
    state: machineState(node.status),
    picture: host
      ? 'host'
      : mark === 'apple'
        ? 'mac'
        : mark === 'windows'
          ? 'windows'
          : 'server',
    temporary: false,
    loose: false,
    ...given<MapObject>({
      detail: systemLine(inventory?.os, inventory?.osVersion, inventory?.arch),
      cpu: node.status === 'offline' ? undefined : cpuLine(node.monitor),
      address: bareAddress(nodeAddress(node)),
      platform: inventory?.os == null ? undefined : osName(inventory.os),
      mark: host ? mark : undefined,
    }),
  }
}

/** A system in words: an image's own word is a Linux's name, `ubuntu`, unless it is a system's. */
const vmSystem = (os: string): string => {
  const name = osName(os)
  if (name !== os) return name
  const release = os.replace(/-?linux$/, '').replaceAll('-', ' ')
  return `${release.charAt(0).toUpperCase()}${release.slice(1)} Linux`
}

/**
 * The system an image's name says: `ubuntu`, `ubuntu-24-04-x64` and
 * `macos-tahoe-base` do; a template's number does not.
 */
const imageOs = (image: string): string | undefined =>
  image.startsWith('macos')
    ? 'macos'
    : (/^[a-z]+$/.exec(image)?.[0] ??
      /^([a-z]+(?:-[a-z]+)*)(?:-\d+)+-x64$/.exec(image)?.[1])

/** The system of a pool's machines: its image's, else what a VM made in it has. */
function poolSystem(
  pool: Pool,
  vms: readonly TopologyVm[],
): string | undefined {
  const os =
    imageOs(pool.image) ?? vms.find((vm) => vm.pool === pool.name)?.platform.os
  return os == null ? undefined : vmSystem(os)
}

/**
 * A pool's machine: its own state until it is ready, then its node's. Where
 * nothing says more of the pool's system its node does, and until then it is
 * Linux, as every machine is that is no Mac.
 */
function machineObject(
  pool: Pool,
  machine: PoolMachine,
  node: NodeCard | undefined,
  system: string | undefined,
): MapObject {
  const offline = node?.status === 'offline'
  return {
    id: machineId(machine),
    kind: 'machine',
    parent: poolId(pool.name),
    name: node?.name ?? machine.name ?? `${pool.name} ${machine.id}`,
    state:
      machine.state === 'ready' && node != null && node.status !== 'idle'
        ? machineState(node.status)
        : machineState(machine.state),
    platform: system ?? osName(node?.inventory?.os ?? 'linux'),
    picture: 'vm',
    temporary: true,
    loose: false,
    ...given<MapObject>({
      detail: sizeLine(pool.size, pool.cpus, pool.memoryGb),
      cpu: offline ? undefined : cpuLine(node?.monitor),
      address: node == null ? undefined : bareAddress(nodeAddress(node)),
    }),
  }
}

function vmObject(vm: TopologyVm, pool: string | undefined): MapObject {
  return {
    id: `vm:${vm.id}`,
    kind: 'vm',
    parent: pool ?? MASTER,
    // Another person's says nothing of what it is for.
    name: vm.purpose ?? 'VM',
    state: machineState(vm.state),
    platform: vmSystem(vm.platform.os),
    picture: 'vm',
    temporary: true,
    loose: pool == null,
    ...given<MapObject>({
      detail: sizeLine(vm.size, vm.cores, vm.memoryGb),
      cpu: cpuLine(vm.monitor),
    }),
  }
}

/** Whose machines a pool makes. */
const providerOf = (
  pool: Pool,
  accounts: ReadonlyMap<string, string>,
): string | undefined => {
  if (pool.account.startsWith('host:')) return 'VM host'
  const names: Readonly<Record<string, string>> = PROVIDERS
  const provider = accounts.get(pool.account)
  return provider == null ? undefined : (names[provider] ?? provider)
}

/** Names in order, `phone-2` before `phone-10`. Built once: it sorts every device at each answer. */
export const nameOrder = new Intl.Collator('en', { numeric: true })

const byName = (a: EngineDevice, b: EngineDevice): number =>
  nameOrder.compare(a.name ?? a.id, b.name ?? b.id) ||
  nameOrder.compare(a.id, b.id)

/**
 * The map's objects, each after its parent. What the read cannot place, a
 * device of a node it does not know or a VM whose pool is gone, hangs from
 * the master by a dashed line.
 */
export function mapObjects({
  topology,
  devices = [],
  budget,
  names = {},
}: MapInput): MapObject[] {
  const { master, nodes, accounts = [], pools = [], vms = [] } = topology
  const nodeOfFingerprint = new Map(nodes.map((n) => [n.fingerprint, n]))
  /** The pool machines' nodes, by fingerprint: each is its machine's object. */
  const machines = new Map<string, { machine: PoolMachine; pool: Pool }>()
  for (const pool of pools)
    for (const machine of pool.machines)
      if (machine.fingerprint != null)
        machines.set(machine.fingerprint, { machine, pool })
  const objects: MapObject[] = [masterObject(master)]
  /** Where each node of the mesh is drawn, and the pool whose machine it is. */
  const places = new Map<string, { id: string; key: string; pool?: string }>()
  if (master.meshName != null)
    places.set(master.meshName, { id: MASTER, key: master.fingerprint })

  const workers = nodes.filter((n) => !machines.has(n.fingerprint))
  for (const node of [
    ...workers.filter((n) => n.role !== 'host'),
    ...workers.filter((n) => n.role === 'host'),
  ]) {
    objects.push(nodeObject(node))
    if (node.meshName != null)
      places.set(node.meshName, {
        id: nodeId(node.fingerprint),
        key: node.fingerprint,
      })
  }

  const knownAccounts = new Map(
    accounts.map(({ id, provider }) => [id, provider]),
  )
  for (const account of accounts)
    objects.push({
      id: accountId(account.id),
      kind: 'account',
      parent: MASTER,
      name: account.name,
      picture: 'cloud',
      temporary: false,
      loose: false,
      // An older master's budget does not say what each account spent.
      ...given<MapObject>({
        detail:
          budget?.byAccount == null
            ? undefined
            : `$${(budget.byAccount[account.id]?.total ?? 0).toFixed(2)} this month`,
      }),
    })

  /** Where a pool hangs: its account, or the computer whose VMs it makes. */
  const poolParent = (pool: Pool): { parent: string; loose: boolean } => {
    const host = /^host:(.+)$/.exec(pool.account)?.[1]
    if (host == null)
      return knownAccounts.has(pool.account)
        ? { parent: accountId(pool.account), loose: false }
        : { parent: MASTER, loose: true }
    if (host === master.fingerprint || host === master.worker?.fingerprint)
      return { parent: MASTER, loose: false }
    return nodeOfFingerprint.has(host)
      ? { parent: nodeId(host), loose: false }
      : { parent: MASTER, loose: true }
  }
  const poolNames = new Set<string>()
  for (const pool of pools) {
    poolNames.add(pool.name)
    const count = pool.machines.length + (pool.testMachines ?? 0)
    objects.push({
      id: poolId(pool.name),
      kind: pool.browsers == null ? 'vmPool' : 'browserPool',
      ...poolParent(pool),
      ...given<MapObject>({ provider: providerOf(pool, knownAccounts) }),
      name: pool.name,
      detail: `${count} of ${pool.maxNodes} machines`,
      picture: pool.browsers == null ? 'vmPool' : 'browserPool',
      temporary: false,
    })
    const system = poolSystem(pool, vms)
    for (const machine of pool.machines) {
      const node =
        machine.fingerprint == null
          ? undefined
          : nodeOfFingerprint.get(machine.fingerprint)
      objects.push(machineObject(pool, machine, node, system))
      if (node?.meshName != null)
        places.set(node.meshName, {
          id: machineId(machine),
          key: node.fingerprint,
          pool: poolId(pool.name),
        })
    }
  }
  for (const vm of vms)
    objects.push(
      vmObject(
        vm,
        vm.pool != null && poolNames.has(vm.pool) ? poolId(vm.pool) : undefined,
      ),
    )

  // The browsers each node offers, one object that counts them.
  const offered = new Map<
    string,
    { place: string; all: number; used: number }
  >()
  const sorted = [...devices].sort(byName)
  for (const device of sorted) {
    const place = places.get(nodeOf(device))
    if (!isBrowser(device) || place == null || place.pool != null) continue
    const count = offered.get(place.key) ?? {
      place: place.id,
      all: 0,
      used: 0,
    }
    count.all += 1
    if (device.lease != null) count.used += 1
    offered.set(place.key, count)
  }
  for (const [key, { place, all, used }] of offered)
    objects.push({
      id: `browsers:${key}`,
      kind: 'browsers',
      parent: place,
      name: 'Browsers',
      detail: `${used} of ${all} in use`,
      picture: 'browserPool',
      temporary: false,
      loose: false,
    })

  const farm =
    topology.deviceFarmAccount != null &&
    knownAccounts.has(topology.deviceFarmAccount)
      ? accountId(topology.deviceFarmAccount)
      : undefined
  for (const device of sorted) {
    const place = places.get(nodeOf(device))
    if (isBrowser(device)) {
      // One nobody uses is only counted.
      if (device.lease == null) continue
      const holder = device.lease.holder
      objects.push({
        id: `device:${device.id}`,
        kind: 'browser',
        parent:
          place == null ? MASTER : (place.pool ?? `browsers:${place.key}`),
        name: device.name ?? device.localId ?? device.id,
        state: DEVICE_STATES.taken,
        picture: 'browser',
        temporary: true,
        loose: place == null,
        ...given<MapObject>({
          detail:
            holder != null && Object.hasOwn(names, holder)
              ? names[holder]
              : undefined,
        }),
      })
      continue
    }
    const rented = isRented(device)
    const parent = rented ? farm : place?.id
    objects.push({
      id: `device:${device.id}`,
      kind: 'device',
      parent: parent ?? MASTER,
      name: device.name ?? device.localId ?? device.id,
      state: DEVICE_STATES[leaseState(device)],
      platform: typeOf(device),
      picture: devicePicture(device),
      temporary: rented,
      loose: parent == null,
      ...given<MapObject>({
        detail: device.model,
        address: bareAddress(device.address?.ipv4),
      }),
    })
  }
  return objects
}

/** The objects under each, in the order given. */
export function childrenOf(
  objects: readonly MapObject[],
): Map<string, MapObject[]> {
  const children = new Map<string, MapObject[]>()
  for (const object of objects) {
    if (object.parent == null) continue
    const under = children.get(object.parent)
    if (under == null) children.set(object.parent, [object])
    else under.push(object)
  }
  return children
}

/** What assistive tech reads for an object: its kind, name, state, platform and how many are under it. */
export const objectLabel = (object: MapObject, under: number): string =>
  [
    `${KINDS[object.kind]} ${object.name}`,
    object.state?.word,
    object.platform,
    under === 0 ? undefined : `${under} under it`,
  ]
    .filter((part) => part != null)
    .join(', ')
