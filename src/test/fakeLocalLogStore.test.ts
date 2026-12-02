import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
} from '../shared/api/logs.js'
import type { OutboxRow } from '../master/logs/types.js'
import { FakeLocalLogStore, openFakeLogs } from './fakeLocalLogStore.js'

// The fake local store drops what P7's LocalLogStore drops (D8, D10), so the
// lane's tests see P7's write semantics.

const NOW = Date.UTC(2026, 11, 2, 12)
const DAY = 86_400_000

function command(id: string, at = NOW): DeviceCommandRecord {
  return {
    id,
    at: new Date(at).toISOString(),
    node: 'w1',
    deviceId: 'mock-1@w1',
    deviceModel: '',
    platform: 'android',
    principal: 'key:k1',
    kind: 'step',
    name: 'tapOn',
    argsRedacted: { text: 'Login' },
    result: 'ok',
    durationMs: 3,
  }
}

function session(id: string, start: string): SshSessionRecord {
  return {
    id,
    node: 'm',
    principal: 'key:k1',
    machine: 'machine-1',
    transport: 'websocket',
    start,
    bytesIn: 1,
    bytesOut: 2,
    forwards: [],
  }
}

let seq = 0
const row = (
  stream: OutboxRow['stream'],
  id: string,
  data: unknown,
  at = NOW,
): OutboxRow => ({
  seq: ++seq,
  stream,
  id,
  at,
  data: typeof data === 'string' ? data : JSON.stringify(data),
})

const ids = (db: ReturnType<typeof openFakeLogs>, table: string): string[] =>
  (
    db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as Array<{
      id: string
    }>
  ).map((r) => r.id)

describe('FakeLocalLogStore', () => {
  it('FLS1 stores a command under its row id; drops and counts a record id that differs, a row that is not a record and a row the tables refuse; resolves (D8, D10)', async () => {
    const db = openFakeLogs(':memory:')
    const store = new FakeLocalLogStore(db, () => NOW)
    const noArgs: Partial<DeviceCommandRecord> = command('c:6')
    delete noArgs.argsRedacted
    await store.write([
      row('device_command', 'c:1', command('c:1')),
      row('device_command', 'c:2', command('c:other')),
      row('device_command', 'c:3', { ...command('c:3'), id: undefined }),
      row('device_command', 'c:4', 'not json'),
      row('device_command', 'c:5', { ...command('c:5'), durationMs: 'slow' }),
      row('device_command', 'c:6', noArgs),
      row('ssh_session', 's:1', [session('s:1', new Date(NOW).toISOString())]),
      row('ssh_session', 's:2', session('s:2', 'never')),
      row('ssh_session', 's:3', session('s:3', new Date(NOW).toISOString())),
      row('system', 'w1:engine:a:1', { id: 'w1:engine:a:1' }),
      row(
        'device_command',
        'c:7',
        command('c:7', NOW - 31 * DAY),
        NOW - 31 * DAY,
      ),
    ])
    assert.deepEqual(ids(db, 'device_commands'), ['c:1'])
    assert.deepEqual(ids(db, 'ssh_sessions'), ['s:3'])
    // c:2, c:3, c:4, c:5, c:6, s:1 and s:2; the system row and the old one
    // are dropped as before, uncounted.
    assert.equal(store.droppedRows, 7)
  })

  it('FLS2 any other failure rejects the whole write and stores none of it', async () => {
    const db = openFakeLogs(':memory:')
    const store = new FakeLocalLogStore(db, () => NOW)
    db.exec(
      'CREATE TABLE gone (id TEXT); CREATE TRIGGER broken AFTER INSERT ON ssh_sessions BEGIN INSERT INTO gone VALUES (new.id); END; DROP TABLE gone',
    )
    await assert.rejects(
      store.write([
        row('device_command', 'c:1', command('c:1')),
        row('ssh_session', 's:1', session('s:1', new Date(NOW).toISOString())),
      ]),
      /no such table/,
    )
    assert.deepEqual(ids(db, 'device_commands'), [])
    assert.equal(store.droppedRows, 0)
  })
})
