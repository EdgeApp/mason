import { execFile } from 'node:child_process'
import { access, readdir, readFile, statfs } from 'node:fs/promises'
import { cpus, loadavg, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Link } from '../link/link.js'
import { cpuBetween, kbpsBetween } from '../master/machines/idle.js'
import type { TestMachineMonitor } from '../shared/api/testMachines.js'
import type { EngineClock } from './engine.js'

/** The link event a node's reading comes in. */
export const NODE_MONITOR = 'node.monitor'
/** How often the CPU counters are looked at: the window of `cpuPeakPercent`. */
const LOOK_MS = 30_000
/** How often everything is read and sent. */
const READ_MS = 120_000
/** How long one of macOS's tools may take. */
const TOOL_TIMEOUT_MS = 10_000

/** What a node sends its master: the figures, and how long ago they were read. */
export type NodeReading = Omit<TestMachineMonitor, 'at'> & { ageMs: number }

/** The CPU counters: the seconds its cores were busy since boot, together. */
export interface CpuCounters {
  cores: number
  busySeconds: number
}

/** What a network card carried since boot. */
export interface CardCounters {
  receivedBytes: number
  sentBytes: number
}

/** All a reading has but the CPU. */
export interface Usage {
  load: number[]
  memoryUsedBytes: number
  memoryTotalBytes: number
  diskUsedBytes: number
  diskTotalBytes: number
  /** The network cards, by name. */
  cards: Map<string, CardCounters>
}

/** Reads this computer; a figure it cannot read rejects. */
export interface NodeReader {
  cpu(): Promise<CpuCounters>
  usage(signal: AbortSignal): Promise<Usage>
}

/** The load averages and the root file system's use; on APFS that is the whole container's. */
async function loadAndDisk(): Promise<
  Pick<Usage, 'load' | 'diskUsedBytes' | 'diskTotalBytes'>
> {
  const { bsize, blocks, bfree } = await statfs('/')
  return {
    load: loadavg(),
    diskUsedBytes: (blocks - bfree) * bsize,
    diskTotalBytes: blocks * bsize,
  }
}

/** Interfaces that are no network card, by name, for a kernel that shows no card. */
const VIRTUAL =
  /^(lo$|docker|podman|veth|br-|virbr|vnet|lxc|lxd|cni|cali|cilium|flannel|vxlan|weave)/

/**
 * Linux, by the same files and meanings as the test VMs' monitor
 * (`monitorScript.ts`). `root`, for tests, stands before `/proc` and `/sys`.
 */
export function linuxReader(root = ''): NodeReader {
  const read = async (file: string): Promise<string> =>
    await readFile(path.join(root, '/proc', file), 'utf8')
  /** The interfaces with this entry in `/sys`. */
  const having = async (entry: string): Promise<Set<string>> => {
    const net = path.join(root, '/sys/class/net')
    const names = await readdir(net).catch((): string[] => [])
    const found = await Promise.all(
      names.map(
        async (name) =>
          await access(path.join(net, name, entry)).then(
            () => true,
            () => false,
          ),
      ),
    )
    return new Set(names.filter((_, at) => found[at]))
  }
  return {
    async cpu(): Promise<CpuCounters> {
      const lines = (await read('stat')).split('\n')
      const total = lines.find((line) => /^cpu\s/.test(line))
      const cores = lines.filter((line) => /^cpu\d+\s/.test(line)).length
      if (total == null || cores === 0) throw new Error('/proc/stat has no CPU')
      const [user, nice, system, , , irq, softirq] = total
        .trim()
        .split(/\s+/)
        .slice(1)
        .map(Number)
      // Hundredths of a second. Waiting for I/O and stolen time are not use.
      const busy = user! + nice! + system! + (irq ?? 0) + (softirq ?? 0)
      return { cores, busySeconds: busy / 100 }
    },
    async usage(): Promise<Usage> {
      const [shared, memory, net, devices] = await Promise.all([
        loadAndDisk(),
        read('meminfo'),
        read('net/dev'),
        having('device'),
      ])
      const bridges = devices.size > 0 ? devices : await having('bridge')
      const kb = new Map(
        [...memory.matchAll(/^(\w+):\s+(\d+)/gm)].map(([, name, value]) => [
          name,
          Number(value),
        ]),
      )
      const total = kb.get('MemTotal')
      if (total == null) throw new Error('/proc/meminfo has no MemTotal')
      const free =
        kb.get('MemAvailable') ??
        ['MemFree', 'Buffers', 'Cached'].reduce(
          (sum, name) => sum + (kb.get(name) ?? 0),
          0,
        )
      const cards: Usage['cards'] = new Map()
      for (const line of net.split('\n')) {
        const colon = line.indexOf(':')
        if (colon < 0) continue
        const name = line.slice(0, colon).trim()
        // A bridge, bond, VLAN or tunnel has no device behind it, and what
        // crosses one crosses a card too. With no card at all, as in a
        // container, the names tell.
        const card =
          devices.size > 0
            ? devices.has(name)
            : !VIRTUAL.test(name) && !bridges.has(name)
        if (!card) continue
        const counters = line
          .slice(colon + 1)
          .trim()
          .split(/\s+/)
          .map(Number)
        cards.set(name, {
          receivedBytes: counters[0]!,
          sentBytes: counters[8]!,
        })
      }
      return {
        ...shared,
        memoryUsedBytes: (total - free) * 1024,
        memoryTotalBytes: total * 1024,
        cards,
      }
    },
  }
}

/** Runs a system tool and answers what it printed. */
export type RunTool = (
  file: string,
  args: string[],
  signal: AbortSignal,
) => Promise<string>

export const runTool = async (
  file: string,
  args: string[],
  signal: AbortSignal,
  timeout = TOOL_TIMEOUT_MS,
): Promise<string> =>
  await new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', env: { LC_ALL: 'C' }, signal, timeout },
      (error, stdout) => {
        if (error == null) resolve(stdout)
        else
          reject(
            new Error(
              error.killed === true
                ? `${file} did not end in ${timeout / 1000} s`
                : `${file} failed: ${error.code ?? error.signal}`,
            ),
          )
      },
    )
  })

/** Memory in use as Activity Monitor counts it, in bytes, from what `vm_stat` prints. */
export function macMemoryUsed(text: string): number {
  const number = (pattern: RegExp, what: string): number => {
    const found = pattern.exec(text)
    if (found == null) throw new Error(`vm_stat gave no ${what}`)
    return Number(found[1])
  }
  const pages = (name: string): number =>
    number(new RegExp(`^${name}:\\s+(\\d+)\\.?$`, 'm'), name)
  return (
    (pages('Anonymous pages') -
      pages('Pages purgeable') +
      pages('Pages wired down') +
      pages('Pages occupied by compressor')) *
    number(/page size of (\d+) bytes/, 'page size')
  )
}

/** The `en` interfaces' counters, from what `netstat -ibn` prints. */
export function macCards(text: string): Usage['cards'] {
  const cards: Usage['cards'] = new Map()
  for (const line of text.split('\n')) {
    // An interface's own row; its addresses' rows count the same bytes again.
    // A star marks one that is down.
    const name = /^(en\d+)\*?\s+\d+\s+<Link#\d+>/.exec(line)?.[1]
    if (name == null) continue
    // Counted from the end, as an interface may have no address:
    // Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll.
    const fields = line.trim().split(/\s+/)
    const receivedBytes = Number(fields.at(-5))
    const sentBytes = Number(fields.at(-2))
    if (!Number.isFinite(receivedBytes) || !Number.isFinite(sentBytes))
      throw new Error(`netstat gave no bytes for ${name}`)
    cards.set(name, { receivedBytes, sentBytes })
  }
  if (cards.size === 0) throw new Error('netstat gave no network card')
  return cards
}

/** macOS: two small processes a reading, and none for the CPU. */
export function macReader(run: RunTool = runTool): NodeReader {
  return {
    async cpu(): Promise<CpuCounters> {
      const all = cpus()
      const busy = all.reduce(
        (sum, { times }) =>
          sum + times.user + times.nice + times.sys + times.irq,
        0,
      )
      return { cores: all.length, busySeconds: busy / 1000 }
    },
    async usage(signal): Promise<Usage> {
      const [shared, memory, net] = await Promise.all([
        loadAndDisk(),
        run('/usr/bin/vm_stat', [], signal),
        run('/usr/sbin/netstat', ['-ibn'], signal),
      ])
      return {
        ...shared,
        memoryUsedBytes: macMemoryUsed(memory),
        memoryTotalBytes: totalmem(),
        cards: macCards(net),
      }
    },
  }
}

/** This system's reader; none on one that Mason cannot read. */
export function readerFor(platform: NodeJS.Platform): NodeReader | undefined {
  if (platform === 'darwin') return macReader()
  return platform === 'linux' ? linuxReader() : undefined
}

/** The process's timers, which do not hold it open, and a clock that never steps. */
const steadyClock: EngineClock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

/** What a test may replace. */
export interface NodeMonitorSettings {
  /** How often the CPU counters are looked at: 30 s. */
  lookMs?: number
  /** How often everything is read and sent, a multiple of `lookMs`: 2 minutes. */
  readMs?: number
  platform?: NodeJS.Platform
  reader?: NodeReader
  clock?: EngineClock
}

const round = (value: number): number => Number(value.toFixed(2))

/**
 * Reads how busy this computer is, and sends it to the master as
 * `node.monitor`: first after 30 seconds, then every 2 minutes, and the
 * latest again on each new link. A master is told its own by `onReading`.
 * CPU and bandwidth are averages since the reading before, measured on a
 * clock that never steps, and `cpuPeakPercent` is the busiest 30 seconds in
 * that time. Nothing is stored.
 */
export class NodeMonitor {
  private readonly clock: EngineClock
  private readonly reader: NodeReader | undefined
  private readonly stopping = new AbortController()
  private timer: unknown
  private running: Promise<void> | undefined
  /** A full reading is due, and waits while a look still runs. */
  private due = false
  /** The last failure was logged, and no reading has succeeded since. */
  private failing = false
  /** The CPU counters at the last look. */
  private looked: (CpuCounters & { uptime: number }) | undefined
  /** Since the last full reading: the busiest window, and whether a CPU counter went back. */
  private peak = 0
  private wentBack = false
  private cards: Usage['cards'] = new Map()
  /** What the cards carried, added up from one reading to the next. */
  private readonly carried = { receivedBytes: 0, sentBytes: 0 }
  /** The last full reading, which the next one's averages are taken from. */
  private base:
    | {
        cpu: { uptime: number; busySeconds: number }
        net: CardCounters & { uptime: number }
      }
    | undefined
  private latest:
    | { figures: Omit<NodeReading, 'ageMs'>; at: number }
    | undefined

  constructor(
    private readonly options: NodeMonitorSettings & {
      link: () => Link | undefined
      /** Told each reading as it is taken, with a link or without one. */
      onReading?: (reading: NodeReading) => void
      log: (line: string) => void
    },
  ) {
    this.clock = options.clock ?? steadyClock
    this.reader =
      options.reader ?? readerFor(options.platform ?? process.platform)
  }

  /** Takes the baseline the first reading is measured from, and starts the timers. */
  start(): void {
    if (this.reader == null) return
    this.due = true
    this.turn(this.reader, false)
    this.wait(this.reader, 0)
  }

  /** The master registered this link: it is sent the latest reading. */
  configured(link: Link): void {
    this.send(link)
  }

  /** Ends the timers and the read in progress; nothing more is sent. */
  async stop(): Promise<void> {
    this.stopping.abort()
    this.clock.clearTimeout(this.timer)
    await this.running
  }

  /** Waits for look `count`: the first is a full reading, and so is each `readMs` after it. */
  private wait(reader: NodeReader, count: number): void {
    const { lookMs = LOOK_MS, readMs = READ_MS } = this.options
    this.timer = this.clock.setTimeout(() => {
      this.wait(reader, count + 1)
      if (count % Math.round(readMs / lookMs) === 0) this.due = true
      this.turn(reader, true)
    }, lookMs)
  }

  /** One look; one still running is not doubled. */
  private turn(reader: NodeReader, sent: boolean): void {
    if (this.running != null) return
    const full = this.due
    this.due = false
    this.running = this.look(reader, full, sent)
      .catch((error: unknown) => {
        if (this.stopping.signal.aborted || this.failing) return
        this.failing = true
        this.options.log(
          `This node's CPU, memory, disk and network could not be read: ${(error as Error).message}`,
        )
      })
      .finally(() => {
        this.running = undefined
      })
  }

  private async look(
    reader: NodeReader,
    full: boolean,
    sent: boolean,
  ): Promise<void> {
    const counters = await reader.cpu()
    const cpu = { ...counters, uptime: this.clock.now() / 1000 }
    const before = this.looked
    this.looked = cpu
    if (before != null) {
      if (cpu.busySeconds < before.busySeconds) this.wentBack = true
      else if (cpu.uptime > before.uptime)
        this.peak = Math.max(this.peak, cpuBetween(before, cpu, cpu.cores))
    }
    if (!full) return
    const { cards, ...usage } = await reader.usage(this.stopping.signal)
    const at = this.clock.now()
    if (this.stopping.signal.aborted) return
    this.failing = false
    // A card that came, went or began again adds nothing this time, so the
    // sum never falls.
    for (const [name, card] of cards) {
      const last = this.cards.get(name)
      if (
        last == null ||
        card.receivedBytes < last.receivedBytes ||
        card.sentBytes < last.sentBytes
      )
        continue
      this.carried.receivedBytes += card.receivedBytes - last.receivedBytes
      this.carried.sentBytes += card.sentBytes - last.sentBytes
    }
    this.cards = cards
    const net = { ...this.carried, uptime: at / 1000 }
    const { base, peak, wentBack } = this
    this.base = { cpu, net }
    this.peak = 0
    this.wentBack = false
    if (!sent) return
    this.latest = {
      at,
      figures: {
        ...usage,
        ...(base != null &&
          !wentBack && {
            cpuPercent: round(cpuBetween(base.cpu, cpu, cpu.cores)),
          }),
        cpuPeakPercent: round(peak),
        ...(base != null && {
          receivedKbps: round(kbpsBetween(base.net, net, 'receivedBytes')),
          sentKbps: round(kbpsBetween(base.net, net, 'sentBytes')),
        }),
      },
    }
    this.options.onReading?.({ ...this.latest.figures, ageMs: 0 })
    this.send(this.options.link())
  }

  private send(link: Link | undefined): void {
    if (this.latest == null || this.stopping.signal.aborted) return
    if (link == null || link.closed) return
    const { figures, at } = this.latest
    const ageMs = Math.round(this.clock.now() - at)
    link.event(NODE_MONITOR, { ...figures, ageMs } satisfies NodeReading)
  }
}
