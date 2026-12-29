import type { Duplex } from 'node:stream'
import { LinkError, streamDuplex, type Link } from '../link/link.js'
import type {
  ProxmoxStepResult,
  TartInstallResult,
  VmHostAddress,
  VmHostFacts,
  VmHostView,
} from '../shared/api/vmHosts.js'
import type {
  ProvisionResult,
  VmCreate,
  VmSnapshot,
  VmState,
  VmWan,
} from '../vmhost/host.js'

/** A node that hosts VMs is offline, or reports no VM host. */
export class VmHostUnavailable extends Error {}
/** A VM host refused a VM that does not fit what it has free. */
export class VmHostCapacity extends Error {}

/** The registry, as the VM hosts read it. */
export interface VmHostNodes {
  list: () => Array<{ fingerprint: string; name: string; role: string }>
  get: (
    fingerprint: string,
  ) => { fingerprint: string; name: string; role: string } | undefined
  link: (fingerprint: string) => Link | undefined
}

export interface VmHostsOptions {
  nodes: VmHostNodes
  /** The VM host facts in a node's last stored inventory. */
  vmHost: (fingerprint: string) => VmHostFacts | undefined
  /**
   * Nodes that never serve as VM hosts: the master's own pool machines,
   * which their pool wipes and recycles.
   */
  excluded?: (fingerprint: string) => boolean
  /**
   * How long a listing waits for an online node's fresh facts before it
   * shows the ones the node last reported; the request runs on, to
   * `factsTimeoutMs`, shared by the listings that overlap it.
   */
  factsWaitMs?: number
  /** How long a node's facts request may take. */
  factsTimeoutMs?: number
  /** A Proxmox node's public addresses and their holders, for the listing. */
  addresses?: (fingerprint: string) => VmHostAddress[] | undefined
  /** Whether a node starts no VM work now: its worker is about to be restarted. */
  held?: (fingerprint: string) => boolean
}

const MINUTE = 60_000

/** The requests that only read, as `vmHostMethods` counts them on the node. */
const READS = new Set([
  'vmhost.facts',
  'vmhost.get',
  'vmhost.list',
  'vmhost.hasSnapshot',
  'vmhost.snapshots',
  'vmhost.vnc',
])

/** What a node's VM work passes through, for `VmHosts.busy`. */
export interface VmWork {
  held: () => boolean
  /** Counts the work until it is told that it ended. */
  begin: () => () => void
}

/**
 * One node's VM host, over its link. Every call fails with
 * `VmHostUnavailable` while the node is offline; a create that does not fit
 * fails with `VmHostCapacity`.
 */
export class RemoteVmHost {
  constructor(
    readonly fingerprint: string,
    private readonly link: () => Link | undefined,
    /** The node's last reported facts, read when asked. */
    private readonly lastFacts: () => VmHostFacts | undefined = () => undefined,
    private readonly work?: VmWork,
  ) {}

  /** Tart on a Mac or a Proxmox node, as the node last reported. */
  backend(): VmHostFacts['backend'] | undefined {
    return this.lastFacts()?.backend
  }

  private async request<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const link = this.link()
    if (link == null)
      throw new VmHostUnavailable(`VM host ${this.fingerprint} is offline`)
    if (this.work == null || READS.has(method))
      return (await link.request(method, params, timeoutMs)) as T
    if (this.work.held())
      throw new VmHostUnavailable(
        `VM host ${this.fingerprint} is about to restart for an update`,
      )
    const ended = this.work.begin()
    try {
      return (await link.request(method, params, timeoutMs)) as T
    } finally {
      ended()
    }
  }

  async facts(): Promise<VmHostFacts> {
    return await this.request('vmhost.facts', {}, MINUTE)
  }
  /** Pulls an image; a macOS image is tens of GB. */
  async pull(image: string): Promise<VmHostFacts> {
    return await this.request('vmhost.pull', { image }, 6 * 60 * MINUTE)
  }
  /** Includes a pull of an image not pulled yet. */
  async create(spec: VmCreate): Promise<VmState> {
    try {
      return await this.request('vmhost.create', { ...spec }, 6 * 60 * MINUTE)
    } catch (error) {
      if (error instanceof LinkError && error.code === 'capacity')
        throw new VmHostCapacity(error.message)
      throw error
    }
  }
  async provision(
    name: string,
    script: string,
    options: { asRoot?: boolean } = {},
  ): Promise<ProvisionResult> {
    return await this.request(
      'vmhost.provision',
      { name, script, asRoot: options.asRoot === true },
      60 * MINUTE,
    )
  }
  async get(name: string): Promise<VmState> {
    return await this.request('vmhost.get', { name }, MINUTE)
  }
  async list(prefix: string): Promise<VmState[]> {
    return await this.request('vmhost.list', { prefix }, MINUTE)
  }
  async stop(name: string): Promise<void> {
    await this.request('vmhost.stop', { name }, 5 * MINUTE)
  }
  async destroy(name: string): Promise<void> {
    await this.request('vmhost.destroy', { name }, 15 * MINUTE)
  }
  /** With `keep`, the VM stays as it was (a test machine's snapshot). */
  async snapshot(
    name: string,
    snapshot: string,
    options: { keep?: boolean } = {},
  ): Promise<{ name: string; diskGb: number }> {
    return await this.request(
      'vmhost.snapshot',
      { name, snapshot, ...(options.keep === true ? { keep: true } : {}) },
      60 * MINUTE,
    )
  }
  /** Starts a stopped VM; one that no longer fits fails with `VmHostCapacity`. */
  async start(name: string): Promise<VmState> {
    try {
      return await this.request('vmhost.start', { name }, 10 * MINUTE)
    } catch (error) {
      if (error instanceof LinkError && error.code === 'capacity')
        throw new VmHostCapacity(error.message)
      throw error
    }
  }
  /** Puts a VM back as one of its snapshots was, under its own name; with `wan`, with that address. */
  async restore(
    name: string,
    snapshot: string,
    options: { wan?: VmWan } = {},
  ): Promise<VmState> {
    return await this.request(
      'vmhost.restore',
      { name, snapshot, ...(options.wan == null ? {} : { wan: options.wan }) },
      60 * MINUTE,
    )
  }
  async deleteSnapshot(snapshot: string): Promise<void> {
    await this.request('vmhost.deleteSnapshot', { snapshot }, 15 * MINUTE)
  }
  async hasSnapshot(snapshot: string): Promise<boolean> {
    return await this.request('vmhost.hasSnapshot', { snapshot }, MINUTE)
  }
  async snapshots(prefix: string): Promise<VmSnapshot[]> {
    return await this.request('vmhost.snapshots', { prefix }, MINUTE)
  }
  async vnc(name: string): Promise<{ port: number; password: string }> {
    return await this.request('vmhost.vnc', { name }, MINUTE)
  }
  /** Command Line Tools, Homebrew and Tart can take most of an hour. */
  async installTart(): Promise<TartInstallResult> {
    return await this.request('vmhost.installTart', {}, 60 * MINUTE)
  }
  async proxmoxSetup(
    storage: string,
    bridge: string,
  ): Promise<ProxmoxStepResult> {
    return await this.request(
      'vmhost.proxmoxSetup',
      { storage, bridge },
      5 * MINUTE,
    )
  }
  /** A cloud image is hundreds of MB. */
  async proxmoxTemplate(distro: string): Promise<ProxmoxStepResult> {
    return await this.request('vmhost.proxmoxTemplate', { distro }, 60 * MINUTE)
  }
  /** Adds or changes one of a Proxmox node's public addresses; `mac: null` removes it. */
  async setWan(ip: string, mac: string | null): Promise<ProxmoxStepResult> {
    return await this.request('vmhost.setWan', { ip, mac }, 5 * MINUTE)
  }

  /** A byte stream to a port of a VM, or to its VNC server. */
  tunnel(name: string, port: number, vnc = false): Duplex {
    const link = this.link()
    if (link == null)
      throw new VmHostUnavailable(`VM host ${this.fingerprint} is offline`)
    return streamDuplex(link.openStream('vmhost.tunnel', { name, port, vnc }))
  }
}

/**
 * The VM host facts in each node's stored inventory, read once and kept
 * until the master stores that node's inventory again (`forget`). Placement
 * reads a host's facts for each pool of each waiting stage on every pass,
 * and each read would parse the host's whole inventory; a host that has
 * reported none is read again only once it reports.
 */
export class StoredVmHostFacts {
  private readonly known = new Map<string, VmHostFacts | null>()

  constructor(
    private readonly read: (fingerprint: string) => VmHostFacts | undefined,
  ) {}

  get(fingerprint: string): VmHostFacts | undefined {
    let facts = this.known.get(fingerprint)
    if (facts === undefined) {
      facts = this.read(fingerprint) ?? null
      this.known.set(fingerprint, facts)
    }
    return facts ?? undefined
  }

  /** The node's inventory was stored: its facts are read again when next asked. */
  forget(fingerprint: string): void {
    this.known.delete(fingerprint)
  }
}

/**
 * The nodes that host VMs: every worker whose inventory reports a VM host,
 * online or not. An offline one keeps the facts it last reported.
 */
export class VmHosts {
  /** Each node's facts request still out, shared by the listings that wait on it. */
  private readonly asking = new Map<string, Promise<VmHostFacts | undefined>>()

  /** How many requests that change a node's VMs or setup are out, by node. */
  private readonly working = new Map<string, number>()

  constructor(private readonly options: VmHostsOptions) {}

  /** Whether a node is making, changing or removing a VM, or setting itself up to. */
  busy(fingerprint: string): boolean {
    return this.working.has(fingerprint)
  }

  private begin(fingerprint: string): () => void {
    this.working.set(fingerprint, (this.working.get(fingerprint) ?? 0) + 1)
    return () => {
      const left = this.working.get(fingerprint)! - 1
      if (left === 0) this.working.delete(fingerprint)
      else this.working.set(fingerprint, left)
    }
  }

  /** A node that hosts VMs, with its name and last reported facts. */
  private hostingNode(node: {
    fingerprint: string
    name: string
    role: string
  }): { fingerprint: string; name: string; facts: VmHostFacts } | undefined {
    if (node.role !== 'worker') return undefined
    if (this.options.excluded?.(node.fingerprint) === true) return undefined
    const facts = this.options.vmHost(node.fingerprint)
    return facts == null
      ? undefined
      : { fingerprint: node.fingerprint, name: node.name, facts }
  }

  private hosting(): Array<{
    fingerprint: string
    name: string
    facts: VmHostFacts
  }> {
    return this.options.nodes.list().flatMap((node) => {
      const hosting = this.hostingNode(node)
      return hosting == null ? [] : [hosting]
    })
  }

  /** Every VM host's fingerprint and node name, in node order. */
  hosts(): Array<{ fingerprint: string; name: string }> {
    return this.hosting().map(({ fingerprint, name }) => ({
      fingerprint,
      name,
    }))
  }

  /** A node's VM host, when the node reports one. */
  get(fingerprint: string): RemoteVmHost | undefined {
    if (this.named(fingerprint) == null) return undefined
    return new RemoteVmHost(
      fingerprint,
      () => this.options.nodes.link(fingerprint),
      () => this.facts(fingerprint),
      {
        held: () => this.options.held?.(fingerprint) === true,
        begin: () => this.begin(fingerprint),
      },
    )
  }

  /** A node's last reported facts. */
  facts(fingerprint: string): VmHostFacts | undefined {
    return this.named(fingerprint)?.facts
  }

  /** A node's name and last reported facts, when it hosts VMs. */
  named(fingerprint: string): { name: string; facts: VmHostFacts } | undefined {
    const record = this.options.nodes.get(fingerprint)
    const node = record == null ? undefined : this.hostingNode(record)
    return node == null ? undefined : { name: node.name, facts: node.facts }
  }

  /**
   * A node's facts asked afresh, waiting at most `factsWaitMs`: a node
   * whose facts are slow (a Proxmox node reads its ledger with one `pvesh`
   * call after another) holds up no other node's listing. Past the wait,
   * none: the listing shows the facts the node last reported, which its
   * worker sends again after every change it makes.
   */
  private async freshFacts(
    fingerprint: string,
    link: { request: Link['request'] },
  ): Promise<VmHostFacts | undefined> {
    let asking = this.asking.get(fingerprint)
    if (asking == null) {
      asking = link
        .request('vmhost.facts', {}, this.options.factsTimeoutMs ?? MINUTE)
        .then((facts) => facts as VmHostFacts)
        .catch(() => undefined)
        .finally(() => this.asking.delete(fingerprint))
      this.asking.set(fingerprint, asking)
    }
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<undefined>((resolve) => {
      const wait = setTimeout(() => {
        resolve(undefined)
      }, this.options.factsWaitMs ?? 2000)
      wait.unref()
      timer = wait
    })
    const facts = await Promise.race([asking, waited])
    clearTimeout(timer)
    return facts
  }

  /**
   * Every VM host, each online one's facts asked afresh, and a Proxmox
   * node's addresses with their holders.
   */
  async list(): Promise<VmHostView[]> {
    return await Promise.all(
      this.hosting().map(async (node): Promise<VmHostView> => {
        const link = this.options.nodes.link(node.fingerprint)
        const facts =
          link == null
            ? node.facts
            : ((await this.freshFacts(node.fingerprint, link)) ?? node.facts)
        const addresses = this.options.addresses?.(node.fingerprint)
        return {
          fingerprint: node.fingerprint,
          name: node.name,
          online: link != null,
          facts,
          ...(addresses == null ? {} : { addresses }),
        }
      }),
    )
  }
}
