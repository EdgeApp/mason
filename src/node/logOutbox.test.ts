import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { memoryLogsDb } from './logsDb.js'
import { LogOutbox, type OutboxEntry } from './logOutbox.js'

const entry = (
  id: string,
  stream: OutboxEntry['stream'] = 'device_command',
  data = `{"id":"${id}"}`,
): OutboxEntry => ({ stream, id, at: 1_000, data })

describe('LogOutbox', () => {
  it('batches in seq order within the row and byte bounds, at least one row', () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    let told = 0
    const unsubscribe = outbox.onEnqueue(() => told++)
    assert.equal(outbox.enqueue(['a', 'b', 'c', 'd'].map((id) => entry(id))), 4)
    assert.equal(told, 1)
    assert.equal(outbox.enqueue([]), 0)
    const all = outbox.batch()
    assert.deepEqual(
      all.map((row) => row.id),
      ['a', 'b', 'c', 'd'],
    )
    assert(all.every((row, i) => i === 0 || row.seq > all[i - 1]!.seq))
    assert.deepEqual(all[0], {
      seq: all[0]!.seq,
      stream: 'device_command',
      id: 'a',
      at: 1000,
      data: '{"id":"a"}',
    })
    assert.equal(outbox.batch(2).length, 2)
    // `{"id":"a"}` is 16 bytes in a link message; two fit in 32.
    assert.equal(outbox.batch(1000, 32).length, 2)
    // A row larger than the bound still goes, alone.
    assert.equal(outbox.batch(1000, 1).length, 1)
    unsubscribe()
    outbox.enqueue([entry('e')])
    assert.equal(told, 1)
  })

  it('ignores a duplicate id and deletes up to an ack', () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    outbox.enqueue([entry('a'), entry('b')])
    assert.equal(outbox.enqueue([entry('a'), entry('c')]), 1)
    assert.equal(outbox.count(), 3)
    const [a, b] = outbox.batch()
    assert.equal(outbox.acknowledge(b!.seq), 2)
    assert.deepEqual(
      outbox.batch().map((row) => row.id),
      ['c'],
    )
    assert.equal(outbox.acknowledge(a!.seq), 0)
    assert.equal(outbox.bytes(), Buffer.byteLength('{"id":"c"}'))
  })

  it('upsertSession: a pending start is replaced by its end, which takes a new seq', () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    outbox.upsertSession(entry('s1', 'ssh_session', '{"start":1}'))
    outbox.enqueue([entry('x')])
    const [start] = outbox.batch()
    outbox.upsertSession(entry('s1', 'ssh_session', '{"start":1,"end":2}'))
    const rows = outbox.batch()
    assert.deepEqual(
      rows.map((row) => [row.id, row.data]),
      [
        ['x', '{"id":"x"}'],
        ['s1', '{"start":1,"end":2}'],
      ],
    )
    assert(rows[1]!.seq > start!.seq)
    // With the start already gone, the end is a row of its own.
    outbox.acknowledge(rows[1]!.seq)
    outbox.upsertSession(entry('s1', 'ssh_session', '{"end":3}'))
    assert.equal(outbox.count('ssh_session'), 1)
  })

  it('remove deletes exactly the given seqs: an end enqueued while its start is held stays', () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    outbox.upsertSession(entry('s1', 'ssh_session', '{"start":1}'))
    const held = outbox.batch()
    outbox.upsertSession(entry('s1', 'ssh_session', '{"end":2}'))
    // The start was replaced meanwhile; deleting its seq removes nothing.
    assert.equal(outbox.remove(held.map((row) => row.seq)), 0)
    assert.deepEqual(
      outbox.batch().map((row) => row.data),
      ['{"end":2}'],
    )
  })

  it('over its bound drops the oldest system rows first and never records, then says so', () => {
    const big = 'x'.repeat(100)
    const outbox = new LogOutbox(memoryLogsDb('worker'), { boundBytes: 450 })
    assert.equal(outbox.notice(), undefined)
    outbox.enqueue([
      entry('s1', 'system', big),
      entry('r1', 'device_command', big),
      entry('s2', 'system', big),
      entry('r2', 'device_command', big),
    ])
    assert.equal(outbox.bytes(), 400)
    // A fifth row tips it over: the oldest system line goes.
    outbox.enqueue([entry('s3', 'system', big)])
    assert.deepEqual(
      outbox.batch().map((row) => row.id),
      ['r1', 's2', 'r2', 's3'],
    )
    assert.equal(outbox.meta('droppedSystem'), '1')
    // Records over the bound stay, every system line goes, and status says so.
    outbox.enqueue([entry('r3'), entry('r4', 'device_command', big)])
    outbox.enqueue([entry('r5', 'device_command', big.repeat(10))])
    assert.deepEqual(
      outbox.batch().map((row) => row.id),
      ['r1', 'r2', 'r3', 'r4', 'r5'],
    )
    assert.equal(outbox.meta('droppedSystem'), '3')
    assert.match(
      outbox.notice()!,
      /^log outbox over its bound with 0 MB of records$/,
    )
    // The master's own outbox has no bound.
    assert.equal(new LogOutbox(memoryLogsDb('master')).notice(), undefined)
  })

  it('keeps marks, prunes by time and rolls back a failed transaction', () => {
    const outbox = new LogOutbox(memoryLogsDb('worker'))
    assert.equal(outbox.meta('engineAckedSeq'), undefined)
    outbox.setMeta('engineAckedSeq', 7)
    outbox.setMeta('engineAckedSeq', 9)
    assert.equal(outbox.meta('engineAckedSeq'), '9')
    outbox.enqueue([
      { ...entry('old'), at: 10 },
      { ...entry('new'), at: 20 },
    ])
    assert.equal(outbox.pruneBefore(15), 1)
    assert.throws(() =>
      outbox.transaction(() => {
        outbox.enqueue([entry('lost')])
        outbox.setMeta('engineAckedSeq', 12)
        throw new Error('fails')
      }),
    )
    assert.equal(outbox.meta('engineAckedSeq'), '9')
    assert.deepEqual(
      outbox.batch().map((row) => row.id),
      ['new'],
    )
    assert.equal(outbox.bytes(), Buffer.byteLength('{"id":"new"}'))
    // Inside a transaction already open, it joins it.
    outbox.db.exec('BEGIN')
    assert.equal(
      outbox.transaction(() => 5),
      5,
    )
    outbox.db.exec('ROLLBACK')
  })
})
