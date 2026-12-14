import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  type Cleaner,
} from 'cleaners'

/** A pool account on a VM host: `host:<fingerprint>`. */
export const HOST_ACCOUNT = 'host:'

/** The fingerprint of a `host:<fingerprint>` account. */
export const hostOf = (
  account: string | null | undefined,
): string | undefined =>
  account?.startsWith(HOST_ACCOUNT) === true
    ? account.slice(HOST_ACCOUNT.length)
    : undefined

/** `GET /api/v2/cloud/vm-hosts`: the nodes that can host VMs, managers only. */
export const VM_HOSTS_PATH = '/api/v2/cloud/vm-hosts'
/** `POST /api/v2/cloud/vm-hosts/:fingerprint/tart`: installs Tart (and Homebrew first). */
export const vmHostTartPath = (fingerprint: string): string =>
  `${VM_HOSTS_PATH}/${encodeURIComponent(fingerprint)}/tart`
/** `POST /api/v2/cloud/vm-hosts/:fingerprint/proxmox`: sets Proxmox up for Mason. */
export const vmHostProxmoxPath = (fingerprint: string): string =>
  `${VM_HOSTS_PATH}/${encodeURIComponent(fingerprint)}/proxmox`
/** `POST /api/v2/cloud/vm-hosts/:fingerprint/templates`: makes a Proxmox template. */
export const vmHostTemplatesPath = (fingerprint: string): string =>
  `${VM_HOSTS_PATH}/${encodeURIComponent(fingerprint)}/templates`
/**
 * `PUT /api/v2/cloud/vm-hosts/:fingerprint/wan/:ip` with `{ mac }` adds one
 * of a Proxmox node's public addresses or changes its virtual MAC; `DELETE`
 * removes it.
 */
export const vmHostWanPath = (fingerprint: string, ip: string): string =>
  `${VM_HOSTS_PATH}/${encodeURIComponent(fingerprint)}/wan/${encodeURIComponent(ip)}`

/** A VM on a host, Mason's or not, as the host counts it. */
export interface VmLedgerEntry {
  name: string
  os: 'linux' | 'darwin'
  /** A stopped VM holds no CPUs or memory. */
  cpus: number
  memoryMb: number
  running: boolean
  /** Whether Mason made it. */
  mason: boolean
  /** A Proxmox VM's id. */
  vmid?: number
  /** The node's public addresses a Proxmox VM holds. */
  wanIps?: string[]
}

/** The fewest vCPUs and GB of memory Tart runs a macOS VM with. */
export const MACOS_LEAST = { cpus: 2, memoryGb: 4 } as const

/** An image a pool or test machine on a VM host may start from. */
export interface VmImageOffer {
  /** Tart: the catalog id; Proxmox: the template's VM id. */
  id: string
  label: string
  os: 'linux' | 'darwin'
  /** Tart: the registry reference `tart pull` takes; Proxmox: the template's name. */
  ref: string
  /** The smallest disk a VM of it may have: the image's own disk once pulled. */
  minDiskGb: number
  pulled: boolean
}

/** What a Mac reports as a VM host. */
export interface TartFacts {
  backend: 'tart'
  /** Null until Tart is installed. */
  tartVersion: string | null
  /** Whether Homebrew is installed (Tart's installer installs it first when not). */
  brew: boolean
  cores: number
  freeCores: number
  /** Physical memory, whole GB. */
  memoryGb: number
  /** The most one VM can have with none running. */
  subscribableGb: number
  /** The most a new VM can have now. */
  freeMemoryGb: number
  /** Kept for the host, Mason and the VMs already running. */
  keptGb: number
  diskGb: number
  freeDiskGb: number
  macosGuests: number
  maxMacosGuests: number
  vms: VmLedgerEntry[]
  images: VmImageOffer[]
}

/** A storage on a Proxmox node, as Mason may use it. */
export interface ProxmoxStorage {
  id: string
  type: string
  /** Holds VM disks. */
  images: boolean
  totalGb: number
  freeGb: number
}

/** A Linux distribution Mason can make a Proxmox template of. */
export interface ProxmoxDistroOffer {
  distro: string
  label: string
  /** Whether the node has Mason's template of it. */
  made: boolean
}

/** What a Proxmox VE node reports as a VM host. */
export interface ProxmoxFacts {
  backend: 'proxmox'
  pveVersion: string
  /** The node's name in Proxmox. */
  node: string
  /** The cluster's name; null on a node of its own. */
  cluster: string | null
  arch: 'x64' | 'arm64'
  /** Whether Set up Proxmox has run: Mason's user, pool, token and snippets storage. */
  setUp: boolean
  /** The storage and bridge chosen at setup; null before. */
  storage: string | null
  bridge: string | null
  storages: ProxmoxStorage[]
  bridges: string[]
  cores: number
  freeCores: number
  /** vCPUs a Mason VM may have while the node's other VMs hold theirs. */
  maxCpus: number
  /** Physical memory, whole GB. */
  memoryGb: number
  /** The most one Mason VM can have while the node's other VMs run and no Mason VM does. */
  subscribableGb: number
  /** The most a new VM can have now. */
  freeMemoryGb: number
  /** Kept for Proxmox, the ZFS cache, Mason and the VMs already running. */
  keptGb: number
  /** The ZFS cache limit, whole GB (0 without ZFS). */
  zfsCacheGb: number
  /** The VM storage's size and free space. */
  diskGb: number
  freeDiskGb: number
  vms: VmLedgerEntry[]
  /** Mason's templates on the node. */
  images: VmImageOffer[]
  /** The distributions Add template offers. */
  distros: ProxmoxDistroOffer[]
  /** The node's public addresses; null without any (and absent from a node before them). */
  wan?: ProxmoxWanFacts | null
}

/** A Proxmox node's public addresses, each with its virtual MAC, on its public bridge. */
export interface ProxmoxWanFacts {
  bridge: string
  /** The node's own address and prefix on the bridge; null while no VM may get an address (`refusal`). */
  cidr: string | null
  gateway: string | null
  addresses: Array<{ ip: string; mac: string }>
  /**
   * Why no VM gets an address now: the bridge no longer holds the default
   * route, or the datacenter firewall or its ebtables option is off. Null
   * when one can; absent from a node before it.
   */
  refusal?: string | null
}

export type VmHostFacts = TartFacts | ProxmoxFacts

/** `POST …/vm-hosts/:fingerprint/proxmox`'s body. */
export interface ProxmoxSetupRequest {
  storage: string
  bridge: string
}

/** `PUT …/vm-hosts/:fingerprint/wan/:ip`'s body. */
export interface ProxmoxWanRequest {
  mac: string
}

/** `POST …/vm-hosts/:fingerprint/proxmox`, `…/templates` and `…/wan/:ip`'s answer. */
export interface ProxmoxStepResult {
  ok: boolean
  error?: string
  /** What was done, one line each. */
  steps: string[]
  facts?: VmHostFacts
}

/** Who holds one of a VM host's public addresses. */
export type VmHostAddressHolder =
  /** No one: a machine may lease it. */
  | { kind: 'free' }
  /** A test machine's lease. */
  | { kind: 'test'; id: string }
  /** A pool machine's lease: the pool's name and the machine's id. */
  | { kind: 'pool'; pool: string; id: string }
  /** A pool address pair's, kept for the requests that name or label it. */
  | { kind: 'pair'; name: string }
  /** A VM on the node that holds it with no lease, Mason's or not. */
  | { kind: 'outside'; vmid?: number }

/** One of a Proxmox node's public addresses, with its virtual MAC and holder. */
export interface VmHostAddress {
  ip: string
  mac: string
  holder: VmHostAddressHolder
}

/** A node that can host VMs, as `GET /api/v2/cloud/vm-hosts` lists it. */
export interface VmHostView {
  fingerprint: string
  name: string
  online: boolean
  /** Fresh from the node when it is online; its last report otherwise. */
  facts: VmHostFacts
  /** A Proxmox node's public addresses and who holds each, from its stored facts and the leases. */
  addresses?: VmHostAddress[]
}

/** `POST …/vm-hosts/:fingerprint/tart`'s answer. */
export interface TartInstallResult {
  ok: boolean
  error?: string
  log: string
  facts?: VmHostFacts
}

const asNullableString = asEither(asString, asNull)

export const asVmLedgerEntry = asObject<VmLedgerEntry>({
  name: asString,
  os: asValue('linux', 'darwin'),
  cpus: asNumber,
  memoryMb: asNumber,
  running: asBoolean,
  mason: asBoolean,
  vmid: asOptional(asNumber),
  wanIps: asOptional(asArray(asString)),
})

export const asVmImageOffer = asObject<VmImageOffer>({
  id: asString,
  label: asString,
  os: asValue('linux', 'darwin'),
  ref: asString,
  minDiskGb: asNumber,
  pulled: asBoolean,
})

export const asTartFacts = asObject<TartFacts>({
  backend: asValue('tart'),
  tartVersion: asNullableString,
  brew: asBoolean,
  cores: asNumber,
  freeCores: asNumber,
  memoryGb: asNumber,
  subscribableGb: asNumber,
  freeMemoryGb: asNumber,
  keptGb: asNumber,
  diskGb: asNumber,
  freeDiskGb: asNumber,
  macosGuests: asNumber,
  maxMacosGuests: asNumber,
  vms: asArray(asVmLedgerEntry),
  images: asArray(asVmImageOffer),
})

export const asProxmoxStorage = asObject<ProxmoxStorage>({
  id: asString,
  type: asString,
  images: asBoolean,
  totalGb: asNumber,
  freeGb: asNumber,
})

export const asProxmoxDistroOffer = asObject<ProxmoxDistroOffer>({
  distro: asString,
  label: asString,
  made: asBoolean,
})

export const asProxmoxWanFacts = asObject<ProxmoxWanFacts>({
  bridge: asString,
  cidr: asNullableString,
  gateway: asNullableString,
  addresses: asArray(asObject({ ip: asString, mac: asString })),
  refusal: asOptional(asNullableString),
})

export const asProxmoxFacts = asObject<ProxmoxFacts>({
  backend: asValue('proxmox'),
  pveVersion: asString,
  node: asString,
  cluster: asNullableString,
  arch: asValue('x64', 'arm64'),
  setUp: asBoolean,
  storage: asNullableString,
  bridge: asNullableString,
  storages: asArray(asProxmoxStorage),
  bridges: asArray(asString),
  cores: asNumber,
  freeCores: asNumber,
  maxCpus: asNumber,
  memoryGb: asNumber,
  subscribableGb: asNumber,
  freeMemoryGb: asNumber,
  keptGb: asNumber,
  zfsCacheGb: asNumber,
  diskGb: asNumber,
  freeDiskGb: asNumber,
  vms: asArray(asVmLedgerEntry),
  images: asArray(asVmImageOffer),
  distros: asArray(asProxmoxDistroOffer),
  // A node from before addresses reports none.
  wan: asOptional<ProxmoxWanFacts | null>(asProxmoxWanFacts, null),
})

export const asVmHostFacts: Cleaner<VmHostFacts> = asEither(
  asTartFacts,
  asProxmoxFacts,
)

export const asVmHostAddressHolder: Cleaner<VmHostAddressHolder> = asEither(
  asObject({ kind: asValue('free') }),
  asObject({ kind: asValue('test'), id: asString }),
  asObject({ kind: asValue('pool'), pool: asString, id: asString }),
  asObject({ kind: asValue('pair'), name: asString }),
  asObject({ kind: asValue('outside'), vmid: asOptional(asNumber) }),
)

export const asVmHostAddress = asObject<VmHostAddress>({
  ip: asString,
  mac: asString,
  holder: asVmHostAddressHolder,
})

export const asVmHostView = asObject<VmHostView>({
  fingerprint: asString,
  name: asString,
  online: asBoolean,
  facts: asVmHostFacts,
  addresses: asOptional(asArray(asVmHostAddress)),
})
export const asVmHostViews = asArray(asVmHostView)

export const asTartInstallResult = asObject<TartInstallResult>({
  ok: asBoolean,
  error: asOptional(asString),
  log: asString,
  facts: asOptional(asVmHostFacts),
})

export const asProxmoxStepResult = asObject<ProxmoxStepResult>({
  ok: asBoolean,
  error: asOptional(asString),
  steps: asArray(asString),
  facts: asOptional(asVmHostFacts),
})
