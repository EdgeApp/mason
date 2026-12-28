import type { TestMachineMonitor } from '../../shared/api/testMachines.js'
import type { MasterDatabase } from '../database.js'
import type { MonitorUse, RunOutcome, TestMachines } from './machines.js'
import {
  INSTALL_COMMAND,
  INSTALL_SCRIPT,
  MONITOR_VERSION,
  READ_COMMAND,
  READ_MARK,
} from './monitorScript.js'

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
/**
 * The shortest time bandwidth is taken over: the master's own visit sends
 * about 6 KB, which over less would look like use.
 */
const RATE_SECONDS = 100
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

/** What is kept of each reading. */
export interface MonitorSample {
  /** When the machine wrote it, by the master's clock. */
  at: number
  uptime: number
  busySeconds: number
  receivedBytes: number
  sentBytes: number
}

/** What the master holds of one machine. */
interface Watched {
  /** Moves when a hold closes the connections: a read begun before it is dropped. */
  epoch: number
  latest?: { reading: MonitorReading; view: TestMachineMonitor }
  /** The readings since the machine booted, oldest first, the latest included. */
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

/** Percent of the whole machine used between two readings. */
const cpuBetween = (
  from: MonitorSample,
  to: MonitorSample,
  cores: number,
): number =>
  Math.min(
    100,
    ((to.busySeconds - from.busySeconds) / (to.uptime - from.uptime) / cores) *
      100,
  )

const kbpsBetween = (
  from: MonitorSample,
  to: MonitorSample,
  name: 'receivedBytes' | 'sentBytes',
): number => ((to[name] - from[name]) * 8) / 1000 / (to.uptime - from.uptime)

export interface MachineMonitorsOptions {
  database: MasterDatabase
  machines: TestMachines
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
 * alone, and dropped when the machine is destroyed.
 */
export class MachineMonitors implements MonitorUse {
  private readonly machines = new Map<string, Watched>()
  private readonly gate = new Gate(AT_ONCE)
  private readonly stopping = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private readonly destroying = (id: string): void => {
    this.machines.delete(id)
  }
  private readonly held = (id: string): void => {
    const watched = this.machines.get(id)
    if (watched == null) return
    watched.epoch++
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

  answer(id: string): { monitor?: TestMachineMonitor; monitorError?: string } {
    const watched = this.machines.get(id)
    return {
      ...(watched?.latest == null ? {} : { monitor: watched.latest.view }),
      ...(watched?.error == null ? {} : { monitorError: watched.error }),
    }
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
        "SELECT id FROM test_machines WHERE state IN ('ready','init-failed') AND os<>'macos'",
      )
      .all() as Array<{ id: string }>
    await Promise.all(
      rows.map(async ({ id }) => {
        await this.gate.run(async () => await this.read(id))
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

  /** Reads one machine, installing its monitor when that is what it needs. */
  private async read(id: string): Promise<void> {
    if (!this.readable(id)) return
    let watched = this.machines.get(id)
    if (watched == null) {
      watched = { epoch: 0, samples: [] }
      this.machines.set(id, watched)
    }
    const kept = watched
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
        next: (first) => {
          seen = this.assess(first)
          if (seen != null || stale()) return undefined
          if (
            kept.installedAt != null &&
            this.now() - kept.installedAt < INSTALL_RETRY_MS
          )
            throw new Error(
              kept.installError ??
                'the monitor was installed and has written no reading',
            )
          installing = true
          kept.installedAt = this.now()
          kept.installError = `the monitor’s install did not end in ${timeoutMs / 1000} s`
          return { command: INSTALL_COMMAND, input: INSTALL_SCRIPT }
        },
      })
      if (stale()) return
      if (installing) {
        if (ran !== 'gave-up' && !ran.timedOut)
          kept.installError = installFailure(ran)
        error = kept.installError
      } else if (ran === 'gave-up')
        error = `the machine did not answer in ${timeoutMs / 1000} s`
    } catch (thrown) {
      if (stale()) return
      error = (thrown as Error).message
    }
    if (error == null) delete kept.error
    else kept.error = error
    if (seen != null) this.keep(kept, seen)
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
    )
      watched.samples = []
    const { samples } = watched
    const sample: MonitorSample = {
      at,
      uptime: reading.uptime,
      busySeconds: reading.busySeconds,
      receivedBytes: reading.receivedBytes,
      sentBytes: reading.sentBytes,
    }
    const last = samples.at(-1)
    const base = samples.findLast(
      (other) => sample.uptime - other.uptime >= RATE_SECONDS,
    )
    samples.push(sample)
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
  }

  /** Ends the reads in progress and starts no other. */
  async stop(): Promise<void> {
    this.stopping.abort()
    clearTimeout(this.timer)
    this.options.machines.off('destroying', this.destroying)
    this.options.machines.off('held', this.held)
    await this.running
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
