import { MACOS_LEAST, type VmImageOffer } from '../shared/api/vmHosts.js'
import type { TartListEntry } from './tart.js'

/** A base image a local pool or test machine can start from. */
export type ImageOffer = VmImageOffer

interface CatalogEntry {
  id: string
  label: string
  os: 'linux' | 'darwin'
  ref: string
  /** The disk before the image is pulled; the pulled image's own after. */
  minDiskGb: number
  /**
   * The fewest vCPUs and GB of memory Tart runs it with: a macOS image's
   * `cpuCountMin` and `memorySizeMin`, 2 and 4 GB. 1 and 1 when absent.
   */
  minCpus?: number
  minMemoryGb?: number
  /**
   * The release a test machine is offered as, only for images fixed to
   * one: Ubuntu by its tag, macOS by its name (Tahoe is 26, Sequoia 15).
   * Others serve pools only.
   */
  version?: string
}

/** Cirrus Labs' images: account `admin`, password `admin`, passwordless sudo. */
export const IMAGE_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'ubuntu',
    label: 'Ubuntu',
    os: 'linux',
    ref: 'ghcr.io/cirruslabs/ubuntu:24.04',
    minDiskGb: 20,
    version: '24.04',
  },
  {
    id: 'debian',
    label: 'Debian',
    os: 'linux',
    ref: 'ghcr.io/cirruslabs/debian:latest',
    minDiskGb: 20,
  },
  {
    id: 'fedora',
    label: 'Fedora',
    os: 'linux',
    ref: 'ghcr.io/cirruslabs/fedora:latest',
    minDiskGb: 20,
  },
  {
    id: 'macos-tahoe-base',
    label: 'macOS Tahoe',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-tahoe-base:latest',
    minDiskGb: 50,
    minCpus: MACOS_LEAST.cpus,
    minMemoryGb: MACOS_LEAST.memoryGb,
    version: '26',
  },
  {
    id: 'macos-tahoe-xcode',
    label: 'macOS Tahoe with Xcode',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-tahoe-xcode:latest',
    minDiskGb: 120,
    minCpus: MACOS_LEAST.cpus,
    minMemoryGb: MACOS_LEAST.memoryGb,
  },
  {
    id: 'macos-sequoia-base',
    label: 'macOS Sequoia',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-sequoia-base:latest',
    minDiskGb: 50,
    minCpus: MACOS_LEAST.cpus,
    minMemoryGb: MACOS_LEAST.memoryGb,
    version: '15',
  },
  {
    id: 'macos-sequoia-xcode',
    label: 'macOS Sequoia with Xcode',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-sequoia-xcode:latest',
    minDiskGb: 120,
    minCpus: MACOS_LEAST.cpus,
    minMemoryGb: MACOS_LEAST.memoryGb,
  },
]

export const imageById = (id: string): CatalogEntry | undefined =>
  IMAGE_CATALOG.find((entry) => entry.id === id)

/** The fewest vCPUs and GB of memory an image runs with. */
export const imageMinimums = (
  id: string,
): { cpus: number; memoryGb: number } => {
  const entry = imageById(id)
  return { cpus: entry?.minCpus ?? 1, memoryGb: entry?.minMemoryGb ?? 1 }
}

/** The catalog, with each image's pulled state and, once pulled, its own disk size. */
export function imageOffers(pulled: TartListEntry[]): ImageOffer[] {
  return IMAGE_CATALOG.map((entry) => {
    const local = pulled.find((image) => image.Name === entry.ref)
    return {
      id: entry.id,
      label: entry.label,
      os: entry.os,
      ref: entry.ref,
      minDiskGb: local?.Disk ?? entry.minDiskGb,
      pulled: local != null,
    }
  })
}
