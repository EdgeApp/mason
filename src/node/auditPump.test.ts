import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { AuditPump, pumpDelay, type AuditEngine } from './auditPump.js'
import type { EngineClock, EngineState } from './engine.js'
import { memoryLogsDb } from './logsDb.js'
import { LogOutbox } from './logOutbox.js'

/** A clock whose timers fire only when the test moves it on. */
class FakeClock implements EngineClock {
  at = 0
  timers: Array<{ at: number; run: () => void; id: number }> = []
  private next = 0
  now(): number {
    return this.at
  }
  setTimeout(run: () => void, ms: number): unknown {
    const timer = { at: this.at + ms, run, id: this.next++ }
    this.timers.push(timer)
    return timer
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer !== handle)
  }
  /** Moves on by `ms`, firing each timer as its time comes. */
  async advance(ms: number): Promise<void> {
    const end = this.at + ms
    for (;;) {
      await settle()
      const due = this.timers
        .filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due == null) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.at = due.at
      due.run()
    }
    this.at = end
    await settle()
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

interface AuditRecord {
  seq: number
  id: string
  at: string
  node: string
  deviceId: string
  kind: string
  name: string
  argsRedacted?: Record<string, unknown>
  error?: string
}

const record = (seq: number, at = '2026-12-02T10:00:00.000Z'): AuditRecord => ({
  seq,
  id: `spool:${seq}`,
  at,
  node: 'w1',
  deviceId: 'mock-1@w1',
  kind: 'command',
  name: 'tapOn',
})

/** An engine whose admin socket answers from a script of answers. */
class ScriptedEngine implements AuditEngine {
  state: EngineState = 'running'
  records: AuditRecord[] = []
  /** What each read answers instead of the records, in turn. */
  failures: Array<number | Error> = []
  ackFails = 0
  /** The spool id reads answer with; undefined answers none (an older engine). */
  spool: string | undefined = 'spool'
  reads: string[] = []
  acks: number[] = []
  /** Acks refused because they named another spool. */
  refusedAcks: Array<{ seq: number; spool?: string }> = []
  /** Reads waiting for a record, released by `release`. */
  private waiting: Array<() => void> = []
  status(): { state: EngineState } {
    return { state: this.state }
  }
  async admin(
    method: string,
    requestPath: string,
    options: { body?: unknown } = {},
  ): Promise<{ status: number; body: string }> {
    if (method === 'POST') {
      if (this.ackFails > 0) {
        this.ackFails--
        throw new Error('ack refused')
      }
      const body = options.body as { seq: number; spool?: string }
      if (body.spool !== undefined && body.spool !== this.spool) {
        this.refusedAcks.push(body)
        return { status: 400, body: '{"ok":false}' }
      }
      this.acks.push(body.seq)
      return { status: 200, body: '{"ok":true}' }
    }
    this.reads.push(requestPath)
    const failure = this.failures.shift()
    if (failure instanceof Error) throw failure
    if (failure != null) return { status: failure, body: '{}' }
    const after = Number(
      new URL(requestPath, 'http://e').searchParams.get('after'),
    )
    let newer = this.records.filter((r) => r.seq > after)
    if (newer.length === 0) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
      newer = this.records.filter((r) => r.seq > after)
    }
    const last = this.records.reduce((most, r) => Math.max(most, r.seq), 0)
    return {
      status: 200,
      body: JSON.stringify({ records: newer, last, spool: this.spool }),
    }
  }
  /** Ends every waiting read with what there is now. */
  release(): void {
    for (const resolve of this.waiting.splice(0)) resolve()
  }
}

describe('AuditPump', () => {
  it('waits 1, 2, 4, 8, 16, then 30 s after failed polls', () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 20].map(pumpDelay),
      [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000],
    )
  })

  it('reads after the stored mark, writes the rows and the mark together, then acks', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    engine.records = [record(1), record(2, 'not a time')]
    const clock = new FakeClock()
    clock.at = 5_000
    const lines: string[] = []
    const pump = new AuditPump({
      engine,
      outbox,
      log: (line): void => void lines.push(line),
      clock,
    })
    pump.start()
    pump.start()
    await settle()
    assert.deepEqual(engine.reads.slice(0, 2), [
      '/v1/audit?after=0&wait=25',
      '/v1/audit?after=2&wait=25',
    ])
    assert.deepEqual(engine.acks, [2])
    assert.equal(outbox.meta('engineAckedSeq'), '2')
    const rows = outbox.batch()
    assert.deepEqual(
      rows.map((row) => [row.id, row.at]),
      [
        ['spool:1', Date.parse('2026-12-02T10:00:00.000Z')],
        ['spool:2', 5_000],
      ],
    )
    // The spool's seq is not part of the record.
    assert.deepEqual(JSON.parse(rows[0]!.data), {
      id: 'spool:1',
      at: '2026-12-02T10:00:00.000Z',
      node: 'w1',
      deviceId: 'mock-1@w1',
      kind: 'command',
      name: 'tapOn',
    })
    // A record arriving ends the waiting read.
    engine.records.push(record(3))
    engine.release()
    await settle()
    assert.equal(outbox.count(), 3)
    assert.deepEqual(engine.acks, [2, 3])
    pump.stop()
    engine.release()
    await settle()
    assert.deepEqual(lines, [])
  })

  it('U9 an older engine’s records reach the outbox with typed text as its length, the mark and the ack as before', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    engine.records = [
      {
        ...record(1),
        name: 'inputText',
        argsRedacted: { text: 'made-up words' },
        error: 'could not type made-up words',
      },
      { ...record(2), name: 'pressKey', argsRedacted: { key: 'q' } },
      { ...record(3), name: 'pressKey', argsRedacted: { key: 'enter' } },
      { ...record(4), argsRedacted: { text: 'Sign in' } },
    ]
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    pump.start()
    await settle()
    const rows = outbox.batch()
    assert.deepEqual(
      rows.map((row) => {
        const { id, argsRedacted, error } = JSON.parse(row.data) as AuditRecord
        return [row.id, id, argsRedacted, error]
      }),
      [
        [
          'spool:1',
          'spool:1',
          { text: { redacted: 13 } },
          'could not type <redacted, 13 chars>',
        ],
        ['spool:2', 'spool:2', { key: { redacted: 1 } }, undefined],
        ['spool:3', 'spool:3', { key: 'enter' }, undefined],
        ['spool:4', 'spool:4', { text: 'Sign in' }, undefined],
      ],
    )
    assert(rows.every((row) => !row.data.includes('made-up')))
    assert.equal(outbox.meta('engineAckedSeq'), '4')
    assert.deepEqual(engine.acks, [4])
    pump.stop()
    engine.release()
  })

  it('on the master at the send queue’s bound, reads no records until the queue is under it', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const engine = new ScriptedEngine()
    engine.records = [record(1)]
    const clock = new FakeClock()
    let full = true
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock,
      hold: (): boolean => full,
    })
    pump.start()
    await settle()
    assert.equal(outbox.count(), 0)
    full = false
    await clock.advance(60_000)
    await settle()
    assert.equal(outbox.count(), 1)
    pump.stop()
  })

  it('a failed ack is retried at the next poll, and a re-read keeps each record once', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    engine.records = [record(1), record(2)]
    engine.ackFails = 1
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    pump.start()
    await settle()
    // The first ack failed; the next poll sent it before reading on.
    assert.deepEqual(engine.acks, [2])
    assert.equal(outbox.count(), 2)
    pump.stop()
    engine.release()
    // A pump whose mark was lost reads them again: nothing is added.
    outbox.setMeta('engineAckedSeq', 0)
    const again = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    again.start()
    await settle()
    assert.equal(outbox.count(), 2)
    assert.equal(outbox.meta('engineAckedSeq'), '2')
    again.stop()
    engine.release()
  })

  it('a replaced spool is read from its start, however many records it already holds (1.harness-review.2)', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    outbox.setMeta('engineSpoolId', 'old')
    outbox.setMeta('engineAckedSeq', 2)
    const engine = new ScriptedEngine()
    engine.spool = 'new'
    engine.records = [1, 2, 3, 4, 5].map((seq) => ({
      ...record(seq),
      id: `new:${seq}`,
    }))
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    pump.start()
    await settle()
    assert.deepEqual(engine.reads.slice(0, 3), [
      '/v1/audit?after=2&wait=25',
      '/v1/audit?after=0&wait=25',
      '/v1/audit?after=5&wait=25',
    ])
    assert.equal(outbox.count(), 5)
    assert.equal(outbox.meta('engineSpoolId'), 'new')
    assert.equal(outbox.meta('engineAckedSeq'), '5')
    assert.deepEqual(engine.acks, [5])
    pump.stop()
    engine.release()
  })

  it('an ack the engine refuses because its spool was replaced is dropped, and the new spool read from its start', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    engine.spool = 'a'
    engine.records = [record(1), record(2)]
    engine.ackFails = 1
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    pump.start()
    await settle()
    assert.deepEqual(engine.acks, [2])
    pump.stop()
    engine.release()
    await settle()
    // The spool is replaced while an ack of the old one is pending.
    engine.spool = 'b'
    engine.records = [{ ...record(1), id: 'b:1' }]
    engine.ackFails = 0
    const again = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    ;(again as unknown as { unacked: unknown }).unacked = {
      seq: 2,
      spool: 'a',
    }
    again.start()
    await settle()
    // The read after the old mark waits, then answers the new spool.
    engine.release()
    await settle()
    assert.deepEqual(engine.refusedAcks, [{ seq: 2, spool: 'a' }])
    assert.deepEqual(engine.acks, [2, 1])
    assert.equal(outbox.meta('engineSpoolId'), 'b')
    assert.equal(outbox.meta('engineAckedSeq'), '1')
    assert.ok(outbox.batch().some((row) => row.id === 'b:1'))
    again.stop()
    engine.release()
  })

  it('a spool behind the mark (a new spool) is read from its start', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    outbox.setMeta('engineAckedSeq', 40)
    const engine = new ScriptedEngine()
    engine.spool = undefined
    engine.records = [record(1)]
    const pump = new AuditPump({
      engine,
      outbox,
      log: (): void => undefined,
      clock: new FakeClock(),
      waitS: 1,
    })
    // The first read finds the spool behind the mark.
    const first = engine.admin.bind(engine)
    let reads = 0
    engine.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      if (method === 'GET' && reads++ === 0)
        return { status: 200, body: JSON.stringify({ records: [], last: 1 }) }
      return await first(method, requestPath, options)
    }
    pump.start()
    await settle()
    assert.equal(outbox.count(), 1)
    assert.equal(outbox.meta('engineAckedSeq'), '1')
    assert.equal(engine.reads[0], '/v1/audit?after=0&wait=1')
    pump.stop()
    engine.release()
  })

  it('on a 404, a 503, a refused connection or a bad answer backs off, logs the first and then once a minute, and recovers', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    })
    engine.failures = [404, 503, refused, 503, 503, 503, 503, 503, 503]
    const clock = new FakeClock()
    const lines: string[] = []
    const pump = new AuditPump({
      engine,
      outbox,
      log: (line): void => void lines.push(line),
      clock,
    })
    pump.start()
    await settle()
    assert.equal(pump.polls, 1)
    assert.deepEqual(lines, ['audit pump: status 404, retrying in 1 s'])
    // No more polls than the schedule allows: 1, 2, 4, 8, 16, 30 s.
    await clock.advance(999)
    assert.equal(pump.polls, 1)
    await clock.advance(1)
    assert.equal(pump.polls, 2)
    await clock.advance(2000)
    assert.equal(pump.polls, 3)
    await clock.advance(4000)
    assert.equal(pump.polls, 4)
    await clock.advance(8000)
    assert.equal(pump.polls, 5)
    await clock.advance(16000)
    assert.equal(pump.polls, 6)
    // 31 s of failures: still one line.
    assert.equal(lines.length, 1)
    await clock.advance(30000)
    assert.equal(pump.polls, 7)
    // A minute after the first line, the next failure says so again.
    assert.deepEqual(lines, [
      'audit pump: status 404, retrying in 1 s',
      'audit pump: status 503, retrying in 30 s',
    ])
    await clock.advance(30000)
    await clock.advance(30000)
    assert.equal(pump.polls, 9)
    // A bad answer is a failure too.
    const real = engine.admin.bind(engine)
    let bad = true
    engine.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      if (method === 'GET' && bad) {
        bad = false
        engine.reads.push(requestPath)
        return { status: 200, body: '{"records":[{"id":"x"}],"last":1}' }
      }
      return await real(method, requestPath, options)
    }
    await clock.advance(30000)
    assert.equal(lines.at(-1), 'audit pump: status 503, retrying in 30 s')
    engine.records = [record(1)]
    await clock.advance(30000)
    assert.equal(outbox.count(), 1)
    assert.equal(lines.at(-1), 'audit pump: reading again')
    pump.stop()
    engine.release()
  })

  it('waits quietly while the engine is not running, polls at once when woken, and stop ends a wait', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const engine = new ScriptedEngine()
    engine.state = 'starting'
    const clock = new FakeClock()
    const lines: string[] = []
    const pump = new AuditPump({
      engine,
      outbox,
      log: (line): void => void lines.push(line),
      clock,
    })
    pump.start()
    await clock.advance(7000)
    assert.equal(pump.polls, 0)
    assert.deepEqual(lines, [])
    // Its wait is now 8 s; the engine's READY ends it.
    engine.state = 'running'
    engine.records = [record(1)]
    pump.wake()
    await settle()
    assert.equal(outbox.count(), 1)
    // A pump stopped during its backoff sleeps no more.
    engine.failures = [503]
    engine.release()
    engine.records.push(record(2))
    await settle()
    pump.stop()
    await settle()
    assert.equal(clock.timers.length, 0)
    // A read in flight when it stops writes nothing.
    const late = new LogOutbox(memoryLogsDb('worker'))
    const slow = new ScriptedEngine()
    const other = new AuditPump({
      engine: slow,
      outbox: late,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    other.start()
    await settle()
    other.stop()
    slow.records = [record(1)]
    slow.release()
    await settle()
    assert.equal(late.count(), 0)
  })
})
