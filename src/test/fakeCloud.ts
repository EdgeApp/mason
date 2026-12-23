import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  ACTION_MS,
  SHUTDOWN_MS,
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderAction,
  type ProviderActionEntry,
  type ProviderMachine,
  type ProviderSnapshot,
  type Catalog,
  type FirewallRule,
  type SpacesGrant,
  type ARecord,
  type ReservedIp,
  type SizeFacts,
} from '../master/cloud/digitalocean.js'
import { PAIRING_FILE } from '../node/identity.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { quietMac } from './fakeMac.js'
import type { FakeSpaces, FakeSpacesKey } from './fakeSpaces.js'

interface FakeMachine extends ProviderMachine {
  spec: MachineSpec
  node?: RunningNode
  dir: string
  /** The snapshots completed restores took it to, in order. */
  restored: string[]
  /** Its worker closing, after a power-off. */
  closing?: Promise<void>
  /** Until when `get` still reports it `active` after a power-off. */
  activeUntil?: number
}

/** The fake's clock: tests pass one they advance. */
export interface FakeCloudClock {
  now(): number
  wait(ms: number): Promise<void>
}

/** A droplet action the fake ran or runs. */
export interface FakeAction extends ProviderActionEntry {
  droplet: string
  body: Record<string, unknown>
}

/**
 * A cloud provider in this process: creating a machine boots a real worker
 * from the pairing file in its first-boot data, listening on a local port.
 */
export class FakeCloud implements CloudProvider {
  readonly machines = new Map<string, FakeMachine>()
  readonly snapshotList = new Map<string, ProviderSnapshot & { from: string }>()
  readonly firewalls: Array<{
    name: string
    port: number
    sources: string[]
    tag: string
  }> = []
  readonly created: MachineSpec[] = []
  readonly deleted: string[] = []
  /** Make the next calls fail like the provider would. */
  failCreate: ProviderError['kind'] | undefined
  /** Fail every machine after accepting it: `get` throws this kind (a NoMac session gone failed). */
  failMachines: ProviderError['kind'] | undefined
  failSnapshot = false
  /** How long a machine stays `new` after its worker starts, as a slow boot. */
  bootDelayMs = 0
  /** Whether hosts have the root updater `--install` writes. */
  updater = false
  /** Snapshots that boot but never pair (a broken image). */
  readonly broken = new Set<string>()
  private next = 1

  /** Every droplet action, by id. */
  readonly actions = new Map<string, FakeAction>()
  /** Action types whose next actions end `errored`. */
  readonly errorActions = new Set<string>()
  /** Action types whose next actions stay `in-progress` until `release()`. */
  readonly holdActions = new Set<string>()
  /** Makes `startSnapshot`, `startRestore` and `startTransfer` throw this kind before posting. */
  failStart: ProviderError['kind'] | undefined
  /** Snapshots that start: their size and minimum disk. */
  snapshotSizeGb = 2.5
  snapshotMinDiskGb = 25
  /** The next action polls that fail as a 429 or a 5xx would: missed, as the real wait misses them. */
  failPolls = 0
  /** Polls missed so. */
  missedPolls = 0
  /** Makes the next `snapshots()` listings throw `unavailable`. */
  failListings = 0
  /** Makes the next `get` calls throw `unavailable`. */
  failGets = 0
  /** Makes the next `dropletActions` calls throw `actionsFailure`. */
  failDropletActions = 0
  actionsFailure: ProviderError['kind'] = 'unavailable'
  /** Makes the next `powerOn` calls throw `rate` before posting. */
  failPowerOns = 0
  /** How long `get` still reports a droplet `active` after its power-off completed, as DigitalOcean does. */
  offLagMs = 0
  /** Calls to the action methods, in order: `<method> <droplet or action>`. */
  readonly actionCalls: string[] = []
  /** Waiters woken when an action changes. */
  private readonly changed = new Set<() => void>()
  private readonly clock: FakeCloudClock

  constructor(
    private readonly root: string,
    clock?: FakeCloudClock,
  ) {
    this.clock = clock ?? {
      now: Date.now,
      wait: async (ms): Promise<void> =>
        await new Promise((resolve) => setTimeout(resolve, ms)),
    }
  }

  /** The pairing material inside first-boot data. */
  static pairing(userData: string): {
    cert: string
    key: string
    secret: string
  } {
    const match = /<<'MASON_PAIRING'\n([\s\S]*?)\nMASON_PAIRING/.exec(userData)
    if (match == null) throw new Error('No pairing file in the first-boot data')
    return JSON.parse(match[1]!) as {
      cert: string
      key: string
      secret: string
    }
  }

  async create(spec: MachineSpec): Promise<ProviderMachine> {
    if (this.failCreate != null)
      throw new ProviderError(`Fake ${this.failCreate}`, this.failCreate)
    const id = String(this.next++)
    const dir = mkdtempSync(path.join(this.root, `machine-${id}-`))
    const machine: FakeMachine = {
      id,
      name: spec.name,
      status: 'new',
      tags: spec.tags,
      spec,
      dir,
      restored: [],
    }
    this.machines.set(id, machine)
    this.created.push(spec)
    // Boots in the background, as a droplet does.
    void this.boot(machine)
    return { id, name: spec.name, status: 'new', tags: spec.tags }
  }

  private async boot(machine: FakeMachine): Promise<void> {
    const data = path.join(machine.dir, 'data')
    mkdirSync(data, { mode: 0o700 })
    if (!this.broken.has(machine.spec.image))
      // What `mason worker --install --pairing-file` leaves for the service's first start.
      writeFileSync(
        path.join(data, PAIRING_FILE),
        JSON.stringify(FakeCloud.pairing(machine.spec.userData)),
        { mode: 0o600 },
      )
    // A droplet tagged as a Mason host boots a host; any other, a worker.
    const host = machine.spec.tags.includes('mason-host')
    machine.node = await startNode(
      host
        ? {
            role: 'host',
            data,
            port: 0,
            linkPort: 0,
            listen: '127.0.0.1',
            heartbeatMs: 0,
            updaterExists: (): boolean => this.updater,
          }
        : {
            role: 'worker',
            data,
            port: 0,
            linkPort: 0,
            listen: '127.0.0.1',
            heartbeatMs: 0,
            updaterExists: (): boolean => this.updater,
            workerOptions: { flushMs: 50, systemRun: quietMac() },
          },
      () => undefined,
    )
    if (this.bootDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.bootDelayMs))
    machine.status = 'active'
    machine.address = '127.0.0.1'
    machine.port = machine.node.link!.port
  }

  async get(id: string): Promise<ProviderMachine | undefined> {
    if (this.failGets > 0) {
      this.failGets--
      throw new ProviderError(
        `DigitalOcean GET /droplets/${id}: 503 unavailable`,
        'unavailable',
      )
    }
    if (this.failMachines != null && this.machines.has(id))
      throw new ProviderError(
        `Fake machine ${id} failed`,
        this.failMachines,
        'capacity_unavailable',
      )
    const machine = this.machines.get(id)
    if (machine == null) return undefined
    return {
      id,
      name: machine.name,
      status:
        machine.status === 'off' &&
        (machine.activeUntil ?? 0) > this.clock.now()
          ? 'active'
          : machine.status,
      tags: machine.tags,
      ...(machine.address == null ? {} : { address: machine.address }),
      ...(machine.port == null ? {} : { port: machine.port }),
    }
  }

  async list(tag: string): Promise<ProviderMachine[]> {
    return [...this.machines.values()]
      .filter((machine) => machine.tags.includes(tag))
      .map((machine) => ({ ...machine }))
  }

  async powerOff(id: string, signal?: AbortSignal): Promise<void> {
    if (!this.machines.has(id)) return
    this.actionCalls.push(`powerOff ${id}`)
    const action = this.post(id, 'power_off', {})
    await this.waitAction(action.actionId, signal)
    await this.machines.get(id)?.closing
  }

  async shutdown(id: string, signal?: AbortSignal): Promise<void> {
    this.actionCalls.push(`shutdown ${id}`)
    const action = this.post(id, 'shutdown', {})
    await this.waitAction(action.actionId, signal, SHUTDOWN_MS)
    await this.machines.get(id)?.closing
  }

  async powerOn(id: string, signal?: AbortSignal): Promise<void> {
    this.actionCalls.push(`powerOn ${id}`)
    if (this.failPowerOns > 0) {
      this.failPowerOns--
      throw new ProviderError(
        `DigitalOcean POST /droplets/${id}/actions: 429 rate limited`,
        'rate',
      )
    }
    const action = this.post(id, 'power_on', {})
    await this.waitAction(action.actionId, signal)
  }

  /** A droplet the fake did not make, as a test machine's: `active`, with no node. */
  addDroplet(id: string, region = 'nyc3'): void {
    this.machines.set(id, {
      id,
      name: id,
      status: 'active',
      tags: [],
      spec: {
        name: id,
        region,
        size: 's-1vcpu-1gb',
        image: 'ubuntu-24-04-x64',
        tags: [],
        userData: '',
      },
      dir: '',
      restored: [],
    })
  }

  /** The snapshots completed restores took a droplet to. */
  restoredOf(id: string): string[] {
    return this.machines.get(id)?.restored ?? []
  }

  /**
   * Posts an action on a droplet: `in-progress`, or done at once unless
   * held or errored; refused as DigitalOcean does while another action on
   * the droplet is `in-progress`.
   */
  private post(
    droplet: string,
    type: string,
    body: Record<string, unknown>,
  ): FakeAction {
    if (!this.machines.has(droplet))
      throw new ProviderError(
        `DigitalOcean POST /droplets/${droplet}/actions: 404 not found`,
        'missing',
      )
    // DigitalOcean refuses an action on a droplet with one still running.
    for (const other of this.actions.values())
      if (other.droplet === droplet && other.status === 'in-progress')
        throw new ProviderError(
          `DigitalOcean POST /droplets/${droplet}/actions: 422 Droplet already has a pending event.`,
          'other',
          'pending_event',
        )
    const action: FakeAction = {
      actionId: String(this.next++),
      droplet,
      type,
      status: 'in-progress',
      startedAt: this.clock.now(),
      body,
    }
    this.actions.set(action.actionId, action)
    if (this.errorActions.has(type)) action.status = 'errored'
    else if (!this.holdActions.has(type)) this.complete(action)
    return action
  }

  /** An action finishes: its effect on the droplet, then its status. */
  private complete(action: FakeAction): void {
    const machine = this.machines.get(action.droplet)
    if (action.type === 'snapshot' && machine != null) {
      const snapshot = {
        id: `snap-${this.next++}`,
        name: String(action.body.name),
        sizeGb: this.snapshotSizeGb,
        createdAt: this.clock.now(),
        regions: [machine.spec.region],
        minDiskGb: this.snapshotMinDiskGb,
        from: action.droplet,
      }
      this.snapshotList.set(snapshot.id, snapshot)
    }
    const image = action.droplet.startsWith('image:')
      ? this.snapshotList.get(action.droplet.slice('image:'.length))
      : undefined
    if (action.type === 'transfer' && image != null) {
      const region = String(action.body.region)
      image.regions = [...(image.regions ?? []), region].filter(
        (entry, index, all) => all.indexOf(entry) === index,
      )
    }
    if (action.type === 'restore' && machine != null)
      machine.restored.push(String(action.body.image))
    if (
      (action.type === 'power_off' || action.type === 'shutdown') &&
      machine != null
    ) {
      machine.status = 'off'
      machine.activeUntil = this.clock.now() + this.offLagMs
      machine.closing = machine.node?.close()
      machine.node = undefined
    }
    if (action.type === 'power_on' && machine != null) machine.status = 'active'
    action.status = 'completed'
  }

  /** Ends a held action: `completed` (with its effect) or `errored`. */
  release(
    actionId: string,
    status: 'completed' | 'errored' = 'completed',
  ): void {
    const action = this.actions.get(actionId)
    if (action == null || action.status !== 'in-progress') return
    if (status === 'completed') this.complete(action)
    else action.status = 'errored'
    for (const wake of [...this.changed]) wake()
  }

  /** Back-dates (or moves) an action's start. */
  setActionStart(actionId: string, at: number): void {
    const action = this.actions.get(actionId)
    if (action != null) action.startedAt = at
  }

  /**
   * An action the master never heard of, as when it died between the post
   * and saving the id: listed on the droplet, `in-progress` unless given.
   */
  addAction(
    droplet: string,
    type: string,
    startedAt: number,
    status: 'in-progress' | 'completed' | 'errored' = 'in-progress',
    body: Record<string, unknown> = {},
  ): string {
    const action: FakeAction = {
      actionId: String(this.next++),
      droplet,
      type,
      status: 'in-progress',
      startedAt,
      body,
    }
    this.actions.set(action.actionId, action)
    if (status !== 'in-progress') this.release(action.actionId, status)
    return action.actionId
  }

  async startSnapshot(id: string, name: string): Promise<ProviderAction> {
    this.actionCalls.push(`startSnapshot ${id}`)
    if (this.failStart != null)
      throw new ProviderError(`Fake ${this.failStart}`, this.failStart)
    const action = this.post(id, 'snapshot', { type: 'snapshot', name })
    return { actionId: action.actionId, startedAt: action.startedAt }
  }

  async startRestore(id: string, snapshotId: string): Promise<ProviderAction> {
    this.actionCalls.push(`startRestore ${id}`)
    if (this.failStart != null)
      throw new ProviderError(`Fake ${this.failStart}`, this.failStart)
    const action = this.post(id, 'restore', {
      type: 'restore',
      image: snapshotId,
    })
    return { actionId: action.actionId, startedAt: action.startedAt }
  }

  /**
   * DigitalOcean's image `transfer`: an action on the image (`image:<id>`
   * in `droplet`), done at once unless held or errored; the image gains
   * the region when it completes. 404 for an image the account lacks.
   */
  async startTransfer(
    snapshotId: string,
    region: string,
  ): Promise<ProviderAction> {
    this.actionCalls.push(`startTransfer ${snapshotId} ${region}`)
    if (this.failStart != null)
      throw new ProviderError(`Fake ${this.failStart}`, this.failStart)
    if (!this.snapshotList.has(snapshotId))
      throw new ProviderError(
        `DigitalOcean POST /images/${snapshotId}/actions: 404 not found`,
        'missing',
      )
    const action: FakeAction = {
      actionId: String(this.next++),
      droplet: `image:${snapshotId}`,
      type: 'transfer',
      status: 'in-progress',
      startedAt: this.clock.now(),
      body: { type: 'transfer', region },
    }
    this.actions.set(action.actionId, action)
    if (this.errorActions.has('transfer')) action.status = 'errored'
    else if (!this.holdActions.has('transfer')) this.complete(action)
    return { actionId: action.actionId, startedAt: action.startedAt }
  }

  /**
   * The real rule on the fake's clock: returns at `completed`, throws at
   * `errored` and `limitMs` (an hour) past the action's start, throws the signal's
   * reason when it aborts, misses a failing poll (`failPolls`), and
   * otherwise waits 5 s (or until a release).
   */
  async waitAction(
    actionId: string,
    signal?: AbortSignal,
    limitMs = ACTION_MS,
  ): Promise<void> {
    this.actionCalls.push(`waitAction ${actionId}`)
    for (;;) {
      signal?.throwIfAborted()
      const action = this.actions.get(actionId)
      if (action == null)
        throw new ProviderError(`No action ${actionId}`, 'missing')
      if (this.failPolls > 0) {
        this.failPolls--
        this.missedPolls++
      } else if (action.status === 'completed') return
      else if (action.status === 'errored')
        throw new ProviderError(
          `DigitalOcean action ${actionId} failed`,
          'other',
        )
      if (this.clock.now() - action.startedAt >= limitMs)
        throw new ProviderError(
          `DigitalOcean action ${actionId} did not finish`,
          'unavailable',
        )
      await new Promise<void>((resolve, reject) => {
        const done = (): void => {
          this.changed.delete(done)
          signal?.removeEventListener('abort', aborted)
          resolve()
        }
        const aborted = (): void => {
          this.changed.delete(done)
          reject(signal!.reason as Error)
        }
        this.changed.add(done)
        signal?.addEventListener('abort', aborted, { once: true })
        this.clock.wait(5000).then(done, done)
      })
    }
  }

  async dropletActions(id: string): Promise<ProviderActionEntry[]> {
    this.actionCalls.push(`dropletActions ${id}`)
    if (this.failDropletActions > 0) {
      this.failDropletActions--
      throw new ProviderError(
        `DigitalOcean GET /droplets/${id}/actions: failed (${this.actionsFailure})`,
        this.actionsFailure,
      )
    }
    if (!this.machines.has(id))
      throw new ProviderError(
        `DigitalOcean GET /droplets/${id}/actions: 404 not found`,
        'missing',
      )
    return [...this.actions.values()]
      .filter((action) => action.droplet === id)
      .map(({ actionId, type, status, startedAt }) => ({
        actionId,
        type,
        status,
        startedAt,
      }))
  }

  async snapshot(id: string, name: string): Promise<ProviderSnapshot> {
    if (this.failSnapshot)
      throw new ProviderError('Fake snapshot failure', 'other')
    const snapshot = {
      id: `snap-${this.next++}`,
      name,
      sizeGb: 25,
      createdAt: this.clock.now(),
      regions: [this.machines.get(id)?.spec.region ?? 'nyc3'],
      minDiskGb: 25,
      from: id,
    }
    this.snapshotList.set(snapshot.id, snapshot)
    return snapshot
  }

  async destroy(id: string): Promise<void> {
    const machine = this.machines.get(id)
    await machine?.node?.close()
    this.machines.delete(id)
    this.deleted.push(id)
  }
  /** Snapshot deletes, by id, in order. */
  readonly deletedSnapshots: string[] = []
  /** Makes the next `deleteSnapshot` calls throw this kind. */
  failDeleteSnapshot: ProviderError['kind'] | undefined

  async snapshots(): Promise<ProviderSnapshot[]> {
    if (this.failListings > 0) {
      this.failListings--
      throw new ProviderError(
        'DigitalOcean GET /snapshots: 503 unavailable',
        'unavailable',
      )
    }
    return [...this.snapshotList.values()]
  }
  async hasSnapshot(id: string): Promise<boolean> {
    return this.snapshotList.has(id)
  }
  async deleteSnapshot(id: string): Promise<void> {
    if (this.failDeleteSnapshot != null)
      throw new ProviderError(
        `Fake ${this.failDeleteSnapshot}`,
        this.failDeleteSnapshot,
      )
    this.deletedSnapshots.push(id)
    this.snapshotList.delete(id)
  }
  /** Asked for by the pool form. */
  catalogCalls = 0
  async catalog(): Promise<Catalog> {
    this.catalogCalls++
    return {
      regions: [
        { slug: 'nyc3', name: 'New York 3' },
        { slug: 'sfo3', name: 'San Francisco 3' },
      ],
      sizes: [
        {
          slug: 's-1vcpu-1gb',
          description: 'Basic',
          priceMonthly: 6,
          regions: ['nyc3', 'sfo3'],
        },
        {
          slug: 's-2vcpu-4gb',
          description: 'Basic',
          priceMonthly: 24,
          regions: ['sfo3'],
        },
      ],
      images: [{ slug: 'ubuntu-24-04-x64', name: 'Ubuntu 24.04 (LTS) x64' }],
    }
  }

  /** A cent an hour; a `costly` machine costs 10 cents a minute. */
  /** Sizes with a price or shape of their own; any other costs a cent an hour. */
  readonly sizes = new Map<string, SizeFacts>([
    ['s-1vcpu-1gb', { priceHourly: 0.01, cores: 1, memoryGb: 1, diskGb: 25 }],
    ['s-2vcpu-4gb', { priceHourly: 0.01, cores: 2, memoryGb: 4, diskGb: 80 }],
    ['costly', { priceHourly: 6 }],
  ])
  async priceHourly(size?: string): Promise<number> {
    return this.sizes.get(size ?? '')?.priceHourly ?? 0.01
  }
  async sizeFacts(): Promise<Map<string, SizeFacts>> {
    return new Map(this.sizes)
  }
  async firewall(
    name: string,
    rules: FirewallRule[],
    tag: string,
  ): Promise<void> {
    for (const rule of rules)
      this.firewalls.push({
        name,
        port: rule.port,
        sources: rule.sources,
        tag,
      })
  }
  readonly deletedFirewalls: string[] = []
  async deleteFirewall(name: string): Promise<void> {
    this.deletedFirewalls.push(name)
  }

  /** The domains the fake account's DNS holds. */
  readonly domains_ = new Set<string>()
  /** A records by domain: id, record name and address. */
  private readonly dns = new Map<
    string,
    Array<{ id: string; name: string; data: string }>
  >()
  private nextRecord = 1
  /** Changing DNS calls, in order. */
  readonly dnsCalls: string[] = []
  async domains(): Promise<string[]> {
    return [...this.domains_]
  }
  /** Records for a full name, as the provider lists them. */
  records(domain: string, fqdn: string): Array<{ id: string; data: string }> {
    return (this.dns.get(domain) ?? [])
      .filter(
        (record) =>
          (record.name === '@' ? domain : `${record.name}.${domain}`) === fqdn,
      )
      .map((record) => ({ id: record.id, data: record.data }))
  }
  async dnsRecords(
    domain: string,
    fqdn: string,
  ): Promise<Array<{ id: string; data: string }>> {
    this.dnsCalls.push('list')
    return this.records(domain, fqdn)
  }
  /** Adds a record as a person would, outside Mason. */
  addRecord(domain: string, name: string, data: string): string {
    const id = String(this.nextRecord++)
    this.dns.set(domain, [...(this.dns.get(domain) ?? []), { id, name, data }])
    return id
  }
  setRecord(domain: string, id: string, data: string): void {
    for (const record of this.dns.get(domain) ?? [])
      if (record.id === id) record.data = data
  }
  removeRecord(domain: string, id: string): void {
    this.dns.set(
      domain,
      (this.dns.get(domain) ?? []).filter((record) => record.id !== id),
    )
  }
  async createDnsRecord(
    domain: string,
    name: string,
    data: string,
  ): Promise<{ id: string; data: string }> {
    this.refuseDns()
    this.dnsCalls.push(`create ${name} ${data}`)
    return { id: this.addRecord(domain, name, data), data }
  }
  async updateDnsRecord(
    domain: string,
    id: string,
    data: string,
  ): Promise<void> {
    this.refuseDns()
    this.dnsCalls.push(`update ${id} ${data}`)
    this.setRecord(domain, id, data)
  }
  async deleteDnsRecord(domain: string, id: string): Promise<void> {
    this.dnsCalls.push(`delete ${id}`)
    this.removeRecord(domain, id)
  }

  /** The account's Spaces, when a test gives it some. */
  spaces: FakeSpaces | undefined
  /**
   * The account's Spaces in other regions, each built with `spaces.keys`,
   * since a Spaces key is account-wide.
   */
  otherSpaces: FakeSpaces[] = []
  /** Spaces key calls, in order. */
  readonly spacesCalls: string[] = []
  /**
   * Faults of the next `createSpacesKey` calls, one consumed by each call,
   * thrown as `DigitalOcean.call` reports them: `drop-before` and
   * `drop-after` are an unreachable DigitalOcean (`unavailable`), before
   * the key is made or after; `500` is `unavailable` with no key made;
   * `403` is `auth`; `ok` lets that call through.
   */
  createSpacesKeyFaults: Array<
    'drop-before' | 'drop-after' | '500' | '403' | 'ok'
  > = []
  /**
   * With the unit rig's fake clock: a faulted `createSpacesKey` advances
   * the clock 60 s before it throws, as a call that ran to its timeout.
   */
  hang = false
  async spacesKeys(): Promise<Array<{ id: string; name: string }>> {
    return [...(this.spaces?.keys ?? new Map()).entries()].map(
      ([id, key]: [string, FakeSpacesKey]) => ({ id, name: key.name }),
    )
  }
  async createSpacesKey(
    name: string,
    grants: SpacesGrant[],
  ): Promise<{ id: string; secret: string }> {
    if (this.spaces == null) throw new ProviderError('No Spaces', 'missing')
    this.spacesCalls.push(`create ${name}`)
    const fault = this.createSpacesKeyFaults.shift()
    if (fault != null && fault !== 'ok') {
      if (this.hang) await this.clock.wait(60_000)
      if (fault === 'drop-before')
        throw new ProviderError(
          'DigitalOcean is unreachable: fetch failed',
          'unavailable',
        )
      if (fault === '500')
        throw new ProviderError(
          'DigitalOcean POST /spaces/keys: 500 Server Error',
          'unavailable',
          undefined,
          500,
        )
      if (fault === '403')
        throw new ProviderError(
          'DigitalOcean POST /spaces/keys: 403 You are not authorized to perform this operation',
          'auth',
          undefined,
          403,
        )
    }
    // DigitalOcean grants a key only on a bucket that exists, in any region.
    const regions = [this.spaces, ...this.otherSpaces]
    if (
      grants.some(
        (grant) =>
          grant.bucket !== '' &&
          !regions.some((region) => region.buckets.has(grant.bucket)),
      )
    )
      throw new ProviderError(
        'DigitalOcean POST /spaces/keys: 403 invalid grant',
        'auth',
      )
    const secret = `secret-${name}-${this.spacesCalls.length}`
    const all = grants.some(
      (grant) => grant.permission === 'fullaccess' && grant.bucket === '',
    )
    const id = this.spaces.addKey({
      name,
      secret,
      grants: all ? 'all' : grants.map((grant) => grant.bucket),
    })
    if (fault === 'drop-after')
      throw new ProviderError(
        'DigitalOcean is unreachable: fetch failed',
        'unavailable',
      )
    return { id, secret }
  }
  async deleteSpacesKey(id: string): Promise<void> {
    const name = this.spaces?.keys.get(id)?.name ?? id
    this.spacesCalls.push(`delete ${name}`)
    this.spaces?.calls.push(`DeleteKey ${name}`)
    this.spaces?.keys.delete(id)
  }

  /** Stops every machine still running. */
  async close(): Promise<void> {
    for (const machine of this.machines.values()) await machine.node?.close()
  }
  /** The account's reserved IPs, by address. */
  readonly reservedIpList = new Map<string, ReservedIp>()
  /** Mason's reserved-IP calls, in order: `assign <ip> <droplet>`, `unassign <ip>`, `read <ip>`. */
  readonly ipCalls: string[] = []
  /** Adds a reserved IP to the account, on no droplet. */
  addReservedIp(ip: string, region: string): void {
    this.reservedIpList.set(ip, { ip, region, locked: false })
  }
  /** Assigns an IP as someone outside Mason would. */
  assignOutside(ip: string, droplet: string): void {
    const entry = this.reservedIpList.get(ip)
    if (entry != null) entry.dropletId = droplet
  }
  /** Unassigns an IP as someone outside Mason would. */
  unassignOutside(ip: string): void {
    const entry = this.reservedIpList.get(ip)
    if (entry != null) delete entry.dropletId
  }
  /** Deletes a reserved IP as someone outside Mason would. */
  removeReservedIp(ip: string): void {
    this.reservedIpList.delete(ip)
  }
  /** Calls held open, by kind, until their release is called. */
  private readonly ipHolds = new Map<string, Promise<void>>()
  /**
   * Holds the next `reservedIps`, `assign` or `unassign` call open (after it
   * is recorded, before it acts; a listing is taken before it is held) until
   * the function returned is called.
   */
  holdIp(call: 'reservedIps' | 'assign' | 'unassign'): () => void {
    let release!: () => void
    this.ipHolds.set(call, new Promise<void>((resolve) => (release = resolve)))
    return () => release()
  }
  private async ipHeld(call: string): Promise<void> {
    const hold = this.ipHolds.get(call)
    if (hold == null) return
    this.ipHolds.delete(call)
    await hold
  }
  /** The listing as it is when called: a held one answers that, stale, once released. */
  async reservedIps(): Promise<ReservedIp[]> {
    const list = [...this.reservedIpList.values()].map((entry) => ({
      ...entry,
    }))
    await this.ipHeld('reservedIps')
    return list
  }
  async reservedIp(ip: string): Promise<ReservedIp | undefined> {
    this.ipCalls.push(`read ${ip}`)
    const entry = this.reservedIpList.get(ip)
    return entry == null ? undefined : { ...entry }
  }
  async assignReservedIp(ip: string, dropletId: string): Promise<void> {
    this.ipCalls.push(`assign ${ip} ${dropletId}`)
    await this.ipHeld('assign')
    const entry = this.reservedIpList.get(ip)
    if (entry == null)
      throw new ProviderError(`Fake has no reserved IP ${ip}`, 'missing')
    entry.dropletId = dropletId
  }
  /**
   * Like DigitalOcean's: waits out an outside action holding the IP, then
   * posts nothing (records no `unassign`) for an IP gone, on no droplet, or
   * on another droplet than `fromDroplet` (when given).
   */
  async unassignReservedIp(ip: string, fromDroplet?: string): Promise<void> {
    const lock = this.ipLocks.get(ip)
    if (lock != null) await lock
    const current = this.reservedIpList.get(ip)
    if (
      current == null ||
      current.dropletId == null ||
      (fromDroplet != null && current.dropletId !== fromDroplet)
    )
      return
    this.ipCalls.push(`unassign ${ip}`)
    await this.ipHeld('unassign')
    const entry = this.reservedIpList.get(ip)
    if (entry != null) delete entry.dropletId
  }
  /** IPs an outside action holds, each with the promise its end resolves. */
  private readonly ipLocks = new Map<string, Promise<void>>()
  /**
   * Starts an action on an IP as someone outside Mason would: the IP reads
   * locked, on the droplet it is on, until the function returned is
   * called, which ends the action with the IP on `droplet` (on none when
   * undefined).
   */
  lockIp(ip: string): (droplet?: string) => void {
    const entry = this.reservedIpList.get(ip)
    if (entry != null) entry.locked = true
    let release!: () => void
    this.ipLocks.set(ip, new Promise<void>((resolve) => (release = resolve)))
    return (droplet) => {
      const current = this.reservedIpList.get(ip)
      if (current != null) {
        current.locked = false
        if (droplet == null) delete current.dropletId
        else current.dropletId = droplet
      }
      this.ipLocks.delete(ip)
      release()
    }
  }
  /**
   * Makes `createDnsRecord` and `updateDnsRecord` throw a `ProviderError` of
   * this kind before they write: `auth` (a token that may not write the
   * domain), `missing` (the zone gone).
   */
  failDns: ProviderError['kind'] | undefined
  private refuseDns(): void {
    if (this.failDns != null)
      throw new ProviderError(
        `DigitalOcean refused the DNS write (${this.failDns})`,
        this.failDns,
      )
  }
  async aRecords(domain: string): Promise<ARecord[]> {
    return (this.dns.get(domain) ?? []).map((record) => ({
      id: record.id,
      name: record.name === '@' ? domain : `${record.name}.${domain}`,
      label: record.name,
      data: record.data,
    }))
  }
}
