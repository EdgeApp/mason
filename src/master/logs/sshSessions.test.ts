import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import { memoryLogsDb, openLogsDb } from '../../node/logsDb.js'
import { LogOutbox } from '../../node/logOutbox.js'
import { feedSessions, main } from '../../test/sshSessionFeeder.js'
import { LogDrain } from './ingest.js'
import { LocalLogStore } from './localStore.js'
import { SshSessionRecorder, type RelaySessionRecord } from './sshSessions.js'
import type { LogStore } from './store.js'
import type { OutboxRow, SshSessionRecord } from './types.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'ssh-'))

const START = Date.parse('2026-12-02T12:00:00.000Z')

const session = (
  fields: Partial<RelaySessionRecord> = {},
): RelaySessionRecord => ({
  id: 'relay-1',
  principal: 'key:7',
  machine: 'mac-1',
  transport: 'websocket',
  address: '192.0.2.20',
  start: START,
  bytesIn: 0,
  bytesOut: 0,
  forwards: [],
  ...fields,
})

const ended = (fields: Partial<RelaySessionRecord> = {}): RelaySessionRecord =>
  session({
    end: START + 1000,
    endReason: 'client',
    bytesIn: 1000,
    bytesOut: 2000,
    forwards: [{ host: '127.0.0.1', port: 5432, bytes: 500 }],
    ...fields,
  })

/** The master's logs.sqlite in memory: its outbox, its store and a drain between them. */
const master = (): {
  outbox: LogOutbox
  store: LocalLogStore
  drain: LogDrain
  recorder: SshSessionRecorder<{ serial: string }>
  certificates: Array<{ serial: string }>
  stored: () => Promise<SshSessionRecord[]>
} => {
  const db = memoryLogsDb('master')
  const outbox = new LogOutbox(db)
  const store = new LocalLogStore(db, { now: (): number => START })
  const certificates: Array<{ serial: string }> = []
  return {
    outbox,
    store,
    drain: new LogDrain({
      outbox,
      store: () => store,
      log: () => undefined,
    }),
    recorder: new SshSessionRecorder({
      outbox,
      node: (): string => 'm',
      certificate: (record) => void certificates.push(record),
    }),
    certificates,
    stored: async () => (await store.sshSessions({ limit: 1000 })).records,
  }
}

/** One drain turn, run to its end. */
const turn = async (drain: LogDrain): Promise<void> => {
  drain.start()
  await drain.settled()
  await drain.stop()
}

describe('SshSessionRecorder: SSH sessions into the master’s outbox and store', () => {
  it('a start, drained, then its end make one stored session with the counts and forwards', async () => {
    const m = master()
    m.recorder.sessionStart(ended())
    assert.equal(m.outbox.count('ssh_session'), 1)
    await turn(m.drain)
    assert.deepEqual(await m.stored(), [
      {
        id: 'relay-1',
        node: 'm',
        principal: 'key:7',
        machine: 'mac-1',
        transport: 'websocket',
        address: '192.0.2.20',
        start: '2026-12-02T12:00:00.000Z',
        bytesIn: 1000,
        bytesOut: 2000,
        forwards: [{ host: '127.0.0.1', port: 5432, bytes: 500 }],
      },
    ])
    m.recorder.sessionEnd(ended())
    await turn(m.drain)
    assert.deepEqual(await m.stored(), [
      {
        id: 'relay-1',
        node: 'm',
        principal: 'key:7',
        machine: 'mac-1',
        transport: 'websocket',
        address: '192.0.2.20',
        start: '2026-12-02T12:00:00.000Z',
        end: '2026-12-02T12:00:01.000Z',
        endReason: 'client',
        bytesIn: 1000,
        bytesOut: 2000,
        forwards: [{ host: '127.0.0.1', port: 5432, bytes: 500 }],
      },
    ])
    assert.equal(m.outbox.count(), 0)
  })

  it('an end before any drain turn replaces its start in the outbox: one row, the end', async () => {
    const m = master()
    m.recorder.sessionStart(session())
    m.recorder.sessionEnd(ended())
    assert.equal(m.outbox.count(), 1)
    const [row] = m.outbox.batch()
    assert.equal(
      (JSON.parse(row!.data) as SshSessionRecord).end,
      '2026-12-02T12:00:01.000Z',
    )
    assert.equal(row!.at, START + 1000)
    await turn(m.drain)
    const [stored] = await m.stored()
    assert.equal(stored!.end, '2026-12-02T12:00:01.000Z')
    assert.equal(stored!.bytesIn, 1000)
  })

  it('U2.4 an end made while the drain holds the start in flight survives that turn, and the next writes it: one stored row, the end', async () => {
    const db = memoryLogsDb('master')
    const outbox = new LogOutbox(db)
    const local = new LocalLogStore(memoryLogsDb('master'), {
      now: (): number => START,
    })
    let release: (() => void) | undefined
    const written: OutboxRow[][] = []
    // A store whose first write waits for the test: the drain's turn is in flight.
    const slow: LogStore = {
      kind: 'local',
      write: async (rows) => {
        written.push(rows)
        if (written.length === 1)
          await new Promise<void>((resolve) => (release = resolve))
        await local.write(rows)
      },
      deviceCommands: local.deviceCommands.bind(local),
      sshSessions: local.sshSessions.bind(local),
      prune: local.prune.bind(local),
      status: local.status.bind(local),
      close: local.close.bind(local),
    }
    const drain = new LogDrain({
      outbox,
      store: (): LogStore => slow,
      log: (): void => {},
    })
    const recorder = new SshSessionRecorder({ outbox, node: (): string => 'm' })
    recorder.sessionStart(session())
    drain.start()
    while (release == null) await new Promise((r) => setImmediate(r))
    recorder.sessionEnd(ended())
    // The pending start gave way to the end, which has a seq of its own.
    assert.equal(outbox.count(), 1)
    assert.equal(written[0]!.length, 1)
    assert(outbox.batch()[0]!.seq > written[0]![0]!.seq)
    release()
    await drain.settled()
    await drain.stop()
    assert.equal(outbox.count(), 0)
    assert.equal(written.length, 2)
    assert.equal(written[0]![0]!.data.includes('"end"'), false)
    assert.equal(written[1]![0]!.data.includes('"end"'), true)
    const stored = (await local.sshSessions({ limit: 10 })).records
    assert.equal(stored.length, 1)
    assert.equal(stored[0]!.end, '2026-12-02T12:00:01.000Z')
    assert.equal(stored[0]!.bytesOut, 2000)
  })

  it('maps the relay’s shapes: ISO or ms times, in-process as local, counts never negative; certificates go to the fallback', async () => {
    const m = master()
    assert.deepEqual(
      m.recorder.recordOf(
        session({
          id: 'r2',
          transport: 'in-process',
          address: '',
          start: '2026-12-02T12:00:00Z',
          end: '2026-12-02T12:00:02.5Z',
          endReason: 'revoked',
          bytesIn: -5,
          bytesOut: Number.NaN,
          forwards: [{ host: 'db', port: 5432, bytes: 1.6 }],
        }),
      ),
      {
        id: 'r2',
        node: 'm',
        principal: 'key:7',
        machine: 'mac-1',
        transport: 'local',
        start: '2026-12-02T12:00:00.000Z',
        end: '2026-12-02T12:00:02.500Z',
        endReason: 'revoked',
        bytesIn: 0,
        bytesOut: 0,
        forwards: [{ host: 'db', port: 5432, bytes: 2 }],
      },
    )
    // An end reason without an end is not kept; a start keeps none.
    const open = m.recorder.recordOf(session({ endReason: 'error' }))
    assert.equal(open.endReason, undefined)
    assert.equal(open.end, undefined)
    // A relay that gives no forwards list stores an empty one.
    const bare = m.recorder.recordOf({
      ...session(),
      forwards: undefined as unknown as [],
    })
    assert.deepEqual(bare.forwards, [])
    assert.throws(
      () => m.recorder.sessionStart(session({ start: 'yesterday' })),
      /A session's start is a time/,
    )
    assert.throws(
      () => m.recorder.recordOf(session({ end: 'later' })),
      /A session's end is a time/,
    )
    // An end without its time is stamped now.
    const before = Date.now()
    m.recorder.sessionEnd(session({ id: 'r3' }))
    const [row] = m.outbox.batch()
    const record = JSON.parse(row!.data) as SshSessionRecord
    assert(Date.parse(record.end!) >= before)
    // Certificates are not session rows: they go to P10's audit writer.
    m.recorder.certificate({ serial: 'c1' })
    assert.deepEqual(m.certificates, [{ serial: 'c1' }])
    assert.equal(m.outbox.count(), 1)
    new SshSessionRecorder({
      outbox: m.outbox,
      node: (): string => 'm',
    }).certificate({})
  })

  it('the feeder records n sessions into a master’s logs.sqlite beside it, each with a start, a wait and an end', async function () {
    this.timeout(20_000)
    const data = root()
    const ids = await feedSessions({
      data,
      sessions: 3,
      node: 'feeder-master',
      waitMs: 10,
    })
    assert.equal(ids.length, 3)
    assert.equal(new Set(ids).size, 3)
    const db = openLogsDb(data, 'master')
    try {
      const outbox = new LogOutbox(db)
      assert.equal(outbox.count('ssh_session'), 3)
      const store = new LocalLogStore(db)
      const drain = new LogDrain({
        outbox,
        store: (): LogStore => store,
        log: (): void => {},
      })
      await turn(drain)
      const stored = (await store.sshSessions({ limit: 10 })).records
      assert.deepEqual(stored.map((r) => r.id).sort(), [...ids].sort())
      for (const record of stored) {
        assert.equal(record.node, 'feeder-master')
        assert.equal(record.transport, 'websocket')
        assert.equal(record.endReason, 'client')
        assert(record.end != null && record.end >= record.start)
        assert(record.bytesIn > 0 && record.bytesOut > 0)
        assert.equal(record.forwards.length, 1)
      }
    } finally {
      db.close()
    }
    // The command line: its usage, and a run that names what it recorded.
    const out: string[] = []
    assert.equal(await main([], (line) => void out.push(line)), 2)
    assert.equal(
      await main(['--data', data, '--sessions', '0'], (l) => void out.push(l)),
      2,
    )
    assert.match(out[0]!, /^Usage: node lib\/test\/sshSessionFeeder\.js/)
    const other = root()
    assert.equal(
      await main(['--data', other, '--sessions', '1'], (l) => void out.push(l)),
      0,
    )
    assert.match(out.at(-1)!, /^recorded feeder-[0-9a-f]{8}-1$/)
    assert(existsSync(path.join(other, 'logs.sqlite')))
  })
})
