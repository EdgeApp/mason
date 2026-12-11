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
}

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
}

export type VmHostFacts = TartFacts | ProxmoxFacts

/** `POST …/vm-hosts/:fingerprint/proxmox`'s body. */
export interface ProxmoxSetupRequest {
  storage: string
  bridge: string
}

/** `POST …/vm-hosts/:fingerprint/proxmox` and `…/templates`' answer. */
export interface ProxmoxStepResult {
  ok: boolean
  error?: string
  /** What was done, one line each. */
  steps: string[]
  facts?: VmHostFacts
}

/** A node that can host VMs, as `GET /api/v2/cloud/vm-hosts` lists it. */
export interface VmHostView {
  fingerprint: string
  name: string
  online: boolean
  /** Fresh from the node when it is online; its last report otherwise. */
  facts: VmHostFacts
}

/** `POST …/vm-hosts/:fingerprint/tart`'s answer. */
export interface TartInstallResult {
  ok: boolean
  error?: string
  log: string
  facts?: VmHostFacts
}
