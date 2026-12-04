import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { MasterDatabase } from '../database.js'
import {
  auditRecords,
  relayRecordsOf,
  type RelayRecords,
  type SessionRecord,
} from './records.js'
import type { IssuedCertificate } from './sshCa.js'

const session = (end?: number): SessionRecord => ({
  id: 'ssh-0123456789ab',
  principal: 'key:k1',
  machine: 'tm-abcdef2345',
  transport: 'websocket',
  address: '192.0.2.12',
  start: 1_000,
  ...(end == null ? {} : { end }),
  bytesIn: 10,
  bytesOut: 20,
  forwards: [{ host: '127.0.0.1', port: 22, bytes: 5 }],
})

/** Each call, in order, as `<side> <method>`. */
const calls = (
  side: string,
  into: string[],
): RelayRecords & { records: unknown[] } => {
  const records: unknown[] = []
  return {
    records,
    certificate: (record): void => {
      into.push(`${side} certificate`)
      records.push(record)
    },
    sessionStart: (record): void => {
      into.push(`${side} sessionStart`)
      records.push(record)
    },
    sessionEnd: (record): void => {
      into.push(`${side} sessionEnd`)
      records.push(record)
    },
  }
}

describe('relayRecordsOf', () => {
  it('U2.1 sends a start to the audit and the recorder, an end to the recorder only, and a certificate to the audit', () => {
    const order: string[] = []
    const audit = calls('audit', order)
    const recorder = calls('recorder', order)
    const records = relayRecordsOf(audit, recorder)
    const certificate = { serial: 1 } as unknown as IssuedCertificate
    records.certificate(certificate)
    records.sessionStart(session())
    records.sessionEnd(session(2_000))
    assert.deepEqual(order, [
      'audit certificate',
      'audit sessionStart',
      'recorder sessionStart',
      'recorder sessionEnd',
    ])
    assert.equal(audit.records[0], certificate)
    assert.deepEqual(recorder.records, [session(), session(2_000)])
  })

  it('U2.1 over the audit records: the ssh.session row at the start, and no end line', () => {
    const database = new MasterDatabase(new DatabaseSync(':memory:'), () => 7)
    const lines: string[] = []
    const order: string[] = []
    const recorder = calls('recorder', order)
    const records = relayRecordsOf(
      auditRecords(database, (line) => lines.push(line)),
      recorder,
    )
    records.sessionStart(session())
    records.sessionEnd(session(2_000))
    assert.deepEqual(
      database.db
        .prepare('SELECT action,target,at,via FROM audit')
        .all()
        .map((row) => ({ ...row })),
      [
        {
          action: 'ssh.session',
          target: 'tm-abcdef2345',
          at: 7,
          via: 'websocket key:k1',
        },
      ],
    )
    assert.deepEqual(order, ['recorder sessionStart', 'recorder sessionEnd'])
    // The record holds the counts; the audit's end line is not written.
    assert.equal(lines.length, 0)
    // The audit's records alone still write it (a relay with no recorder).
    auditRecords(database, (line) => lines.push(line)).sessionEnd(
      session(2_000),
    )
    assert.match(lines[0]!, /ended after 1 s: 10 bytes in, 20 bytes out/)
  })
})
