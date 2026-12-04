import type { LogOutbox } from '../../node/logOutbox.js'
import type { SshSessionRecord } from './types.js'

/** How a relay client reached the master: P10's names, with `in-process` for the local relay. */
export type RelayTransport = SshSessionRecord['transport'] | 'in-process'

/**
 * One relay session as the relay reports it (P10's `SessionRecord`): times
 * in ms since the epoch or ISO 8601, the end and its reason once it ended.
 */
export interface RelaySessionRecord {
  id: string
  principal: string
  machine: string
  transport: RelayTransport
  address?: string
  start: number | string
  end?: number | string
  endReason?: string
  bytesIn: number
  bytesOut: number
  forwards: Array<{ host: string; port: number; bytes: number }>
}

const iso = (time: number | string, field: string): string => {
  const ms = typeof time === 'number' ? time : Date.parse(time)
  if (!Number.isFinite(ms))
    throw new TypeError(`A session's ${field} is a time`)
  return new Date(ms).toISOString()
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0

/**
 * The SSH relay's records, in the shape of P10's `RelayRecords`: each
 * session's start and end go into the master's outbox as one `ssh_session`
 * row by the session's id (`LogOutbox.upsertSession`), so an end replaces
 * a start still waiting there, and the store's own upsert replaces one it
 * already holds. Certificates are not logged here: they go to the fallback
 * (P10's audit-row writer), as before.
 */
export class SshSessionRecorder<Certificate = unknown> {
  constructor(
    private readonly options: {
      /** The master's outbox, which its drain moves into the store. */
      outbox: LogOutbox
      /** The master's mesh name, which every session record carries. */
      node: () => string
      /** Where certificate issuance goes: P10's `audit` rows. */
      certificate?: (record: Certificate) => void
    },
  ) {}

  certificate(record: Certificate): void {
    this.options.certificate?.(record)
  }

  sessionStart(record: RelaySessionRecord): void {
    const open = { ...record }
    delete open.end
    delete open.endReason
    this.write(open)
  }

  sessionEnd(record: RelaySessionRecord): void {
    this.write({ ...record, end: record.end ?? Date.now() })
  }

  /** The record a relay session is stored as. */
  recordOf(record: RelaySessionRecord): SshSessionRecord {
    const transport =
      record.transport === 'in-process' ? 'local' : record.transport
    return {
      id: record.id,
      node: this.options.node(),
      principal: record.principal,
      machine: record.machine,
      transport,
      ...(record.address == null || record.address === ''
        ? {}
        : { address: record.address }),
      start: iso(record.start, 'start'),
      ...(record.end == null ? {} : { end: iso(record.end, 'end') }),
      ...(record.end == null || record.endReason == null
        ? {}
        : { endReason: record.endReason }),
      bytesIn: count(record.bytesIn),
      bytesOut: count(record.bytesOut),
      forwards: (record.forwards ?? []).map((forward) => ({
        host: String(forward.host),
        port: Number(forward.port),
        bytes: count(forward.bytes),
      })),
    }
  }

  private write(record: RelaySessionRecord): void {
    const stored = this.recordOf(record)
    this.options.outbox.upsertSession({
      stream: 'ssh_session',
      id: stored.id,
      at: Date.parse(stored.end ?? stored.start),
      data: JSON.stringify(stored),
    })
  }
}
