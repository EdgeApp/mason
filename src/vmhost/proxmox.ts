import { randomInt } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { duplexPair, type Duplex } from 'node:stream'
import type { RequestInit, Response } from 'undici'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type {
  ProxmoxFacts,
  ProxmoxStorage,
  VmImageOffer,
} from '../shared/api/vmHosts.js'
import {
  CapacityError,
  checkFits,
  freeCores,
  freeMemoryMb,
  Lock,
  MASON_RESERVE_MB,
  wholeGb,
  type HostResources,
  type LedgerVm,
} from './capacity.js'
import type { ProvisionResult, VmCreate, VmSnapshot, VmState } from './host.js'
import {
  distroByTemplate,
  MASON_TAG,
  PROXMOX_DISTROS,
  PROXMOX_POOL,
  SNAPSHOT_TAG,
  SNIPPETS_STORAGE,
  SUPERSEDED_TAG,
} from './proxmoxCatalog.js'
import { bridgeVncAuth } from './rfb.js'

/** Proxmox VE itself: its services and page cache, as Proxmox's own sizing guide keeps. */
export const PROXMOX_RESERVE_MB = 4096
/**
 * QEMU's memory beyond a guest's. Measured on a Proxmox node (QEMU 9.2): about 33
 * MB of its own and page tables of about 3.5 MB per GB of guest, so about 50
 * MB for a 4 GB guest and 135 MB for a 29 GB one. 256 covers any of them.
 */
export const QEMU_VM_OVERHEAD_MB = 256

const GIB = 1024 ** 3
const MASON_NAME = /^mason-[a-z0-9][a-z0-9-]{0,99}$/

/**
 * Where a restore keeps a VM until its copy starts: outside every master's
 * `mason-<id>-` and `mason-pool-` prefixes, so no list takes it for one of
 * theirs.
 */
const asideName = (name: string): string =>
  `mason-restoring-${name.slice('mason-'.length)}`

/** What Set up Proxmox leaves for the worker in `<data>/vmhost/proxmox-token` (mode 0600). */
export interface ProxmoxConfig {
  node: string
  /** `mason@pve!<node>` */
  tokenId: string
  secret: string
  /** The public-key pin of the node's API certificate. */
  pin: string
  storage: string
  bridge: string
}

/** A VM as the node lists it to root (the helper's `proxmox.ledger`). */
export interface ProxmoxVm {
  vmid: number
  name: string
  status: string
  template: boolean
  cpus: number
  /** Bytes. */
  maxmem: number
  maxdisk: number
  tags: string
  pool?: string
}

/** Everything about the node only root can read: the helper's `proxmox.ledger`. */
export interface ProxmoxNodeInfo {
  pveVersion: string
  node: string
  cluster: string | null
  vms: ProxmoxVm[]
  storages: Array<{
    storage: string
    type: string
    content: string
    total: number
    avail: number
    active: boolean
  }>
  bridges: string[]
  /** Mason's user and pool exist, and its snippets storage is on this node. */
  user: boolean
  pool: boolean
  snippets: boolean
  /** The public-key pin of the certificate the node's API serves now. */
  pin?: string
}

/** A failed API call or task; `capacity` when the node has no room. */
export class ProxmoxError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

type Form = Record<string, string | number | string[] | undefined>

/** Proxmox's API with Mason's token, trusting the node's certificate by its pin. */
export class ProxmoxApi {
  constructor(
    private readonly config: ProxmoxConfig,
    private readonly options: {
      base?: string
      fetch?: (url: string, init: RequestInit, pin: string) => Promise<Response>
      sleep?: (ms: number) => Promise<void>
      now?: () => number
    } = {},
  ) {}

  private async call(
    method: string,
    route: string,
    form?: Form,
  ): Promise<unknown> {
    const base = this.options.base ?? 'https://127.0.0.1:8006/api2/json'
    const body = new URLSearchParams()
    for (const [key, value] of Object.entries(form ?? {})) {
      if (value == null) continue
      for (const item of Array.isArray(value) ? value : [value])
        body.append(key, String(item))
    }
    const query = method === 'GET' || method === 'DELETE'
    const url = `${base}${route}${query && body.size > 0 ? `?${body}` : ''}`
    const response = await (this.options.fetch ?? pinnedFetch)(
      url,
      {
        method,
        headers: {
          Authorization: `PVEAPIToken=${this.config.tokenId}=${this.config.secret}`,
          ...(query
            ? {}
            : { 'Content-Type': 'application/x-www-form-urlencoded' }),
        },
        ...(query ? {} : { body: body.toString() }),
      },
      this.config.pin,
    ).catch((error: unknown) => {
      // undici's "fetch failed" says nothing; its cause says what did.
      const cause = (error as { cause?: Error }).cause
      throw new ProxmoxError(
        `Proxmox ${method} ${route}: ${cause?.message ?? (error as Error).message}`,
      )
    })
    const text = await response.text()
    let parsed: { data?: unknown; errors?: Record<string, string> } = {}
    try {
      parsed = JSON.parse(text) as typeof parsed
    } catch {
      // An error page; the status line says what failed.
    }
    if (!response.ok) {
      const details = Object.entries(parsed.errors ?? {})
        .map(([key, value]) => `${key}: ${value.trim()}`)
        .join('; ')
      throw new ProxmoxError(
        `Proxmox ${method} ${route}: ${response.status} ${response.statusText}${details === '' ? '' : ` (${details})`}`,
        response.status,
      )
    }
    return parsed.data ?? null
  }

  async get<T>(route: string, query?: Form): Promise<T> {
    return (await this.call('GET', route, query)) as T
  }

  /** A POST, PUT or DELETE; a task it starts is waited for. */
  async run<T = unknown>(
    method: 'POST' | 'PUT' | 'DELETE',
    route: string,
    form?: Form,
    timeoutMs = 10 * 60_000,
  ): Promise<T> {
    const data = await this.start(method, route, form)
    if (isTask(data)) await this.task(data, timeoutMs)
    return data as T
  }

  /** A POST, PUT or DELETE whose task, if it starts one, is not waited for. */
  async start(
    method: 'POST' | 'PUT' | 'DELETE',
    route: string,
    form?: Form,
  ): Promise<unknown> {
    return await this.call(method, route, form)
  }

  /** Waits for a task to end; one that ends other than `OK` throws. */
  async task(upid: string, timeoutMs: number): Promise<void> {
    const now = this.options.now ?? Date.now
    const sleep =
      this.options.sleep ??
      (async (ms: number): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, ms))
      })
    const until = now() + timeoutMs
    for (;;) {
      const status = await this.get<{ status: string; exitstatus?: string }>(
        `/nodes/${this.config.node}/tasks/${encodeURIComponent(upid)}/status`,
      )
      if (status.status === 'stopped') {
        if (status.exitstatus === 'OK') return
        throw new ProxmoxError(
          `Proxmox task failed: ${status.exitstatus ?? 'no status'}`,
        )
      }
      if (now() >= until)
        throw new ProxmoxError(`Proxmox task ${upid} did not end in time`)
      await sleep(1000)
    }
  }
}

/** An API answer that is a task's ID. */
const isTask = (data: unknown): data is string =>
  typeof data === 'string' && data.startsWith('UPID:')

/** The API calls the host makes, for tests to answer. */
export type ProxmoxApiLike = Pick<ProxmoxApi, 'get' | 'run' | 'start' | 'task'>

export interface ProxmoxHostOptions {
  /**
   * `<data>/vmhost`: the token file, and each VM's VNC password and own
   * copy of its user data.
   */
  dir: string
  /**
   * The root helper: `proxmox.ledger`, for what Mason's token cannot see,
   * and `proxmox.snippet.write` and `.remove`, for the snippets Proxmox
   * reads as root in root's own directory.
   */
  helper: (op: string, args: Record<string, unknown>) => Promise<unknown>
  api?: (config: ProxmoxConfig) => ProxmoxApiLike
  resources?: () => { cores: number; memoryMb: number }
  /** The ZFS cache limit in MB; 0 without ZFS. */
  zfsCacheMb?: () => number
  arch?: 'x64' | 'arm64'
  /** Connects to a VM's port or a VNC proxy port on the node. */
  dial?: (host: string, port: number) => Promise<Duplex>
  overheadMb?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** How long `provision` waits for a VM's guest agent. */
  agentWaitMs?: number
}

/** Whether this computer is a Proxmox VE node. */
export const isProxmoxNode = (
  exists: (file: string) => boolean = existsSync,
): boolean => exists('/usr/bin/pveversion') && exists('/etc/pve')

/** The ZFS cache limit from the kernel's ARC statistics, in MB; 0 without ZFS. */
export function zfsCacheLimitMb(
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): number {
  try {
    const line = read('/proc/spl/kstat/zfs/arcstats')
      .split('\n')
      .find((entry) => entry.startsWith('c_max '))
    const bytes = Number(line?.trim().split(/\s+/).at(-1))
    return Number.isFinite(bytes) ? Math.floor(bytes / 1024 ** 2) : 0
  } catch {
    return 0
  }
}

/** The first boot of every VM: the guest agent first, then what Mason asked for. */
export function withGuestAgent(userData: string): string {
  const body = userData.startsWith('#!')
    ? userData.slice(userData.indexOf('\n') + 1)
    : userData
  return [
    '#!/bin/bash',
    '# The guest agent tells the node this VM’s address and runs its commands.',
    'if ! command -v qemu-ga >/dev/null 2>&1; then',
    '  for attempt in 1 2 3 4 5; do',
    '    apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y qemu-guest-agent && break',
    '    sleep 10',
    '  done',
    'fi',
    'systemctl start qemu-guest-agent || true',
    body,
  ].join('\n')
}

const tagsOf = (vm: { tags?: string }): string[] =>
  (vm.tags ?? '').split(/[;, ]/).filter((tag) => tag !== '')

/**
 * A Proxmox VE node as a VM host: linked clones of Mason's templates in the
 * `mason` pool, started with cloud-init user data from the `mason-snippets`
 * storage, driven through the API with Mason's own token. Only what the
 * token cannot see — the node's other VMs, its storages and bridges — comes
 * from the root helper.
 */
export class ProxmoxHost {
  private readonly lock = new Lock()
  /**
   * VMs whose clone was started under the lock and that are not running
   * yet, at their size: the next create's room check counts them while
   * their copy and start run outside the lock.
   */
  private readonly starting = new Map<string, LedgerVm>()

  constructor(private readonly options: ProxmoxHostOptions) {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  }

  /** `<data>/vmhost`, where Set up Proxmox writes the token file. */
  get dir(): string {
    return this.options.dir
  }

  private get tokenFile(): string {
    return path.join(this.options.dir, 'proxmox-token')
  }

  /** The token Set up Proxmox left, or none before. */
  config(): ProxmoxConfig | undefined {
    try {
      return JSON.parse(readFileSync(this.tokenFile, 'utf8')) as ProxmoxConfig
    } catch {
      return undefined
    }
  }

  private setUp(): { config: ProxmoxConfig; api: ProxmoxApiLike } {
    const config = this.config()
    if (config == null)
      throw new Error('Proxmox is not set up for Mason yet: run Set up Proxmox')
    return {
      config,
      api: (this.options.api ?? ((c): ProxmoxApiLike => new ProxmoxApi(c)))(
        config,
      ),
    }
  }

  private async sleep(ms: number): Promise<void> {
    await (
      this.options.sleep ??
      (async (wait: number): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, wait))
      })
    )(ms)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private resources(
    info: Pick<ProxmoxNodeInfo, 'storages'>,
    storage?: string,
  ): HostResources {
    const raw = (
      this.options.resources ??
      ((): { cores: number; memoryMb: number } => ({
        cores: os.cpus().length,
        memoryMb: Math.floor(os.totalmem() / 1024 ** 2),
      }))
    )()
    const store = info.storages.find((entry) => entry.storage === storage)
    return {
      ...raw,
      diskGb: store == null ? 0 : store.total / GIB,
      freeDiskGb: store == null ? 0 : store.avail / GIB,
    }
  }

  private reserveMb(): number {
    return (
      PROXMOX_RESERVE_MB +
      (this.options.zfsCacheMb ?? ((): number => zfsCacheLimitMb()))() +
      MASON_RESERVE_MB
    )
  }

  private get overheadMb(): number {
    return this.options.overheadMb ?? QEMU_VM_OVERHEAD_MB
  }

  /** The node's VMs, storages and bridges, read by the helper as root. */
  async nodeInfo(): Promise<ProxmoxNodeInfo> {
    const info = (await this.options.helper(
      'proxmox.ledger',
      {},
    )) as ProxmoxNodeInfo
    this.repin(info.pin)
    return info
  }

  /**
   * Only the node's VMs and storages, read at once: what a fit is checked
   * against while the host's lock is held, so creates on one node do not
   * queue behind the whole ledger.
   */
  private async capacityInfo(
    node: string,
  ): Promise<Pick<ProxmoxNodeInfo, 'vms' | 'storages'>> {
    try {
      return (await this.options.helper('proxmox.capacity', {
        node,
      })) as Pick<ProxmoxNodeInfo, 'vms' | 'storages'>
    } catch (error) {
      // A helper from before this operation still answers the full read.
      if (!/is not a helper operation/.test(String(error))) throw error
      return await this.nodeInfo()
    }
  }

  /**
   * Keeps the token file's pin on the certificate the API serves, as root
   * read it: a renewed or uploaded certificate is trusted from the next
   * ledger read on, without Set up Proxmox again.
   */
  private repin(pin: string | undefined): void {
    const config = this.config()
    if (pin == null || config == null || config.pin === pin) return
    const temporary = `${this.tokenFile}.new`
    writeFileSync(temporary, JSON.stringify({ ...config, pin }), {
      mode: 0o600,
    })
    renameSync(temporary, this.tokenFile)
  }

  private ledgerOf(info: Pick<ProxmoxNodeInfo, 'vms'>): LedgerVm[] {
    const out: LedgerVm[] = info.vms
      .filter((vm) => !vm.template)
      .map((vm) => ({
        name: vm.name,
        os: 'linux' as const,
        cpus: vm.status === 'running' ? vm.cpus : 0,
        memoryMb:
          vm.status === 'running' ? Math.round(vm.maxmem / 1024 ** 2) : 0,
        running: vm.status === 'running',
        mason: tagsOf(vm).includes(MASON_TAG) && vm.pool === PROXMOX_POOL,
      }))
    // A VM still being copied or started counts at its size, once.
    for (const [name, vm] of this.starting) {
      const listed = out.findIndex((entry) => entry.name === name)
      if (listed < 0) out.push(vm)
      else if (!out[listed]!.running) out[listed] = vm
    }
    return out
  }

  /** Every VM on the node, Mason's or not. */
  async ledger(): Promise<LedgerVm[]> {
    return this.ledgerOf(await this.nodeInfo())
  }

  /** The storage new VMs go on: the one chosen at setup, else the roomiest that holds disks. */
  private storageOf(info: ProxmoxNodeInfo): string | undefined {
    const chosen = this.config()?.storage
    if (chosen != null) return chosen
    return [...info.storages]
      .filter(
        (entry) => entry.active && entry.content.split(',').includes('images'),
      )
      .sort((a, b) => b.avail - a.avail)[0]?.storage
  }

  async facts(): Promise<ProxmoxFacts> {
    const info = await this.nodeInfo()
    const config = this.config()
    const storage = this.storageOf(info)
    const resources = this.resources(info, storage)
    const ledger = this.ledgerOf(info)
    const others = ledger.filter((vm) => !vm.mason)
    const reserve = this.reserveMb()
    const freeGb = wholeGb(
      freeMemoryMb(resources, ledger, reserve, this.overheadMb),
    )
    const memoryGb = Math.floor(resources.memoryMb / 1024)
    const templates = info.vms.filter(
      (vm) => vm.template && tagsOf(vm).includes(MASON_TAG),
    )
    const images: VmImageOffer[] = templates.flatMap((vm) => {
      const distro = distroByTemplate(vm.name)
      return distro == null
        ? []
        : [
            {
              id: String(vm.vmid),
              label: distro.label,
              os: 'linux' as const,
              ref: vm.name,
              minDiskGb: Math.ceil(vm.maxdisk / GIB),
              pulled: true,
            },
          ]
    })
    const storages: ProxmoxStorage[] = info.storages
      .filter((entry) => entry.active)
      .map((entry) => ({
        id: entry.storage,
        type: entry.type,
        images: entry.content.split(',').includes('images'),
        totalGb: Math.floor(entry.total / GIB),
        freeGb: Math.floor(entry.avail / GIB),
      }))
    return {
      backend: 'proxmox',
      pveVersion: info.pveVersion,
      node: info.node,
      cluster: info.cluster,
      arch: this.options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64'),
      setUp: config != null && info.user && info.pool && info.snippets,
      storage: config?.storage ?? null,
      bridge: config?.bridge ?? null,
      storages,
      bridges: info.bridges,
      cores: resources.cores,
      freeCores: freeCores(resources, ledger),
      maxCpus: freeCores(resources, others),
      memoryGb,
      subscribableGb: wholeGb(
        freeMemoryMb(resources, others, reserve, this.overheadMb),
      ),
      freeMemoryGb: freeGb,
      keptGb: memoryGb - freeGb,
      zfsCacheGb: Math.floor(
        (this.options.zfsCacheMb ?? ((): number => zfsCacheLimitMb()))() / 1024,
      ),
      diskGb: Math.floor(resources.diskGb),
      freeDiskGb: Math.floor(resources.freeDiskGb),
      vms: ledger,
      images,
      distros: PROXMOX_DISTROS.map((distro) => ({
        distro: distro.distro,
        label: distro.label,
        made: templates.some((vm) => vm.name === distro.template),
      })),
    }
  }

  /** Templates are made by Add template; there is nothing to pull. */
  async pull(image: string): Promise<void> {
    const vm = (await this.vms()).find((entry) => String(entry.vmid) === image)
    if (vm == null || !vm.template)
      throw new Error(`${image} is not one of Mason's templates on this node`)
  }

  /** The VMs Mason's token can see: those in the `mason` pool. */
  private async vms(): Promise<ProxmoxVm[]> {
    const { config, api } = this.setUp()
    const list = await api.get<
      Array<Omit<ProxmoxVm, 'template'> & { template?: number | boolean }>
    >(`/nodes/${config.node}/qemu`)
    return list.map((vm) => ({
      ...vm,
      template: vm.template === 1 || vm.template === true,
    }))
  }

  /** A Mason VM by name; templates only with `template`. */
  private async find(
    name: string,
    template = false,
  ): Promise<ProxmoxVm | undefined> {
    if (!MASON_NAME.test(name)) throw new Error(`${name} is not a Mason VM`)
    return (await this.vms()).find(
      (vm) =>
        vm.name === name &&
        vm.template === template &&
        tagsOf(vm).includes(MASON_TAG),
    )
  }

  private async own(name: string): Promise<ProxmoxVm> {
    const vm = await this.find(name)
    if (vm == null) throw new Error(`This host did not make ${name}`)
    return vm
  }

  /** This worker's own copy of a VM's user data, which a restore reads. */
  private userData(name: string): string {
    return path.join(this.options.dir, `${name}.user-data`)
  }

  /** Removes a VM's snippet, through the helper, and this worker's copy. */
  private async dropUserData(name: string): Promise<void> {
    rmSync(this.userData(name), { force: true })
    await this.options.helper('proxmox.snippet.remove', { name })
  }

  /**
   * A linked clone of one of Mason's templates (`image`, its VM id) or of a
   * pool's snapshot (`from`), sized, given its user data and started under
   * the host's lock. Its address comes later, from its guest agent.
   */
  async create(spec: VmCreate): Promise<VmState> {
    if (!MASON_NAME.test(spec.name))
      throw new Error(`${spec.name} is not a Mason VM name`)
    if ((spec.image == null) === (spec.from == null))
      throw new Error('A VM starts from a template or a snapshot')
    if (spec.userData == null)
      throw new Error('A Proxmox VM starts with its user data')
    const vms = await this.vms()
    const source =
      spec.image != null
        ? vms.find(
            (vm) =>
              String(vm.vmid) === spec.image &&
              vm.template &&
              tagsOf(vm).includes(MASON_TAG),
          )
        : vms.find(
            (vm) =>
              vm.name === spec.from &&
              vm.template &&
              tagsOf(vm).includes(SNAPSHOT_TAG) &&
              !tagsOf(vm).includes(SUPERSEDED_TAG),
          )
    if (source == null)
      throw new Error(
        spec.image != null
          ? `${spec.image} is not one of Mason's templates on this node`
          : `${spec.from!} is not a snapshot on this node`,
      )
    return await this.make(source, spec, withGuestAgent(spec.userData))
  }

  /**
   * Clones, configures and starts a VM. The room check, a restore's removal
   * and the clone's start hold the host's lock; the VM then counts as
   * starting at its size while its copy, settings and start run outside
   * it, so creates on one node overlap. With `replaces` (a restore), the
   * VM of that name is stopped and set aside under the same hold once its
   * copy fits without it, its disk not counted again, so no other create
   * takes its room in between. It is deleted once its copy starts, and put
   * back, stopped, with its user data, if its copy fails.
   */
  private async make(
    source: ProxmoxVm,
    spec: Omit<VmCreate, 'image' | 'from' | 'userData'>,
    snippet: string,
    options: { replaces?: ProxmoxVm } = {},
  ): Promise<VmState> {
    const { config, api } = this.setUp()
    const name = spec.name
    const memoryMb = spec.memoryGb * 1024
    const replaces = options.replaces
    const clone = await this.lock.run(async () => {
      const info = await this.capacityInfo(config.node)
      let ledger = this.ledgerOf(info)
      // A restore leaves out its own VM, and one a restore it did not live
      // through left aside: setAside removes that one.
      if (replaces != null)
        ledger = ledger.filter(
          (vm) => vm.name !== name && vm.name !== asideName(name),
        )
      else if (
        info.vms.some((vm) => vm.name === name) ||
        this.starting.has(name)
      )
        throw new Error(`${name} already exists`)
      checkFits(
        {
          os: 'linux',
          cpus: spec.cpus,
          memoryMb,
          diskGb: replaces != null ? 0 : spec.diskGb,
        },
        this.resources(info, config.storage),
        ledger,
        this.reserveMb(),
        this.overheadMb,
      )
      // A restore's VM goes aside under the same hold, once its copy fits.
      if (replaces != null) await this.setAside(replaces, name)
      const started = await this.startClone(api, config, source.vmid, {
        name,
        pool: PROXMOX_POOL,
        full: 0,
      }).catch(async (error: unknown) => {
        // The clone that did not start made nothing. A put-back that fails
        // leaves the VM aside, where destroy still finds it; the caller
        // needs the clone's failure.
        if (replaces != null)
          await this.putBack(replaces, name, snippet).catch(() => undefined)
        throw error
      })
      this.starting.set(name, {
        name,
        os: 'linux',
        cpus: spec.cpus,
        memoryMb,
        running: true,
        mason: true,
      })
      return started
    })
    const vm = `/nodes/${config.node}/qemu/${clone.vmid}`
    try {
      try {
        if (clone.task != null) await api.task(clone.task, 10 * 60_000)
        // It holds the VM's secrets: only this worker's user and root read
        // it. Proxmox reads the snippet as root, so the helper writes it in
        // root's own directory, where no link of this user's can stand.
        writeFileSync(this.userData(name), snippet, { mode: 0o600 })
        chmodSync(this.userData(name), 0o600)
        await this.options.helper('proxmox.snippet.write', {
          name,
          data: snippet,
        })
        await api.run('PUT', `${vm}/config`, {
          cores: spec.cpus,
          sockets: 1,
          memory: memoryMb,
          ipconfig0: 'ip=dhcp',
          cicustom: `user=${SNIPPETS_STORAGE}:snippets/${name}.yaml`,
          tags: MASON_TAG,
        })
        if (spec.diskGb * GIB > source.maxdisk)
          await api.run('PUT', `${vm}/resize`, {
            disk: 'scsi0',
            size: `${spec.diskGb}G`,
          })
        await api.run('POST', `${vm}/status/start`).catch((error: unknown) => {
          // A hookscript's pre-start refusal or a short host is no room.
          if (
            /not enough memory|pre-start|hookscript|out of memory/i.test(
              String(error),
            )
          )
            throw new CapacityError((error as Error).message)
          throw error
        })
      } catch (error) {
        // The VM goes back under its name only once its copy is gone: two
        // VMs under one name would leave find and destroy to whichever the
        // node lists first. A copy that stays keeps the name, and the VM
        // stays aside, where destroy still finds it.
        const gone = await this.removeOwn(clone.vmid, name).catch(() => false)
        if (replaces != null && gone)
          await this.putBack(replaces, name, snippet).catch(() => undefined)
        throw error
      }
    } finally {
      this.starting.delete(name)
    }
    if (replaces != null)
      await this.remove(replaces.vmid, asideName(name), false).catch(
        () => undefined,
      )
    return { name, state: 'running', os: 'linux' }
  }

  /** A restore's VM, stopped and renamed out of the way. */
  private async setAside(vm: ProxmoxVm, name: string): Promise<void> {
    const { config, api } = this.setUp()
    const aside = asideName(name)
    // One left by a restore this worker did not live through.
    const left = await this.find(aside)
    if (left != null)
      await this.remove(left.vmid, aside, left.status === 'running')
    const route = `/nodes/${config.node}/qemu/${vm.vmid}`
    if (vm.status === 'running') await api.run('POST', `${route}/status/stop`)
    await api.run('PUT', `${route}/config`, { name: aside })
    rmSync(path.join(this.options.dir, `${name}.vnc`), { force: true })
  }

  /**
   * A restore's VM back under its own name, stopped, after its copy failed,
   * with its user data written again: removing the copy took it.
   */
  private async putBack(
    vm: ProxmoxVm,
    name: string,
    snippet: string,
  ): Promise<void> {
    const { config, api } = this.setUp()
    await api.run('PUT', `/nodes/${config.node}/qemu/${vm.vmid}/config`, {
      name,
    })
    writeFileSync(this.userData(name), snippet, { mode: 0o600 })
    chmodSync(this.userData(name), 0o600)
    await this.options.helper('proxmox.snippet.write', { name, data: snippet })
  }

  /**
   * Takes a free VM ID and starts a clone to it. Proxmox gives the same next
   * ID to callers that ask together (another node's Mason, Add template),
   * so an ID taken meanwhile is asked for again; a clone that did not start
   * made nothing, so nothing is removed for it. Called under the host's lock,
   * so this worker's own clones never share an ID.
   */
  private async startClone(
    api: ProxmoxApiLike,
    config: ProxmoxConfig,
    from: number,
    form: Record<string, string | number | undefined>,
  ): Promise<{ vmid: number; task?: string }> {
    for (let attempt = 1; ; attempt++) {
      const vmid = Number(await api.get<string | number>('/cluster/nextid'))
      try {
        const data = await api.start(
          'POST',
          `/nodes/${config.node}/qemu/${from}/clone`,
          { newid: vmid, ...form },
        )
        return { vmid, ...(isTask(data) ? { task: data } : {}) }
      } catch (error) {
        if (attempt >= 3 || !/already exists/i.test(String(error))) throw error
      }
    }
  }

  /**
   * Removes a VM this host's failed call made: only one at that ID under
   * the name it was given, since a clone whose ID another caller took
   * fails with that caller's VM there. Answers whether no VM of that name
   * is left at the ID: a config that cannot be read counts as gone only
   * when the node lists no VM at the ID, and a refused delete is not gone.
   */
  private async removeOwn(
    vmid: number,
    name: string,
    running = true,
  ): Promise<boolean> {
    const { config, api } = this.setUp()
    const settings = await api
      .get<{ name?: string }>(`/nodes/${config.node}/qemu/${vmid}/config`)
      .catch(() => undefined)
    if (settings == null)
      return await this.vms().then(
        (vms) => !vms.some((vm) => vm.vmid === vmid),
        () => false,
      )
    if (settings.name !== name) return true
    await this.remove(vmid, name, running)
    return true
  }

  /** A VM's IPv4 address from its guest agent; none until the agent runs. */
  private async ip(vmid: number): Promise<string | undefined> {
    const { config, api } = this.setUp()
    const answer = await api
      .get<{
        result?: Array<{
          name: string
          'ip-addresses'?: Array<{
            'ip-address-type': string
            'ip-address': string
          }>
        }>
      }>(`/nodes/${config.node}/qemu/${vmid}/agent/network-get-interfaces`)
      .catch(() => undefined)
    for (const nic of answer?.result ?? []) {
      if (nic.name === 'lo') continue
      const v4 = nic['ip-addresses']?.find(
        (entry) =>
          entry['ip-address-type'] === 'ipv4' &&
          !entry['ip-address'].startsWith('127.'),
      )
      if (v4 != null) return v4['ip-address']
    }
    return undefined
  }

  async get(name: string): Promise<VmState> {
    const vm = await this.find(name)
    if (vm == null) return { name, state: 'missing', os: 'linux' }
    if (vm.status !== 'running') return { name, state: 'stopped', os: 'linux' }
    const ip = await this.ip(vm.vmid)
    return {
      name,
      state: 'running',
      os: 'linux',
      ...(ip == null ? {} : { ip }),
    }
  }

  /** Mason's VMs whose names start with `prefix`; never its templates. */
  async list(prefix: string): Promise<VmState[]> {
    return (await this.vms())
      .filter(
        (vm) =>
          !vm.template &&
          vm.name.startsWith(prefix) &&
          MASON_NAME.test(vm.name) &&
          tagsOf(vm).includes(MASON_TAG),
      )
      .map((vm) => ({
        name: vm.name,
        state: vm.status === 'running' ? 'running' : 'stopped',
        os: 'linux',
      }))
  }

  /** The pools' snapshots whose names start with `prefix`. */
  /**
   * The node's live snapshots, from its VM list alone: a template's time is
   * in its config, one read each, and no caller asks for it.
   */
  async snapshots(prefix: string): Promise<VmSnapshot[]> {
    this.setUp()
    return (await this.vms())
      .filter((vm) => {
        const tags = tagsOf(vm)
        return (
          vm.template &&
          vm.name.startsWith(prefix) &&
          tags.includes(SNAPSHOT_TAG) &&
          !tags.includes(SUPERSEDED_TAG)
        )
      })
      .map((vm) => ({
        name: vm.name,
        os: 'linux',
        diskGb: Math.ceil(vm.maxdisk / GIB),
      }))
  }

  /**
   * Starts a stopped VM again, under the host's lock, if it still fits:
   * a stopped VM holds no CPUs or memory, so another may have taken them.
   */
  async start(name: string): Promise<VmState> {
    const vm = await this.own(name)
    if (vm.status === 'running') return { name, state: 'running', os: 'linux' }
    const { config, api } = this.setUp()
    await this.lock.run(async () => {
      const info = await this.capacityInfo(config.node)
      checkFits(
        {
          os: 'linux',
          cpus: vm.cpus,
          memoryMb: Math.round(vm.maxmem / 1024 / 1024),
          diskGb: 0,
        },
        this.resources(info, config.storage),
        this.ledgerOf(info),
        this.reserveMb(),
        this.overheadMb,
      )
      await api.run(
        'POST',
        `/nodes/${config.node}/qemu/${vm.vmid}/status/start`,
      )
    })
    return { name, state: 'running', os: 'linux' }
  }

  /**
   * Puts a VM back as one of its snapshots was: a linked clone of the
   * snapshot is made under its name, with the VM's vCPUs, memory and disk
   * and its own user data, and started, and the VM is deleted once the clone
   * starts. Its user data installs the same keys, if cloud-init runs it
   * again. One that fails leaves the VM as it was, stopped.
   */
  async restore(name: string, snapshot: string): Promise<VmState> {
    const vm = await this.own(name)
    const source = (await this.vms()).find(
      (entry) =>
        entry.name === snapshot &&
        entry.template &&
        tagsOf(entry).includes(SNAPSHOT_TAG) &&
        !tagsOf(entry).includes(SUPERSEDED_TAG),
    )
    if (source == null)
      throw new Error(`${snapshot} is not a snapshot on this node`)
    const snippet = readFileSync(this.userData(name), 'utf8')
    const spec = {
      name,
      cpus: vm.cpus,
      memoryGb: Math.max(1, Math.round(vm.maxmem / GIB)),
      diskGb: Math.ceil(vm.maxdisk / GIB),
    }
    // Refused while the VM is still there: it must fit once it is gone.
    return await this.make(source, spec, snippet, { replaces: vm })
  }

  async stop(name: string): Promise<void> {
    const vm = await this.own(name)
    if (vm.status !== 'running') return
    const { config, api } = this.setUp()
    await api.run('POST', `/nodes/${config.node}/qemu/${vm.vmid}/status/stop`)
  }

  /**
   * Stops and deletes a VM, its disks and its user data, and the snapshot
   * it was a linked clone of when that was superseded and this was its last
   * clone.
   */
  async destroy(name: string): Promise<void> {
    const vm = await this.find(name)
    if (vm != null) await this.remove(vm.vmid, name, vm.status === 'running')
    else await this.dropUserData(name).catch(() => undefined)
    // One a restore it did not live through left aside goes with it.
    const aside = name.startsWith('mason-')
      ? await this.find(asideName(name))
      : undefined
    if (aside != null)
      await this.remove(aside.vmid, asideName(name), aside.status === 'running')
    rmSync(path.join(this.options.dir, `${name}.vnc`), { force: true })
  }

  /**
   * Deletes a VM; then, when it was a linked clone of a superseded
   * snapshot, that snapshot too if no other clone still uses it.
   */
  private async remove(
    vmid: number,
    name: string,
    running = true,
  ): Promise<void> {
    const { config, api } = this.setUp()
    const vm = `/nodes/${config.node}/qemu/${vmid}`
    const parent = await api
      .get<Record<string, unknown>>(`${vm}/config`)
      .then(linkedParent)
      .catch(() => undefined)
    if (running)
      await api.run('POST', `${vm}/status/stop`).catch(() => undefined)
    await api.run('DELETE', vm, { purge: 1, 'destroy-unreferenced-disks': 1 })
    await this.dropUserData(name).catch(() => undefined)
    if (parent != null) await this.sweep(parent).catch(() => undefined)
  }

  /**
   * The VM becomes the pool's snapshot: shut down, renamed and turned into a
   * template, so the next machine is a linked clone of it. A VM cloned from
   * an earlier snapshot is copied whole into the new one first: a template
   * of a linked clone would keep the earlier snapshot alive as long as
   * itself, and each retirement would lengthen the chain. With `keep` (a
   * test machine's snapshot) the VM stays as it was, and the snapshot is
   * always a whole copy of it.
   */
  async snapshot(
    name: string,
    snapshot: string,
    options: { keep?: boolean } = {},
  ): Promise<{ name: string; diskGb: number }> {
    if (!MASON_NAME.test(snapshot))
      throw new Error(`${snapshot} is not a Mason snapshot name`)
    const vm = await this.own(name)
    const { config, api } = this.setUp()
    const route = `/nodes/${config.node}/qemu/${vm.vmid}`
    if (vm.status === 'running' && options.keep !== true)
      await api.run('POST', `${route}/status/shutdown`, {
        timeout: 120,
        forceStop: 1,
      })
    const existing = await this.find(snapshot, true)
    if (existing != null) await this.deleteSnapshot(snapshot)
    const parent = linkedParent(
      await api.get<Record<string, unknown>>(`${route}/config`),
    )
    const fromSnapshot =
      parent != null &&
      (await this.vms()).some(
        (entry) =>
          entry.vmid === parent && tagsOf(entry).includes(SNAPSHOT_TAG),
      )
    const keep = options.keep === true
    if (!keep)
      rmSync(path.join(this.options.dir, `${name}.vnc`), { force: true })
    let target = vm.vmid
    if (fromSnapshot || keep) {
      // The ID is taken and the copy started under the lock; the copy
      // itself, which can take an hour, runs outside it.
      const started = await this.lock.run(
        async () =>
          await this.startClone(api, config, vm.vmid, {
            name: snapshot,
            pool: PROXMOX_POOL,
            full: 1,
            storage: config.storage,
          }),
      )
      target = started.vmid
      try {
        if (started.task != null) await api.task(started.task, 60 * 60_000)
      } catch (error) {
        await this.removeOwn(target, snapshot, false).catch(() => undefined)
        throw error
      }
      if (!keep) await this.remove(vm.vmid, name, false)
    }
    const made = `/nodes/${config.node}/qemu/${target}`
    await api.run('PUT', `${made}/config`, {
      name: snapshot,
      tags: `${MASON_TAG};${SNAPSHOT_TAG}`,
      delete: 'cicustom',
    })
    if (!keep) await this.dropUserData(name).catch(() => undefined)
    await api.run('POST', `${made}/template`)
    return { name: snapshot, diskGb: Math.ceil(vm.maxdisk / GIB) }
  }

  /**
   * Deletes a snapshot; one that linked clones still use is marked
   * superseded instead, and a later sweep deletes it once they are gone.
   */
  async deleteSnapshot(snapshot: string): Promise<void> {
    const vm = await this.find(snapshot, true)
    if (vm == null || !tagsOf(vm).includes(SNAPSHOT_TAG))
      throw new Error(`${snapshot} is not a snapshot`)
    const { config, api } = this.setUp()
    const route = `/nodes/${config.node}/qemu/${vm.vmid}`
    try {
      await api.run('DELETE', route, {
        purge: 1,
        'destroy-unreferenced-disks': 1,
      })
    } catch (error) {
      if (!/linked clone|still in use/i.test(String(error))) throw error
      await api.run('PUT', `${route}/config`, {
        name: `mason-superseded-${vm.vmid}`,
        tags: `${MASON_TAG};${SNAPSHOT_TAG};${SUPERSEDED_TAG}`,
      })
    }
  }

  /**
   * Deletes a superseded snapshot once no clone uses it any more; Proxmox
   * refuses while one does. Only the given one is tried: each removal
   * sweeps the parent of the VM it removed, not every superseded snapshot.
   */
  private async sweep(vmid: number): Promise<void> {
    const { config, api } = this.setUp()
    for (const vm of await this.vms())
      if (
        vm.vmid === vmid &&
        vm.template &&
        tagsOf(vm).includes(SUPERSEDED_TAG)
      )
        await api
          .run('DELETE', `/nodes/${config.node}/qemu/${vm.vmid}`, {
            purge: 1,
            'destroy-unreferenced-disks': 1,
          })
          .catch(() => undefined)
  }

  async hasSnapshot(snapshot: string): Promise<boolean> {
    if (!MASON_NAME.test(snapshot)) return false
    const vm = await this.find(snapshot, true)
    return (
      vm != null &&
      tagsOf(vm).includes(SNAPSHOT_TAG) &&
      !tagsOf(vm).includes(SUPERSEDED_TAG)
    )
  }

  /**
   * A VM's screen-sharing password: Mason's own for that VM, kept beside the
   * token. Each connection opens a new `vncproxy` port, whose one-time
   * password the worker answers for the client.
   */
  async vnc(name: string): Promise<{ port: number; password: string }> {
    await this.own(name)
    const file = path.join(this.options.dir, `${name}.vnc`)
    let password: string
    try {
      password = readFileSync(file, 'utf8').trim()
    } catch {
      const letters =
        'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
      password = Array.from(
        { length: 8 },
        () => letters[randomInt(letters.length)],
      ).join('')
      writeFileSync(file, password, { mode: 0o600 })
    }
    return { port: 0, password }
  }

  private async dial(host: string, port: number): Promise<Duplex> {
    if (this.options.dial != null) return await this.options.dial(host, port)
    return await new Promise<Duplex>((resolve, reject) => {
      const socket = connect({ host, port })
      socket.once('connect', () => {
        socket.removeListener('error', reject)
        resolve(socket)
      })
      socket.once('error', reject)
    })
  }

  /**
   * A byte stream to a port of one of Mason's VMs, at the address its guest
   * agent reports, or with `vnc` to its console through a new `vncproxy`.
   */
  async tunnel(name: string, port: number, vnc = false): Promise<Duplex> {
    const vm = await this.own(name)
    if (!vnc) {
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error('Invalid port')
      const ip = await this.ip(vm.vmid)
      if (ip == null) throw new Error(`${name} has no address yet`)
      return await this.dial(ip, port)
    }
    const { password } = await this.vnc(name)
    const { config, api } = this.setUp()
    const [near, far] = duplexPair()
    bridgeVncAuth(far, password, async () => {
      const proxy = await api.run<{ port: string | number; password: string }>(
        'POST',
        `/nodes/${config.node}/qemu/${vm.vmid}/vncproxy`,
        { 'generate-password': 1 },
      )
      return {
        socket: await this.dial('127.0.0.1', Number(proxy.port)),
        password: proxy.password,
      }
    }).catch(() => {
      // A refused password ends the stream with its reason: let that through.
      if (!far.writableEnded) far.destroy()
    })
    return near
  }

  /**
   * Runs a script in a VM as root through its guest agent: no SSH. Waits
   * for the agent, which the VM installs on its first boot. The agent runs
   * everything as root, so `asRoot` changes nothing.
   */
  async provision(
    name: string,
    script: string,
    _options: { asRoot?: boolean } = {},
  ): Promise<ProvisionResult> {
    const vm = await this.own(name)
    const { config, api } = this.setUp()
    const route = `/nodes/${config.node}/qemu/${vm.vmid}/agent`
    const until = this.now() + (this.options.agentWaitMs ?? 15 * 60_000)
    let pid: number | undefined
    for (;;) {
      try {
        pid = (
          await api.run<{ pid: number }>('POST', `${route}/exec`, {
            command: ['bash', '-s'],
            'input-data': script,
          })
        ).pid
        break
      } catch (error) {
        if (this.now() >= until)
          throw new Error(
            `${name}'s guest agent did not answer: ${(error as Error).message}`,
          )
        await this.sleep(5000)
      }
    }
    for (;;) {
      const status = await api.get<{
        exited?: number | boolean
        exitcode?: number
        'out-data'?: string
        'err-data'?: string
      }>(`${route}/exec-status`, { pid })
      if (status.exited === 1 || status.exited === true)
        return {
          code: status.exitcode ?? 255,
          output: `${status['out-data'] ?? ''}${status['err-data'] ?? ''}`,
        }
      if (this.now() >= until)
        throw new Error(`The script in ${name} did not end in time`)
      await this.sleep(2000)
    }
  }
}

/**
 * The VM a linked clone's disks come from: its volumes name the template's
 * base volume first, as `local-zfs:base-109-disk-0/vm-110-disk-0` or
 * `local:109/base-109-disk-0.qcow2/110/vm-110-disk-0.qcow2`.
 */
export function linkedParent(
  config: Record<string, unknown>,
): number | undefined {
  for (const [key, value] of Object.entries(config)) {
    if (!/^(scsi|virtio|sata|ide)\d+$/.test(key) || typeof value !== 'string')
      continue
    const match = /(?:^|[:/])base-(\d+)-disk-\d+[^/,]*\//.exec(value)
    if (match != null) return Number(match[1])
  }
  return undefined
}

/** Whether a token file exists: Set up Proxmox has written one. */
export const hasProxmoxToken = (dir: string): boolean =>
  existsSync(path.join(dir, 'proxmox-token'))
