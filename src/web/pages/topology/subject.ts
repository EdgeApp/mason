// What the details say of one object of the map, worked out from the same
// reads the map is drawn from: what stands behind the object, its facts,
// what it still needs, where its load is read and which page has more.
import {
  topologyLoadPath,
  type CloudBudget,
  type NodeCard,
  type Pool,
  type PoolMachine,
  type Topology,
  type TopologyAccount,
  type TopologyMaster,
  type TopologyVm,
} from '../../../shared/api/index.js'
import {
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  type BrowserFeature,
  type BrowserSet,
  type EngineDevice,
  type EngineHold,
} from '../../../shared/api/testDevices.js'
import { bytes } from '../../../shared/format.js'
import { PROVIDERS } from '../admin/cloud/Cloud.js'
import { nodeAddress, nodeKind, nodeTools } from '../admin/nodes/nodeCards.js'
import { dollars } from '../admin/nodes/poolProviders.js'
import { poolPrice, retirement } from '../admin/nodes/pools.js'
import { browsers } from '../testDevices/BrowserSetRows.js'
import { age, byStart, duration, prepChip } from '../testDevices/DevicesTab.js'
import { nodeOf, typeOf } from '../testDevices/device.js'
import { idleOf } from '../testDevices/VmsTab.js'
import type { IconName } from '../../ui/icons.js'
import {
  isBrowser,
  keyOf,
  MASTER,
  sizeLine,
  systemLine,
  type MapObject,
} from './model.js'

/** What an object of the map stands for. */
export type Subject =
  | { kind: 'master'; master: TopologyMaster }
  | { kind: 'node'; node: NodeCard }
  | { kind: 'account'; account: TopologyAccount }
  | { kind: 'pool'; pool: Pool }
  | {
      kind: 'machine'
      pool: Pool
      machine: PoolMachine
      node: NodeCard | undefined
    }
  | { kind: 'vm'; vm: TopologyVm }
  | { kind: 'browsers'; offered: EngineDevice[] }
  | { kind: 'device'; device: EngineDevice }

export interface SubjectInput {
  topology: Topology | undefined
  devices?: readonly EngineDevice[] | undefined
}

/** A subject, or nothing where the thing was not found. */
const found = <T, S extends Subject>(
  value: T | undefined,
  subject: (value: T) => S,
): S | undefined => (value == null ? undefined : subject(value))

/** What stands behind the object with this id, while the reads have it. */
export function subjectOf(
  id: string,
  { topology, devices = [] }: SubjectInput,
): Subject | undefined {
  if (topology == null) return undefined
  const { master, nodes, accounts = [], pools = [], vms = [] } = topology
  const key = keyOf(id)
  switch (id.slice(0, -key.length)) {
    case 'node:':
      return found(
        nodes.find((node) => node.fingerprint === key),
        (node) => ({ kind: 'node', node }),
      )
    case 'account:':
      return found(
        accounts.find((account) => account.id === key),
        (account) => ({ kind: 'account', account }),
      )
    case 'pool:':
      return found(
        pools.find((pool) => pool.name === key),
        (pool) => ({ kind: 'pool', pool }),
      )
    case 'machine:':
      for (const pool of pools)
        for (const machine of pool.machines)
          if (String(machine.id) === key)
            return {
              kind: 'machine',
              pool,
              machine,
              node: nodes.find(
                ({ fingerprint }) => fingerprint === machine.fingerprint,
              ),
            }
      return undefined
    case 'vm:':
      return found(
        vms.find((vm) => vm.id === key),
        (vm) => ({ kind: 'vm', vm }),
      )
    case 'browsers:': {
      const on =
        key === master.fingerprint
          ? master.meshName
          : nodes.find(({ fingerprint }) => fingerprint === key)?.meshName
      const offered = devices.filter(
        (device) => isBrowser(device) && nodeOf(device) === on,
      )
      return offered.length === 0 ? undefined : { kind: 'browsers', offered }
    }
    case 'device:':
      return found(
        devices.find((device) => device.id === key),
        (device) => ({ kind: 'device', device }),
      )
    default:
      return id === MASTER ? { kind: 'master', master } : undefined
  }
}

/** Where its load is read: the master, a node, a pool machine with one, and a Linux VM have any. */
export function loadPathOf(subject: Subject | undefined): string | undefined {
  switch (subject?.kind) {
    case 'master':
      return topologyLoadPath({ master: true })
    case 'node':
      return topologyLoadPath({ node: subject.node.fingerprint })
    case 'machine':
      return subject.node == null
        ? undefined
        : topologyLoadPath({ node: subject.node.fingerprint })
    case 'vm':
      return subject.vm.platform.os === 'macos' || !isUp(subject.vm)
        ? undefined
        : topologyLoadPath({ vm: subject.vm.id })
    default:
      return undefined
  }
}

/** Whether a VM has come as far as being measured. */
const isUp = (vm: TopologyVm): boolean =>
  vm.readyAt != null || vm.monitor != null || vm.state === 'ready'

/** Whether it will have a load once it is up. */
export const isComingUp = (subject: Subject): boolean =>
  subject.kind === 'machine'
    ? subject.node == null
    : subject.kind === 'vm' &&
      subject.vm.platform.os !== 'macos' &&
      !isUp(subject.vm)

/** A device's lease now, and the next that is reserved. */
export const holdsOf = (
  subject: Subject | undefined,
): { lease?: EngineHold | undefined; next?: EngineHold | undefined } =>
  subject?.kind !== 'device'
    ? {}
    : {
        lease: subject.device.lease,
        next: [...(subject.device.reservations ?? [])].sort(byStart)[0],
      }

/** What it still needs, or why it is not ready. */
export function warningOf(
  subject: Subject,
  now: Date,
): { icon: IconName; text: string } | undefined {
  switch (subject.kind) {
    case 'node':
    case 'machine': {
      const todo = (subject.node?.checklist ?? []).filter(({ done }) => !done)
      return todo.length === 0
        ? undefined
        : {
            icon: 'warning',
            text: `Still to do: ${todo.map(({ title }) => title).join(', ')}`,
          }
    }
    case 'device': {
      const chip = prepChip(subject.device, now)
      return chip == null || chip.address === true
        ? undefined
        : {
            icon: chip.status === 'setting_up' ? 'sync' : 'warning',
            text: chip.label,
          }
    }
    case 'vm': {
      const { initExit } = subject.vm
      return initExit == null || initExit === 0
        ? undefined
        : {
            icon: 'warning',
            text: `The init script ended with exit code ${initExit}.`,
          }
    }
    default:
      return undefined
  }
}

/** One fact: its name, what it says, and the object it leads to. */
export interface Fact {
  term: string
  value: string
  mono?: boolean
  to?: string
}

/** A fact, unless there is nothing to say. */
const fact = (
  term: string,
  value: string | number | undefined,
  mono = false,
): Fact[] =>
  value == null || value === ''
    ? []
    : [{ term, value: String(value), ...(mono ? { mono } : {}) }]

/** What an object is called in its details: a node's browsers say whose they are. */
export const titleOf = (
  object: MapObject,
  parent: MapObject | undefined,
): string =>
  object.kind === 'browsers' && parent != null
    ? `Browsers on ${parent.name}`
    : object.name

/** What it hangs under; nothing for what the reads could not place. */
function parentFact(
  object: MapObject,
  byId: ReadonlyMap<string, MapObject>,
): Fact[] {
  const parent =
    object.parent == null || object.loose ? undefined : byId.get(object.parent)
  if (parent == null) return []
  const term =
    parent.kind === 'master'
      ? 'Linked to'
      : parent.kind === 'account'
        ? 'Account'
        : parent.kind === 'node' || parent.kind === 'host'
          ? 'Node'
          : 'Pool'
  const grand = parent.parent == null ? undefined : byId.get(parent.parent)
  return [{ term, value: titleOf(parent, grand), to: parent.id }]
}

/** The most capable set whose features a browser has. */
const setOf = ({ features = [] }: EngineDevice): BrowserSet =>
  BROWSER_SETS.findLast((set) =>
    BROWSER_SET_FEATURES[set].every((feature: BrowserFeature) =>
      features.includes(feature),
    ),
  ) ?? 'generic'

/** What the clusters' computers make VMs with. */
const VM_MAKERS: Readonly<Record<string, string>> = {
  tart: 'Tart',
  proxmox: 'Proxmox',
}

/** `after 60 idle minutes or 24 hours`, a fact for each sort of machine the pool makes. */
const retiring = (pool: Pool): Fact[] =>
  retirement(pool)
    .split(' · ')
    .flatMap((part, _, all) => {
      const [, sort, when] = /^retire (?:(\w+) )?after (.+)$/.exec(part) ?? []
      return fact(
        sort == null || all.length === 1
          ? 'Retires after'
          : `${sort.charAt(0).toUpperCase()}${sort.slice(1)} retire after`,
        when,
      )
    })

const nodeWork = (node: NodeCard): string =>
  node.stage == null
    ? node.status.charAt(0).toUpperCase() + node.status.slice(1)
    : `Running ${node.stage}`

export interface FactsInput extends SubjectInput {
  object: MapObject
  subject: Subject
  objects: readonly MapObject[]
  budget?: CloudBudget | undefined
  now: Date
}

/** The facts of one object, in order, each only when it is known. */
export function factsOf({
  object,
  subject,
  objects,
  topology,
  budget,
  now,
}: FactsInput): Fact[] {
  const byId = new Map(objects.map((one) => [one.id, one]))
  const on = parentFact(object, byId)
  switch (subject.kind) {
    case 'master': {
      const { master } = subject
      const { system, worker } = master
      const nodes = objects.filter(({ kind }) => kind === 'node')
      const idle = nodes.filter(({ state }) => state?.status === 'idle').length
      return [
        ...fact('Mason', master.version, true),
        ...fact('Platform', systemLine(system.os, system.version, system.arch)),
        ...fact('Address', master.origin, true),
        ...fact(
          'Workers',
          nodes.length === 0 ? 'None yet' : `${idle} of ${nodes.length} idle`,
        ),
        ...fact(
          'Devices',
          objects.filter(({ kind }) => kind === 'device').length,
        ),
        ...fact(
          'Its own worker',
          worker == null
            ? undefined
            : `${nodeWork(worker)}, ${worker.slots} slot${worker.slots === 1 ? '' : 's'}`,
        ),
      ]
    }
    case 'node': {
      const { node } = subject
      const { inventory } = node
      const system = fact(
        'Platform',
        systemLine(inventory?.os, inventory?.osVersion, inventory?.arch),
      )
      const ends = [
        ...fact('Mason', node.version, true),
        ...fact('Address', nodeAddress(node), true),
      ]
      const print = fact('Fingerprint', node.fingerprint, true)
      const seen =
        node.status === 'offline' && node.lastSeen != null
          ? fact('Last seen', age(new Date(node.lastSeen).toISOString(), now))
          : []
      if (node.role === 'host') {
        const host = topology?.host
        return [
          ...on,
          ...seen,
          ...fact('Kind', nodeKind(node)),
          ...fact('Serves', host?.origin),
          ...system,
          ...ends,
          ...fact('Region', host?.region, true),
          ...fact('Size', host?.size, true),
          ...print,
        ]
      }
      const makers = new Set(
        (topology?.pools ?? [])
          .filter(({ account }) => account === `host:${node.fingerprint}`)
          .map(({ provider = '' }) => VM_MAKERS[provider] ?? provider),
      )
      return [
        ...on,
        ...fact('Now', nodeWork(node)),
        ...seen,
        ...fact('Kind', nodeKind(node)),
        ...system,
        ...ends,
        ...fact('Slots', node.slots),
        ...fact('Labels', node.labels.join(', '), true),
        ...fact(
          'Free disk',
          inventory?.freeDisk == null ? undefined : bytes(inventory.freeDisk),
        ),
        ...fact(
          'Xcode',
          (inventory?.xcodes ?? []).map(({ version }) => version).join(', '),
          true,
        ),
        ...fact('Tools', nodeTools(inventory?.tools ?? {}), true),
        ...fact('Makes VMs with', [...makers].join(', ')),
        ...print,
      ]
    }
    case 'account': {
      const { account } = subject
      const names: Readonly<Record<string, string>> = PROVIDERS
      return [
        ...fact('Provider', names[account.provider] ?? account.provider),
        ...fact('Spent this month', spentBy(account.id, budget)),
        ...fact(
          'Budget, all accounts',
          budget == null ? undefined : `$${budget.monthly}`,
        ),
        ...fact(
          'Pools',
          objects.filter(
            ({ kind, parent }) =>
              parent === object.id &&
              (kind === 'vmPool' || kind === 'browserPool'),
          ).length,
        ),
      ]
    }
    case 'pool': {
      const { pool } = subject
      const made = pool.machines.length + (pool.testMachines ?? 0)
      const counts = pool.browsers
      return [
        ...on,
        ...fact('Machines', `${made} of at most ${pool.maxNodes}`),
        ...fact(
          'Machine size',
          sizeLine(pool.size, pool.cpus, pool.memoryGb),
          true,
        ),
        ...fact('Base image', pool.image),
        ...fact('Region', pool.region, true),
        ...fact('Labels', pool.labels.join(', '), true),
        ...BROWSER_SETS.flatMap((set) =>
          fact(
            BROWSER_SET_LABELS[set],
            counts == null || counts[set] === 0
              ? undefined
              : `${browsers(counts[set])} a machine`,
          ),
        ),
        ...fact('Browser', pool.browserProbe?.browser?.replace('/', ' ')),
        ...fact('Cost', poolPrice(pool)),
        ...retiring(pool),
      ]
    }
    case 'machine': {
      const { pool, machine, node } = subject
      const of = (counts: Record<BrowserSet, number>): number =>
        BROWSER_SETS.reduce((all, set) => all + counts[set], 0)
      return [
        ...on,
        ...fact('Runs', node?.stage),
        ...fact(
          'Browsers',
          machine.browsers == null
            ? undefined
            : `${of(machine.browsers.leased)} of ${of(machine.browsers.offered)} in use`,
        ),
        ...fact('Size', sizeLine(pool.size, pool.cpus, pool.memoryGb), true),
        ...fact('VM ID', machine.name, true),
      ]
    }
    case 'vm': {
      const { vm } = subject
      const at = now.getTime()
      const { idle, idleOf: most } = idleOf(vm, at)
      return [
        ...on,
        ...fact('Size', sizeLine(vm.size, vm.cores, vm.memoryGb), true),
        ...fact('Running', duration(at - vm.createdAt)),
        ...fact(
          'Ends in',
          // Its time no longer ends one that is being removed.
          vm.state === 'destroying' ? undefined : duration(vm.expiresAt - at),
        ),
        ...fact('Idle', most == null ? idle : `${idle} of ${most}`),
        ...fact('VM ID', vm.id, true),
      ]
    }
    case 'browsers': {
      const { offered } = subject
      const used = offered.filter(({ lease }) => lease != null).length
      const sets = offered.map(setOf)
      return [
        ...on,
        ...fact('In use', `${used} of ${offered.length}`),
        ...BROWSER_SETS.flatMap((set) => {
          const count = sets.filter((one) => one === set).length
          return fact(
            BROWSER_SET_LABELS[set],
            count === 0 ? undefined : browsers(count),
          )
        }),
      ]
    }
    case 'device': {
      const { device } = subject
      if (isBrowser(device)) {
        const mesh = nodeOf(device)
        const runsOn =
          topology?.nodes.find(({ meshName }) => meshName === mesh) ??
          (topology?.master.meshName === mesh ? topology.master : undefined)
        return [
          ...on,
          ...fact('Runs on', runsOn?.name ?? mesh),
          ...fact('Set', BROWSER_SET_LABELS[setOf(device)]),
          ...fact('Device ID', device.id, true),
        ]
      }
      const type = typeOf(device)
      return [
        ...on,
        ...fact('Type', type),
        ...fact('Model', device.model),
        ...fact(
          'System',
          device.osVersion == null || device.osVersion === ''
            ? undefined
            : `${typeOf({ id: '', platform: device.platform })} ${device.osVersion}`,
        ),
        ...fact('Wi-Fi address', device.address?.ipv4, true),
        ...fact('Device ID', device.id, true),
      ]
    }
  }
}

/** What one account spent this month; none from a master that does not say. */
export const spentBy = (
  account: string,
  budget: CloudBudget | undefined,
): string | undefined =>
  budget?.byAccount == null
    ? undefined
    : dollars(budget.byAccount[account]?.total ?? 0)

/** A page with more about an object, and what opening it there is called. */
export interface Place {
  to: string
  label: string
  /** Which of the navigation's pages it is, whose permission it needs. */
  page: string
}

const SETTINGS: Place = {
  to: '/settings',
  label: 'Open Settings',
  page: 'settings',
}
const CLOUD: Place = { to: '/cloud', label: 'Open in Cloud', page: 'cloud' }
const DEVICES: Place = {
  to: '/test-devices',
  label: 'Open in Test devices',
  page: 'testDevices',
}
const nodePlace = (node: NodeCard): Place => ({
  to: `/nodes#node-${node.id}`,
  label: 'Open in Nodes',
  page: 'nodes',
})

/** The page that has more about it. */
export function placeOf(subject: Subject): Place | undefined {
  switch (subject.kind) {
    case 'master':
      return SETTINGS
    case 'node':
      // One that Cloud made is managed there.
      return subject.node.managedBy === 'cloud'
        ? CLOUD
        : nodePlace(subject.node)
    case 'machine':
      return subject.node == null ? CLOUD : nodePlace(subject.node)
    case 'account':
    case 'pool':
      return CLOUD
    case 'vm':
      // The VMs tab lists only the viewer's own, unless they manage every one,
      // and then they may read what each is for.
      return subject.vm.purpose == null
        ? undefined
        : {
            to: '/test-devices?tab=vms',
            label: 'Open in VMs',
            page: 'testDevices',
          }
    default:
      return DEVICES
  }
}
