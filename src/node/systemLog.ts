import { execFile } from 'node:child_process'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { SystemLogLine } from '../shared/api/logs.js'
import { systemClock, type EngineClock } from './engine.js'
import { LogFollower, type FollowState } from './followLog.js'
import type { LogOutbox } from './logOutbox.js'

const execFileAsync = promisify(execFile)

/** How often a shipping node reads its engine's `daemon.log` for new lines. */
export const DAEMON_LOG_POLL_MS = LogFollower.INTERVAL_MS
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

/**
 * A node's system-log lines into its outbox, while the master asks for them
 * (`logs.configure {system: true}`): each masond line, and each new line of
 * the engine's `daemon.log`, followed by `LogFollower` across the engine's
 * rotations, truncations and restarts (its state kept in `log_meta`). An
 * engine line's id is the follower's file stamp and offset, so no id
 * repeats when the engine rotates or the filesystem reuses an inode. Off,
 * it writes nothing.
 */
export class SystemLogCapture {
  private on = false
  private readonly clock: EngineClock
  private timer: unknown
  private counter = 0
  /** Distinguishes this process's masond lines from an earlier one's. */
  private readonly boot: number
  /** The follower of `daemon.log` while shipping is on, and the path it follows. */
  private follower: { path: string; follow: LogFollower } | undefined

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
      /**
       * On the master, at the send queue's bound: whether to drop this line
       * (counted by the bound). The follower still moves past it.
       */
      drop?: () => boolean
      /** Says when the follower missed rotated files or skipped bytes of one. */
      log?: (message: string) => void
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
      this.closeFollower()
      return
    }
    const { outbox } = this.options
    // The first time, only lines written from now on are new.
    if (this.daemonLog() != null && outbox.meta('daemonLogFollow') == null) {
      const file = this.stat()
      const state: FollowState = {
        ...(file == null ? {} : { inode: file.ino }),
        offset: file?.size ?? 0,
        file: this.clock.now(),
        gaps: 0,
      }
      outbox.setMeta('daemonLogFollow', JSON.stringify(state))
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
    if (this.follower?.path !== file) {
      this.closeFollower()
      const saved = outbox.meta('daemonLogFollow')
      this.follower = {
        path: file,
        follow: new LogFollower(
          file,
          saved == null ? undefined : (JSON.parse(saved) as FollowState),
          { now: (): number => this.clock.now(), maxReadBytes: READ_CHUNK },
        ),
      }
    }
    let read: ReturnType<LogFollower['read']>
    try {
      read = this.follower.follow.read()
      outbox.transaction(() => {
        for (const line of read.lines)
          if (line.text !== '')
            this.write('engine', `${line.file}:${line.offset}`, line.text)
        outbox.setMeta('daemonLogFollow', JSON.stringify(read.state))
      })
    } catch (error) {
      // Not kept: the next read starts again from the state last kept.
      this.closeFollower()
      throw error
    }
    if (read.missedFiles > 0)
      this.options.log?.(
        `daemon.log rotated ${read.missedFiles} more times than the follower could read; those files' lines were not read`,
      )
    if (read.skippedBytes > 0)
      this.options.log?.(
        `${read.skippedBytes} bytes of a rotated daemon.log were not read: more was left than one read takes`,
      )
  }

  private closeFollower(): void {
    this.follower?.follow.close()
    this.follower = undefined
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
    if (this.options.drop?.() === true) return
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
/** The most slices of each source one page reads while its filters match fewer than its limit. */
export const TAIL_SLICES = 8
/** After this long, a page that has read a slice answers with what it has and a cursor. */
const TAIL_BUDGET_MS = 2_000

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
  /** Where a slice that holds this line ends in its source: a file's offset past it, a journal entry's µs. */
  end?: number
}

/** One source's lines of a read, and where an older slice of it ends. */
interface SourceRead {
  entries: TailEntry[]
  /** `f<inode>-<offset>` for a file, `j<µs>` for the journal; none for the ring. */
  prefix?: string
  /** The position of its oldest line read: where the next slice ends when none of these is needed again. */
  start?: number
  /** Whether the source has lines older than this slice: a file read from past its start, a journal read of `JOURNAL_LINES`. */
  more?: boolean
}

const pad = (value: number, width = 15): string =>
  String(Math.max(0, Math.floor(value))).padStart(width, '0')
/** A line's key: its time (ms), its source, its place in it (a file offset, a journal µs, a ring number). */
const TAIL_KEY = /^\d{15}:[em]:\d{20}$/
/** A source's slice end in a cursor: a file's `f<inode>-<offset>`, the journal's `j<µs>`. */
const SLICE_END = /^(?:f\d+-\d+|j\d+)$/

/** A tail's cursor: the last line's key, and where each source's next slice ends. */
export interface TailCursor {
  key: string
  masond?: string
  engine?: string
}

/** A tail's cursor, opaque: base64url of the last line's key and each source's slice end. */
export function encodeTailCursor(
  key: string,
  ends: { masond?: string; engine?: string } = {},
): string {
  return Buffer.from(
    [key, ends.masond ?? '', ends.engine ?? ''].join('|'),
  ).toString('base64url')
}

/** A tail cursor's parts; throws on anything a tail did not make. */
export function decodeTailCursor(cursor: string): TailCursor {
  const [key = '', masond = '', engine = '', ...rest] = Buffer.from(
    cursor,
    'base64url',
  )
    .toString()
    .split('|')
  if (
    !TAIL_KEY.test(key) ||
    rest.length > 0 ||
    (masond !== '' && !SLICE_END.test(masond)) ||
    (engine !== '' && !SLICE_END.test(engine))
  )
    throw new TypeError('The cursor is not one this node made')
  return {
    key,
    ...(masond === '' ? {} : { masond }),
    ...(engine === '' ? {} : { engine }),
  }
}

/** A cursor's file slice end, `f<inode>-<offset>`, as numbers. */
function fileEnd(
  end: string | undefined,
): { ino: number; offset: number } | undefined {
  const match = end == null ? null : /^f(\d+)-(\d+)$/.exec(end)
  return match == null
    ? undefined
    : { ino: Number(match[1]), offset: Number(match[2]) }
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

/**
 * The last `bytes` of a file before `end` (its end when `end` is not given
 * or names another inode) as whole lines, each with its byte offset and the
 * offset past it; none when it is missing. `start` is the offset of its
 * first whole line.
 */
function readTail(
  file: string,
  bytes: number,
  end?: { ino: number; offset: number },
):
  | {
      lines: Array<{ offset: number; next: number; text: string }>
      mtime: number
      ino: number
      start: number
      /** Whether the read stops before the file's end. */
      windowed: boolean
    }
  | undefined {
  let stat
  try {
    stat = statSync(file)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  const stop =
    end != null && end.ino === stat.ino
      ? Math.min(end.offset, stat.size)
      : stat.size
  const start = Math.max(0, stop - bytes)
  const length = stop - start
  const buffer = Buffer.alloc(length)
  let read = 0
  const fd = openSync(file, 'r')
  try {
    read = readSync(fd, buffer, 0, length, start)
  } finally {
    closeSync(fd)
  }
  const lines: Array<{ offset: number; next: number; text: string }> = []
  let at = 0
  // A read that starts mid-file drops its first, partial line.
  if (start > 0) {
    const newline = buffer.indexOf(0x0a)
    at = newline < 0 || newline >= read ? read : newline + 1
  }
  const first = start + at
  while (at < read) {
    const newline = buffer.indexOf(0x0a, at)
    const lineEnd = newline < 0 || newline >= read ? read : newline
    const text = buffer
      .subarray(at, lineEnd)
      .toString('utf8')
      .replace(/\r$/, '')
    if (text !== '')
      lines.push({ offset: start + at, next: start + lineEnd + 1, text })
    at = lineEnd + 1
  }
  return {
    lines,
    mtime: stat.mtimeMs,
    ino: stat.ino,
    start: first,
    windowed: stop < stat.size,
  }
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

  /**
   * One page of lines, newest first. A read after a cursor takes only the
   * slice of each source before it: a file's last `tailBytes` before the
   * cursor's offset in it, the journal's last lines until its time. While
   * the filters match fewer lines than the limit and a source has older
   * lines, the page reads the slices before, up to `TAIL_SLICES` reads and
   * `TAIL_BUDGET_MS`, then answers with a cursor where it stopped, so
   * every older line is still a page away (4.harness-review.1).
   */
  async lines(query: SystemLogTailQuery): Promise<SystemLogTailPage> {
    const started = Date.now()
    const lines: SystemLogLine[] = []
    let before = query.before
    for (let slice = 0; ; slice++) {
      const page = await this.slice({
        ...query,
        limit: query.limit - lines.length,
        ...(before == null ? {} : { before }),
      })
      lines.push(...page.lines)
      if (page.next == null) return { lines }
      if (
        lines.length >= query.limit ||
        slice + 1 >= TAIL_SLICES ||
        Date.now() - started >= TAIL_BUDGET_MS
      )
        return { lines, next: page.next }
      before = page.next
    }
  }

  /**
   * The lines of one slice of each source, newest first. A source with
   * older lines than its slice bounds what the page may show: below the
   * oldest of its lines read, the other sources' lines wait for its next
   * slice, and the cursor then ends at that line.
   */
  private async slice(query: SystemLogTailQuery): Promise<SystemLogTailPage> {
    const node = this.options.node()
    const cursor =
      query.before == null ? undefined : decodeTailCursor(query.before)
    const reads: Partial<Record<SystemLogLine['source'], SourceRead>> = {}
    if (query.source !== 'engine')
      reads.masond = await this.masond(node, query, cursor)
    if (query.source !== 'masond') reads.engine = this.engine(node, cursor)
    const before = cursor?.key
    const unseen = (entry: TailEntry): boolean =>
      before == null || entry.key < before
    // The lowest key every source has been read down to.
    let floor: string | undefined
    for (const read of Object.values(reads)) {
      if (read?.more !== true) continue
      let oldest: string | undefined
      for (const entry of read.entries)
        if (unseen(entry) && (oldest == null || entry.key < oldest))
          oldest = entry.key
      // A slice with nothing before the cursor: nothing is known below it.
      const bound = oldest ?? before
      if (bound != null && (floor == null || bound > floor)) floor = bound
    }
    const entries = [
      ...(reads.masond?.entries ?? []),
      ...(reads.engine?.entries ?? []),
    ]
    const matching = entries.filter(
      (entry) =>
        (query.since == null || entry.at >= query.since) &&
        (query.until == null || entry.at <= query.until) &&
        (query.q == null || entry.line.text.includes(query.q)) &&
        unseen(entry) &&
        (floor == null || entry.key >= floor),
    )
    matching.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
    const shown = matching.slice(0, query.limit)
    const lines = shown.map((entry) => entry.line)
    // A full page ends at its last line; a short one where a source's read stopped.
    const key = matching.length > query.limit ? shown.at(-1)?.key : floor
    if (key == null) return { lines }
    const ends: { masond?: string; engine?: string } = {}
    for (const source of ['masond', 'engine'] as const) {
      const end = sliceEnd(reads[source], key)
      if (end != null) ends[source] = end
    }
    return { lines, next: encodeTailCursor(key, ends) }
  }

  private entry(
    node: string,
    source: SystemLogLine['source'],
    position: string,
    order: number,
    at: number,
    text: string,
    end?: number,
  ): TailEntry {
    const level = lineLevel(text)
    return {
      key: `${pad(at)}:${source === 'engine' ? 'e' : 'm'}:${pad(order, 20)}`,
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
      ...(end == null ? {} : { end }),
    }
  }

  private fileRead(
    node: string,
    source: SystemLogLine['source'],
    file: string,
    prefix: string,
    cursor: TailCursor | undefined,
  ): SourceRead | undefined {
    const tail = readTail(
      file,
      this.options.tailBytes ?? TAIL_BYTES,
      fileEnd(cursor?.[source]),
    )
    if (tail == null) return undefined
    // A slice that stops before the file's end dates its last lines by
    // the cursor's line, which is the one after them, not by the file's
    // last change.
    const times = lineTimes(
      tail.lines.map((line) => line.text),
      tail.windowed && cursor != null
        ? Number(cursor.key.slice(0, 15))
        : tail.mtime,
    )
    return {
      entries: tail.lines.map((line, i) =>
        this.entry(
          node,
          source,
          `${prefix}${tail.ino}-${line.offset}`,
          line.offset,
          times[i]!,
          line.text,
          line.next,
        ),
      ),
      prefix: `f${tail.ino}-`,
      start: tail.start,
      // A slice with no whole line (one longer than a read) is where the read stops.
      more: tail.start > 0 && tail.lines.length > 0,
    }
  }

  private async masond(
    node: string,
    query: SystemLogTailQuery,
    cursor: TailCursor | undefined,
  ): Promise<SourceRead> {
    const file = this.fileRead(
      node,
      'masond',
      path.join(this.options.data, `${this.options.role}.log`),
      'f',
      cursor,
    )
    if (file != null) return file
    const env = this.options.env ?? process.env
    if (env.INVOCATION_ID != null && env.INVOCATION_ID !== '') {
      // Under systemd but not as mason-<role> (a CI runner's job): no
      // entries, so the ring. A page after a journal page stays on it.
      const fromJournal = cursor?.masond?.startsWith('j') === true
      const journal = await this.journal(node, env, query, cursor)
      if (journal != null && (journal.entries.length > 0 || fromJournal))
        return journal
    }
    return {
      entries: this.options.ring
        .lines()
        .map((line) =>
          this.entry(node, 'masond', `r${line.n}`, line.n, line.at, line.text),
        ),
    }
  }

  /**
   * The journal of `mason-<role>`, its last `JOURNAL_LINES` entries until
   * the cursor's (and `until`'s) time and from `since`'s, each keyed by its
   * own time in µs, so a line keeps its key from page to page.
   */
  private async journal(
    node: string,
    env: NodeJS.ProcessEnv,
    query: SystemLogTailQuery,
    cursor: TailCursor | undefined,
  ): Promise<SourceRead | undefined> {
    const ends: number[] = []
    const end = cursor?.masond
    if (end?.startsWith('j') === true) ends.push(Number(end.slice(1)))
    if (query.until != null) ends.push(Math.floor(query.until) * 1000 + 999)
    const range: string[] = []
    if (query.since != null)
      range.push('--since', journalTime(Math.ceil(query.since) * 1000))
    if (ends.length > 0) range.push('--until', journalTime(Math.min(...ends)))
    let stdout: string
    try {
      stdout = (
        await execFileAsync(
          'journalctl',
          [
            '--unit',
            `mason-${this.options.role}`,
            '--output',
            'json',
            '--output-fields',
            'MESSAGE',
            '--no-pager',
            '--lines',
            String(JOURNAL_LINES),
            ...range,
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
    const entries: TailEntry[] = []
    let start: number | undefined
    let count = 0
    for (const raw of stdout.split('\n')) {
      if (raw.startsWith('{')) count++
      const entry = journalEntry(raw)
      if (entry == null) continue
      start = Math.min(start ?? entry.us, entry.us)
      entries.push(
        this.entry(
          node,
          'masond',
          `j${entry.us}`,
          entry.us,
          Math.floor(entry.us / 1000),
          entry.text,
          entry.us,
        ),
      )
    }
    // No entries before the cursor's time: the next slice ends there still.
    if (start == null && end?.startsWith('j') === true)
      start = Number(end.slice(1))
    return {
      entries,
      prefix: 'j',
      ...(start == null ? {} : { start }),
      more: count >= JOURNAL_LINES && entries.length > 0,
    }
  }

  private engine(node: string, cursor: TailCursor | undefined): SourceRead {
    const home = this.options.engineHome?.()
    if (home == null) return { entries: [] }
    return (
      this.fileRead(node, 'engine', daemonLogPath(home), '', cursor) ?? {
        entries: [],
      }
    )
  }
}

/**
 * Where a source's next slice ends for a page after `key`: past its newest
 * line still to come (a key below it), or, with none, before its oldest
 * line read; none for the ring, which is read whole.
 */
function sliceEnd(
  read: SourceRead | undefined,
  key: string,
): string | undefined {
  if (read?.prefix == null) return undefined
  let end: number | undefined
  for (const entry of read.entries)
    if (entry.key < key && entry.end != null)
      end = Math.max(end ?? entry.end, entry.end)
  end ??= read.start
  return end == null ? undefined : `${read.prefix}${end}`
}

/** A time in µs as journalctl's `@<seconds>.<µs>`. */
function journalTime(us: number): string {
  const whole = Math.max(0, Math.floor(us))
  return `@${Math.floor(whole / 1e6)}.${String(whole % 1e6).padStart(6, '0')}`
}

/** One `--output json` journal line: its time in µs and its message; undefined for anything else. */
function journalEntry(raw: string): { us: number; text: string } | undefined {
  if (raw.trim() === '') return undefined
  let parsed: { __REALTIME_TIMESTAMP?: unknown; MESSAGE?: unknown }
  try {
    parsed = JSON.parse(raw) as typeof parsed
  } catch {
    return undefined
  }
  const us = Number(parsed.__REALTIME_TIMESTAMP)
  if (!Number.isSafeInteger(us) || us <= 0) return undefined
  const message = parsed.MESSAGE
  const text =
    typeof message === 'string'
      ? message
      : Array.isArray(message) &&
          message.every((byte) => Number.isInteger(byte))
        ? Buffer.from(message as number[]).toString('utf8')
        : undefined
  if (text == null) return undefined
  return { us, text: text.replace(/\n+$/, '') }
}
