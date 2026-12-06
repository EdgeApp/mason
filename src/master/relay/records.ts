import type { MasterDatabase } from '../database.js'
import type { IssuedCertificate } from './sshCa.js'

/** How a client's SSH stream reached the relay. */
export type RelayTransport = 'websocket' | 'host' | 'in-process'

/** One relay session: an authenticated client connection to a machine. */
export interface SessionRecord {
  id: string
  /** The key's label, `key:<id>`. */
  principal: string
  machine: string
  transport: RelayTransport
  address: string
  /** Milliseconds since the epoch. */
  start: number
  end?: number
  /** Bytes from the client to the machine. */
  bytesIn: number
  /** Bytes from the machine to the client. */
  bytesOut: number
  /** Each `direct-tcpip` the session opened, with its bytes both ways. */
  forwards: Array<{ host: string; port: number; bytes: number }>
}

/**
 * Where the relay records what it issued and carried. The master composes
 * the audit rows with P7's `SshSessionRecorder` (`relayRecordsOf`), so each
 * session is also an `ssh_sessions` record, shipped by P8 when it ships.
 */
export interface RelayRecords {
  certificate(record: IssuedCertificate): void
  sessionStart(record: SessionRecord): void
  sessionEnd(record: SessionRecord): void
}

/**
 * The audit's records: one `ssh.session` audit row per session start,
 * target the machine, `via` `<transport> <principal>`; one system-log line
 * per session end with its counts. The trade already audited the
 * certificate. A relay built without a recorder (tests) records this way;
 * the master takes only its start row (`relayRecordsOf`).
 */
export function auditRecords(
  database: MasterDatabase,
  log: (line: string) => void,
): RelayRecords {
  return {
    certificate: (): void => undefined,
    sessionStart: (record): void => {
      database.audit(
        {
          // The audit row names the label; the role is not recorded.
          role: 'tester',
          label: `${record.transport} ${record.principal}`,
        },
        'ssh.session',
        record.machine,
      )
    },
    sessionEnd: (record): void => {
      const forwards = record.forwards
        .map((forward) => `${forward.host}:${forward.port} ${forward.bytes}`)
        .join(', ')
      log(
        `SSH session ${record.id} to ${record.machine} by ${record.principal} over ${record.transport} from ${record.address} ended after ${Math.round(((record.end ?? record.start) - record.start) / 1000)} s: ${record.bytesIn} bytes in, ${record.bytesOut} bytes out${forwards === '' ? '' : `, forwards ${forwards}`}`,
      )
    },
  }
}

/**
 * The master's records: certificates and the `ssh.session` audit row at a
 * session's start go to `audit`; each session's start and end go to
 * `recorder` (one `ssh_sessions` record, the start replaced by the end,
 * which holds the counts the audit's end line would have).
 */
export function relayRecordsOf(
  audit: RelayRecords,
  recorder: Pick<RelayRecords, 'sessionStart' | 'sessionEnd'>,
): RelayRecords {
  return {
    certificate: (record): void => {
      audit.certificate(record)
    },
    sessionStart: (record): void => {
      audit.sessionStart(record)
      recorder.sessionStart(record)
    },
    sessionEnd: (record): void => {
      recorder.sessionEnd(record)
    },
  }
}
