import { execFile } from 'node:child_process'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { SystemLogLine } from '../shared/api/logs.js'
import type { EngineClock } from './engine.js'
import type { LogOutbox } from './logOutbox.js'

const execFileAsync = promisify(execFile)

/** How often a shipping node reads its engine's `daemon.log` for new lines. */
export const DAEMON_LOG_POLL_MS = 1000
/** The most of `daemon.log` one read takes. */
const READ_CHUNK = 1024 * 1024

/** The engine's `daemon.log` under its home (`daemon.HubRunDir`). */
export function daemonLogPath(engineHome: string): string {
  return path.join(engineHome, 'hub', 'run', 'daemon.log')
}

const LEVELS: Record<string, SystemLogLine['level']> = {
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
}

/** A `daemon.log` line's level, from its `[INFO]`-style tag. */
export function lineLevel(text: string): SystemLogLine['level'] | undefined {
  const tag = /\[(DEBUG|INFO|WARN|ERROR)\]/.exec(text)
  return tag == null ? undefined : LEVELS[tag[1]!]
}

const systemClock: EngineClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

/**
 * A node's system-log lines into its outbox, while the master asks for them
 * (`logs.configure {system: true}`): each masond line, and each new line of
 * the engine's `daemon.log`, followed by byte offset and inode (kept in
 * `log_meta`) and read from the start again when the file is truncated or
 * replaced. Off, it writes nothing.
 */
export class SystemLogCapture {
  private on = false
  private readonly clock: EngineClock
  private timer: unknown
  private counter = 0
  /** Distinguishes this process's masond lines from an earlier one's. */
  private readonly boot: number

  constructor(
    private readonly options: {
      outbox: LogOutbox
      /** The node's mesh name. */
      node: () => string
      role: SystemLogLine['role']
      /** The engine's `daemon.log`; none on a node without an engine. */
      daemonLog?: () => string | undefined
      clock?: EngineClock
      pollMs?: number
    },
  ) {
    this.clock = options.clock ?? systemClock
    this.boot = this.clock.now()
  }

  enabled(): boolean {
    return this.on
  }

  /** Turns shipping on or off; on, the engine's log is followed from where it was left. */
  setEnabled(on: boolean): void {
    if (on === this.on) return
    this.on = on
    if (!on) {
      this.clock.clearTimeout(this.timer)
      this.timer = undefined
      return
    }
    const { outbox } = this.options
    // The first time, only lines written from now on are new.
    if (this.daemonLog() != null && outbox.meta('daemonLogOffset') == null) {
      const file = this.stat()
      outbox.setMeta('daemonLogInode', file?.ino ?? 0)
      outbox.setMeta('daemonLogOffset', file?.size ?? 0)
    }
    this.follow()
  }

  /** One masond line: an outbox row while shipping is on. */
  line(text: string): void {
    if (!this.on) return
    this.counter++
    try {
      this.write('masond', `${this.boot}-${this.counter}`, text)
    } catch {
      // A line that cannot be kept (the database closing) is only printed.
    }
  }

  stop(): void {
    this.setEnabled(false)
  }

  /** Reads the engine's new lines now (each poll calls it). */
  readDaemonLog(): void {
    const file = this.daemonLog()
    if (file == null || !this.on) return
    const { outbox } = this.options
    const stat = this.stat()
    if (stat == null) return
    let offset = Number(outbox.meta('daemonLogOffset') ?? 0)
    if (
      String(stat.ino) !== outbox.meta('daemonLogInode') ||
      stat.size < offset
    ) {
      offset = 0
      outbox.setMeta('daemonLogInode', stat.ino)
      outbox.setMeta('daemonLogOffset', 0)
    }
    if (stat.size <= offset) return
    const length = Math.min(stat.size - offset, READ_CHUNK)
    const buffer = Buffer.alloc(length)
    const fd = openSync(file, 'r')
    let read: number
    try {
      read = readSync(fd, buffer, 0, length, offset)
    } finally {
      closeSync(fd)
    }
    // Only whole lines; the rest waits for its newline.
    let end = buffer.subarray(0, read).lastIndexOf(0x0a)
    if (end < 0) {
      // One line longer than a read is taken as it is.
      if (read < READ_CHUNK) return
      end = read - 1
    }
    let start = 0
    outbox.transaction(() => {
      while (start <= end) {
        const newline = buffer.indexOf(0x0a, start)
        const stop = newline < 0 || newline > end ? end + 1 : newline
        const text = buffer.subarray(start, stop).toString('utf8')
        if (text !== '')
          this.write('engine', `${stat.ino}-${offset + start}`, text)
        start = stop + 1
      }
      outbox.setMeta('daemonLogOffset', offset + end + 1)
    })
  }

  private follow(): void {
    try {
      this.readDaemonLog()
    } catch {
      // The next poll tries again.
    }
    if (!this.on || this.daemonLog() == null) return
    this.timer = this.clock.setTimeout(
      () => this.follow(),
      this.options.pollMs ?? DAEMON_LOG_POLL_MS,
    )
  }

  private daemonLog(): string | undefined {
    return this.options.daemonLog?.()
  }

  private stat(): { ino: number; size: number } | undefined {
    try {
      const stat = statSync(this.daemonLog()!)
      return { ino: stat.ino, size: stat.size }
    } catch {
      return undefined
    }
  }

  private write(
    source: SystemLogLine['source'],
    position: string,
    text: string,
  ): void {
    const node = this.options.node()
    const level = lineLevel(text)
    const line: SystemLogLine = {
      id: `${node}:${source}:${position}`,
      at: new Date(this.clock.now()).toISOString(),
      node,
      role: this.options.role,
      source,
      ...(level == null ? {} : { level }),
      text,
    }
    this.options.outbox.enqueue([
      {
        stream: 'system',
        id: line.id,
        at: this.clock.now(),
        data: JSON.stringify(line),
      },
    ])
  }
}

/** How many of masond's own lines a node keeps in memory, for a foreground node's tail. */
export const RING_LINES = 5000
/** The most of a log file one tail reads, from its end. */
export const TAIL_BYTES = 4 * 1024 * 1024
/** The most journal lines one tail reads. */
export const JOURNAL_LINES = 5000
/** How long `journalctl` may take. */
const JOURNAL_TIMEOUT_MS = 10_000

/** masond's last lines, each with the time it was logged: a foreground node's own log. */
export class SystemLogRing {
  private readonly entries: Array<{ at: number; n: number; text: string }> = []
  private counter = 0

  constructor(
    private readonly size = RING_LINES,
    private readonly now: () => number = Date.now,
  ) {}

  /** One logged message; each of its lines is kept. */
  push(text: string): void {
    const at = this.now()
    for (const line of text.split('\n')) {
      if (line === '') continue
      this.counter++
      this.entries.push({ at, n: this.counter, text: line })
    }
    if (this.entries.length > this.size)
      this.entries.splice(0, this.entries.length - this.size)
  }

  lines(): ReadonlyArray<{ at: number; n: number; text: string }> {
    return this.entries
  }
}

/** `logs.tail`'s query: a system-log read without its node, which the link already names. */
export interface SystemLogTailQuery {
  source?: SystemLogLine['source']
  /** A substring. */
  q?: string
  /** ms since the epoch. */
  since?: number
  until?: number
  /** The opaque cursor of the page before. */
  before?: string
  /** 1–1000. */
  limit: number
}

/** `logs.tail`'s answer. */
export interface SystemLogTailPage {
  lines: SystemLogLine[]
  next?: string
}

/** One line with the key it is ordered and paged by: its time, its source, its place. */
interface TailEntry {
  key: string
  at: number
  line: SystemLogLine
}

const pad = (value: number): string =>
  String(Math.max(0, Math.floor(value))).padStart(15, '0')
const TAIL_KEY = /^\d{15}:[em]:\d{15}$/

/** A tail's cursor: base64url of the last line's key. */
export function encodeTailCursor(key: string): string {
  return Buffer.from(key).toString('base64url')
}

/** A tail cursor's key; throws on anything a tail did not make. */
export function decodeTailCursor(cursor: string): string {
  const key = Buffer.from(cursor, 'base64url').toString()
  if (!TAIL_KEY.test(key))
    throw new TypeError('The cursor is not one this node made')
  return key
}

/** Checks `logs.tail`'s parameters. */
export function asTailQuery(value: unknown): SystemLogTailQuery {
  const input = (value ?? {}) as Record<string, unknown>
  const limit = input.limit
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > 1000
  )
    throw new Error('limit is 1 to 1000')
  const out: SystemLogTailQuery = { limit: limit as number }
  if (input.source != null) {
    if (input.source !== 'masond' && input.source !== 'engine')
      throw new Error('source is masond or engine')
    out.source = input.source
  }
  if (input.q != null) {
    if (typeof input.q !== 'string' || input.q.length > 1000)
      throw new Error('q is text')
    out.q = input.q
  }
  for (const field of ['since', 'until'] as const) {
    const time = input[field]
    if (time == null) continue
    if (typeof time !== 'number' || !Number.isFinite(time))
      throw new Error(`${field} is a time`)
    out[field] = time
  }
  if (input.before != null) {
    if (typeof input.before !== 'string') throw new Error('before is a cursor')
    decodeTailCursor(input.before)
    out.before = input.before
  }
  return out
}

/** The last `bytes` of a file as whole lines, each with its byte offset; none when it is missing. */
function readTail(
  file: string,
  bytes: number,
):
  | {
      lines: Array<{ offset: number; text: string }>
      mtime: number
      ino: number
    }
  | undefined {
  let stat
  try {
    stat = statSync(file)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  const start = Math.max(0, stat.size - bytes)
  const length = stat.size - start
  const buffer = Buffer.alloc(length)
  let read = 0
  const fd = openSync(file, 'r')
  try {
    read = readSync(fd, buffer, 0, length, start)
  } finally {
    closeSync(fd)
  }
  const lines: Array<{ offset: number; text: string }> = []
  let at = 0
  // A read that starts mid-file drops its first, partial line.
  if (start > 0) {
    const newline = buffer.indexOf(0x0a)
    at = newline < 0 ? read : newline + 1
  }
  while (at < read) {
    const newline = buffer.indexOf(0x0a, at)
    const stop = newline < 0 || newline >= read ? read : newline
    const text = buffer.subarray(at, stop).toString('utf8').replace(/\r$/, '')
    if (text !== '') lines.push({ offset: start + at, text })
    at = stop + 1
  }
  return { lines, mtime: stat.mtimeMs, ino: stat.ino }
}

const DAY_MS = 24 * 60 * 60 * 1000
/** `2026/12/02 17:00:38.846110` or `17:00:38.846110`, Go's log prefix, in local time. */
const GO_TIME =
  /^(?:(\d{4})\/(\d{2})\/(\d{2}) )?(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s/
/** A line that begins with an ISO 8601 time. */
const ISO_TIME =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s/

const isoMs = (text: string): number =>
  Date.parse(text.replace(',', '.').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))

/**
 * The times of a log's lines, from the last back: a line's own time when
 * it has one (a date with it, or only the time of day, whose date is the
 * file's last change, one day earlier each time the clock goes back), or
 * else the time of the line after it, the file's last change for the last.
 */
export function lineTimes(texts: string[], mtime: number): number[] {
  const times = new Array<number>(texts.length)
  const lastDay = new Date(mtime)
  let day = new Date(
    lastDay.getFullYear(),
    lastDay.getMonth(),
    lastDay.getDate(),
  ).getTime()
  let after = mtime
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]!
    const iso = ISO_TIME.exec(text)
    if (iso != null && Number.isFinite(isoMs(iso[1]!))) {
      after = isoMs(iso[1]!)
      times[i] = after
      continue
    }
    const go = GO_TIME.exec(text)
    if (go == null) {
      times[i] = after
      continue
    }
    const fraction = Number(`0.${go[7] ?? '0'}`)
    if (go[1] != null) {
      after =
        new Date(
          Number(go[1]),
          Number(go[2]) - 1,
          Number(go[3]),
          Number(go[4]),
          Number(go[5]),
          Number(go[6]),
        ).getTime() + Math.floor(fraction * 1000)
      times[i] = after
      continue
    }
    const at = (): number =>
      new Date(day).setHours(Number(go[4]), Number(go[5]), Number(go[6])) +
      Math.floor(fraction * 1000)
    let time = at()
    // A time of day later than the line after it was the day before.
    for (let guard = 0; time > after + 1000 && guard < 366; guard++) {
      day -= DAY_MS
      day = new Date(
        new Date(day).getFullYear(),
        new Date(day).getMonth(),
        new Date(day).getDate(),
      ).getTime()
      time = at()
    }
    after = time
    times[i] = time
  }
  return times
}

/**
 * A node's own system log, read where it is: masond's lines from
 * `<data>/<role>.log` when it exists (launchd), from the journal of
 * `mason-<role>` under systemd (`INVOCATION_ID` set), or else from the
 * lines this process logged (foreground); and the engine's `daemon.log`.
 * Both are merged by time, filtered, newest first, a page at a time.
 */
export class SystemLogTail {
  constructor(
    private readonly options: {
      data: string
      role: SystemLogLine['role']
      /** The node's mesh name. */
      node: () => string
      ring: SystemLogRing
      /** The engine's home; none on a node without an engine. */
      engineHome?: () => string | undefined
      env?: NodeJS.ProcessEnv
      tailBytes?: number
    },
  ) {}

  /** The node's mesh name, which its lines carry. */
  name(): string {
    return this.options.node()
  }

  /** One page of lines, newest first. */
  async lines(query: SystemLogTailQuery): Promise<SystemLogTailPage> {
    const node = this.options.node()
    const entries: TailEntry[] = []
    if (query.source !== 'engine') entries.push(...(await this.masond(node)))
    if (query.source !== 'masond') entries.push(...this.engine(node))
    const before =
      query.before == null ? undefined : decodeTailCursor(query.before)
    const matching = entries.filter(
      (entry) =>
        (query.since == null || entry.at >= query.since) &&
        (query.until == null || entry.at <= query.until) &&
        (query.q == null || entry.line.text.includes(query.q)) &&
        (before == null || entry.key < before),
    )
    matching.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
    const shown = matching.slice(0, query.limit)
    const last = shown.at(-1)
    return {
      lines: shown.map((entry) => entry.line),
      ...(matching.length > query.limit && last != null
        ? { next: encodeTailCursor(last.key) }
        : {}),
    }
  }

  private entry(
    node: string,
    source: SystemLogLine['source'],
    position: string,
    order: number,
    at: number,
    text: string,
  ): TailEntry {
    const level = lineLevel(text)
    return {
      key: `${pad(at)}:${source === 'engine' ? 'e' : 'm'}:${pad(order)}`,
      at,
      line: {
        id: `${node}:${source}:${position}`,
        at: new Date(at).toISOString(),
        node,
        role: this.options.role,
        source,
        ...(level == null ? {} : { level }),
        text,
      },
    }
  }

  private fileEntries(
    node: string,
    source: SystemLogLine['source'],
    file: string,
    prefix: string,
  ): TailEntry[] | undefined {
    const tail = readTail(file, this.options.tailBytes ?? TAIL_BYTES)
    if (tail == null) return undefined
    const times = lineTimes(
      tail.lines.map((line) => line.text),
      tail.mtime,
    )
    return tail.lines.map((line, i) =>
      this.entry(
        node,
        source,
        `${prefix}${tail.ino}-${line.offset}`,
        line.offset,
        times[i]!,
        line.text,
      ),
    )
  }

  private async masond(node: string): Promise<TailEntry[]> {
    const file = this.fileEntries(
      node,
      'masond',
      path.join(this.options.data, `${this.options.role}.log`),
      'f',
    )
    if (file != null) return file
    const env = this.options.env ?? process.env
    if (env.INVOCATION_ID != null && env.INVOCATION_ID !== '') {
      const journal = await this.journal(node, env)
      if (journal != null) return journal
    }
    return this.options.ring
      .lines()
      .map((line) =>
        this.entry(node, 'masond', `r${line.n}`, line.n, line.at, line.text),
      )
  }

  private async journal(
    node: string,
    env: NodeJS.ProcessEnv,
  ): Promise<TailEntry[] | undefined> {
    let stdout: string
    try {
      stdout = (
        await execFileAsync(
          'journalctl',
          [
            '--unit',
            `mason-${this.options.role}`,
            '--output',
            'short-iso',
            '--no-pager',
            '--lines',
            String(JOURNAL_LINES),
          ],
          {
            env,
            timeout: JOURNAL_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024,
          },
        )
      ).stdout
    } catch {
      return undefined
    }
    const texts: string[] = []
    const times: number[] = []
    for (const raw of stdout.split('\n')) {
      if (raw === '' || raw.startsWith('-- ')) continue
      const match = JOURNAL_LINE.exec(raw)
      if (match == null) continue
      const at = isoMs(match[1]!)
      if (!Number.isFinite(at)) continue
      times.push(at)
      texts.push(match[2]!)
    }
    return texts.map((text, i) =>
      this.entry(node, 'masond', `j${times[i]}-${i}`, i, times[i]!, text),
    )
  }

  private engine(node: string): TailEntry[] {
    const home = this.options.engineHome?.()
    if (home == null) return []
    return this.fileEntries(node, 'engine', daemonLogPath(home), '') ?? []
  }
}

/** A `short-iso` journal line: its time, then the host and the unit's tag, then the text. */
const JOURNAL_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2}))\s+\S+\s+[^:\s]+:\s?(.*)$/
