import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { MasterDatabase } from './database.js'
import { resourceEventLines } from './resourceEvents.js'
import type { Actor } from './roles.js'

const mona: Actor = { role: 'manager', accountId: 1, label: 'account:1' }
const turn = async (): Promise<void> => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

const listening = (): {
  database: MasterDatabase
  lines: string[]
} => {
  const database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => 1_800_000_000_000,
  )
  database.db
    .prepare(
      "INSERT INTO accounts(id,name,role,created_at) VALUES(1,'mona','manager',0)",
    )
    .run()
  const lines: string[] = []
  database.audited.add(resourceEventLines(database, (line) => lines.push(line)))
  return { database, lines }
}

describe('Resource events as master system-log lines', () => {
  it('U2.7 writes one line per committed storage, pair, snapshot and restore row, and none for other actions or a rolled-back row', async () => {
    const { database, lines } = listening()
    database.audit(mona, 'testStorage.create', 'masonhub-a')
    database.audit(mona, 'addressPair.import', 'pair-1')
    database.audit(mona, 'testSnapshot.create', 'snap-1')
    database.audit(mona, 'testMachine.restore', 'tm-abcdef2345 snap-1')
    database.audit(mona, 'testMachine.create', 'tm-abcdef2345')
    database.audit(
      { role: 'tester', label: 'websocket key:k1' },
      'ssh.session',
      'tm-abcdef2345',
    )
    assert.throws(() =>
      database.transaction(() => {
        database.audit(mona, 'testStorage.delete', 'masonhub-b')
        throw new Error('rolled back')
      }),
    )
    // Nothing is written in the audit's own turn.
    assert.equal(lines.length, 0)
    await turn()
    assert.deepEqual(lines, [
      'testStorage.create masonhub-a by account:1',
      'addressPair.import pair-1 by account:1',
      'testSnapshot.create snap-1 by account:1',
      'testMachine.restore tm-abcdef2345 snap-1 by account:1',
    ])
  })

  it('U2.9 a listener that throws is logged, and the audit row is still written', async () => {
    const { database, lines } = listening()
    database.audited.add(() => {
      throw new Error('listener down')
    })
    const errors: string[] = []
    const original = console.error
    console.error = (line: string): void => {
      errors.push(line)
    }
    try {
      database.audit(mona, 'testStorage.create', 'masonhub-c')
    } finally {
      console.error = original
    }
    assert.equal(
      database.db
        .prepare(
          "SELECT count(*) AS n FROM audit WHERE action='testStorage.create'",
        )
        .get()!.n,
      1,
    )
    assert.deepEqual(errors, [
      'An audit listener failed on testStorage.create: listener down',
    ])
    await turn()
    assert.deepEqual(lines, ['testStorage.create masonhub-c by account:1'])
  })

  it('U2.10 a rolled-back row whose rowid a committed row takes before the check writes only the committed row', async () => {
    const { database, lines } = listening()
    const rowids: number[] = []
    database.audited.add((entry) => rowids.push(entry.rowid))
    assert.throws(() =>
      database.transaction(() => {
        database.audit(mona, 'testStorage.create', 'masonhub-d')
        throw new Error('rolled back')
      }),
    )
    database.audit(mona, 'addressPair.import', 'pair-2')
    // The second insert took the rolled-back row's rowid.
    assert.equal(rowids.length, 2)
    assert.equal(rowids[0], rowids[1])
    await turn()
    assert.deepEqual(lines, ['addressPair.import pair-2 by account:1'])
  })

  it('writes nothing once the database has closed', async () => {
    const { database, lines } = listening()
    database.audit(mona, 'testStorage.create', 'masonhub-e')
    database.db.close()
    await turn()
    assert.equal(lines.length, 0)
  })
})
