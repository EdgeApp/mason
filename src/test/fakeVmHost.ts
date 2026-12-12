import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { PAIRING_FILE } from '../node/identity.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { VmHostCapacity, VmHostUnavailable } from '../master/vmhosts.js'
import type {
  ProvisionResult,
  VmCreate,
  VmSnapshot,
  VmState,
  VmWan,
} from '../vmhost/host.js'
import {
  LINUX_IDENTITY_RESET,
  LINUX_MACHINE_ID_RESET,
  MACOS_BEFORE_COPY,
} from '../vmhost/identity.js'
import type { VmHostFacts, VmLedgerEntry } from '../shared/api/vmHosts.js'
import { imageById } from '../vmhost/images.js'
import { FakeCloud } from './fakeCloud.js'
import { quietMac } from './fakeMac.js'

export interface FakeVm {
  name: string
  os: 'linux' | 'darwin'
  cpus: number
  state: 'running' | 'stopped'
  image?: string
  from?: string
  snapshot?: true
  mac: string
  ip: string
  /** The node's public address it holds, with that address's MAC. */
  wanIp?: string
  machineId: string
  /** The host name its clone identity gave it. */
  hostName?: string
  /** The worker its first-boot script started. */
  node?: RunningNode
}

/**
 * A VM host in this process, as the master's `RemoteVmHost` drives it: a
 * VM's first-boot script boots a real worker from the pairing file in it,
 * listening on a local port its tunnel reaches; the identity reset clears
 * the VM's machine ID; a VM's VNC console is an echo server.
 */
export class FakeVmHost {
  readonly vms = new Map<string, FakeVm>()
  readonly created: VmCreate[] = []
  readonly scripts: Array<{ name: string; script: string; asRoot: boolean }> =
    []
  /** Every tunnel opened: VM, port and whether to its VNC server. */
  readonly tunnels: Array<[string, number, boolean]> = []
  cores = 10
  online = true
  /** The output a failing first-boot script ends with; it succeeds while unset. */
  failSetup: string | undefined
  /** The identity reset fails. */
  failReset = false
  /** Set to fail each clone identity script with this output. */
  failIdentity: string | undefined
  /** The workers it boots clear their own machine ID on `node.scrub` with `clone`. */
  workerResets = false
  /**
   * Runs once a VM is made, before create answers: it can stand for a long
   * image pull, or throw as a link that dropped mid-create.
   */
  afterCreate: ((spec: VmCreate) => void) | undefined
  readonly fingerprint = 'fake-vm-host'
  /** What `facts()` answers. */
  reported: VmHostFacts | undefined
  /** Every VM started again, and every restore: VM and snapshot. */
  readonly started: string[] = []
  readonly restores: Array<[string, string]> = []
  /** Each restore's `wan`, when it had one: VM and address. */
  readonly restoredWan: Array<[string, VmWan]> = []
  private nextIp = 2
  private vncServer: Server | undefined
  private vncPort = 0

  constructor(private readonly root: string) {}

  /** A Mac's Tart, as RemoteVmHost reports it from the node's facts, or a Proxmox node. */
  kind: 'tart' | 'proxmox' = 'tart'
  /** What a Proxmox VM's first boot reports through its guest agent. */
  firstBoot = 'running\n'
  backend(): 'tart' | 'proxmox' {
    return this.kind
  }

  async facts(): Promise<VmHostFacts> {
    this.check()
    if (this.reported == null) throw new Error('The fake VM host has no facts')
    return this.reported
  }

  /**
   * The VMs as a node's facts list them, snapshots left out, each with the
   * public address it holds.
   */
  ledger(): VmLedgerEntry[] {
    return [...this.vms.values()]
      .filter((vm) => vm.snapshot !== true)
      .map((vm, index) => ({
        name: vm.name,
        os: vm.os,
        cpus: vm.cpus,
        memoryMb: 1024,
        running: vm.state === 'running',
        mason: vm.name.startsWith('mason-'),
        vmid: 200 + index,
        wanIps: vm.wanIp == null ? [] : [vm.wanIp],
      }))
  }

  /** Gives a VM a public address: its virtual MAC from the facts, and the address. */
  private takeWan(vm: FakeVm, wan: VmWan | undefined): void {
    if (wan == null) return
    const facts = this.reported
    const entry =
      facts?.backend === 'proxmox'
        ? facts.wan?.addresses.find((address) => address.ip === wan.ip)
        : undefined
    if (entry == null)
      throw new Error(`${wan.ip} is not an address of this node`)
    vm.wanIp = wan.ip
    vm.ip = wan.ip
    vm.mac = entry.mac
  }

  /** An error a call throws while set, as a host failing to answer. */
  failing: Partial<Record<'get' | 'destroy' | 'provision', Error>> = {}

  private check(call?: 'get' | 'destroy' | 'provision'): void {
    if (!this.online) throw new VmHostUnavailable('The fake VM host is offline')
    const error = call == null ? undefined : this.failing[call]
    if (error != null) throw error
  }
  private own(name: string): FakeVm {
    const vm = this.vms.get(name)
    if (vm == null) throw new Error(`This host did not make ${name}`)
    return vm
  }
  private random(): string {
    return randomBytes(6).toString('hex')
  }

  /** A VM another master or a person made, under a name. */
  add(vm: Partial<FakeVm> & { name: string }): void {
    this.vms.set(vm.name, {
      os: 'linux',
      cpus: 1,
      state: 'running',
      mac: this.random(),
      ip: `192.168.64.${this.nextIp++}`,
      machineId: this.random(),
      ...vm,
    })
  }

  async create(spec: VmCreate): Promise<VmState> {
    this.check()
    const used = [...this.vms.values()]
      .filter((vm) => vm.state === 'running')
      .reduce((sum, vm) => sum + vm.cpus, 0)
    if (used + spec.cpus > this.cores)
      throw new VmHostCapacity(
        `${spec.name} needs ${spec.cpus} vCPUs; ${this.cores - used} are free`,
      )
    if (this.vms.has(spec.name)) throw new Error(`${spec.name} already exists`)
    let os: 'linux' | 'darwin'
    let machineId = this.random()
    if (spec.from != null) {
      const from = this.own(spec.from)
      if (from.snapshot !== true)
        throw new Error(`${spec.from} is not a snapshot`)
      os = from.os
      machineId = from.machineId
    } else
      // A Proxmox template's id is no catalog image: a Linux one.
      os = imageById(spec.image!)?.os ?? 'linux'
    this.created.push(spec)
    const vm: FakeVm = {
      name: spec.name,
      os,
      cpus: spec.cpus,
      state: 'running',
      ...(spec.image == null ? { from: spec.from! } : { image: spec.image }),
      mac: this.random(),
      ip: `192.168.64.${this.nextIp++}`,
      machineId,
    }
    this.takeWan(vm, spec.wan)
    this.vms.set(spec.name, vm)
    this.afterCreate?.(spec)
    return { name: vm.name, state: 'running', os, ip: vm.ip }
  }

  async provision(
    name: string,
    script: string,
    options: { asRoot?: boolean } = {},
  ): Promise<ProvisionResult> {
    this.check('provision')
    const vm = this.own(name)
    this.scripts.push({ name, script, asRoot: options.asRoot === true })
    // How a Proxmox VM's first boot ended, read through its guest agent.
    if (script.includes('/var/lib/mason-first-boot/'))
      return { code: 0, output: this.firstBoot }
    if (script === LINUX_MACHINE_ID_RESET) {
      if (this.failReset) return { code: 1, output: 'read-only file system\n' }
      vm.machineId = ''
      return { code: 0, output: '' }
    }
    // A macOS VM quieted before it is copied.
    if (script === MACOS_BEFORE_COPY) return { code: 0, output: '' }
    // A clone's own identity: a new machine ID and its name as host name.
    if (script.includes('/etc/machine-id.mason') || script.includes('scutil')) {
      if (this.failIdentity != null)
        return { code: 1, output: this.failIdentity }
      vm.machineId = this.random()
      vm.hostName = name
      return { code: 0, output: '' }
    }
    // A test machine's first-boot script: nothing here runs it.
    if (script.includes('/etc/mason-machine')) return { code: 0, output: '' }
    if (script === LINUX_IDENTITY_RESET) {
      if (this.failReset)
        return { code: 1, output: 'The machine ID is still set\n' }
      vm.machineId = ''
      return { code: 0, output: '' }
    }
    if (this.failSetup != null) return { code: 1, output: this.failSetup }
    const data = path.join(
      mkdtempSync(path.join(this.root, `${name}-`)),
      'data',
    )
    mkdirSync(data, { mode: 0o700 })
    writeFileSync(
      path.join(data, PAIRING_FILE),
      JSON.stringify(FakeCloud.pairing(script)),
      { mode: 0o600 },
    )
    const resets = this.workerResets
    vm.node = await startNode(
      {
        role: 'worker',
        data,
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        workerOptions: {
          flushMs: 50,
          systemRun: quietMac(),
          vmHost: null,
          identityReset: () => {
            if (!resets) return undefined
            vm.machineId = ''
            return { ok: true, output: '' }
          },
        },
      },
      () => undefined,
    )
    return { code: 0, output: '' }
  }

  async get(name: string): Promise<VmState> {
    this.check('get')
    const vm = this.own(name)
    return { name, state: vm.state, os: vm.os, ip: vm.ip }
  }

  async list(prefix: string): Promise<VmState[]> {
    this.check()
    return [...this.vms.values()]
      .filter((vm) => vm.snapshot !== true && vm.name.startsWith(prefix))
      .map((vm) => ({ name: vm.name, state: vm.state, os: vm.os }))
  }

  async stop(name: string): Promise<void> {
    this.check()
    const vm = this.own(name)
    vm.state = 'stopped'
    await vm.node?.close()
    vm.node = undefined
  }

  async start(name: string): Promise<VmState> {
    this.check()
    const vm = this.own(name)
    this.started.push(name)
    vm.state = 'running'
    if (vm.machineId === '') vm.machineId = this.random()
    return { name, state: 'running', os: vm.os, ip: vm.ip }
  }

  async restore(
    name: string,
    snapshot: string,
    options: { wan?: VmWan } = {},
  ): Promise<VmState> {
    this.check()
    const vm = this.own(name)
    const from = this.own(snapshot)
    if (from.snapshot !== true) throw new Error(`${snapshot} is not a snapshot`)
    this.restores.push([name, snapshot])
    if (options.wan != null) this.restoredWan.push([name, options.wan])
    Object.assign(vm, {
      state: 'running',
      from: snapshot,
      mac: this.random(),
      machineId: from.machineId === '' ? this.random() : from.machineId,
    })
    delete vm.wanIp
    this.takeWan(vm, options.wan)
    return { name, state: 'running', os: vm.os, ip: vm.ip }
  }

  /** Destroys asked for, failed ones included. */
  destroys = 0
  async destroy(name: string): Promise<void> {
    this.destroys++
    this.check('destroy')
    await this.stop(name)
    this.vms.delete(name)
  }

  /** A stopped copy; the VM stays, stopped (`keep` changes nothing on Tart). */
  async snapshot(
    name: string,
    snapshot: string,
    _options: { keep?: boolean } = {},
  ): Promise<{ name: string; diskGb: number }> {
    this.check()
    const vm = this.own(name)
    await this.stop(name)
    this.vms.set(snapshot, {
      name: snapshot,
      os: vm.os,
      cpus: 0,
      state: 'stopped',
      from: name,
      snapshot: true,
      mac: vm.mac,
      ip: vm.ip,
      machineId: vm.machineId,
    })
    return { name: snapshot, diskGb: 20 }
  }

  async snapshots(prefix: string): Promise<VmSnapshot[]> {
    this.check()
    return [...this.vms.values()]
      .filter((vm) => vm.snapshot === true && vm.name.startsWith(prefix))
      .map((vm) => ({ name: vm.name, os: vm.os, diskGb: 20, createdAt: 0 }))
  }

  async hasSnapshot(snapshot: string): Promise<boolean> {
    this.check()
    return this.vms.get(snapshot)?.snapshot === true
  }

  async deleteSnapshot(snapshot: string): Promise<void> {
    this.check()
    if (this.own(snapshot).snapshot !== true)
      throw new Error(`${snapshot} is not a snapshot`)
    this.vms.delete(snapshot)
  }

  async vnc(name: string): Promise<{ port: number; password: string }> {
    this.check()
    this.own(name)
    if (this.vncServer == null) {
      // A VNC server that echoes what it is sent.
      this.vncServer = createServer((socket) => socket.pipe(socket))
      await new Promise<void>((resolve) =>
        this.vncServer!.listen(0, '127.0.0.1', resolve),
      )
      this.vncPort = (this.vncServer.address() as { port: number }).port
    }
    return { port: this.vncPort, password: `vnc-${name}` }
  }

  /** The link port of a VM's worker, or its VNC server, on loopback. */
  tunnel(name: string, port: number, vnc = false): Duplex {
    this.check()
    this.tunnels.push([name, port, vnc])
    const vm = this.own(name)
    if (vnc) return connect({ host: '127.0.0.1', port: this.vncPort })
    if (port !== 9310 || vm.node?.link == null)
      throw new Error(`${name} has nothing on port ${port}`)
    return connect({ host: '127.0.0.1', port: vm.node.link.port })
  }

  async close(): Promise<void> {
    for (const vm of this.vms.values()) await vm.node?.close()
    this.vncServer?.close()
  }
}
