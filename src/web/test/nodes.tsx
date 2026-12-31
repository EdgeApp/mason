// The Nodes and Cloud pages under test: a cluster's answers (paired nodes,
// the cloud host and nodes, pools, the budget, accounts, catalogs, node
// types and the host setting), and the app opened at either for a role.
import assert from 'node:assert/strict'
import { act, fireEvent, within } from '@testing-library/react'
import type { CloudAccountView, CloudCatalog } from '../../shared/api/cloud.js'
import type { ConditionerView } from '../../shared/api/conditioners.js'
import type {
  CloudMachine,
  NodeCard,
  Pool,
  PoolMachine,
} from '../../shared/api/nodes.js'
import type { BrowserCounts } from '../../shared/api/testDevices.js'
import type {
  LoadPoint,
  TestMachineMonitor,
  TestMachineSpend,
} from '../../shared/api/testMachines.js'
import type { Role } from '../../shared/permissions.js'
import type {
  ProxmoxFacts,
  TartFacts,
  VmHostView,
} from '../../shared/api/vmHosts.js'
import {
  nodeInfo,
  renderApp,
  sessionFor,
  shellReplies,
  until,
  type Reply,
} from './render.js'

export const NOW = Date.now()

/** What a node last said of how busy it is: a 64 GB computer, 61% of its disk in use. */
export const nodeReading = (
  fields: Partial<TestMachineMonitor> = {},
): TestMachineMonitor => ({
  at: NOW - 20_000,
  cpuPercent: 12.4,
  cpuPeakPercent: 48.2,
  load: [1.9, 2.8, 2.44],
  memoryUsedBytes: 5.4 * 2 ** 30,
  memoryTotalBytes: 64 * 2 ** 30,
  diskUsedBytes: 61e9,
  diskTotalBytes: 100e9,
  receivedKbps: 26.2,
  sentKbps: 1700,
  ...fields,
})

/** An hour of readings, one every 2 minutes, the last one `nodeReading`'s: `count` of them, `received` kbps in each. */
export const nodeHour = (count = 30, received = 26.2): LoadPoint[] =>
  Array.from({ length: count }, (_, n) => [
    (count - 1 - n) * 120 + 20,
    n === count - 1 ? 12.4 : 40 + n,
    8.4,
    received,
    1700,
  ])

/** A worker, a busy Linux one, as `GET /api/v2/nodes` lists it. */
export const workerNode = (fields: Partial<NodeCard> = {}): NodeCard => ({
  id: 1,
  fingerprint: 'mldsa65:bern',
  role: 'worker',
  host: '192.168.1.20',
  port: 9310,
  name: 'bern',
  type: 'macos-arm64',
  labels: ['setup', 'mac-signing'],
  slots: 2,
  workspaceRoots: [],
  version: '0.6.0',
  addedAt: NOW - 86_400_000,
  lastSeen: NOW,
  connected: true,
  status: 'idle',
  checklist: [
    { id: 'xcode', title: 'Xcode 26.1 installed', done: true },
    { id: 'android', title: 'Accept the Android SDK licences', done: false },
  ],
  inventory: {
    version: '0.6.0',
    os: 'macos',
    osVersion: '15.1',
    arch: 'arm64',
    freeDisk: 120_400_000_000,
    xcodes: [{ version: '26.1' }, { version: '16.4' }],
    tools: {
      node: ['24.1'],
      java: ['21'],
      ruby: ['3.3'],
      cocoapods: { version: '1.16.2' },
      rust: [],
    },
  },
  ...fields,
})

/** A busy Linux worker with no Xcode and no checklist. */
export const linuxNode = (fields: Partial<NodeCard> = {}): NodeCard =>
  workerNode({
    id: 2,
    fingerprint: 'mldsa65:android',
    name: 'mason-android-1771',
    type: 'linux-x64',
    labels: ['android'],
    slots: 1,
    status: 'busy',
    stage: 'ec24b917 build-android',
    checklist: [],
    inventory: {
      os: 'linux',
      osVersion: '24.04',
      arch: 'x64',
      freeDisk: 48_200_000_000,
      xcodes: [],
      tools: { node: ['24.1'] },
    },
    ...fields,
  })

/** A host paired by hand. */
export const hostNode = (fields: Partial<NodeCard> = {}): NodeCard =>
  workerNode({
    id: 3,
    fingerprint: 'mldsa65:host',
    role: 'host',
    name: 'builds',
    type: '',
    labels: [],
    slots: 0,
    checklist: [],
    status: 'offline',
    inventory: undefined,
    ...fields,
  })

/** A UDM conditioner the master paired, read a moment ago, both bridges hooked. */
export const conditionerView = (
  fields: Partial<ConditionerView> = {},
): ConditionerView => ({
  id: 1,
  name: 'UDM lab',
  host: '10.10.7.1',
  port: 10443,
  certHash: 'q0lW0iT9wJ3S8x9Pq2X8m5bQe1a6dVjzK4yR7uN2c0E',
  version: '2.0.0',
  interfaces: [
    { name: 'br5', ssid: 'test1', present: true, hooked: true },
    { name: 'br6', ssid: 'test2', present: true, hooked: true },
  ],
  activeCount: 1,
  maxSlots: 64,
  addedAt: NOW - 86_400_000,
  // From when the view is made, so "now" holds however long the suite has run.
  lastSeen: Date.now() - 20_000,
  lastError: null,
  ...fields,
})

/** The cloud host, ready, with a DNS name and a Space. */
export const cloudHost = (
  fields: Partial<CloudMachine> = {},
): CloudMachine => ({
  name: 'builds',
  account: 'do-main',
  region: 'sfo3',
  size: 's-1vcpu-1gb',
  image: 'ubuntu-24-04-x64',
  state: 'ready',
  address: '203.0.113.5',
  version: '0.6.0',
  origin: 'https://builds.example.com',
  dns_domain: 'example.com',
  dns_name: 'builds',
  space_bucket: 'mason-builds',
  space_region: 'sfo3',
  space_pending: 0,
  labels: [],
  certificate: 'trusted',
  ...fields,
})

/** A permanent cloud node. */
export const cloudNode = (
  fields: Partial<CloudMachine> = {},
): CloudMachine => ({
  name: 'android-builder',
  account: 'do-main',
  region: 'sfo3',
  size: 's-4vcpu-8gb',
  state: 'ready',
  address: '164.92.4.77',
  version: '0.6.0',
  node_type: 'linux-x64',
  labels: ['android'],
  certificate: 'internal',
  ...fields,
})

/** A DigitalOcean pool with one machine. */
export const pool = (fields: Partial<Pool> = {}): Pool => ({
  name: 'linux-cloud',
  type: 'linux-x86',
  account: 'do-main',
  provider: 'digitalocean',
  region: 'sfo3',
  size: 's-2vcpu-4gb',
  image: 'ubuntu-24-04-x64',
  labels: ['setup'],
  maxNodes: 3,
  slots: 1,
  ttlMinutes: 60,
  maxHoursPerNode: 24,
  machines: [{ id: 48213, state: 'ready', address: '164.92.1.18' }],
  ...fields,
})

/** A NoMac pool, pairing. */
export const macPool = (fields: Partial<Pool> = {}): Pool =>
  pool({
    name: 'macos-cloud',
    type: 'macos-arm64',
    account: 'nomac',
    provider: 'nomac',
    region: 'nomac',
    size: 'standard',
    image: 'macos',
    maxNodes: 1,
    maxHoursPerNode: 8,
    machines: [{ id: 382594, state: 'pairing' }],
    ...fields,
  })

/** macmini's facts: an M1 Max with 10 cores and 64 GB, Tart installed, two images pulled. */
export const tartFacts = (fields: Partial<TartFacts> = {}): TartFacts => ({
  backend: 'tart',
  tartVersion: '2.43.0',
  brew: true,
  cores: 10,
  freeCores: 10,
  memoryGb: 64,
  subscribableGb: 58,
  freeMemoryGb: 58,
  keptGb: 6,
  diskGb: 465,
  freeDiskGb: 212.4,
  macosGuests: 0,
  maxMacosGuests: 2,
  vms: [],
  images: [
    {
      id: 'ubuntu',
      label: 'Ubuntu',
      os: 'linux',
      ref: 'ghcr.io/cirruslabs/ubuntu:24.04',
      minDiskGb: 20,
      pulled: true,
    },
    {
      id: 'macos-tahoe-base',
      label: 'macOS Tahoe',
      os: 'darwin',
      ref: 'ghcr.io/cirruslabs/macos-tahoe-base:latest',
      minDiskGb: 50,
      pulled: true,
    },
    {
      id: 'macos-sequoia-base',
      label: 'macOS Sequoia',
      os: 'darwin',
      ref: 'ghcr.io/cirruslabs/macos-sequoia-base:latest',
      minDiskGb: 50,
      pulled: false,
    },
  ],
  ...fields,
})

/** lanpve2's facts: set up, 10 of 16 cores and 30 GB left by its other VMs, one template. */
export const proxmoxFacts = (
  fields: Partial<ProxmoxFacts> = {},
): ProxmoxFacts => ({
  backend: 'proxmox',
  pveVersion: '9.1.2',
  node: 'lanpve2',
  cluster: null,
  arch: 'x64',
  setUp: true,
  storage: 'local-zfs',
  bridge: 'vmbr0',
  storages: [
    {
      id: 'local-zfs',
      type: 'zfspool',
      images: true,
      totalGb: 899,
      freeGb: 512,
    },
    { id: 'local', type: 'dir', images: false, totalGb: 99, freeGb: 80 },
    { id: 'tank', type: 'zfspool', images: true, totalGb: 3600, freeGb: 3000 },
  ],
  bridges: ['vmbr0', 'vmbr1'],
  cores: 16,
  freeCores: 10,
  maxCpus: 10,
  memoryGb: 64,
  subscribableGb: 30,
  freeMemoryGb: 30,
  keptGb: 34,
  zfsCacheGb: 6,
  diskGb: 899,
  freeDiskGb: 512.6,
  vms: [],
  images: [
    {
      id: '109',
      label: 'Ubuntu 24.04',
      os: 'linux',
      ref: 'mason-ubuntu-2404',
      minDiskGb: 3.5,
      pulled: true,
    },
  ],
  distros: [
    { distro: 'ubuntu-24.04', label: 'Ubuntu 24.04', made: true },
    { distro: 'debian-13', label: 'Debian 13', made: false },
  ],
  ...fields,
})

/** A Mac worker that hosts Tart VMs. */
export const macHost = (fields: Partial<VmHostView> = {}): VmHostView => ({
  fingerprint: 'fp-macmini',
  name: 'macmini',
  online: true,
  facts: tartFacts(),
  ...fields,
})

/** A Proxmox node that hosts VMs. */
export const proxmoxHost = (fields: Partial<VmHostView> = {}): VmHostView => ({
  fingerprint: 'fp-lanpve2',
  name: 'lanpve2',
  online: true,
  facts: proxmoxFacts(),
  ...fields,
})

/** A pool of Linux VMs on macmini, one machine ready. */
export const localPool = (fields: Partial<Pool> = {}): Pool =>
  pool({
    name: 'linux-local',
    type: 'linux-arm64',
    account: 'host:fp-macmini',
    provider: 'tart',
    region: 'local',
    size: '2c-2g-20d',
    image: 'ubuntu',
    cpus: 2,
    memoryGb: 2,
    diskGb: 20,
    maxNodes: 2,
    machines: [
      {
        id: 4,
        state: 'ready',
        address: 'vm:mason-pool-ab-linux-local-4',
        name: 'mason-pool-ab-linux-local-4',
      },
      { id: 5, state: 'creating' },
    ],
    ...fields,
  })

/** A pool on lanpve2. */
export const proxmoxPool = (fields: Partial<Pool> = {}): Pool =>
  pool({
    name: 'pve-local',
    type: 'linux-x64',
    account: 'host:fp-lanpve2',
    provider: 'proxmox',
    region: 'local',
    size: '2c-4g-30d',
    image: '109',
    cpus: 2,
    memoryGb: 4,
    diskGb: 30,
    maxNodes: 1,
    machines: [],
    ...fields,
  })

/** Every set's count: these, the rest 0. */
export const counts = (some: Partial<BrowserCounts> = {}): BrowserCounts => ({
  generic: 0,
  gpu: 0,
  videoDecode: 0,
  hevc: 0,
  ...some,
})

/** A browser pool machine, ready, offering and leasing these browsers. */
export const browserMachine = (
  offered: Partial<BrowserCounts>,
  leased: Partial<BrowserCounts> = {},
  fields: Partial<PoolMachine> = {},
): PoolMachine => ({
  id: 7,
  state: 'ready',
  address: 'vm:mason-pool-ab-pve-browsers-7',
  name: 'mason-pool-ab-pve-browsers-7',
  browsers: { offered: counts(offered), leased: counts(leased) },
  ...fields,
})

/** A browser pool on lanpve2: 2 Generic browsers per machine, one machine with one leased, not yet probed. */
export const browserPool = (fields: Partial<Pool> = {}): Pool =>
  proxmoxPool({
    name: 'pve-browsers',
    type: 'browsers',
    labels: [],
    maxNodes: 2,
    browsers: counts({ generic: 2 }),
    machines: [browserMachine({ generic: 2 }, { generic: 1 })],
    ...fields,
  })

/** A DigitalOcean account an administrator keyed. */
export const doAccount = (
  fields: Partial<CloudAccountView> = {},
): CloudAccountView => ({
  id: 'do-main',
  name: 'DigitalOcean',
  provider: 'digitalocean',
  key: { set: true },
  adminKeyed: true,
  ...fields,
})

/** A NoMac account. */
export const nomacAccount = (
  fields: Partial<CloudAccountView> = {},
): CloudAccountView => ({
  id: 'nomac',
  name: 'NoMac',
  provider: 'nomac',
  key: { set: true },
  adminKeyed: true,
  mostMacs: 10,
  ...fields,
})

/** A DigitalOcean catalog. */
export const catalog: CloudCatalog = {
  regions: [
    { slug: 'sfo3', name: 'San Francisco 3' },
    { slug: 'nyc3', name: 'New York 3' },
  ],
  sizes: [
    {
      slug: 's-1vcpu-1gb',
      description: '1 vCPU · 1 GB',
      priceMonthly: 6,
      regions: ['sfo3', 'nyc3'],
    },
    {
      slug: 's-2vcpu-4gb',
      description: '2 vCPU · 4 GB',
      priceMonthly: 24,
      regions: ['sfo3', 'nyc3'],
    },
    {
      slug: 's-4vcpu-8gb',
      description: '4 vCPU · 8 GB',
      priceMonthly: 48,
      regions: ['nyc3'],
    },
  ],
  images: [
    { slug: 'ubuntu-24-04-x64', name: 'Ubuntu 24.04 (LTS) x64' },
    { slug: 'debian-12-x64', name: 'Debian 12 x64' },
  ],
}

/** The `nodeTypes` area. */
export const nodeTypes = {
  'macos-arm64': {
    software: {
      xcode: ['26.1', '16.4'],
      node: '24',
      brew: { formulae: ['cocoapods', 'fastlane'], casks: ['temurin'] },
      docker: true,
    },
    settings: {},
    diskThresholdGb: 40,
  },
  'linux-x64': { software: {}, settings: {}, diskThresholdGb: 40 },
}

export const PATHS = {
  nodes: '/api/v2/nodes',
  conditioners: '/api/v2/conditioners',
  hosts: '/api/v2/cloud/hosts',
  cloudNodes: '/api/v2/cloud/nodes',
  pools: '/api/v2/cloud/pools',
  budget: '/api/v2/cloud/budget',
  accounts: '/api/v2/cloud/accounts',
  types: '/api/v2/settings/nodeTypes',
  host: '/api/v2/settings/host',
  node: '/api/v2/node',
  catalog: '/api/v2/cloud/accounts/do-main/catalog',
  domains: '/api/v2/cloud/accounts/do-main/domains',
  vmHosts: '/api/v2/cloud/vm-hosts',
  spend: '/api/v2/test-machines/spend',
} as const

/** The master's release, for the install commands. */
export const RELEASE = { repository: 'EdgeApp/mason', version: '0.6.0' }

/** Who spent the month's budget: nobody, or these. */
export const spendAnswer = (
  fields: Partial<TestMachineSpend> = {},
): TestMachineSpend => ({
  month: '2027-01',
  by: 'key',
  rows: [],
  total: 0,
  snapshots: { count: 0, dollars: 0, included: true },
  ...fields,
})

/** A cluster with two workers, a ready cloud host, a cloud node and two pools. */
export const nodesReplies = (
  extra: Record<string, Reply> = {},
): Record<string, Reply> => ({
  [PATHS.nodes]: [workerNode(), linuxNode()],
  [PATHS.hosts]: [cloudHost()],
  [PATHS.cloudNodes]: [cloudNode()],
  [PATHS.pools]: [pool(), macPool()],
  [PATHS.budget]: { monthly: 200 },
  [PATHS.spend]: spendAnswer(),
  [PATHS.accounts]: [doAccount(), nomacAccount()],
  [PATHS.vmHosts]: [],
  [PATHS.types]: nodeTypes,
  [PATHS.host]: { origin: 'https://builds.example.com' },
  [PATHS.node]: nodeInfo('master', { release: RELEASE }),
  [PATHS.catalog]: catalog,
  [PATHS.domains]: ['example.com', 'example.org'],
  ...extra,
})

/** The app at a page for a role, with these answers. */
const openAt =
  (path: string) =>
  (
    extra: Record<string, Reply> = {},
    role: Role = 'admin',
  ): ReturnType<typeof renderApp> =>
    renderApp({
      node: nodeInfo('master'),
      path,
      replies: shellReplies(role, 'master', nodesReplies(extra)),
    })

/** The app at /nodes, or at /cloud, for a role, with these answers. */
export const openNodes = openAt('/nodes')
export const openCloud = openAt('/cloud')

/** The Labels fields in a sheet: the buttons that are on, and what Other labels holds. */
export const labelsShown = (
  scope: HTMLElement,
): { offered: string[]; on: string[]; other: string } => {
  const buttons = within(
    within(scope).getByRole('group', { name: 'Labels' }),
  ).getAllByRole('button')
  const names = (of: HTMLElement[]): string[] =>
    of.map((button) => button.textContent ?? '')
  return {
    offered: names(buttons),
    on: names(
      buttons.filter(
        (button) => button.getAttribute('aria-pressed') === 'true',
      ),
    ),
    other:
      within(scope).getByLabelText<HTMLInputElement>(/^Other labels/).value,
  }
}

/** Turns on just the buttons `on`, and types `other` in Other labels. */
export function setLabels(
  scope: HTMLElement,
  on: string[],
  other: string,
): void {
  fireEvent.change(within(scope).getByLabelText(/^Other labels/), {
    target: { value: other },
  })
  for (const name of labelsShown(scope).offered)
    if (labelsShown(scope).on.includes(name) !== on.includes(name))
      fireEvent.click(within(scope).getByRole('button', { name }))
}

/** The `Reveal` a thing is in. */
export const revealOf = (element: Element): HTMLElement =>
  element.closest<HTMLElement>('.m-grow')!

/** The growth of the `Reveal` round an error, which jsdom does not run: held until it is ended or cancelled. */
export const growths = (): {
  /** Whether an open `Reveal` is growing when it is asked. */
  runs: (now: boolean) => void
  end: () => Promise<void>
  cancel: () => Promise<void>
  /** How many are waited for. */
  waiting: () => number
  undo: () => void
} => {
  const prototype = window.Element.prototype
  let running = true
  let waits: Array<{ end: () => void; cancel: () => void }> = []
  prototype.getAnimations = function (this: Element): Animation[] {
    if (!running || !this.matches('.m-grow--reach[data-open]')) return []
    const other = { transitionProperty: 'opacity' }
    const growth = {
      transitionProperty: 'grid-template-rows',
      get finished(): Promise<void> {
        return new Promise((resolve, reject) =>
          waits.push({ end: resolve, cancel: () => reject(new Error('cut')) }),
        )
      },
    }
    return [other, growth] as unknown as Animation[]
  }
  const all = async (how: 'end' | 'cancel'): Promise<void> => {
    const now = waits
    waits = []
    await act(async () => {
      for (const wait of now) wait[how]()
    })
  }
  return {
    runs: (now): void => {
      running = now
    },
    end: async (): Promise<void> => {
      running = false
      await all('end')
      running = true
    },
    cancel: async (): Promise<void> => await all('cancel'),
    waiting: (): number => waits.length,
    undo: (): void => void Reflect.deleteProperty(prototype, 'getAnimations'),
  }
}

/** What is scrolled into view, which jsdom cannot do. */
export const scrolls = (): { shown: Element[]; undo: () => void } => {
  const shown: Element[] = []
  const prototype = window.HTMLElement.prototype
  const real = Object.getOwnPropertyDescriptor(prototype, 'scrollIntoView')
  prototype.scrollIntoView = function (this: HTMLElement): void {
    shown.push(this)
  }
  return {
    shown,
    undo: (): void => {
      if (real == null) Reflect.deleteProperty(prototype, 'scrollIntoView')
      else Object.defineProperty(prototype, 'scrollIntoView', real)
    },
  }
}

/**
 * What `change` takes away collapses first: its Reveal is leaving with its
 * content still drawn, and once it has settled `gone` holds.
 */
export async function collapses(
  reveal: HTMLElement,
  change: () => void,
  gone: () => boolean,
): Promise<void> {
  reveal.style.transitionDuration = '220ms'
  change()
  await until(() => reveal.hasAttribute('data-leaving'), 'it collapsing')
  assert(!gone(), 'its content still drawn')
  fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
  await until(gone, 'it gone')
}

/** Whether a thing is in a `Resize`'s keyed swap, so what replaces it cross-fades. */
export const swaps = (element: Element): boolean =>
  element.closest('.m-resize > .m-swap') != null

/** A reply that never answers: a read or a request still under way. */
export const pending = (): Promise<Response> =>
  new Promise<Response>(() => undefined)

/** A reply held until the test answers it: a request seen busy, then done. */
export function held(): {
  reply: (url: string, init: RequestInit) => Promise<Response>
  body: () => unknown
  answer: (status: number, body: unknown) => void
} {
  let answer: (response: Response) => void = () => undefined
  let sent: unknown
  return {
    reply: (_url, init): Promise<Response> => {
      sent = JSON.parse(String(init.body ?? 'null'))
      return new Promise<Response>((resolve) => {
        answer = resolve
      })
    },
    body: (): unknown => sent,
    answer: (status, body): void =>
      answer(new Response(JSON.stringify(body), { status })),
  }
}

/** Whether a button shows its busy state. */
export const isBusy = (button: HTMLElement): boolean =>
  button.getAttribute('aria-busy') === 'true'

/** The app at a page for a manager whose session lacks these permissions. */
const openWithout =
  (open: typeof openNodes) =>
  (
    missing: string[],
    extra: Record<string, Reply> = {},
  ): ReturnType<typeof renderApp> => {
    const session = sessionFor('manager')
    return open({
      '/api/v2/session': {
        ...session,
        permissions: session.permissions.filter(
          (permission) => !missing.includes(permission),
        ),
      },
      ...extra,
    })
  }
export const openNodesWithout = openWithout(openNodes)
export const openCloudWithout = openWithout(openCloud)
