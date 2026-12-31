import type {
  LoadPoint,
  TestMachineMonitor,
} from '../../shared/api/testMachines.js'
import type { MasterDatabase } from '../database.js'
import { TESTER_DEFAULTS, type TesterSettings } from '../cloud/pools.js'
import { LoadHistory } from '../loadHistory.js'
import {
  cpuBetween,
  idleStart,
  kbpsBetween,
  rateBase,
  type MonitorSample,
} from './idle.js'
import {
  masterActor,
  type MachineRow,
  type ViewRow,
  type MonitoredFields,
  type MonitorUse,
  type RunOutcome,
  type TestMachines,
} from './machines.js'
import {
  INSTALL_COMMAND,
  INSTALL_SCRIPT,
  MONITOR_VERSION,
  READ_COMMAND,
  READ_MARK,
} from './monitorScript.js'
import type { ReapSource } from './reaper.js'

/** How often every machine is read. */
export const MONITOR_MS = 120_000
/** How long one machine may take, connecting included. */
const READ_TIMEOUT_MS = 20_000
/** How many machines are read at once. */
const AT_ONCE = 8
/** The most a machine may answer, from the mark on. */
const ANSWER_BYTES = 4096
/** The most a visit's command may print in all: root's shell may print before the mark. */
const OUTPUT_BYTES = 64 * 1024
/** How long a machine whose monitor could not be installed waits for the next try. */
const INSTALL_RETRY_MS = 10 * 60_000
/** A reading this far behind the machine's uptime is of a monitor that stopped. */
const STOPPED_SECONDS = 60
/** How far back readings are kept: the longest idle time a pool may have. */
export const HISTORY_MS = 1440 * 60_000

/** One line of the monitor's JSON (`monitorScript.ts`), checked. */
export interface MonitorReading {
  boot: string
  /** Seconds since boot, when it was written. */
  uptime: number
  cores: number
  busySeconds: number
  cpuPeakPercent: number
  load: number[]
  memoryTotalBytes: number
  memoryUsedBytes: number
  diskTotalBytes: number
  diskUsedBytes: number
  receivedBytes: number
  sentBytes: number
}

const NUMBERS = [
  'uptime',
  'cores',
  'busySeconds',
  'cpuPeakPercent',
  'memoryTotalBytes',
  'memoryUsedBytes',
  'diskTotalBytes',
  'diskUsedBytes',
  'receivedBytes',
  'sentBytes',
] as const

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * Reads a monitor's line. Test code is root on its own machine and may
 * write anything there, so every field is checked; a refusal never quotes
 * the line.
 */
export function parseReading(line: string): MonitorReading {
  let given: Record<string, unknown> | null
  try {
    given = JSON.parse(line) as Record<string, unknown> | null
  } catch {
    throw new Error('the monitor’s reading is not JSON')
  }
  const { boot, load } = given ?? {}
  if (typeof boot !== 'string' || !/^[0-9A-Za-z-]{1,64}$/.test(boot))
    throw new Error('the monitor’s reading has no boot')
  if (!Array.isArray(load) || load.length !== 3 || !load.every(isCount))
    throw new Error('the monitor’s reading has no load')
  const numbers = {} as Record<(typeof NUMBERS)[number], number>
  for (const name of NUMBERS) {
    const value = given?.[name]
    if (!isCount(value)) throw new Error(`the monitor’s reading has no ${name}`)
    numbers[name] = value
  }
  if (numbers.cores < 1) throw new Error('the monitor’s reading has no cores')
  return { boot, load, ...numbers }
}

/** What the master holds of one machine. */
interface Watched {
  /** When the machine was last said to be in use, by a `keep` or a snapshot. */
  touched?: number
  /** Since when it was idle at the last pass. */
  idleSince?: number
  /** The read in progress. */
  reading?: Promise<boolean>
  /** Moves when a hold closes the connections: a read begun before it is dropped. */
  epoch: number
  latest?: { reading: MonitorReading; view: TestMachineMonitor }
  /** The readings since the machine booted or a hold ended, oldest first, the latest included. */
  samples: MonitorSample[]
  error?: string
  /** When the monitor was last installed, while no reading has come since. */
  installedAt?: number
  /** Why that install failed. */
  installError?: string
}

/** Runs what it is given at most `free` at a time, in order. */
class Gate {
  private readonly waiting: Array<() => void> = []
  constructor(private free: number) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>((resolve) => this.waiting.push(resolve))
    try {
      return await work()
    } finally {
      const next = this.waiting.shift()
      if (next == null) this.free++
      else next()
    }
  }
}

const round = (value: number, digits: number): number =>
  Number(value.toFixed(digits))

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** What decides whether a machine's pool ends it. */
type RetireRow = Pick<
  MachineRow,
  'id' | 'pool' | 'state' | 'ready_at' | 'created_at'
>

/** Leaves out a machine a snapshot is being taken of, live or stopped. */
const NOT_SNAPSHOTTED =
  "AND NOT EXISTS (SELECT 1 FROM test_snapshots WHERE machine=test_machines.id AND state='creating')"

/** The states of a machine that is up, or held by a snapshot or a restore. */
const UP = ['ready', 'init-failed', 'snapshotting', 'restoring']

/**
 * When a machine that is up came up: when it became ready, or when it was
 * made if its init script failed; undefined before either, and once it is
 * being destroyed.
 */
const upSince = (
  row: Pick<MachineRow, 'state' | 'ready_at' | 'created_at'>,
): number | undefined =>
  UP.includes(row.state) ? (row.ready_at ?? row.created_at) : undefined

export interface MachineMonitorsOptions {
  database: MasterDatabase
  machines: TestMachines
  /** The tester pools' retirement settings, by name (`CloudPools.testerRetirement`). */
  pools: () => ReadonlyMap<string, TesterSettings>
  /** When a client's SSH session last carried anything (`SshRelay.trafficAt`). */
  trafficAt: (id: string) => number | undefined
  log?: (line: string) => void
  /** How often every machine is read: 2 minutes. */
  tickMs?: number
  /** How long one machine may take: 20 s. */
  timeoutMs?: number
}

/**
 * Reads the monitor on every `ready` and `init-failed` Linux test machine,
 * over the master's own SSH connection to it, and installs it where it is
 * missing, stopped or of another version. Readings are kept in memory
 * alone, and dropped when the machine is destroyed. By them, and by its
 * pool's settings, it retires the machines nobody uses and those up too
 * long (`reapSources`).
 */
export class MachineMonitors implements MonitorUse {
  private readonly machines = new Map<string, Watched>()
  /** Each machine's readings of the last hour, by its id. */
  private readonly hours = new LoadHistory(() => this.now())
  private readonly gate = new Gate(AT_ONCE)
  private readonly stopping = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  /** The idle machines being read once more before they are destroyed. */
  private readonly retiring = new Map<string, Promise<void>>()
  private readonly destroying = (id: string): void => {
    this.machines.delete(id)
    this.hours.delete(id)
  }
  private readonly held = (id: string): void => {
    const watched = this.machines.get(id)
    if (watched == null) return
    watched.epoch++
    // A restore brings back an older disk: its hour begins again.
    this.hours.delete(id)
    // The idle time starts again at the first reading after the hold. The
    // figures until then would be of before it, a restored disk's of the old.
    watched.samples = []
    delete watched.idleSince
    delete watched.latest
    delete watched.error
    // A restore may put back a disk without the monitor: it is installed at once.
    delete watched.installedAt
    delete watched.installError
  }

  constructor(private readonly options: MachineMonitorsOptions) {
    options.machines.useMonitors(this)
    options.machines.on('destroying', this.destroying)
    options.machines.on('held', this.held)
  }

  private now(): number {
    return this.options.database.now()
  }

  answers(): (row: ViewRow) => MonitoredFields {
    const now = this.now()
    let pools: ReadonlyMap<string, TesterSettings> | undefined
    return (row) => {
      const settings =
        row.pool == null
          ? undefined
          : (pools ??= this.options.pools()).get(row.pool)
      const up = upSince(row)
      const ends =
        up == null || settings?.testerMaxHours == null
          ? Infinity
          : up + settings.testerMaxHours * HOUR_MS
      const watched = this.machines.get(row.id)
      const since = this.idle(row.id, settings, now)?.since
      const minutes = settings?.testerIdleMinutes
      return {
        expiresAt: Math.min(row.expires_at, ends),
        ...(watched?.latest == null ? {} : { monitor: watched.latest.view }),
        ...(watched?.error == null ? {} : { monitorError: watched.error }),
        ...(since == null ? {} : { idleSince: since }),
        ...(since == null || minutes == null
          ? {}
          : { idleEndsAt: since + minutes * MINUTE_MS }),
      }
    }
  }

  /** A machine's readings of the last hour, oldest first. */
  history(id: string): LoadPoint[] {
    return this.hours.points(id)
  }

  touch(id: string): void {
    const watched = this.machines.get(id)
    if (watched != null) watched.touched = this.now()
  }

  /** Since when a machine is idle by its pool's settings, or by the defaults without any. */
  private idle(
    id: string,
    settings: TesterSettings | undefined,
    now: number,
  ): ReturnType<typeof idleStart> {
    const watched = this.machines.get(id)
    if (watched?.latest == null) return undefined
    const { testerIdleMinutes, testerCpuPercent, testerSentKbps } = {
      ...TESTER_DEFAULTS,
      ...settings,
    }
    return idleStart({
      now,
      samples: watched.samples,
      cores: watched.latest.reading.cores,
      event: Math.max(watched.touched ?? 0, this.options.trafficAt(id) ?? 0),
      limits: {
        minutes: testerIdleMinutes,
        cpuPercent: testerCpuPercent,
        sentKbps: testerSentKbps,
      },
      ...(watched.idleSince == null ? {} : { last: watched.idleSince }),
    })
  }

  /** Reads every machine now, then every 2 minutes; a slow pass delays the next. */
  start(): void {
    const tick = async (): Promise<void> => {
      const began = Date.now()
      try {
        await this.tick()
      } catch (error) {
        this.options.log?.(
          `The test machines' monitors could not be read: ${(error as Error).message}`,
        )
      }
      if (this.stopping.signal.aborted) return
      const wait = (this.options.tickMs ?? MONITOR_MS) - (Date.now() - began)
      this.timer = setTimeout(() => void tick(), Math.max(0, wait))
      this.timer.unref()
    }
    void tick()
  }

  /** One pass over the machines; one still running is answered, not doubled. */
  tick(): Promise<void> {
    return (this.running ??= this.pass().finally(() => {
      this.running = undefined
    }))
  }

  private async pass(): Promise<void> {
    if (this.stopping.signal.aborted) return
    const rows = this.options.database.db
      .prepare(
        "SELECT id,pool FROM test_machines WHERE state IN ('ready','init-failed') AND os<>'macos'",
      )
      .all() as Array<Pick<MachineRow, 'id' | 'pool'>>
    const pools = this.options.pools()
    await Promise.all(
      rows.map(async ({ id, pool }) => {
        if (!(await this.gate.run(async () => await this.read(id)))) return
        const watched = this.machines.get(id)
        if (watched == null) return
        const settings = pool == null ? undefined : pools.get(pool)
        watched.idleSince = this.idle(id, settings, this.now())?.since
      }),
    )
  }

  /** Whether a machine may be read now. */
  private readable(id: string): boolean {
    if (this.stopping.signal.aborted) return false
    const row = this.options.database.db
      .prepare('SELECT state FROM test_machines WHERE id=?')
      .get(id) as { state: string } | undefined
    return row?.state === 'ready' || row?.state === 'init-failed'
  }

  /**
   * Reads one machine, installing its monitor when that is what it needs;
   * whether a reading came. One already being read is waited for.
   */
  private async read(id: string): Promise<boolean> {
    if (!this.readable(id)) return false
    let watched = this.machines.get(id)
    if (watched == null) {
      watched = { epoch: 0, samples: [] }
      this.machines.set(id, watched)
    }
    const entry = watched
    return await (entry.reading ??= this.visit(id, entry).finally(() => {
      delete entry.reading
    }))
  }

  private async visit(id: string, kept: Watched): Promise<boolean> {
    const { epoch } = kept
    // A machine destroyed or held meanwhile: what this read met says nothing.
    const stale = (): boolean =>
      this.machines.get(id) !== kept ||
      kept.epoch !== epoch ||
      !this.readable(id)
    const timeoutMs = this.options.timeoutMs ?? READ_TIMEOUT_MS
    let seen: { reading: MonitorReading; at: number } | undefined
    let installing = false
    let error: string | undefined
    try {
      const ran = await this.options.machines.run(id, READ_COMMAND, {
        as: 'background',
        maxBytes: OUTPUT_BYTES,
        timeoutMs,
        giveUpMs: timeoutMs,
        signal: this.stopping.signal,
        // Nothing is thrown in here: that would close the connection, and
        // the next visit would log in again.
        next: (first) => {
          try {
            seen = this.assess(first)
          } catch (thrown) {
            error = (thrown as Error).message
            return undefined
          }
          if (seen != null || stale()) return undefined
          if (
            kept.installedAt != null &&
            this.now() - kept.installedAt < INSTALL_RETRY_MS
          ) {
            error =
              kept.installError ??
              'the monitor was installed and has written no reading'
            return undefined
          }
          installing = true
          kept.installedAt = this.now()
          kept.installError = `the monitor’s install did not end in ${timeoutMs / 1000} s`
          return { command: INSTALL_COMMAND, input: INSTALL_SCRIPT }
        },
      })
      if (stale()) return false
      if (installing) {
        if (ran !== 'gave-up' && !ran.timedOut)
          kept.installError = installFailure(ran)
        error = kept.installError
      } else if (ran === 'gave-up')
        error = `the machine did not answer in ${timeoutMs / 1000} s`
    } catch (thrown) {
      if (stale()) return false
      error = (thrown as Error).message
    }
    if (error == null) delete kept.error
    else kept.error = error
    if (seen == null) return false
    this.keep(id, kept, seen)
    return true
  }

  /** The reading in a visit's answer; undefined when the monitor must be installed (again). */
  private assess(
    ran: RunOutcome,
  ): { reading: MonitorReading; at: number } | undefined {
    const lines = ran.stdout.split('\n')
    const from = lines.indexOf(READ_MARK) + 1
    const answer = lines.slice(from)
    if (from > 0 && Buffer.byteLength(answer.join('\n')) > ANSWER_BYTES)
      throw new Error('the monitor’s answer is over 4 KB')
    if (ran.overflowed) throw new Error('the machine printed over 64 KB')
    if (ran.timedOut) throw new Error('the machine’s answer did not end')
    if (ran.exit !== 0)
      throw new Error('the connection to the machine was lost')
    const [version, up, line] = answer
    if (version !== MONITOR_VERSION || line == null || line === '')
      return undefined
    const reading = parseReading(line)
    const uptime = up === '' ? NaN : Number(up)
    if (!isCount(uptime)) throw new Error('the machine gave no uptime')
    const behind = Math.max(0, uptime - reading.uptime)
    if (behind > STOPPED_SECONDS) return undefined
    return { reading, at: this.now() - Math.round(behind * 1000) }
  }

  /** Adds a reading: its figures, and what later ones are measured against. */
  private keep(
    id: string,
    watched: Watched,
    { reading, at }: { reading: MonitorReading; at: number },
  ): void {
    delete watched.installedAt
    delete watched.installError
    const before = watched.latest?.reading
    if (before?.boot === reading.boot && before.uptime === reading.uptime)
      return
    // A reboot, or a counter that went back, leaves nothing to measure from.
    if (
      before != null &&
      (before.boot !== reading.boot ||
        reading.uptime < before.uptime ||
        reading.busySeconds < before.busySeconds ||
        reading.receivedBytes < before.receivedBytes ||
        reading.sentBytes < before.sentBytes)
    ) {
      watched.samples = []
      delete watched.idleSince
    }
    const { samples } = watched
    const sample: MonitorSample = {
      at,
      uptime: reading.uptime,
      busySeconds: reading.busySeconds,
      receivedBytes: reading.receivedBytes,
      sentBytes: reading.sentBytes,
    }
    const last = samples.at(-1)
    samples.push(sample)
    const base = samples[rateBase(samples, samples.length - 1)]
    while (samples.length > 1 && samples[1]!.at <= this.now() - HISTORY_MS)
      samples.shift()
    watched.latest = {
      reading,
      view: {
        at,
        ...(last == null
          ? {}
          : { cpuPercent: round(cpuBetween(last, sample, reading.cores), 2) }),
        cpuPeakPercent: round(Math.min(100, reading.cpuPeakPercent), 2),
        load: reading.load,
        memoryUsedBytes: reading.memoryUsedBytes,
        memoryTotalBytes: reading.memoryTotalBytes,
        diskUsedBytes: reading.diskUsedBytes,
        diskTotalBytes: reading.diskTotalBytes,
        ...(base == null
          ? {}
          : {
              receivedKbps: round(
                kbpsBetween(base, sample, 'receivedBytes'),
                2,
              ),
              sentKbps: round(kbpsBetween(base, sample, 'sentBytes'), 2),
            }),
      },
    }
    this.hours.add(id, watched.latest.view)
  }

  /**
   * The reaper's sources: tester machines idle for their pool's minutes,
   * and those up for its hours. A machine whose pool is gone, or serves
   * test machines no longer, is in neither: its TTL ends it.
   */
  reapSources(): Array<ReapSource<string>> {
    return [
      {
        kind: 'testMachines idle',
        due: (now): string[] => {
          const pools = this.options.pools()
          return this.live(NOT_SNAPSHOTTED)
            .filter(({ id, pool }) => {
              const settings = pools.get(pool!)
              return (
                settings?.testerIdleMinutes != null &&
                this.idle(id, settings, now)?.due === true
              )
            })
            .map(({ id }) => id)
        },
        // In the background: one that does not answer holds up no other
        // machine's end.
        reap: async (id): Promise<void> => {
          if (this.retiring.has(id)) return
          const task = this.retire(id)
            .catch((error: unknown) =>
              this.options.log?.(
                `Idle test machine ${id} could not be retired: ${(error as Error).message}`,
              ),
            )
            .finally(() => this.retiring.delete(id))
          this.retiring.set(id, task)
          await Promise.resolve()
        },
      },
      {
        kind: 'testMachines hours',
        due: (now): string[] => {
          const pools = this.options.pools()
          return this.live(NOT_SNAPSHOTTED)
            .filter((row) => {
              const hours = pools.get(row.pool!)?.testerMaxHours
              return hours != null && upSince(row)! + hours * HOUR_MS <= now
            })
            .map(({ id }) => id)
        },
        reap: async (id): Promise<void> => {
          // Held, or a snapshot begun, since it was listed: it goes once
          // that ends.
          const [row] = this.live(`AND id=? ${NOT_SNAPSHOTTED}`, id)
          const hours = this.options
            .pools()
            .get(row?.pool ?? '')?.testerMaxHours
          if (row == null || hours == null) return
          await this.options.machines.destroy(
            masterActor('reaper hours'),
            id,
            `hours: up for ${hours} hour${hours === 1 ? '' : 's'}`,
          )
        },
      },
    ]
  }

  /** The machines a pool's settings may end, through the state index. */
  private live(where = '', ...values: string[]): RetireRow[] {
    return this.options.database.db
      .prepare(
        `SELECT id,pool,state,ready_at,created_at FROM test_machines WHERE state IN ('ready','init-failed') AND pool IS NOT NULL ${where}`,
      )
      .all(...values) as unknown as RetireRow[]
  }

  /** Reads an idle machine once more, and destroys it when it is idle still. */
  private async retire(id: string): Promise<void> {
    if (!(await this.gate.run(async () => await this.read(id)))) return
    if (this.stopping.signal.aborted) return
    // Nothing is awaited from here to the destroy, so SSH traffic that
    // comes before it keeps the machine.
    const [row] = this.live(`AND id=? ${NOT_SNAPSHOTTED}`, id)
    const settings = this.options.pools().get(row?.pool ?? '')
    if (settings?.testerIdleMinutes == null) return
    if (this.idle(id, settings, this.now())?.due !== true) return
    await this.options.machines.destroy(
      masterActor('reaper idle'),
      id,
      `idle: ${settings.testerIdleMinutes} minutes with no SSH traffic, CPU below ${settings.testerCpuPercent}% and outbound below ${settings.testerSentKbps} kbps`,
    )
  }

  /** Ends the reads in progress and starts no other. */
  async stop(): Promise<void> {
    this.stopping.abort()
    clearTimeout(this.timer)
    this.options.machines.off('destroying', this.destroying)
    this.options.machines.off('held', this.held)
    await Promise.all([this.running, ...this.retiring.values()])
  }
}

/** Why an install failed, by the last line it wrote; undefined when it did not. */
function installFailure(ran: RunOutcome): string | undefined {
  if (ran.exit === 0) return undefined
  const line = ran.stderr
    .trim()
    .split('\n')
    .at(-1)!
    .replace(/[^\x20-\x7e]/g, '')
    .slice(0, 200)
  const why =
    line !== ''
      ? line
      : ran.exit == null
        ? 'the connection to the machine was lost'
        : `exit ${ran.exit}`
  return `the monitor could not be installed: ${why}`
}
