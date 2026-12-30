import type { DatabaseSync } from 'node:sqlite'
import {
  DEVICE_FARM_BOUNDS,
  type DeviceFarmChange,
  type DeviceFarmEngineView,
  type DeviceFarmLimits,
  type DeviceFarmMonthView,
  type DeviceFarmSetting,
  type DeviceFarmView,
} from '../../shared/api/settings.js'
import type { CloudBudget } from '../../shared/api/admin.js'
import type { DeviceFarmCatalog } from '../../shared/api/cloud.js'
import { allow } from '../permissions.js'
import type { Actor } from '../roles.js'
import type { CloudAccount } from './accounts.js'
import type { EngineEvent } from '../../node/engine.js'
import {
  monthEnd,
  monthStart,
  type ChargedRow,
  type SpendSource,
} from '../machines/spend.js'

/**
 * AWS Device Farm on the master: the `cloud.deviceFarm` setting (the `aws`
 * account that serves it and each account's limits), the push of that
 * account's credentials and limits to the master's own engine over its
 * admin socket, the ledger of the sessions the engine starts, and their
 * spend in the one monthly cloud budget.
 */

export type { DeviceFarmLimits, DeviceFarmSetting, DeviceFarmChange }

/** The limits of an `aws` account with no entry of its own. */
export const DEFAULT_DEVICE_FARM_LIMITS: DeviceFarmLimits = Object.freeze({
  maxDevices: 2,
  idleReleaseMinutes: 10,
  sessionMinutes: 150,
  pricePerMinute: 0.17,
  monthlyBudget: null,
})

/** Device Farm with no account: off. */
export const DEFAULT_DEVICE_FARM: DeviceFarmSetting = Object.freeze({
  account: null,
  limits: Object.freeze({}) as Record<string, DeviceFarmLimits>,
})

/** Each limit's bounds, shared with the Settings card; `monthlyBudget` may also be null. */
const BOUNDS = DEVICE_FARM_BOUNDS
const LIMIT_FIELDS = Object.keys(BOUNDS) as Array<keyof DeviceFarmLimits>

/** An account's limits: its entry, or the defaults. */
export function deviceFarmLimits(
  setting: DeviceFarmSetting | undefined,
  account: string,
): DeviceFarmLimits {
  return setting?.limits[account] ?? DEFAULT_DEVICE_FARM_LIMITS
}

/** One complete entry, checked, each refusal naming its field. */
function asLimits(id: string, input: unknown): DeviceFarmLimits {
  if (input == null || typeof input !== 'object' || Array.isArray(input))
    throw new Error(`deviceFarm.limits.${id} is an object of limits`)
  const value = input as Record<string, unknown>
  for (const field of Object.keys(value))
    if (!(LIMIT_FIELDS as string[]).includes(field))
      throw new Error(`deviceFarm.limits.${id}.${field} is not a limit`)
  const out = {} as Record<string, number | null>
  for (const field of LIMIT_FIELDS) {
    const given = value[field]
    if (field === 'monthlyBudget' && given === null) {
      out[field] = null
      continue
    }
    const { min, max, whole } = BOUNDS[field]
    if (
      typeof given !== 'number' ||
      !Number.isFinite(given) ||
      (whole && !Number.isInteger(given)) ||
      given < min ||
      given > max
    )
      throw new Error(
        `deviceFarm.limits.${id}.${field} is ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}${field === 'monthlyBudget' ? ', or null' : ''}`,
      )
    out[field] = given
  }
  return out as unknown as DeviceFarmLimits
}

/**
 * `cloud.deviceFarm`, checked against the cloud accounts: `account` is null
 * or an `aws` account, and every key of `limits` is an `aws` account with a
 * complete entry in bounds.
 */
export function asDeviceFarmSetting(
  input: unknown,
  accounts: CloudAccount[],
): DeviceFarmSetting {
  if (input == null) return { account: null, limits: {} }
  if (typeof input !== 'object' || Array.isArray(input))
    throw new Error('deviceFarm is an object: account and limits')
  const value = input as Record<string, unknown>
  const aws = (id: string): boolean =>
    accounts.some((entry) => entry.id === id && entry.provider === 'aws')
  const account = value.account ?? null
  if (account !== null) {
    if (typeof account !== 'string')
      throw new Error('deviceFarm.account names an AWS cloud account, or null')
    if (!accounts.some((entry) => entry.id === account))
      throw new Error(`deviceFarm.account: no cloud account named ${account}`)
    if (!aws(account))
      throw new Error(
        `deviceFarm.account: account ${account} is not an AWS account`,
      )
  }
  const limits = value.limits ?? {}
  if (typeof limits !== 'object' || limits == null || Array.isArray(limits))
    throw new Error('deviceFarm.limits is an object by AWS account id')
  const out: Record<string, DeviceFarmLimits> = {}
  for (const [id, entry] of Object.entries(limits)) {
    if (!aws(id))
      throw new Error(
        `Device Farm limits name account ${id}, which is not an AWS account`,
      )
    out[id] = asLimits(id, entry)
  }
  return { account, limits: out }
}

/** A setting with a change applied: the fields given replace those of an entry (made from the defaults); null removes it. */
export function changeDeviceFarm(
  setting: DeviceFarmSetting,
  input: unknown,
): DeviceFarmSetting {
  if (input == null || typeof input !== 'object' || Array.isArray(input))
    throw new Error('The change is an object: account and limits')
  const change = input as DeviceFarmChange
  const limits = { ...setting.limits }
  if (change.limits != null) {
    if (typeof change.limits !== 'object' || Array.isArray(change.limits))
      throw new Error('limits is an object by AWS account id')
    for (const [id, entry] of Object.entries(change.limits)) {
      if (entry === null) {
        delete limits[id]
        continue
      }
      if (typeof entry !== 'object' || Array.isArray(entry))
        throw new Error(`limits.${id} is an object of limits, or null`)
      limits[id] = {
        ...(limits[id] ?? DEFAULT_DEVICE_FARM_LIMITS),
        ...entry,
      } as DeviceFarmLimits
    }
  }
  return {
    account: change.account === undefined ? setting.account : change.account,
    limits,
  }
}

interface SessionRow {
  ref: string
  account: string
  device: string
  model: string
  platform: string
  holder: string | null
  started_at: number
  released_at: number | null
  metered_minutes: number | null
  total_minutes: number | null
  estimated: number
  price_per_minute: number
  /** The account's session length when it began; none on a row from before migration 46. */
  session_minutes: number | null
}

/** One spend row, in the shape of a cloud spend source. */
export interface DeviceFarmSpendRow {
  kind: 'deviceFarm'
  /** The lease holder (`account:<id>` or `key:<id>`), or `deviceFarm` when not known: a session's spend is still Device Farm's. */
  owner: string
  account: string
  category: 'deviceFarm'
  dollars: number
  minutes: number
}

const minutesBetween = (from: number, to: number): number =>
  Math.max(0, to - from) / 60_000

/**
 * A row's minutes and dollars: a running one counts its minutes so far, up
 * to its own session length (else its account's current one, `limitOf`),
 * since Device Farm stops a session at the length it started with. A row
 * left open (a missed release) so stops growing. One released after `now`,
 * read for an earlier moment, counts no more than its minutes until then.
 */
function cost(
  row: SessionRow,
  now: number,
  limitOf: (account: string) => number,
): { minutes: number; dollars: number } {
  const minutes =
    row.released_at == null
      ? Math.min(
          minutesBetween(row.started_at, now),
          row.session_minutes ?? limitOf(row.account),
        )
      : Math.min(
          row.metered_minutes ?? row.total_minutes ?? 0,
          row.released_at > now
            ? minutesBetween(row.started_at, now)
            : Infinity,
        )
  return { minutes, dollars: minutes * row.price_per_minute }
}

/**
 * Device Farm's spend from the ledger: each session started in a month,
 * priced at its own price per minute. `now` prices running sessions, each
 * for at most its own session length; a row from before migration 46 has
 * none and takes its account's `sessionMinutes` (Device Farm's longest,
 * 150, when not given).
 */
export function deviceFarmSpend(
  db: DatabaseSync,
  now: () => number = Date.now,
  sessionMinutes: (account: string) => number = () => BOUNDS.sessionMinutes.max,
): {
  rows(start: number, end: number): DeviceFarmSpendRow[]
  month(start: number, end: number): DeviceFarmMonthView
  byAccount(start: number, end: number): Record<string, DeviceFarmMonthView>
} {
  const sessions = (start: number, end: number): SessionRow[] =>
    db
      .prepare(
        'SELECT * FROM device_farm_sessions WHERE started_at>=? AND started_at<? ORDER BY started_at, ref',
      )
      .all(start, end) as unknown as SessionRow[]
  /** `sessionMinutes` for one read of the ledger: asked once for each account whose rows need it. */
  const limits = (): ((account: string) => number) => {
    const known = new Map<string, number>()
    return (account) => {
      const limit = known.get(account) ?? sessionMinutes(account)
      known.set(account, limit)
      return limit
    }
  }
  const sum = (rows: SessionRow[]): DeviceFarmMonthView => {
    const at = now()
    const limitOf = limits()
    const out = { dollars: 0, minutes: 0, sessions: 0, running: 0 }
    for (const row of rows) {
      const { minutes, dollars } = cost(row, at, limitOf)
      out.dollars += dollars
      out.minutes += minutes
      out.sessions++
      if (row.released_at == null) out.running++
    }
    return out
  }
  return {
    rows: (start, end): DeviceFarmSpendRow[] => {
      const at = now()
      const limitOf = limits()
      return sessions(start, end).map((row) => ({
        kind: 'deviceFarm',
        owner: row.holder ?? 'deviceFarm',
        account: row.account,
        category: 'deviceFarm',
        ...cost(row, at, limitOf),
      }))
    },
    month: (start, end) => sum(sessions(start, end)),
    byAccount: (start, end): Record<string, DeviceFarmMonthView> => {
      const by = new Map<string, SessionRow[]>()
      for (const row of sessions(start, end)) {
        const rows = by.get(row.account)
        if (rows == null) by.set(row.account, [row])
        else rows.push(row)
      }
      return Object.fromEntries(
        [...by].map(([account, rows]) => [account, sum(rows)]),
      )
    },
  }
}

/** A cloud session's part of an engine event (`Event.Cloud`). */
type EngineCloudEvent = NonNullable<EngineEvent['cloud']>

/** What the master's Device Farm needs of its engine: `EngineSupervisor`'s part. */
export interface DeviceFarmEngine {
  status(): { state: string; pid?: number }
  admin(
    method: string,
    requestPath: string,
    options?: { body?: unknown; timeoutMs?: number },
  ): Promise<{ status: number; body: string }>
  events(onEvent: (event: EngineEvent) => void): () => void
}

/** The device statuses of a session Device Farm still runs. */
const RUNNING = new Set([
  'PENDING',
  'PENDING_CONCURRENCY',
  'PENDING_DEVICE',
  'PROCESSING',
  'SCHEDULING',
  'PREPARING',
  'RUNNING',
  'STOPPING',
])

/** One session as `GET /v1/providers/devicefarm/sessions` lists it. */
interface SessionSummary {
  ref: string
  status: string
  deviceMinutes?: { metered: number; total: number; estimated?: boolean }
}

/**
 * The record of every Device Farm session the master's engine starts, from
 * its events: `device.created` opens a row, `device.released` (or
 * `session.abandoned`, for a session a launch gave up) closes it with the
 * minutes it carries. Applying an event twice changes nothing.
 */
export class DeviceFarmLedger {
  constructor(
    private readonly options: {
      db: DatabaseSync
      now: () => number
      /** The account of a session whose event names none: the last pushed, else the setting's. */
      account: () => string | null
      setting: () => DeviceFarmSetting
      log?: (line: string) => void
    },
  ) {}

  private get db(): DatabaseSync {
    return this.options.db
  }

  private row(ref: string): SessionRow | undefined {
    return this.db
      .prepare('SELECT * FROM device_farm_sessions WHERE ref=?')
      .get(ref) as SessionRow | undefined
  }

  /** The event's time, else now. */
  private at(event: EngineEvent): number {
    const parsed = event.time == null ? NaN : Date.parse(event.time)
    return Number.isNaN(parsed) ? this.options.now() : parsed
  }

  /**
   * Opens a row, on the account the engine stamped on the session (the
   * one whose credentials launched it), else the active one: an account
   * switched while a launch was under way still bills the old one.
   */
  private insert(event: EngineEvent, cloud: EngineCloudEvent): void {
    const account =
      cloud.account != null && cloud.account !== ''
        ? cloud.account
        : (this.options.account() ?? 'unknown')
    const started = cloud.startedAt == null ? NaN : Date.parse(cloud.startedAt)
    const limits = deviceFarmLimits(this.options.setting(), account)
    this.db
      .prepare(
        'INSERT INTO device_farm_sessions(ref,account,device,model,platform,holder,started_at,price_per_minute,session_minutes) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        cloud.ref,
        account,
        event.device ?? '',
        cloud.model ?? 'unknown',
        cloud.platform ?? 'unknown',
        cloud.holder ?? null,
        Number.isNaN(started) ? this.at(event) : started,
        limits.pricePerMinute,
        limits.sessionMinutes,
      )
  }

  /**
   * Closes an open row at `released`, with the minutes given or its own
   * time as estimated. Device Farm stops a session at the length it began
   * with, so a release seen later (a session the engine found orphaned
   * after a restart) ends there, and its estimated minutes are bounded by
   * it; metered minutes are Device Farm's own and kept.
   */
  private close(
    row: SessionRow,
    released: number,
    minutes: EngineEvent['deviceMinutes'],
  ): void {
    const length = this.sessionLength(row)
    const end = Math.min(released, row.started_at + length * 60_000)
    const own = Math.floor(minutesBetween(row.started_at, end) * 10) / 10
    const estimated = minutes == null || minutes.estimated === true
    const bounded = (value: number | undefined): number =>
      value == null ? own : estimated ? Math.min(value, length) : value
    this.db
      .prepare(
        'UPDATE device_farm_sessions SET released_at=?,metered_minutes=?,total_minutes=?,estimated=? WHERE ref=? AND released_at IS NULL',
      )
      .run(
        end,
        bounded(minutes?.metered),
        bounded(minutes?.total),
        estimated ? 1 : 0,
        row.ref,
      )
  }

  /** A row's own session length, else (from before migration 46) its account's current one. */
  private sessionLength(row: SessionRow): number {
    return (
      row.session_minutes ??
      deviceFarmLimits(this.options.setting(), row.account).sessionMinutes
    )
  }

  /** One engine event. */
  apply(event: EngineEvent): void {
    const cloud = event.cloud
    if (cloud?.provider !== 'devicefarm' || cloud.ref === '') return
    if (event.type === 'device.created') {
      if (this.row(cloud.ref) == null) this.insert(event, cloud)
      return
    }
    // session.abandoned: a session a launch gave up before its device
    // existed, billed as a release.
    if (event.type !== 'device.released' && event.type !== 'session.abandoned')
      return
    let row = this.row(cloud.ref)
    if (row?.released_at != null) {
      // Reconcile closed it as estimated before the engine's release
      // arrived: the release's metered minutes are the true ones.
      if (
        event.type === 'device.released' &&
        row.estimated === 1 &&
        event.deviceMinutes != null &&
        event.deviceMinutes.estimated !== true
      )
        this.db
          .prepare(
            'UPDATE device_farm_sessions SET metered_minutes=?,total_minutes=?,estimated=0 WHERE ref=? AND estimated=1',
          )
          .run(event.deviceMinutes.metered, event.deviceMinutes.total, row.ref)
      return
    }
    if (row == null) {
      // Launched while the master was down, given up by the launch, or
      // released before its lease was granted: recorded now.
      this.insert(event, cloud)
      row = this.row(cloud.ref)!
    }
    // The stop failed and the engine retries it: still running, still costing.
    if (cloud.releasePending === true) return
    this.close(row, this.at(event), event.deviceMinutes)
  }

  /**
   * Settles open rows from the engine's session listing: an ended session
   * takes its minutes from there (else its time up to this pass, at most
   * its own session length, as estimated); one the listing lacks, older
   * than its session length plus ten minutes, is closed at its end as
   * estimated. A row from before migration 46 uses its account's current
   * length. A listed session the ledger never saw adds no row.
   */
  reconcile(sessions: SessionSummary[]): number {
    const listed = new Map(sessions.map((entry) => [entry.ref, entry]))
    const now = this.options.now()
    let closed = 0
    for (const row of this.db
      .prepare('SELECT * FROM device_farm_sessions WHERE released_at IS NULL')
      .all() as unknown as SessionRow[]) {
      const session = listed.get(row.ref)
      const length = this.sessionLength(row)
      if (session != null) {
        if (RUNNING.has(session.status)) continue
        // It ended at some point before this pass, and no later than its
        // session length: without the listing's minutes, it is estimated
        // to that bound.
        this.close(
          row,
          Math.min(now, row.started_at + length * 60_000),
          session.deviceMinutes,
        )
        closed++
        continue
      }
      if (now - row.started_at < (length + 10) * 60_000) continue
      this.close(row, row.started_at + length * 60_000, {
        metered: length,
        total: length,
        estimated: true,
      })
      closed++
    }
    if (closed > 0)
      this.options.log?.(`Device Farm: reconciling closed ${closed} sessions`)
    return closed
  }
}

/** The budget gate the engine holds. */
export interface DeviceFarmBudget {
  open: boolean
  reason?: string
}

/** The account's own cap, spent. */
export const accountCapReason = (account: string, cap: number): string =>
  `Device Farm account ${account} has spent its monthly cap of $${cap}`

export interface DeviceFarmPushOptions {
  db: DatabaseSync
  now: () => number
  /** `cloud.deviceFarm` as stored. */
  setting: () => DeviceFarmSetting
  /** Every cloud account, with its key. */
  accounts: () => CloudAccount[]
  /** Why the instance budget is spent, from the pools' last pass. */
  budgetReason: () => string | undefined
  /** How long edits gather before a push. */
  debounceMs?: number
  /** How often a failed push is tried again while the engine runs. */
  retryMs?: number
  /** How often the ledger is reconciled with the engine's sessions. */
  reconcileMs?: number
  /** How long the catalog is kept. */
  catalogMs?: number
  log?: (line: string) => void
}

/** What the engine's `GET /v1/cloud/devicefarm` answers. */
interface EngineState {
  configured?: boolean
  account?: string
  accessKeyId?: string
  project?: string
  maxDevices?: number
  held?: number
  budget?: DeviceFarmBudget
}

/** An engine answer's error message, else its status. */
function engineError(answer: { status: number; body: string }): string {
  try {
    const parsed = JSON.parse(answer.body) as {
      error?: { message?: string } | string
    }
    const message =
      typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
    if (message != null && message !== '') return message
  } catch {}
  return `the engine answered ${answer.status}`
}

/**
 * How long the DELETE that turns Device Farm off may take: the engine
 * releases every held device before it answers, each release bounded by
 * its 60 s release timeout (the WebDriver close and the final minutes
 * included), and they run at once.
 */
export const DELETE_TIMEOUT_MS = 90_000

/** A 409 the routes answer as Conflict. */
export class DeviceFarmConflict extends Error {}

/**
 * The master's Device Farm: pushes the active `aws` account's credentials,
 * limits and budget state to the master's own engine (at every READY and on
 * every change), records the engine's sessions in the ledger, and answers
 * the settings view and the account's catalog. Only the master has one;
 * hosts and workers never hold AWS credentials.
 */
export class DeviceFarm {
  readonly ledger: DeviceFarmLedger
  private engine: DeviceFarmEngine | undefined
  private unfollow: (() => void) | undefined
  /** What the engine holds: the account, and the body pushed without its budget. */
  private pushed: { account: string; signature: string } | undefined
  private budget: DeviceFarmBudget | undefined
  /** Why the last push failed; none once one succeeds. */
  private failure: string | undefined
  /**
   * A call failed, so what the engine holds is not known: a PUT or DELETE
   * it applied may have timed out before its answer. The next push then
   * sends what the setting asks whatever `pushed` says: the DELETE even
   * with nothing pushed, the PUT even when it matches `pushed` (both are
   * idempotent on the engine).
   */
  private unsure = false
  private debounce: NodeJS.Timeout | undefined
  /** Those waiting for the scheduled push to land (`settle`). */
  private waiters: Array<() => void> = []
  private retry: NodeJS.Timeout | undefined
  private hourly: NodeJS.Timeout | undefined
  private syncing: Promise<void> | undefined
  private again = false
  private stopped = false
  private catalogCache:
    | { account: string; at: number; catalog: DeviceFarmCatalog }
    | undefined

  constructor(private readonly options: DeviceFarmPushOptions) {
    this.ledger = new DeviceFarmLedger({
      db: options.db,
      now: options.now,
      account: (): string | null =>
        this.pushed?.account ?? this.options.setting().account,
      setting: options.setting,
      ...(options.log == null ? {} : { log: options.log }),
    })
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  /** An account's session length, which bounds a running row's minutes. */
  private readonly sessionMinutes = (account: string): number =>
    deviceFarmLimits(this.options.setting(), account).sessionMinutes

  /** The master's engine: its events feed the ledger, and it is pushed to now if it runs. */
  attach(engine: DeviceFarmEngine): void {
    this.engine = engine
    this.unfollow = engine.events((event) => {
      try {
        this.ledger.apply(event)
      } catch (error) {
        this.log(
          `Device Farm: an event was not recorded: ${(error as Error).message}`,
        )
      }
    })
    this.hourly = setInterval(() => {
      void this.reconcile()
    }, this.options.reconcileMs ?? 3_600_000)
    this.hourly.unref()
    // Its READY came first: masond started it just now, so it holds nothing.
    if (engine.status().state === 'running') this.ready()
  }

  /** The engine said READY: a new process holds nothing, so it is pushed again. */
  ready(): void {
    this.pushed = undefined
    this.budget = undefined
    this.unsure = false
    this.schedule(0)
  }

  /** `cloud` or `cloudAccounts` changed: pushed within one debounce, if the push changes. */
  changed(): void {
    this.schedule(this.options.debounceMs ?? 200)
  }

  /** After a pool pass: the budget gate may have moved. */
  gate(): void {
    if (this.engine == null) return
    const want = this.wanted()
    if (
      want != null &&
      this.pushed?.account === want.account &&
      !sameBudget(this.budget, want.body.budget)
    )
      this.schedule(0)
  }

  /**
   * Waits for the scheduled push, if any, to land: a change's answer then
   * shows the engine after it. The debounce still gathers quick edits.
   */
  async settle(): Promise<void> {
    if (this.debounce != null)
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    else if (this.syncing != null) await this.syncing
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.debounce)
    this.debounce = undefined
    for (const resolve of this.waiters.splice(0)) resolve()
    clearTimeout(this.retry)
    clearInterval(this.hourly)
    this.unfollow?.()
    await this.syncing
  }

  private schedule(ms: number): void {
    if (this.stopped || this.engine == null) return
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = undefined
      const waiters = this.waiters.splice(0)
      void this.sync().finally(() => {
        for (const resolve of waiters) resolve()
      })
    }, ms)
    this.debounce.unref()
  }

  /** The active account's budget gate: the instance budget's sentence, else its own cap's. */
  budgetFor(account: string): DeviceFarmBudget {
    const reason = this.options.budgetReason()
    if (reason != null) return { open: false, reason }
    const cap = deviceFarmLimits(this.options.setting(), account).monthlyBudget
    if (cap != null) {
      const now = this.options.now()
      const spent =
        deviceFarmSpend(
          this.options.db,
          this.options.now,
          this.sessionMinutes,
        ).byAccount(monthStart(now), monthEnd(now))[account]?.dollars ?? 0
      if (spent >= cap)
        return { open: false, reason: accountCapReason(account, cap) }
    }
    return { open: true }
  }

  /** The push the setting asks for; none when Device Farm is off or its account is gone. */
  private wanted():
    | {
        account: string
        signature: string
        body: Record<string, unknown> & { budget: DeviceFarmBudget }
      }
    | undefined {
    const setting = this.options.setting()
    if (setting.account == null) return undefined
    const account = this.options
      .accounts()
      .find((entry) => entry.id === setting.account && entry.provider === 'aws')
    if (account == null || account.accessKeyId == null) return undefined
    const limits = deviceFarmLimits(setting, account.id)
    const body = {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.key,
      account: account.id,
      project: account.deviceFarmProject ?? 'mason',
      maxDevices: limits.maxDevices,
      idleReleaseSec: limits.idleReleaseMinutes * 60,
      sessionMinutes: limits.sessionMinutes,
    }
    return {
      account: account.id,
      signature: JSON.stringify(body),
      body: { ...body, budget: this.budgetFor(account.id) },
    }
  }

  /** Brings the engine to what the setting asks; one at a time, again if asked meanwhile. */
  private async sync(): Promise<void> {
    if (this.syncing != null) {
      this.again = true
      return await this.syncing
    }
    this.syncing = (async (): Promise<void> => {
      do {
        this.again = false
        await this.once()
      } while (this.again && !this.stopped)
    })().finally(() => {
      this.syncing = undefined
    })
    return await this.syncing
  }

  private async once(): Promise<void> {
    const engine = this.engine
    if (this.stopped || engine == null) return
    if (engine.status().state !== 'running') return
    clearTimeout(this.retry)
    const want = this.wanted()
    try {
      if (want == null) {
        if (this.pushed != null || this.unsure) {
          await this.call(
            'DELETE',
            '/v1/cloud/devicefarm',
            undefined,
            DELETE_TIMEOUT_MS,
          )
          this.log("Device Farm: stopped on the master's engine")
        }
        this.pushed = undefined
        this.budget = undefined
      } else if (this.unsure || this.pushed?.signature !== want.signature) {
        await this.call('PUT', '/v1/cloud/devicefarm', want.body)
        this.pushed = { account: want.account, signature: want.signature }
        this.budget = want.body.budget
        this.log(
          `Device Farm: account ${want.account} pushed to the master's engine`,
        )
        void this.reconcile()
      } else if (!sameBudget(this.budget, want.body.budget)) {
        await this.call('PUT', '/v1/cloud/devicefarm/budget', want.body.budget)
        this.budget = want.body.budget
        this.log(
          `Device Farm: the budget gate is ${want.body.budget.open ? 'open' : `closed: ${want.body.budget.reason}`}`,
        )
      }
      if (this.failure != null) this.log('Device Farm: the push succeeded')
      this.failure = undefined
      this.unsure = false
    } catch (error) {
      this.unsure = true
      const reason = (error as Error).message
      if (this.failure !== reason)
        this.log(`Device Farm: the push failed: ${reason}`)
      this.failure = reason
      if (!this.stopped) {
        this.retry = setTimeout(() => {
          void this.sync()
        }, this.options.retryMs ?? 30_000)
        this.retry.unref()
      }
    }
  }

  private async call(
    method: string,
    requestPath: string,
    body?: unknown,
    timeoutMs = 10_000,
  ): Promise<string> {
    const answer = await this.engine!.admin(method, requestPath, {
      ...(body === undefined ? {} : { body }),
      timeoutMs,
    })
    if (answer.status !== 200) throw new Error(engineError(answer))
    return answer.body
  }

  /**
   * Settles the ledger's open rows with the engine's session listing. With
   * Device Farm off (nothing pushed) there is no listing: rows older than
   * their session length are closed at it, as estimated.
   */
  async reconcile(): Promise<void> {
    const engine = this.engine
    if (this.stopped) return
    if (engine == null || this.pushed == null) {
      this.ledger.reconcile([])
      return
    }
    try {
      const answer = await engine.admin(
        'GET',
        '/v1/providers/devicefarm/sessions',
        { timeoutMs: 30_000 },
      )
      if (answer.status !== 200) return
      const sessions =
        (JSON.parse(answer.body) as { sessions?: SessionSummary[] }).sessions ??
        []
      this.ledger.reconcile(sessions)
    } catch (error) {
      this.log(
        `Device Farm: the session listing failed: ${(error as Error).message}`,
      )
    }
  }

  /** The master's notices: a failed push, and each account's own cap near or spent. */
  notices(): string[] {
    const out: string[] = []
    if (this.failure != null)
      out.push(
        `Device Farm is not running on the master's engine: ${this.failure}`,
      )
    const setting = this.options.setting()
    const now = this.options.now()
    const spent = deviceFarmSpend(
      this.options.db,
      this.options.now,
      this.sessionMinutes,
    ).byAccount(monthStart(now), monthEnd(now))
    for (const [account, limits] of Object.entries(setting.limits)) {
      const cap = limits.monthlyBudget
      if (cap == null) continue
      const dollars = spent[account]?.dollars ?? 0
      if (dollars >= cap) out.push(accountCapReason(account, cap))
      else if (cap > 0 && dollars >= 0.8 * cap)
        out.push(
          `Device Farm account ${account} has used 80% of its monthly cap of $${cap}`,
        )
    }
    return out
  }

  /**
   * Device Farm's source of cloud spend, beside the pools' and test
   * machines': a row per session started in the span, charged to its
   * holder, a running one priced up to the span's end (the request's now,
   * for this month). It spends while Device Farm is on, or had sessions this
   * month.
   */
  spendSource(): SpendSource {
    return {
      kind: 'deviceFarm',
      spends: (start): boolean =>
        this.options.setting().account != null ||
        this.options.db
          .prepare(
            'SELECT 1 FROM device_farm_sessions WHERE started_at>=? LIMIT 1',
          )
          .get(start) != null,
      rows: async (start, end): Promise<ChargedRow[]> =>
        await Promise.resolve(
          deviceFarmSpend(this.options.db, () => end, this.sessionMinutes).rows(
            start,
            end,
          ),
        ),
    }
  }

  /**
   * This month's Device Farm share, for `GET /api/v2/cloud/budget`, priced
   * at `now`: the route passes the instant it prices `spent` at.
   */
  month(now = this.options.now()): NonNullable<CloudBudget['deviceFarm']> {
    const spend = deviceFarmSpend(
      this.options.db,
      () => now,
      this.sessionMinutes,
    )
    const start = monthStart(now)
    const end = monthEnd(now)
    const setting = this.options.setting()
    return {
      ...spend.month(start, end),
      ...(setting.account == null ? {} : { account: setting.account }),
      byAccount: Object.fromEntries(
        Object.entries(spend.byAccount(start, end)).map(([id, month]) => [
          id,
          {
            ...month,
            monthlyBudget: deviceFarmLimits(setting, id).monthlyBudget,
          },
        ]),
      ),
    }
  }

  /** The master's engine's Device Farm state, read on its admin socket. */
  private async engineView(): Promise<DeviceFarmEngineView> {
    if (this.failure != null) return { error: this.failure }
    const engine = this.engine
    if (engine == null || engine.status().state !== 'running')
      return { error: "The master's engine is not running" }
    try {
      const answer = await engine.admin('GET', '/v1/cloud/devicefarm', {
        timeoutMs: 2000,
      })
      if (answer.status !== 200) return { error: engineError(answer) }
      const state = JSON.parse(answer.body) as EngineState
      return {
        configured: state.configured === true,
        ...(state.accessKeyId == null
          ? {}
          : { accessKeyId: state.accessKeyId }),
        ...(state.project == null ? {} : { project: state.project }),
        ...(state.configured === true && state.maxDevices != null
          ? { maxDevices: state.maxDevices }
          : {}),
        held: state.held ?? 0,
        budget: {
          open: state.budget?.open !== false,
          ...(state.budget?.reason == null
            ? {}
            : { reason: state.budget.reason }),
        },
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }

  /** `GET /api/v2/settings/cloud/deviceFarm`. */
  async view(actor: Actor): Promise<DeviceFarmView> {
    allow(actor, 'settings.read')
    const setting = this.options.setting()
    const now = this.options.now()
    const spend = deviceFarmSpend(
      this.options.db,
      this.options.now,
      this.sessionMinutes,
    )
    const by = spend.byAccount(monthStart(now), monthEnd(now))
    const none = { dollars: 0, minutes: 0, sessions: 0, running: 0 }
    return {
      setting,
      accounts: this.options
        .accounts()
        .filter((account) => account.provider === 'aws')
        .map((account) => ({
          id: account.id,
          name: account.name,
          active: account.id === setting.account,
          limits: deviceFarmLimits(setting, account.id),
          defaults: setting.limits[account.id] == null,
          month: by[account.id] ?? none,
        })),
      engine: await this.engineView(),
      month: spend.month(monthStart(now), monthEnd(now)),
    }
  }

  /**
   * An `aws` account's catalog: Device Farm's models, read from the
   * master's engine and kept ten minutes. Only the active account has one.
   */
  async catalog(id: string): Promise<DeviceFarmCatalog> {
    if (this.options.setting().account !== id)
      throw new DeviceFarmConflict('Device Farm uses another account')
    const now = this.options.now()
    const cached = this.catalogCache
    if (
      cached != null &&
      cached.account === id &&
      now - cached.at < (this.options.catalogMs ?? 600_000)
    )
      return cached.catalog
    const engine = this.engine
    if (engine == null || engine.status().state !== 'running')
      throw new Error("The master's engine is not running")
    const answer = await engine.admin('GET', '/v1/catalog?location=cloud', {
      timeoutMs: 30_000,
    })
    if (answer.status !== 200) throw new Error(engineError(answer))
    const body = JSON.parse(answer.body) as {
      cloud?: Array<{ provider: string; models?: DeviceFarmCatalog['models'] }>
    }
    const catalog: DeviceFarmCatalog = {
      models:
        body.cloud?.find((entry) => entry.provider === 'devicefarm')?.models ??
        [],
    }
    this.catalogCache = { account: id, at: now, catalog }
    return catalog
  }
}

function sameBudget(
  a: DeviceFarmBudget | undefined,
  b: DeviceFarmBudget,
): boolean {
  return a != null && a.open === b.open && (a.reason ?? '') === (b.reason ?? '')
}
