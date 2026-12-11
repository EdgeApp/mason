/**
 * What a VM host keeps for itself, applied to every VM it runs
 * (measured on kefir, an M1 Max with 64 GB, in tart-overhead.log):
 */
/** macOS itself: Apple publishes no figure; macOS 26 uses 4–6 GB at idle, cache included. */
export const MACOS_RESERVE_MB = 4096
/** An idle Mason node: node 150 MB plus mason-engine 39 MB, with room. */
export const MASON_RESERVE_MB = 1024
/** Virtualization.framework's own memory beyond a guest's: 58 MB measured, `tart run` 46 MB. */
export const TART_VM_OVERHEAD_MB = 256
/** Apple's licence allows two macOS guests per Mac; Virtualization.framework refuses a third. */
export const MAX_MACOS_GUESTS = 2

/** One VM in a host's ledger, Mason's or not. */
export interface LedgerVm {
  name: string
  os: 'linux' | 'darwin'
  cpus: number
  memoryMb: number
  running: boolean
  /** Whether Mason made it. */
  mason: boolean
}

export interface HostResources {
  cores: number
  memoryMb: number
  diskGb: number
  freeDiskGb: number
}

/** A VM to start: its OS, vCPUs, memory and disk. */
export interface VmShape {
  os: 'linux' | 'darwin'
  cpus: number
  memoryMb: number
  diskGb: number
}

/** A host cannot start a VM now: cores, memory, disk or the macOS limit. */
export class CapacityError extends Error {
  readonly kind = 'capacity'
}

const running = (ledger: LedgerVm[]): LedgerVm[] =>
  ledger.filter((vm) => vm.running)

/**
 * Memory a new VM can have, in MB: physical memory less macOS's and
 * Mason's reserves, the per-VM overhead of every running VM and the new one,
 * and the memory each running VM was given (a macOS guest commits all of it
 * at boot; a Linux guest keeps every page it has touched).
 */
export function freeMemoryMb(
  resources: HostResources,
  ledger: LedgerVm[],
  reserveMb = MACOS_RESERVE_MB + MASON_RESERVE_MB,
  overheadMb = TART_VM_OVERHEAD_MB,
): number {
  const vms = running(ledger)
  return (
    resources.memoryMb -
    reserveMb -
    overheadMb * (vms.length + 1) -
    vms.reduce((sum, vm) => sum + vm.memoryMb, 0)
  )
}

/** Whole GB a new VM can have: `freeMemoryMb` rounded down, never below 0. */
export const wholeGb = (mb: number): number =>
  Math.max(0, Math.floor(mb / 1024))

/** Cores the running VMs leave: their vCPUs may add up to the host's cores, never more. */
export const freeCores = (
  resources: HostResources,
  ledger: LedgerVm[],
): number =>
  resources.cores - running(ledger).reduce((sum, vm) => sum + vm.cpus, 0)

/** Running macOS guests, Mason's or not. */
export const macosGuests = (ledger: LedgerVm[]): number =>
  running(ledger).filter((vm) => vm.os === 'darwin').length

/** Throws `CapacityError` unless the host can start the VM now. */
export function checkFits(
  shape: VmShape,
  resources: HostResources,
  ledger: LedgerVm[],
  reserveMb?: number,
  overheadMb?: number,
): void {
  const cores = freeCores(resources, ledger)
  if (shape.cpus > cores)
    throw new CapacityError(
      `${shape.cpus} vCPUs do not fit: ${cores} of ${resources.cores} cores are free`,
    )
  const memory = freeMemoryMb(resources, ledger, reserveMb, overheadMb)
  if (shape.memoryMb > memory)
    throw new CapacityError(
      `${Math.ceil(shape.memoryMb / 1024)} GB of memory does not fit: ${wholeGb(memory)} GB is free`,
    )
  if (shape.diskGb > resources.freeDiskGb)
    throw new CapacityError(
      `${shape.diskGb} GB of storage does not fit: ${Math.floor(resources.freeDiskGb)} GB is free`,
    )
  if (shape.os === 'darwin' && macosGuests(ledger) >= MAX_MACOS_GUESTS)
    throw new CapacityError(
      `${MAX_MACOS_GUESTS} macOS VMs already run on this host, Apple's limit`,
    )
}

/** Runs one task at a time: the ledger is read and the VM started under it. */
export class Lock {
  private tail: Promise<unknown> = Promise.resolve()
  async run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.catch(() => undefined)
    return await result
  }
}
