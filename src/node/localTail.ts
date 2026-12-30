import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  writevSync,
} from 'node:fs'
import path from 'node:path'
import type { LogFlags } from '../master/logs/host.js'

// A short local tail while a node's logs are shipped: the engine rotates its
// daemon.log at half of `tailMb`, and masond's service log (`<data>/<role>.log`,
// which launchd appends to) is trimmed to its last `tailMb`.

const MiB = 1024 * 1024
/** How often the service log is checked. */
export const TRIM_INTERVAL_MS = 60_000

/** The engine as the tail uses it: its state and its admin socket. */
export interface TailEngine {
  status(): { state: string }
  admin(
    method: string,
    requestPath: string,
    options?: { body?: unknown },
  ): Promise<{ status: number; body: string }>
}

export interface TailClock {
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface LocalTailOptions {
  /** The node's data directory, which holds `<role>.log`. */
  dir: string
  role: string
  /** The node's engine, when it runs one. */
  engine: () => TailEngine | undefined
  log: (line: string) => void
  clock?: TailClock
}

/**
 * Trims a file another process appends to (with `O_APPEND`) to its last
 * `keepBytes`, from a line boundary, in place: the tail is read, the file
 * truncated to 0 and the tail written back, so the writer's next line
 * follows it. Answers whether it trimmed.
 */
export function trimToTail(
  file: string,
  keepBytes: number,
  overBytes = 2 * keepBytes,
): boolean {
  let fd: number
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_APPEND)
  } catch {
    return false
  }
  try {
    const size = fstatSync(fd).size
    if (size <= overBytes) return false
    // Read to the end as it stands, then again for what the writer added
    // meanwhile, until nothing is left, and truncate at once: only what
    // another process writes between the last look and the truncation is
    // lost. The parts are never joined on the way: copying the whole tail
    // there takes long enough for the writer to add lines that are then cut.
    // The passes are bounded for a writer faster than the reads, which loses
    // what it adds after the last one.
    // One byte before the tail too, to see whether it starts a line.
    const parts: Buffer[] = []
    let from = Math.max(0, size - keepBytes - 1)
    let end = size
    let length = 0
    for (let pass = 0; pass < 100 && end > from; pass++) {
      const more = Buffer.allocUnsafe(end - from)
      const n = readSync(fd, more, 0, more.length, from)
      parts.push(more.subarray(0, n))
      from += n
      length += n
      end = fstatSync(fd).size
    }
    ftruncateSync(fd, 0)
    // Start at the first line within the last keepBytes, or at that byte
    // when no line starts there.
    const over = Math.max(0, length - keepBytes)
    let skip = over
    let at = 0
    for (const part of parts) {
      const newline = part.indexOf(0x0a, Math.max(0, over - 1 - at))
      if (newline >= 0) {
        skip = at + newline + 1
        break
      }
      at += part.length
    }
    const body: Buffer[] = []
    for (const part of parts) {
      if (skip < part.length) body.push(part.subarray(skip))
      skip = Math.max(0, skip - part.length)
    }
    if (body.length > 0) writevSync(fd, body)
    return true
  } finally {
    closeSync(fd)
  }
}

/**
 * The node's short local tail. `apply` takes the shipping flags: with
 * `system: true` it sets the engine's log limit to `tailMb` MiB / 2 and
 * trims `<role>.log` to `tailMb` MiB every minute once it passes twice
 * that; with `system: false` it sets the limit back to 0 and stops. The
 * limit lives only in the engine's memory, so `engineReady()` (each READY)
 * sends it again.
 */
export class LocalTail {
  private flags: LogFlags | undefined
  private timer: unknown
  private stopped = false
  private sending: Promise<void> = Promise.resolve()
  private readonly clock: TailClock

  constructor(private readonly options: LocalTailOptions) {
    this.clock = options.clock ?? {
      setTimeout: (run, ms): unknown => setTimeout(run, ms).unref(),
      clearTimeout: (handle): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
  }

  /** The service log it trims. */
  get file(): string {
    return path.join(this.options.dir, `${this.options.role}.log`)
  }

  /** The limit the engine should have, in bytes. */
  limit(): number {
    return this.flags?.system === true
      ? Math.floor((this.flags.tailMb * MiB) / 2)
      : 0
  }

  apply(flags: LogFlags): void {
    if (this.stopped) return
    this.flags = { system: flags.system, tailMb: flags.tailMb }
    void this.send()
    if (flags.system) this.schedule()
    else this.cancel()
  }

  /** The engine said READY: it gets the limit again, once `apply` has run. */
  engineReady(): void {
    if (this.stopped || this.flags == null) return
    void this.send()
  }

  /** Trims the service log now, when shipping is on; answers whether it did. */
  trim(): boolean {
    if (this.flags?.system !== true) return false
    const keep = this.flags.tailMb * MiB
    try {
      return trimToTail(this.file, keep)
    } catch (error) {
      this.options.log(
        `logs: cannot trim ${this.file}: ${(error as Error).message}`,
      )
      return false
    }
  }

  /** Waits for the limits sent so far. */
  async settled(): Promise<void> {
    await this.sending
  }

  /** Whether the trim timer is set. */
  trimming(): boolean {
    return this.timer != null
  }

  /** Stops the timer and sends nothing more. */
  stop(): void {
    this.stopped = true
    this.cancel()
  }

  private async send(): Promise<void> {
    const maxBytes = this.limit()
    this.sending = this.sending.then(async () => {
      const engine = this.options.engine()
      if (this.stopped || engine == null) return
      if (engine.status().state !== 'running') return
      try {
        const answer = await engine.admin('PUT', '/v1/logs/limit', {
          body: { maxBytes },
        })
        if (answer.status !== 204)
          this.options.log(
            `logs: the engine refused the log limit: ${answer.status} ${answer.body}`,
          )
      } catch (error) {
        this.options.log(
          `logs: cannot set the engine's log limit: ${(error as Error).message}`,
        )
      }
    })
    await this.sending
  }

  private schedule(): void {
    if (this.timer != null) return
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined
      this.trim()
      if (!this.stopped && this.flags?.system === true) this.schedule()
    }, TRIM_INTERVAL_MS)
  }

  private cancel(): void {
    if (this.timer == null) return
    this.clock.clearTimeout(this.timer)
    this.timer = undefined
  }
}
