import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import type { SystemLogLine } from '../shared/api/logs.js'
import type { EngineClock } from './engine.js'
import { memoryLogsDb } from './logsDb.js'
import { LogOutbox } from './logOutbox.js'
import { daemonLogPath, lineLevel, SystemLogCapture } from './systemLog.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'syslog-'))

/** A clock whose timers fire when the test says. */
class ManualClock implements EngineClock {
  at = 1_764_000_000_000
  timers = new Set<{ run: () => void }>()
  now(): number {
    return this.at
  }
  setTimeout(run: () => void): unknown {
    const timer = { run }
    this.timers.add(timer)
    return timer
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as { run: () => void })
  }
  tick(): void {
    const due = [...this.timers]
    this.timers.clear()
    for (const timer of due) timer.run()
  }
}

const lines = (outbox: LogOutbox): SystemLogLine[] =>
  outbox.batch(1000, Infinity).map((row) => {
    assert.equal(row.stream, 'system')
    return JSON.parse(row.data) as SystemLogLine
  })

describe('SystemLogCapture', () => {
  it('reads a line’s level and finds the engine’s daemon.log', () => {
    assert.equal(lineLevel('15:00:21.117727 [INFO] lease 1'), 'info')
    assert.equal(lineLevel('[DEBUG] x'), 'debug')
    assert.equal(lineLevel('[WARN] x'), 'warn')
    assert.equal(lineLevel('[ERROR] x'), 'error')
    assert.equal(lineLevel('plain'), undefined)
    assert.equal(
      daemonLogPath('/h'),
      path.join('/h', 'hub', 'run', 'daemon.log'),
    )
  })

  it('is off by default; on, masond lines and new daemon.log lines become system rows; off stops it', () => {
    const home = root()
    const file = daemonLogPath(home)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '10:00:00.000000 [INFO] before shipping\n')
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const clock = new ManualClock()
    const capture = new SystemLogCapture({
      outbox,
      node: (): string => 'w1',
      role: 'worker',
      daemonLog: (): string => file,
      clock,
    })
    capture.line('Mason 1.2.2 worker')
    assert.equal(capture.enabled(), false)
    assert.equal(outbox.count(), 0)
    capture.setEnabled(true)
    capture.setEnabled(true)
    capture.line('engine: running (PID 7)')
    appendFileSync(
      file,
      '10:00:01.000000 [WARN] one\n10:00:02.000000 [ERROR] two\npartial',
    )
    clock.tick()
    const got = lines(outbox)
    assert.equal(got.length, 3)
    assert.deepEqual(got[0], {
      id: got[0]!.id,
      at: new Date(clock.at).toISOString(),
      node: 'w1',
      role: 'worker',
      source: 'masond',
      text: 'engine: running (PID 7)',
    })
    assert.match(got[0]!.id, /^w1:masond:\d+-1$/)
    assert.deepEqual(
      got.slice(1).map((line) => [line.source, line.level, line.text]),
      [
        ['engine', 'warn', '10:00:01.000000 [WARN] one'],
        ['engine', 'error', '10:00:02.000000 [ERROR] two'],
      ],
    )
    assert.match(got[1]!.id, /^w1:engine:\d+-\d+$/)
    // The partial line waits for its newline.
    appendFileSync(file, ' line\n')
    clock.tick()
    assert.deepEqual(lines(outbox).at(-1)!.text, 'partial line')
    // Off: nothing more, and no timer.
    capture.setEnabled(false)
    capture.line('ignored')
    appendFileSync(file, 'later\n')
    capture.readDaemonLog()
    assert.equal(outbox.count(), 4)
    assert.equal(clock.timers.size, 0)
    // On again, it continues from where it stopped.
    capture.setEnabled(true)
    assert.deepEqual(lines(outbox).at(-1)!.text, 'later')
    capture.stop()
  })

  it('reads from the start again after a truncation or a new file, and keeps its place in log_meta', () => {
    const home = root()
    const file = daemonLogPath(home)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'old line one\nold line two\n')
    const outbox = new LogOutbox(memoryLogsDb('host'))
    const clock = new ManualClock()
    const capture = new SystemLogCapture({
      outbox,
      node: (): string => 'h1',
      role: 'host',
      daemonLog: (): string => file,
      clock,
    })
    capture.setEnabled(true)
    assert.equal(outbox.count(), 0)
    // Truncated: shorter than the offset, read from 0.
    writeFileSync(file, 'new\n')
    clock.tick()
    assert.deepEqual(
      lines(outbox).map((line) => line.text),
      ['new'],
    )
    assert.equal(outbox.meta('daemonLogOffset'), '4')
    // Replaced by a new file (another inode): read from 0.
    renameSync(file, `${file}.1`)
    writeFileSync(file, 'rotated\n')
    clock.tick()
    assert.deepEqual(lines(outbox).at(-1)!.text, 'rotated')
    // A line longer than a read is taken in pieces.
    appendFileSync(file, 'x'.repeat(1024 * 1024 + 10))
    clock.tick()
    clock.tick()
    assert.equal(outbox.count(), 3)
    assert.equal(lines(outbox).at(-1)!.text.length, 1024 * 1024)
    capture.stop()
    // A new capture over the same outbox carries on from the stored place.
    appendFileSync(file, '\nafter restart\n')
    const again = new SystemLogCapture({
      outbox,
      node: (): string => 'h1',
      role: 'host',
      daemonLog: (): string => file,
      clock,
    })
    again.setEnabled(true)
    assert.deepEqual(
      lines(outbox)
        .slice(3)
        .map((line) => line.text),
      ['x'.repeat(10), 'after restart'],
    )
    again.stop()
  })

  it('a node without an engine ships masond lines only, and a line it cannot keep is dropped', () => {
    const db = memoryLogsDb('worker')
    const outbox = new LogOutbox(db)
    const capture = new SystemLogCapture({
      outbox,
      node: (): string => 'w2',
      role: 'worker',
    })
    capture.setEnabled(true)
    capture.line('hello')
    capture.readDaemonLog()
    assert.equal(outbox.count(), 1)
    db.close()
    capture.line('after close')
    capture.stop()
    // An engine whose daemon.log is not there yet: it is read once it is.
    const home = root()
    const file = daemonLogPath(home)
    const waiting = new LogOutbox(memoryLogsDb('worker'))
    const clock = new ManualClock()
    const early = new SystemLogCapture({
      outbox: waiting,
      node: (): string => 'w3',
      role: 'worker',
      daemonLog: (): string => file,
      clock,
    })
    early.setEnabled(true)
    clock.tick()
    assert.equal(waiting.count(), 0)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'first\n')
    clock.tick()
    assert.deepEqual(
      lines(waiting).map((line) => line.text),
      ['first'],
    )
    rmSync(file)
    clock.tick()
    early.stop()
  })
})
