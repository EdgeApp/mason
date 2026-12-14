import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { publicKeyPin } from '../node/certificate.js'
import type {
  ProxmoxConfig,
  ProxmoxNodeInfo,
  ProxmoxPublicBridge,
  ProxmoxVm,
} from '../vmhost/proxmox.js'
import {
  distroById,
  firewallRefusal,
  ISO_DIR,
  MASON_TAG,
  PROXMOX_POOL,
  PROXMOX_USER,
  SNIPPETS_DIR,
  netsOf,
  SNIPPETS_STORAGE,
  sumFor,
  type ProxmoxFirewall,
  type ProxmoxNet,
} from '../vmhost/proxmoxCatalog.js'
import type { HelperContext } from './catalog.js'

/** A refusal the helper answers as such, not as a failure. */
export class ProxmoxRefused extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** A VM name the worker gives: the only snippets the helper writes. */
const VM_NAME = /^mason-[a-z0-9][a-z0-9-]{0,99}$/
/** The most user data one snippet holds. */
const SNIPPET_MAX_BYTES = 1024 * 1024
/** The most a token file holds: a few hundred bytes, with addresses. */
const TOKEN_FILE_MAX_BYTES = 1024 * 1024
/** The cluster file system. */
const PVE = '/etc/pve'
/** The kernel's network interfaces. */
const SYS_NET = '/sys/class/net'

const pveDir = (context: HelperContext): string => context.paths.pve ?? PVE

/** The public-key pin of the certificate pveproxy serves. */
function apiCertPin(context: HelperContext): string {
  // An uploaded or ACME certificate, which pveproxy serves instead of pve-ssl.pem.
  const proxy =
    context.paths.pveProxyCert ??
    path.join(pveDir(context), 'local', 'pveproxy-ssl.pem')
  return publicKeyPin(
    readFileSync(
      existsSync(proxy)
        ? proxy
        : (context.paths.pveCert ??
            path.join(pveDir(context), 'local', 'pve-ssl.pem')),
    ),
  )
}

/**
 * A VM's current config, from the cluster file system's copy that root
 * reads directly: only the lines before the first `[section]`, so neither
 * its `[PENDING]` changes nor a snapshot's are taken for its own.
 */
function vmConfig(
  context: HelperContext,
  node: string,
  vmid: number,
): Record<string, string> {
  let text: string
  try {
    text = readFileSync(
      path.join(pveDir(context), 'nodes', node, 'qemu-server', `${vmid}.conf`),
      'utf8',
    )
  } catch {
    return {}
  }
  const config: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (line.startsWith('[')) break
    const entry = /^([a-z][a-z0-9_-]*):\s*(.*)$/i.exec(line)
    if (entry != null) config[entry[1]!] = entry[2]!.trim()
  }
  return config
}

/** A VM's interfaces, read from its config file: no process per VM. */
const netsReader =
  (context: HelperContext, node: string) =>
  (vmid: number): ProxmoxNet[] =>
    netsOf(vmConfig(context, node, vmid))

/**
 * The datacenter firewall's `[OPTIONS]` from `firewall/cluster.fw`, with
 * Proxmox's defaults for a missing key: `enable` off and `ebtables` on.
 */
function clusterFirewall(context: HelperContext): ProxmoxFirewall {
  let text = ''
  try {
    text = readFileSync(
      path.join(pveDir(context), 'firewall', 'cluster.fw'),
      'utf8',
    )
  } catch {
    // No file: every option has its default.
  }
  let section = ''
  const options = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const header = /^\[([^\]]+)\]/.exec(line)
    if (header != null) {
      section = header[1]!.trim().toUpperCase()
      continue
    }
    const option = /^([a-z_]+)\s*:\s*(\S+)/i.exec(line)
    if (section === 'OPTIONS' && option != null)
      options.set(option[1]!.toLowerCase(), option[2]!)
  }
  return {
    enable: options.get('enable') === '1',
    ebtables: options.get('ebtables') !== '0',
  }
}

/** The bridge with the default route (`gateway`) and a physical port; null when none. */
function publicBridgeOf(bridges: BridgeEntry[]): ProxmoxPublicBridge | null {
  const entry = bridges.find(
    (bridge) =>
      (bridge.gateway ?? '') !== '' &&
      (bridge.bridge_ports ?? '').trim() !== '' &&
      (bridge.cidr ?? '') !== '',
  )
  return entry == null
    ? null
    : { iface: entry.iface, cidr: entry.cidr!, gateway: entry.gateway! }
}

/** Whether a storage's `nodes` list (none means every node) has this node. */
const onNode = (nodes: string | undefined, node: string): boolean =>
  nodes == null || nodes.trim() === '' || nodes.split(',').includes(node)

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !NAME.test(value))
    throw new ProxmoxRefused(`${what} must be a Proxmox name`)
  return value
}

async function pvesh<T>(context: HelperContext, args: string[]): Promise<T> {
  const { stdout } = await context.run('pvesh', [
    ...args,
    '--output-format',
    'json',
  ])
  return JSON.parse(stdout === '' ? 'null' : stdout) as T
}

/** This node's name and its cluster's, from the cluster status every node has. */
async function whereAmI(
  context: HelperContext,
): Promise<{ node: string; cluster: string | null }> {
  const status = await pvesh<
    Array<{ type: string; name: string; local?: number }>
  >(context, ['get', '/cluster/status'])
  const node = status.find(
    (entry) => entry.type === 'node' && entry.local === 1,
  )
  if (node == null) throw new Error('Proxmox did not say which node this is')
  return {
    node: node.name,
    cluster: status.find((entry) => entry.type === 'cluster')?.name ?? null,
  }
}

type ListedVm = {
  vmid: number
  name?: string
  status: string
  template?: number
  cpus?: number
  maxmem?: number
  maxdisk?: number
  tags?: string
}

/** The node's own list of its VMs, as Mason reads them; `members` are in Mason's pool. */
function vmsOf(
  listed: ListedVm[],
  members: Set<number | undefined>,
  nets: (vmid: number) => ProxmoxNet[],
): ProxmoxVm[] {
  return listed
    .filter((vm) => vm.vmid != null)
    .map((vm) => ({
      vmid: Number(vm.vmid),
      name: vm.name ?? `vm${vm.vmid}`,
      status: vm.status,
      template: Number(vm.template ?? 0) === 1,
      cpus: vm.cpus ?? 0,
      maxmem: vm.maxmem ?? 0,
      maxdisk: vm.maxdisk ?? 0,
      tags: vm.tags ?? '',
      ...(members.has(Number(vm.vmid)) ? { pool: PROXMOX_POOL } : {}),
      nets: nets(Number(vm.vmid)),
    }))
    .sort((a, b) => a.vmid - b.vmid)
}

const storagesOf = (
  storages: Array<{
    storage: string
    type: string
    content?: string
    total?: number
    avail?: number
    active?: number
  }>,
): ProxmoxNodeInfo['storages'] =>
  storages.map((entry) => ({
    storage: entry.storage,
    type: entry.type,
    content: entry.content ?? '',
    total: entry.total ?? 0,
    avail: entry.avail ?? 0,
    active: Boolean(entry.active),
  }))

/**
 * What a VM's fit and address are checked against while the worker holds
 * the node's lock: the node's VMs with their networks, its storages and
 * bridges, read at once by three `pvesh` whatever the number of VMs, and
 * the datacenter firewall's options.
 */
export async function proxmoxCapacity(
  args: Record<string, unknown>,
  context: HelperContext,
): Promise<
  Pick<ProxmoxNodeInfo, 'vms' | 'storages' | 'firewall' | 'publicBridge'>
> {
  if (context.platform !== 'linux')
    throw new ProxmoxRefused('This computer is not a Proxmox node')
  const node = text(args.node, 'node')
  const [listed, storages, bridges] = await Promise.all([
    pvesh<ListedVm[]>(context, ['get', `/nodes/${node}/qemu`]),
    pvesh<Parameters<typeof storagesOf>[0]>(context, [
      'get',
      `/nodes/${node}/storage`,
    ]),
    pvesh<BridgeEntry[]>(context, bridgesRead(node)),
  ])
  // A fit counts every VM, Mason's or not, so pool membership is not read.
  return {
    vms: vmsOf(listed, new Set(), netsReader(context, node)),
    storages: storagesOf(storages),
    firewall: clusterFirewall(context),
    publicBridge: publicBridgeOf(bridges),
  }
}

/**
 * The node's VMs (every one, Mason's or not), storages and bridges, and
 * whether Mason's user, pool and snippets storage exist: what Mason's own
 * token cannot read.
 */
export async function proxmoxLedger(
  context: HelperContext,
): Promise<ProxmoxNodeInfo> {
  return (await readLedger(context)).info
}

/** A bridge as the node lists it: a Linux bridge, an OVS bridge or an SDN vnet. */
interface BridgeEntry {
  iface: string
  type?: string
  /** Its own address with the prefix, when it has one. */
  cidr?: string
  /** Set on the interface that holds the default route. */
  gateway?: string
  /** Its ports, space-separated. */
  bridge_ports?: string
}

/** The node's bridges, vnets included. */
const bridgesRead = (node: string): string[] => [
  'get',
  `/nodes/${node}/network`,
  '--type',
  'any_bridge',
]

/** The ledger, with the node's bridge entries as it listed them. */
async function readLedger(
  context: HelperContext,
): Promise<{ info: ProxmoxNodeInfo; bridges: BridgeEntry[] }> {
  if (context.platform !== 'linux')
    throw new ProxmoxRefused('This computer is not a Proxmox node')
  const { node, cluster } = await whereAmI(context)
  const { stdout: version } = await context.run('pveversion', [])
  // The node's own list reads each VM's config, so a VM made or turned into
  // a template a moment ago is as it is now; /cluster/resources lags until
  // the status daemon's next pass.
  const listed = await pvesh<ListedVm[]>(context, [
    'get',
    `/nodes/${node}/qemu`,
  ])
  const storages = await pvesh<Parameters<typeof storagesOf>[0]>(context, [
    'get',
    `/nodes/${node}/storage`,
  ])
  const bridges = await pvesh<BridgeEntry[]>(context, bridgesRead(node))
  const users = await pvesh<Array<{ userid: string }>>(context, [
    'get',
    '/access/users',
  ])
  const pools = await pvesh<Array<{ poolid: string }>>(context, [
    'get',
    '/pools',
  ])
  const hasPool = pools.some((entry) => entry.poolid === PROXMOX_POOL)
  const members = new Set(
    hasPool
      ? (
          (
            await pvesh<{ members?: Array<{ vmid?: number }> }>(context, [
              'get',
              `/pools/${PROXMOX_POOL}`,
            ])
          ).members ?? []
        ).map((member) => member.vmid)
      : [],
  )
  const vms = vmsOf(listed, members, netsReader(context, node))
  const configured = await pvesh<
    Array<{ storage: string; nodes?: string; path?: string }>
  >(context, ['get', '/storage'])
  const snippets = configured.find(
    (entry) => entry.storage === SNIPPETS_STORAGE,
  )
  const snippetsDir = context.paths.snippets ?? SNIPPETS_DIR
  const info: ProxmoxNodeInfo = {
    pveVersion: /pve-manager\/([0-9.]+)/.exec(version)?.[1] ?? version.trim(),
    node,
    cluster,
    vms,
    storages: storagesOf(storages),
    bridges: bridges.map((entry) => entry.iface).sort(),
    user: users.some((entry) => entry.userid === PROXMOX_USER),
    pool: hasPool,
    // Cluster-wide, so on another node it may exist without this one.
    // At root's own directory: one at an earlier path is set up again.
    snippets:
      snippets != null &&
      onNode(snippets.nodes, node) &&
      snippets.path === snippetsDir,
    pin: apiCertPin(context),
    publicBridge: publicBridgeOf(bridges),
    firewall: clusterFirewall(context),
  }
  return { info, bridges }
}

/**
 * Where a token is granted the use of a bridge: an SDN vnet's own path in
 * its zone, and a plain bridge's in the local network.
 */
async function bridgeAclPath(
  context: HelperContext,
  bridges: BridgeEntry[],
  bridge: string,
): Promise<string> {
  if (bridges.find((entry) => entry.iface === bridge)?.type !== 'vnet')
    return `/sdn/zones/localnetwork/${bridge}`
  const { zone } = await pvesh<{ zone?: unknown }>(context, [
    'get',
    `/cluster/sdn/vnets/${bridge}`,
  ])
  if (typeof zone !== 'string' || !NAME.test(zone))
    throw new ProxmoxRefused(`${bridge} is an SDN vnet in no zone`)
  return `/sdn/zones/${zone}/${bridge}`
}

/** Storages whose disks are files: a linked clone there needs a qcow2 base disk. */
const FILE_STORAGES = new Set(['dir', 'nfs', 'cifs', 'glusterfs'])

/** A command run as the service's user, with only that user's rights. */
const AS_USER = { asUser: true } as const

/**
 * The snippets storage's directory and its `snippets`, made root's own and
 * 0700: anything else there (a link, another's directory) is refused.
 */
function snippetDirs(context: HelperContext): string {
  const root = context.paths.snippets ?? SNIPPETS_DIR
  for (const dir of [root, path.join(root, 'snippets')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      stat.uid !== (process.getuid?.() ?? 0)
    )
      throw new ProxmoxRefused(`${dir} is not root's own directory`)
    chmodSync(dir, 0o700)
  }
  return root
}

/** The snippet file of a VM named in `args.name`. */
function snippetFile(context: HelperContext, value: unknown): string {
  if (typeof value !== 'string' || !VM_NAME.test(value))
    throw new ProxmoxRefused('name must be a Mason VM name')
  return path.join(snippetDirs(context), 'snippets', `${value}.yaml`)
}

/**
 * Writes a Mason VM's cloud-init user data as its snippet, for Proxmox to
 * read as root: a new file in root's own directory, renamed into place.
 */
export function proxmoxSnippetWrite(
  args: Record<string, unknown>,
  context: HelperContext,
): null {
  const file = snippetFile(context, args.name)
  const data = args.data
  if (typeof data !== 'string' || Buffer.byteLength(data) > SNIPPET_MAX_BYTES)
    throw new ProxmoxRefused('data must be user data of at most 1 MiB')
  const temporary = `${file}.${randomBytes(6).toString('hex')}.new`
  writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, file)
  return null
}

/** Removes a Mason VM's snippet; one that is not there is removed already. */
export function proxmoxSnippetRemove(
  args: Record<string, unknown>,
  context: HelperContext,
): null {
  rmSync(snippetFile(context, args.name), { force: true })
  return null
}

function workerDir(context: HelperContext, value: unknown): string {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    value.includes('\0')
  )
    throw new ProxmoxRefused('dir must be an absolute path')
  const stat = lstatSync(value, { throwIfNoEntry: false })
  if (stat == null || !stat.isDirectory() || stat.isSymbolicLink())
    throw new ProxmoxRefused(`${value} is not a directory`)
  if (stat.uid !== context.user.uid)
    throw new ProxmoxRefused(`${value} is not ${context.user.name}'s`)
  return value
}

/**
 * Sets Proxmox up for Mason, changing only what is missing: Mason's user
 * and pool, the node's token with its grants (on the user too, since a
 * separated token has only what both hold), the `mason-snippets` storage,
 * and the token file the worker reads. The secret never leaves the node.
 */
export async function proxmoxSetup(
  args: Record<string, unknown>,
  context: HelperContext,
): Promise<{ steps: string[] }> {
  const dir = workerDir(context, args.dir)
  const storage = text(args.storage, 'storage')
  const bridge = text(args.bridge, 'bridge')
  const { info, bridges } = await readLedger(context)
  const node = info.node
  const store = info.storages.find((entry) => entry.storage === storage)
  if (store == null || !store.content.split(',').includes('images'))
    throw new ProxmoxRefused(
      `${storage} is not a storage for VM disks on ${node}`,
    )
  if (!info.bridges.includes(bridge))
    throw new ProxmoxRefused(`${bridge} is not a bridge on ${node}`)
  const tokenFile = path.join(dir, 'proxmox-token')
  const kept = readTokenFile(context, tokenFile)
  // A VM without a public address on the public bridge would send with a
  // MAC the provider does not know.
  if (
    kept?.wan != null &&
    kept.wan.addresses.length > 0 &&
    (bridge === kept.wan.bridge || bridge === info.publicBridge?.iface)
  )
    throw new ProxmoxRefused(
      `${bridge} holds ${node}'s public addresses; choose a private bridge`,
    )
  const bridgePath = await bridgeAclPath(context, bridges, bridge)
  const steps: string[] = []
  if (!info.user) {
    await context.run('pveum', [
      'user',
      'add',
      PROXMOX_USER,
      '--comment',
      'Mason',
    ])
    steps.push(`Added the user ${PROXMOX_USER}`)
  }
  if (!info.pool) {
    await context.run('pveum', [
      'pool',
      'add',
      PROXMOX_POOL,
      '--comment',
      'Mason pool and test-machine VMs',
    ])
    steps.push(`Added the pool ${PROXMOX_POOL}`)
  }
  const snippetsDir = snippetDirs(context)
  if (!info.snippets) {
    // Storage is cluster-wide: a second node adds itself to the list.
    const existing = (
      await pvesh<Array<{ storage: string; nodes?: string; path?: string }>>(
        context,
        ['get', '/storage'],
      )
    ).find((entry) => entry.storage === SNIPPETS_STORAGE)
    // Mason writes snippets only to root's own directory: one at another
    // path (made by hand, or by an unreleased build in Mason's user's home)
    // would have Proxmox read files Mason never wrote, and moving it would
    // leave its VMs' snippets behind.
    if (existing?.path != null && existing.path !== snippetsDir)
      throw new ProxmoxRefused(
        `The storage ${SNIPPETS_STORAGE} is at ${existing.path}, not ${snippetsDir}: remove it (pvesm remove ${SNIPPETS_STORAGE}) once no Mason VM uses it, then set up Proxmox again`,
      )
    if (existing == null) {
      await context.run('pvesm', [
        'add',
        'dir',
        SNIPPETS_STORAGE,
        '--path',
        snippetsDir,
        '--content',
        'snippets',
        '--nodes',
        node,
      ])
      steps.push(`Added the storage ${SNIPPETS_STORAGE} at ${snippetsDir}`)
    } else {
      const nodes = [
        ...(existing.nodes ?? '').split(',').filter((entry) => entry !== ''),
        node,
      ]
      await context.run('pvesm', [
        'set',
        SNIPPETS_STORAGE,
        '--nodes',
        nodes.join(','),
      ])
      steps.push(`Enabled the storage ${SNIPPETS_STORAGE} on ${node}`)
    }
  }
  const tokenId = `${PROXMOX_USER}!${node}`
  const tokens = await pvesh<Array<{ tokenid: string }>>(context, [
    'get',
    `/access/users/${PROXMOX_USER}/token`,
  ])
  const hasToken = tokens.some((entry) => entry.tokenid === node)
  let secret = kept?.tokenId === tokenId && hasToken ? kept.secret : undefined
  if (secret == null) {
    // A token's secret is shown once: one whose secret is lost is replaced.
    if (hasToken)
      await context.run('pveum', [
        'user',
        'token',
        'remove',
        PROXMOX_USER,
        node,
      ])
    const made = await pvesh<{ value: string }>(context, [
      'create',
      `/access/users/${PROXMOX_USER}/token/${node}`,
      '--privsep',
      '1',
      '--comment',
      'Mason worker',
    ])
    secret = made.value
    steps.push(`Made the token ${tokenId}`)
  }
  const acls = await readAcls(context)
  const grants: Array<[string, string]> = [
    [`/pool/${PROXMOX_POOL}`, 'PVEVMAdmin'],
    [`/storage/${storage}`, 'PVEDatastoreUser'],
    [`/storage/${SNIPPETS_STORAGE}`, 'PVEDatastoreUser'],
    [bridgePath, 'PVESDNUser'],
  ]
  for (const [aclPath, role] of grants)
    steps.push(...(await grant(context, acls, aclPath, role, tokenId)))
  // Read again: the worker may have written the file while this ran.
  const current = readTokenFile(context, tokenFile)
  const config: ProxmoxConfig = {
    node,
    tokenId,
    secret,
    pin: info.pin ?? apiCertPin(context),
    storage,
    bridge,
    // The public addresses are proxmox.wan's: setup keeps them.
    ...(current?.wan == null ? {} : { wan: current.wan }),
  }
  if (JSON.stringify(config) !== JSON.stringify(current)) {
    if (kept != null && (kept.storage !== storage || kept.bridge !== bridge))
      steps.push(`Chose the storage ${storage} and the bridge ${bridge}`)
    await writeTokenFile(context, tokenFile, config)
  }
  return { steps }
}

type Acl = { path: string; roleid: string; ugid: string; type: string }

const readAcls = async (context: HelperContext): Promise<Acl[]> =>
  await pvesh<Acl[]>(context, ['get', '/access/acl'])

/**
 * Grants a role on a path to Mason's user and the node's token, unless
 * both hold it: a separated token has only what both hold.
 */
async function grant(
  context: HelperContext,
  acls: Acl[],
  aclPath: string,
  role: string,
  tokenId: string,
): Promise<string[]> {
  const has = (ugid: string): boolean =>
    acls.some(
      (acl) => acl.path === aclPath && acl.roleid === role && acl.ugid === ugid,
    )
  if (has(PROXMOX_USER) && has(tokenId)) return []
  await context.run('pveum', [
    'acl',
    'modify',
    aclPath,
    '--roles',
    role,
    '--users',
    PROXMOX_USER,
    '--tokens',
    tokenId,
  ])
  return [`Granted ${role} on ${aclPath}`]
}

/**
 * The token file Set up Proxmox wrote, or none, with only its own fields.
 * Root reads it from the user's directory, so only as a regular file of the
 * user's with no other name, opened without following a link: a link or a
 * hard link the user put there would hand another file to root's read, and
 * what root read back to the user in the file written next.
 */
function readTokenFile(
  context: HelperContext,
  file: string,
): ProxmoxConfig | undefined {
  let fd: number
  try {
    // Non-blocking, so a FIFO put there cannot hold the helper.
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ProxmoxRefused(`${file} is not a file of ${context.user.name}'s`)
  }
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.uid !== context.user.uid ||
      stat.nlink !== 1 ||
      stat.size > TOKEN_FILE_MAX_BYTES
    )
      throw new ProxmoxRefused(
        `${file} is not a file of ${context.user.name}'s`,
      )
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(fd, 'utf8'))
    } catch {
      return undefined
    }
    if (raw == null || typeof raw !== 'object') return undefined
    const { node, tokenId, secret, pin, storage, bridge, wan } =
      raw as ProxmoxConfig
    return {
      node,
      tokenId,
      secret,
      pin,
      storage,
      bridge,
      ...(wan == null
        ? {}
        : { wan: { bridge: wan.bridge, addresses: wan.addresses } }),
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Writes the token file as the user, into the user's own directory: as
 * root, a link planted there would hand its target to the user. The
 * temporary name is this write's own, made new (`set -C`), so no other
 * writer shares it and no link there is written through.
 */
async function writeTokenFile(
  context: HelperContext,
  file: string,
  config: ProxmoxConfig,
): Promise<void> {
  await context.run(
    'sh',
    [
      '-c',
      'umask 077 && set -C && cat > "$2" && mv -f "$2" "$1"',
      'sh',
      file,
      `${file}.${randomBytes(6).toString('hex')}.new`,
    ],
    { ...AS_USER, input: JSON.stringify(config) },
  )
}

/** An IPv4 address as a number. */
const ipNumber = (ip: string): number =>
  ip.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0)

/** A bridge's or a port's own MAC, from the kernel; none when it says nothing. */
function ownMac(context: HelperContext, iface: string): string | undefined {
  try {
    return readFileSync(
      path.join(context.paths.sysNet ?? SYS_NET, iface, 'address'),
      'utf8',
    )
      .trim()
      .toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Adds one of the node's additional public addresses with the virtual MAC
 * its provider routes it to, changes its MAC, or with `mac: null` removes
 * it, in the token file the worker reads. Nothing on the node's network
 * changes. The first address grants Mason's user and token the public
 * bridge; removing the last revokes only this node's token's entry, since
 * every node's token shares the one user.
 */
export async function proxmoxWan(
  args: Record<string, unknown>,
  context: HelperContext,
): Promise<{ steps: string[] }> {
  if (context.platform !== 'linux')
    throw new ProxmoxRefused('This computer is not a Proxmox node')
  const dir = workerDir(context, args.dir)
  const ip = args.ip
  if (typeof ip !== 'string' || ip === '' || ip.length > 100)
    throw new ProxmoxRefused('ip must be an address')
  const given = args.mac
  if (given !== null && typeof given !== 'string')
    throw new ProxmoxRefused('mac must be a MAC address or null')
  const tokenFile = path.join(dir, 'proxmox-token')
  const kept = readTokenFile(context, tokenFile)
  if (kept == null)
    throw new ProxmoxRefused('Set up Proxmox first: Mason has no token yet')
  const { node } = await whereAmI(context)
  // The token file is the worker user's to rewrite: the token and the
  // bridge a grant names are never read from it, only derived here.
  const tokenId = `${PROXMOX_USER}!${node}`
  const bridges = await pvesh<BridgeEntry[]>(context, bridgesRead(node))
  const pub = publicBridgeOf(bridges)
  const addresses = kept.wan?.addresses ?? []
  // The bridge the addresses are on, kept until the last is removed.
  const was = addresses.length > 0 ? kept.wan?.bridge : undefined
  const listed = addresses.find((entry) => entry.ip === ip)
  const steps: string[] = []
  let next: Array<{ ip: string; mac: string }>
  if (given === null) {
    if (listed == null) return { steps }
    next = addresses.filter((entry) => entry !== listed)
    steps.push(`Removed ${ip}`)
  } else {
    const mac = given.toLowerCase()
    if (pub == null)
      throw new ProxmoxRefused(
        `${node}'s default route is not on a bridge: bridge its public interface first (README, Proxmox)`,
      )
    const bridge = pub.iface
    if (kept.bridge === bridge)
      throw new ProxmoxRefused(
        `VMs without a public address use ${bridge}, the public bridge: choose a private bridge in Set up Proxmox first`,
      )
    // Moving the list would take its addresses from the VMs that hold them
    // on the bridge they are on, unseen.
    if (was != null && was !== bridge)
      throw new ProxmoxRefused(
        `${node}'s public addresses are on ${was}, which no longer holds its default route: remove them first`,
      )
    const [own = '', prefix = '32'] = pub.cidr.split('/')
    const size = 2 ** (32 - Number(prefix))
    const network = Math.floor(ipNumber(own) / size) * size
    const at = isIPv4(ip) ? ipNumber(ip) : -1
    if (
      at <= network ||
      at >= network + size - 1 ||
      ip === own ||
      ip === pub.gateway
    )
      throw new ProxmoxRefused(
        `${ip} is not an address for VMs in ${bridge}'s network ${pub.cidr}`,
      )
    if (
      !/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac) ||
      (parseInt(mac.slice(0, 2), 16) & 1) === 1
    )
      throw new ProxmoxRefused(`${given} is not a unicast MAC address`)
    const ports = (
      bridges.find((entry) => entry.iface === bridge)?.bridge_ports ?? ''
    )
      .split(/\s+/)
      .filter((port) => port !== '')
    for (const iface of [bridge, ...ports])
      if (ownMac(context, iface) === mac)
        throw new ProxmoxRefused(`${mac} is already ${iface}'s own MAC`)
    const other = addresses.find(
      (entry) => entry.ip !== ip && entry.mac === mac,
    )
    if (other != null)
      throw new ProxmoxRefused(
        `${mac} is already the virtual MAC of ${other.ip}`,
      )
    const refusal = firewallRefusal(clusterFirewall(context), node)
    if (refusal != null) throw new ProxmoxRefused(refusal)
    if (listed?.mac === mac) next = addresses
    else if (listed != null) {
      next = addresses.map((entry) => (entry === listed ? { ip, mac } : entry))
      steps.push(`Changed ${ip}'s virtual MAC to ${mac}`)
    } else {
      next = [...addresses, { ip, mac }].sort(
        (a, b) => ipNumber(a.ip) - ipNumber(b.ip),
      )
      steps.push(`Added ${ip} with the virtual MAC ${mac}`)
    }
  }
  // The grant is on the bridge that holds the default route now, for an
  // add or a change. Removing the last revokes it there, unless the list
  // was on another of the node's bridges (its route moved): nothing is
  // revoked then, and a grant left on the bridge that held it is this
  // node's own token's, on its own node.
  const moved =
    was != null &&
    was !== pub?.iface &&
    bridges.some((entry) => entry.iface === was)
  if (pub != null && (given !== null || (next.length === 0 && !moved))) {
    const aclPath = await bridgeAclPath(context, bridges, pub.iface)
    const acls = await readAcls(context)
    if (next.length > 0)
      steps.push(
        ...(await grant(context, acls, aclPath, 'PVESDNUser', tokenId)),
      )
    else if (
      acls.some(
        (acl) =>
          acl.path === aclPath &&
          acl.roleid === 'PVESDNUser' &&
          acl.ugid === tokenId,
      )
    ) {
      // Only this node's token: the user's entry gives every other node's
      // token its own public bridge of the same name.
      await context.run('pveum', [
        'acl',
        'delete',
        aclPath,
        '--roles',
        'PVESDNUser',
        '--tokens',
        tokenId,
      ])
      steps.push(`Revoked PVESDNUser on ${aclPath}`)
    }
  }
  const bridge = was ?? pub?.iface ?? ''
  // Read again, changing only the addresses: Set up Proxmox, or the
  // worker's own pin, may have written the file while this ran.
  const current = readTokenFile(context, tokenFile) ?? kept
  const config: ProxmoxConfig = {
    ...current,
    wan: { bridge, addresses: next },
  }
  if (next.length === 0) delete config.wan
  if (JSON.stringify(config) !== JSON.stringify(current))
    await writeTokenFile(context, tokenFile, config)
  return { steps }
}

/** A file's digest, in hex. */
export async function hashOf(
  file: string,
  hash: 'sha256' | 'sha512',
): Promise<string> {
  const digest = createHash(hash)
  await pipeline(createReadStream(file), digest)
  return digest.digest('hex')
}

/**
 * Makes Mason's template of a distribution: its cloud image, checked
 * against the distribution's sums, imported as the disk of a VM in the
 * `mason` pool that is turned into a template and never booted. A node
 * that has the template keeps it.
 */
export async function proxmoxTemplate(
  args: Record<string, unknown>,
  context: HelperContext,
): Promise<{ steps: string[]; vmid: number }> {
  const distro =
    typeof args.distro === 'string' ? distroById(args.distro) : undefined
  if (distro == null)
    throw new ProxmoxRefused('distro must be one Mason offers')
  const storage = text(args.storage, 'storage')
  const bridge = text(args.bridge, 'bridge')
  // One build of a distribution's template at a time: a second request
  // (a sheet reopened during the download, another manager) gets the
  // first's answer rather than a second download or template.
  const key = `${context.paths.iso ?? ISO_DIR} ${distro.template}`
  const running = templateBuilds.get(key)
  if (running != null) return await running
  const build = buildTemplate(distro, storage, bridge, context).finally(() =>
    templateBuilds.delete(key),
  )
  templateBuilds.set(key, build)
  return await build
}

/** The template builds in flight, by image directory and template name. */
const templateBuilds = new Map<
  string,
  Promise<{ steps: string[]; vmid: number }>
>()

async function buildTemplate(
  distro: NonNullable<ReturnType<typeof distroById>>,
  storage: string,
  bridge: string,
  context: HelperContext,
): Promise<{ steps: string[]; vmid: number }> {
  const info = await proxmoxLedger(context)
  const existing = info.vms.find(
    (vm) => vm.template && vm.name === distro.template,
  )
  if (existing != null)
    return {
      steps: [`${distro.template} is already on ${info.node}`],
      vmid: existing.vmid,
    }
  const file = distro.files[process.arch === 'arm64' ? 'arm64' : 'x64']
  const fetcher = context.fetch ?? fetch
  const sumsResponse = await fetcher(`${distro.base}${distro.sums.file}`)
  if (!sumsResponse.ok)
    throw new Error(`${distro.sums.file} answered ${sumsResponse.status}`)
  const expected = sumFor(await sumsResponse.text(), file)
  if (expected == null) throw new Error(`${distro.sums.file} lists no ${file}`)
  const image = path.join(context.paths.iso ?? ISO_DIR, file)
  const steps: string[] = []
  if (
    !existsSync(image) ||
    (await hashOf(image, distro.sums.hash)) !== expected
  ) {
    mkdirSync(path.dirname(image), { recursive: true })
    // This build's own name, so nothing else writes through it.
    const partial = `${image}.${randomBytes(6).toString('hex')}.part`
    const response = await fetcher(`${distro.base}${file}`)
    if (!response.ok || response.body == null)
      throw new Error(`${file} answered ${response.status}`)
    // A download that fails, or does not match, leaves nothing behind: the
    // next attempt takes a new name.
    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        createWriteStream(partial),
      )
      const got = await hashOf(partial, distro.sums.hash)
      if (got !== expected)
        throw new ProxmoxRefused(
          `${file} does not match ${distro.sums.file}: ${distro.sums.hash} ${got}, expected ${expected}`,
        )
      renameSync(partial, image)
    } catch (error) {
      rmSync(partial, { force: true })
      throw error
    }
    steps.push(`Downloaded ${file} and checked it against ${distro.sums.file}`)
  } else
    steps.push(
      `${file} is already in ${path.dirname(image)} and matches ${distro.sums.file}`,
    )
  const format = FILE_STORAGES.has(
    info.storages.find((entry) => entry.storage === storage)?.type ?? '',
  )
    ? ',format=qcow2'
    : ''
  const qmCreate = async (vmid: number): Promise<void> => {
    await context.run('qm', [
      'create',
      String(vmid),
      '--name',
      distro.template,
      '--pool',
      PROXMOX_POOL,
      '--tags',
      MASON_TAG,
      '--ostype',
      'l26',
      '--scsihw',
      'virtio-scsi-pci',
      '--scsi0',
      `${storage}:0,import-from=${image}${format}`,
      '--ide2',
      `${storage}:cloudinit`,
      '--agent',
      'enabled=1',
      '--vga',
      'std',
      '--net0',
      `virtio,bridge=${bridge}`,
      '--boot',
      'order=scsi0',
    ])
  }
  // Proxmox gives the same next ID to callers that ask together (the
  // worker's own clones): an ID taken meanwhile is asked for again, and a
  // create that failed made nothing to remove.
  let vmid = 0
  for (let attempt = 1; ; attempt++) {
    vmid = Number(
      await pvesh<string | number>(context, ['get', '/cluster/nextid']),
    )
    try {
      await qmCreate(vmid)
      break
    } catch (error) {
      const said = `${(error as { stderr?: string }).stderr ?? ''} ${(error as Error).message}`
      if (attempt >= 3 || !/already exists/i.test(said)) throw error
    }
  }
  try {
    await context.run('qm', ['template', String(vmid)])
  } catch (error) {
    await context
      .run('qm', ['destroy', String(vmid), '--purge', '1'])
      .catch(() => undefined)
    throw error
  }
  steps.push(`Made the template ${distro.template} (${vmid}) on ${storage}`)
  return { steps, vmid }
}
