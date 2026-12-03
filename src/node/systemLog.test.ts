import assert from 'node:assert/strict'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  utimesSync,
  mkdtempSync,
  readFileSync,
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
import {
  asTailQuery,
  daemonLogPath,
  decodeTailCursor,
  encodeTailCursor,
  lineLevel,
  lineTimes,
  SystemLogCapture,
  SystemLogRing,
  SystemLogTail,
} from './systemLog.js'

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

describe('SystemLogTail', () => {
  const at = (h: number, m: number, s: number): number =>
    new Date(2026, 11, 2, h, m, s).getTime()

  it('keeps the last lines in its ring, each line of a message, with its time', () => {
    let now = 1000
    const ring = new SystemLogRing(3, () => now)
    ring.push('one')
    now = 2000
    ring.push('two\nthree\n')
    ring.push('four')
    assert.deepEqual(
      ring.lines().map((line) => [line.n, line.at, line.text]),
      [
        [2, 2000, 'two'],
        [3, 2000, 'three'],
        [4, 2000, 'four'],
      ],
    )
    assert.equal(new SystemLogRing().lines().length, 0)
  })

  it('dates a log’s times of day back from its last change, and gives a line without a time the next one’s', () => {
    const mtime = at(0, 0, 30)
    const times = lineTimes(
      [
        '2026/12/01 08:00:00.000000 [WARN] dated',
        '23:59:58.500000 [INFO] before midnight',
        'a continuation',
        '00:00:10.250000 [INFO] after midnight',
        `${new Date(at(0, 0, 20)).toISOString()} iso`,
        'no time at all',
      ],
      mtime,
    )
    assert.deepEqual(times, [
      new Date(2026, 11, 1, 8, 0, 0).getTime(),
      new Date(2026, 11, 1, 23, 59, 58).getTime() + 500,
      at(0, 0, 10) + 250,
      at(0, 0, 10) + 250,
      at(0, 0, 20),
      mtime,
    ])
    assert.deepEqual(lineTimes([], mtime), [])
  })

  it('checks logs.tail’s query and its cursor', () => {
    assert.deepEqual(asTailQuery({ limit: 5 }), { limit: 5 })
    assert.deepEqual(
      asTailQuery({
        limit: 1000,
        source: 'engine',
        q: 'x',
        since: 1,
        until: 2,
        before: encodeTailCursor(
          `${'1'.padStart(15, '0')}:e:${'2'.padStart(15, '0')}`,
        ),
      }).source,
      'engine',
    )
    for (const bad of [
      undefined,
      { limit: 0 },
      { limit: 1001 },
      { limit: 1.5 },
      { limit: 1, source: 'kernel' },
      { limit: 1, q: 7 },
      { limit: 1, since: 'now' },
      { limit: 1, until: Infinity },
      { limit: 1, before: 7 },
      { limit: 1, before: 'bm90IGEga2V5' },
    ])
      assert.throws(() => asTailQuery(bad), JSON.stringify(bad))
    assert.throws(() => decodeTailCursor('!!'), /not one this node made/)
  })

  it('reads the foreground ring and the engine’s daemon.log, merged newest first, filtered and paged with no gap or repeat', async () => {
    const dir = root()
    const home = path.join(dir, 'engine-home')
    const file = daemonLogPath(home)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(
      file,
      [
        '10:00:01.000000 [INFO] engine ready',
        '10:00:03.000000 [WARN] engine slow',
        '10:00:05.000000 [ERROR] engine listening failed',
        '',
      ].join('\n'),
    )
    utimesSync(file, new Date(at(10, 0, 6)), new Date(at(10, 0, 6)))
    let now = at(10, 0, 0)
    const ring = new SystemLogRing(100, () => now)
    ring.push('Web: https://127.0.0.1:1')
    now = at(10, 0, 2)
    ring.push('listening on 127.0.0.1')
    now = at(10, 0, 4)
    ring.push('[WARN] a masond warning')
    const tail = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring,
      engineHome: (): string => home,
      env: {},
    })
    assert.equal(tail.name(), 'w1')
    const all = await tail.lines({ limit: 100 })
    assert.deepEqual(
      all.lines.map((line) => `${line.source} ${line.text}`),
      [
        'engine 10:00:05.000000 [ERROR] engine listening failed',
        'masond [WARN] a masond warning',
        'engine 10:00:03.000000 [WARN] engine slow',
        'masond listening on 127.0.0.1',
        'engine 10:00:01.000000 [INFO] engine ready',
        'masond Web: https://127.0.0.1:1',
      ],
    )
    assert.equal(all.next, undefined)
    const first = all.lines[0]!
    assert.equal(first.node, 'w1')
    assert.equal(first.role, 'worker')
    assert.equal(first.level, 'error')
    assert.equal(first.at, new Date(at(10, 0, 5)).toISOString())
    assert.match(first.id, /^w1:engine:\d+-\d+$/)
    assert.equal(all.lines[1]!.level, 'warn')
    assert.equal(all.lines[3]!.level, undefined)
    assert.match(all.lines[3]!.id, /^w1:masond:r2$/)
    // Filters.
    const texts = async (
      query: Parameters<SystemLogTail['lines']>[0],
    ): Promise<string[]> =>
      (await tail.lines(query)).lines.map((line) => line.text)
    assert.deepEqual(await texts({ limit: 10, q: 'listening' }), [
      '10:00:05.000000 [ERROR] engine listening failed',
      'listening on 127.0.0.1',
    ])
    assert.equal((await texts({ limit: 10, source: 'masond' })).length, 3)
    assert.equal((await texts({ limit: 10, source: 'engine' })).length, 3)
    assert.deepEqual(
      await texts({ limit: 10, since: at(10, 0, 2), until: at(10, 0, 3) }),
      ['10:00:03.000000 [WARN] engine slow', 'listening on 127.0.0.1'],
    )
    // Pages of two, then of one: every line once, in order.
    for (const size of [1, 2, 4]) {
      const seen: string[] = []
      let before: string | undefined
      for (let pages = 0; pages < 10; pages++) {
        const page = await tail.lines({
          limit: size,
          ...(before == null ? {} : { before }),
        })
        seen.push(...page.lines.map((line) => line.id))
        if (page.next == null) break
        before = page.next
      }
      assert.deepEqual(
        seen,
        all.lines.map((line) => line.id),
        `pages of ${size}`,
      )
    }
    // A node without an engine has only masond's lines.
    const bare = new SystemLogTail({
      data: dir,
      role: 'host',
      node: (): string => 'h',
      ring,
      env: {},
    })
    assert.equal((await bare.lines({ limit: 10 })).lines.length, 3)
    assert.equal(
      (await bare.lines({ limit: 10, source: 'engine' })).lines.length,
      0,
    )
    // A missing daemon.log reads as none.
    rmSync(file)
    assert.equal(
      (await tail.lines({ limit: 10, source: 'engine' })).lines.length,
      0,
    )
  })

  it('reads <role>.log when launchd writes it, from its last bytes only, before the ring', async () => {
    const dir = root()
    const file = path.join(dir, 'worker.log')
    writeFileSync(
      file,
      ['x'.repeat(50), 'Data: /srv/mason', 'Web: https://127.0.0.1:2', ''].join(
        '\n',
      ),
    )
    const mtime = at(11, 0, 0)
    utimesSync(file, new Date(mtime), new Date(mtime))
    const ring = new SystemLogRing(10, () => at(12, 0, 0))
    ring.push('from the ring')
    const tail = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring,
      env: { INVOCATION_ID: 'ignored-when-the-file-exists' },
      tailBytes: 30,
    })
    const page = await tail.lines({ limit: 10 })
    // The read starts mid-file: its partial first line is dropped.
    assert.deepEqual(
      page.lines.map((line) => line.text),
      ['Web: https://127.0.0.1:2'],
    )
    assert.equal(page.lines[0]!.at, new Date(mtime).toISOString())
    assert.match(page.lines[0]!.id, /^w1:masond:f\d+-\d+$/)
    const whole = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring,
      env: {},
    })
    assert.deepEqual(
      (await whole.lines({ limit: 10 })).lines.map((line) => line.text),
      ['Web: https://127.0.0.1:2', 'Data: /srv/mason', 'x'.repeat(50)],
    )
  })

  it('reads the journal of mason-<role> under systemd, and the ring when journalctl fails', async () => {
    const dir = root()
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    const args = path.join(dir, 'args')
    const fake = path.join(bin, 'journalctl')
    writeFileSync(
      fake,
      `#!/bin/sh
echo "$@" > ${JSON.stringify(args)}
echo "-- Logs begin at Tue 2026-12-01 --"
echo "2026-12-02T10:00:00+0000 vm-a mason-worker[12]: Data: /srv/mason"
echo "2026-12-02T10:00:01,250000+00:00 vm-a mason-worker[12]: Web: https://10.0.0.2:9300"
echo "not a journal line"
echo "2026-12-02T10:00:02Z vm-a node[12]: [WARN] Paired with master mldsa65:abc"
`,
    )
    chmodSync(fake, 0o755)
    const ring = new SystemLogRing(10, () => 5)
    ring.push('ring line')
    const tail = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'vm-a',
      ring,
      env: { INVOCATION_ID: 'abc', PATH: `${bin}:/usr/bin:/bin` },
    })
    const page = await tail.lines({ limit: 10 })
    assert.deepEqual(
      page.lines.map((line) => [line.at, line.text, line.level ?? null]),
      [
        [
          '2026-12-02T10:00:02.000Z',
          '[WARN] Paired with master mldsa65:abc',
          'warn',
        ],
        ['2026-12-02T10:00:01.250Z', 'Web: https://10.0.0.2:9300', null],
        ['2026-12-02T10:00:00.000Z', 'Data: /srv/mason', null],
      ],
    )
    assert.match(page.lines[0]!.id, /^vm-a:masond:j\d+-2$/)
    assert.match(
      readFileSync(args, 'utf8'),
      /--unit mason-worker --output short-iso --no-pager --lines 5000/,
    )
    // journalctl missing or failing: the ring.
    const broken = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'vm-a',
      ring,
      env: { INVOCATION_ID: 'abc', PATH: path.join(dir, 'nowhere') },
    })
    assert.deepEqual(
      (await broken.lines({ limit: 10 })).lines.map((line) => line.text),
      ['ring line'],
    )
  })
})
