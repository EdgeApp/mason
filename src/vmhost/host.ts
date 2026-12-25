import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { connect, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import { sshKeyPair } from '../master/relay/onward.js'
import {
  CapacityError,
  checkFits,
  freeCores,
  freeMemoryMb,
  Lock,
  macosGuests,
  MAX_MACOS_GUESTS,
  wholeGb,
  type HostResources,
  type LedgerVm,
} from './capacity.js'
import { imageById, imageOffers, type ImageOffer } from './images.js'
import { parseVnc, TartError, type TartCli } from './tart.js'

/** What a Mac reports as a VM host. */
export interface TartFacts {
  backend: 'tart'
  /**
   * Null until Tart and the helper's softnet are installed; Install Tart
   * installs both.
   */
  tartVersion: string | null
  /** Whether Homebrew is installed (Tart's installer needs it, and installs it first). */
  brew: boolean
  cores: number
  freeCores: number
  /** Physical memory, whole GB. */
  memoryGb: number
  /** The most one VM can have with none running. */
  subscribableGb: number
  /** The most a new VM can have now. */
  freeMemoryGb: number
  /** Kept for the host, Mason and the VMs already running. */
  keptGb: number
  diskGb: number
  freeDiskGb: number
  macosGuests: number
  maxMacosGuests: number
  vms: LedgerVm[]
  images: ImageOffer[]
}

/** A VM Mason made, as kept beside it: what the host needs after a restart. */
interface VmRecord {
  name: string
  os: 'linux' | 'darwin'
  image?: string
  from?: string
  /** A stopped copy made by `snapshot`, never run itself. */
  snapshot?: true
  createdAt: number
}

/** A snapshot this host made, for a pool's next machine. */
export interface VmSnapshot {
  name: string
  os: 'linux' | 'darwin'
  diskGb: number
  /** When it was made, where the host's list says so: Tart's; not Proxmox's. */
  createdAt?: number
}

export interface VmCreate {
  name: string
  /** An `ImageOffer.id`, or a snapshot this host made (`from`). */
  image?: string
  from?: string
  cpus: number
  memoryGb: number
  diskGb: number
  /**
   * A first-boot script. A Proxmox VM runs it through cloud-init; a Tart
   * VM ignores it and is provisioned over SSH instead.
   */
  userData?: string
  /** One of a Proxmox node's public addresses, for the VM's only interface. */
  wan?: VmWan
}

/**
 * A public address a VM is made with, and whose inbound rules it gets: a
 * test machine's open ones, or a pool's. The MAC is the node's own.
 */
export interface VmWan {
  ip: string
  inbound: 'open' | 'pool'
  /**
   * A pool's: the master's link and mesh ports, which its rules open;
   * Mason's defaults, 9310 and 9330, when unset.
   */
  ports?: { link: number; mesh: number }
}

export interface VmState {
  name: string
  state: 'running' | 'stopped' | 'missing'
  os?: 'linux' | 'darwin'
  ip?: string
}

export interface VmHostOptions {
  /** `<data>/vmhost`: the VMs' records, keys and logs. */
  dir: string
  tart: TartCli
  /** Cores, memory and the disk Tart's VMs live on; this computer's by default. */
  resources?: () => HostResources
  /** Whether Homebrew is installed. */
  brew?: () => boolean
  ssh?: {
    /** The port a VM's sshd listens on (22); tests give their own. */
    port?: number
    /** The address to dial for a VM's IP; the IP itself by default. */
    host?: (ip: string) => string
    connectTimeoutMs?: number
    /** Connection attempts while a VM boots (2 s apart). */
    attempts?: number
  }
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** How long a started VM has to print its VNC server. */
  vncWaitMs?: number
}

/** Mason's VMs, snapshots and test machines: never another VM on the host. */
const MASON_NAME = /^mason-[a-z0-9][a-z0-9-]{0,99}$/

/**
 * Where a restore keeps a VM until its copy runs: outside every master's
 * `mason-<id>-` and `mason-pool-` prefixes, so no list takes it for one of
 * theirs.
 */
const asideName = (name: string): string =>
  `mason-restoring-${name.slice('mason-'.length)}`

/** The account Cirrus Labs' images log in with, reachable only from the host's NAT. */
const IMAGE_USER = 'admin'
const IMAGE_PASSWORD = 'admin'

/** A VM's key: `key.new` until password login is off, then `key`. */
const KEYS = ['key', 'key.new']

/** Where Tart keeps its VMs: TART_HOME, else ~/.tart. */
export const tartHome = (): string =>
  process.env.TART_HOME ?? path.join(os.homedir(), '.tart')

/** This computer's cores, memory and the disk under Tart's home. */
export function localResources(dir = tartHome()): HostResources {
  let at = dir
  while (!existsSync(at) && path.dirname(at) !== at) at = path.dirname(at)
  const disk = statfsSync(at)
  return {
    cores: os.availableParallelism(),
    memoryMb: Math.floor(os.totalmem() / 1024 ** 2),
    diskGb: (disk.blocks * disk.bsize) / 1e9,
    freeDiskGb: (disk.bavail * disk.bsize) / 1e9,
  }
}

/**
 * Whether this computer can host Tart VMs: a Mac with Apple silicon that is
 * not itself a VM (Virtualization.framework does not nest).
 */
export function canHostVms(
  platform: string = process.platform,
  arch: string = process.arch,
  inVm: () => boolean = (): boolean =>
    execFileSync('sysctl', ['-n', 'kern.hv_vmm_present'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim() === '1',
): boolean {
  if (platform !== 'darwin' || arch !== 'arm64') return false
  try {
    return !inVm()
  } catch {
    return true
  }
}

/** The output of a command run in a VM. */
export interface ProvisionResult {
  code: number
  output: string
}

/**
 * A Mac as a VM host: Tart VMs started within what the host can give,
 * provisioned over SSH, snapshotted as APFS clones, with a VNC console each.
 */
export class VmHost {
  private readonly lock = new Lock()
  /** VMs started but not yet listed as running. */
  private readonly starting = new Map<string, LedgerVm>()
  /** Each running VM's VNC server, from its `tart run` output; never stored elsewhere. */
  private readonly vncs = new Map<string, { port: number; password: string }>()
  /** VMs whose key is being installed. */
  private readonly keying = new Map<string, Promise<void>>()
  /** SSH connections to VMs that are open or logging in. */
  private readonly clients = new Map<ssh2.Client, Socket>()
  /** Aborted by `close`. */
  private readonly stopping = new AbortController()

  constructor(private readonly options: VmHostOptions) {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  }

  /**
   * Ends every SSH connection to a VM, with the script it runs, and starts
   * no other: this node is stopping.
   */
  close(): void {
    this.stopping.abort()
    for (const client of this.clients.keys()) this.drop(client)
  }

  /**
   * Ends a connection at once. ssh2's `end()` waits for the VM to close its
   * side, which a deleted one never does, and the socket would keep this
   * process running; its `destroy()` does nothing once either side has
   * ended. So the socket itself is destroyed.
   */
  private drop(client: ssh2.Client): void {
    this.clients.get(client)?.destroy()
  }

  private needRunning(): void {
    if (this.stopping.signal.aborted) throw new Error('Mason is stopping')
  }

  private file(name: string, ext: string): string {
    return path.join(this.options.dir, `${name}.${ext}`)
  }

  /** Gives a copy of a VM's disk the keys its account accepts. */
  private copyKeys(from: string, to: string): void {
    for (const ext of KEYS)
      if (existsSync(this.file(from, ext)))
        copyFileSync(this.file(from, ext), this.file(to, ext))
  }
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
  private resources(): HostResources {
    return (this.options.resources ?? ((): HostResources => localResources()))()
  }
  private async sleep(ms: number): Promise<void> {
    await (
      this.options.sleep ??
      (async (wait: number): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, wait))
      })
    )(ms)
  }

  private record(name: string): VmRecord | undefined {
    try {
      return JSON.parse(
        readFileSync(this.file(name, 'json'), 'utf8'),
      ) as VmRecord
    } catch {
      return undefined
    }
  }
  private own(name: string): VmRecord {
    if (!MASON_NAME.test(name)) throw new Error(`${name} is not a Mason VM`)
    const record = this.record(name)
    if (record == null) throw new Error(`This host did not make ${name}`)
    return record
  }

  /** Every VM on the host, Mason's or not; running ones with their CPUs, memory and OS. */
  async ledger(): Promise<LedgerVm[]> {
    const out: LedgerVm[] = []
    for (const entry of await this.options.tart.list()) {
      if (entry.Source.toLowerCase() !== 'local') continue
      const running = entry.State === 'running' || entry.Running === true
      if (!running) {
        out.push({
          name: entry.Name,
          os: this.record(entry.Name)?.os ?? 'linux',
          cpus: 0,
          memoryMb: 0,
          running: false,
          mason: MASON_NAME.test(entry.Name),
        })
        continue
      }
      const config = await this.options.tart
        .get(entry.Name)
        .catch(() => undefined)
      out.push({
        name: entry.Name,
        os: config?.OS === 'darwin' ? 'darwin' : 'linux',
        cpus: config?.CPU ?? 0,
        memoryMb: config?.Memory ?? 0,
        running: true,
        mason: MASON_NAME.test(entry.Name),
      })
    }
    for (const [name, vm] of this.starting)
      if (!out.some((entry) => entry.name === name && entry.running))
        out.push(vm)
    return out
  }

  async facts(): Promise<TartFacts> {
    const version = await this.options.tart.version()
    const resources = this.resources()
    const ledger = version == null ? [] : await this.ledger().catch(() => [])
    const pulled =
      version == null ? [] : await this.options.tart.pulled().catch(() => [])
    const memoryGb = Math.floor(resources.memoryMb / 1024)
    const freeGb = wholeGb(freeMemoryMb(resources, ledger))
    return {
      backend: 'tart',
      tartVersion:
        version != null && this.options.tart.softnet() ? version : null,
      brew: (this.options.brew ?? ((): boolean => false))(),
      cores: resources.cores,
      freeCores: freeCores(resources, ledger),
      memoryGb,
      subscribableGb: wholeGb(freeMemoryMb(resources, [])),
      freeMemoryGb: freeGb,
      keptGb: memoryGb - freeGb,
      diskGb: Math.floor(resources.diskGb),
      freeDiskGb: Math.floor(resources.freeDiskGb),
      macosGuests: macosGuests(ledger),
      maxMacosGuests: MAX_MACOS_GUESTS,
      vms: ledger,
      images: imageOffers(pulled),
    }
  }

  /** Pulls a catalog image unless it is pulled already. */
  async pull(image: string): Promise<void> {
    const entry = imageById(image)
    if (entry == null)
      throw new Error(`${image} is not a Tart image Mason offers`)
    const pulled = await this.options.tart.pulled()
    if (pulled.some((local) => local.Name === entry.ref)) return
    await this.options.tart.pull(entry.ref)
  }

  /**
   * Makes and starts a VM from a catalog image or a snapshot, under the
   * host's lock: the ledger is read, the VM checked against what is free and
   * started before the next create reads it. Every clone gets a new MAC
   * address, and a macOS one a new serial number. A VM that does not fit is
   * refused with `CapacityError`.
   */
  async create(spec: VmCreate): Promise<VmState> {
    return await this.make(spec)
  }

  /**
   * `create`, or with `replaces` a restore's: once the new VM fits without
   * the VM of that name (its disk not counted again), that VM is stopped and
   * set aside under the same hold of the lock, so no other create takes its
   * room between the check and the clone. It is removed once the new one
   * runs, and put back, stopped, if the new one fails.
   */
  private async make(
    spec: VmCreate,
    options: { replaces?: boolean } = {},
  ): Promise<VmState> {
    if (!MASON_NAME.test(spec.name))
      throw new Error(`${spec.name} is not a Mason VM name`)
    if ((spec.image == null) === (spec.from == null))
      throw new Error('A VM starts from an image or a snapshot')
    this.needSoftnet()
    let source: string
    let vmOs: 'linux' | 'darwin'
    if (spec.image != null) {
      const entry = imageById(spec.image)
      if (entry == null)
        throw new Error(`${spec.image} is not a Tart image Mason offers`)
      await this.pull(spec.image)
      source = entry.ref
      vmOs = entry.os
    } else {
      const from = this.own(spec.from!)
      if (from.snapshot !== true)
        throw new Error(`${spec.from!} is not a snapshot`)
      vmOs = from.os
      source = spec.from!
    }
    const name = spec.name
    const shape = {
      os: vmOs,
      cpus: spec.cpus,
      memoryMb: spec.memoryGb * 1024,
      diskGb: spec.diskGb,
    }
    const replaces = options.replaces === true
    await this.lock.run(async () => {
      let ledger = await this.ledger()
      if (replaces) ledger = ledger.filter((vm) => vm.name !== name)
      else if (ledger.some((vm) => vm.name === name))
        throw new Error(`${name} already exists`)
      // A restored VM keeps the disk it had, so it is not counted again.
      checkFits(
        { ...shape, diskGb: replaces ? 0 : shape.diskGb },
        this.resources(),
        ledger,
      )
      if (replaces) await this.setAside(name)
      try {
        await this.options.tart.clone(source, name)
        const sourceDisk = (await this.options.tart.get(name)).Disk
        await this.options.tart.set(name, {
          cpus: spec.cpus,
          memoryMb: shape.memoryMb,
          ...(spec.diskGb > sourceDisk ? { diskGb: spec.diskGb } : {}),
          macos: vmOs === 'darwin',
        })
        const record: VmRecord = {
          name,
          os: vmOs,
          ...(spec.image == null
            ? { from: spec.from! }
            : { image: spec.image }),
          createdAt: this.now(),
        }
        writeFileSync(this.file(name, 'json'), JSON.stringify(record), {
          mode: 0o600,
        })
        // A clone of a snapshot keeps the snapshot's key: its sshd takes no password.
        if (spec.from != null) this.copyKeys(spec.from, name)
        rmSync(this.file(name, 'log'), { force: true })
        this.starting.set(name, {
          name,
          os: vmOs,
          cpus: spec.cpus,
          memoryMb: shape.memoryMb,
          running: true,
          mason: true,
        })
        this.options.tart.run(name, this.file(name, 'log'))
      } catch (error) {
        await this.undo(name, replaces)
        throw error
      }
    })
    try {
      await this.waitVnc(name)
      const ip = await this.options.tart.ip(name, 180)
      if (replaces) await this.remove(asideName(name)).catch(() => undefined)
      return { name, state: 'running', os: vmOs, ip }
    } catch (error) {
      await this.undo(name, replaces)
      throw error
    } finally {
      this.starting.delete(name)
    }
  }

  /**
   * Removes a failed copy and, for a restore, puts the VM it replaced back,
   * only once the copy is gone. A copy that cannot be removed leaves the
   * VM aside, for the machine's next restore or its destroy; the caller
   * still gets the copy's own failure.
   */
  private async undo(name: string, replaces: boolean): Promise<void> {
    try {
      await this.remove(name)
    } catch {
      return
    }
    if (replaces) await this.putBack(name).catch(() => undefined)
  }

  /** A restore's VM, stopped and renamed out of the way with what is kept beside it. */
  private async setAside(name: string): Promise<void> {
    const aside = asideName(name)
    // One left by a restore the host did not live through.
    await this.remove(aside)
    await this.options.tart.stop(name).catch(() => undefined)
    await this.options.tart.rename(name, aside)
    this.vncs.delete(name)
    rmSync(this.file(name, 'log'), { force: true })
    for (const ext of ['json', ...KEYS])
      if (existsSync(this.file(name, ext)))
        renameSync(this.file(name, ext), this.file(aside, ext))
  }

  /**
   * Puts back a VM a restore set aside when the host stopped before the
   * copy took its name (a crash, or the computer's restart), with any copy
   * cloned without its record removed first. Under the lock, which a
   * restore holds from the set-aside to the copy's record, so a restore
   * in flight is never undone.
   */
  private async recover(name: string): Promise<void> {
    const lost = (): boolean =>
      MASON_NAME.test(name) &&
      this.record(name) == null &&
      this.record(asideName(name)) != null
    if (!lost()) return
    await this.lock.run(async () => {
      if (!lost()) return
      await this.remove(name)
      await this.putBack(name)
    })
  }

  /** A restore's VM back under its own name, stopped, after its copy failed. */
  private async putBack(name: string): Promise<void> {
    const aside = asideName(name)
    await this.options.tart.rename(aside, name)
    for (const ext of ['json', ...KEYS])
      if (existsSync(this.file(aside, ext)))
        renameSync(this.file(aside, ext), this.file(name, ext))
  }

  /** Waits for a started VM's VNC server line; a VM whose `tart run` ended has failed. */
  private async waitVnc(name: string): Promise<void> {
    const until = this.now() + (this.options.vncWaitMs ?? 60_000)
    for (;;) {
      const vnc = this.readVnc(name)
      if (vnc != null) return
      if (this.now() >= until) {
        const log = this.logTail(name)
        throw new Error(`${name} did not start${log === '' ? '' : `: ${log}`}`)
      }
      await this.sleep(500)
    }
  }

  private logTail(name: string): string {
    try {
      return (
        readFileSync(this.file(name, 'log'), 'utf8')
          .trim()
          .split('\n')
          .at(-1) ?? ''
      )
    } catch {
      return ''
    }
  }

  private readVnc(
    name: string,
  ): { port: number; password: string } | undefined {
    const known = this.vncs.get(name)
    if (known != null) return known
    try {
      const vnc = parseVnc(readFileSync(this.file(name, 'log'), 'utf8'))
      if (vnc != null) this.vncs.set(name, vnc)
      return vnc
    } catch {
      return undefined
    }
  }

  /** A VM's VNC server on the host's loopback, for Screen Sharing through the tunnel. */
  vnc(name: string): { port: number; password: string } {
    this.own(name)
    const vnc = this.readVnc(name)
    if (vnc == null) throw new Error(`${name} has no VNC server running`)
    return vnc
  }

  async get(name: string): Promise<VmState> {
    await this.recover(name)
    const record = this.own(name)
    const entry = (await this.options.tart.list()).find(
      (vm) => vm.Name === name && vm.Source.toLowerCase() === 'local',
    )
    if (entry == null) return { name, state: 'missing', os: record.os }
    if (entry.State !== 'running')
      return { name, state: 'stopped', os: record.os }
    const ip = await this.options.tart.ip(name, 5).catch(() => undefined)
    return {
      name,
      state: 'running',
      os: record.os,
      ...(ip == null ? {} : { ip }),
    }
  }

  /** Mason's VMs whose names start with `prefix`; never its snapshots. */
  async list(prefix: string): Promise<VmState[]> {
    return (await this.options.tart.list())
      .filter(
        (vm) =>
          vm.Source.toLowerCase() === 'local' &&
          vm.Name.startsWith(prefix) &&
          MASON_NAME.test(vm.Name) &&
          this.record(vm.Name) != null &&
          this.record(vm.Name)!.snapshot !== true,
      )
      .map((vm) => ({
        name: vm.Name,
        state: vm.State === 'running' ? 'running' : 'stopped',
        os: this.record(vm.Name)!.os,
      }))
  }

  /** The snapshots this host made whose names start with `prefix`. */
  async snapshots(prefix: string): Promise<VmSnapshot[]> {
    const out: VmSnapshot[] = []
    for (const vm of await this.options.tart.list()) {
      if (
        vm.Source.toLowerCase() !== 'local' ||
        !vm.Name.startsWith(prefix) ||
        !MASON_NAME.test(vm.Name)
      )
        continue
      const record = this.record(vm.Name)
      if (record?.snapshot !== true) continue
      out.push({
        name: vm.Name,
        os: record.os,
        diskGb: vm.Disk ?? 0,
        createdAt: record.createdAt,
      })
    }
    return out
  }

  async stop(name: string): Promise<void> {
    this.own(name)
    this.vncs.delete(name)
    await this.options.tart.stop(name).catch((error: unknown) => {
      // A VM that is not running is stopped.
      if (!(error instanceof TartError)) throw error
    })
    // Its log names a VNC server that is gone.
    rmSync(this.file(name, 'log'), { force: true })
  }

  /** Refuses to run a VM that softnet would not keep from the others. */
  private needSoftnet(): void {
    if (!this.options.tart.softnet())
      throw new Error(
        "Tart's softnet is not installed: install Tart again from Add a pool, on the Nodes page",
      )
  }

  /**
   * Starts a stopped VM again, under the host's lock, if it still fits:
   * a stopped VM holds no CPUs or memory, so another may have taken them.
   */
  async start(name: string): Promise<VmState> {
    const record = this.own(name)
    if (record.snapshot === true) throw new Error(`${name} is a snapshot`)
    const entry = (await this.options.tart.list()).find(
      (vm) => vm.Name === name && vm.Source.toLowerCase() === 'local',
    )
    if (entry == null) throw new Error(`${name} is missing`)
    if (entry.State === 'running') return await this.get(name)
    this.needSoftnet()
    const config = await this.options.tart.get(name)
    await this.lock.run(async () => {
      checkFits(
        {
          os: record.os,
          cpus: config.CPU,
          memoryMb: config.Memory,
          diskGb: 0,
        },
        this.resources(),
        await this.ledger(),
      )
      // A VM that stopped itself left its last run's screen behind.
      this.vncs.delete(name)
      rmSync(this.file(name, 'log'), { force: true })
      this.starting.set(name, {
        name,
        os: record.os,
        cpus: config.CPU,
        memoryMb: config.Memory,
        running: true,
        mason: true,
      })
      this.options.tart.run(name, this.file(name, 'log'))
    })
    try {
      await this.waitVnc(name)
      const ip = await this.options.tart.ip(name, 180)
      return { name, state: 'running', os: record.os, ip }
    } finally {
      this.starting.delete(name)
    }
  }

  /**
   * Puts a VM back as one of its snapshots was: the snapshot is cloned under
   * its name, with the VM's CPUs, memory and disk, and started, and the VM
   * is deleted once the clone runs. The clone keeps the snapshot's key, the
   * VM's own. One that would not fit without the VM is refused, under the
   * same hold of the host's lock as the clone; one that fails leaves the VM
   * as it was, stopped.
   */
  async restore(name: string, snapshot: string): Promise<VmState> {
    await this.recover(name)
    const record = this.own(name)
    if (record.snapshot === true) throw new Error(`${name} is a snapshot`)
    if (this.own(snapshot).snapshot !== true)
      throw new Error(`${snapshot} is not a snapshot`)
    const config = await this.options.tart.get(name)
    return await this.make(
      {
        name,
        from: snapshot,
        cpus: config.CPU,
        memoryGb: Math.max(1, Math.round(config.Memory / 1024)),
        diskGb: config.Disk,
      },
      { replaces: true },
    )
  }

  /**
   * Stops and deletes a VM and everything kept beside it, with one a
   * restore left aside, even when the restore's copy has no record yet.
   */
  async destroy(name: string): Promise<void> {
    const aside = asideName(name)
    if (!MASON_NAME.test(name) || this.record(aside) == null) this.own(name)
    await this.remove(name)
    await this.remove(aside)
  }

  private async remove(name: string): Promise<void> {
    this.vncs.delete(name)
    this.starting.delete(name)
    await this.options.tart.stop(name).catch(() => undefined)
    await this.options.tart.delete(name).catch((error: unknown) => {
      if (
        !(error instanceof TartError) ||
        !/does not exist|not found/i.test(error.output)
      )
        throw error
    })
    for (const ext of ['json', ...KEYS, 'log'])
      rmSync(this.file(name, ext), { force: true })
  }

  /**
   * A stopped copy of a VM for the next one: the VM is stopped and cloned
   * (an APFS clone), keeping its key, and a snapshot of that name is
   * replaced. Answers the snapshot's disk size.
   */
  async snapshot(
    name: string,
    snapshot: string,
    // The VM always stays: a pool's is destroyed after, a test machine's kept.
    _options: { keep?: boolean } = {},
  ): Promise<{ name: string; diskGb: number }> {
    const record = this.own(name)
    if (!MASON_NAME.test(snapshot))
      throw new Error(`${snapshot} is not a Mason snapshot name`)
    await this.stop(name)
    if (this.record(snapshot) != null) await this.remove(snapshot)
    await this.options.tart.clone(name, snapshot)
    writeFileSync(
      this.file(snapshot, 'json'),
      JSON.stringify({
        name: snapshot,
        os: record.os,
        from: name,
        snapshot: true,
        createdAt: this.now(),
      } satisfies VmRecord),
      { mode: 0o600 },
    )
    this.copyKeys(name, snapshot)
    const config = await this.options.tart.get(snapshot)
    return { name: snapshot, diskGb: config.Disk }
  }

  async deleteSnapshot(snapshot: string): Promise<void> {
    if (this.own(snapshot).snapshot !== true)
      throw new Error(`${snapshot} is not a snapshot`)
    await this.remove(snapshot)
  }

  /** Whether this host made a snapshot of that name and Tart still has it. */
  async hasSnapshot(snapshot: string): Promise<boolean> {
    if (!MASON_NAME.test(snapshot) || this.record(snapshot)?.snapshot !== true)
      return false
    return (await this.options.tart.list()).some(
      (vm) => vm.Name === snapshot && vm.Source.toLowerCase() === 'local',
    )
  }

  /**
   * A byte stream to a port of one of this host's VMs, at its IP, or with
   * `vnc` to that VM's VNC server on the host's loopback. Nothing else is
   * reachable through it. An abort ends a dial still unanswered, as one to
   * a VM that is gone.
   */
  async tunnel(
    name: string,
    port: number,
    vnc = false,
    signal?: AbortSignal,
  ): Promise<Duplex> {
    this.own(name)
    let host: string
    let target: number
    if (vnc) {
      host = '127.0.0.1'
      target = this.vnc(name).port
    } else {
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error('Invalid port')
      host = await this.options.tart.ip(name, 10, signal)
      target = port
    }
    // Node opens the connection even when the signal is aborted already.
    signal?.throwIfAborted()
    return await new Promise<Duplex>((resolve, reject) => {
      const socket = connect({
        host,
        port: target,
        ...(signal == null ? {} : { signal }),
      })
      socket.once('connect', () => {
        socket.removeListener('error', reject)
        resolve(socket)
      })
      socket.once('error', reject)
    })
  }

  /**
   * Runs a script in a VM over SSH, as the image's `admin` account (with
   * `sudo` for `asRoot`). The first connection uses the image's password,
   * installs a key of this VM's own and turns password login off; later
   * ones (and clones of its snapshot) use the key. One cut short before
   * password login is off is finished by the next.
   */
  async provision(
    name: string,
    script: string,
    options: { asRoot?: boolean } = {},
  ): Promise<ProvisionResult> {
    this.own(name)
    this.needRunning()
    const ip = await this.options.tart
      .ip(name, 180, this.stopping.signal)
      .catch((error: unknown) => {
        this.needRunning()
        throw error
      })
    const host = (this.options.ssh?.host ?? ((value: string): string => value))(
      ip,
    )
    const keyFile = this.file(name, 'key')
    if (!existsSync(keyFile)) {
      // Scripts that start together share one setup of the key.
      let keying = this.keying.get(name)
      if (keying == null) {
        keying = this.installKey(name, host).finally(() =>
          this.keying.delete(name),
        )
        this.keying.set(name, keying)
      }
      await keying
    }
    const client = await this.connect(host, {
      privateKey: readFileSync(keyFile),
    })
    try {
      return await this.exec(
        client,
        options.asRoot === true ? 'sudo -n bash -s' : 'bash -s',
        script,
      )
    } finally {
      this.drop(client)
    }
  }

  /** Installs a VM's own key and turns password login off. */
  private async installKey(name: string, host: string): Promise<void> {
    const pending = this.file(name, 'key.new')
    const installed = existsSync(pending)
    const first = await this.connect(
      host,
      installed
        ? { privateKey: readFileSync(pending) }
        : { password: IMAGE_PASSWORD },
    )
    try {
      if (!installed) {
        const keys = sshKeyPair()
        await this.exec(
          first,
          `mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\\n' '${keys.public}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`,
        )
        writeFileSync(pending, keys.private, { mode: 0o600 })
      }
      const restart =
        this.own(name).os === 'darwin'
          ? 'launchctl kickstart -k system/com.openssh.sshd'
          : '(systemctl reload ssh || systemctl reload sshd || true)'
      const off = await this.exec(
        first,
        `sudo -n sh -c 'printf "PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n" > /etc/ssh/sshd_config.d/00-mason.conf && ${restart}'`,
      )
      if (off.code !== 0)
        throw new Error(
          `Could not turn password login off in ${name}: ${off.output.trim()}`,
        )
      renameSync(pending, this.file(name, 'key'))
    } finally {
      this.drop(first)
    }
  }

  /**
   * Logs in to a VM, trying again while it boots. `drop` ends the
   * connection.
   */
  private async connect(
    host: string,
    auth: { password: string } | { privateKey: Buffer },
  ): Promise<ssh2.Client> {
    const attempts = this.options.ssh?.attempts ?? 60
    let last: Error | undefined
    for (let attempt = 0; attempt < attempts; attempt++) {
      this.needRunning()
      try {
        return await new Promise<ssh2.Client>((resolve, reject) => {
          const client = new ssh2.Client()
          const sock = connect({ host, port: this.options.ssh?.port ?? 22 })
          this.clients.set(client, sock)
          let ready = false
          // Every error is heard, never thrown: a handshake that times out
          // is followed by "Connection lost before handshake", and an error
          // once logged in ends the script's stream (see exec).
          client.on('error', (error) => {
            sock.destroy()
            if (!ready) reject(error)
          })
          client.once('close', () => {
            this.clients.delete(client)
            reject(new Error('The SSH connection closed before the login'))
          })
          client.once('ready', () => {
            ready = true
            resolve(client)
          })
          // A key ssh2 refuses throws before it listens to the socket.
          sock.on('error', () => undefined)
          try {
            client.connect({
              sock,
              username: IMAGE_USER,
              readyTimeout: this.options.ssh?.connectTimeoutMs ?? 20_000,
              ...auth,
            })
          } catch (error) {
            this.clients.delete(client)
            sock.destroy()
            throw error
          }
        })
      } catch (error) {
        last = error as Error
        // A refused login will not change; a VM still booting will.
        if (/authentication/i.test(last.message)) break
        await this.sleep(2000)
      }
    }
    throw new Error(
      `Could not log in to ${host}: ${last?.message ?? 'no answer'}`,
    )
  }

  private async exec(
    client: ssh2.Client,
    command: string,
    input?: string,
  ): Promise<ProvisionResult> {
    return await new Promise<ProvisionResult>((resolve, reject) => {
      // A connection lost mid-script fails it, rather than leaving it waiting.
      const lost = (): void =>
        reject(new Error('The SSH connection closed before the script ended'))
      client.once('close', lost)
      client.exec(command, (error, stream) => {
        if (error != null) {
          client.removeListener('close', lost)
          reject(error)
          return
        }
        let output = ''
        const keep = (chunk: Buffer): void => {
          output = (output + chunk.toString()).slice(-64 * 1024)
        }
        stream.on('data', keep)
        stream.stderr.on('data', keep)
        stream.once('close', (code: number | null) => {
          client.removeListener('close', lost)
          resolve({ code: code ?? 255, output })
        })
        stream.end(input ?? '')
      })
    })
  }
}

export { CapacityError }
