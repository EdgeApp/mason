import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
  type Stats,
} from 'node:fs'

// Following a log file the engine rotates (`engine/pkg/logger`): at its
// limit the engine renames `<file>` to `<file>.1`, replacing the previous
// one, and starts a new `<file>` whose first line is
// `-- log rotation <run> <count> --`, `run` naming the engine process and
// `count` counting its rotations from 1.

/** What a follower keeps between reads, and across its own restarts. */
export interface FollowState {
  /** The inode of the file it reads; none before its first read. */
  inode?: number
  /** The byte offset it has read to: the start of the next unread line. */
  offset: number
  /** The stamp of the file it reads, unique across files (see `FollowedLine`). */
  file: number
  /** The last rotation marker's run: `''` when the first file it read from its start had none. */
  run?: string
  /** The last rotation marker's count: 0 with run `''`. */
  count?: number
  /** The files it could not read, in all. */
  gaps: number
  /**
   * The first line of the file it reads (up to 256 bytes), once it has one:
   * a file with the saved inode but another first line is a new file that
   * reused the inode (ext4 does once the old one is deleted).
   */
  head?: string
}

/** One line a follower yields. */
export interface FollowedLine {
  text: string
  /**
   * A stamp for the file the line is in: a new one, at least the time and
   * always greater than the last, each time the follower starts a file from
   * its beginning. With `offset` it is unique across files, rotations,
   * truncations, engine restarts and follower restarts.
   */
  file: number
  /** The byte offset of the line's start in its file. */
  offset: number
}

export interface FollowRead {
  lines: FollowedLine[]
  /** The state to keep for the next read, or for a restart. */
  state: FollowState
  /** The files this read found it could not read (its addition to `gaps`). */
  missedFiles: number
  /** The rotation markers this read went past. */
  rotations: number
}

const MARKER = /^-- log rotation (\d+) (\d+) --$/
const CHUNK = 1 << 16

function statOrNull(file: string): Stats | undefined {
  try {
    return statSync(file)
  } catch {
    return undefined
  }
}

/** A file's first line, up to 256 bytes; none before it has one. */
function head(fd: number): string | undefined {
  const start = Buffer.alloc(256)
  const n = readSync(fd, start, 0, start.length, 0)
  const end = start.subarray(0, n).indexOf(0x0a)
  if (end >= 0) return start.subarray(0, end).toString('utf8')
  return n === start.length ? start.toString('utf8') : undefined
}

/**
 * Reads a log file by inode and offset, across the engine's rotations and
 * restarts and its own: up to two rotations between two reads lose
 * nothing; past that the rotation markers count the files it missed. Its
 * user calls `read()` every `LogFollower.INTERVAL_MS`, keeps the state it
 * returns, and logs when `missedFiles` is above 0.
 */
export class LogFollower {
  /** How often its user reads. */
  static readonly INTERVAL_MS = 1000
  private state: FollowState
  /** The file it reads, open between reads. */
  private fd: number | undefined
  private readonly now: () => number

  constructor(
    private readonly path: string,
    state?: FollowState,
    options: { now?: () => number } = {},
  ) {
    this.state = state == null ? { offset: 0, file: 0, gaps: 0 } : { ...state }
    this.now = options.now ?? Date.now
  }

  /** The whole lines written since the last read. */
  read(): FollowRead {
    const gaps = this.state.gaps
    const read = { lines: [] as FollowedLine[], rotations: 0 }
    const current = statOrNull(this.path)
    let moved = false
    if (this.fd != null && current?.ino !== this.state.inode) {
      // Rotated (or removed) since the last read: the rest of the old file
      // through its descriptor, which a rename or a delete leaves readable.
      this.state.offset = this.drain(this.fd, this.state.offset, true, read)
      closeSync(this.fd)
      this.fd = undefined
      moved = true
      // Two rotations: `.1` is neither the old file nor the new one.
      const previous = statOrNull(`${this.path}.1`)
      if (
        current != null &&
        previous != null &&
        previous.ino !== this.state.inode &&
        previous.ino !== current.ino
      )
        this.whole(`${this.path}.1`, read)
    } else if (
      this.fd == null &&
      this.state.inode != null &&
      current?.ino !== this.state.inode
    ) {
      // A restart, or the path was missing at the last read: the rest of
      // `.1` when it is the saved file; otherwise the markers count the gap.
      moved = true
      const previous = statOrNull(`${this.path}.1`)
      if (previous?.ino === this.state.inode) {
        const fd = openSync(`${this.path}.1`, 'r')
        try {
          if (this.same(fd))
            this.state.offset = this.drain(fd, this.state.offset, true, read)
        } finally {
          closeSync(fd)
        }
      }
    }
    if (current != null) {
      if (this.fd == null) {
        const fd = this.open(this.path)
        if (fd != null) {
          this.fd = fd
          const ino = fstatSync(fd).ino
          if (moved || ino !== this.state.inode || !this.same(fd)) {
            this.state.inode = ino
            this.startFile()
          }
        }
      }
      if (this.fd != null) {
        if (fstatSync(this.fd).size < this.state.offset) this.startFile()
        this.state.offset = this.drain(this.fd, this.state.offset, false, read)
        this.state.head ??= head(this.fd)
      }
    }
    return {
      lines: read.lines,
      state: { ...this.state },
      missedFiles: this.state.gaps - gaps,
      rotations: read.rotations,
    }
  }

  /** Closes the file it holds open. */
  close(): void {
    if (this.fd != null) closeSync(this.fd)
    this.fd = undefined
  }

  private open(file: string): number | undefined {
    try {
      return openSync(file, 'r')
    } catch {
      return undefined
    }
  }

  /** Whether fd's file is the one the state names: its first line, when saved, is the same. */
  private same(fd: number): boolean {
    return this.state.head == null || head(fd) === this.state.head
  }

  /** Starts a file from its beginning, under a new stamp. */
  private startFile(): void {
    this.state.offset = 0
    delete this.state.head
    this.state.file = Math.max(this.now(), this.state.file + 1)
  }

  /** Reads all of a file it has not seen (the middle of two rotations). */
  private whole(
    file: string,
    read: Omit<FollowRead, 'state' | 'missedFiles'>,
  ): void {
    const fd = this.open(file)
    if (fd == null) return
    const offset = this.state.offset
    this.startFile()
    try {
      this.drain(fd, 0, true, read)
    } finally {
      closeSync(fd)
      this.state.offset = offset
    }
  }

  /**
   * Reads fd from `from` to its end, yielding its whole lines (and, when
   * the file is done, a last line without its newline), and returns the
   * offset read to.
   */
  private drain(
    fd: number,
    from: number,
    done: boolean,
    read: Omit<FollowRead, 'state' | 'missedFiles'>,
  ): number {
    const chunks: Buffer[] = []
    let position = from
    for (;;) {
      const chunk = Buffer.alloc(CHUNK)
      const n = readSync(fd, chunk, 0, CHUNK, position)
      if (n === 0) break
      chunks.push(chunk.subarray(0, n))
      position += n
    }
    const data = Buffer.concat(chunks)
    let start = 0
    for (;;) {
      const end = data.indexOf(0x0a, start)
      if (end < 0) break
      this.line(data.subarray(start, end).toString('utf8'), from + start, read)
      start = end + 1
    }
    if (done && start < data.length) {
      this.line(data.subarray(start).toString('utf8'), from + start, read)
      start = data.length
    }
    return from + start
  }

  private line(
    text: string,
    offset: number,
    read: Omit<FollowRead, 'state' | 'missedFiles'>,
  ): void {
    const marker = MARKER.exec(text)
    if (marker == null) {
      // A file read from its start without a marker is its engine's first:
      // the next marker of any run counts from it.
      if (offset === 0 && this.state.run == null) {
        this.state.run = ''
        this.state.count = 0
      }
      read.lines.push({ text, file: this.state.file, offset })
      return
    }
    read.rotations++
    const run = marker[1]!
    const count = Number(marker[2])
    if (this.state.run === run) {
      const last = this.state.count ?? 0
      if (count > last + 1) this.state.gaps += count - last - 1
    } else if (this.state.run != null) {
      // Another engine process (a restart): its rotations before this one.
      this.state.gaps += count - 1
    }
    this.state.run = run
    this.state.count = count
  }
}
