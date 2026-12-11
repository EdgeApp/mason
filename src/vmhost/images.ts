import type { VmImageOffer } from '../shared/api/vmHosts.js'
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
   * The release `latest` is, which a test machine is offered as: only for
   * the images whose release is known (Ubuntu's read from a pulled image's
   * /etc/os-release, macOS's from sw_vers). Others serve pools only.
   */
  version?: string
}

/** Cirrus Labs' images: account `admin`, password `admin`, passwordless sudo. */
export const IMAGE_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'ubuntu',
    label: 'Ubuntu',
    os: 'linux',
    ref: 'ghcr.io/cirruslabs/ubuntu:latest',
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
    version: '26',
  },
  {
    id: 'macos-tahoe-xcode',
    label: 'macOS Tahoe with Xcode',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-tahoe-xcode:latest',
    minDiskGb: 120,
  },
  {
    id: 'macos-sequoia-base',
    label: 'macOS Sequoia',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-sequoia-base:latest',
    minDiskGb: 50,
    version: '15',
  },
  {
    id: 'macos-sequoia-xcode',
    label: 'macOS Sequoia with Xcode',
    os: 'darwin',
    ref: 'ghcr.io/cirruslabs/macos-sequoia-xcode:latest',
    minDiskGb: 120,
  },
]

export const imageById = (id: string): CatalogEntry | undefined =>
  IMAGE_CATALOG.find((entry) => entry.id === id)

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
