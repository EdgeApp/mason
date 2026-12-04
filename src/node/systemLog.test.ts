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
  TAIL_SLICES,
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

  it('on the master at the send queue’s bound, drops its own lines (the bound counts them) and writes them again once under it', () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    let full = true
    const capture = new SystemLogCapture({
      outbox,
      node: (): string => 'm',
      role: 'master',
      clock: new ManualClock(),
      drop: (): boolean => full,
    })
    capture.setEnabled(true)
    capture.line('dropped at the bound')
    assert.equal(outbox.count(), 0)
    full = false
    capture.line('kept')
    assert.equal(outbox.count(), 1)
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
    assert.match(got[1]!.id, /^w1:engine:\d+:\d+$/)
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
    assert.equal(
      (JSON.parse(outbox.meta('daemonLogFollow')!) as { offset: number })
        .offset,
      4,
    )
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

  it('U1.10 a follower whose read throws is closed, and the next read starts from the state last kept', () => {
    const home = root()
    const file = daemonLogPath(home)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '')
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
    appendFileSync(file, 'one\n')
    capture.readDaemonLog()
    const kept = outbox.meta('daemonLogFollow')
    appendFileSync(file, 'two\n')
    const held = capture as unknown as {
      follower?: { follow: { read: () => never; close: () => void } }
    }
    const follower = held.follower!
    let closed = 0
    const close = follower.follow.close.bind(follower.follow)
    follower.follow.close = (): void => {
      closed++
      close()
    }
    follower.follow.read = (): never => {
      throw new Error('EIO: i/o error, read')
    }
    assert.throws(() => capture.readDaemonLog(), /EIO/)
    assert.equal(closed, 1)
    assert.equal(held.follower, undefined)
    assert.equal(outbox.meta('daemonLogFollow'), kept)
    // A new follower from the state kept: "two" once, "one" not again.
    capture.readDaemonLog()
    assert.deepEqual(
      lines(outbox).map((line) => line.text),
      ['one', 'two'],
    )
    capture.stop()
  })

  it('reads across a rotation between two polls with no line lost, and gives no two lines one id, a reused inode included (4.harness-review.1)', () => {
    const home = root()
    const file = daemonLogPath(home)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'started\n')
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const clock = new ManualClock()
    const logged: string[] = []
    const make = (): SystemLogCapture =>
      new SystemLogCapture({
        outbox,
        node: (): string => 'w1',
        role: 'worker',
        daemonLog: (): string => file,
        clock,
        log: (message): void => {
          logged.push(message)
        },
      })
    const capture = make()
    capture.setEnabled(true)
    appendFileSync(file, 'a1\n')
    clock.tick()
    // Between two polls: a line, the rotation, and the new file's lines.
    appendFileSync(file, 'a2\n')
    renameSync(file, `${file}.1`)
    writeFileSync(file, '-- log rotation 7 1 --\nb1\nb2\n')
    clock.tick()
    // Twice between two polls: the middle file is read whole.
    appendFileSync(file, 'b3\n')
    renameSync(file, `${file}.1`)
    writeFileSync(file, '-- log rotation 7 2 --\nc1\n')
    renameSync(file, `${file}.1`)
    writeFileSync(file, '-- log rotation 7 3 --\nd1\n')
    clock.tick()
    assert.deepEqual(
      lines(outbox).map((line) => line.text),
      ['a1', 'a2', 'b1', 'b2', 'b3', 'c1', 'd1'],
    )
    assert.deepEqual(logged, [])
    capture.stop()

    // Stopped, the file is replaced by one the filesystem gives the same
    // inode, longer than the place kept: read from its start, new ids.
    writeFileSync(file, `new first line ${'n'.repeat(40)}\nnew second\n`)
    const again = make()
    again.setEnabled(true)
    assert.deepEqual(
      lines(outbox)
        .slice(7)
        .map((line) => line.text),
      [`new first line ${'n'.repeat(40)}`, 'new second'],
    )
    const ids = lines(outbox).map((line) => line.id)
    assert.equal(new Set(ids).size, ids.length, ids.join(', '))
    for (const id of ids) assert.match(id, /^w1:engine:\d+:\d+$/)

    // Rotations it could not read are counted and said.
    appendFileSync(file, 'e1\n')
    clock.tick()
    renameSync(file, `${file}.1`)
    writeFileSync(file, '-- log rotation 7 6 --\nf1\n')
    clock.tick()
    assert.deepEqual(
      lines(outbox)
        .slice(-2)
        .map((line) => line.text),
      ['e1', 'f1'],
    )
    assert.equal(logged.length, 1)
    assert.match(
      logged[0]!,
      /rotated 2 more times than the follower could read/,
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
          `${'1'.padStart(15, '0')}:e:${'2'.padStart(20, '0')}`,
          { masond: 'j1764000000000000', engine: 'f12-300' },
        ),
      }).source,
      'engine',
    )
    const key = `${'1'.padStart(15, '0')}:m:${'2'.padStart(20, '0')}`
    assert.deepEqual(decodeTailCursor(encodeTailCursor(key)), { key })
    assert.deepEqual(
      decodeTailCursor(encodeTailCursor(key, { engine: 'f1-2' })),
      { key, engine: 'f1-2' },
    )
    for (const bad of [
      `${key}|x7|`,
      `${key}||f1`,
      `${key}|||`,
      `${'1'.padStart(15, '0')}:m:${'2'.padStart(15, '0')}`,
    ])
      assert.throws(
        () => decodeTailCursor(Buffer.from(bad).toString('base64url')),
        /not one this node made/,
        bad,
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
    const page = await tail.lines({ limit: 1 })
    // The read starts mid-file: its partial first line is dropped.
    assert.deepEqual(
      page.lines.map((line) => line.text),
      ['Web: https://127.0.0.1:2'],
    )
    assert.equal(page.lines[0]!.at, new Date(mtime).toISOString())
    assert.match(page.lines[0]!.id, /^w1:masond:f\d+-\d+$/)
    assert.notEqual(page.next, undefined)
    // A larger page reads the slices before, to a line longer than a read.
    assert.deepEqual(
      (await tail.lines({ limit: 10 })).lines.map((line) => line.text),
      ['Web: https://127.0.0.1:2', 'Data: /srv/mason'],
    )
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

  it('reads the journal of mason-<role> under systemd, and the ring when journalctl fails or has no entries', async () => {
    const dir = root()
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    const args = path.join(dir, 'args')
    const fake = path.join(bin, 'journalctl')
    const us = (iso: string): number => Date.parse(iso) * 1000
    writeFileSync(
      fake,
      `#!/bin/sh
echo "$@" > ${JSON.stringify(args)}
printf '%s\\n' '{"__CURSOR":"s=a;i=1","__REALTIME_TIMESTAMP":"${us('2026-12-02T10:00:00Z')}","MESSAGE":"Data: /srv/mason"}'
printf '%s\\n' '{"__CURSOR":"s=a;i=2","__REALTIME_TIMESTAMP":"${us('2026-12-02T10:00:01.250Z') + 7}","MESSAGE":[87,101,98,58,32,104,116,116,112,115,58,47,47,49,48,46,48,46,48,46,50,58,57,51,48,48]}'
echo "not a journal line"
printf '%s\\n' '{"__CURSOR":"s=a;i=3","MESSAGE":"no time"}'
printf '%s\\n' '{"__CURSOR":"s=a;i=4","__REALTIME_TIMESTAMP":"${us('2026-12-02T10:00:02Z')}","MESSAGE":"[WARN] Paired with master mldsa65:abc\\n"}'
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
    assert.equal(
      page.lines[0]!.id,
      `vm-a:masond:j${us('2026-12-02T10:00:02Z')}`,
    )
    assert.equal(
      page.lines[1]!.id,
      `vm-a:masond:j${us('2026-12-02T10:00:01.250Z') + 7}`,
    )
    assert.equal(
      readFileSync(args, 'utf8').trim(),
      '--unit mason-worker --output json --output-fields MESSAGE --no-pager --lines 5000',
    )
    // since and until bound the read.
    await tail.lines({
      limit: 10,
      since: Date.parse('2026-12-02T10:00:00.5Z'),
      until: Date.parse('2026-12-02T10:00:01.75Z'),
    })
    assert.match(
      readFileSync(args, 'utf8').trim(),
      / --lines 5000 --since @1796205600\.500000 --until @1796205601\.750999$/,
    )
    // Under systemd as another unit: the journal has no entries, so the ring.
    const empty = path.join(dir, 'empty')
    mkdirSync(empty)
    writeFileSync(
      path.join(empty, 'journalctl'),
      '#!/bin/sh\necho "-- No entries --"\n',
    )
    chmodSync(path.join(empty, 'journalctl'), 0o755)
    const elsewhere = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'vm-a',
      ring,
      env: { INVOCATION_ID: 'abc', PATH: `${empty}:/usr/bin:/bin` },
    })
    assert.deepEqual(
      (await elsewhere.lines({ limit: 10 })).lines.map((line) => line.text),
      ['ring line'],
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

  it('pages after a cursor through the slice before it only: a file read before the cursor’s offset, the journal until its time, with no gap or repeat as the logs grow (2.harness-review.6 and .7)', async () => {
    const dir = root()
    // <role>.log: 40 lines, four to a second, far more than one read takes.
    const file = path.join(dir, 'worker.log')
    const fileLine = (n: number): string =>
      `2026-12-02T10:${String(Math.floor(n / 4)).padStart(2, '0')}:00Z line ${String(n).padStart(2, '0')}`
    writeFileSync(
      file,
      Array.from({ length: 40 }, (_, n) => `${fileLine(n)}\n`).join(''),
    )
    const tail = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring: new SystemLogRing(),
      env: {},
      tailBytes: 3 * (fileLine(0).length + 1) + 5,
    })
    const first = await tail.lines({ limit: 2 })
    assert.deepEqual(
      first.lines.map((line) => line.text),
      [fileLine(39), fileLine(38)],
    )
    // The cursor names where the next read of <role>.log ends: line 38's start.
    const cursor = decodeTailCursor(first.next!)
    assert.match(cursor.masond!, /^f\d+-\d+$/)
    assert.equal(
      Number(cursor.masond!.split('-')[1]),
      38 * (fileLine(0).length + 1),
    )
    // Lines appended meanwhile change nothing behind the cursor.
    appendFileSync(file, `${fileLine(40)}\n${fileLine(41)}\n`)
    const seen = first.lines.map((line) => line.text)
    let before = first.next
    for (let pages = 0; before != null && pages < 40; pages++) {
      const page = await tail.lines({ limit: 2, before })
      seen.push(...page.lines.map((line) => line.text))
      before = page.next
    }
    assert.deepEqual(
      seen,
      Array.from({ length: 40 }, (_, n) => fileLine(39 - n)),
    )

    // The journal: entries keyed by their µs, many in one second, read
    // until the cursor's time; new entries land between pages.
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    const entries = path.join(dir, 'entries.json')
    const calls = path.join(dir, 'calls')
    const base = Date.parse('2026-12-02T11:00:00Z') * 1000
    const journal = (n: number): { us: number; text: string } => ({
      us: base + Math.floor(n / 5) * 1_000_000 + (n % 5) * 10,
      text: `entry ${String(n).padStart(2, '0')}`,
    })
    writeFileSync(
      entries,
      JSON.stringify(Array.from({ length: 20 }, (_, n) => journal(n))),
    )
    // A .cjs script, whatever package.json is above the test root.
    const script = path.join(dir, 'journalctl.cjs')
    writeFileSync(
      script,
      `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n')
const arg = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const usOf = (time) => Math.round(Number(time.slice(1)) * 1e6)
const until = arg('--until')
let list = JSON.parse(fs.readFileSync(${JSON.stringify(entries)}, 'utf8'))
if (until != null) list = list.filter((e) => e.us <= usOf(until))
list = list.slice(-Number(arg('--lines')))
for (const e of list) process.stdout.write(JSON.stringify({ __REALTIME_TIMESTAMP: String(e.us), MESSAGE: e.text }) + '\\n')
`,
    )
    writeFileSync(
      path.join(bin, 'journalctl'),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    )
    chmodSync(path.join(bin, 'journalctl'), 0o755)
    rmSync(file)
    const fromJournal = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring: new SystemLogRing(),
      env: { INVOCATION_ID: 'abc', PATH: `${bin}:/usr/bin:/bin` },
    })
    const texts: string[] = []
    before = undefined
    for (let pages = 0; pages < 20; pages++) {
      const page = await fromJournal.lines({
        limit: 3,
        ...(before == null ? {} : { before }),
      })
      texts.push(...page.lines.map((line) => line.text))
      // Lines logged after each page, in the same second as its last.
      const list = JSON.parse(readFileSync(entries, 'utf8')) as Array<{
        us: number
        text: string
      }>
      list.push({ us: list.at(-1)!.us + 1, text: `late ${pages}` })
      writeFileSync(entries, JSON.stringify(list))
      before = page.next
      if (before == null) break
    }
    assert.deepEqual(
      texts,
      Array.from({ length: 20 }, (_, n) => journal(19 - n).text),
    )
    const untils = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => / --until (\S+)/.exec(line)?.[1])
    assert.equal(untils[0], undefined)
    // Each page after the first reads until its cursor's line.
    assert.equal(untils.length, 7)
    for (const until of untils.slice(1)) assert.match(until!, /^@\d+\.\d{6}$/)
  })

  it('a filtered page reads the slices before its first while it matches fewer than its limit, and still answers a cursor where it stopped; one source’s lines wait below another’s read (4.harness-review.1)', async () => {
    const dir = root()
    // <role>.log: 100 lines, one a second, one read holding three.
    const file = path.join(dir, 'worker.log')
    const iso = (n: number): string =>
      new Date(Date.parse('2026-12-02T10:00:00Z') + n * 1000).toISOString()
    const fileLine = (n: number): string =>
      `${iso(n)} ${n === 3 || n === 90 ? 'panic' : 'line'} ${String(n).padStart(3, '0')}`
    writeFileSync(
      file,
      Array.from({ length: 100 }, (_, n) => `${fileLine(n)}\n`).join(''),
    )
    const tail = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring: new SystemLogRing(),
      env: {},
      tailBytes: 3 * (fileLine(0).length + 1) + 5,
    })
    // Line 90 is three reads back; line 3 is past the reads of one page.
    const first = await tail.lines({ limit: 10, q: 'panic' })
    assert.deepEqual(
      first.lines.map((line) => line.text),
      [fileLine(90)],
    )
    assert.ok(3 * TAIL_SLICES < 100 - 3)
    const seen = first.lines.map((line) => line.text)
    let before = first.next
    let pages = 1
    for (; before != null && pages < 20; pages++) {
      const page = await tail.lines({ limit: 10, q: 'panic', before })
      seen.push(...page.lines.map((line) => line.text))
      before = page.next
    }
    assert.deepEqual(seen, [fileLine(90), fileLine(3)])
    assert.equal(before, undefined)
    assert.ok(pages > 2, 'more than one page of reads')
    // since and until bound the lines the same way.
    const since = Date.parse(iso(1))
    const until = Date.parse(iso(4))
    const timed: string[] = []
    before = undefined
    for (let n = 0; n < 20; n++) {
      const page = await tail.lines({
        limit: 10,
        since,
        until,
        ...(before == null ? {} : { before }),
      })
      timed.push(...page.lines.map((line) => line.text))
      before = page.next
      if (before == null) break
    }
    assert.deepEqual(timed, [4, 3, 2, 1].map(fileLine))

    // daemon.log, read whole, has lines older than one read of <role>.log:
    // they wait until <role>.log is read down to them, in time order.
    const home = path.join(dir, 'engine-home')
    const daemon = daemonLogPath(home)
    mkdirSync(path.dirname(daemon), { recursive: true })
    const engineLine = (n: number): string =>
      `${new Date(Date.parse(iso(n)) + 500).toISOString()} engine ${String(n).padStart(3, '0')}`
    const engineAt = [10, 50, 97]
    writeFileSync(daemon, engineAt.map((n) => `${engineLine(n)}\n`).join(''))
    const merged = new SystemLogTail({
      data: dir,
      role: 'worker',
      node: (): string => 'w1',
      ring: new SystemLogRing(),
      engineHome: (): string => home,
      env: {},
      tailBytes: 3 * (fileLine(0).length + 1) + 5,
    })
    const want = [
      ...Array.from({ length: 100 }, (_, n) => ({ n, text: fileLine(n) })),
      ...engineAt.map((n) => ({ n: n + 0.5, text: engineLine(n) })),
    ]
      .sort((a, b) => b.n - a.n)
      .map((line) => line.text)
    for (const size of [4, 1000]) {
      const all: string[] = []
      before = undefined
      for (let n = 0; n < 200; n++) {
        const page = await merged.lines({
          limit: size,
          ...(before == null ? {} : { before }),
        })
        all.push(...page.lines.map((line) => line.text))
        before = page.next
        if (before == null) break
      }
      assert.deepEqual(all, want, `pages of ${size}`)
    }
  })
})
