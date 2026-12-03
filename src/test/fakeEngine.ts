import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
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
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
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
 *
 * The front socket checks `X-Mason-Principal` against the key it read, as
 * the real engine does, and records every request it gets in
 * `<home>/fake-engine-requests.jsonl`. It answers `GET /v1/devices` with
 * `mock-1` and `mock-2`, `POST /v1/leases` with a lease held by the
 * principal and labelled with the body's `holder`, `GET /v1/events` with one event and then holds it open, and
 * `GET /v1/devices/<id>/stream` with a first `video/mp4` chunk and then
 * holds it open (a request that closes early is recorded). Any other
 * request is answered with the size and SHA-256 of the body it sent.
 *
 * The admin socket answers `GET /v1/audit` as the engine does, typed
 * `application/vnd.mason.audit+json`: the records a test handed it
 * (`addFakeAuditRecords`) after `after`, or `{records: [], last}` once
 * `wait` seconds pass with none, with its spool id (`setFakeAuditSpool`,
 * else `fakespool0000000`); and `POST /v1/audit/ack`, recorded
 * (`fakeAuditAcks`). `setFakeAuditMode` makes the reads answer 404 or 503,
 * or drop the connection.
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

/** One request on the fake engine's front socket. */
export interface FakeEngineRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  /** The verified principal's payload; none when the header did not verify. */
  principal?: Record<string, unknown>
  /** Why the header did not verify. */
  refused?: string
  bytes: number
  sha256: string
  /** Set when the client left before the answer ended. */
  closedEarly?: boolean
}

/** The requests a fake engine's front socket got, in a home. */
export function fakeEngineRequests(home: string): FakeEngineRequest[] {
  const file = path.join(home, 'fake-engine-requests.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as FakeEngineRequest)
}

/** The header's payload when it verifies with `key` for `node`, else why not. */
function verify(
  key: Buffer | undefined,
  node: string | undefined,
  header: string | undefined,
): { principal: Record<string, unknown> } | { refused: string } {
  if (key == null) return { refused: 'no key' }
  const [version, payload, mac] = (header ?? '').split('.')
  if (version !== 'v1' || payload == null || mac == null)
    return { refused: 'want v1.<payload>.<mac>' }
  const want = createHmac('sha256', key)
    .update('mason-principal-v1\n')
    .update(payload)
    .digest()
  const given = Buffer.from(mac, 'base64url')
  if (given.length !== want.length || !timingSafeEqual(given, want))
    return { refused: 'the signature does not match' }
  const principal = JSON.parse(
    Buffer.from(payload, 'base64url').toString(),
  ) as Record<string, unknown>
  const now = Math.floor(Date.now() / 1000)
  if (Number(principal.exp) <= now) return { refused: 'expired' }
  if (principal.node !== node) return { refused: 'another node' }
  if (!Array.isArray(principal.perms))
    return { refused: 'principal has no perms' }
  return { principal }
}

/** The fake engine's front socket. */
function frontHandler(
  home: string,
  key: Buffer | undefined,
  node: string | undefined,
): (req: IncomingMessage, res: ServerResponse) => void {
  const log = (entry: FakeEngineRequest): void => {
    appendFileSync(
      path.join(home, 'fake-engine-requests.jsonl'),
      JSON.stringify(entry) + '\n',
    )
  }
  return (req, res) => {
    const hash = createHash('sha256')
    let bytes = 0
    // A lease request's body is kept, for its holder text.
    const leaseBody: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      hash.update(chunk)
      if (req.url === '/v1/leases') leaseBody.push(chunk)
    })
    req.on('end', () => {
      const checked = verify(
        key,
        node,
        req.headers['x-mason-principal'] as string | undefined,
      )
      const entry: FakeEngineRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        ...checked,
        bytes,
        sha256: hash.digest('hex'),
      }
      log(entry)
      const json = (status: number, body: unknown): void => {
        res
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(body))
      }
      if ('refused' in checked) {
        json(401, { error: { code: 'USAGE', message: checked.refused } })
        return
      }
      const route = (req.url ?? '').split('?')[0]
      const holdOpen = (type: string, first: string | Buffer): void => {
        res.writeHead(200, { 'Content-Type': type })
        res.write(first)
        res.on('close', () => {
          if (!res.writableFinished) log({ ...entry, closedEarly: true })
        })
      }
      if (req.method === 'GET' && route === '/v1/devices')
        json(200, {
          devices: [
            { id: 'mock-1', platform: 'mock' },
            { id: 'mock-2', platform: 'mock' },
          ],
        })
      else if (req.method === 'POST' && route === '/v1/leases') {
        let label: unknown
        try {
          label = (
            JSON.parse(Buffer.concat(leaseBody).toString()) as {
              holder?: unknown
            }
          ).holder
        } catch {
          label = undefined
        }
        json(200, {
          id: 'lease-1',
          holder: String(checked.principal.sub),
          ...(typeof label === 'string' && label !== '' ? { label } : {}),
        })
      } else if (req.method === 'GET' && route === '/v1/events')
        holdOpen('text/event-stream', 'event: hello\ndata: {}\n\n')
      else if (
        req.method === 'GET' &&
        /^\/v1\/devices\/[^/]+\/stream$/.test(route!)
      )
        holdOpen('video/mp4', Buffer.from('fake-mp4-chunk'))
      else json(200, { bytes, sha256: entry.sha256 })
    })
  }
}

/** One `PUT /v1/hub/cluster` the fake engine's admin socket got: the body without its key. */
export interface FakeClusterPush {
  /** The engine's `--name` when it got it. */
  engine: string
  body: Record<string, unknown>
  /** Whether the body carried a PEM private key. */
  key: boolean
  /** The 409 it answered, when a refusal was set. */
  refused?: string
}

/** The cluster pushes a fake engine got, in a home. */
export function fakeClusterPushes(home: string): FakeClusterPush[] {
  const file = path.join(home, 'fake-engine-cluster.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as FakeClusterPush)
}

/** Makes the fake engine refuse cluster pushes with 409 HUB_RUNNING and this message; undefined accepts them again. */
export function refuseClusterPushes(
  home: string,
  message: string | undefined,
): void {
  const file = path.join(home, 'fake-engine-cluster-refuse')
  if (message == null) rmSync(file, { force: true })
  else {
    mkdirSync(home, { recursive: true })
    writeFileSync(file, message)
  }
}

/** The admin socket's `PUT /v1/hub/cluster`: recorded, then accepted or refused as the home says. */
function clusterPush(
  home: string,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<
      string,
      unknown
    >
    const { key, ...rest } = body
    const refuse = path.join(home, 'fake-engine-cluster-refuse')
    const refused = existsSync(refuse)
      ? readFileSync(refuse, 'utf8')
      : undefined
    const push: FakeClusterPush = {
      engine: flag(process.argv.slice(2), '--name') ?? '',
      body: rest,
      key: typeof key === 'string' && key.includes('PRIVATE KEY'),
      ...(refused == null ? {} : { refused }),
    }
    appendFileSync(
      path.join(home, 'fake-engine-cluster.jsonl'),
      JSON.stringify(push) + '\n',
    )
    if (refused != null) {
      res.writeHead(409, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          ok: false,
          exitCode: 1,
          error: { code: 'HUB_RUNNING', message: refused },
        }),
      )
      return
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ok: true, exitCode: 0 }))
  })
}

/** The content type the engine answers `GET /v1/audit` with. */
export const AUDIT_CONTENT_TYPE = 'application/vnd.mason.audit+json'

const auditFile = (home: string, name: string): string =>
  path.join(home, `fake-engine-audit${name}`)

/** Hands the fake engine in `home` records to answer `GET /v1/audit` with; each needs its `seq` and `id`. */
export function addFakeAuditRecords(
  home: string,
  records: Array<Record<string, unknown> & { seq: number; id: string }>,
): void {
  mkdirSync(home, { recursive: true })
  appendFileSync(
    auditFile(home, '.jsonl'),
    records.map((record) => JSON.stringify(record) + '\n').join(''),
  )
}

/** How the fake engine in `home` answers audit reads: `404`, `503`, `drop`, or as the engine (undefined). */
export function setFakeAuditMode(
  home: string,
  mode: '404' | '503' | 'drop' | undefined,
): void {
  if (mode == null) rmSync(auditFile(home, '-mode'), { force: true })
  else {
    mkdirSync(home, { recursive: true })
    writeFileSync(auditFile(home, '-mode'), mode)
  }
}

/** The spool id the fake engine in `home` answers audit reads with. */
export function setFakeAuditSpool(home: string, spool: string): void {
  mkdirSync(home, { recursive: true })
  writeFileSync(auditFile(home, '-spool'), spool)
}

/** The seqs `POST /v1/audit/ack` got, in order. */
export function fakeAuditAcks(home: string): number[] {
  const file = auditFile(home, '-acks.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { seq: number }).seq)
}

function auditRecords(home: string): Array<{ seq: number }> {
  const file = auditFile(home, '.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { seq: number })
}

/** The admin socket's `GET /v1/audit` and `POST /v1/audit/ack`. */
function audit(home: string, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://engine')
  if (req.method === 'POST' && url.pathname === '/v1/audit/ack') {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as {
        seq?: unknown
      }
      appendFileSync(
        auditFile(home, '-acks.jsonl'),
        JSON.stringify({ seq: body.seq }) + '\n',
      )
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ ok: true }))
    })
    return
  }
  const mode = existsSync(auditFile(home, '-mode'))
    ? readFileSync(auditFile(home, '-mode'), 'utf8')
    : undefined
  if (mode === 'drop') {
    req.socket.destroy()
    return
  }
  if (mode === '404' || mode === '503') {
    res
      .writeHead(Number(mode), { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ok: false }))
    return
  }
  const after = Number(url.searchParams.get('after') ?? 0)
  const limit = Number(url.searchParams.get('limit') ?? 1000)
  const deadline = Date.now() + Number(url.searchParams.get('wait') ?? 0) * 1000
  const answer = (): void => {
    if (res.destroyed) return
    const all = auditRecords(home)
    const newer = all.filter((record) => record.seq > after).slice(0, limit)
    if (newer.length === 0 && Date.now() < deadline) {
      setTimeout(answer, 50)
      return
    }
    const last = all.reduce((most, record) => Math.max(most, record.seq), 0)
    const spool = existsSync(auditFile(home, '-spool'))
      ? readFileSync(auditFile(home, '-spool'), 'utf8')
      : 'fakespool0000000'
    res
      .writeHead(200, { 'Content-Type': AUDIT_CONTENT_TYPE })
      .end(JSON.stringify({ records: newer, last, spool }))
  }
  answer()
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
  let principalKey: Buffer | undefined
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile)
    principalKey = key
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
      if (req.method === 'PUT' && req.url === '/v1/hub/cluster') {
        clusterPush(home, req, res)
        return
      }
      if (/^\/v1\/audit(\/ack)?(\?|$)/.test(req.url ?? '')) {
        audit(home, req, res)
        return
      }
      // The admin listing a rename's preview reads: its devices, as the
      // engine names them, and one live lease.
      const named = flag(argv, '--name') ?? 'node'
      if (req.method === 'GET' && req.url === '/v1/devices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            devices: [{ id: `mock-1@${named}` }, { id: `mock-2@${named}` }, {}],
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url === '/v1/leases') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            leases: [{ id: 'lease-1', device: `mock-1@${named}` }, {}],
          }),
        )
        return
      }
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
    await listen(front, frontHandler(home, principalKey, flag(argv, '--name'))),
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
