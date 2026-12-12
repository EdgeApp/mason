import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { createCertificate, publicKeyPin } from '../node/certificate.js'
import { distroById } from '../vmhost/proxmoxCatalog.js'
import { perform, Refused, type HelperContext } from './catalog.js'

const fail = (stderr: string): never => {
  throw Object.assign(new Error('Command failed'), { stdout: '', stderr })
}

/** A Proxmox node as root sees it through pvesh, pveum, pvesm and qm. */
class PveNode {
  readonly root = mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'pve-'),
  )
  readonly dir = path.join(this.root, 'data', 'vmhost')
  readonly cert = createCertificate(['127.0.0.1']).cert
  readonly calls: string[] = []
  readonly fetched: string[] = []
  /** Every fetch waits for this before it answers: a slow download. */
  fetchWaits: Promise<void> | undefined
  node = 'lanpve2'
  cluster: string | null = null
  users = new Set(['root@pam'])
  pools = new Set<string>()
  /** Cluster-wide storages, each with the nodes it is limited to. */
  configured = new Map<string, string | undefined>([
    ['local', undefined],
    ['local-zfs', undefined],
  ])
  /** A storage's directory, where it is not the snippets directory. */
  storagePaths = new Map<string, string>()
  tokens = new Map<string, string>()
  acls: Array<{ path: string; roleid: string; ugid: string; type: string }> = []
  vms: Array<Record<string, unknown>> = [
    { vmid: 101, name: 'refmanager', node: 'lanpve2', status: 'running' },
    { vmid: 301, name: 'other1', node: 'lanpve1', status: 'running' },
  ]
  /** The node's bridges, as `any_bridge` lists them. */
  bridges: Array<{ iface: string; type: string }> = [
    { iface: 'vmbr1', type: 'bridge' },
    { iface: 'vmbr0', type: 'bridge' },
  ]
  /** SDN vnets by name, each with its zone. */
  vnets = new Map<string, string | undefined>()
  /** The node's storages, as `/nodes/<node>/storage` lists them. */
  storages: Array<Record<string, unknown>> = [
    {
      storage: 'local',
      type: 'dir',
      content: 'iso,vztmpl,backup',
      total: 100 * 2 ** 30,
      avail: 50 * 2 ** 30,
      active: 1,
    },
    {
      storage: 'local-zfs',
      type: 'zfspool',
      content: 'images,rootdir',
      total: 800 * 2 ** 30,
      avail: 600 * 2 ** 30,
      active: 1,
    },
    { storage: 'nfs', type: 'nfs', active: 0 },
  ]
  nextid = 400
  /** IDs `nextid` answers first, as for a caller that asked at the same time. */
  nextids: number[] = []
  failTemplate = false
  files: Record<string, string | null> = {}
  served = new Map<string, Buffer>()
  private made = 0

  constructor(readonly platform: 'darwin' | 'linux' = 'linux') {
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(path.join(this.root, 'pve-ssl.pem'), this.cert)
  }

  writes(): string[] {
    return this.calls.filter(
      (call) =>
        !call.startsWith('pvesh get') &&
        !call.startsWith('pveversion') &&
        // The user's own directories and token file, made as the user.
        !call.startsWith('as mason: '),
    )
  }

  tokenFile(): Record<string, string> {
    return JSON.parse(
      readFileSync(path.join(this.dir, 'proxmox-token'), 'utf8'),
    ) as Record<string, string>
  }

  /** Serves an image and the sums file that lists it. */
  serve(distro: string, image: Buffer, sum?: string): string {
    const entry = distroById(distro)!
    const file = entry.files[process.arch === 'arm64' ? 'arm64' : 'x64']
    const hash = sum ?? createHash(entry.sums.hash).update(image).digest('hex')
    this.served.set(`${entry.base}${file}`, image)
    this.served.set(
      `${entry.base}${entry.sums.file}`,
      Buffer.from(`${'0'.repeat(hash.length)}  other.img\n${hash} *${file}\n`),
    )
    return file
  }

  context(): HelperContext {
    return {
      platform: this.platform,
      user: {
        name: 'mason',
        uid: process.getuid!(),
        gid: process.getgid!(),
        home: this.root,
      },
      paths: {
        keyFile: path.join(this.root, 'master.pub'),
        prefix: path.join(this.root, 'opt'),
        bindir: path.join(this.root, 'bin'),
        applications: path.join(this.root, 'Applications'),
        work: path.join(this.root, 'work'),
        iso: path.join(this.root, 'iso'),
        pveCert: path.join(this.root, 'pve-ssl.pem'),
        snippets: path.join(this.root, 'snippets'),
      },
      fetch: async (url: string): Promise<Response> => {
        this.fetched.push(url)
        await this.fetchWaits
        const body = this.served.get(url)
        return body == null
          ? new Response('not found', { status: 404 })
          : new Response(new Uint8Array(body))
      },
      restartService: async () => undefined,
      restartHelper: async () => undefined,
      run: async (
        command,
        args,
        options = {},
      ): ReturnType<HelperContext['run']> => {
        this.calls.push(
          `${options.asUser === true ? 'as mason: ' : ''}${[command, ...args].join(' ')}`,
        )
        // What runs as the service's user runs for real, as this test's.
        if (options.asUser === true) {
          const done = spawnSync(command, args, {
            encoding: 'utf8',
            ...(options.input == null ? {} : { input: options.input }),
          })
          if (done.status !== 0) fail(done.stderr)
          return { stdout: done.stdout, stderr: done.stderr }
        }
        const json = (value: unknown): { stdout: string; stderr: string } => ({
          stdout: JSON.stringify(value),
          stderr: '',
        })
        const ok = { stdout: '', stderr: '' }
        if (command === 'pveversion')
          return {
            stdout:
              'pve-manager/8.4.0/ec58e45e1bcdf2ac (running kernel: 6.8)\n',
            stderr: '',
          }
        if (command === 'pvesh' && args[0] === 'get') {
          const route = args[1]!
          if (route === '/cluster/status')
            return json([
              ...(this.cluster == null
                ? []
                : [{ type: 'cluster', name: this.cluster }]),
              { type: 'node', name: 'lanpve1', local: 0 },
              { type: 'node', name: this.node, local: 1 },
            ])
          if (route === `/nodes/${this.node}/qemu`)
            return json(this.vms.filter((vm) => vm.node === this.node))
          if (route === '/pools/mason')
            return json({
              poolid: 'mason',
              members: this.vms
                .filter((vm) => vm.pool === 'mason')
                .map((vm) => ({ vmid: vm.vmid })),
            })
          if (route === `/nodes/${this.node}/storage`)
            return json(this.storages)
          if (route === `/nodes/${this.node}/network`) return json(this.bridges)
          if (route.startsWith('/cluster/sdn/vnets/')) {
            const vnet = route.split('/').pop()!
            if (!this.vnets.has(vnet)) fail(`vnet '${vnet}' does not exist`)
            const zone = this.vnets.get(vnet)
            return json({
              vnet,
              type: 'vnet',
              ...(zone == null ? {} : { zone }),
            })
          }
          if (route === '/access/users')
            return json([...this.users].map((userid) => ({ userid })))
          if (route === '/pools')
            return json([...this.pools].map((poolid) => ({ poolid })))
          if (route === '/storage')
            return json(
              [...this.configured].map(([storage, nodes]) => ({
                storage,
                ...(nodes == null ? {} : { nodes }),
                path:
                  this.storagePaths.get(storage) ??
                  path.join(this.root, 'snippets'),
              })),
            )
          if (route === '/access/users/mason@pve/token')
            return json([...this.tokens.keys()].map((tokenid) => ({ tokenid })))
          if (route === '/access/acl') return json(this.acls)
          if (route === '/cluster/nextid')
            return json(String(this.nextids.shift() ?? this.nextid))
          return fail(`no such route ${route}`)
        }
        if (command === 'pvesh' && args[0] === 'create') {
          const name = args[1]!.split('/').pop()!
          if (this.tokens.has(name)) fail('Token already exists')
          const value = `secret-${++this.made}`
          this.tokens.set(name, value)
          return json({ 'full-tokenid': `mason@pve!${name}`, value })
        }
        if (command === 'pveum') {
          const [what, verb] = args
          if (what === 'user' && verb === 'add') this.users.add(args[2]!)
          else if (what === 'pool' && verb === 'add') this.pools.add(args[2]!)
          else if (what === 'user' && verb === 'token')
            this.tokens.delete(args[4]!)
          else if (what === 'acl') {
            const at = args[2]!
            const role = args[args.indexOf('--roles') + 1]!
            for (const [flag, type] of [
              ['--users', 'user'],
              ['--tokens', 'token'],
            ] as const)
              this.acls.push({
                path: at,
                roleid: role,
                ugid: args[args.indexOf(flag) + 1]!,
                type,
              })
          }
          return ok
        }
        if (command === 'pvesm') {
          const nodes = args[args.indexOf('--nodes') + 1]
          if (args[0] === 'add') {
            this.configured.set(args[2]!, nodes)
            this.storagePaths.set(args[2]!, args[args.indexOf('--path') + 1]!)
          } else if (args[0] === 'set') this.configured.set(args[1]!, nodes)
          else if (args[0] === 'remove') {
            this.configured.delete(args[1]!)
            this.storagePaths.delete(args[1]!)
          }
          return ok
        }
        if (command === 'qm') {
          if (
            args[0] === 'create' &&
            this.vms.some((vm) => vm.vmid === Number(args[1]))
          )
            fail(`unable to create VM ${args[1]}: config file already exists`)
          if (args[0] === 'template' && this.failTemplate)
            fail('unable to create template')
          return ok
        }
        return fail(`unexpected ${command}`)
      },
    }
  }
}

const setUpArgs = (
  node: PveNode,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  dir: node.dir,
  storage: 'local-zfs',
  bridge: 'vmbr0',
  ...extra,
})

describe('Proxmox helper operations', () => {
  it('H5.1 reads the node: its name, version, own VMs, storages, bridges and what Mason has', async () => {
    const node = new PveNode()
    node.cluster = 'lanpve'
    node.vms.push({
      vmid: 109,
      name: 'mason-ubuntu-2404',
      node: 'lanpve2',
      status: 'stopped',
      template: 1,
      cpus: 1,
      maxmem: 512 * 2 ** 20,
      maxdisk: 3584 * 2 ** 20,
      tags: 'mason',
      pool: 'mason',
    })
    node.pools.add('mason')
    const info = (await perform('proxmox.ledger', {}, node.context())) as {
      [key: string]: unknown
      vms: Array<{ vmid: number }>
    }
    assert.equal(info.pveVersion, '8.4.0')
    assert.equal(info.node, 'lanpve2')
    assert.equal(info.cluster, 'lanpve')
    assert.deepEqual(
      info.vms.map((vm) => vm.vmid),
      [101, 109],
    )
    // Mason's template is in its pool: the node's list does not say so.
    assert.deepEqual(info.vms[1], {
      vmid: 109,
      name: 'mason-ubuntu-2404',
      status: 'stopped',
      template: true,
      cpus: 1,
      maxmem: 512 * 2 ** 20,
      maxdisk: 3584 * 2 ** 20,
      tags: 'mason',
      pool: 'mason',
    })
    assert.deepEqual(info.vms[0], {
      vmid: 101,
      name: 'refmanager',
      status: 'running',
      template: false,
      cpus: 0,
      maxmem: 0,
      maxdisk: 0,
      tags: '',
    })
    assert.deepEqual(info.bridges, ['vmbr0', 'vmbr1'])
    assert.deepEqual(info.storages, [
      {
        storage: 'local',
        type: 'dir',
        content: 'iso,vztmpl,backup',
        total: 100 * 2 ** 30,
        avail: 50 * 2 ** 30,
        active: true,
      },
      {
        storage: 'local-zfs',
        type: 'zfspool',
        content: 'images,rootdir',
        total: 800 * 2 ** 30,
        avail: 600 * 2 ** 30,
        active: true,
      },
      {
        storage: 'nfs',
        type: 'nfs',
        content: '',
        total: 0,
        avail: 0,
        active: false,
      },
    ])
    assert.equal(info.user, false)
    assert.equal(info.pool, true)
    assert.equal(info.snippets, false)
    assert.deepEqual(node.writes(), [])
  })

  it('H5.2 refuses on a Mac, and on a node that does not say which it is', async () => {
    await assert.rejects(
      perform('proxmox.ledger', {}, new PveNode('darwin').context()),
      (error: Error) =>
        error instanceof Refused && /not a Proxmox node/.test(error.message),
    )
    const lost = new PveNode()
    lost.node = 'elsewhere'
    const context = lost.context()
    const run = context.run
    context.run = async (
      command,
      args,
      options,
    ): ReturnType<HelperContext['run']> =>
      args[1] === '/cluster/status'
        ? { stdout: '[]', stderr: '' }
        : await run(command, args, options)
    await assert.rejects(
      perform('proxmox.ledger', {}, context),
      /did not say which node/,
    )
  })

  it('H5.3 sets up a fresh node: user, pool, snippets, token, grants for user and token, and the token file', async () => {
    const node = new PveNode()
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node),
      node.context(),
    )) as { steps: string[] }
    assert.deepEqual(result.steps, [
      'Added the user mason@pve',
      'Added the pool mason',
      `Added the storage mason-snippets at ${path.join(node.root, 'snippets')}`,
      'Made the token mason@pve!lanpve2',
      'Granted PVEVMAdmin on /pool/mason',
      'Granted PVEDatastoreUser on /storage/local-zfs',
      'Granted PVEDatastoreUser on /storage/mason-snippets',
      'Granted PVESDNUser on /sdn/zones/localnetwork/vmbr0',
    ])
    assert.deepEqual(node.writes(), [
      'pveum user add mason@pve --comment Mason',
      'pveum pool add mason --comment Mason pool and test-machine VMs',
      `pvesm add dir mason-snippets --path ${path.join(node.root, 'snippets')} --content snippets --nodes lanpve2`,
      'pvesh create /access/users/mason@pve/token/lanpve2 --privsep 1 --comment Mason worker --output-format json',
      'pveum acl modify /pool/mason --roles PVEVMAdmin --users mason@pve --tokens mason@pve!lanpve2',
      'pveum acl modify /storage/local-zfs --roles PVEDatastoreUser --users mason@pve --tokens mason@pve!lanpve2',
      'pveum acl modify /storage/mason-snippets --roles PVEDatastoreUser --users mason@pve --tokens mason@pve!lanpve2',
      'pveum acl modify /sdn/zones/localnetwork/vmbr0 --roles PVESDNUser --users mason@pve --tokens mason@pve!lanpve2',
    ])
    assert.ok(existsSync(path.join(node.root, 'snippets', 'snippets')))
    for (const dir of ['snippets', path.join('snippets', 'snippets')])
      assert.equal(statSync(path.join(node.root, dir)).mode & 0o777, 0o700)
    assert.deepEqual(node.tokenFile(), {
      node: 'lanpve2',
      tokenId: 'mason@pve!lanpve2',
      secret: 'secret-1',
      pin: publicKeyPin(node.cert),
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })
    const file = path.join(node.dir, 'proxmox-token')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(existsSync(`${file}.new`), false)
    // The token file, in the user's own directory, is written as the user;
    // the snippets directories are root's own, which no link of the
    // user's can stand in.
    assert.deepEqual(
      node.calls
        .filter((call) => call.startsWith('as mason: '))
        .map((call) => call.split(' ').slice(2, 4).join(' ')),
      ['sh -c'],
    )
    assert(!node.calls.some((call) => /^(chown|chmod|mkdir|sh) /.test(call)))
  })

  it('H5.16 writes the token file past a link planted at its temporary name, never through it', async () => {
    const node = new PveNode()
    mkdirSync(node.dir, { recursive: true })
    const decoy = path.join(node.root, 'decoy')
    writeFileSync(decoy, 'untouched\n')
    symlinkSync(decoy, path.join(node.dir, 'proxmox-token.new'))
    await perform('proxmox.setup', setUpArgs(node), node.context())
    assert.equal(readFileSync(decoy, 'utf8'), 'untouched\n')
    const file = path.join(node.dir, 'proxmox-token')
    assert(lstatSync(file).isFile())
    assert.equal(node.tokenFile().tokenId, 'mason@pve!lanpve2')
  })

  it('H5.12 on a second node of a cluster, adds the node to the snippets storage the first made', async () => {
    const node = new PveNode()
    node.cluster = 'lanpve'
    node.users.add('mason@pve')
    node.pools.add('mason')
    node.configured.set('mason-snippets', 'lanpve1')
    const info = (await perform('proxmox.ledger', {}, node.context())) as {
      snippets: boolean
    }
    assert.equal(info.snippets, false)
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node),
      node.context(),
    )) as { steps: string[] }
    assert.equal(
      result.steps[0],
      'Enabled the storage mason-snippets on lanpve2',
    )
    assert.ok(
      node.calls.includes('pvesm set mason-snippets --nodes lanpve1,lanpve2'),
    )
    assert.equal(node.configured.get('mason-snippets'), 'lanpve1,lanpve2')
    assert.equal(
      (
        (await perform('proxmox.ledger', {}, node.context())) as {
          snippets: boolean
        }
      ).snippets,
      true,
    )
    // A storage on every node is left alone.
    node.configured.set('mason-snippets', undefined)
    node.calls.length = 0
    await perform('proxmox.setup', setUpArgs(node), node.context())
    assert.equal(
      node.calls.some((call) => call.startsWith('pvesm')),
      false,
    )
  })

  it('H5.17 refuses a snippets storage at another path, changing nothing, and says how to fix it', async () => {
    const node = new PveNode()
    node.cluster = 'lanpve'
    node.users.add('mason@pve')
    node.pools.add('mason')
    node.configured.set('mason-snippets', 'lanpve1,lanpve2')
    node.storagePaths.set('mason-snippets', '/var/lib/mason/snippets')
    node.calls.length = 0
    await assert.rejects(
      perform('proxmox.setup', setUpArgs(node), node.context()),
      (error: Error) =>
        error instanceof Refused &&
        error.message ===
          `The storage mason-snippets is at /var/lib/mason/snippets, not ${path.join(node.root, 'snippets')}: remove it (pvesm remove mason-snippets) once no Mason VM uses it, then set up Proxmox again`,
    )
    assert.equal(
      node.calls.some((call) => call.startsWith('pvesm')),
      false,
    )
  })

  it('H5.18 writes and removes a VM’s snippet in root’s own directory, refusing other names and a link in its place', async () => {
    const node = new PveNode()
    const context = node.context()
    const dir = path.join(node.root, 'snippets')
    const file = path.join(dir, 'snippets', 'mason-pool-a-1.yaml')
    await perform(
      'proxmox.snippet.write',
      { name: 'mason-pool-a-1', data: '#cloud-config\n' },
      context,
    )
    assert.equal(readFileSync(file, 'utf8'), '#cloud-config\n')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    for (const name of ['../etc/passwd', 'other', 'mason-A', ''])
      await assert.rejects(
        perform('proxmox.snippet.write', { name, data: 'x' }, context),
        (error: Error) =>
          error instanceof Refused && /Mason VM name/.test(error.message),
      )
    await assert.rejects(
      perform(
        'proxmox.snippet.write',
        { name: 'mason-pool-a-1', data: 'x'.repeat(1024 * 1024 + 1) },
        context,
      ),
      /at most 1 MiB/,
    )
    await perform('proxmox.snippet.remove', { name: 'mason-pool-a-1' }, context)
    assert.equal(existsSync(file), false)
    await perform('proxmox.snippet.remove', { name: 'mason-pool-a-1' }, context)
    // A link standing in for the directory is refused, never followed.
    const elsewhere = path.join(node.root, 'elsewhere')
    mkdirSync(elsewhere)
    rmSync(path.join(dir, 'snippets'), { recursive: true })
    symlinkSync(elsewhere, path.join(dir, 'snippets'))
    await assert.rejects(
      perform(
        'proxmox.snippet.write',
        { name: 'mason-pool-a-1', data: 'x' },
        context,
      ),
      /is not root's own directory/,
    )
    assert.deepEqual(readdirSync(elsewhere), [])
  })

  it('H5.13 pins the uploaded or ACME certificate pveproxy serves when there is one, and the ledger reports the pin', async () => {
    const node = new PveNode()
    const acme = createCertificate(['127.0.0.1']).cert
    const context = node.context()
    context.paths.pveProxyCert = path.join(node.root, 'pveproxy-ssl.pem')
    await perform('proxmox.setup', setUpArgs(node), context)
    assert.equal(node.tokenFile().pin, publicKeyPin(node.cert))
    writeFileSync(context.paths.pveProxyCert, acme)
    assert.equal(
      ((await perform('proxmox.ledger', {}, context)) as { pin: string }).pin,
      publicKeyPin(acme),
    )
    await perform('proxmox.setup', setUpArgs(node), context)
    assert.equal(node.tokenFile().pin, publicKeyPin(acme))
  })

  it('H5.14 reads only the qemu list and the storages for a fit, and refuses a bad node or a Mac', async () => {
    const node = new PveNode()
    node.pools.add('mason')
    const ledger = (await perform('proxmox.ledger', {}, node.context())) as {
      vms: unknown
      storages: unknown
    }
    node.calls.length = 0
    const capacity = (await perform(
      'proxmox.capacity',
      { node: 'lanpve2' },
      node.context(),
    )) as { vms: unknown; storages: unknown }
    assert.deepEqual(capacity, {
      vms: ledger.vms,
      storages: ledger.storages,
    })
    assert.deepEqual([...node.calls].sort(), [
      'pvesh get /nodes/lanpve2/qemu --output-format json',
      'pvesh get /nodes/lanpve2/storage --output-format json',
    ])
    await assert.rejects(
      perform('proxmox.capacity', { node: '../x' }, node.context()),
      Refused,
    )
    await assert.rejects(
      perform(
        'proxmox.capacity',
        { node: 'lanpve2' },
        new PveNode('darwin').context(),
      ),
      Refused,
    )
  })

  it('H5.4 changes nothing the second time', async () => {
    const node = new PveNode()
    await perform('proxmox.setup', setUpArgs(node), node.context())
    const file = path.join(node.dir, 'proxmox-token')
    const before = statSync(file).mtimeMs
    const writes = node.writes().length
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node),
      node.context(),
    )) as { steps: string[] }
    assert.deepEqual(result.steps, [])
    assert.equal(node.writes().length, writes)
    assert.equal(statSync(file).mtimeMs, before)
    assert.equal(node.tokenFile().secret, 'secret-1')
  })

  it("H5.5 replaces a token whose secret is lost, and leaves another node's token", async () => {
    const node = new PveNode()
    node.tokens.set('lanpve3', 'other-node')
    await perform('proxmox.setup', setUpArgs(node), node.context())
    writeFileSync(path.join(node.dir, 'proxmox-token'), 'not json')
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node),
      node.context(),
    )) as { steps: string[] }
    assert.deepEqual(result.steps, ['Made the token mason@pve!lanpve2'])
    assert.ok(node.calls.includes('pveum user token remove mason@pve lanpve2'))
    assert.equal(node.tokenFile().secret, 'secret-2')
    assert.equal(node.tokens.get('lanpve3'), 'other-node')
    assert.equal(
      node.calls.some((call) => call.includes('remove mason@pve lanpve3')),
      false,
    )
  })

  it('H5.6 grants a newly chosen storage and bridge, and notes the change', async () => {
    const node = new PveNode()
    await perform('proxmox.setup', setUpArgs(node), node.context())
    node.calls.length = 0
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node, { bridge: 'vmbr1' }),
      node.context(),
    )) as { steps: string[] }
    assert.deepEqual(result.steps, [
      'Granted PVESDNUser on /sdn/zones/localnetwork/vmbr1',
      'Chose the storage local-zfs and the bridge vmbr1',
    ])
    assert.equal(node.tokenFile().bridge, 'vmbr1')
  })

  it('H5.7 refuses a bad directory, storage, bridge or name before changing anything', async () => {
    const node = new PveNode()
    const link = path.join(node.root, 'link')
    symlinkSync(node.dir, link)
    const refused = async (
      args: Record<string, unknown>,
      message: RegExp,
    ): Promise<void> => {
      await assert.rejects(
        perform('proxmox.setup', setUpArgs(node, args), node.context()),
        (error: Error) =>
          error instanceof Refused && message.test(error.message),
      )
    }
    await refused({ dir: 'relative' }, /absolute path/)
    await refused({ dir: link }, /is not a directory/)
    await refused(
      { dir: path.join(node.root, 'missing') },
      /is not a directory/,
    )
    await refused({ dir: '/' }, /is not mason's/)
    await refused({ storage: 'local' }, /local is not a storage for VM disks/)
    await refused({ storage: 'gone' }, /gone is not a storage for VM disks/)
    await refused({ bridge: 'vmbr9' }, /vmbr9 is not a bridge/)
    await refused({ bridge: '../x' }, /bridge must be a Proxmox name/)
    await refused({ storage: 7 }, /storage must be a Proxmox name/)
    assert.deepEqual(node.writes(), [])
  })

  it('H5.8 makes a template: downloads and checks the image, then qm create and template', async () => {
    const node = new PveNode()
    const file = node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    const result = (await perform(
      'proxmox.template',
      { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
      node.context(),
    )) as { steps: string[]; vmid: number }
    const image = path.join(node.root, 'iso', file)
    assert.equal(result.vmid, 400)
    assert.deepEqual(result.steps, [
      `Downloaded ${file} and checked it against SHA256SUMS`,
      'Made the template mason-ubuntu-2404 (400) on local-zfs',
    ])
    assert.equal(readFileSync(image, 'utf8'), 'ubuntu image')
    assert.deepEqual(readdirSync(path.dirname(image)), [file])
    assert.deepEqual(node.writes(), [
      `qm create 400 --name mason-ubuntu-2404 --pool mason --tags mason --ostype l26 --scsihw virtio-scsi-pci --scsi0 local-zfs:0,import-from=${image} --ide2 local-zfs:cloudinit --agent enabled=1 --vga std --net0 virtio,bridge=vmbr0 --boot order=scsi0`,
      'qm template 400',
    ])
  })

  it('answers a second Add template of a distribution with the first’s build: one download, one template', async () => {
    const node = new PveNode()
    const file = node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    let release = (): void => undefined
    node.fetchWaits = new Promise((resolve) => (release = resolve))
    const ask = async (): Promise<{ steps: string[]; vmid: number }> =>
      (await perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      )) as { steps: string[]; vmid: number }
    const first = ask()
    const second = ask()
    await new Promise((resolve) => setImmediate(resolve))
    release()
    const [a, b] = await Promise.all([first, second])
    assert.deepEqual(a, b)
    assert.equal(a.vmid, 400)
    assert.equal(
      node.fetched.filter((url) => url.endsWith(`/${file}`)).length,
      1,
    )
    assert.equal(
      node.writes().filter((line) => line.startsWith('qm create')).length,
      1,
    )
    // Once it is done, a later request asks the node again.
    node.vms.push({
      vmid: 400,
      name: 'mason-ubuntu-2404',
      node: 'lanpve2',
      status: 'stopped',
      template: 1,
    } as never)
    assert.deepEqual((await ask()).steps, [
      'mason-ubuntu-2404 is already on lanpve2',
    ])
  })

  it('H5.15 asks again for an ID another caller took, and leaves that caller’s VM', async () => {
    const node = new PveNode()
    node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    node.nextids.push(101)
    const result = (await perform(
      'proxmox.template',
      { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
      node.context(),
    )) as { vmid: number }
    assert.equal(result.vmid, 400)
    assert.ok(!node.calls.some((call) => call.startsWith('qm destroy')))
    assert.ok(node.calls.includes('qm template 400'))
  })

  it('H5.9 keeps an image that matches its sums, and a template the node has', async () => {
    const node = new PveNode()
    const file = node.serve('debian-13', Buffer.from('debian image'))
    mkdirSync(path.join(node.root, 'iso'))
    writeFileSync(path.join(node.root, 'iso', file), 'debian image')
    const result = (await perform(
      'proxmox.template',
      { distro: 'debian-13', storage: 'local-zfs', bridge: 'vmbr0' },
      node.context(),
    )) as { steps: string[] }
    assert.equal(
      result.steps[0],
      `${file} is already in ${path.join(node.root, 'iso')} and matches SHA512SUMS`,
    )
    assert.deepEqual(node.fetched, [
      'https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS',
    ])
    node.vms.push({
      vmid: 400,
      name: 'mason-debian-13',
      node: 'lanpve2',
      status: 'stopped',
      template: 1,
    })
    node.calls.length = 0
    node.fetched.length = 0
    assert.deepEqual(
      await perform(
        'proxmox.template',
        { distro: 'debian-13', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      { steps: ['mason-debian-13 is already on lanpve2'], vmid: 400 },
    )
    assert.deepEqual(node.fetched, [])
    assert.deepEqual(node.writes(), [])
  })

  it('H5.10 refuses an image that does not match its sums, and keeps nothing of it', async () => {
    const node = new PveNode()
    const file = node.serve(
      'ubuntu-24.04',
      Buffer.from('tampered'),
      'a'.repeat(64),
    )
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      (error: Error) =>
        error instanceof Refused &&
        error.message.includes(`${file} does not match SHA256SUMS`) &&
        error.message.includes(`expected ${'a'.repeat(64)}`),
    )
    assert.equal(existsSync(path.join(node.root, 'iso', file)), false)
    assert.deepEqual(readdirSync(path.join(node.root, 'iso')), [])
    assert.deepEqual(node.writes(), [])
  })

  it('H5.10b keeps no partial file of a download that breaks off halfway', async () => {
    const node = new PveNode()
    const file = node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    const context = node.context()
    const fetchServed = context.fetch!
    context.fetch = async (url: string): Promise<Response> => {
      if (!url.endsWith(file)) return await fetchServed(url)
      let sent = false
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (sent) controller.error(new Error('connection reset'))
            else controller.enqueue(new TextEncoder().encode('ubuntu'))
            sent = true
          },
        }),
      )
    }
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        context,
      ),
      /connection reset/,
    )
    assert.deepEqual(readdirSync(path.join(node.root, 'iso')), [])
    assert.deepEqual(node.writes(), [])
  })

  it('H5.11 fails on missing sums or image, and removes a VM that did not become a template', async () => {
    const node = new PveNode()
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      /SHA256SUMS answered 404/,
    )
    const file = node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    const entry = distroById('ubuntu-24.04')!
    node.served.delete(`${entry.base}${file}`)
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      new RegExp(`${file} answered 404`),
    )
    node.served.set(
      `${entry.base}${entry.sums.file}`,
      Buffer.from(`${'b'.repeat(64)}  other.img\n`),
    )
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      new RegExp(`SHA256SUMS lists no ${file}`),
    )
    node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    node.failTemplate = true
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      /Command failed/,
    )
    assert.deepEqual(node.writes().slice(-2), [
      'qm template 400',
      'qm destroy 400 --purge 1',
    ])
    await assert.rejects(
      perform(
        'proxmox.template',
        { distro: 'windows', storage: 'local-zfs', bridge: 'vmbr0' },
        node.context(),
      ),
      (error: Error) =>
        error instanceof Refused && /distro must be one/.test(error.message),
    )
  })
})

describe('Proxmox helper on SDN vnets and directory storage', () => {
  /** A node whose VM network is the SDN vnet `vmnet` in zone `agents`. */
  const sdnNode = (): PveNode => {
    const node = new PveNode()
    node.bridges.push({ iface: 'vmnet', type: 'vnet' })
    node.vnets.set('vmnet', 'agents')
    return node
  }

  it("H1.1 grants a vnet on its own zone's path, and a plain bridge in the local network", async () => {
    const node = sdnNode()
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node, { bridge: 'vmnet' }),
      node.context(),
    )) as { steps: string[] }
    assert.ok(
      result.steps.includes('Granted PVESDNUser on /sdn/zones/agents/vmnet'),
    )
    assert.ok(
      node.calls.includes(
        'pveum acl modify /sdn/zones/agents/vmnet --roles PVESDNUser --users mason@pve --tokens mason@pve!lanpve2',
      ),
    )
    assert.ok(
      node.calls.some((call) =>
        call.startsWith('pvesh get /cluster/sdn/vnets/vmnet '),
      ),
    )
    assert.equal(
      node.calls.some((call) => call.includes('/sdn/zones/localnetwork/vmnet')),
      false,
    )
    assert.equal(node.tokenFile().bridge, 'vmnet')
    // A plain bridge on the same node keeps the local network's path, and
    // asks nothing of SDN.
    node.calls.length = 0
    const plain = (await perform(
      'proxmox.setup',
      setUpArgs(node, { bridge: 'vmbr0' }),
      node.context(),
    )) as { steps: string[] }
    assert.ok(
      plain.steps.includes(
        'Granted PVESDNUser on /sdn/zones/localnetwork/vmbr0',
      ),
    )
    assert.equal(
      node.calls.some((call) => call.includes('/cluster/sdn/')),
      false,
    )
  })

  it('H1.1 refuses a vnet in no zone before changing anything', async () => {
    const node = sdnNode()
    node.vnets.set('vmnet', undefined)
    await assert.rejects(
      perform(
        'proxmox.setup',
        setUpArgs(node, { bridge: 'vmnet' }),
        node.context(),
      ),
      (error: Error) =>
        error instanceof Refused &&
        error.message === 'vmnet is an SDN vnet in no zone',
    )
    assert.deepEqual(node.writes(), [])
  })

  it('H1.2 changes nothing the second time on a vnet', async () => {
    const node = sdnNode()
    await perform(
      'proxmox.setup',
      setUpArgs(node, { bridge: 'vmnet' }),
      node.context(),
    )
    const file = path.join(node.dir, 'proxmox-token')
    const before = statSync(file).mtimeMs
    const writes = node.writes().length
    const result = (await perform(
      'proxmox.setup',
      setUpArgs(node, { bridge: 'vmnet' }),
      node.context(),
    )) as { steps: string[] }
    assert.deepEqual(result.steps, [])
    assert.equal(node.writes().length, writes)
    assert.equal(statSync(file).mtimeMs, before)
  })

  it('H1.3 imports a template disk as qcow2 on file-based storages, and as is on ZFS', async () => {
    const node = sdnNode()
    node.storages = [
      { storage: 'local', type: 'dir', content: 'images,iso', active: 1 },
      { storage: 'share', type: 'nfs', content: 'images', active: 1 },
      { storage: 'local-zfs', type: 'zfspool', content: 'images', active: 1 },
    ]
    const file = node.serve('ubuntu-24.04', Buffer.from('ubuntu image'))
    const image = path.join(node.root, 'iso', file)
    const scsi0 = (storage: string): string | undefined => {
      const create = node.calls.find((call) => call.startsWith('qm create'))
      node.calls.length = 0
      node.vms = node.vms.filter((vm) => vm.name !== 'mason-ubuntu-2404')
      const args = create?.split(' ')
      return args?.[args.indexOf('--scsi0') + 1]?.replace(`${storage}:0,`, '')
    }
    for (const storage of ['local', 'share']) {
      await perform(
        'proxmox.template',
        { distro: 'ubuntu-24.04', storage, bridge: 'vmnet' },
        node.context(),
      )
      assert.equal(scsi0(storage), `import-from=${image},format=qcow2`)
    }
    await perform(
      'proxmox.template',
      { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmnet' },
      node.context(),
    )
    assert.equal(scsi0('local-zfs'), `import-from=${image}`)
  })
})
