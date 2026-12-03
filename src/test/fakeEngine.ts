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
  /** Whether the node's first-boot seed (`<data>/test-devices/seed.json`) was there when it started. */
  seed?: boolean
  /** Its `PATH`, which masond's adb path puts a directory first on. */
  path?: string
}

/**
 * Sets what the fake engine's admin socket lists at `GET /v1/devices`
 * (`${name}` in an id is its `--name`), and its leases at `GET
 * /v1/leases`; undefined puts back its own two devices and one lease.
 */
export function setFakeAdminListing(
  home: string,
  listing: { devices?: unknown[]; leases?: unknown[] } | undefined,
): void {
  mkdirSync(home, { recursive: true })
  for (const what of ['devices', 'leases'] as const) {
    const file = path.join(home, `fake-engine-admin-${what}.json`)
    if (listing?.[what] == null) rmSync(file, { force: true })
    else writeFileSync(file, JSON.stringify(listing[what]))
  }
}

/** The leases ended on a fake engine's admin socket (`DELETE /v1/leases/<id>`), in order. */
export function fakeEndedLeases(home: string): string[] {
  const file = path.join(home, 'fake-engine-ended.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as string)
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

/**
 * Whether the fake engine in a home runs, READY, under a name: the engine's
 * running child is the start that recorded that `--name`. The engine's own
 * name changes the moment `restartAs` is called, while the old child still
 * runs until it exits, so the name and state alone do not say the rename
 * has happened.
 */
export function fakeEngineRunsAs(
  home: string,
  engine: { status(): { state: string; pid?: number } } | undefined,
  name: string | undefined,
): boolean {
  const status = engine?.status()
  if (name == null || status?.state !== 'running' || status.pid == null)
    return false
  const start = fakeEngineStarts(home).find((s) => s.pid === status.pid)
  return start != null && flag(start.argv, '--name') === name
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
    seed: existsSync(
      path.join(
        path.dirname(path.dirname(keyFile)),
        'test-devices',
        'seed.json',
      ),
    ),
    ...(process.env.PATH == null ? {} : { path: process.env.PATH }),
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
      // The admin listing a rename's preview reads: its devices, as the
      // engine names them, and one live lease.
      const named = flag(argv, '--name') ?? 'node'
      const set = (what: string): unknown[] | undefined => {
        const file = path.join(home, `fake-engine-admin-${what}.json`)
        if (!existsSync(file)) return undefined
        return JSON.parse(
          readFileSync(file, 'utf8').replaceAll('${name}', named),
        ) as unknown[]
      }
      const listed = set(req.url === '/v1/leases' ? 'leases' : 'devices')
      if (
        req.method === 'GET' &&
        (req.url === '/v1/devices' || req.url === '/v1/leases') &&
        listed != null
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            [req.url === '/v1/leases' ? 'leases' : 'devices']: listed,
          }),
        )
        return
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/v1/leases/')) {
        appendFileSync(
          path.join(home, 'fake-engine-ended.jsonl'),
          JSON.stringify(
            decodeURIComponent(req.url.slice('/v1/leases/'.length)),
          ) + '\n',
        )
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ ok: true }))
        return
      }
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
