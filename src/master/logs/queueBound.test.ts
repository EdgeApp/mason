import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import {
  FakeLocalLogStore,
  fakeLogHost,
  openFakeLogs,
} from '../../test/fakeLocalLogStore.js'
import { QueueBound, QueueTotal } from './queueBound.js'
import type { OutboxRow } from './types.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'queue-bound-'),
  )

const aggregate = (db: DatabaseSync): { rows: number; bytes: number } => {
  const row = db
    .prepare(
      'SELECT count(*) AS n, coalesce(sum(length(CAST(data AS BLOB))), 0) AS b FROM log_outbox',
    )
    .get() as { n: number; b: number }
  return { rows: Number(row.n), bytes: Number(row.b) }
}

function row(
  id: string,
  data: string,
  stream: OutboxRow['stream'] = 'system',
): Omit<OutboxRow, 'seq'> {
  return { stream, id, at: Date.now(), data }
}

describe('QueueTotal: the send queue as a running total', () => {
  it('counts UTF-8 bytes from the seed, adds stored inserts only, subtracts a drain, and reseeds the same after a restart', async () => {
    const file = path.join(root(), 'logs.sqlite')
    let db = openFakeLogs(file)
    const insert = db.prepare(
      'INSERT INTO log_outbox(stream,id,at,data) VALUES(?,?,?,?)',
    )
    insert.run('system', 'a', 1, '"é"')
    insert.run('system', 'b', 2, '"😀"')
    const seeded = new QueueTotal()
    seeded.seed(db)
    // 3 + 4 characters, 4 + 6 bytes.
    assert.deepEqual(seeded.get(), { rows: 2, bytes: 10 })
    assert.deepEqual(seeded.get(), aggregate(db))

    // Through a writer that calls added() after its commit.
    const local = new FakeLocalLogStore(db)
    const host = fakeLogHost(local, db)
    assert.deepEqual(host.total.get(), { rows: 2, bytes: 10 })
    assert.equal(host.enqueue([row('c', '"ü-1"'), row('d', '"ü-22"')]), 2)
    assert.deepEqual(host.total.get(), { rows: 4, bytes: 10 + 6 + 7 })
    // INSERT OR IGNORE of an id already there stores nothing and adds nothing.
    assert.equal(host.enqueue([row('c', '"ü-1"')]), 0)
    assert.deepEqual(host.total.get(), aggregate(db))

    // A drain turn removes what its delete removed.
    assert.equal(await host.drainOnce(), 4)
    assert.deepEqual(host.total.get(), { rows: 0, bytes: 0 })
    assert.deepEqual(aggregate(db), { rows: 0, bytes: 0 })
    host.enqueue([row('e', '"é😀"', 'device_command')])
    const before = host.total.get()
    await host.close()
    db.close()

    // A restart seeds again from the file.
    db = openFakeLogs(file)
    const reseeded = new QueueTotal()
    reseeded.seed(db)
    assert.deepEqual(reseeded.get(), before)
    assert.deepEqual(reseeded.get(), aggregate(db))
    db.close()
  })

  it('get() runs no statement: 1,000 reads after the seed prepare and exec nothing', () => {
    const db = openFakeLogs(path.join(root(), 'logs.sqlite'))
    db.prepare('INSERT INTO log_outbox(stream,id,at,data) VALUES(?,?,?,?)').run(
      'system',
      'a',
      1,
      'x'.repeat(100),
    )
    let statements = 0
    const counting = new Proxy(db, {
      get(target, name, receiver): unknown {
        const value = Reflect.get(target, name, receiver) as unknown
        if (name === 'prepare' || name === 'exec')
          return (...args: unknown[]): unknown => {
            statements++
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value
      },
    })
    const total = new QueueTotal()
    total.seed(counting)
    assert.equal(statements, 1)
    statements = 0
    for (let i = 0; i < 1000; i++)
      assert.deepEqual(total.get(), { rows: 1, bytes: 100 })
    assert.equal(statements, 0)
    // removed() never goes below zero.
    total.removed(5, 500)
    assert.deepEqual(total.get(), { rows: 0, bytes: 0 })
    db.close()
  })
})

describe('QueueBound: the master queue past its bound', () => {
  it('accepts under the bound; at it drops and counts system lines from a node or the master, refuses a node’s record and holds the master’s own; accepts again under it', () => {
    const MIB = 1024 * 1024
    let bytes = MIB - 1
    const bound = new QueueBound({
      queue: (): { rows: number; bytes: number } => ({ rows: 10, bytes }),
      queueMb: (): number => 1,
    })
    assert.equal(bound.boundBytes(), MIB)
    assert.equal(bound.decide('system', 'node'), 'accept')
    assert.equal(bound.decide('device_command', 'node'), 'accept')
    assert.equal(bound.decide('ssh_session', 'master'), 'accept')
    assert.equal(bound.notice(), undefined)
    assert.equal(bound.droppedSystem, 0)

    bytes = MIB
    assert.equal(bound.decide('system', 'node'), 'drop')
    assert.equal(bound.decide('system', 'master'), 'drop')
    assert.equal(bound.droppedSystem, 2)
    assert.equal(bound.decide('device_command', 'node'), 'refuse')
    assert.equal(bound.decide('ssh_session', 'node'), 'refuse')
    assert.equal(bound.decide('device_command', 'master'), 'hold')
    assert.equal(bound.decide('ssh_session', 'master'), 'hold')
    assert.equal(
      bound.notice(),
      'Log send queue at its bound (1 MB): system lines are being dropped, nodes are holding records',
    )

    bytes = 10
    assert.equal(bound.decide('system', 'master'), 'accept')
    assert.equal(bound.decide('device_command', 'node'), 'accept')
    assert.equal(bound.decide('device_command', 'master'), 'accept')
    assert.equal(bound.droppedSystem, 2)
    assert.equal(bound.notice(), undefined)
  })
})
