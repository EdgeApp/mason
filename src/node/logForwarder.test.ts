import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { Link, LinkError, type MethodTable } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import type { OutboxRow } from '../master/logs/types.js'
import type { EngineClock } from './engine.js'
import {
  FORWARD_ROW_MAX_BYTES,
  LogForwarder,
  logNodeMethods,
} from './logForwarder.js'
import { memoryLogsDb } from './logsDb.js'
import { LogOutbox, type OutboxEntry } from './logOutbox.js'
import { SystemLogCapture } from './systemLog.js'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

/** A clock whose timers fire only when the test says. */
class ManualClock implements EngineClock {
  timers = new Set<{ run: () => void; ms: number }>()
  now(): number {
    return 0
  }
  setTimeout(run: () => void, ms: number): unknown {
    const timer = { run, ms }
    this.timers.add(timer)
    return timer
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as { run: () => void; ms: number })
  }
  /** Fires every timer set so far, once. */
  async tick(): Promise<void> {
    const due = [...this.timers]
    this.timers.clear()
    for (const timer of due) timer.run()
    await settle()
  }
}

/** A worker's link to a master whose `logs.deliver` is `deliver`. */
function linked(
  deliver: (rows: OutboxRow[]) => unknown,
  workerMethods: MethodTable = {},
): { master: Link; worker: Link; batches: OutboxRow[][] } {
  const batches: OutboxRow[][] = []
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: 'worker',
    dialer: true,
    methods: {
      requests: {
        'logs.deliver': (params): unknown => {
          const rows = (params as { rows: OutboxRow[] }).rows
          batches.push(rows)
          return deliver(rows)
        },
      },
    },
  })
  const worker = new Link(b, {
    localRole: 'worker',
    peerRole: 'master',
    dialer: false,
    methods: workerMethods,
  })
  return { master, worker, batches }
}

const entries = (...ids: string[]): OutboxEntry[] =>
  ids.map((id) => ({
    stream: 'device_command' as const,
    id,
    at: 1,
    data: `{"id":"${id}"}`,
  }))

describe('LogForwarder', () => {
  it('sends at link up and every second, in acknowledged batches, until nothing is pending', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    outbox.enqueue(entries('a', 'b'))
    const { worker, batches } = linked((rows) => ({ acked: rows.at(-1)!.seq }))
    let link: Link | undefined = undefined
    const clock = new ManualClock()
    const forwarder = new LogForwarder({
      outbox,
      link: (): Link | undefined => link,
      log: (): void => undefined,
      clock,
    })
    forwarder.start()
    // No link: the tick sends nothing and keeps ticking.
    await clock.tick()
    assert.equal(outbox.count(), 2)
    assert.equal(clock.timers.size, 1)
    link = worker
    forwarder.connected()
    await settle()
    assert.deepEqual(
      batches.map((rows) => rows.map((row) => row.id)),
      [['a', 'b']],
    )
    assert.equal(outbox.count(), 0)
    // A new record goes at the next tick.
    outbox.enqueue(entries('c'))
    await clock.tick()
    assert.equal(outbox.count(), 0)
    assert.equal(forwarder.delivered, 2)
    // More than a batch: one request after another until all are sent.
    outbox.enqueue(Array.from({ length: 1500 }, (_, i) => entries(`r${i}`)[0]!))
    await forwarder.send()
    assert.deepEqual(
      batches.slice(2).map((rows) => rows.length),
      [1000, 500],
    )
    // Two sends at once share one turn.
    outbox.enqueue(entries('d'))
    await Promise.all([forwarder.send(), forwarder.send()])
    assert.equal(batches.length, 5)
    forwarder.stop()
    assert.equal(clock.timers.size, 0)
    await forwarder.send()
  })

  it('keeps rows on a timeout or a failure, and stops a turn at an ack short of the batch', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    outbox.enqueue(entries('a', 'b', 'c'))
    let answer: (rows: OutboxRow[]) => unknown = () =>
      new Promise(() => undefined)
    const { worker, batches } = linked((rows) => answer(rows))
    const lines: string[] = []
    const forwarder = new LogForwarder({
      outbox,
      link: (): Link => worker,
      log: (line): void => void lines.push(line),
      clock: new ManualClock(),
      timeoutMs: 50,
    })
    await forwarder.send()
    assert.equal(batches.length, 1)
    assert.equal(outbox.count(), 3)
    answer = (): never => {
      throw new Error('store busy')
    }
    await forwarder.send()
    assert.equal(outbox.count(), 3)
    // The master stored only the first: the rest waits for the next turn.
    answer = (rows): unknown => ({ acked: rows[0]!.seq })
    await forwarder.send()
    assert.equal(batches.length, 3)
    assert.deepEqual(
      outbox.batch().map((row) => row.id),
      ['b', 'c'],
    )
    // An answer without an ack deletes nothing.
    answer = (): unknown => ({})
    await forwarder.send()
    assert.equal(outbox.count(), 2)
    assert.deepEqual(lines, [])
  })

  it('drops, counts and logs a row too large for a link message, and sends the rows behind it (2.harness-review.3)', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const big = 'é'.repeat(FORWARD_ROW_MAX_BYTES / 2)
    outbox.enqueue([
      ...entries('a'),
      { stream: 'device_command', id: 'big', at: 1, data: `{"x":"${big}"}` },
      ...entries('b'),
    ])
    const { worker, batches } = linked((rows) => ({ acked: rows.at(-1)!.seq }))
    const lines: string[] = []
    const forwarder = new LogForwarder({
      outbox,
      link: (): Link => worker,
      log: (line): void => void lines.push(line),
      clock: new ManualClock(),
    })
    await forwarder.send()
    assert.deepEqual(
      batches.map((rows) => rows.map((row) => row.id)),
      [['a'], ['b']],
    )
    assert.equal(outbox.count(), 0)
    assert.equal(forwarder.dropped, 1)
    assert.deepEqual(lines, [
      `log forwarding: dropped the device_command row big, ${FORWARD_ROW_MAX_BYTES + 8} bytes, too large for a link message`,
    ])
    // A row just at the bound is sent.
    const fits = 'x'.repeat(FORWARD_ROW_MAX_BYTES - 2)
    outbox.enqueue([{ stream: 'system', id: 'fits', at: 1, data: fits }])
    await forwarder.send()
    assert.deepEqual(
      batches[2]!.map((row) => row.id),
      ['fits'],
    )
    assert.equal(forwarder.dropped, 1)
  })

  it('U10 rows that waited since an older version are sent with typed text as its length, and removed by seq, not rewritten', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const waiting = (id: string, text: string): OutboxEntry => ({
      stream: 'device_command',
      id,
      at: 1,
      data: JSON.stringify({
        id,
        kind: 'step',
        name: 'inputText',
        argsRedacted: { text },
      }),
    })
    // The size checked is the one sent: the long text goes as its length.
    const long = 'x'.repeat(FORWARD_ROW_MAX_BYTES)
    outbox.enqueue([
      waiting('a', 'made-up words'),
      ...entries('b'),
      waiting('c', long),
    ])
    const before = outbox.batch(10, Infinity)
    let first = true
    let held: OutboxRow[] = []
    const { worker, batches } = linked((rows) => {
      if (first) held = outbox.batch(10, Infinity)
      const { seq } = first ? rows[0]! : rows.at(-1)!
      first = false
      return { acked: seq }
    })
    const lines: string[] = []
    const forwarder = new LogForwarder({
      outbox,
      link: (): Link => worker,
      log: (line): void => void lines.push(line),
      clock: new ManualClock(),
    })
    await forwarder.send()
    assert.deepEqual(held, before, 'the rows are not rewritten')
    assert.deepEqual(outbox.batch(10, Infinity), before.slice(1))
    await forwarder.send()
    assert.equal(outbox.count(), 0)
    const sent = new Map(batches.flat().map((row) => [row.id, row]))
    for (const [i, length] of [
      [0, 13],
      [2, long.length],
    ] as const) {
      const row = before[i]!
      assert.deepEqual(sent.get(row.id), {
        ...row,
        data: JSON.stringify({
          id: row.id,
          kind: 'step',
          name: 'inputText',
          argsRedacted: { text: { redacted: length } },
        }),
      })
    }
    // A row with no typed text goes byte for byte.
    assert.deepEqual(sent.get('b'), before[1])
    assert.equal(forwarder.dropped, 0)
    assert.deepEqual(lines, [])
  })

  it('stops when the master refuses the node, until the next link up', async () => {
    const outbox = new LogOutbox(memoryLogsDb('host'))
    outbox.enqueue(entries('a'))
    let refuse = true
    const { worker, batches } = linked((rows) => {
      if (refuse) throw new LinkError('removed', 'refused')
      return { acked: rows.at(-1)!.seq }
    })
    const lines: string[] = []
    const forwarder = new LogForwarder({
      outbox,
      link: (): Link => worker,
      log: (line): void => void lines.push(line),
      clock: new ManualClock(),
    })
    await forwarder.send()
    await forwarder.send()
    assert.equal(batches.length, 1)
    assert.deepEqual(lines, [
      'log forwarding stopped: the master refused it (removed)',
    ])
    refuse = false
    forwarder.connected()
    await settle()
    assert.equal(outbox.count(), 0)
    // A master without the method stops it too.
    const [a, b] = memoryPair()
    new Link(a, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {},
    })
    const old = new Link(b, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: {},
    })
    outbox.enqueue(entries('b'))
    const toOld = new LogForwarder({
      outbox,
      link: (): Link => old,
      log: (line): void => void lines.push(line),
      clock: new ManualClock(),
    })
    await toOld.send()
    assert.match(lines.at(-1)!, /logs\.deliver is not allowed/)
    assert.equal(outbox.count(), 1)
  })

  it('logs.configure turns system-log shipping on and off', async () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    const capture = new SystemLogCapture({
      outbox,
      node: (): string => 'w1',
      role: 'worker',
    })
    const { master } = linked(() => ({}), logNodeMethods({ capture }))
    master.event('logs.configure', { system: true })
    await settle()
    assert.equal(capture.enabled(), true)
    master.event('logs.configure', { system: false })
    await settle()
    assert.equal(capture.enabled(), false)
    master.event('logs.configure')
    await settle()
    assert.equal(capture.enabled(), false)
    // Without a capture it is accepted and does nothing.
    logNodeMethods({}).events!['logs.configure']!({ system: true }, master)
  })
})
