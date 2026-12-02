import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, it } from 'mocha'
import {
  LogFollower,
  type FollowedLine,
  type FollowRead,
  type FollowState,
} from './followLog.js'

let root: string

/** A log written as the engine's logger writes it, with its rotations. */
class EngineLog {
  count = 0
  next = 1
  constructor(
    readonly file: string,
    public run = '111',
  ) {
    writeFileSync(file, '')
  }

  /** Writes n numbered lines. */
  write(n = 1): string[] {
    const lines = Array.from({ length: n }, () => `line ${this.next++}`)
    appendFileSync(this.file, lines.map((l) => l + '\n').join(''))
    return lines
  }

  rotate(): void {
    renameSync(this.file, `${this.file}.1`)
    this.count++
    writeFileSync(this.file, `-- log rotation ${this.run} ${this.count} --\n`)
  }

  /** A new engine process: the same file, appended to, its own count. */
  restart(run: string): void {
    this.run = run
    this.count = 0
  }
}

const texts = (read: FollowRead): string[] => read.lines.map((l) => l.text)
const numbered = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`)

/** Asserts no two lines share a position. */
function unique(lines: FollowedLine[]): void {
  const seen = new Set<string>()
  for (const line of lines) {
    const key = `${line.file}:${line.offset}`
    assert(!seen.has(key), `${key} repeats (${line.text})`)
    seen.add(key)
  }
}

describe('Following a log across the engine’s rotations', function () {
  beforeEach(() => {
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'follow-log-'),
    )
  })

  it('reads appended lines; a partial last line waits for its newline; nothing before the file exists', () => {
    const file = path.join(root, 'daemon.log')
    const follower = new LogFollower(file)
    assert.deepEqual(follower.read().lines, [])
    const log = new EngineLog(file)
    log.write(2)
    appendFileSync(file, 'half')
    const first = follower.read()
    assert.deepEqual(texts(first), ['line 1', 'line 2'])
    assert.deepEqual(
      first.lines.map((l) => l.offset),
      [0, 7],
    )
    assert.equal(first.state.offset, 14)
    appendFileSync(file, ' done\n')
    assert.deepEqual(texts(follower.read()), ['half done'])
    assert.deepEqual(follower.read().lines, [])
    assert.equal(LogFollower.INTERVAL_MS, 1000)
    follower.close()
    follower.close()
  })

  it('across one rotation reads the rest of the old file, then the new one, with no gap or repeat; markers are never yielded', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    const follower = new LogFollower(file)
    log.write(3)
    assert.deepEqual(texts(follower.read()), numbered(1, 3))
    log.write(2)
    log.rotate()
    log.write(2)
    const read = follower.read()
    assert.deepEqual(texts(read), numbered(4, 7))
    assert.equal(read.rotations, 1)
    assert.equal(read.missedFiles, 0)
    assert.equal(read.state.gaps, 0)
    assert.equal(read.state.run, '111')
    assert.equal(read.state.count, 1)
    assert(!texts(read).some((t) => t.startsWith('-- log rotation')))
  })

  it('across two rotations between reads (the old file deleted) reads its rest, all of .1, then the new file', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    const follower = new LogFollower(file)
    log.write(1)
    follower.read()
    log.write(2)
    log.rotate()
    log.write(3)
    log.rotate()
    log.write(1)
    const read = follower.read()
    assert.deepEqual(texts(read), numbered(2, 7))
    assert.equal(read.rotations, 2)
    assert.equal(read.missedFiles, 0)
    unique(read.lines)
    assert.equal(new Set(read.lines.map((l) => l.file)).size, 3)
  })

  it('across four rotations between reads reports missedFiles 2, adds 2 to gaps, and repeats no line', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    const follower = new LogFollower(file)
    log.write(1)
    follower.read()
    log.write(1) // line 2: the rest of the old file
    log.rotate()
    log.write(1) // line 3: missed
    log.rotate()
    log.write(1) // line 4: missed
    log.rotate()
    log.write(1) // line 5: .1
    log.rotate()
    log.write(1) // line 6: the new file
    const read = follower.read()
    assert.deepEqual(texts(read), ['line 2', 'line 5', 'line 6'])
    assert.equal(read.missedFiles, 2)
    assert.equal(read.state.gaps, 2)
    unique(read.lines)
    // The same with a marked first file, and more rotations later.
    log.write(1)
    log.rotate()
    log.rotate()
    log.rotate()
    const again = follower.read()
    assert.deepEqual(texts(again), ['line 7'])
    assert.equal(again.missedFiles, 1)
    assert.equal(again.state.gaps, 3)
  })

  it('an engine restart between rotations is no gap; one whose first marker read is count 3 adds 2', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    for (let i = 0; i < 57; i++) log.rotate()
    const follower = new LogFollower(file)
    log.write(2)
    const first = follower.read()
    assert.deepEqual(texts(first), numbered(1, 2))
    assert.equal(first.state.count, 57)
    const inode = statSync(file).ino
    // A new process reopens the same file with O_APPEND.
    log.restart('222')
    log.write(2)
    assert.equal(statSync(file).ino, inode)
    const same = follower.read()
    assert.deepEqual(texts(same), numbered(3, 4))
    assert.equal(same.lines[0]!.file, first.lines[0]!.file)
    assert(same.lines[0]!.offset > first.lines[1]!.offset)
    log.rotate()
    log.write(1)
    const rotated = follower.read()
    assert.deepEqual(texts(rotated), ['line 5'])
    assert.equal(rotated.missedFiles, 0)
    assert.equal(rotated.state.gaps, 0)
    assert.equal(rotated.state.run, '222')
    // Another restart, whose first marker the follower reads is count 3.
    log.restart('333')
    log.rotate()
    log.rotate()
    log.rotate()
    log.write(1)
    log.rotate()
    log.write(1)
    const restarted = follower.read()
    assert.deepEqual(texts(restarted), ['line 6', 'line 7'])
    assert.equal(restarted.missedFiles, 2)
    assert.equal(restarted.state.gaps, 2)
    unique([
      ...first.lines,
      ...same.lines,
      ...rotated.lines,
      ...restarted.lines,
    ])
  })

  it('a fresh follower takes its first marker as the last and adds nothing; a truncation restarts at 0', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    log.rotate()
    log.rotate()
    log.rotate()
    log.write(3)
    const follower = new LogFollower(file)
    const read = follower.read()
    assert.deepEqual(texts(read), numbered(1, 3))
    assert.equal(read.state.gaps, 0)
    assert.equal(read.state.count, 3)
    truncateSync(file, 0)
    appendFileSync(file, 'after\n')
    const truncated = follower.read()
    assert.deepEqual(texts(truncated), ['after'])
    assert.equal(truncated.lines[0]!.offset, 0)
    assert(truncated.lines[0]!.file > read.lines[0]!.file)
  })

  it('resumes from its returned state: the rest of the file, the rest of .1 when it holds the saved inode, else a gap', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    let follower = new LogFollower(file)
    log.write(2)
    const first = follower.read()
    follower.close()
    // The same file.
    log.write(1)
    follower = new LogFollower(file, first.state)
    const resumed = follower.read()
    assert.deepEqual(texts(resumed), ['line 3'])
    assert.equal(resumed.lines[0]!.file, first.lines[0]!.file)
    follower.close()
    // Rotated once while stopped: the rest of .1, then the new file.
    log.write(1)
    log.rotate()
    log.write(1)
    follower = new LogFollower(file, resumed.state)
    const across = follower.read()
    assert.deepEqual(texts(across), ['line 4', 'line 5'])
    assert.equal(across.lines[0]!.file, first.lines[0]!.file)
    assert.notEqual(across.lines[1]!.file, first.lines[0]!.file)
    assert.equal(across.missedFiles, 0)
    follower.close()
    // Rotated three times while stopped: .1 is not its file.
    log.write(1)
    log.rotate()
    log.write(1)
    log.rotate()
    log.write(1)
    log.rotate()
    log.write(1)
    follower = new LogFollower(file, across.state)
    const gap = follower.read()
    assert.deepEqual(texts(gap), ['line 9'])
    assert.equal(gap.missedFiles, 2)
    follower.close()
    unique([...first.lines, ...resumed.lines, ...across.lines, ...gap.lines])
    // A saved state with the path missing waits for it.
    rmSync(file)
    rmSync(`${file}.1`)
    follower = new LogFollower(file, gap.state)
    assert.deepEqual(follower.read().lines, [])
    log.count++
    writeFileSync(file, `-- log rotation ${log.run} ${log.count} --\n`)
    log.write(1)
    const back = follower.read()
    assert.deepEqual(texts(back), ['line 10'])
    follower.close()
  })

  it('a file that reuses the saved inode with another first line is read from its start under a new stamp', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    log.rotate()
    log.write(3)
    let follower = new LogFollower(file)
    const first = follower.read()
    follower.close()
    assert.equal(first.state.head, '-- log rotation 111 1 --')
    const inode = statSync(file).ino
    // The same inode, rewritten longer than the saved offset, as ext4
    // reuses a deleted file's inode.
    writeFileSync(
      file,
      '-- log rotation 111 9 --\n' +
        'another first line, longer than anything before\n',
    )
    assert.equal(statSync(file).ino, inode)
    follower = new LogFollower(file, first.state)
    const read = follower.read()
    assert.deepEqual(texts(read), [
      'another first line, longer than anything before',
    ])
    assert.equal(read.lines[0]!.offset, 25)
    assert(read.lines[0]!.file > first.lines[0]!.file)
    assert.equal(read.missedFiles, 7)
    follower.close()
    // A first line longer than 256 bytes is its first 256; none before a newline or 256 bytes.
    const long = path.join(root, 'long.log')
    writeFileSync(long, 'z'.repeat(100))
    const waiting = new LogFollower(long)
    assert.equal(waiting.read().state.head, undefined)
    appendFileSync(long, 'z'.repeat(300) + '\n')
    assert.equal(waiting.read().state.head, 'z'.repeat(256))
    waiting.close()
  })

  it('a rotation caught between the rename and the new file is finished at the next read', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    const follower = new LogFollower(file)
    log.write(1)
    follower.read()
    log.write(1)
    renameSync(file, `${file}.1`)
    const between = follower.read()
    assert.deepEqual(texts(between), ['line 2'])
    log.count++
    writeFileSync(file, `-- log rotation ${log.run} ${log.count} --\n`)
    log.write(1)
    const after = follower.read()
    assert.deepEqual(texts(after), ['line 3'])
    assert.equal(after.missedFiles, 0)
    unique([...between.lines, ...after.lines])
  })

  it('positions: the first line after each marker, at the same offset in every file, gets a new file stamp; with the clock stopped it grows by 1', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    const follower = new LogFollower(file, undefined, {
      now: (): number => 5000,
    })
    const all: FollowedLine[] = []
    log.write(1)
    all.push(...follower.read().lines)
    for (let i = 0; i < 4; i++) {
      log.rotate()
      log.write(1)
      all.push(...follower.read().lines)
    }
    log.rotate()
    log.write(1)
    log.rotate()
    log.write(1)
    all.push(...follower.read().lines)
    assert.deepEqual(
      all.map((l) => l.text),
      numbered(1, 7),
    )
    assert.deepEqual(
      all.map((l) => l.file),
      [5000, 5001, 5002, 5003, 5004, 5005, 5006],
    )
    assert.deepEqual(
      new Set(all.slice(1).map((l) => l.offset)),
      new Set([all[1]!.offset]),
    )
    unique(all)
    // A follower restarted without its state, later, starts a new stamp:
    // it reads the file again, under positions of its own.
    const state: FollowState = follower.read().state
    follower.close()
    const fresh = new LogFollower(file, undefined, { now: (): number => 9000 })
    const again = fresh.read()
    assert.deepEqual(texts(again), ['line 7'])
    assert.equal(again.state.file, 9000)
    assert.equal(state.file, 5006)
    unique([...all, ...again.lines])
    fresh.close()
  })

  it('takes at most maxReadBytes a read, going on from there; a line longer than that comes in parts; a fresh follower starts at the first whole line of the last maxReadBytes', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    log.write(9) // 'line 1\n' … 'line 9\n': 7 bytes each, 63 in all
    // The last 20 bytes start inside 'line 7'.
    const fresh = new LogFollower(file, undefined, { maxReadBytes: 20 })
    const first = fresh.read()
    assert.deepEqual(texts(first), numbered(8, 9))
    assert.equal(first.lines[0]!.offset, 49)
    const resumed = new LogFollower(
      file,
      { offset: 0, file: 1, gaps: 0, inode: statSync(file).ino },
      { maxReadBytes: 20 },
    )
    const reads: string[][] = []
    for (let i = 0; i < 5; i++) reads.push(texts(resumed.read()))
    assert.deepEqual(reads, [
      numbered(1, 2),
      numbered(3, 4),
      numbered(5, 6),
      numbered(7, 8),
      numbered(9, 9),
    ])
    appendFileSync(file, `${'x'.repeat(30)}\n`)
    log.write(1)
    for (const follower of [fresh, resumed]) {
      assert.deepEqual(texts(follower.read()), ['x'.repeat(20)])
      assert.deepEqual(texts(follower.read()), ['x'.repeat(10), 'line 10'])
      follower.close()
    }
  })

  it('the rest of a rotated-away file is bounded by maxReadBytes too: its last whole lines are read, the bytes before them counted as skipped, its marker kept', () => {
    const file = path.join(root, 'daemon.log')
    const log = new EngineLog(file)
    log.write(1)
    const held = new LogFollower(file, undefined, { maxReadBytes: 30 })
    const first = held.read()
    assert.deepEqual(texts(first), ['line 1'])
    assert.equal(first.skippedBytes, 0)
    // Rotation was off: the file grows past the limit, then is rotated away.
    log.write(9) // 'line 2' … 'line 10' at 7 … 69
    log.rotate()
    log.write(1)
    // Held open, and resumed after a restart from the saved state: the last
    // 30 bytes start inside 'line 6', so the rest is 'line 7' … 'line 10'.
    const resumed = new LogFollower(file, first.state, { maxReadBytes: 30 })
    for (const follower of [held, resumed]) {
      const rest = follower.read()
      assert.deepEqual(texts(rest), numbered(7, 10))
      assert.equal(rest.lines[0]!.offset, 42)
      assert.equal(rest.skippedBytes, 42 - 7)
      assert.equal(rest.missedFiles, 0)
      assert.deepEqual(texts(follower.read()), ['line 11'])
      follower.close()
    }
    // The middle of two rotations, past the limit: its marker is still
    // counted, so the next one is no gap.
    const other = path.join(root, 'other.log')
    const second = new EngineLog(other)
    second.write(1)
    const follower = new LogFollower(other, undefined, { maxReadBytes: 30 })
    assert.deepEqual(texts(follower.read()), ['line 1'])
    second.rotate()
    second.write(9) // 'line 2' … 'line 10' after the 25-byte marker
    second.rotate()
    const across = follower.read()
    assert.deepEqual(texts(across), numbered(7, 10))
    assert.equal(across.skippedBytes, 60 - 25)
    assert.equal(across.rotations, 2)
    assert.equal(across.missedFiles, 0)
    follower.close()
  })
})
