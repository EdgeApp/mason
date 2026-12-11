/** `GET /api/v2/cloud/vm-hosts`: the nodes that can host VMs, managers only. */
export const VM_HOSTS_PATH = '/api/v2/cloud/vm-hosts'
/** `POST /api/v2/cloud/vm-hosts/:fingerprint/tart`: installs Tart (and Homebrew first). */
export const vmHostTartPath = (fingerprint: string): string =>
  `${VM_HOSTS_PATH}/${encodeURIComponent(fingerprint)}/tart`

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

/** An image a pool or test machine on a Tart host may start from. */
export interface VmImageOffer {
  id: string
  label: string
  os: 'linux' | 'darwin'
  /** The registry reference `tart pull` takes. */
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

export type VmHostFacts = TartFacts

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
