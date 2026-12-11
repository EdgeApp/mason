import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { publicKeyPin } from '../node/certificate.js'
import type {
  ProxmoxConfig,
  ProxmoxNodeInfo,
  ProxmoxVm,
} from '../vmhost/proxmox.js'
import {
  distroById,
  ISO_DIR,
  MASON_TAG,
  PROXMOX_POOL,
  PROXMOX_USER,
  SNIPPETS_DIR,
  SNIPPETS_STORAGE,
  sumFor,
} from '../vmhost/proxmoxCatalog.js'
import type { HelperContext } from './catalog.js'

/** A refusal the helper answers as such, not as a failure. */
export class ProxmoxRefused extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CERT = '/etc/pve/local/pve-ssl.pem'
/** An uploaded or ACME certificate, which pveproxy serves instead of pve-ssl.pem. */
const PROXY_CERT = '/etc/pve/local/pveproxy-ssl.pem'

/** The public-key pin of the certificate pveproxy serves. */
function apiCertPin(context: HelperContext): string {
  const proxy = context.paths.pveProxyCert ?? PROXY_CERT
  return publicKeyPin(
    readFileSync(existsSync(proxy) ? proxy : (context.paths.pveCert ?? CERT)),
  )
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
 * What a VM's fit is checked against while the worker holds the node's
 * lock: the node's VMs and storages, read at once, and nothing else.
 */
export async function proxmoxCapacity(
  args: Record<string, unknown>,
  context: HelperContext,
): Promise<Pick<ProxmoxNodeInfo, 'vms' | 'storages'>> {
  if (context.platform !== 'linux')
    throw new ProxmoxRefused('This computer is not a Proxmox node')
  const node = text(args.node, 'node')
  const [listed, storages] = await Promise.all([
    pvesh<ListedVm[]>(context, ['get', `/nodes/${node}/qemu`]),
    pvesh<Parameters<typeof storagesOf>[0]>(context, [
      'get',
      `/nodes/${node}/storage`,
    ]),
  ])
  // A fit counts every VM, Mason's or not, so pool membership is not read.
  return { vms: vmsOf(listed, new Set()), storages: storagesOf(storages) }
}

/**
 * The node's VMs (every one, Mason's or not), storages and bridges, and
 * whether Mason's user, pool and snippets storage exist: what Mason's own
 * token cannot read.
 */
export async function proxmoxLedger(
  context: HelperContext,
): Promise<ProxmoxNodeInfo> {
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
  const bridges = await pvesh<Array<{ iface: string }>>(context, [
    'get',
    `/nodes/${node}/network`,
    '--type',
    'any_bridge',
  ])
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
  const vms = vmsOf(listed, members)
  const configured = await pvesh<Array<{ storage: string; nodes?: string }>>(
    context,
    ['get', '/storage'],
  )
  const snippets = configured.find(
    (entry) => entry.storage === SNIPPETS_STORAGE,
  )
  return {
    pveVersion: /pve-manager\/([0-9.]+)/.exec(version)?.[1] ?? version.trim(),
    node,
    cluster,
    vms,
    storages: storagesOf(storages),
    bridges: bridges.map((entry) => entry.iface).sort(),
    user: users.some((entry) => entry.userid === PROXMOX_USER),
    pool: hasPool,
    // Cluster-wide, so on another node it may exist without this one.
    snippets: snippets != null && onNode(snippets.nodes, node),
    pin: apiCertPin(context),
  }
}

/** The worker's `vmhost` directory: a real directory its user owns. */
/** A command run as the service's user, with only that user's rights. */
const AS_USER = { asUser: true } as const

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
  const info = await proxmoxLedger(context)
  const node = info.node
  const store = info.storages.find((entry) => entry.storage === storage)
  if (store == null || !store.content.split(',').includes('images'))
    throw new ProxmoxRefused(
      `${storage} is not a storage for VM disks on ${node}`,
    )
  if (!info.bridges.includes(bridge))
    throw new ProxmoxRefused(`${bridge} is not a bridge on ${node}`)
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
  const snippetsDir = context.paths.snippets ?? SNIPPETS_DIR
  const snippetFiles = path.join(snippetsDir, 'snippets')
  // A VM's user data holds its pairing secret, TLS key or SSH host key:
  // only Mason's user (which writes it) and root (Proxmox) may read it.
  // The directories are in that user's home, so they are made as the
  // user: a link planted there reaches nothing the user could not.
  await context.run('mkdir', ['-p', '-m', '700', snippetFiles], AS_USER)
  await context.run('chmod', ['700', snippetsDir, snippetFiles], AS_USER)
  if (!info.snippets) {
    // Storage is cluster-wide: a second node adds itself to the list.
    const existing = (
      await pvesh<Array<{ storage: string; nodes?: string }>>(context, [
        'get',
        '/storage',
      ])
    ).find((entry) => entry.storage === SNIPPETS_STORAGE)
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
  const tokenFile = path.join(dir, 'proxmox-token')
  const tokenId = `${PROXMOX_USER}!${node}`
  let kept: ProxmoxConfig | undefined
  try {
    kept = JSON.parse(readFileSync(tokenFile, 'utf8')) as ProxmoxConfig
  } catch {
    kept = undefined
  }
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
  const acls = await pvesh<
    Array<{ path: string; roleid: string; ugid: string; type: string }>
  >(context, ['get', '/access/acl'])
  const grants: Array<[string, string]> = [
    [`/pool/${PROXMOX_POOL}`, 'PVEVMAdmin'],
    [`/storage/${storage}`, 'PVEDatastoreUser'],
    [`/storage/${SNIPPETS_STORAGE}`, 'PVEDatastoreUser'],
    [`/sdn/zones/localnetwork/${bridge}`, 'PVESDNUser'],
  ]
  for (const [aclPath, role] of grants) {
    const has = (ugid: string): boolean =>
      acls.some(
        (acl) =>
          acl.path === aclPath && acl.roleid === role && acl.ugid === ugid,
      )
    if (has(PROXMOX_USER) && has(tokenId)) continue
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
    steps.push(`Granted ${role} on ${aclPath}`)
  }
  const config: ProxmoxConfig = {
    node,
    tokenId,
    secret,
    pin: info.pin ?? apiCertPin(context),
    storage,
    bridge,
  }
  if (JSON.stringify(config) !== JSON.stringify(kept)) {
    if (kept != null && (kept.storage !== storage || kept.bridge !== bridge))
      steps.push(`Chose the storage ${storage} and the bridge ${bridge}`)
    // Written as the user, into the user's own directory: as root, a link
    // planted there would hand its target to the user.
    await context.run(
      'sh',
      [
        '-c',
        'umask 077 && rm -f "$1.new" && cat > "$1.new" && mv -f "$1.new" "$1"',
        'sh',
        tokenFile,
      ],
      { ...AS_USER, input: JSON.stringify(config) },
    )
  }
  return { steps }
}

async function hashOf(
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
    const partial = `${image}.part`
    const response = await fetcher(`${distro.base}${file}`)
    if (!response.ok || response.body == null)
      throw new Error(`${file} answered ${response.status}`)
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      createWriteStream(partial),
    )
    const got = await hashOf(partial, distro.sums.hash)
    if (got !== expected) {
      rmSync(partial, { force: true })
      throw new ProxmoxRefused(
        `${file} does not match ${distro.sums.file}: ${distro.sums.hash} ${got}, expected ${expected}`,
      )
    }
    renameSync(partial, image)
    steps.push(`Downloaded ${file} and checked it against ${distro.sums.file}`)
  } else
    steps.push(
      `${file} is already in ${path.dirname(image)} and matches ${distro.sums.file}`,
    )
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
      `${storage}:0,import-from=${image}`,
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
