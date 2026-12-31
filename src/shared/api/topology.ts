// The Topology page's two reads (docs/api.md §8, The topology): the whole
// cluster in one answer, and one machine's last hour of load.
import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'
import { asNodeCard, asPool, type NodeCard, type Pool } from './nodes.js'
import {
  asLoadPoint,
  asTestMachineMonitor,
  type LoadPoint,
  type TestMachineMonitor,
} from './testMachines.js'

/** `GET /api/v2/topology`. */
export const TOPOLOGY_PATH = '/api/v2/topology'
/** `GET /api/v2/topology/load`: one machine's load. */
export const topologyLoadPath = (
  machine: { node: string } | { vm: string } | { master: true },
): string =>
  `${TOPOLOGY_PATH}/load?${
    'node' in machine
      ? `node=${encodeURIComponent(machine.node)}`
      : 'vm' in machine
        ? `vm=${encodeURIComponent(machine.vm)}`
        : 'master=1'
  }`

/** The parts a caller's permissions can leave out. */
export const HIDEABLE = [
  'host',
  'accounts',
  'deviceFarmAccount',
  'pools',
  'vms',
] as const
export type HiddenPart = (typeof HIDEABLE)[number]

/** An operating system and its architecture. */
export interface TopologySystem {
  os: string
  version: string
  arch: string
}

export interface TopologyMaster {
  fingerprint: string
  name: string
  /** Its name in the cluster mesh, once the mesh has one. */
  meshName?: string
  origin?: string
  system: TopologySystem
  /** The Mason version it runs. */
  version: string
  /** How busy its computer is; absent until its first reading. */
  monitor?: TestMachineMonitor
  /** The worker inside its process, when it runs one: it is not among `nodes`. */
  worker?: NodeCard
}

/** What there is to say of the host beyond its node: where it is served, and the machine when Cloud made it. */
export interface TopologyHost {
  origin?: string
  account?: string
  region?: string
  size?: string
}

export interface TopologyAccount {
  id: string
  name: string
  /** `digitalocean`, `nomac` or `aws`. */
  provider: string
}

/** A temporary VM. It never says whose it is, where, or how it is reached. */
export interface TopologyVm {
  id: string
  pool?: string
  /** `digitalocean <account>`, `proxmox host:<fingerprint>` or `fixture`. */
  provider: string
  /** A `TestMachineState`, or one a newer master has. */
  state: string
  platform: TopologySystem
  size: string
  cores: number
  memoryGb: number
  createdAt: number
  readyAt?: number
  expiresAt: number
  initExit?: number
  idleSince?: number
  idleEndsAt?: number
  monitor?: TestMachineMonitor
  /** The caller made it, or an API key of theirs did. */
  mine: boolean
  /** Only on the caller's own, or for one who manages every VM. */
  purpose?: string
}

export interface Topology {
  master: TopologyMaster
  /** Every paired node but the worker inside the master. */
  nodes: NodeCard[]
  host?: TopologyHost
  accounts?: TopologyAccount[]
  /** The account that serves AWS Device Farm, while it is on. */
  deviceFarmAccount?: string
  pools?: Pool[]
  vms?: TopologyVm[]
  /** The parts left out because the caller may not read them. */
  hidden: HiddenPart[]
}

/** One machine's latest reading and its last hour, oldest first. */
export interface TopologyLoad {
  monitor?: TestMachineMonitor
  history: LoadPoint[]
}

const asTopologySystem = asObject<TopologySystem>({
  os: asString,
  version: asString,
  arch: asString,
})

export const asTopologyVm = asObject<TopologyVm>({
  id: asString,
  pool: asOptional(asString),
  provider: asString,
  state: asString,
  platform: asTopologySystem,
  size: asString,
  cores: asNumber,
  memoryGb: asNumber,
  createdAt: asNumber,
  readyAt: asOptional(asNumber),
  expiresAt: asNumber,
  initExit: asOptional(asNumber),
  idleSince: asOptional(asNumber),
  idleEndsAt: asOptional(asNumber),
  monitor: asOptional(asTestMachineMonitor),
  mine: asBoolean,
  purpose: asOptional(asString),
})

export const asTopology = asObject<Topology>({
  master: asObject<TopologyMaster>({
    fingerprint: asString,
    name: asString,
    meshName: asOptional(asString),
    origin: asOptional(asString),
    system: asTopologySystem,
    version: asString,
    monitor: asOptional(asTestMachineMonitor),
    worker: asOptional(asNodeCard),
  }),
  nodes: asArray(asNodeCard),
  host: asOptional(
    asObject<TopologyHost>({
      origin: asOptional(asString),
      account: asOptional(asString),
      region: asOptional(asString),
      size: asOptional(asString),
    }),
  ),
  accounts: asOptional(
    asArray(
      asObject<TopologyAccount>({
        id: asString,
        name: asString,
        provider: asString,
      }),
    ),
  ),
  deviceFarmAccount: asOptional(asString),
  pools: asOptional(asArray(asPool)),
  vms: asOptional(asArray(asTopologyVm)),
  hidden: asArray(asValue(...HIDEABLE)),
})

export const asTopologyLoad = asObject<TopologyLoad>({
  monitor: asOptional(asTestMachineMonitor),
  history: asArray(asLoadPoint),
})
