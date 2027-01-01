// A cluster for the Topology page's tests, every part of it made up: a
// master with a worker inside it, nodes, a host, cloud accounts, a build
// pool and a browser pool, temporary VMs and test devices of every kind.
import type {
  Pool,
  Topology,
  TopologyMaster,
  TopologyVm,
} from '../../shared/api/index.js'
import type { EngineDevice } from '../../shared/api/testDevices.js'
import {
  hostNode,
  linuxNode,
  nodeReading,
  NOW,
  pool,
  workerNode,
} from './nodes.js'

export const topologyMaster = (
  fields: Partial<TopologyMaster> = {},
): TopologyMaster => ({
  fingerprint: 'fp-master',
  name: 'example-master',
  meshName: 'mesh-master',
  system: { os: 'darwin', version: '26.1', arch: 'arm64' },
  version: '0.6.0',
  ...fields,
})

export const topologyVm = (fields: Partial<TopologyVm> = {}): TopologyVm => ({
  id: 'tm-1',
  pool: 'example-build',
  provider: 'digitalocean example-cloud',
  state: 'ready',
  platform: { os: 'linux', version: '24.04', arch: 'x64' },
  size: '',
  cores: 4,
  memoryGb: 8,
  createdAt: NOW - 60_000,
  expiresAt: NOW + 3_600_000,
  mine: true,
  purpose: 'example tests',
  ...fields,
})

export const lease = (holder?: string): NonNullable<EngineDevice['lease']> => ({
  ...(holder == null ? {} : { holder }),
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
})

export const phone = (fields: Partial<EngineDevice> = {}): EngineDevice => ({
  id: 'phone-1@mesh-mac',
  localId: 'phone-1',
  platform: 'ios',
  kind: 'device',
  name: 'Example phone',
  model: 'Example 15',
  state: 'online',
  ...fields,
})

export const browser = (
  id: string,
  node: string,
  fields: Partial<EngineDevice> = {},
): EngineDevice => ({
  id: `${id}@${node}`,
  localId: id,
  platform: 'web',
  name: id,
  state: 'online',
  ...fields,
})

export const buildPool = (fields: Partial<Pool> = {}): Pool =>
  pool({
    name: 'example-build',
    account: 'example-cloud',
    machines: [{ id: 11, state: 'creating' }],
    ...fields,
  })

export const browserPool = (fields: Partial<Pool> = {}): Pool =>
  pool({
    name: 'example-browsers',
    account: 'example-cloud',
    browsers: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
    maxNodes: 8,
    testMachines: 1,
    machines: [
      { id: 21, state: 'ready', fingerprint: 'fp-browsers' },
      { id: 22, state: 'pairing' },
    ],
    ...fields,
  })

/** The whole of it, as an administrator reads it. */
export const topology = (fields: Partial<Topology> = {}): Topology => ({
  master: topologyMaster(),
  nodes: [
    hostNode({ fingerprint: 'fp-host', name: 'example-host' }),
    workerNode({
      fingerprint: 'fp-mac',
      name: 'example-mac',
      meshName: 'mesh-mac',
      monitor: nodeReading(),
    }),
    linuxNode({
      fingerprint: 'fp-browsers',
      name: 'example-browsers-21',
      meshName: 'mesh-browsers',
      monitor: nodeReading({ cpuPercent: 41.6 }),
    }),
  ],
  accounts: [
    { id: 'example-cloud', name: 'Example cloud', provider: 'digitalocean' },
    { id: 'example-farm', name: 'Example farm', provider: 'aws' },
  ],
  deviceFarmAccount: 'example-farm',
  pools: [buildPool(), browserPool()],
  vms: [topologyVm()],
  hidden: [],
  ...fields,
})

/** The engine's devices, free and leased. */
export const devices = (): EngineDevice[] => [
  phone(),
  phone({
    id: 'tablet@mesh-master',
    localId: 'tablet',
    platform: 'android',
    name: 'Example tablet',
  }),
  phone({ id: 'df-1@mesh-master', localId: 'df-1', name: 'Rented phone' }),
  browser('web-1', 'mesh-mac', { lease: lease('sub-a') }),
  browser('web-2', 'mesh-mac'),
  browser('web-3', 'mesh-browsers', { lease: lease('sub-b') }),
  browser('web-4', 'mesh-browsers'),
]
