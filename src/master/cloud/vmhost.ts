import { LinkError } from '../../link/link.js'
import {
  cloneIdentity,
  LINUX_IDENTITY_RESET,
  LINUX_MACHINE_ID_RESET,
  MACOS_BEFORE_COPY,
  MACOS_UPDATE_PROMPTS_OFF,
} from '../../vmhost/identity.js'
import {
  VmHostCapacity,
  VmHostUnavailable,
  type RemoteVmHost,
} from '../vmhosts.js'
import type { Duplex } from 'node:stream'
import type { VmHostFacts } from '../../shared/api/vmHosts.js'
import {
  ProviderError,
  type CloudProvider,
  type FirewallRule,
  type MachineSpec,
  type ProviderAction,
  type ProviderMachine,
  type ProviderSnapshot,
} from './digitalocean.js'

export { HOST_ACCOUNT, hostOf } from '../../shared/api/vmHosts.js'

/** A VM host pool's machine size. */
export interface LocalSize {
  cpus: number
  memoryGb: number
  diskGb: number
}

/** A VM host pool's size: `<cpus>c-<memoryGb>g-<diskGb>d`. */
export const localSize = (size: LocalSize): string =>
  `${size.cpus}c-${size.memoryGb}g-${size.diskGb}d`

/** The tag on a master's pool machines, and the start of their names on a VM host. */
export const poolTag = (masterId: string): string => `mason-pool-${masterId}`

/** The name of a pool machine's VM on a VM host, by its `cloud_machines` id. */
export const poolVmName = (
  masterId: string,
  pool: string,
  id: number,
): string => `${poolTag(masterId)}-${pool}-${id}`

/** The name of a test machine's VM on a VM host, by its `tm-…` id; without one, what they all start with. */
export const testVmName = (masterId: string, id = ''): string =>
  `mason-${masterId}-${id}`

export function parseLocalSize(size: string): LocalSize | undefined {
  const match = /^(\d{1,4})c-(\d{1,5})g-(\d{1,6})d$/.exec(size)
  return match == null
    ? undefined
    : {
        cpus: Number(match[1]),
        memoryGb: Number(match[2]),
        diskGb: Number(match[3]),
      }
}

/** A machine's first boot can include pulling its image: tens of GB for macOS. */
const VM_PAIR_TIMEOUT_MS = 90 * 60_000

/** The last non-empty line of a command's output. */
const lastLine = (output: string): string =>
  output.trim().split('\n').at(-1)?.trim() ?? ''

/** Where a Proxmox VM's first boot leaves its log and how it ended. */
const FIRST_BOOT_DIR = '/var/lib/mason-first-boot'

/**
 * A Proxmox VM's cloud-init script: an identity of its own (as a Tart VM
 * gets over SSH), then the pool's first-boot script, both logged to
 * `<name>.log`. How it ended goes to `<name>.exit` as `<step> <code>`,
 * which the master reads through the guest agent; a clone of a snapshot
 * has its own name, so an earlier VM's files are never read as its own.
 */
export function proxmoxFirstBoot(name: string, userData: string): string {
  if (!/^[a-z0-9-]+$/.test(name))
    throw new Error(`${name} is not a Mason VM name`)
  const body = userData.endsWith('\n') ? userData : `${userData}\n`
  return `#!/bin/bash
# ${name}'s first boot: an identity of its own, then the pool's script.
dir=${FIRST_BOOT_DIR}
mkdir -p "$dir"
cat > "$dir/identity.sh" <<'MASON_IDENTITY'
${cloneIdentity('linux', name)}MASON_IDENTITY
cat > "$dir/first-boot.sh" <<'MASON_FIRST_BOOT'
${body}MASON_FIRST_BOOT
step=identity
bash "$dir/identity.sh" 2>&1 | tee "$dir/${name}.log"
code=\${PIPESTATUS[0]}
if [ "$code" -eq 0 ]; then
  step=first-boot
  bash "$dir/first-boot.sh" 2>&1 | tee -a "$dir/${name}.log"
  code=\${PIPESTATUS[0]}
fi
echo "$step $code" > "$dir/${name}.exit"
`
}

/** Reads how a Proxmox VM's first boot ended: `running` until it has. */
export const firstBootStatus = (name: string): string =>
  `f=${FIRST_BOOT_DIR}/${name}
if [ -f "$f.exit" ]; then cat "$f.exit"; tail -n 5 "$f.log" 2>/dev/null || true; else echo running; fi
`

/**
 * The setup error a first boot's status reports: undefined while it runs
 * or once it succeeded (`done`), else what to tell the pool.
 */
export function firstBootError(output: string): string | 'done' | undefined {
  const [first = '', ...rest] = output.trim().split('\n')
  const match = /^(identity|first-boot) (\d+)$/.exec(first.trim())
  if (match == null) return undefined
  const code = Number(match[2])
  const last =
    rest
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1) ?? ''
  if (match[1] === 'identity')
    return `Its identity could not be set (${code}): ${last}`
  return code === 0 ? 'done' : `Its first-boot script exited ${code}: ${last}`
}

/** A host error as the pools read it: no room is `capacity`, an offline host `unavailable`. */
function providerError(error: unknown): unknown {
  if (error instanceof VmHostCapacity)
    return new ProviderError(error.message, 'capacity')
  if (error instanceof VmHostUnavailable)
    return new ProviderError(error.message, 'unavailable')
  return error
}

/**
 * Any failure of a host that was asked about a VM it has (a link that
 * dropped or timed out, Tart or Proxmox failing) is the host's to answer
 * later: unavailable, which a pool tries again. The host's own answer
 * about that VM, unlike a link that dropped, carries code `host`: the
 * host's other VMs need not wait for it.
 */
function hostFailure(error: unknown): ProviderError {
  const mapped = providerError(error)
  if (mapped instanceof ProviderError) return mapped
  const link =
    error instanceof LinkError &&
    (error.code === 'closed' || error.code === 'timeout')
  return new ProviderError(
    (error as Error).message,
    'unavailable',
    link ? undefined : 'host',
  )
}

/** How long a VM host's facts serve every caller before they are asked again. */
const FACTS_MAX_AGE_MS = 5000

/**
 * A VM's machine ID could not be cleared before its stop snapshot: the
 * snapshot is refused, not taken with the machine's ID after a power-off.
 */
export class IdentityResetFailed extends Error {}

/** The host's answer for a VM or snapshot it has no record of. */
const unknownVm = (error: unknown): boolean =>
  /did not make|is not a Mason VM/.test((error as Error).message)

/** A Proxmox VM's guest agent did not answer, or a script in it did not end, within the host's wait. */
const agentGaveUp = (error: unknown): boolean =>
  /guest agent did not answer|did not end in time/.test(
    (error as Error).message,
  )

/**
 * A VM host as a pool's cloud provider. A machine is a VM made from the
 * pool's image or its snapshot, then its first-boot script run over SSH
 * (as root for Linux) on a Mac, or by cloud-init on a Proxmox node; it is
 * `active` once that script finished, which a Proxmox VM's guest agent
 * reports. Its address is `vm:<name>`, reached through the host's link.
 * Machines cost nothing, and there is no firewall: only the host reaches
 * its VMs.
 */
export class VmHostProvider implements CloudProvider {
  readonly supportsSnapshots = true
  readonly pairTimeoutMs = VM_PAIR_TIMEOUT_MS
  /** First-boot scripts still running, or how one failed, by VM. */
  private readonly setups = new Map<string, { error?: string }>()
  /** Test-machine snapshots and restores still running, by action id. */
  private readonly actions = new Map<string, Promise<unknown>>()
  private actionCount = 0
  /** The host's last facts read, shared by every caller for a few seconds. */
  private factsRead: { at: number; facts: Promise<VmHostFacts> } | undefined

  constructor(
    readonly host: RemoteVmHost,
    private readonly options: {
      linkPort?: number
      now?: () => number
      /** How often a Proxmox VM's first boot is checked; 15 s. */
      firstBootPollMs?: number
      /** Hears a VM's first boot start, finish and fail, by its name. */
      onSetup?: (name: string, text: string) => void
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Tells the pool how a VM's first boot goes. */
  private setupEvent(name: string, text: string): void {
    this.options.onSetup?.(name, text)
  }

  /** A VM's first boot failed, with why, for its pool to read and hear. */
  private setupFailed(
    name: string,
    setup: { error?: string },
    error: string,
  ): void {
    setup.error = error
    this.setupEvent(name, `first boot failed: ${error}`)
  }

  /**
   * The host's facts, asked over its link at most once every 5 s however
   * many callers want them at once (a Proxmox node's are a dozen root
   * commands). A create checks what fits again under the host's lock.
   */
  async facts(): Promise<VmHostFacts> {
    const now = this.now()
    if (this.factsRead == null || now - this.factsRead.at >= FACTS_MAX_AGE_MS) {
      const facts = this.host.facts()
      const read = { at: now, facts }
      this.factsRead = read
      // A failed read is not kept: the next caller asks again.
      facts.catch(() => {
        if (this.factsRead === read) this.factsRead = undefined
      })
    }
    return await this.factsRead.facts
  }

  async create(spec: MachineSpec): Promise<ProviderMachine> {
    const size = parseLocalSize(spec.size)
    if (size == null)
      throw new ProviderError(`${spec.size} is not a VM size`, 'other')
    // A pool's snapshot is a VM of this host's; an image is a catalog ID.
    const source = spec.image.startsWith('mason-')
      ? { from: spec.image }
      : { image: spec.image }
    // A Proxmox VM runs its identity and first-boot script through
    // cloud-init, and says through its guest agent how they ended; a Tart
    // VM gets them over SSH once it is up.
    const proxmox = this.host.backend() === 'proxmox'
    const made = await this.host
      .create({
        name: spec.name,
        ...source,
        ...size,
        ...(proxmox
          ? { userData: proxmoxFirstBoot(spec.name, spec.userData) }
          : {}),
        // As the caller named it: no default.
        ...(spec.wan == null ? {} : { wan: spec.wan }),
      })
      .catch((error: unknown) => {
        throw providerError(error)
      })
    const setup: { error?: string } = {}
    this.setups.set(spec.name, setup)
    this.setupEvent(spec.name, 'first boot started')
    if (proxmox) {
      void this.watchFirstBoot(spec.name, setup)
      return { id: spec.name, name: spec.name, status: 'new', tags: spec.tags }
    }
    // An identity of its own first (and, on a Mac, no update prompts on
    // its screen), then its first-boot script.
    const os = made.os ?? 'linux'
    const asRoot = os !== 'darwin'
    const prelude =
      cloneIdentity(os, spec.name) +
      (os === 'darwin' ? MACOS_UPDATE_PROMPTS_OFF : '')
    void (async (): Promise<void> => {
      const named = await this.host.provision(spec.name, prelude, { asRoot })
      if (named.code !== 0) {
        this.setupFailed(
          spec.name,
          setup,
          `Its identity could not be set (${named.code}): ${lastLine(named.output)}`,
        )
        return
      }
      const result = await this.host.provision(spec.name, spec.userData, {
        asRoot,
      })
      if (result.code === 0) {
        this.setups.delete(spec.name)
        this.setupEvent(spec.name, 'first boot finished')
      } else
        this.setupFailed(
          spec.name,
          setup,
          `Its first-boot script exited ${result.code}: ${lastLine(result.output)}`,
        )
    })().catch((error: unknown) => {
      this.setupFailed(
        spec.name,
        setup,
        `Its first-boot script did not run: ${(error as Error).message}`,
      )
    })
    return { id: spec.name, name: spec.name, status: 'new', tags: spec.tags }
  }

  /**
   * Follows a Proxmox VM's first boot through its guest agent, which the
   * boot installs first: the VM is `active` once it succeeded, and its
   * pool hears at once why it failed, or that no agent answered. Only that
   * ends the watch, or the VM gone: a host that fails to answer is asked
   * again.
   */
  private async watchFirstBoot(
    name: string,
    setup: { error?: string },
  ): Promise<void> {
    for (;;) {
      let output: string
      try {
        output = (
          await this.host.provision(name, firstBootStatus(name), {
            asRoot: true,
          })
        ).output
      } catch (error) {
        if (this.setups.get(name) !== setup) return
        if (unknownVm(error)) {
          this.setups.delete(name)
          return
        }
        // The VM's own failure: its guest agent never answered, or the
        // status read never ended.
        if (agentGaveUp(error)) {
          this.setupFailed(
            name,
            setup,
            `Its first-boot script did not report: ${(error as Error).message}`,
          )
          return
        }
        // A link that dropped or timed out, or the host or its API failing,
        // says nothing of the VM: it is asked again.
        output = 'running'
      }
      if (this.setups.get(name) !== setup) return
      const ended = firstBootError(output)
      if (ended === 'done') {
        this.setups.delete(name)
        this.setupEvent(name, 'first boot finished')
        return
      }
      if (ended != null) {
        this.setupFailed(name, setup, ended)
        return
      }
      await new Promise((resolve) =>
        setTimeout(resolve, this.options.firstBootPollMs ?? 15_000).unref(),
      )
      if (this.setups.get(name) !== setup) return
    }
  }

  async get(id: string): Promise<ProviderMachine | undefined> {
    let state
    try {
      state = await this.host.get(id)
    } catch (error) {
      if (unknownVm(error)) return undefined
      // A host that is offline, or failed to answer, says nothing of its
      // VMs: they are not gone, and a machine that never pairs times out.
      return { id, name: id, status: 'new', tags: [] }
    }
    if (state.state === 'missing') return undefined
    const setup = this.setups.get(id)
    if (setup?.error != null) throw new ProviderError(setup.error, 'setup')
    return {
      id,
      name: id,
      status:
        state.state === 'stopped' ? 'off' : setup == null ? 'active' : 'new',
      address: `vm:${id}`,
      port: this.options.linkPort ?? 9310,
      tags: [],
    }
  }

  async list(tag: string): Promise<ProviderMachine[]> {
    const vms = await this.host.list(`${tag}-`).catch((error: unknown) => {
      throw providerError(error)
    })
    return vms.map((vm) => ({
      id: vm.name,
      name: vm.name,
      status: vm.state === 'running' ? 'active' : 'off',
      address: `vm:${vm.name}`,
      tags: [tag],
    }))
  }

  async powerOff(id: string): Promise<void> {
    await this.host.stop(id)
  }

  /**
   * Clears a Linux VM's machine identity over SSH as root, before its
   * snapshot: for a guest whose Mason does not on `node.scrub`. A macOS
   * clone keeps its identity (Tart gives it a new serial number); only
   * Setup Assistant's update pane is kept off its clones' screens.
   */
  async resetIdentity(id: string): Promise<void> {
    const state = await this.host.get(id)
    if (state.os === 'darwin') {
      await this.quietMac(id)
      return
    }
    const result = await this.host.provision(id, LINUX_IDENTITY_RESET, {
      asRoot: true,
    })
    if (result.code !== 0)
      throw new Error(
        `The identity reset exited ${result.code}: ${lastLine(result.output)}`,
      )
  }

  /**
   * Keeps Setup Assistant off a running macOS VM's next logins, just before
   * it is powered off and copied. A VM that cannot be reached is copied as
   * it is: the pane is in the way of screen sharing, not of stages.
   */
  private async quietMac(id: string): Promise<void> {
    await this.host
      .provision(id, MACOS_BEFORE_COPY, { asRoot: false })
      .catch(() => undefined)
  }

  /** A stopped clone; Tart's names are lower case. */
  async snapshot(id: string, name: string): Promise<ProviderSnapshot> {
    const made = await this.host.snapshot(id, name.toLowerCase())
    return {
      id: made.name,
      name: made.name,
      sizeGb: made.diskGb,
      createdAt: this.now(),
    }
  }

  async destroy(id: string): Promise<void> {
    this.setups.delete(id)
    await this.host.destroy(id).catch((error: unknown) => {
      if (!unknownVm(error)) throw hostFailure(error)
    })
  }

  async snapshots(): Promise<ProviderSnapshot[]> {
    return (await this.host.snapshots('mason-')).map((snapshot) => ({
      id: snapshot.name,
      name: snapshot.name,
      sizeGb: snapshot.diskGb,
      // A Proxmox node's list has no time; nothing reads a host's.
      createdAt: snapshot.createdAt ?? 0,
    }))
  }

  async hasSnapshot(id: string): Promise<boolean> {
    return await this.host.hasSnapshot(id).catch((error: unknown) => {
      throw providerError(error)
    })
  }

  /** Deletes a snapshot; one the host no longer has is already gone. */
  async deleteSnapshot(id: string): Promise<void> {
    await this.host.deleteSnapshot(id).catch((error: unknown) => {
      if (unknownVm(error) || /is not a snapshot/.test(String(error))) return
      throw hostFailure(error)
    })
  }

  async priceHourly(): Promise<number> {
    return 0
  }

  /**
   * A test machine's stop snapshot turns it off this way: a Linux VM's
   * machine ID is cleared first (as root, by the host), so the machine and
   * each clone of the snapshot boot with new ones, and a macOS VM's update
   * pane is kept off its clones' screens; then the VM stops.
   */
  async shutdown(id: string): Promise<void> {
    const state = await this.host.get(id).catch((error: unknown) => {
      throw providerError(error)
    })
    if (state.state === 'running' && state.os === 'darwin')
      await this.quietMac(id)
    else if (state.state === 'running') {
      // A reset that could not run at all (no SSH login, no guest agent)
      // refuses the copy too: a power-off would keep the machine ID.
      const result = await this.host
        .provision(id, LINUX_MACHINE_ID_RESET, { asRoot: true })
        .catch((error: unknown) => {
          throw new IdentityResetFailed(
            `The machine ID reset did not run: ${(error as Error).message}`,
          )
        })
      if (result.code !== 0)
        throw new IdentityResetFailed(
          `The machine ID reset exited ${result.code}: ${lastLine(result.output)}`,
        )
    }
    await this.host.stop(id)
  }

  /** Starts a stopped VM again; one that no longer fits is `capacity`. */
  async powerOn(id: string): Promise<void> {
    await this.host.start(id).catch((error: unknown) => {
      throw providerError(error)
    })
  }

  /**
   * A test machine's snapshot: a copy of the stopped VM that leaves the VM
   * as it was. It runs while the snapshot waits on `waitAction`.
   */
  async startSnapshot(id: string, name: string): Promise<ProviderAction> {
    const state = await this.host.get(id).catch((error: unknown) => {
      throw providerError(error)
    })
    if (state.state === 'running')
      throw new ProviderError(
        `A VM host copies a stopped VM: take the snapshot of ${id} with mode stop`,
        'other',
      )
    return this.act(this.host.snapshot(id, name, { keep: true }))
  }

  /**
   * A test machine put back as one of its snapshots was, under its own
   * name; with `wan`, with the public address it leased.
   */
  async startRestore(
    id: string,
    snapshotId: string,
    options: { wan?: MachineSpec['wan'] } = {},
  ): Promise<ProviderAction> {
    return this.act(
      this.host.restore(
        id,
        snapshotId,
        options.wan == null ? {} : { wan: options.wan },
      ),
    )
  }

  /**
   * Waits for a snapshot or restore this provider started. One a master
   * restart cut off is unknown, and fails.
   */
  async waitAction(actionId: string): Promise<void> {
    const work = this.actions.get(actionId)
    if (work == null)
      throw new ProviderError(
        `The VM host's action ${actionId} was cut off by a master restart`,
        'other',
      )
    try {
      await work
    } catch (error) {
      throw providerError(error)
    } finally {
      this.actions.delete(actionId)
    }
  }

  private act(work: Promise<unknown>): ProviderAction {
    const startedAt = this.now()
    const actionId = `vmhost-${startedAt}-${++this.actionCount}`
    work.catch(() => undefined)
    this.actions.set(actionId, work)
    return { actionId, startedAt }
  }

  /** Only the host reaches its VMs: there is nothing to open. */
  async firewall(
    _name: string,
    _rules: FirewallRule[],
    _tag: string,
  ): Promise<void> {}

  /** A stream to a VM's port, through the host's link. */
  tunnel(id: string, port: number): Duplex {
    return this.host.tunnel(id, port)
  }

  /** A VM's VNC server: its password, and a stream to it. */
  async vnc(id: string): Promise<{ password: string; stream: () => Duplex }> {
    const { password } = await this.host.vnc(id)
    return { password, stream: () => this.host.tunnel(id, 0, true) }
  }
}
