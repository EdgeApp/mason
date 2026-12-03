import { closeSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import type { SystemLogLine } from '../shared/api/logs.js'
import type { EngineClock } from './engine.js'
import type { LogOutbox } from './logOutbox.js'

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
