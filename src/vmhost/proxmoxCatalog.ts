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

/** The IP set Proxmox's `ipfilter` reads for a VM's `net0`. */
export const IPFILTER_SET = 'ipfilter-net0'
/** The link's port, which the master reaches a pool VM on through its node. */
export const LINK_PORT = 9310
/** The mesh's port. */
export const MESH_PORT = 9330

/**
 * Why a node cannot give out public addresses while the datacenter
 * firewall is off: its IP and MAC filters are what keep each VM to its own.
 */
export const firewallOff = (node: string): string =>
  `The datacenter firewall is off, so ${node} cannot keep VMs to their own addresses. Turning it on applies its default input policy, DROP, to every node of the cluster: first add accept rules for TCP ${LINK_PORT} from the Mason master and for SSH and 8006 from where you manage the nodes, then turn it on (Datacenter → Firewall → Options)`
export const EBTABLES_OFF =
  "The datacenter firewall's ebtables option is off, so VMs could answer ARP for other addresses"

/** The datacenter firewall's options, as a public address needs them. */
export interface ProxmoxFirewall {
  enable: boolean
  ebtables: boolean
}

/** The refusal a firewall gives a VM with a public address, or none. */
export const firewallRefusal = (
  firewall: ProxmoxFirewall | undefined,
  node: string,
): string | undefined =>
  firewall?.enable !== true
    ? firewallOff(node)
    : !firewall.ebtables
      ? EBTABLES_OFF
      : undefined

/** One of a VM's network interfaces, from its config's `netN` and `ipconfigN`. */
export interface ProxmoxNet {
  bridge: string
  /** Lower case. */
  mac: string
  /** The static address `ipconfigN` gives it; null for DHCP or none. */
  ip: string | null
}

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i

/**
 * A VM's interfaces from the keys of its config: each `netN` as
 * `<model>=<mac>,bridge=<bridge>,…` (or `macaddr=`), with the static
 * address of the same `ipconfigN`.
 */
export function netsOf(config: Record<string, unknown>): ProxmoxNet[] {
  return Object.keys(config)
    .filter((key) => /^net\d+$/.test(key))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
    .flatMap((key) => {
      const value = config[key]
      if (typeof value !== 'string') return []
      let bridge = ''
      let mac = ''
      for (const field of value.split(',')) {
        const [name = '', given = ''] = field.trim().split('=')
        if (name === 'bridge') bridge = given
        else if (name === 'macaddr' || (mac === '' && MAC.test(given)))
          mac = given
      }
      const ipconfig = config[`ipconfig${key.slice(3)}`]
      const ip =
        typeof ipconfig === 'string'
          ? (/(?:^|,)\s*ip=(\d+\.\d+\.\d+\.\d+)(?:\/\d+)?\s*(?:,|$)/.exec(
              ipconfig,
            )?.[1] ?? null)
          : null
      return [{ bridge, mac: mac.toLowerCase(), ip }]
    })
}
