/** A cloud image Mason can make a Proxmox template of. */
export interface ProxmoxDistro {
  distro: string
  label: string
  /** The system and release a test machine made from it is offered as. */
  os: string
  version: string
  /** The template's name on the node. */
  template: string
  /** The image file, by architecture. */
  files: { x64: string; arm64: string }
  /** The directory both the image and its sums file are in. */
  base: string
  /** The distribution's sums file in `base`, and its hash. */
  sums: { file: string; hash: 'sha256' | 'sha512' }
}

/** The distributions **Add template** offers. */
export const PROXMOX_DISTROS: readonly ProxmoxDistro[] = [
  {
    distro: 'ubuntu-24.04',
    label: 'Ubuntu 24.04',
    os: 'ubuntu',
    version: '24.04',
    template: 'mason-ubuntu-2404',
    files: {
      x64: 'noble-server-cloudimg-amd64.img',
      arm64: 'noble-server-cloudimg-arm64.img',
    },
    base: 'https://cloud-images.ubuntu.com/noble/current/',
    sums: { file: 'SHA256SUMS', hash: 'sha256' },
  },
  {
    distro: 'debian-13',
    label: 'Debian 13',
    os: 'debian',
    version: '13',
    template: 'mason-debian-13',
    files: {
      x64: 'debian-13-genericcloud-amd64.qcow2',
      arm64: 'debian-13-genericcloud-arm64.qcow2',
    },
    base: 'https://cloud.debian.org/images/cloud/trixie/latest/',
    // Debian publishes SHA-512 sums only.
    sums: { file: 'SHA512SUMS', hash: 'sha512' },
  },
]

export const distroById = (distro: string): ProxmoxDistro | undefined =>
  PROXMOX_DISTROS.find((entry) => entry.distro === distro)

export const distroByTemplate = (name: string): ProxmoxDistro | undefined =>
  PROXMOX_DISTROS.find((entry) => entry.template === name)

/** The hash a sums file lists for `file`, in either `hash  file` or `hash *file` form. */
export function sumFor(sums: string, file: string): string | undefined {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64,128})\s+\*?(\S+)\s*$/i.exec(line.trim())
    if (match != null && match[2] === file) return match[1]!.toLowerCase()
  }
  return undefined
}

/**
 * The storage Mason keeps VM user data in, and its directory: root's own,
 * outside Mason's user's home, since Proxmox reads each snippet as root.
 * The worker writes and removes snippets only through the helper.
 */
export const SNIPPETS_STORAGE = 'mason-snippets'
export const SNIPPETS_DIR = '/var/lib/mason-snippets'
/** Proxmox's user, pool and tag for Mason. */
export const PROXMOX_USER = 'mason@pve'
export const PROXMOX_POOL = 'mason'
export const MASON_TAG = 'mason'
/** A retired pool machine kept as a template for the next clones. */
export const SNAPSHOT_TAG = 'mason-snapshot'
/** A snapshot replaced by a newer one, deleted once no clone of it remains. */
export const SUPERSEDED_TAG = 'mason-superseded'
/** Where downloaded images go. */
export const ISO_DIR = '/var/lib/vz/template/iso'
