// Records SSH sessions into a running master's logs, as P10's relay will:
//
//   node lib/test/sshSessionFeeder.js --data <master data> --sessions <n> [--node <mesh name>]
//
// It opens the master's `logs.sqlite` beside the running master (WAL lets a
// second writer in) and records each session through an `SshSessionRecorder`
// over its own `LogOutbox`: a start, a wait, and an end with bytes and one
// forward. The running master's drain moves them into the store.
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SshSessionRecorder } from '../master/logs/sshSessions.js'
import { nodeName } from '../node/engine.js'
import { openLogsDb } from '../node/logsDb.js'
import { LogOutbox } from '../node/logOutbox.js'
import { savedMeshName } from '../node/mesh.js'

/** Records `sessions` sessions, all open for `waitMs`; resolves with their ids. */
export async function feedSessions(options: {
  data: string
  sessions: number
  node?: string
  waitMs?: number
}): Promise<string[]> {
  const db = openLogsDb(options.data, 'master')
  try {
    const name = options.node ?? savedMeshName(options.data) ?? nodeName()
    const recorder = new SshSessionRecorder({
      outbox: new LogOutbox(db),
      node: (): string => name,
    })
    const run = randomBytes(4).toString('hex')
    const started = Array.from({ length: options.sessions }, (_, i) => {
      const session = {
        id: `feeder-${run}-${i + 1}`,
        principal: 'key:feeder',
        machine: `feeder-machine-${i + 1}`,
        transport: 'websocket' as const,
        address: '192.0.2.20',
        start: Date.now(),
        bytesIn: 0,
        bytesOut: 0,
        forwards: [],
      }
      recorder.sessionStart(session)
      return session
    })
    await new Promise((resolve) => setTimeout(resolve, options.waitMs ?? 1000))
    for (const [i, session] of started.entries())
      recorder.sessionEnd({
        ...session,
        end: Date.now(),
        endReason: 'client',
        bytesIn: 1000 * (i + 1),
        bytesOut: 2000 * (i + 1),
        forwards: [{ host: '127.0.0.1', port: 5432, bytes: 500 * (i + 1) }],
      })
    return started.map((session) => session.id)
  } finally {
    db.close()
  }
}

/** The command line: `--data <dir> --sessions <n> [--node <name>]`. */
export async function main(
  argv: string[],
  out: (line: string) => void = console.log,
): Promise<number> {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag)
    return at < 0 ? undefined : argv[at + 1]
  }
  const data = value('--data')
  const sessions = Number(value('--sessions') ?? '1')
  const node = value('--node')
  if (data == null || !Number.isSafeInteger(sessions) || sessions < 1) {
    out(
      'Usage: node lib/test/sshSessionFeeder.js --data <master data> --sessions <n> [--node <mesh name>]',
    )
    return 2
  }
  const ids = await feedSessions({
    data,
    sessions,
    ...(node == null ? {} : { node }),
  })
  for (const id of ids) out(`recorded ${id}`)
  return 0
}

if (
  process.argv[1] != null &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  process.exitCode = await main(process.argv.slice(2))
