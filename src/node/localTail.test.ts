import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { beforeEach, describe, it } from 'mocha'
import {
  LocalTail,
  TRIM_INTERVAL_MS,
  trimToTail,
  type TailClock,
  type TailEngine,
} from './localTail.js'

const MiB = 1024 * 1024
let root: string

/** An engine whose admin socket records what it is sent. */
class FakeTailEngine implements TailEngine {
  state = 'running'
  sent: unknown[] = []
  answer: { status: number; body: string } | Error = { status: 204, body: '' }
  status(): { state: string } {
    return { state: this.state }
  }
  async admin(
    method: string,
    requestPath: string,
    options: { body?: unknown } = {},
  ): Promise<{ status: number; body: string }> {
    assert.equal(method, 'PUT')
    assert.equal(requestPath, '/v1/logs/limit')
    this.sent.push(options.body)
    await Promise.resolve()
    if (this.answer instanceof Error) throw this.answer
    return this.answer
  }
}

/** A clock whose timers run when told. */
class ManualClock implements TailClock {
  timers = new Map<number, () => void>()
  private next = 1
  setTimeout(run: () => void, ms: number): unknown {
    assert.equal(ms, TRIM_INTERVAL_MS)
    const id = this.next++
    this.timers.set(id, run)
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }
  fire(): void {
    const timers = [...this.timers.values()]
    this.timers.clear()
    for (const run of timers) run()
  }
}

/** Fixed-length numbered lines filling about `bytes`. */
function filled(file: string, bytes: number): void {
  const line = (n: number): string =>
    `base ${String(n).padStart(9, '0')} ${'x'.repeat(48)}\n`
  const count = Math.ceil(bytes / line(0).length)
  writeFileSync(file, Array.from({ length: count }, (_, n) => line(n)).join(''))
}

function make(
  options: { engine?: FakeTailEngine | undefined; clock?: ManualClock } = {},
): { tail: LocalTail; engine: FakeTailEngine | undefined; logs: string[] } {
  const logs: string[] = []
  const engine = 'engine' in options ? options.engine : new FakeTailEngine()
  const tail = new LocalTail({
    dir: root,
    role: 'master',
    engine: (): FakeTailEngine | undefined => engine,
    log: (line): void => {
      logs.push(line)
    },
    ...(options.clock == null ? {} : { clock: options.clock }),
  })
  return { tail, engine, logs }
}

describe('The short local tail', function () {
  this.timeout(60_000)
  beforeEach(() => {
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'local-tail-'),
    )
  })

  it('system: true sets the limit to tailMb / 2 and engineReady() sends it again; before any apply it sends nothing; system: false sends 0', async () => {
    const clock = new ManualClock()
    const { tail, engine } = make({ clock })
    tail.engineReady()
    await tail.settled()
    assert.deepEqual(engine!.sent, [])
    assert.equal(tail.limit(), 0)
    tail.apply({ system: true, tailMb: 4 })
    await tail.settled()
    assert.deepEqual(engine!.sent, [{ maxBytes: 2 * MiB }])
    assert(tail.trimming())
    // An engine restart: READY again.
    tail.engineReady()
    await tail.settled()
    assert.deepEqual(engine!.sent.at(-1), { maxBytes: 2 * MiB })
    tail.apply({ system: true, tailMb: 1 })
    await tail.settled()
    assert.deepEqual(engine!.sent.at(-1), { maxBytes: MiB / 2 })
    tail.apply({ system: false, tailMb: 1 })
    await tail.settled()
    assert.deepEqual(engine!.sent.at(-1), { maxBytes: 0 })
    assert(!tail.trimming())
    assert.equal(clock.timers.size, 0)
    tail.engineReady()
    await tail.settled()
    assert.deepEqual(engine!.sent, [
      { maxBytes: 2 * MiB },
      { maxBytes: 2 * MiB },
      { maxBytes: MiB / 2 },
      { maxBytes: 0 },
      { maxBytes: 0 },
    ])
  })

  it('an engine that is not running, or not there, is sent nothing; a refusal and a failure are logged', async () => {
    const { tail, engine, logs } = make()
    engine!.state = 'starting'
    tail.apply({ system: true, tailMb: 4 })
    await tail.settled()
    assert.deepEqual(engine!.sent, [])
    engine!.state = 'running'
    engine!.answer = { status: 400, body: 'no' }
    tail.engineReady()
    await tail.settled()
    engine!.answer = new Error('connect ENOENT')
    tail.engineReady()
    await tail.settled()
    assert.deepEqual(logs, [
      'logs: the engine refused the log limit: 400 no',
      "logs: cannot set the engine's log limit: connect ENOENT",
    ])
    tail.stop()
    const none = make({ engine: undefined })
    none.tail.apply({ system: true, tailMb: 4 })
    await none.tail.settled()
    none.tail.stop()
  })

  it('every minute while on, a service log over 2 × tailMb is cut to its last tailMb from a line boundary; stop() ends it and sends nothing more', async () => {
    const clock = new ManualClock()
    const { tail, engine } = make({ clock })
    const file = path.join(root, 'master.log')
    assert.equal(tail.file, file)
    // No <role>.log: nothing to do.
    tail.apply({ system: true, tailMb: 1 })
    clock.fire()
    assert(!existsSync(file))
    assert(tail.trimming())
    filled(file, 1.5 * MiB)
    clock.fire()
    assert.equal(statSync(file).size, Math.ceil((1.5 * MiB) / 64) * 64)
    filled(file, 3 * MiB)
    clock.fire()
    const size = statSync(file).size
    assert(size <= MiB && size > MiB - 64, String(size))
    assert.match(readFileSync(file, 'utf8'), /^base \d{9} x{48}\n/)
    assert(tail.trimming())
    tail.stop()
    assert(!tail.trimming())
    assert.equal(clock.timers.size, 0)
    const sent = engine!.sent.length
    tail.apply({ system: true, tailMb: 8 })
    tail.engineReady()
    await tail.settled()
    assert.equal(engine!.sent.length, sent)
    assert(!tail.trim())
  })

  it('a 9 MiB service log with tailMb 4 becomes 4 MiB from a line boundary while a child appends with O_APPEND, whose later lines are intact', async () => {
    const file = path.join(root, 'master.log')
    filled(file, 9 * MiB)
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs')
const fd = fs.openSync(${JSON.stringify(file)}, 'a')
const pause = new Int32Array(new SharedArrayBuffer(4))
for (let n = 1; n <= 1500; n++) {
  fs.writeSync(fd, 'child ' + n + '\\n')
  if (n === 100) process.stdout.write('go\\n')
  Atomics.wait(pause, 0, 0, 2)
}
fs.closeSync(fd)`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    await once(child.stdout, 'data')
    const { tail } = make()
    tail.apply({ system: true, tailMb: 4 })
    assert(tail.trim())
    const right = statSync(file).size
    assert(right <= 4 * MiB + 64 * 1024, String(right))
    tail.stop()
    const [code] = (await once(child, 'exit')) as [number]
    assert.equal(code, 0)
    const lines = readFileSync(file, 'utf8').split('\n')
    assert.equal(lines.pop(), '')
    const children: number[] = []
    for (const line of lines) {
      const child = /^child (\d+)$/.exec(line)
      if (child != null) children.push(Number(child[1]))
      else assert.match(line, /^base \d{9} x{48}$/)
    }
    assert.equal(children.at(-1), 1500)
    // Every child line is there, in order: a line written in the instant
    // of the swap may sit just before the tail, or be lost (at most one).
    const missing = 1500 - new Set(children).size
    assert(missing <= 1, `${missing} lines lost`)
    const backwards = children.filter((n, i) => i > 0 && n < children[i - 1]!)
    assert(backwards.length <= 1, String(backwards))
    const base = lines.filter((line) => line.startsWith('base '))
    assert(
      base.length * 64 <= 4 * MiB && base.length * 64 > 4 * MiB - 64 * 1024,
    )
  })

  it('trimToTail leaves a small or missing file alone, and keeps the last bytes of a file with no newline', () => {
    const file = path.join(root, 'worker.log')
    assert(!trimToTail(file, 10))
    writeFileSync(file, 'short\n')
    assert(!trimToTail(file, 10))
    writeFileSync(file, 'y'.repeat(100))
    assert(trimToTail(file, 10))
    assert.equal(readFileSync(file, 'utf8'), 'y'.repeat(10))
  })

  it('trimToTail loses no line a writer adds between its reads, however many reads that takes', () => {
    const file = path.join(root, 'worker.log')
    filled(file, 64 * 1024)
    // A writer on a slow machine: a line lands before each of the first 20
    // looks at the file's size, so each read finds it has grown again.
    const look = fs.fstatSync
    let added = 0
    fs.fstatSync = ((fd: number) => {
      if (added < 20) appendFileSync(file, `child ${++added}\n`)
      return look(fd)
    }) as typeof fs.fstatSync
    syncBuiltinESMExports()
    try {
      assert(trimToTail(file, 16 * 1024))
    } finally {
      fs.fstatSync = look
      syncBuiltinESMExports()
    }
    assert.equal(added, 20)
    const text = readFileSync(file, 'utf8')
    assert(text.length <= 16 * 1024 && text.length > 16 * 1024 - 64)
    assert.match(text, /^base \d{9} x{48}\n/)
    assert.deepEqual(
      text.split('\n').filter((line) => line.startsWith('child ')),
      Array.from({ length: 20 }, (_, i) => `child ${i + 1}`),
    )
  })
})
