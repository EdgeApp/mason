import { appendFileSync } from 'node:fs'
import type { SystemRun } from '../worker/system/index.js'
import { TartCli, type SpawnDetached } from '../vmhost/tart.js'

interface FakeVm {
  cpus: number
  memoryMb: number
  diskGb: number
  os: 'linux' | 'darwin'
  state: 'running' | 'stopped'
  mac: string
  serial: number
  /** The file it was cloned from, for checks. */
  source: string
  ip: string
}

/**
 * A simulated `tart`: images to pull, VMs cloned, set, run, stopped and
 * deleted, with every call and its environment recorded. `run` writes the
 * VNC line `tart run --vnc-experimental` prints.
 */
export class FakeTart {
  readonly calls: Array<{ args: string[]; env: Record<string, string> }> = []
  readonly registry = new Map<
    string,
    { os: 'linux' | 'darwin'; diskGb: number; sizeGb: number }
  >([
    ['ghcr.io/cirruslabs/ubuntu:24.04', { os: 'linux', diskGb: 20, sizeGb: 5 }],
    [
      'ghcr.io/cirruslabs/debian:latest',
      { os: 'linux', diskGb: 20, sizeGb: 4 },
    ],
    [
      'ghcr.io/cirruslabs/macos-tahoe-base:latest',
      { os: 'darwin', diskGb: 50, sizeGb: 33 },
    ],
  ])
  readonly pulledImages = new Set<string>()
  readonly vms = new Map<string, FakeVm>()
  installed = true
  version = '2.43.0'
  /** Whether the helper's softnet is in place. */
  softnet = true
  /** Pull failures to answer before a pull succeeds, by stderr. */
  readonly pullFailures: string[] = []
  /** A pull waits for this before it ends: a slow pull. */
  pullWaits: Promise<void> | undefined
  /** Whether `tart run` prints its VNC line. */
  printsVnc = true
  /** VMs whose `tart delete` fails, as a locked disk does. */
  readonly deleteFails = new Set<string>()
  private ips = 2
  private macs = 0
  private serials = 0
  vncPort = 5900

  /** Adds a VM Mason did not make. */
  foreign(
    name: string,
    vm: Partial<FakeVm> & { os: 'linux' | 'darwin' },
  ): void {
    this.vms.set(name, {
      cpus: 2,
      memoryMb: 4096,
      diskGb: 50,
      state: 'running',
      mac: 'ff',
      serial: 0,
      source: 'foreign',
      ip: '192.168.64.250',
      ...vm,
    })
  }

  readonly run: SystemRun = async (_command, args, options = {}) => {
    this.calls.push({ args, env: { ...(options.env ?? {}) } })
    const ok = (
      stdout = '',
    ): { code: number; stdout: string; stderr: string } => ({
      code: 0,
      stdout,
      stderr: '',
    })
    const fail = (
      stderr: string,
      code = 1,
    ): { code: number; stdout: string; stderr: string } => ({
      code,
      stdout: '',
      stderr,
    })
    if (!this.installed) return fail('tart: command not found', 127)
    const [sub, ...rest] = args
    switch (sub) {
      case '--version':
        return ok(`${this.version}\n`)
      case 'list': {
        const oci = rest.includes('oci')
        const entries = oci
          ? [...this.pulledImages].map((ref) => ({
              Name: ref,
              Source: 'OCI',
              State: 'stopped',
              Disk: this.registry.get(ref)!.diskGb,
              Size: this.registry.get(ref)!.sizeGb,
            }))
          : [
              ...[...this.pulledImages].map((ref) => ({
                Name: ref,
                Source: 'OCI',
                State: 'stopped',
              })),
              ...[...this.vms].map(([name, vm]) => ({
                Name: name,
                Source: 'local',
                State: vm.state,
                Running: vm.state === 'running',
                Disk: vm.diskGb,
              })),
            ]
        return ok(JSON.stringify(entries))
      }
      case 'get': {
        const vm = this.vms.get(rest[0]!)
        if (vm == null)
          return fail(`the specified VM "${rest[0]!}" does not exist`)
        return ok(
          JSON.stringify({
            CPU: vm.cpus,
            Memory: vm.memoryMb,
            Disk: vm.diskGb,
            OS: vm.os,
            State: vm.state,
            Running: vm.state === 'running',
          }),
        )
      }
      case 'pull': {
        await this.pullWaits
        const failure = this.pullFailures.shift()
        if (failure != null) return fail(failure)
        if (!this.registry.has(rest[0]!)) return fail('manifest unknown')
        this.pulledImages.add(rest[0]!)
        return ok()
      }
      case 'clone': {
        const [source, name] = rest as [string, string]
        if (this.vms.has(name)) return fail(`VM "${name}" already exists`)
        const image = this.registry.get(source)
        const from = this.vms.get(source)
        if (image != null && this.pulledImages.has(source))
          this.vms.set(name, {
            cpus: 4,
            memoryMb: 8192,
            diskGb: image.diskGb,
            os: image.os,
            state: 'stopped',
            mac: `m${this.macs}`,
            serial: this.serials,
            source,
            ip: '',
          })
        else if (from != null)
          // A clone keeps its source's MAC address and serial number.
          this.vms.set(name, { ...from, state: 'stopped', source, ip: '' })
        else return fail(`the specified VM "${source}" does not exist`)
        return ok()
      }
      case 'set': {
        const vm = this.vms.get(rest[0]!)
        if (vm == null) return fail('does not exist')
        const value = (flag: string): string | undefined => {
          const at = rest.indexOf(flag)
          return at < 0 ? undefined : rest[at + 1]
        }
        if (value('--cpu') != null) vm.cpus = Number(value('--cpu'))
        if (value('--memory') != null) vm.memoryMb = Number(value('--memory'))
        const disk = value('--disk-size')
        if (disk != null) {
          if (Number(disk) < vm.diskGb)
            return fail('the disk size can only be increased')
          vm.diskGb = Number(disk)
        }
        if (rest.includes('--random-mac')) vm.mac = `m${++this.macs}`
        if (rest.includes('--random-serial')) {
          if (vm.os !== 'darwin') return fail('--random-serial is for macOS')
          vm.serial = ++this.serials
        }
        return ok()
      }
      case 'ip': {
        const vm = this.vms.get(rest[0]!)
        if (vm == null || vm.state !== 'running')
          return fail('no IP address found')
        return ok(`${vm.ip}\n`)
      }
      case 'stop': {
        const vm = this.vms.get(rest[0]!)
        if (vm == null) return fail('does not exist')
        if (vm.state !== 'running') return fail('VM is not running')
        vm.state = 'stopped'
        return ok()
      }
      case 'rename': {
        const [name, to] = rest as [string, string]
        const vm = this.vms.get(name)
        if (vm == null) return fail(`the specified VM "${name}" does not exist`)
        if (vm.state === 'running') return fail('VM is running')
        if (this.vms.has(to)) return fail(`VM "${to}" already exists`)
        this.vms.delete(name)
        this.vms.set(to, vm)
        return ok()
      }
      case 'delete': {
        if (this.deleteFails.has(rest[0]!))
          return fail(`the VM "${rest[0]!}" is locked`)
        if (!this.vms.delete(rest[0]!))
          return fail(`the specified VM "${rest[0]!}" does not exist`)
        return ok()
      }
      default:
        return fail(`unknown subcommand ${String(sub)}`)
    }
  }

  readonly spawn: SpawnDetached = (_file, args, options) => {
    this.calls.push({
      args,
      env: { ...(options.env as Record<string, string>) },
    })
    const vm = this.vms.get(args[1]!)
    if (vm == null) {
      appendFileSync(options.log, 'Error: the specified VM does not exist\n')
      return undefined
    }
    vm.state = 'running'
    vm.ip = `192.168.64.${this.ips++}`
    if (this.printsVnc)
      appendFileSync(
        options.log,
        `VNC server is running at vnc://:pw-${args[1]!}@127.0.0.1:${this.vncPort}\n`,
      )
    return 4242
  }

  /** The `tart` command line over this fake. */
  cli(): TartCli {
    return new TartCli({
      run: this.run,
      program: () => 'tart',
      spawn: this.spawn,
      sleep: async () => undefined,
      softnet: () => this.softnet,
    })
  }

  /** The argument lists of every call, as one line each. */
  lines(): string[] {
    return this.calls.map((call) => call.args.join(' '))
  }
}
