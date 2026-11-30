import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * A stand-in for `mason-engine`, run with `node` through the launcher
 * `fakeEngineBinary` writes. `serve` listens on the admin and front sockets,
 * answers `GET /v1/status` on the admin socket and prints READY, or does
 * what its mode for this start says. `--version` prints a version line.
 *
 * Modes (`mode`, one per start, the last repeating; the start count is kept
 * in the home): `ready`; `failed:<code>` prints `FAILED code=<code>` and
 * exits 1; `exit:<n>` exits n without a word; `silent` never says READY;
 * `mute` says READY and answers every status with 503; `slow:<ms>` answers
 * status after ms.
 */
export interface FakeEngineSpec {
  mode?: string
  /** Remove the key file's directory (`<data>/engine`) on every exit. */
  rmdirOnExit?: boolean
  /** Ignore SIGTERM, so only SIGKILL ends it. */
  ignoreTerm?: boolean
}

export const FAKE_ENGINE_VERSION = '9.9.9-fake'

/** One start, as the fake engine records it in `<home>/fake-engine.jsonl`. */
export interface FakeEngineStart {
  start: number
  pid: number
  argv: string[]
  /** SHA-256 of the key file, its size and mode, and its directory's mode, when it was read. */
  key?: { sha256: string; bytes: number; mode: number; dirMode: number }
  stdin: boolean
}

const script = (): string => fileURLToPath(import.meta.url)

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** Writes an executable launcher for the fake engine into `dir` and returns its path. */
export function fakeEngineBinary(
  dir: string,
  spec: FakeEngineSpec = {},
  name = 'mason-engine',
): string {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const env: Record<string, string> = {
    FAKE_ENGINE_MODE: spec.mode ?? 'ready',
    ...(spec.rmdirOnExit ? { FAKE_ENGINE_RMDIR: '1' } : {}),
    ...(spec.ignoreTerm ? { FAKE_ENGINE_IGNORE_TERM: '1' } : {}),
    // The engine's environment is masond's short list; coverage of this
    // file still reaches the test run that wrote the launcher.
    ...(process.env.NODE_V8_COVERAGE == null
      ? {}
      : { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }),
  }
  writeFileSync(
    file,
    [
      '#!/bin/sh',
      ...Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`),
      `exec ${quote(process.execPath)} ${quote(script())} "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(file, 0o755)
  return file
}

/** The starts a fake engine recorded in a home. */
export function fakeEngineStarts(home: string): FakeEngineStart[] {
  const file = path.join(home, 'fake-engine.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as FakeEngineStart)
}

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name)
  return at < 0 ? undefined : argv[at + 1]
}

async function listen(
  socket: string,
  handler: Parameters<typeof createServer>[1],
): Promise<Server> {
  rmSync(socket, { force: true })
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  chmodSync(socket, 0o600)
  return server
}

async function serve(argv: string[]): Promise<void> {
  const home = flag(argv, '--home')!
  const admin = flag(argv, '--admin-socket')!
  const front = flag(argv, '--front-socket')!
  const keyFile = flag(argv, '--principal-key-file')!
  mkdirSync(home, { recursive: true })
  const counter = path.join(home, 'fake-engine-starts')
  const start = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0
  writeFileSync(counter, String(start + 1))
  const modes = (process.env.FAKE_ENGINE_MODE ?? 'ready').split(',')
  const mode = modes[Math.min(start, modes.length - 1)]!
  const keyDir = path.dirname(keyFile)
  const record: FakeEngineStart = {
    start,
    pid: process.pid,
    argv,
    stdin: argv.includes('--exit-with-stdin'),
  }
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile)
    record.key = {
      sha256: createHash('sha256').update(key).digest('hex'),
      bytes: key.length,
      mode: statSync(keyFile).mode & 0o777,
      dirMode: statSync(keyDir).mode & 0o777,
    }
  }
  appendFileSync(
    path.join(home, 'fake-engine.jsonl'),
    JSON.stringify(record) + '\n',
  )
  const servers: Server[] = []
  const exit = (code: number): void => {
    for (const server of servers) server.close()
    rmSync(admin, { force: true })
    rmSync(front, { force: true })
    if (process.env.FAKE_ENGINE_RMDIR === '1')
      rmSync(keyDir, { recursive: true, force: true })
    process.exit(code)
  }
  process.on('SIGTERM', () => {
    if (process.env.FAKE_ENGINE_IGNORE_TERM !== '1') exit(0)
  })
  if (record.stdin) {
    process.stdin.on('end', () => exit(0))
    process.stdin.resume()
  }
  // A partial line first: the supervisor joins it with the rest.
  process.stdout.write('fake engine ')
  process.stdout.write(`starting ${start}\n`)
  process.stderr.write(`fake engine stderr ${start}\n`)
  if (mode.startsWith('failed:')) {
    process.stdout.write(`FAILED code=${mode.slice(7)} fake failure\n`)
    exit(1)
    return
  }
  if (mode.startsWith('exit:')) {
    exit(Number(mode.slice(5)))
    return
  }
  const delay = mode.startsWith('slow:') ? Number(mode.slice(5)) : 0
  servers.push(
    await listen(admin, (req, res) => {
      if (req.url !== '/v1/status') {
        res.writeHead(404).end()
        return
      }
      if (mode === 'mute') {
        res.writeHead(503).end()
        return
      }
      setTimeout(() => {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ ok: true }))
      }, delay)
    }),
  )
  servers.push(
    await listen(front, (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: { code: 'USAGE', message: 'missing X-Mason-Principal' },
        }),
      )
    }),
  )
  if (mode === 'silent') return
  process.stdout.write(
    `READY socket=${admin} front=${front} pid=${process.pid}\n`,
  )
}

/** Run as a program: `--version`, or `serve …`. */
async function main(argv: string[]): Promise<void> {
  if (argv[0] === '--version') {
    process.stdout.write(`mason-engine version ${FAKE_ENGINE_VERSION}\n`)
    return
  }
  if (argv[0] === 'serve') {
    await serve(argv)
    return
  }
  process.stderr.write(`fake engine: unknown command ${argv.join(' ')}\n`)
  process.exitCode = 2
}

if (
  process.argv[1] != null &&
  realpathSync(process.argv[1]) === realpathSync(script())
)
  await main(process.argv.slice(2))
