import { randomBytes } from 'node:crypto'
import https from 'node:https'
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server,
} from 'node:net'
import { createCertificate, publicKeyPin } from '../node/certificate.js'
import type {
  ProxmoxConfig,
  ProxmoxNodeInfo,
  ProxmoxPublicBridge,
} from '../vmhost/proxmox.js'
import { netsOf, type ProxmoxFirewall } from '../vmhost/proxmoxCatalog.js'
import { vncResponse } from '../vmhost/rfb.js'

const GIB = 1024 ** 3

/** A VM on the fake node. */
export interface FakeProxmoxVm {
  vmid: number
  name: string
  status: 'running' | 'stopped'
  template: boolean
  cores: number
  /** MB. */
  memory: number
  /** Bytes. */
  disk: number
  tags: string
  pool?: string
  /** The template a linked clone came from. */
  parent?: number
  config: Record<string, string>
  ctime: number
  ip?: string
  agent: boolean
  /** Its own firewall: options, rules in order, and IP sets by name. */
  firewall: FakeVmFirewall
}

export interface FakeVmFirewall {
  options: Record<string, string>
  rules: Array<Record<string, string>>
  ipsets: Map<string, string[]>
}

const copyFirewall = (firewall: FakeVmFirewall): FakeVmFirewall => ({
  options: { ...firewall.options },
  rules: firewall.rules.map((rule) => ({ ...rule })),
  ipsets: new Map(
    [...firewall.ipsets].map(([name, entries]) => [name, [...entries]]),
  ),
})

/**
 * A Proxmox VE node's API over HTTPS with a self-signed certificate, for
 * `ProxmoxHost` and `ProxmoxApi`: VMs, linked clones and templates, tasks,
 * the guest agent, and `vncproxy` ports that speak RFB with a one-time
 * password. Every request carries Mason's token or is refused.
 */
export class FakeProxmox {
  readonly node = 'lanpve2'
  readonly tokenId = 'mason@pve!lanpve2'
  readonly secret = 'token-secret'
  readonly vms = new Map<number, FakeProxmoxVm>()
  /** Every call, as `METHOD path form`. */
  readonly calls: string[] = []
  /** Each form body by path, for encoding checks. */
  readonly bodies: Array<{ method: string; path: string; body: string }> = []
  private nextId = 200
  /** IDs `nextid` answers first, as for a caller that asked at the same time. */
  takenIds: number[] = []
  private tasks = new Map<string, string>()
  private task = 0
  private servers: Server[] = []
  /** The next task of this kind ends with this status instead of OK. */
  failNext = new Map<string, string>()
  /** What the next clones' tasks do, in order, before `failNext`: each answers how it fails, or nothing. */
  cloneTasks: Array<(vmid: number) => string | undefined> = []
  /** The next call to a VM's route (`PUT /config`) fails with this error. */
  refuseNext = new Map<string, string>()
  /** A task's status is answered once this settles: a slow copy. */
  holdTasks: Promise<void> | undefined
  /** A clone request is answered once this settles, after it is recorded. */
  holdClone: Promise<void> | undefined
  /** The guest agent's answers to `exec`. */
  execResult = { exitcode: 0, out: 'done\n', err: '' }
  /** `exec` calls refused before one is taken (an agent still starting). */
  agentDown = 0
  /** Scripts run through the agent. */
  readonly scripts: string[] = []
  /**
   * Where VM disks live: `zfs` volumes on local-zfs, or qcow2 files on the
   * directory storage `local`, whose linked clones name their base file.
   */
  disks: 'zfs' | 'dir' = 'zfs'
  /** The bridge with the default route that root's reads report; none at first. */
  publicBridge: ProxmoxPublicBridge | null = null
  /** The datacenter firewall's options, as root's reads report them. */
  firewall: ProxmoxFirewall = { enable: false, ebtables: true }
  /** Connections each `vncproxy` port took. */
  vncConnections = 0
  private readonly server: https.Server
  readonly pin: string
  port = 0

  constructor() {
    const cert = createCertificate(['127.0.0.1'])
    this.pin = publicKeyPin(cert.cert)
    this.server = https.createServer(
      { cert: cert.cert, key: cert.key },
      (req, res) => {
        let body = ''
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        req.on('end', () => {
          void this.answer(
            req.method ?? 'GET',
            req.url ?? '/',
            body,
            String(req.headers.authorization ?? ''),
          ).then(
            ({ status, data, errors }) => {
              res.writeHead(status, status === 200 ? 'OK' : 'Error', {
                'Content-Type': 'application/json',
              })
              res.end(
                JSON.stringify(
                  errors == null ? { data } : { data: null, errors },
                ),
              )
            },
            (error: unknown) => {
              res.writeHead(
                500,
                String((error as Error).message).replace(/[^\x20-\x7e]/g, ''),
              )
              res.end(JSON.stringify({ data: null }))
            },
          )
        })
      },
    )
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.port = (this.server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    for (const server of this.servers) server.close()
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  get base(): string {
    return `https://127.0.0.1:${this.port}/api2/json`
  }

  /** The token file Set up Proxmox writes. */
  config(extra: Partial<ProxmoxConfig> = {}): ProxmoxConfig {
    return {
      node: this.node,
      tokenId: this.tokenId,
      secret: this.secret,
      pin: this.pin,
      storage: 'local-zfs',
      bridge: 'vmbr0',
      ...extra,
    }
  }

  /** A disk's volume ID, its template's base volume first for a linked clone. */
  private volume(vmid: number, own: string, parent?: number): string {
    if (this.disks === 'dir')
      return `local:${parent == null ? '' : `${parent}/base-${parent}-disk-0.qcow2/`}${vmid}/${own}.qcow2`
    return `local-zfs:${parent == null ? '' : `base-${parent}-disk-0/`}${own}`
  }

  /** Adds a VM; foreign ones (not in `mason`) only the helper's read sees. */
  add(
    vm: Partial<FakeProxmoxVm> & { vmid: number; name: string },
  ): FakeProxmoxVm {
    const made: FakeProxmoxVm = {
      status: 'stopped',
      template: false,
      cores: 1,
      memory: 2048,
      disk: 3.5 * GIB,
      tags: '',
      config: {},
      ctime: 1_796_900_000,
      agent: false,
      firewall: { options: {}, rules: [], ipsets: new Map() },
      ...vm,
    }
    this.vms.set(made.vmid, made)
    return made
  }

  /**
   * What the helper's `proxmox.ledger` reads as root, and its
   * `proxmox.capacity` a part of: each VM's networks from its config, the
   * public bridge and the datacenter firewall included.
   */
  nodeInfo(extra: Partial<ProxmoxNodeInfo> = {}): ProxmoxNodeInfo {
    return {
      pveVersion: '8.4.0',
      node: this.node,
      cluster: null,
      vms: [...this.vms.values()].map((vm) => ({
        vmid: vm.vmid,
        name: vm.name,
        status: vm.status,
        template: vm.template,
        cpus: vm.cores,
        maxmem: vm.memory * 1024 ** 2,
        maxdisk: vm.disk,
        tags: vm.tags,
        ...(vm.pool == null ? {} : { pool: vm.pool }),
        nets: netsOf(vm.config),
      })),
      storages: [
        {
          storage: 'local',
          type: 'dir',
          content: 'iso,vztmpl,backup',
          total: 700 * GIB,
          avail: 680 * GIB,
          active: true,
        },
        {
          storage: 'local-zfs',
          type: 'zfspool',
          content: 'images,rootdir',
          total: 900 * GIB,
          avail: 650 * GIB,
          active: true,
        },
      ],
      bridges: ['vmbr0'],
      user: true,
      pool: true,
      snippets: true,
      publicBridge: this.publicBridge,
      firewall: { ...this.firewall },
      ...extra,
    }
  }

  private newTask(kind: string): string {
    const upid = `UPID:${this.node}:0000${++this.task}:${kind}:mason@pve!${this.node}:`
    const fail = this.failNext.get(kind)
    this.failNext.delete(kind)
    this.tasks.set(upid, fail ?? 'OK')
    return upid
  }

  private vm(id: string): FakeProxmoxVm {
    const vm = this.vms.get(Number(id))
    if (vm == null) throw new Error(`VM ${id} does not exist`)
    return vm
  }

  private async answer(
    method: string,
    url: string,
    body: string,
    auth: string,
  ): Promise<{
    status: number
    data?: unknown
    errors?: Record<string, string>
  }> {
    const parsed = new URL(url, 'https://x')
    const route = parsed.pathname.replace(/^\/api2\/json/, '')
    const form = new URLSearchParams(
      method === 'GET' || method === 'DELETE' ? parsed.search : body,
    )
    this.calls.push(
      `${method} ${route}${[...form.keys()].length > 0 ? ` ${[...form.entries()].map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}`,
    )
    if (method !== 'GET')
      this.bodies.push({
        method,
        path: route,
        body: method === 'DELETE' ? parsed.search : body,
      })
    if (auth !== `PVEAPIToken=${this.tokenId}=${this.secret}`)
      return { status: 401, errors: { token: 'invalid token' } }
    const n = `/nodes/${this.node}`
    let match: RegExpExecArray | null
    if (method === 'GET' && route === '/cluster/nextid')
      return {
        status: 200,
        data: String(this.takenIds.shift() ?? this.nextId++),
      }
    if (
      method === 'GET' &&
      (match = new RegExp(`^${n}/tasks/([^/]+)/status$`).exec(route)) != null
    ) {
      await this.holdTasks
      const exit = this.tasks.get(decodeURIComponent(match[1]!))
      return { status: 200, data: { status: 'stopped', exitstatus: exit } }
    }
    if (method === 'GET' && route === `${n}/qemu`)
      return {
        status: 200,
        data: [...this.vms.values()]
          .filter((vm) => vm.pool === 'mason')
          .map((vm) => ({
            vmid: vm.vmid,
            name: vm.name,
            status: vm.status,
            cpus: vm.cores,
            maxmem: vm.memory * 1024 ** 2,
            maxdisk: vm.disk,
            tags: vm.tags,
            ...(vm.template ? { template: 1 } : {}),
          })),
      }
    match = new RegExp(`^${n}/qemu/(\\d+)(/.*)?$`).exec(route)
    if (match == null)
      return { status: 501, errors: { path: `no route ${route}` } }
    const id = match[1]!
    const rest = match[2] ?? ''
    if (this.vms.get(Number(id))?.pool !== 'mason')
      return { status: 403, errors: { vmid: 'Permission check failed' } }
    const refused = this.refuseNext.get(`${method} ${rest}`)
    if (refused != null) {
      this.refuseNext.delete(`${method} ${rest}`)
      return { status: 500, errors: { detail: refused } }
    }
    if (method === 'POST' && rest === '/clone') {
      await this.holdClone
      const source = this.vm(id)
      const newid = Number(form.get('newid'))
      if (this.vms.has(newid))
        return {
          status: 500,
          errors: {
            newid: `unable to create VM ${newid}: config file already exists`,
          },
        }
      this.add({
        vmid: newid,
        name: form.get('name') ?? `vm${newid}`,
        pool: form.get('pool') ?? undefined,
        cores: source.cores,
        memory: source.memory,
        disk: source.disk,
        tags: source.tags,
        ...(form.get('full') === '1' ? {} : { parent: Number(id) }),
        config: { ...source.config },
        ctime: 1_797_000_000 + newid,
        firewall: copyFirewall(source.firewall),
      })
      const outcome = this.cloneTasks.shift()?.(newid)
      if (outcome != null) this.failNext.set('qmclone', outcome)
      return { status: 200, data: this.newTask('qmclone') }
    }
    if (method === 'GET' && rest === '/config') {
      const vm = this.vm(id)
      // A linked clone's disk names its template's base volume first.
      const own = `${vm.template ? 'base' : 'vm'}-${vm.vmid}-disk-0`
      const scsi0 = `${this.volume(vm.vmid, own, vm.parent)},size=${Math.round(vm.disk / GIB)}G`
      return {
        status: 200,
        data: {
          name: vm.name,
          scsi0,
          ...vm.config,
          meta: `creation-qemu=9.0.2,ctime=${vm.ctime}`,
        },
      }
    }
    if (method === 'PUT' && rest === '/config') {
      const vm = this.vm(id)
      for (const [key, value] of form) {
        if (key === 'cores') vm.cores = Number(value)
        else if (key === 'memory') vm.memory = Number(value)
        else if (key === 'name') vm.name = value
        else if (key === 'tags') vm.tags = value
        else if (key === 'delete')
          for (const field of value.split(',')) delete vm.config[field]
        else vm.config[key] = value
      }
      return { status: 200, data: null }
    }
    if (method === 'PUT' && rest === '/resize') {
      const size = /^(\d+)G$/.exec(form.get('size') ?? '')
      if (size == null) return { status: 400, errors: { size: 'invalid' } }
      this.vm(id).disk = Number(size[1]) * GIB
      return { status: 200, data: null }
    }
    if (method === 'POST' && rest === '/status/start') {
      const upid = this.newTask('qmstart')
      if (this.tasks.get(upid) === 'OK') {
        const vm = this.vm(id)
        vm.status = 'running'
        // Its static address, or one from the NAT bridge's DHCP.
        vm.ip = netsOf(vm.config)[0]?.ip ?? `192.168.100.${vm.vmid % 250}`
      }
      return { status: 200, data: upid }
    }
    if (
      method === 'POST' &&
      (rest === '/status/stop' || rest === '/status/shutdown')
    ) {
      const vm = this.vm(id)
      vm.status = 'stopped'
      vm.agent = false
      return {
        status: 200,
        data: this.newTask(rest === '/status/stop' ? 'qmstop' : 'qmshutdown'),
      }
    }
    if (method === 'POST' && rest === '/template') {
      this.vm(id).template = true
      return { status: 200, data: null }
    }
    if (method === 'DELETE' && rest === '') {
      const clones = [...this.vms.values()].filter(
        (vm) => vm.parent === Number(id),
      )
      if (clones.length > 0) {
        this.failNext.set(
          'qmdestroy',
          `base volume '${this.volume(Number(id), `base-${id}-disk-0`, Number(id))}' is still in use by linked cloned`,
        )
        return { status: 200, data: this.newTask('qmdestroy') }
      }
      this.vms.delete(Number(id))
      return { status: 200, data: this.newTask('qmdestroy') }
    }
    if (rest.startsWith('/firewall/'))
      return this.vmFirewall(this.vm(id).firewall, method, rest, form)
    if (method === 'GET' && rest === '/agent/network-get-interfaces') {
      const vm = this.vm(id)
      if (!vm.agent || vm.ip == null)
        return {
          status: 500,
          errors: { agent: 'QEMU guest agent is not running' },
        }
      return {
        status: 200,
        data: {
          result: [
            {
              name: 'lo',
              'ip-addresses': [
                { 'ip-address-type': 'ipv4', 'ip-address': '127.0.0.1' },
              ],
            },
            {
              name: 'eth0',
              'ip-addresses': [
                { 'ip-address-type': 'ipv6', 'ip-address': 'fe80::1' },
                { 'ip-address-type': 'ipv4', 'ip-address': vm.ip },
              ],
            },
          ],
        },
      }
    }
    if (method === 'POST' && rest === '/agent/exec') {
      if (this.agentDown > 0) {
        this.agentDown--
        return {
          status: 500,
          errors: { agent: 'QEMU guest agent is not running' },
        }
      }
      this.scripts.push(form.get('input-data') ?? '')
      return { status: 200, data: { pid: 4242 } }
    }
    if (method === 'GET' && rest === '/agent/exec-status')
      return {
        status: 200,
        data: {
          exited: 1,
          exitcode: this.execResult.exitcode,
          'out-data': this.execResult.out,
          'err-data': this.execResult.err,
        },
      }
    if (method === 'POST' && rest === '/vncproxy') {
      const password = randomBytes(6).toString('base64').slice(0, 8)
      const port = await this.vncProxy(password)
      return {
        status: 200,
        data: {
          port: String(port),
          password,
          ticket: 'PVEVNC:x',
          user: this.tokenId,
        },
      }
    }
    return { status: 501, errors: { path: `no route ${method} ${route}` } }
  }

  /** A VM's firewall: its options, its rules and its IP sets. */
  private vmFirewall(
    firewall: FakeVmFirewall,
    method: string,
    rest: string,
    form: URLSearchParams,
  ): { status: number; data?: unknown; errors?: Record<string, string> } {
    const fields = (): Record<string, string> =>
      Object.fromEntries([...form].filter(([key]) => key !== 'pos'))
    if (rest === '/firewall/options') {
      if (method === 'GET') return { status: 200, data: firewall.options }
      Object.assign(firewall.options, fields())
      return { status: 200, data: null }
    }
    if (rest === '/firewall/rules') {
      if (method === 'GET')
        return {
          status: 200,
          data: firewall.rules.map((rule, pos) => ({ pos, ...rule })),
        }
      // A new rule goes on top unless a position is given.
      firewall.rules.splice(Number(form.get('pos') ?? 0), 0, fields())
      return { status: 200, data: null }
    }
    let match = /^\/firewall\/rules\/(\d+)$/.exec(rest)
    if (match != null && method === 'DELETE') {
      firewall.rules.splice(Number(match[1]), 1)
      return { status: 200, data: null }
    }
    if (rest === '/firewall/ipset') {
      if (method === 'GET')
        return {
          status: 200,
          data: [...firewall.ipsets.keys()].map((name) => ({ name })),
        }
      const name = form.get('name') ?? ''
      if (firewall.ipsets.has(name))
        return {
          status: 500,
          errors: { name: `IPSet '${name}' already exists` },
        }
      firewall.ipsets.set(name, [])
      return { status: 200, data: null }
    }
    match = /^\/firewall\/ipset\/([^/]+)$/.exec(rest)
    const set = match == null ? undefined : firewall.ipsets.get(match[1]!)
    if (match != null && set != null) {
      if (method === 'GET')
        return { status: 200, data: set.map((cidr) => ({ cidr })) }
      if (method === 'POST') {
        set.push(form.get('cidr') ?? '')
        return { status: 200, data: null }
      }
      if (method === 'DELETE') {
        if (set.length > 0 && form.get('force') !== '1')
          return { status: 500, errors: { name: 'IPSet is not empty' } }
        firewall.ipsets.delete(match[1]!)
        return { status: 200, data: null }
      }
    }
    return { status: 501, errors: { path: `no route ${method} ${rest}` } }
  }

  /** A one-connection RFB 3.8 port with VNC authentication, as `qm vncproxy` gives. */
  private async vncProxy(password: string): Promise<number> {
    const server = createTcpServer((socket) => {
      server.close()
      this.vncConnections++
      socket.write('RFB 003.008\n')
      let stage = 0
      let buffer = Buffer.alloc(0)
      const challenge = randomBytes(16)
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        for (;;) {
          if (stage === 0 && buffer.length >= 12) {
            buffer = buffer.subarray(12)
            socket.write(Buffer.from([1, 2]))
            stage = 1
          } else if (stage === 1 && buffer.length >= 1) {
            buffer = buffer.subarray(1)
            socket.write(challenge)
            stage = 2
          } else if (stage === 2 && buffer.length >= 16) {
            const ok = buffer
              .subarray(0, 16)
              .equals(vncResponse(challenge, password))
            buffer = buffer.subarray(16)
            socket.write(Buffer.from([0, 0, 0, ok ? 0 : 1]))
            if (!ok) {
              socket.end()
              return
            }
            stage = 3
          } else if (stage === 3 && buffer.length >= 1) {
            // ClientInit: the server's init names the console.
            buffer = buffer.subarray(1)
            const name = Buffer.from('VM console')
            const init = Buffer.alloc(24)
            init.writeUInt16BE(640, 0)
            init.writeUInt16BE(480, 2)
            init.writeUInt32BE(name.length, 20)
            socket.write(Buffer.concat([init, name]))
            stage = 4
          } else if (stage === 4 && buffer.length > 0) {
            // Echoes whatever follows, so a test sees bytes both ways.
            socket.write(buffer)
            buffer = Buffer.alloc(0)
          } else return
        }
      })
    })
    this.servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }
}
