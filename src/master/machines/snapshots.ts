import { randomBytes } from 'node:crypto'
import type {
  TestMachine,
  TestMachineState,
  TestSnapshot,
  TestSnapshotMode,
  TestSnapshotState,
  TestSnapshotTransfer,
} from '../../shared/api/index.js'
import { Conflict, NotFound } from '../api.js'
import {
  ACTION_MS,
  isPendingEvent,
  isTransient,
  ProviderError,
  SNAPSHOT_GB_MONTH,
  type CloudProvider,
  type ProviderSnapshot,
} from '../cloud/digitalocean.js'
import { hostOf, IdentityResetFailed } from '../cloud/vmhost.js'
import type { MasterDatabase } from '../database.js'
import { pause } from '../pause.js'
import type { Actor } from '../roles.js'
import { noneAnswered, snapshotOffers, type OfferFilter } from './catalog.js'
import {
  chooser,
  HELD,
  MachineRefusal,
  masterActor,
  type Choose,
  type MachineRequest,
  type MachineRow,
  type ResumeOutcome,
  type SnapshotUse,
  type TestMachines,
} from './machines.js'
import {
  CAPABILITIES,
  providerLabel,
  type MachineProviders,
  type PlatformCatalog,
  type ProviderFailure,
} from './providers.js'
import {
  DEFAULT_SNAPSHOT_TTL_HOURS,
  MAX_SNAPSHOT_TTL_HOURS,
  type TestMachinesSetting,
} from './settings.js'
import { regionOf } from './catalog.js'
import type { ReapSource } from './reaper.js'
import {
  hoursWithin,
  monthEnd,
  monthStart,
  type CloudSpend,
  type ChargedRow,
  type SpendSource,
} from './spend.js'
import { parseRange } from './versions.js'

/** One `test_snapshots` row. */
export interface SnapshotRow {
  id: string
  name: string
  machine: string
  creator: string
  creator_account: number | null
  provider: string
  account: string | null
  provider_id: string | null
  provider_name: string
  action_id: string | null
  os: string
  version: string
  arch: string
  size: string
  region: string
  regions: string | null
  size_gb: number | null
  min_disk_gb: number | null
  mode: TestSnapshotMode
  prior_state: TestMachineState | null
  state: TestSnapshotState
  reason: string | null
  ttl_hours: number | null
  created_at: number
  completed_at: number | null
  expires_at: number
  deleted_at: number | null
  deleted_via: 'request' | 'ttl' | null
  delete_attempts: number
}

/** One `test_restores` row. */
export interface RestoreRow {
  id: number
  machine: string
  snapshot: string
  actor: string
  prior_state: TestMachineState
  action_id: string | null
  state: 'running' | 'done' | 'failed'
  reason: string | null
  started_at: number
  ended_at: number | null
}

/** One `test_snapshot_transfers` row: a copy of a snapshot to another region. */
export interface TransferRow {
  id: number
  snapshot: string
  region: string
  actor: string
  action_id: string | null
  state: 'running' | 'done' | 'failed'
  reason: string | null
  started_at: number
  ended_at: number | null
}

/**
 * The regions a snapshot is in, as the provider listed them. A snapshot
 * from before regions were kept (NULL) is in the region it was taken in;
 * one with no image (creating, or failed before the provider made one) is
 * in none.
 */
function regionsOf(row: SnapshotRow): string[] {
  if (row.regions != null) return JSON.parse(row.regions) as string[]
  // No image yet (creating, or failed before the provider made one): none.
  return row.provider_id == null ? [] : [row.region]
}

/** Why a restore failed when its machine went away during it. */
const DESTROYED_DURING_RESTORE = 'The machine was destroyed during the restore'
/** Why a restore failed when its machine never answered SSH after it. */
const unreachableAfter = (snapshot: string): string =>
  `Restore from ${snapshot} left the machine unreachable`

/** A snapshot request, checked. */
export interface SnapshotRequest {
  name?: string
  ttlHours?: number
  mode: TestSnapshotMode
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,59}$/
const FIELDS = ['name', 'ttlHours', 'mode']

/** Checks a snapshot body; every refusal is a 400 sentence. */
export function snapshotRequest(input: unknown): SnapshotRequest {
  const body = (input ?? {}) as Record<string, unknown>
  if (typeof body !== 'object' || Array.isArray(body))
    throw new Error('A snapshot request is a JSON object')
  for (const field of Object.keys(body))
    if (!FIELDS.includes(field))
      throw new Error(`A snapshot request has no field ${field.slice(0, 40)}`)
  const out: SnapshotRequest = { mode: 'live' }
  if (body.name != null) {
    if (
      typeof body.name !== 'string' ||
      !NAME.test(body.name) ||
      body.name.startsWith('ts-')
    )
      throw new Error(
        `Snapshot name ${String(body.name).slice(0, 80)} is invalid`,
      )
    out.name = body.name
  }
  if (body.ttlHours != null) {
    const hours = body.ttlHours
    if (
      typeof hours !== 'number' ||
      !Number.isInteger(hours) ||
      hours < 1 ||
      hours > MAX_SNAPSHOT_TTL_HOURS
    )
      throw new Error('ttlHours is a whole number of hours from 1 to 720')
    out.ttlHours = hours
  }
  if (body.mode != null) {
    if (body.mode !== 'live' && body.mode !== 'stop')
      throw new Error('mode is live or stop')
    out.mode = body.mode
  }
  return out
}

/** Checks a restore body, `{snapshot}`: an id or a name; every refusal is a 400 sentence. */
export function restoreRequest(input: unknown): { snapshot: string } {
  const body = (input ?? {}) as Record<string, unknown>
  if (typeof body !== 'object' || Array.isArray(body))
    throw new Error('A restore request is a JSON object')
  for (const field of Object.keys(body))
    if (field !== 'snapshot')
      throw new Error(`A restore request has no field ${field.slice(0, 40)}`)
  if (
    typeof body.snapshot !== 'string' ||
    body.snapshot === '' ||
    body.snapshot.length > 100
  )
    throw new Error('A restore request names its snapshot: an id or a name')
  return { snapshot: body.snapshot }
}

/**
 * How long a copy to another region is waited for, from its action's
 * start: six hours, as a large image's copy can outlast an hour.
 */
export const TRANSFER_MS = 6 * ACTION_MS

/** Checks a transfer body, `{region}`; every refusal is a 400 sentence. */
export function transferRequest(input: unknown): { region: string } {
  const body = (input ?? {}) as Record<string, unknown>
  if (typeof body !== 'object' || Array.isArray(body))
    throw new Error('A transfer request is a JSON object')
  for (const field of Object.keys(body))
    if (field !== 'region')
      throw new Error(`A transfer request has no field ${field.slice(0, 40)}`)
  return { region: regionOf(body.region) }
}

/** A snapshot's copies, newest first, as the answer's `transfers`; nothing when none. */
function transfersOf(rows: TransferRow[]): {
  transfers?: TestSnapshotTransfer[]
} {
  if (rows.length === 0) return {}
  return {
    transfers: rows.map((row) => ({
      region: row.region,
      state: row.state,
      ...(row.reason == null ? {} : { reason: row.reason }),
      startedAt: row.started_at,
      ...(row.ended_at == null ? {} : { endedAt: row.ended_at }),
    })),
  }
}

/** `ts-` and ten lowercase base32 characters. */
export function snapshotId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  return `ts-${[...randomBytes(10)].map((byte) => alphabet[byte & 31]).join('')}`
}

/** `YYYYMMDDHHmm`, UTC. */
const stamp = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, '')

export interface TestSnapshotsOptions {
  database: MasterDatabase
  machines: TestMachines
  /** The test-machine providers: a machine made from a snapshot is made in the snapshot's account. */
  providers: Pick<MachineProviders, 'list' | 'poolsOf' | 'cpuClass'>
  /** A cloud account's provider while it has a key (`Pools.providerOf`). */
  cloudOf: (account: string) => CloudProvider | undefined
  /** The `testMachines` setting. */
  setting: () => TestMachinesSetting | undefined
  /** The `cloud.monthlyBudget`. */
  budget: () => number
  spend: CloudSpend
  /** Names this master's snapshots: `mason-tm-<master id>-<snapshot id>`. */
  masterId: string
  log?: (line: string) => void
  /** Waits; the tests' fake clock advances instead. */
  sleep?: (ms: number) => Promise<void>
}

/** The snapshots storage is billed for: a VM host's copies cost nothing. */
const BILLED = "(account IS NULL OR account NOT LIKE 'host:%')"

/** Why a task stopped: the master is stopping, and nothing more is written. */
class Stopped extends Error {}

/** Droplet actions that power a droplet off; with `POWER_ON`, those that set its power state. */
const POWER_OFF = ['power_off', 'shutdown']
const POWER_ON = ['power_on', 'power_cycle', 'reboot']
/** How long a droplet may still report `active` after its power-off completed, polled every 5 s. */
const OFF_SETTLE_MS = 60_000

/** Failed provider deletes after which each retry names the snapshot in the log. */
const DELETE_ATTEMPTS_LOGGED = 10

/**
 * Snapshots of test machines, a shared resource of the Mason instance:
 * records, unique names, the sliding expiry, taking and deleting them,
 * restoring a machine in place from one, making a new machine from one
 * (it registers itself with `TestMachines` for that), start-up recovery of
 * the provider's actions, and a graceful stop.
 */
export class TestSnapshots implements SnapshotUse {
  private stopped = false
  private readonly controller = new AbortController()
  private readonly tasks = new Set<Promise<void>>()
  /** Provider deletes running, by snapshot id. */
  private readonly deletes = new Map<string, Promise<void>>()
  /**
   * Copies a restart left `running`, with their action sent, whose
   * account had no key: the reaper's `transfer` source resumes each once
   * the key is back.
   */
  private readonly stranded = new Set<number>()
  /** The orphan pass's previous listing: `<account> <provider id>`. */
  private previousOrphans = new Set<string>()

  constructor(private readonly options: TestSnapshotsOptions) {
    options.machines.useSnapshots(this)
  }

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }
  private now(): number {
    return this.options.database.now()
  }
  private log(line: string): void {
    this.options.log?.(line)
  }
  private get signal(): AbortSignal {
    return this.controller.signal
  }

  private track(task: Promise<void>): Promise<void> {
    const tracked = task.catch((error: unknown) => {
      if (!this.stopped)
        this.log(`A test snapshot task failed: ${(error as Error).message}`)
    })
    this.tasks.add(tracked)
    void tracked.finally(() => this.tasks.delete(tracked))
    return tracked
  }

  /** Throws `Stopped` once the master is stopping, so a task writes nothing more. */
  private live(): void {
    if (this.stopped) throw new Stopped()
  }

  row(id: string): SnapshotRow | undefined {
    return this.db
      .prepare('SELECT * FROM test_snapshots WHERE id=?')
      .get(id) as SnapshotRow | undefined
  }

  /** A snapshot by id (any state), or the live one (`creating` or `available`) with that name. */
  find(key: string): SnapshotRow | undefined {
    if (key.startsWith('ts-')) return this.row(key)
    return this.db
      .prepare(
        "SELECT * FROM test_snapshots WHERE name=? AND state IN ('creating','available')",
      )
      .get(key) as SnapshotRow | undefined
  }

  /** The TTL in force: the snapshot's own, else the setting's, else 168 hours. */
  ttlHours(row: Pick<SnapshotRow, 'ttl_hours'>): number {
    return (
      row.ttl_hours ??
      this.options.setting()?.snapshotTtlHours ??
      DEFAULT_SNAPSHOT_TTL_HOURS
    )
  }

  /** The answer for a row: never a provider id, an action id or a key. */
  view(
    row: SnapshotRow,
    transfers: TransferRow[] = this.transferRows(row.id),
  ): TestSnapshot {
    return {
      id: row.id,
      name: row.name,
      machine: row.machine,
      platform: { os: row.os, version: row.version, arch: row.arch },
      provider: providerLabel({
        name: row.provider,
        ...(row.account == null ? {} : { account: row.account }),
      }),
      region: row.region,
      regions: regionsOf(row),
      size: row.size,
      cpuClass: this.options.providers.cpuClass(row.provider, row.size),
      ...(row.size_gb == null ? {} : { sizeGb: row.size_gb }),
      ...(row.min_disk_gb == null ? {} : { minDiskGb: row.min_disk_gb }),
      mode: row.mode,
      ...(row.prior_state == null ? {} : { priorState: row.prior_state }),
      ttlHours: this.ttlHours(row),
      state: row.state,
      ...(row.reason == null ? {} : { reason: row.reason }),
      ...(row.deleted_via == null ? {} : { deletedVia: row.deleted_via }),
      creator: row.creator,
      createdAt: row.created_at,
      ...(row.completed_at == null ? {} : { completedAt: row.completed_at }),
      expiresAt: row.expires_at,
      ...(row.deleted_at == null ? {} : { deletedAt: row.deleted_at }),
      ...transfersOf(transfers),
    }
  }

  /** A snapshot's copies, newest first. */
  private transferRows(id: string): TransferRow[] {
    return this.db
      .prepare(
        'SELECT * FROM test_snapshot_transfers WHERE snapshot=? ORDER BY started_at DESC, id DESC',
      )
      .all(id) as unknown as TransferRow[]
  }

  transferRow(id: number): TransferRow | undefined {
    return this.db
      .prepare('SELECT * FROM test_snapshot_transfers WHERE id=?')
      .get(id) as TransferRow | undefined
  }

  /** The region a snapshot is being copied to, while a copy runs. */
  private copying(id: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT region FROM test_snapshot_transfers WHERE snapshot=? AND state='running' ORDER BY id LIMIT 1",
        )
        .get(id) as { region: string } | undefined
    )?.region
  }

  /** A snapshot by id or live name; 404 "No snapshot <s>" otherwise. */
  get(key: string): TestSnapshot {
    const row = this.find(key)
    if (row == null) throw new NotFound(`No snapshot ${key}`)
    return this.view(row)
  }

  /** Every snapshot, whoever took it, newest first; deleted ones only when asked. */
  list(query: { machine?: string; deleted?: boolean } = {}): TestSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM test_snapshots
         WHERE (? IS NULL OR machine=?) AND (?=1 OR state<>'deleted')
         ORDER BY created_at DESC, id`,
      )
      .all(
        query.machine ?? null,
        query.machine ?? null,
        query.deleted === true ? 1 : 0,
      ) as unknown as SnapshotRow[]
    // Every listed snapshot's copies in one query, not one per snapshot.
    const copies = new Map<string, TransferRow[]>()
    for (const transfer of this.db
      .prepare(
        `SELECT t.* FROM test_snapshot_transfers t JOIN test_snapshots s ON s.id=t.snapshot
         WHERE (? IS NULL OR s.machine=?) AND (?=1 OR s.state<>'deleted')
         ORDER BY t.started_at DESC, t.id DESC`,
      )
      .all(
        query.machine ?? null,
        query.machine ?? null,
        query.deleted === true ? 1 : 0,
      ) as unknown as TransferRow[]) {
      const list = copies.get(transfer.snapshot)
      if (list == null) copies.set(transfer.snapshot, [transfer])
      else list.push(transfer)
    }
    return rows.map((row) => this.view(row, copies.get(row.id) ?? []))
  }

  /**
   * The provider that snapshots a machine: its DigitalOcean account's,
   * while the account has a key, or its VM host's (`host:<fingerprint>`),
   * while the node hosts VMs, and the machine's record carries the
   * snapshot capability. 409 for any other machine.
   */
  providerFor(row: MachineRow): CloudProvider {
    const capabilities = JSON.parse(row.capabilities) as { snapshot?: boolean }
    const vmHost = hostOf(row.account) != null
    const cloud =
      (row.provider === 'digitalocean' || vmHost) &&
      row.account != null &&
      capabilities.snapshot === true
        ? this.options.cloudOf(row.account)
        : undefined
    if (
      cloud?.startSnapshot == null ||
      cloud.startRestore == null ||
      cloud.waitAction == null ||
      (!vmHost && cloud.dropletActions == null)
    )
      throw new Conflict(`Test machine ${row.id}'s provider takes no snapshots`)
    return cloud
  }

  /** What makes a machine busy: a snapshot being taken or a restore running. */
  private busy(machine: string): string | undefined {
    const snapshot = this.db
      .prepare(
        "SELECT id FROM test_snapshots WHERE machine=? AND state='creating' LIMIT 1",
      )
      .get(machine) as { id: string } | undefined
    if (snapshot != null) return `snapshot ${snapshot.id} is being taken`
    const restore = this.db
      .prepare(
        "SELECT snapshot FROM test_restores WHERE machine=? AND state='running' LIMIT 1",
      )
      .get(machine) as { snapshot: string } | undefined
    if (restore != null) return `restore from ${restore.snapshot} is running`
    return undefined
  }

  /** Whether a live snapshot holds a name. */
  private nameHolder(name: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT id FROM test_snapshots WHERE name=? AND state IN ('creating','available')",
        )
        .get(name) as { id: string } | undefined
    )?.id
  }

  /**
   * `POST /api/v2/test-machines/:id/snapshots`: checks the request, the
   * provider and the budget, then, in one synchronous transaction after
   * the last `await`, busy, the machine's state and the name, and writes
   * the row `creating`. The snapshot runs in the background.
   */
  async take(actor: Actor, id: string, input: unknown): Promise<TestSnapshot> {
    const machine = this.options.machines.access(actor, id)
    const request = snapshotRequest(input)
    this.providerFor(machine)
    const vmHost = hostOf(machine.account) != null
    if (request.mode === 'live' && vmHost)
      throw new MachineRefusal(
        422,
        `Test machine ${id} is a VM, which is copied stopped: ask for mode stop`,
      )
    // A spent budget is 409, one that cannot be read 503; $0 reserves
    // nothing. A VM host's copy costs nothing: the budget does not hold it.
    if (!vmHost)
      await this.options.spend.checkBudget(
        this.options.budget(),
        'testSnapshots',
        0,
      )
    const row = this.options.database.transaction((): SnapshotRow => {
      const current = this.options.machines.row(id)!
      const busy = this.busy(id)
      if (busy != null)
        throw new Conflict(`Test machine ${id} is busy: ${busy}`)
      if (current.state !== 'ready' && current.state !== 'init-failed')
        throw new Conflict(`Test machine ${id} is ${current.state}`)
      const now = this.now()
      let name = request.name
      if (name != null) {
        const holder = this.nameHolder(name)
        if (holder != null)
          throw new Conflict(`Snapshot name ${name} is taken by ${holder}`)
      } else {
        const base = `${id}-${stamp(now)}`
        name = base
        for (let n = 2; this.nameHolder(name) != null; n++)
          name = `${base}-${n}`
      }
      let snapshot = snapshotId()
      while (this.row(snapshot) != null) snapshot = snapshotId()
      const ttl = this.ttlHours({ ttl_hours: request.ttlHours ?? null })
      this.db
        .prepare(
          `INSERT INTO test_snapshots(id,name,machine,creator,creator_account,provider,account,provider_name,os,version,arch,size,region,mode,state,ttl_hours,created_at,expires_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'creating',?,?,?)`,
        )
        .run(
          snapshot,
          name,
          id,
          actor.label,
          actor.accountId ?? actor.creator ?? null,
          current.provider,
          current.account,
          `mason-tm-${this.options.masterId}-${snapshot}`,
          current.os,
          current.version,
          current.arch,
          current.size,
          current.region,
          request.mode,
          request.ttlHours ?? null,
          now,
          now + ttl * 3_600_000,
        )
      this.options.database.audit(actor, 'testSnapshot.create', snapshot)
      return this.row(snapshot)!
    })
    this.options.machines.touch(id)
    this.track(this.run(row.id))
    return this.view(row)
  }

  /** A snapshot that is still `creating` fails with a reason. */
  private fail(id: string, reason: string): void {
    this.live()
    this.options.machines.touch(this.row(id)!.machine)
    this.db
      .prepare(
        "UPDATE test_snapshots SET state='failed', reason=? WHERE id=? AND state='creating'",
      )
      .run(reason, id)
  }

  /**
   * Turns a stop snapshot's droplet off: a graceful shutdown, which
   * flushes and unmounts its disks so the image holds every write, then
   * a power-off (a power cut, crash-consistent like a live snapshot) when
   * the shutdown errors or is not done within `SHUTDOWN_MS`.
   *
   * A shutdown the master stopped waiting for is still running at
   * DigitalOcean, which refuses another action on the droplet until it
   * ends; the power-off is posted again every 5 s for up to an hour
   * (an action's limit), and is not needed once the droplet's latest
   * power action is a completed power-off (the shutdown got there).
   * Any other refusal fails the snapshot.
   */
  private async turnOff(cloud: CloudProvider, droplet: string): Promise<void> {
    if (cloud.shutdown != null)
      try {
        await cloud.shutdown(droplet, this.signal)
        this.live()
        return
      } catch (error) {
        this.live()
        // A VM whose machine ID stays set is not copied at all.
        if (this.signal.aborted || error instanceof IdentityResetFailed)
          throw error
        this.log(
          `Graceful shutdown of droplet ${droplet} failed, so it is powered off: ${(error as Error).message}`,
        )
      }
    const first = this.now()
    for (let tries = 1; ; tries++) {
      try {
        await cloud.powerOff(droplet, this.signal)
        this.live()
        return
      } catch (error) {
        this.live()
        if (
          !isPendingEvent(error) ||
          this.now() - first >= ACTION_MS ||
          tries >= ACTION_MS / 5000
        )
          throw error
      }
      await pause(5000, { signal: this.signal, sleep: this.options.sleep })
      this.live()
      if (await this.poweredOff(droplet, cloud)) return
    }
  }

  /** Whether the droplet's latest power action is a completed power-off. */
  private async poweredOff(
    droplet: string,
    cloud: CloudProvider,
  ): Promise<boolean> {
    if (cloud.dropletActions == null) return false
    let actions
    try {
      actions = await cloud.dropletActions(droplet)
    } catch (error) {
      this.live()
      // A listing missed for now: the next power-off post decides.
      if (isTransient(error)) return false
      throw error
    }
    this.live()
    const latest = actions
      .filter((action) => [...POWER_OFF, ...POWER_ON].includes(action.type))
      .sort((a, b) => a.startedAt - b.startedAt)
      .at(-1)
    return (
      latest != null &&
      POWER_OFF.includes(latest.type) &&
      latest.status === 'completed'
    )
  }

  /** Takes a snapshot: `sync`, the hold and shutdown for `stop`, the action, then the resume. */
  private async run(id: string): Promise<void> {
    const snapshot = this.row(id)!
    const machines = this.options.machines
    const machine = machines.row(snapshot.machine)!
    try {
      let cloud: CloudProvider
      try {
        cloud = this.providerFor(machine)
      } catch (error) {
        this.fail(id, (error as Error).message)
        return
      }
      await machines.sync(machine.id, { signal: this.signal })
      this.live()
      let prior: TestMachineState | undefined
      if (snapshot.mode === 'stop') {
        try {
          prior = machines.hold(machine.id, 'snapshotting')
        } catch (error) {
          this.fail(id, (error as Error).message)
          return
        }
        this.db
          .prepare('UPDATE test_snapshots SET prior_state=? WHERE id=?')
          .run(prior, id)
      }
      try {
        if (prior != null) await this.turnOff(cloud, machine.provider_id!)
        this.live()
        const action = await cloud.startSnapshot!(
          machine.provider_id!,
          snapshot.provider_name,
        )
        // Saved even while the master stops, so the next start resumes it.
        this.db
          .prepare('UPDATE test_snapshots SET action_id=? WHERE id=?')
          .run(action.actionId, id)
        this.live()
        await this.finish(id, cloud, action.actionId)
      } catch (error) {
        this.live()
        this.fail(id, (error as Error).message)
      }
      if (prior != null)
        await this.bringBack(
          machine.id,
          prior,
          `The stop snapshot ${id} left the machine unreachable`,
        )
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /** Waits for a snapshot's action, then records it `available` from the provider's listing. */
  private async finish(
    id: string,
    cloud: CloudProvider,
    actionId: string,
  ): Promise<void> {
    await cloud.waitAction!(actionId, this.signal)
    this.live()
    const row = this.row(id)!
    const found = await this.listed(cloud, row.provider_name)
    if (found == null)
      throw new ProviderError(
        `Snapshot ${row.provider_name} is missing after it completed`,
        'other',
      )
    this.available(id, found)
  }

  /**
   * The provider's snapshot of a name, from its listing, asked again
   * while the provider rate-limits or fails it: the snapshot is there
   * either way.
   */
  private async listed(
    cloud: CloudProvider,
    name: string,
  ): Promise<ProviderSnapshot | undefined> {
    return (await this.retried(async () => await cloud.snapshots())).find(
      (entry) => entry.name === name,
    )
  }

  /**
   * A provider call the provider rate-limits or fails (`isTransient`) is
   * made again every 5 s for up to an hour, as an action's poll is missed;
   * any other error, or a transient one past that hour, is thrown.
   */
  private async retried<T>(call: () => Promise<T>): Promise<T> {
    const first = this.now()
    for (let tries = 1; ; tries++) {
      try {
        const result = await call()
        this.live()
        return result
      } catch (error) {
        this.live()
        if (
          !isTransient(error) ||
          this.now() - first >= ACTION_MS ||
          tries >= ACTION_MS / 5000
        )
          throw error
      }
      await pause(5000, { signal: this.signal, sleep: this.options.sleep })
      this.live()
    }
  }

  private available(
    id: string,
    found: {
      id: string
      sizeGb: number
      regions?: string[]
      minDiskGb?: number
    },
  ): void {
    const row = this.row(id)!
    this.options.machines.touch(row.machine)
    this.db
      .prepare(
        "UPDATE test_snapshots SET state='available', provider_id=?, size_gb=?, min_disk_gb=?, regions=?, completed_at=? WHERE id=? AND state='creating'",
      )
      .run(
        found.id,
        found.sizeGb,
        found.minDiskGb ?? null,
        JSON.stringify(found.regions ?? [row.region]),
        this.now(),
        id,
      )
  }

  /**
   * Powers a machine on when the provider reports it off (DigitalOcean
   * refuses `power_on` on an active droplet). A power-off still running,
   * as after a restart, is waited out first, and after a completed
   * power-off the droplet is read until it reports `off` (DigitalOcean
   * reports it `active` for some seconds), for up to a minute. Each read
   * and the power-on the provider rate-limits or fails is made again
   * (`retried`); any other failure, or one past that bound, is logged.
   */
  private async powerOn(
    machine: MachineRow,
    cloud: CloudProvider,
  ): Promise<void> {
    const droplet = machine.provider_id
    if (droplet == null) return
    const read = async (): Promise<string | undefined> =>
      (await this.retried(async () => await cloud.get(droplet)))?.status
    try {
      const off = await this.settlePowerOff(droplet, cloud)
      let status = await read()
      for (
        let waited = 0;
        off && status !== 'off' && waited < OFF_SETTLE_MS;
        waited += 5000
      ) {
        await pause(5000, { signal: this.signal, sleep: this.options.sleep })
        this.live()
        status = await read()
      }
      if (status === 'off')
        await this.retried(
          async () => await cloud.powerOn!(droplet, this.signal),
        )
    } catch (error) {
      this.live()
      this.log(`Power-on of ${machine.id} failed: ${(error as Error).message}`)
    }
  }

  /**
   * Waits for the droplet's power-offs still in progress; answers whether
   * its latest power action is a completed power-off.
   */
  private async settlePowerOff(
    droplet: string,
    cloud: CloudProvider,
  ): Promise<boolean> {
    if (cloud.dropletActions == null || cloud.waitAction == null) return false
    const power = (
      await this.retried(async () => await cloud.dropletActions!(droplet))
    )
      .filter((action) => [...POWER_OFF, ...POWER_ON].includes(action.type))
      .sort((a, b) => a.startedAt - b.startedAt)
    this.live()
    for (const action of power) {
      if (action.status !== 'in-progress' || !POWER_OFF.includes(action.type))
        continue
      try {
        await cloud.waitAction(action.actionId, this.signal)
        action.status = 'completed'
      } catch (error) {
        this.live()
        if (this.signal.aborted) throw error
        action.status = 'errored'
      }
      this.live()
    }
    const latest = power.at(-1)
    return (
      latest != null &&
      POWER_OFF.includes(latest.type) &&
      latest.status === 'completed'
    )
  }

  /**
   * Ends a hold: power-on by the rule, then `resume` once SSH answers;
   * `onUnreachable` commits with an `init-failed` write.
   */
  private async bringBack(
    id: string,
    prior: TestMachineState,
    reason: string,
    onUnreachable?: () => void,
  ): Promise<ResumeOutcome> {
    this.live()
    const machine = this.options.machines.row(id)
    if (machine == null || !HELD.includes(machine.state)) return 'gone'
    const cloud =
      machine.account == null
        ? undefined
        : this.options.cloudOf(machine.account)
    if (cloud?.powerOn != null) await this.powerOn(machine, cloud)
    this.live()
    return await this.options.machines.resume(id, prior, {
      waitSsh: true,
      signal: this.signal,
      reason,
      ...(onUnreachable == null ? {} : { onUnreachable }),
    })
  }

  restoreRow(id: number): RestoreRow | undefined {
    return this.db.prepare('SELECT * FROM test_restores WHERE id=?').get(id) as
      | RestoreRow
      | undefined
  }

  /**
   * `POST /api/v2/test-machines/:id/restore`: restores a machine in place
   * from any snapshot of itself, whoever took it. Busy, the machine's
   * state, the snapshot's state and machine, the hold and the
   * `test_restores` row are one synchronous transaction; the hold's `held`
   * event follows the commit. A restore costs nothing: no budget check. It
   * answers the machine, `restoring`, with the new restore `running`; the
   * restore runs in the background.
   */
  restore(actor: Actor, id: string, input: unknown): TestMachine {
    const machines = this.options.machines
    const machine = machines.access(actor, id)
    const request = restoreRequest(input)
    this.providerFor(machine)
    const found = this.find(request.snapshot)
    if (found == null) throw new NotFound(`No snapshot ${request.snapshot}`)
    const restore = this.options.database.transaction((): number => {
      const current = machines.row(id)!
      const busy = this.busy(id)
      if (busy != null)
        throw new Conflict(`Test machine ${id} is busy: ${busy}`)
      if (current.state !== 'ready' && current.state !== 'init-failed')
        throw new Conflict(`Test machine ${id} is ${current.state}`)
      const snapshot = this.row(found.id)!
      if (snapshot.state !== 'available')
        throw new Conflict(`Snapshot ${snapshot.id} is ${snapshot.state}`)
      if (snapshot.machine !== id)
        throw new MachineRefusal(
          422,
          `Snapshot ${snapshot.id} is of test machine ${snapshot.machine}, not ${id}`,
        )
      const prior = machines.holdState(id, 'restoring')
      const now = this.now()
      const inserted = this.db
        .prepare(
          "INSERT INTO test_restores(machine,snapshot,actor,prior_state,state,started_at) VALUES(?,?,?,?,'running',?)",
        )
        .run(id, snapshot.id, actor.label, prior, now)
      // A restore is a use: the snapshot lives a TTL from now.
      this.db
        .prepare('UPDATE test_snapshots SET expires_at=? WHERE id=?')
        .run(now + this.ttlHours(snapshot) * 3_600_000, snapshot.id)
      this.options.database.audit(actor, 'testMachine.restore', id)
      return Number(inserted.lastInsertRowid)
    })
    machines.held(id)
    this.track(this.runRestore(restore))
    return machines.view(machines.row(id)!)
  }

  /**
   * Create's `fromSnapshot`, before its insert: any available snapshot,
   * whoever took it (404 for none or a deleted one, 409 for one in another
   * state); a platform the request gives must be the snapshot's (422),
   * and a region it gives one of the snapshot's (422, naming them).
   * Then the choice over the tester pools of its account in its regions,
   * with the request's minimums and flags and the disk raised to the
   * snapshot's minimum, and, for a request with an address pair, only
   * regions that have a free one (`accept`, the address pool's filter). A
   * snapshot stays in its account, so its full pools pass the request to
   * no other.
   */
  async resolveFrom(
    key: string,
    request: MachineRequest,
    accept?: OfferFilter,
  ): Promise<{ snapshot: string; choose: Choose }> {
    const found = this.find(key)
    if (found == null || found.state === 'deleted')
      throw new NotFound(`No snapshot ${key}`)
    if (found.state !== 'available')
      throw new Conflict(`Snapshot ${found.id} is ${found.state}`)
    if (
      request.os != null &&
      (request.os !== found.os ||
        (request.arch != null && request.arch !== found.arch) ||
        !parseRange(request.version ?? '*').holds(found.version))
    )
      throw new MachineRefusal(
        422,
        `Snapshot ${found.id} is ${found.os} ${found.version} ${found.arch}, which does not satisfy ${request.os}@${request.version ?? '*'}${request.arch == null ? '' : ` on ${request.arch}`}`,
      )
    const regions = regionsOf(found)
    if (request.region != null && !regions.includes(request.region))
      throw new MachineRefusal(
        422,
        `Snapshot ${found.id} is in ${regions.join(', ')}, not ${request.region}; copy it there with mason snapshot transfer`,
      )
    const account = found.account
    const provider = this.options.providers
      .list()
      .find(
        (entry) =>
          entry.name === found.provider && (entry.account ?? null) === account,
      )
    if (provider == null) {
      if (account == null || this.options.cloudOf(account) == null)
        throw new Conflict(
          `Snapshot ${found.id}'s cloud account ${account ?? '-'} has no key`,
        )
      throw new Conflict(
        `Snapshot ${found.id}'s cloud account ${account} has no tester pool`,
      )
    }
    const pools = this.options.providers.poolsOf(provider.account)
    let catalog: PlatformCatalog
    try {
      catalog = await provider.platforms(pools)
    } catch (error) {
      const failed: ProviderFailure[] = [
        {
          provider: provider.name,
          ...(provider.account == null ? {} : { account: provider.account }),
          kind: error instanceof ProviderError ? error.kind : 'other',
          reason: error instanceof Error ? error.message : String(error),
        },
      ]
      throw new MachineRefusal(502, noneAnswered(failed), failed)
    }
    const offers = snapshotOffers(catalog, {
      os: found.os,
      version: found.version,
      arch: found.arch,
      regions,
      image: found.provider_id!,
    })
    if (offers.length === 0) {
      const macos = found.os === 'macos'
      // A VM host is one region, which its pools do not name.
      const there = pools.filter(
        (pool) => hostOf(pool.account) != null || regions.includes(pool.region),
      )
      throw new MachineRefusal(
        422,
        pools.length === 0
          ? `No region of snapshot ${found.id} is offered now`
          : there.length === 0
            ? `No tester pool of ${account} is in a region of snapshot ${found.id}: ${regions.join(', ')}`
            : there.every((pool) => pool.macos !== macos)
              ? `No tester pool of ${account} in ${regions.join(', ')} makes ${macos ? 'macOS' : 'Linux'} machines, as snapshot ${found.id} needs`
              : `No tester pool of ${account} in ${regions.join(', ')} has a size that can make snapshot ${found.id} now`,
      )
    }
    const minDiskGb = Math.max(request.minDiskGb ?? 0, found.min_disk_gb ?? 0)
    return {
      snapshot: found.id,
      choose: chooser(
        {
          os: found.os,
          version: found.version,
          arch: found.arch,
          ...(request.lts == null ? {} : { lts: request.lts }),
          ...(request.region == null ? {} : { region: request.region }),
          ...(request.cpuClass == null ? {} : { cpuClass: request.cpuClass }),
          ...(request.minCores == null ? {} : { minCores: request.minCores }),
          ...(request.minMemoryGb == null
            ? {}
            : { minMemoryGb: request.minMemoryGb }),
          ...(minDiskGb === 0 ? {} : { minDiskGb }),
          ...Object.fromEntries(
            CAPABILITIES.flatMap((flag) =>
              request[flag] == null ? [] : [[flag, request[flag]]],
            ),
          ),
        },
        {
          answered: [{ provider, catalog: { offers, skipped: 0 } }],
          failed: [],
          pools: pools.map((pool) => pool.name),
        },
        this.options.setting()?.regions ?? [],
        accept,
      ),
    }
  }

  /** The cloud provider that copies a snapshot: its account's, while it has a key. */
  private transferCloud(row: SnapshotRow): CloudProvider {
    const cloud =
      row.account == null ? undefined : this.options.cloudOf(row.account)
    if (cloud == null)
      throw new Conflict(
        `Snapshot ${row.id}'s cloud account ${row.account ?? '-'} has no key`,
      )
    if (
      cloud.startTransfer == null ||
      cloud.waitAction == null ||
      cloud.catalog == null
    )
      throw new Conflict(`Snapshot ${row.id}'s provider copies no snapshots`)
    return cloud
  }

  /** Refuses a copy of a snapshot that is not available, is in the region already, or is being copied. */
  private transferable(row: SnapshotRow, region: string): void {
    if (row.state === 'deleted') throw new NotFound(`No snapshot ${row.id}`)
    if (row.state !== 'available')
      throw new Conflict(`Snapshot ${row.id} is ${row.state}`)
    if (regionsOf(row).includes(region))
      throw new Conflict(`Snapshot ${row.id} is already in ${region}`)
    const copying = this.copying(row.id)
    if (copying != null)
      throw new Conflict(`Snapshot ${row.id} is being copied to ${copying}`)
  }

  /**
   * `POST /api/v2/snapshots/:id/regions` `{region}`: copies an available
   * snapshot to another region of its account. The budget is checked
   * first ($0 reserves nothing); then the snapshot (404 none or deleted,
   * 409 not available, already in the region or being copied), its
   * account's key, and the account's catalog (422 for a region it does
   * not list, 502 when it cannot be read). After the last `await`, one synchronous transaction
   * checks the snapshot again, writes the `running` row, renews the
   * expiry (a copy is a use) and audits `testSnapshot.transfer`. The copy
   * runs in the background; the answer is the snapshot (202).
   */
  async transfer(
    actor: Actor,
    key: string,
    input: unknown,
  ): Promise<TestSnapshot> {
    const request = transferRequest(input)
    await this.options.spend.checkBudget(
      this.options.budget(),
      'testSnapshots',
      0,
    )
    const found = this.find(key)
    if (found == null) throw new NotFound(`No snapshot ${key}`)
    this.transferable(found, request.region)
    const cloud = this.transferCloud(found)
    let regions: string[]
    try {
      regions = (await cloud.catalog!()).regions.map((region) => region.slug)
    } catch (error) {
      throw new MachineRefusal(
        502,
        `Cloud account ${found.account ?? '-'} did not answer: ${(error as Error).message}`,
      )
    }
    if (!regions.includes(request.region))
      throw new MachineRefusal(
        422,
        `${found.account ?? '-'} has no region ${request.region}`,
      )
    const transfer = this.options.database.transaction((): number => {
      const row = this.row(found.id)!
      this.transferable(row, request.region)
      const now = this.now()
      const inserted = this.db
        .prepare(
          "INSERT INTO test_snapshot_transfers(snapshot,region,actor,state,started_at) VALUES(?,?,?,'running',?)",
        )
        .run(row.id, request.region, actor.label, now)
      // A copy is a use: the snapshot lives a TTL from now.
      this.db
        .prepare('UPDATE test_snapshots SET expires_at=? WHERE id=?')
        .run(now + this.ttlHours(row) * 3_600_000, row.id)
      this.options.database.audit(actor, 'testSnapshot.transfer', row.id)
      return Number(inserted.lastInsertRowid)
    })
    this.track(this.runTransfer(transfer))
    return this.view(this.row(found.id)!)
  }

  /** Copies a snapshot: the action, its id saved at once, then the wait and the regions. */
  private async runTransfer(id: number): Promise<void> {
    const transfer = this.transferRow(id)!
    const snapshot = this.row(transfer.snapshot)!
    try {
      try {
        const cloud = this.transferCloud(snapshot)
        const action = await cloud.startTransfer!(
          snapshot.provider_id!,
          transfer.region,
        )
        // Saved even while the master stops, so the next start resumes it.
        this.db
          .prepare('UPDATE test_snapshot_transfers SET action_id=? WHERE id=?')
          .run(action.actionId, id)
        this.live()
        await this.finishTransfer(id, cloud, action.actionId)
      } catch (error) {
        this.live()
        this.failTransfer(id, (error as Error).message)
      }
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /**
   * Waits for a copy's action, up to `TRANSFER_MS` from its start, then
   * stores the snapshot's regions from the provider's listing (asked again
   * while it is rate-limited or failing), with the copy's region, and ends
   * the copy `done` in the same write. A wait that runs out is done all the
   * same when the provider's listing already has the snapshot in the region.
   */
  private async finishTransfer(
    id: number,
    cloud: CloudProvider,
    actionId: string,
  ): Promise<void> {
    try {
      await cloud.waitAction!(actionId, this.signal, TRANSFER_MS)
    } catch (error) {
      this.live()
      if (!(error instanceof ProviderError && error.kind === 'unavailable'))
        throw error
      const transfer = this.transferRow(id)!
      const snapshot = this.row(transfer.snapshot)!
      const listed = await this.listed(cloud, snapshot.provider_name)
      if (listed?.regions?.includes(transfer.region) !== true) throw error
    }
    this.live()
    const transfer = this.transferRow(id)!
    const row = this.row(transfer.snapshot)!
    const found = await this.listed(cloud, row.provider_name)
    if (found == null)
      throw new ProviderError(
        `Snapshot ${row.provider_name} is missing after its copy to ${transfer.region} completed`,
        'other',
      )
    const before = found.regions ?? regionsOf(row)
    const regions = before.includes(transfer.region)
      ? before
      : [...before, transfer.region]
    this.options.database.transaction((): void => {
      this.db
        .prepare('UPDATE test_snapshots SET regions=? WHERE id=?')
        .run(JSON.stringify(regions), row.id)
      this.db
        .prepare(
          "UPDATE test_snapshot_transfers SET state='done', ended_at=? WHERE id=? AND state='running'",
        )
        .run(this.now(), id)
    })
  }

  /** A copy that is still `running` fails with a reason. */
  private failTransfer(id: number, reason: string): void {
    this.live()
    this.db
      .prepare(
        "UPDATE test_snapshot_transfers SET state='failed', reason=?, ended_at=? WHERE id=? AND state='running'",
      )
      .run(reason, this.now(), id)
  }

  /**
   * Finishes a copy a restart left `running`: one with its action waits
   * for it as the master would have (once its account has a key again,
   * when it has none); one without fails, as nothing lists an image's
   * actions to adopt.
   */
  private async resumeTransfer(row: TransferRow): Promise<void> {
    try {
      const snapshot = this.row(row.snapshot)!
      const cloud =
        snapshot.account == null
          ? undefined
          : this.options.cloudOf(snapshot.account)
      if (cloud?.waitAction == null) {
        const reason = `The copy of ${row.snapshot} to ${row.region} cannot be resumed: cloud account ${snapshot.account ?? '-'} has no key`
        this.log(reason)
        // A sent action copies the image all the same: the copy stays
        // `running` (holding the snapshot from delete and the reaper) until
        // the account's key is back and the reaper's `transfer` source
        // resumes it.
        if (row.action_id != null) this.stranded.add(row.id)
        else this.failTransfer(row.id, reason)
        return
      }
      if (row.action_id == null) {
        this.log(
          `No action to resume for the copy of ${row.snapshot} to ${row.region}`,
        )
        this.failTransfer(
          row.id,
          'The master restarted before the action was sent',
        )
        return
      }
      this.log(
        `Resuming the copy of ${row.snapshot} to ${row.region} (action ${row.action_id})`,
      )
      try {
        await this.finishTransfer(row.id, cloud, row.action_id)
      } catch (error) {
        this.live()
        this.failTransfer(row.id, (error as Error).message)
      }
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /**
   * In create's insert transaction, after its last `await`: the snapshot
   * re-read (409 when it is no longer available, 404 once deleted), its
   * expiry set to now plus its TTL (a create from it is a use), and the
   * `testSnapshot.use` audit row.
   */
  use(actor: Actor, id: string): void {
    const row = this.row(id)
    if (row == null || row.state === 'deleted')
      throw new NotFound(`No snapshot ${id}`)
    if (row.state !== 'available')
      throw new Conflict(`Snapshot ${id} is ${row.state}`)
    this.db
      .prepare('UPDATE test_snapshots SET expires_at=? WHERE id=?')
      .run(this.now() + this.ttlHours(row) * 3_600_000, id)
    this.options.database.audit(actor, 'testSnapshot.use', id)
  }

  /** A restore that is still `running` fails with a reason. */
  private failRestore(id: number, reason: string): void {
    this.live()
    this.failedRestore(id, reason)
  }

  /** `failRestore`'s write alone, for `resume`'s transaction. */
  private failedRestore(id: number, reason: string): void {
    this.db
      .prepare(
        "UPDATE test_restores SET state='failed', reason=?, ended_at=? WHERE id=? AND state='running'",
      )
      .run(reason, this.now(), id)
  }

  /** Why a restore's action failed: its machine gone, or the provider's sentence. */
  private restoreFailure(machine: string, error: unknown): string {
    const row = this.options.machines.row(machine)
    if (
      row == null ||
      row.state !== 'restoring' ||
      (error instanceof ProviderError && error.kind === 'missing')
    )
      return DESTROYED_DURING_RESTORE
    return (error as Error).message
  }

  /** Restores a machine: the action, its id saved at once, then the machine back. */
  private async runRestore(id: number): Promise<void> {
    const restore = this.restoreRow(id)!
    const snapshot = this.row(restore.snapshot)!
    const machine = this.options.machines.row(restore.machine)!
    try {
      try {
        const cloud = this.providerFor(machine)
        // A VM host's machine keeps the public address it leased.
        const wan = this.options.machines.wanOf(machine.id)
        const action = await cloud.startRestore!(
          machine.provider_id!,
          snapshot.provider_id!,
          wan == null ? {} : { wan },
        )
        // Saved even while the master stops, so the next start resumes it.
        this.db
          .prepare('UPDATE test_restores SET action_id=? WHERE id=?')
          .run(action.actionId, id)
        this.live()
        await cloud.waitAction!(action.actionId, this.signal)
        this.live()
      } catch (error) {
        this.live()
        this.failRestore(id, this.restoreFailure(restore.machine, error))
      }
      await this.endRestore(id)
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /**
   * Ends a restore once its action has: the machine powered on if off and
   * resumed once SSH answers, then the row by `resume`'s outcome. `done`
   * only when the machine answered and is back in its prior state; a row
   * already `failed` keeps its reason. An unreachable machine's
   * `init-failed` and the row's `failed` commit together, so a row left
   * `running` never belongs to an unreachable outcome.
   */
  private async endRestore(id: number): Promise<void> {
    const restore = this.restoreRow(id)!
    const unreachable = unreachableAfter(restore.snapshot)
    const outcome = await this.bringBack(
      restore.machine,
      restore.prior_state,
      unreachable,
      () => this.failedRestore(id, unreachable),
    )
    this.live()
    if (outcome === 'resumed') this.doneRestore(id)
    else if (outcome === 'unreachable') this.failRestore(id, unreachable)
    else if (outcome === 'gone') this.failRestore(id, DESTROYED_DURING_RESTORE)
  }

  /** A restore that is still `running` is `done`. */
  private doneRestore(id: number): void {
    this.db
      .prepare(
        "UPDATE test_restores SET state='done', ended_at=? WHERE id=? AND state='running'",
      )
      .run(this.now(), id)
  }

  /**
   * A `running` restore whose machine had left the hold before the master
   * restarted: `endRestore` had brought it back, or it was destroyed. An
   * unreachable outcome fails the row in the machine's own write, so a row
   * still `running` was resumed: `done` when its machine is back in its
   * prior state (whatever `reason` an earlier restore left), failed when
   * it was destroyed (or is gone), and failed as unreachable otherwise.
   */
  private settleRestore(
    row: RestoreRow,
    machine: MachineRow | undefined,
  ): void {
    if (
      machine == null ||
      machine.state === 'destroying' ||
      machine.state === 'destroyed'
    )
      this.failRestore(row.id, DESTROYED_DURING_RESTORE)
    else if (machine.state === row.prior_state) this.doneRestore(row.id)
    else this.failRestore(row.id, unreachableAfter(row.snapshot))
  }

  /**
   * `DELETE /api/v2/snapshots/:id`: any snapshot but one being taken, in
   * use or being copied to another region. The check and the write of `deleting` are one synchronous
   * transaction; a failed snapshot with no provider id is `deleted` at once.
   */
  delete(actor: Actor, key: string): TestSnapshot {
    const found = this.find(key)
    if (found == null) throw new NotFound(`No snapshot ${key}`)
    const id = found.id
    const start = this.options.database.transaction((): boolean => {
      const row = this.row(id)!
      if (row.state === 'creating')
        throw new Conflict(`Snapshot ${id} is creating`)
      if (row.state === 'deleted') return false
      if (row.state === 'deleting') {
        // A delete the provider refused is tried again.
        if (this.deletes.has(id)) return false
        this.options.database.audit(actor, 'testSnapshot.delete', id)
        return true
      }
      const user = this.user(id)
      if (user != null)
        throw new Conflict(`Snapshot ${id} is in use by ${user}`)
      const copying = this.copying(id)
      if (copying != null)
        throw new Conflict(`Snapshot ${id} is being copied to ${copying}`)
      this.options.database.audit(actor, 'testSnapshot.delete', id)
      if (row.provider_id == null) {
        this.db
          .prepare(
            "UPDATE test_snapshots SET state='deleted', deleted_via='request', deleted_at=? WHERE id=?",
          )
          .run(this.now(), id)
        return false
      }
      this.db
        .prepare(
          "UPDATE test_snapshots SET state='deleting', deleted_via='request' WHERE id=?",
        )
        .run(id)
      return true
    })
    if (start) this.startDelete(id)
    return this.view(this.row(id)!)
  }

  /** The machine using a snapshot: one restoring from it, or one being made from it. */
  private user(id: string): string | undefined {
    return (
      (
        this.db
          .prepare(
            "SELECT machine FROM test_restores WHERE snapshot=? AND state='running' LIMIT 1",
          )
          .get(id) as { machine: string } | undefined
      )?.machine ??
      (
        this.db
          .prepare(
            "SELECT id AS machine FROM test_machines WHERE from_snapshot=? AND state='creating' LIMIT 1",
          )
          .get(id) as { machine: string } | undefined
      )?.machine
    )
  }

  /** Deletes a `deleting` snapshot at the provider; a failure is counted and left for a retry. */
  private startDelete(id: string): Promise<void> {
    const running = this.track(this.deleteNow(id))
    this.deletes.set(id, running)
    void running.finally(() => {
      if (this.deletes.get(id) === running) this.deletes.delete(id)
    })
    return running
  }

  private async deleteNow(id: string): Promise<void> {
    const row = this.row(id)!
    try {
      const cloud =
        row.account == null ? undefined : this.options.cloudOf(row.account)
      if (cloud == null)
        throw new Error(`cloud account ${row.account ?? '-'} has no key`)
      await cloud.deleteSnapshot(row.provider_id!)
      this.live()
      this.db
        .prepare(
          "UPDATE test_snapshots SET state='deleted', deleted_at=? WHERE id=? AND state='deleting'",
        )
        .run(this.now(), id)
    } catch (error) {
      if (error instanceof Stopped || this.stopped) return
      this.db
        .prepare(
          'UPDATE test_snapshots SET delete_attempts=delete_attempts+1 WHERE id=?',
        )
        .run(id)
      this.log(
        `Snapshot ${id} could not be deleted: ${(error as Error).message}`,
      )
    }
  }

  /**
   * The reaper's sources, registered after the machines': `retry` (a
   * `deleting` snapshot no delete is running for), `ttl` (an `available`
   * snapshot past its expiry, not in use and not being copied; each use
   * renews the expiry,
   * so this ends only snapshots nobody used for their TTL) and `orphan`
   * (this master's provider snapshots, in the accounts the rows name, with
   * no `creating`, `available` or `deleting` row, once two listings a tick
   * apart both show them) and `transfer` (a copy a restart left `running`
   * while its account had no key, resumed once the key is back).
   * Snapshots have no owner, so there is no owner pass.
   */
  reapSources(): Array<ReapSource<never>> {
    const retry: ReapSource<string> = {
      kind: 'testSnapshots retry',
      due: (): string[] =>
        (
          this.db
            .prepare("SELECT id FROM test_snapshots WHERE state='deleting'")
            .all() as Array<{ id: string }>
        )
          .map((row) => row.id)
          .filter((id) => !this.deletes.has(id)),
      reap: async (id): Promise<void> => {
        await this.startDelete(id)
        const row = this.row(id)!
        if (
          row.state === 'deleting' &&
          row.delete_attempts >= DELETE_ATTEMPTS_LOGGED
        )
          this.log(
            `Snapshot ${id} (${row.provider_name}) is still not deleted after ${row.delete_attempts} attempts; delete it at the provider by hand`,
          )
      },
    }
    const ttl: ReapSource<string> = {
      kind: 'testSnapshots ttl',
      due: (now): string[] =>
        (
          this.db
            .prepare(
              `SELECT id FROM test_snapshots s WHERE state='available' AND expires_at<=?
               AND NOT EXISTS (SELECT 1 FROM test_snapshot_transfers t WHERE t.snapshot=s.id AND t.state='running')`,
            )
            .all(now) as Array<{ id: string }>
        )
          .map((row) => row.id)
          .filter((id) => this.user(id) == null),
      reap: async (id): Promise<void> => {
        // Checked again and written `deleting` in one transaction, so a use
        // that renewed the expiry or took the snapshot meanwhile wins.
        const due = this.options.database.transaction((): boolean => {
          const row = this.row(id)
          if (
            row?.state !== 'available' ||
            row.expires_at > this.now() ||
            this.user(id) != null ||
            this.copying(id) != null
          )
            return false
          this.db
            .prepare(
              "UPDATE test_snapshots SET state='deleting', deleted_via='ttl' WHERE id=?",
            )
            .run(id)
          this.options.database.audit(
            masterActor('reaper ttl'),
            'testSnapshot.delete',
            id,
          )
          return true
        })
        if (due) await this.startDelete(id)
      },
    }
    const orphan: ReapSource<{
      account: string
      cloud: CloudProvider
      id: string
      name: string
    }> = {
      kind: 'testSnapshots orphan',
      due: async () => {
        const accounts = (
          this.db
            .prepare(
              'SELECT DISTINCT account FROM test_snapshots WHERE account IS NOT NULL ORDER BY account',
            )
            .all() as Array<{ account: string }>
        ).map((row) => row.account)
        const prefix = `mason-tm-${this.options.masterId}-`
        const found = new Map<
          string,
          { account: string; cloud: CloudProvider; id: string; name: string }
        >()
        // An account that does not answer (a VM host that is away) keeps
        // what its last listing found, so the others are still reaped.
        // When none answers, the reaper logs why.
        const unlisted = new Set<string>()
        let listed = 0
        let failure: unknown
        for (const account of accounts) {
          const cloud = this.options.cloudOf(account)
          if (cloud == null) continue
          let snapshots
          try {
            snapshots = await cloud.snapshots()
          } catch (error) {
            failure ??= error
            unlisted.add(account)
            continue
          }
          listed++
          for (const snapshot of snapshots) {
            if (!snapshot.name.startsWith(prefix)) continue
            // A creating row, even one a restart left open, keeps its name.
            const kept = this.db
              .prepare(
                "SELECT 1 FROM test_snapshots WHERE provider_name=? AND state IN ('creating','available','deleting')",
              )
              .get(snapshot.name)
            if (kept != null) continue
            found.set(`${account} ${snapshot.id}`, {
              account,
              cloud,
              id: snapshot.id,
              name: snapshot.name,
            })
          }
        }
        if (listed === 0 && failure != null) throw failure
        const due = [...found.entries()]
          .filter(([key]) => this.previousOrphans.has(key))
          .map(([, item]) => item)
        this.previousOrphans = new Set([
          ...[...this.previousOrphans].filter((key) =>
            unlisted.has(key.slice(0, key.lastIndexOf(' '))),
          ),
          ...found.keys(),
        ])
        return due
      },
      reap: async (item): Promise<void> => {
        await item.cloud.deleteSnapshot(item.id)
        this.options.database.audit(
          masterActor('reaper orphan'),
          'testSnapshot.delete',
          item.name,
        )
        this.log(
          `Deleted orphan snapshot ${item.name} (${hostOf(item.account) == null ? 'digitalocean' : 'VM host'} ${item.account} ${item.id})`,
        )
      },
    }
    const transfer: ReapSource<TransferRow> = {
      kind: 'testSnapshots transfer',
      due: (): TransferRow[] =>
        [...this.stranded]
          .map((id) => this.transferRow(id))
          .filter((row): row is TransferRow => {
            if (row?.state !== 'running') return false
            const account = this.row(row.snapshot)?.account
            return (
              account != null &&
              this.options.cloudOf(account)?.waitAction != null
            )
          }),
      reap: async (row): Promise<void> => {
        // The wait runs on in the background: a copy can take hours.
        if (this.stranded.delete(row.id))
          void this.track(this.resumeTransfer(row))
      },
    }
    return [retry, ttl, orphan, transfer] as unknown as Array<ReapSource<never>>
  }

  /**
   * Snapshot storage, billed to the Mason instance as a whole: one row per
   * snapshot alive in the span, from `completed_at` (when it has a size)
   * to `deleted_at`, at its size × `SNAPSHOT_GB_MONTH` × its share of the
   * month's hours; and one row per done copy to another region, item
   * `<id>@<region>`, priced the same from the copy's `ended_at`. With
   * `callers` each is its taker's, with its source machine's labels and
   * project; without, it is the instance's.
   */
  spendSource(): SpendSource {
    return {
      kind: 'testSnapshots',
      // So the pools' pass reads the budget with no pool while snapshots
      // are stored this month (landed P10 asks each source, not a hook).
      spends: (start): boolean => this.storedSince(start),
      rows: (start, end, { callers = false } = {}): Promise<ChargedRow[]> => {
        const monthHours = (monthEnd(start) - monthStart(start)) / 3_600_000
        // Machine rows are never deleted, and each is found by its id.
        const select = (sql: string): string =>
          callers
            ? `SELECT c.*,m.labels,m.project FROM (${sql}) c LEFT JOIN test_machines m ON m.id=c.machine`
            : sql
        return Promise.resolve(
          (
            this.db
              .prepare(
                select(
                  `SELECT id,provider,account,size_gb,completed_at,deleted_at${callers ? ',creator,machine' : ''} FROM test_snapshots WHERE completed_at IS NOT NULL AND size_gb IS NOT NULL AND completed_at<? AND (deleted_at IS NULL OR deleted_at>?) AND ${BILLED}`,
                ),
              )
              .all(end, start) as Array<{
              id: string
              provider: string
              account: string | null
              size_gb: number
              completed_at: number
              deleted_at: number | null
              creator?: string
              labels?: string | null
              project?: string | null
            }>
          )
            .map((row) => ({ ...row, item: row.id, from: row.completed_at }))
            .concat(
              (
                this.db
                  .prepare(
                    select(
                      `SELECT s.id, s.provider, s.account, t.region, s.size_gb, t.ended_at, s.deleted_at${callers ? ', s.creator, s.machine' : ''}
                     FROM test_snapshot_transfers t JOIN test_snapshots s ON s.id=t.snapshot
                     WHERE t.state='done' AND t.ended_at IS NOT NULL AND s.size_gb IS NOT NULL
                       AND t.ended_at<? AND (s.deleted_at IS NULL OR s.deleted_at>?)
                     ORDER BY t.id`,
                    ),
                  )
                  .all(end, start) as Array<{
                  id: string
                  provider: string
                  account: string | null
                  region: string
                  size_gb: number
                  ended_at: number
                  deleted_at: number | null
                  creator?: string
                  labels?: string | null
                  project?: string | null
                }>
              ).map((row) => ({
                ...row,
                completed_at: row.ended_at,
                item: `${row.id}@${row.region}`,
                from: row.ended_at,
              })),
            )
            .map((row) => {
              const hours = hoursWithin(
                row.from,
                row.deleted_at ?? end,
                start,
                end,
              )
              return {
                kind: 'testSnapshots',
                owner: row.creator ?? 'instance',
                ...(row.labels == null
                  ? {}
                  : { labels: JSON.parse(row.labels) as string[] }),
                ...(row.project == null ? {} : { project: row.project }),
                hours,
                dollars: (row.size_gb * SNAPSHOT_GB_MONTH * hours) / monthHours,
                item: row.item,
                account: row.account ?? row.provider,
                category: 'testMachines',
              }
            }),
        )
      },
    }
  }

  /**
   * Whether a snapshot was stored, with a size, after `since`: the rows
   * `spendSource().rows` bills, as its `spends` answers it.
   */
  storedSince(since: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM test_snapshots WHERE completed_at IS NOT NULL AND size_gb IS NOT NULL AND (deleted_at IS NULL OR deleted_at>?) AND ${BILLED} LIMIT 1`,
        )
        .get(since) != null
    )
  }

  /**
   * At master start, in the background: each snapshot still `creating`
   * and each restore still `running` resumes its action (saved, or adopted
   * from the machine's action list), each copy still `running` resumes its
   * saved action (or fails without one), and a machine held with no open
   * row is resumed.
   */
  recover(): Promise<void> {
    return this.track(this.recovering())
  }

  private async recovering(): Promise<void> {
    // Read before the resumes start: a resume that ends its row at once
    // (no key for the account) brings its own machine back.
    const held = (
      this.db
        .prepare(
          "SELECT * FROM test_machines WHERE state IN ('snapshotting','restoring')",
        )
        .all() as unknown as MachineRow[]
    ).filter((machine) => this.busy(machine.id) == null)
    const open = this.db
      .prepare("SELECT * FROM test_snapshots WHERE state='creating'")
      .all() as unknown as SnapshotRow[]
    for (const row of open) void this.track(this.resumeSnapshot(row))
    const restores = this.db
      .prepare("SELECT * FROM test_restores WHERE state='running'")
      .all() as unknown as RestoreRow[]
    for (const row of restores) void this.track(this.resumeRestore(row))
    const transfers = this.db
      .prepare("SELECT * FROM test_snapshot_transfers WHERE state='running'")
      .all() as unknown as TransferRow[]
    for (const row of transfers) void this.track(this.resumeTransfer(row))
    for (const machine of held) {
      const latest = this.db
        .prepare(
          `SELECT id, prior_state, at, kind FROM (
             SELECT id, prior_state, created_at AS at, 'snapshot' AS kind FROM test_snapshots WHERE machine=? AND prior_state IS NOT NULL
             UNION ALL
             SELECT snapshot AS id, prior_state, started_at AS at, 'restore' AS kind FROM test_restores WHERE machine=?
           ) ORDER BY at DESC LIMIT 1`,
        )
        .get(machine.id, machine.id) as
        | { id: string; prior_state: TestMachineState; kind: string }
        | undefined
      const prior = latest?.prior_state ?? 'ready'
      const reason =
        latest?.kind === 'restore'
          ? unreachableAfter(latest.id)
          : `The stop snapshot ${latest?.id ?? ''} left the machine unreachable`
      void this.track(
        this.bringBack(machine.id, prior, reason).then(
          () => undefined,
          (error: unknown) => {
            if (!(error instanceof Stopped)) throw error
          },
        ),
      )
    }
  }

  /**
   * The action of a row the master did not save: the earliest unclaimed
   * action of its type on the droplet that started at or after the row
   * (floored to the second, less 60 s for clock skew). The droplet's list
   * is asked again while the provider rate-limits or fails it (`retried`).
   */
  private async adopt(
    type: 'snapshot' | 'restore',
    since: number,
    cloud: CloudProvider,
    droplet: string,
  ): Promise<string | undefined> {
    // A VM host lists no actions: a row it did not save has none to resume.
    if (cloud.dropletActions == null) return undefined
    const floor = Math.floor(since / 1000) * 1000 - 60_000
    const claimed = new Set(
      (
        this.db
          .prepare(
            'SELECT action_id FROM test_snapshots WHERE action_id IS NOT NULL UNION SELECT action_id FROM test_restores WHERE action_id IS NOT NULL',
          )
          .all() as Array<{ action_id: string }>
      ).map((entry) => entry.action_id),
    )
    const actions = (
      await this.retried(async () => await cloud.dropletActions!(droplet))
    )
      .filter(
        (action) =>
          action.type === type &&
          action.startedAt >= floor &&
          !claimed.has(action.actionId),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
    return actions[0]?.actionId
  }

  /** Finishes a snapshot a restart left `creating`, as the master would have. */
  private async resumeSnapshot(row: SnapshotRow): Promise<void> {
    const machine = this.options.machines.row(row.machine)
    const cloud =
      row.account == null ? undefined : this.options.cloudOf(row.account)
    try {
      if (cloud?.waitAction == null) {
        // Nothing can finish the action: the row fails, and a stop
        // snapshot's machine leaves the hold (no power-on without a key).
        const reason = `Snapshot ${row.id} cannot be resumed: cloud account ${row.account ?? '-'} has no key`
        this.log(reason)
        this.fail(row.id, reason)
        if (row.mode === 'stop' && row.prior_state != null)
          await this.bringBack(
            row.machine,
            row.prior_state,
            `The stop snapshot ${row.id} left the machine unreachable`,
          )
        return
      }
      let actionId = row.action_id
      let adopted = false
      let settled = false
      if (actionId == null) {
        try {
          if (machine?.provider_id == null)
            throw new ProviderError('no droplet', 'missing')
          actionId =
            (await this.adopt(
              'snapshot',
              row.created_at,
              cloud,
              machine.provider_id,
            )) ?? null
          this.live()
        } catch (error) {
          this.live()
          // Settled here, and a stop snapshot's machine still leaves the
          // hold below.
          settled = true
          if (error instanceof ProviderError && error.kind === 'missing')
            // The droplet is gone: the snapshot is whatever the provider lists.
            try {
              const found = await this.listed(cloud, row.provider_name)
              if (found != null) this.available(row.id, found)
              else
                this.fail(
                  row.id,
                  'The machine was destroyed before the snapshot finished',
                )
            } catch (error) {
              this.live()
              this.unresumable(row.id, error)
            }
          else this.unresumable(row.id, error)
        }
        if (actionId != null) {
          adopted = true
          this.db
            .prepare('UPDATE test_snapshots SET action_id=? WHERE id=?')
            .run(actionId, row.id)
        }
      }
      if (settled) {
        // Settled above.
      } else if (actionId == null) {
        this.log(`No action to resume for snapshot ${row.id}`)
        this.fail(row.id, 'The master restarted before the action was sent')
      } else {
        this.log(
          `Resuming snapshot ${row.id} (${adopted ? 'adopted action' : 'action'} ${actionId})`,
        )
        try {
          await this.finish(row.id, cloud, actionId)
        } catch (error) {
          this.live()
          this.fail(row.id, (error as Error).message)
        }
      }
      const current = this.row(row.id)!
      if (current.mode === 'stop' && current.prior_state != null)
        await this.bringBack(
          row.machine,
          current.prior_state,
          `The stop snapshot ${row.id} left the machine unreachable`,
        )
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /** Fails a snapshot whose resume the provider refused, with the log line. */
  private unresumable(id: string, error: unknown): void {
    const reason = `Snapshot ${id} cannot be resumed: ${(error as Error).message}`
    this.log(reason)
    this.fail(id, reason)
  }

  /** Finishes a restore a restart left `running`, as the master would have. */
  private async resumeRestore(row: RestoreRow): Promise<void> {
    const machine = this.options.machines.row(row.machine)
    try {
      if (machine == null || !HELD.includes(machine.state)) {
        this.settleRestore(row, machine)
        return
      }
      const cloud =
        machine.account == null
          ? undefined
          : this.options.cloudOf(machine.account)
      if (cloud?.waitAction == null) {
        // Nothing can finish the action: the row fails, and the machine
        // leaves the hold (no power-on without a key).
        const reason = `The restore of ${row.machine} cannot be resumed: cloud account ${machine.account ?? '-'} has no key`
        this.log(reason)
        this.failRestore(row.id, reason)
        await this.endRestore(row.id)
        return
      }
      let actionId = row.action_id
      let adopted = false
      if (actionId == null) {
        try {
          actionId =
            (await this.adopt(
              'restore',
              row.started_at,
              cloud,
              machine.provider_id!,
            )) ?? null
          this.live()
        } catch (error) {
          this.live()
          // The row fails (the droplet gone, or its list refused), and the
          // machine leaves the hold (a gone one unreachable, so P10's passes
          // can end it).
          if (error instanceof ProviderError && error.kind === 'missing')
            this.failRestore(row.id, DESTROYED_DURING_RESTORE)
          else {
            const reason = `The restore of ${row.machine} cannot be resumed: ${(error as Error).message}`
            this.log(reason)
            this.failRestore(row.id, reason)
          }
          await this.endRestore(row.id)
          return
        }
        if (actionId != null) {
          adopted = true
          this.db
            .prepare('UPDATE test_restores SET action_id=? WHERE id=?')
            .run(actionId, row.id)
        }
      }
      if (actionId == null) {
        this.log(`No action to resume for the restore of ${row.machine}`)
        this.failRestore(
          row.id,
          'The master restarted before the action was sent',
        )
      } else {
        this.log(
          `Resuming restore of ${row.machine} from ${row.snapshot} (${adopted ? 'adopted action' : 'action'} ${actionId})`,
        )
        try {
          await cloud.waitAction(actionId, this.signal)
          this.live()
        } catch (error) {
          this.live()
          this.failRestore(row.id, this.restoreFailure(row.machine, error))
        }
      }
      await this.endRestore(row.id)
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
  }

  /**
   * Ends the background work without deciding it: every wait is aborted,
   * and a task that sees the stop writes nothing more, so the next start's
   * `recover()` finishes it as after a crash.
   */
  async stop(): Promise<void> {
    this.stopped = true
    this.controller.abort(new Stopped('The master is stopping'))
    while (this.tasks.size > 0) await Promise.all([...this.tasks])
  }
}
