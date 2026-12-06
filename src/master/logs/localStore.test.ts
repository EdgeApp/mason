import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { memoryLogsDb } from '../../node/logsDb.js'
import { LogOutbox } from '../../node/logOutbox.js'
import {
  decodeCursor,
  encodeCursor,
  LocalLogStore,
  retentionCutoff,
} from './localStore.js'
import type {
  DeviceCommandRecord,
  OutboxRow,
  SshSessionRecord,
} from './types.js'

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

const command = (
  n: number,
  fields: Partial<DeviceCommandRecord> = {},
): DeviceCommandRecord => ({
  id: `spool:${n}`,
  at: new Date(NOW - n * 1000).toISOString(),
  node: 'w1',
  deviceId: 'pixel@w1',
  deviceModel: 'Pixel 8',
  platform: 'android',
  principal: 'key:7',
  kind: 'command',
  name: 'tapOn',
  argsRedacted: { text: 'Login' },
  result: 'ok',
  durationMs: 12,
  ...fields,
})

const session = (
  id: string,
  fields: Partial<SshSessionRecord> = {},
): SshSessionRecord => ({
  id,
  node: 'm',
  principal: 'key:3',
  machine: 'mac-1',
  transport: 'websocket',
  start: new Date(NOW - 60_000).toISOString(),
  bytesIn: 0,
  bytesOut: 0,
  forwards: [],
  ...fields,
})

let seq = 0
const row = <T extends { id: string }>(
  stream: OutboxRow['stream'],
  record: T,
  data = JSON.stringify(record),
): OutboxRow => ({ seq: ++seq, stream, id: record.id, at: NOW, data })

describe('LocalLogStore', () => {
  it('writes and reads every field of a device command, once by id', async () => {
    const store = new LocalLogStore(memoryLogsDb('master'), {
      now: (): number => NOW,
    })
    const full = command(1, {
      entryNode: 'h1',
      leaseId: 'lease-1@w1',
      clientLabel: 'e2',
      clientAddress: '192.0.2.10',
      kind: 'step',
      name: 'inputText',
      argsRedacted: {
        text: 'e2-typed',
        env: { API_HOST: 'h', API_TOKEN: { redacted: 6 } },
      },
      result: 'unsure',
      error: 'not sure',
      flowId: 'f'.repeat(16),
      costUsd: 0.0125,
      spoolDropped: 3,
    })
    const bare = command(2)
    await store.write([
      row('device_command', full),
      row('device_command', bare),
      // The same id again changes nothing.
      row('device_command', { ...full, name: 'other' }),
    ])
    const page = await store.deviceCommands({ limit: 10 })
    assert.deepEqual(page, { records: [full, bare] })
    assert.equal(store.droppedRows, 0)
    const status = await store.status()
    assert.deepEqual(status, {
      store: 'local',
      retentionDays: 30,
      oldest: bare.at,
      counts: { deviceCommands: 2, sshSessions: 0 },
    })
    await store.close()
  })

  it('an SSH session’s end replaces its start, and never the other way', async () => {
    const store = new LocalLogStore(memoryLogsDb('master'), {
      now: (): number => NOW,
    })
    const start = session('s1', { address: '192.0.2.4' })
    const end = session('s1', {
      address: '192.0.2.4',
      end: new Date(NOW).toISOString(),
      endReason: 'client',
      bytesIn: 100,
      bytesOut: 200,
      forwards: [{ host: '127.0.0.1', port: 5432, bytes: 50 }],
    })
    await store.write([row('ssh_session', start)])
    assert.deepEqual((await store.sshSessions({ limit: 5 })).records, [start])
    assert.deepEqual(
      (await store.sshSessions({ limit: 5, open: true })).records,
      [start],
    )
    await store.write([row('ssh_session', end)])
    assert.deepEqual((await store.sshSessions({ limit: 5 })).records, [end])
    // A late copy of the start does not reopen it.
    await store.write([row('ssh_session', start)])
    assert.deepEqual((await store.sshSessions({ limit: 5 })).records, [end])
    assert.deepEqual(
      (await store.sshSessions({ limit: 5, open: true })).records,
      [],
    )
    assert.equal((await store.status()).counts.sshSessions, 1)
  })

  it('counts and drops system rows, records older than 30 days, rows that are not records and commands not under their own id', async () => {
    const store = new LocalLogStore(memoryLogsDb('master'), {
      now: (): number => NOW,
    })
    await store.write([
      row('system', { id: 'w1:masond:1' }),
      row(
        'device_command',
        command(1, { at: new Date(NOW - 31 * DAY).toISOString() }),
      ),
      row(
        'ssh_session',
        session('old', {
          start: new Date(NOW - 32 * DAY).toISOString(),
          end: new Date(NOW - 31 * DAY).toISOString(),
        }),
      ),
      row('device_command', { id: 'bad' }, 'not json'),
      row(
        'device_command',
        { id: 'no-device' },
        '{"id":"x","at":"2026-12-02T00:00:00Z"}',
      ),
      row(
        'ssh_session',
        { id: 'bad-end' },
        JSON.stringify({ ...session('e'), end: 'never' }),
      ),
      { ...row('device_command', command(5)), stream: 'other' as 'system' },
      // A command whose own id is not its row's (2.harness-review.1).
      { ...row('device_command', command(6)), id: 'spool:99' },
    ])
    assert.equal(store.droppedSystem, 1)
    assert.equal(store.droppedRows, 7)
    assert.deepEqual((await store.status()).counts, {
      deviceCommands: 0,
      sshSessions: 0,
    })
    assert.equal((await store.status()).oldest, undefined)
  })

  it('rounds numbers for INTEGER columns, and drops alone a row the tables refuse; a database failure still fails the batch (1.harness-review.5)', async () => {
    const db = memoryLogsDb('master')
    const store = new LocalLogStore(db, { now: (): number => NOW })
    const odd = command(1, { spoolDropped: 1.5, durationMs: 1e300 })
    const big = session('big', { bytesIn: 1e300, bytesOut: 2.4 })
    db.exec(
      "CREATE TRIGGER poison BEFORE INSERT ON device_commands WHEN NEW.id='spool:2' BEGIN SELECT RAISE(ABORT, 'poisoned'); END",
    )
    await store.write([
      row('device_command', odd),
      row('device_command', command(2)),
      row('device_command', command(3)),
      row('ssh_session', big),
    ])
    assert.equal(store.droppedRows, 1)
    assert.deepEqual(
      (await store.deviceCommands({ limit: 10 })).records.map((r) => [
        r.id,
        r.durationMs,
        r.spoolDropped,
      ]),
      [
        ['spool:1', 0, 2],
        ['spool:3', 12, undefined],
      ],
    )
    const [stored] = (await store.sshSessions({ limit: 5 })).records
    assert.deepEqual([stored?.bytesIn, stored?.bytesOut], [0, 2])
    // A failure that is not the row's leaves the whole batch unwritten.
    db.exec(
      "CREATE TRIGGER broken BEFORE INSERT ON device_commands WHEN NEW.id='spool:5' BEGIN SELECT * FROM missing; END",
    )
    await assert.rejects(
      store.write([
        row('device_command', command(4)),
        row('device_command', command(5)),
      ]),
      /no such table/,
    )
    assert.equal((await store.status()).counts.deviceCommands, 2)
    assert.equal(db.isTransaction, false)
  })

  it('filters each field exactly, by time, and pages with the cursor without a gap or a repeat', async () => {
    const store = new LocalLogStore(memoryLogsDb('master'), {
      now: (): number => NOW,
    })
    const records: DeviceCommandRecord[] = []
    for (let n = 1; n <= 250; n++)
      records.push(
        command(n, {
          deviceId: n % 2 === 0 ? 'pixel@w1' : 'iphone@w1',
          leaseId: n <= 100 ? 'l1@w1' : undefined,
          flowId: n === 7 ? 'flow7' : undefined,
          kind: n % 5 === 0 ? 'step' : 'command',
          result: n === 3 ? 'failed' : 'ok',
          // Two records share a time: the id breaks the tie.
          at: new Date(NOW - Math.ceil(n / 2) * 1000).toISOString(),
        }),
      )
    await store.write(records.map((record) => row('device_command', record)))
    const seen = new Set<string>()
    let before: string | undefined
    let pages = 0
    do {
      const page = await store.deviceCommands({
        limit: 100,
        ...(before == null ? {} : { before }),
      })
      for (const record of page.records) {
        assert(!seen.has(record.id), record.id)
        seen.add(record.id)
      }
      before = page.next
      pages++
    } while (before != null)
    assert.equal(seen.size, 250)
    assert.equal(pages, 3)
    const count = async (
      query: Omit<Parameters<LocalLogStore['deviceCommands']>[0], 'limit'>,
    ): Promise<number> =>
      (await store.deviceCommands({ ...query, limit: 1000 })).records.length
    assert.equal(await count({ device: 'pixel@w1' }), 125)
    assert.equal(await count({ lease: 'l1@w1' }), 100)
    assert.equal(await count({ flow: 'flow7' }), 1)
    assert.equal(await count({ kind: 'step' }), 50)
    assert.equal(await count({ result: 'failed' }), 1)
    assert.equal(await count({ principal: 'key:7', node: 'w1' }), 250)
    assert.equal(await count({ principal: 'key:8' }), 0)
    assert.equal(await count({ since: NOW - 10_000 }), 20)
    assert.equal(await count({ until: NOW - 120_000 }), 12)
    // Newest first.
    const first = await store.deviceCommands({ limit: 2 })
    assert.deepEqual(
      first.records.map((record) => record.id),
      ['spool:2', 'spool:1'],
    )
    assert.throws(() => decodeCursor('bm90LWEtY3Vyc29y'), /cursor/)
    await assert.rejects(store.deviceCommands({ limit: 5, before: 'xyz' }))
    assert.deepEqual(decodeCursor(encodeCursor(5, 'a:b')), { at: 5, id: 'a:b' })
    // Sessions page and filter the same way.
    await store.write(
      Array.from({ length: 5 }, (_, i) =>
        row(
          'ssh_session',
          session(`s${i}`, {
            machine: i < 2 ? 'mac-2' : 'mac-1',
            principal: i === 0 ? 'stage:r/s' : 'key:3',
            start: new Date(NOW - i * 1000).toISOString(),
          }),
        ),
      ),
    )
    const sessions = await store.sshSessions({ limit: 3 })
    assert.equal(sessions.records.length, 3)
    const rest = await store.sshSessions({ limit: 3, before: sessions.next! })
    assert.equal(rest.records.length, 2)
    assert.equal(rest.next, undefined)
    assert.equal(
      (await store.sshSessions({ limit: 9, machine: 'mac-2' })).records.length,
      2,
    )
    assert.equal(
      (await store.sshSessions({ limit: 9, principal: 'stage:r/s' })).records
        .length,
      1,
    )
    assert.equal(
      (
        await store.sshSessions({
          limit: 9,
          since: NOW - 2500,
          until: NOW - 500,
        })
      ).records.length,
      2,
    )
  })

  it('prunes device commands by time and sessions by their end, else their start', async () => {
    const db = memoryLogsDb('master')
    const store = new LocalLogStore(db, { now: (): number => NOW - 2 * DAY })
    await store.write([
      row(
        'device_command',
        command(1, { at: new Date(NOW - 31 * DAY + 1).toISOString() }),
      ),
      row('device_command', command(2)),
      row(
        'ssh_session',
        session('ended', {
          start: new Date(NOW - 31 * DAY + 2).toISOString(),
          end: new Date(NOW - 29 * DAY).toISOString(),
        }),
      ),
      row(
        'ssh_session',
        session('open', { start: new Date(NOW - 31 * DAY + 3).toISOString() }),
      ),
    ])
    assert.equal(retentionCutoff(NOW), NOW - 30 * DAY)
    assert.equal(await store.prune(NOW), 2)
    assert.deepEqual(
      (await store.deviceCommands({ limit: 5 })).records.map((r) => r.id),
      ['spool:2'],
    )
    assert.deepEqual(
      (await store.sshSessions({ limit: 5 })).records.map((r) => r.id),
      ['ended'],
    )
  })

  it('U2.6 a kept read bounds since by the end, else the start, as prune does; the plain read still filters on the start', async () => {
    const db = memoryLogsDb('master')
    const store = new LocalLogStore(db, { now: (): number => NOW - 2 * DAY })
    const since = NOW - 30 * DAY
    await store.write([
      row(
        'ssh_session',
        session('long', {
          start: new Date(NOW - 31 * DAY).toISOString(),
          end: new Date(NOW - 2 * DAY).toISOString(),
        }),
      ),
      row(
        'ssh_session',
        session('gone', {
          start: new Date(NOW - 32 * DAY).toISOString(),
          end: new Date(NOW - 31 * DAY).toISOString(),
        }),
      ),
      row(
        'ssh_session',
        session('fresh', { start: new Date(NOW - DAY).toISOString() }),
      ),
    ])
    const ids = (page: { records: SshSessionRecord[] }): string[] =>
      page.records.map((record) => record.id)
    assert.deepEqual(ids(await store.sshSessions({ since, limit: 5 })), [
      'fresh',
    ])
    assert.deepEqual(
      ids(await store.sshSessions({ since, limit: 5 }, { kept: true })),
      ['fresh', 'long'],
    )
    // The cursor pages a kept read by the start, as any read.
    const first = await store.sshSessions({ since, limit: 1 }, { kept: true })
    assert.deepEqual(ids(first), ['fresh'])
    assert.deepEqual(
      ids(
        await store.sshSessions(
          { since, limit: 1, before: first.next! },
          { kept: true },
        ),
      ),
      ['long'],
    )
    // What a kept read takes is what prune keeps.
    await store.prune(NOW)
    assert.deepEqual(ids(await store.sshSessions({ limit: 5 })), [
      'fresh',
      'long',
    ])
  })

  it('writeWith runs its step in the store’s transaction, and both roll back together', () => {
    const db = memoryLogsDb('master')
    const store = new LocalLogStore(db, { now: (): number => NOW })
    const outbox = new LogOutbox(db)
    outbox.enqueue([
      {
        stream: 'device_command',
        id: 'spool:1',
        at: NOW,
        data: JSON.stringify(command(1)),
      },
    ])
    const rows = outbox.batch()
    assert.throws(() =>
      store.writeWith(rows, () => {
        outbox.remove(rows.map((r) => r.seq))
        throw new Error('crash')
      }),
    )
    assert.equal(outbox.count(), 1)
    assert.equal(
      (
        db.prepare('SELECT count(*) AS n FROM device_commands').get() as {
          n: number
        }
      ).n,
      0,
    )
    store.writeWith(rows, () => outbox.remove(rows.map((r) => r.seq)))
    assert.equal(outbox.count(), 0)
    // Inside a transaction already open, it joins it.
    db.exec('BEGIN')
    store.writeWith([], () => undefined)
    db.exec('ROLLBACK')
  })
})
