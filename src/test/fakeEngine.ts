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
  type ServerOptions,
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
 * principal (with its `hid` as `holderId`) and labelled with the body's
 * `holder`, `GET /v1/events` with one event and then holds it open (`sendFakeFrontEvent` sends more;
 * `setFakeFrontLeases` makes it list, grant and end leases), and
 * `GET /v1/devices/<id>/stream` with a first `video/mp4` chunk and then
 * holds it open (a request that closes early is recorded). It takes a
 * WebSocket upgrade, and holds it open, only while
 * `acceptFakeSessions` says so; else that is a request too. Any other
 * request is answered with the size and SHA-256 of the body it sent.
 *
 * The admin socket answers `PUT /v1/hub/cluster`, the rename preview's
 * and the browser pools' `GET /v1/devices` (any query, such as
 * `?platform=web`) and `GET /v1/leases` (held open on demand, and naming
 * unreachable hubs on demand), and the master's Device Farm
 * routes: `PUT`, `GET` and `DELETE /v1/cloud/devicefarm` and `PUT
 * /v1/cloud/devicefarm/budget` (recorded, failing while
 * `failCloudRoutes` says so), `GET /v1/events` (the scripted events,
 * numbered and resumable with `scope=local`, as the engine's router serves
 * them), the cloud catalog and the sessions listing. It takes `POST
 * /v1/holders/ended` (recorded: `fakeEndedHolders`). It records every
 * request but `/v1/status` in `<home>/fake-engine-admin.jsonl`.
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
  /** The names in its environment, as masond gave it (the launcher's own FAKE_ENGINE_* and coverage aside). */
  env: string[]
  /** Its environment's values, joined, so a test can look for a secret in them. */
  envText: string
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

/**
 * Names hubs as unreachable in the fake engine's admin listings (`GET
 * /v1/devices` and `GET /v1/leases`, each its own list), as the engine's
 * router names the peers whose fan-out failed; undefined names none. Only
 * a listing `setFakeAdminListing` set carries them.
 */
export function setFakeAdminUnreachable(
  home: string,
  hubs: { devices?: string[]; leases?: string[] } | undefined,
): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-admin-unreachable.json')
  if (hubs == null) rmSync(file, { force: true })
  else writeFileSync(file, JSON.stringify(hubs))
}

/**
 * Makes the fake engine's admin socket hold every `GET /v1/leases` open
 * without an answer (recorded all the same), as a hung engine would;
 * false answers them again.
 */
export function holdFakeAdminLeases(home: string, hold: boolean): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-admin-leases-hold')
  if (hold) writeFileSync(file, '')
  else rmSync(file, { force: true })
}

/**
 * Makes the fake engine's front socket accept WebSocket upgrades, each held
 * open and silent; false answers them as any other request again.
 */
export function acceptFakeSessions(home: string, accept: boolean): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-accept-sessions')
  if (accept) writeFileSync(file, '')
  else rmSync(file, { force: true })
}

/**
 * Sets what the fake engine's front socket lists at `GET /v1/devices`, as
 * they are; undefined puts back `mock-1` and `mock-2`.
 */
export function setFakeFrontListing(
  home: string,
  devices: unknown[] | undefined,
): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-front-devices.json')
  if (devices == null) rmSync(file, { force: true })
  else writeFileSync(file, JSON.stringify(devices))
}

const frontLeases = (home: string): string =>
  path.join(home, 'fake-engine-front-leases.json')

const frontEvents = (home: string): string =>
  path.join(home, 'fake-engine-front-events.jsonl')

/** One lease as the fake engine's front socket lists it. */
export interface FakeFrontLease {
  id: string
  device: string
  holder: string
  label?: string
  startsAt?: string
  expiresAt: string
  state?: string
}

/**
 * Sets the leases the fake engine's front socket lists at `GET /v1/leases`.
 * While they are set, `POST /v1/leases` answers `{ lease }`, held by the
 * principal, and `DELETE /v1/leases/<id>` ends one and answers `{ ok: true,
 * lease }`, as the engine does; both change these leases and the device's
 * `lease` in the listing `setFakeFrontListing` set. Undefined puts back the
 * answers of an engine whose leases nobody set.
 */
export function setFakeFrontLeases(
  home: string,
  leases: readonly FakeFrontLease[] | undefined,
): void {
  mkdirSync(home, { recursive: true })
  if (leases == null) rmSync(frontLeases(home), { force: true })
  else writeFileSync(frontLeases(home), JSON.stringify(leases))
}

/** Sends an event (`lease.granted`, `device.updated`) on every open `GET /v1/events` stream of the fake engine's front socket. */
export function sendFakeFrontEvent(
  home: string,
  event: { type: string; device: string },
): void {
  mkdirSync(home, { recursive: true })
  appendFileSync(frontEvents(home), JSON.stringify(event) + '\n')
}

/** The lines of the front socket's events sent so far. */
const frontEventLines = (home: string): string[] =>
  existsSync(frontEvents(home))
    ? readFileSync(frontEvents(home), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : []

/** Puts a lease on a device of the front listing, or takes it off. */
function markFrontDevice(
  home: string,
  device: string,
  lease: FakeFrontLease | undefined,
): void {
  const file = path.join(home, 'fake-engine-front-devices.json')
  if (!existsSync(file)) return
  const devices = JSON.parse(readFileSync(file, 'utf8')) as Array<
    Record<string, unknown>
  >
  for (const entry of devices)
    if (entry.id === device) {
      if (lease == null) delete entry.lease
      else {
        const { holder, label, startsAt, expiresAt } = lease
        entry.lease = { holder, label, startsAt, expiresAt }
      }
    }
  writeFileSync(file, JSON.stringify(devices))
}

/** The front socket's leases while they are set: lists, grants or ends one, as the engine does; undefined for any other request. */
function frontLeaseAnswer(
  home: string,
  method: string | undefined,
  route: string,
  holder: string,
  body: string,
): { status: number; body: unknown } | undefined {
  if (!existsSync(frontLeases(home))) return undefined
  const leases = JSON.parse(
    readFileSync(frontLeases(home), 'utf8'),
  ) as FakeFrontLease[]
  if (route === '/v1/leases' && method === 'GET')
    return { status: 200, body: { leases } }
  if (route === '/v1/leases' && method === 'POST') {
    const asked = JSON.parse(body) as {
      device: string
      ttlSec: number
      holder?: string
    }
    const now = Date.now()
    const lease: FakeFrontLease = {
      id: `lease-${now}-${leases.length}`,
      device: asked.device,
      holder,
      ...(asked.holder == null ? {} : { label: asked.holder }),
      startsAt: new Date(now).toISOString(),
      expiresAt: new Date(now + asked.ttlSec * 1000).toISOString(),
      state: 'active',
    }
    setFakeFrontLeases(home, [...leases, lease])
    markFrontDevice(home, lease.device, lease)
    return { status: 200, body: { lease } }
  }
  if (method === 'DELETE' && route.startsWith('/v1/leases/')) {
    const id = decodeURIComponent(route.slice('/v1/leases/'.length))
    const ended = leases.find((lease) => lease.id === id)
    if (ended == null)
      return {
        status: 404,
        body: {
          ok: false,
          error: { code: 'NOT_FOUND', message: `no lease ${id}` },
        },
      }
    setFakeFrontLeases(
      home,
      leases.filter((lease) => lease !== ended),
    )
    markFrontDevice(home, ended.device, undefined)
    return { status: 200, body: { ok: true, lease: ended } }
  }
  return undefined
}

/**
 * Makes the fake engine's admin socket answer `GET /v1/devices` with
 * status 200 and this body as it is (an engine whose listing is not
 * JSON); undefined puts back the listing.
 */
export function setFakeAdminListingBody(
  home: string,
  body: string | undefined,
): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-admin-devices.raw')
  if (body == null) rmSync(file, { force: true })
  else writeFileSync(file, body)
}

/**
 * Sets what the fake engine's admin socket answers at `GET
 * /v1/host/capture-permission` (its fields beside `ok: true`); a `POST`
 * answers it too, its state turned to `waiting` (and kept so) when it was
 * `not-determined`, and `accepting` set when it was `waiting` with Screen
 * Sharing `ready` and no `accept`, as the engine's Prime does. Undefined makes both 404,
 * an engine without the route.
 */
export function setFakeCapturePermission(
  home: string,
  status: Record<string, unknown> | undefined,
): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-capture.json')
  if (status == null) rmSync(file, { force: true })
  else writeFileSync(file, JSON.stringify(status))
}

/**
 * Sets what the fake engine's admin socket answers at `GET
 * /v1/host/browsers` (its fields beside `ok: true`: `probe`, `supported`,
 * `counts`, `offered`); a `POST /v1/host/browsers/check` answers it with
 * `probe.state` turned to `checking`, as the engine's Re-check does.
 * Undefined makes both `UNSUPPORTED` (501), an engine without browsers;
 * `{ fail: <status> }` answers that status, a read that failed.
 */
export function setFakeBrowsers(
  home: string,
  state: Record<string, unknown> | undefined,
): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, 'fake-engine-browsers.json')
  if (state == null) rmSync(file, { force: true })
  else writeFileSync(file, JSON.stringify(state))
}

/** The holder sessions a fake engine was told have ended (`POST /v1/holders/ended`), in order. */
export function fakeEndedHolders(
  home: string,
): Array<{ holder: string; holderIds: string[] }> {
  return jsonLines(path.join(home, 'fake-engine-ended-holders.jsonl'))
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

/** The header's payload when it verifies with `key` for `node`, else why not: the front socket's check. */
export function verify(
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
      const leased = frontLeaseAnswer(
        home,
        req.method,
        route ?? '',
        String(checked.principal.sub),
        Buffer.concat(leaseBody).toString(),
      )
      if (leased != null) {
        json(leased.status, leased.body)
      } else if (req.method === 'GET' && route === '/v1/devices') {
        const front = path.join(home, 'fake-engine-front-devices.json')
        json(200, {
          devices: existsSync(front)
            ? (JSON.parse(readFileSync(front, 'utf8')) as unknown[])
            : [
                { id: 'mock-1', platform: 'mock' },
                { id: 'mock-2', platform: 'mock' },
              ],
        })
      } else if (req.method === 'POST' && route === '/v1/leases') {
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
          ...(checked.principal.hid == null
            ? {}
            : { holderId: checked.principal.hid }),
        })
      } else if (req.method === 'GET' && route === '/v1/events') {
        // What is sent from now on (`sendFakeFrontEvent`).
        let sent = frontEventLines(home).length
        holdOpen('text/event-stream', 'event: hello\ndata: {}\n\n')
        const timer = setInterval(() => {
          for (const line of frontEventLines(home).slice(sent)) {
            sent++
            const { type } = JSON.parse(line) as { type: string }
            res.write(`event: ${type}\ndata: ${line}\n\n`)
          }
        }, 50)
        res.on('close', () => clearInterval(timer))
      } else if (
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

/** Makes the fake engine refuse cluster pushes with a 409 of this message and code (`HUB_RUNNING`, its failed mesh bind, by default); undefined accepts them again. */
export function refuseClusterPushes(
  home: string,
  message: string | undefined,
  code = 'HUB_RUNNING',
): void {
  const file = path.join(home, 'fake-engine-cluster-refuse')
  if (message == null) rmSync(file, { force: true })
  else {
    mkdirSync(home, { recursive: true })
    writeFileSync(file, JSON.stringify({ message, code }))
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
    const refusal = existsSync(refuse)
      ? (JSON.parse(readFileSync(refuse, 'utf8')) as {
          message: string
          code: string
        })
      : undefined
    const refused = refusal?.message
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
          error: { code: refusal!.code, message: refused },
        }),
      )
      return
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ok: true, exitCode: 0 }))
  })
}

/** One admin-socket request the fake engine got (every one but `/v1/status`). */
export interface FakeAdminRequest {
  method: string
  url: string
  lastEventId?: string
  /** Its `Cache-Control` header, when it sent one. */
  cacheControl?: string
  /** The engine process that got it. */
  pid: number
}

/** The admin-socket requests a fake engine got, in a home. */
export function fakeAdminRequests(home: string): FakeAdminRequest[] {
  return jsonLines<FakeAdminRequest>(path.join(home, 'fake-engine-admin.jsonl'))
}

/** One change sent to the fake engine's `/v1/cloud/devicefarm` routes (a PUT or DELETE), with its body as sent (the secret included, so a test can tell where it went). */
export interface FakeCloudPush {
  method: string
  path: string
  body?: Record<string, unknown>
  /** The engine process that got it. */
  pid: number
}

/** The Device Farm pushes a fake engine got, in a home. */
export function fakeCloudPushes(home: string): FakeCloudPush[] {
  return jsonLines<FakeCloudPush>(path.join(home, 'fake-engine-cloud.jsonl'))
}

/** Makes the fake engine's cloud routes fail with 500 and this message; undefined lets them through again. */
export function failCloudRoutes(
  home: string,
  message: string | undefined,
): void {
  const file = path.join(home, 'fake-engine-cloud-fail')
  if (message == null) rmSync(file, { force: true })
  else {
    mkdirSync(home, { recursive: true })
    writeFileSync(file, message)
  }
}

/**
 * Adds events to the fake engine's script (`<home>/fake-engine-events.jsonl`).
 * Every engine process serves the whole script, numbered from 1 as a new
 * engine's events are, and a running one sends what is added while a
 * stream is open. `{ drop: true }` is no event: a stream that reaches it
 * the first time in a process ends there, so its client resumes.
 */
export function scriptEngineEvents(
  home: string,
  events: Array<Record<string, unknown>>,
): void {
  mkdirSync(home, { recursive: true })
  appendFileSync(
    path.join(home, 'fake-engine-events.jsonl'),
    events.map((event) => JSON.stringify(event) + '\n').join(''),
  )
}

/** The event streams (`GET /v1/events…`) that closed on a fake engine's admin socket, by URL, in order. */
export function fakeClosedEventStreams(
  home: string,
): Array<{ url: string; pid: number }> {
  return jsonLines(path.join(home, 'fake-engine-events-closed.jsonl'))
}

/** Sets what `GET /v1/providers/devicefarm/sessions` lists. */
export function scriptEngineSessions(home: string, sessions: unknown[]): void {
  mkdirSync(home, { recursive: true })
  writeFileSync(
    path.join(home, 'fake-engine-sessions.json'),
    JSON.stringify(sessions),
  )
}

/** The Device Farm models the fake engine's cloud catalog lists. */
export const FAKE_DEVICE_FARM_MODELS = [
  {
    id: 'df:android:google-pixel-8:14',
    arn: 'arn:aws:devicefarm:us-west-2::device:FAKEPIXEL8',
    platform: 'android',
    name: 'Google Pixel 8',
    osVersion: '14',
    formFactor: 'PHONE',
    manufacturer: 'Google',
    availability: 'HIGHLY_AVAILABLE',
    available: true,
  },
  {
    id: 'df:ios:apple-iphone-15:17.4',
    arn: 'arn:aws:devicefarm:us-west-2::device:FAKEIPHONE15',
    platform: 'ios',
    name: 'Apple iPhone 15',
    osVersion: '17.4',
    formFactor: 'PHONE',
    manufacturer: 'Apple',
    availability: 'AVAILABLE',
    available: true,
  },
]

function jsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as T)
}

/** Reads a request's body as JSON; `{}` when empty or not JSON. */
async function readJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<
      string,
      unknown
    >
  } catch {
    return {}
  }
}

/**
 * The admin socket's Device Farm: the cloud routes (recorded, with the
 * pushed state in memory), the cloud catalog, the sessions listing, and
 * the event stream, as the real engine's router serves them.
 */
class FakeCloud {
  private pushed: Record<string, unknown> | undefined
  private budget: Record<string, unknown> = { open: true }
  /** The drop lines this process's streams have passed. */
  private readonly dropped = new Set<number>()
  constructor(
    private readonly home: string,
    private readonly name: string,
  ) {}

  private json(res: ServerResponse, status: number, body: unknown): void {
    res
      .writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(body))
  }
  private usage(res: ServerResponse, status: number, message: string): void {
    this.json(res, status, {
      ok: false,
      exitCode: 2,
      error: { code: 'USAGE', message },
    })
  }

  private view(): Record<string, unknown> {
    const b = this.pushed
    const id = typeof b?.accessKeyId === 'string' ? b.accessKeyId : ''
    return {
      ok: true,
      configured: b != null,
      ...(b == null
        ? { maxDevices: 0 }
        : {
            account: b.account,
            accessKeyId: `…${id.slice(-4)}`,
            project: b.project ?? 'mason',
            maxDevices: b.maxDevices,
            idleReleaseSec: b.idleReleaseSec,
            sessionMinutes: b.sessionMinutes,
          }),
      budget: this.budget,
      held: 0,
    }
  }

  /** Answers a request it serves; false for one it does not. */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? '/', 'http://e')
    const route = url.pathname
    if (
      route === '/v1/cloud/devicefarm' ||
      route === '/v1/cloud/devicefarm/budget'
    ) {
      void this.cloud(req, res, route)
      return true
    }
    if (req.method === 'GET' && route === '/v1/events') {
      this.events(req, res, url)
      return true
    }
    if (
      req.method === 'GET' &&
      route === '/v1/catalog' &&
      url.searchParams.get('location') === 'cloud'
    ) {
      this.json(res, 200, {
        ok: true,
        cloud: [
          {
            provider: 'devicefarm',
            hub: this.name,
            models: FAKE_DEVICE_FARM_MODELS,
          },
        ],
      })
      return true
    }
    if (req.method === 'GET' && route === '/v1/providers/devicefarm/sessions') {
      const file = path.join(this.home, 'fake-engine-sessions.json')
      this.json(res, 200, {
        ok: true,
        provider: 'devicefarm',
        hub: this.name,
        sessions: existsSync(file)
          ? (JSON.parse(readFileSync(file, 'utf8')) as unknown[])
          : [],
      })
      return true
    }
    return false
  }

  private async cloud(
    req: IncomingMessage,
    res: ServerResponse,
    route: string,
  ): Promise<void> {
    const body = req.method === 'PUT' ? await readJson(req) : undefined
    const push: FakeCloudPush = {
      method: req.method ?? '',
      path: route,
      ...(body == null ? {} : { body }),
      pid: process.pid,
    }
    // Reads are not pushes; the admin log has them.
    if (req.method !== 'GET')
      appendFileSync(
        path.join(this.home, 'fake-engine-cloud.jsonl'),
        JSON.stringify(push) + '\n',
      )
    const fail = path.join(this.home, 'fake-engine-cloud-fail')
    if (existsSync(fail)) {
      this.json(res, 500, {
        ok: false,
        exitCode: 1,
        error: { code: 'INTERNAL', message: readFileSync(fail, 'utf8') },
      })
      return
    }
    if (route === '/v1/cloud/devicefarm/budget') {
      if (req.method !== 'PUT') {
        this.usage(res, 404, `no route ${req.method} ${route}`)
        return
      }
      this.budget = body!
    } else if (req.method === 'PUT') {
      this.pushed = body
      this.budget = (body!.budget as Record<string, unknown>) ?? { open: true }
    } else if (req.method === 'DELETE') {
      this.pushed = undefined
      this.budget = { open: true }
    } else if (req.method !== 'GET') {
      this.usage(res, 404, `no route ${req.method} ${route}`)
      return
    }
    this.json(res, 200, this.view())
  }

  /** The scripted events, numbered from 1: drop lines take no number. */
  private script(): Array<{ id: number; event: string } | { drop: number }> {
    const file = path.join(this.home, 'fake-engine-events.jsonl')
    if (!existsSync(file)) return []
    let id = 0
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line, index) =>
        (JSON.parse(line) as { drop?: unknown }).drop === true
          ? { drop: index }
          : { id: ++id, event: line },
      )
  }

  /**
   * `GET /v1/events`: with `scope=local` this hub's own numbered events
   * after `after` or `Last-Event-ID`; without it the mesh's merged
   * stream, which has no `id:` lines and cannot be resumed.
   */
  private events(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const local = url.searchParams.get('scope') === 'local'
    const lastEventId = req.headers['last-event-id'] as string | undefined
    const after = url.searchParams.get('after') ?? lastEventId
    if (!local && after != null) {
      this.usage(
        res,
        400,
        'the merged event stream of a hub cannot be resumed: read one hub with ?hub=<name> or ?scope=local',
      )
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': connected\n\n')
    let sent = Number(after ?? 0)
    let lines = 0
    const pump = (): void => {
      const script = this.script()
      for (const entry of script.slice(lines)) {
        lines++
        if ('drop' in entry) {
          if (this.dropped.has(entry.drop)) continue
          this.dropped.add(entry.drop)
          clearInterval(timer)
          res.end()
          return
        }
        if (entry.id <= sent) continue
        sent = entry.id
        const type = (JSON.parse(entry.event) as { type?: string }).type ?? ''
        res.write(
          `${local ? `id: ${entry.id}\n` : ''}event: ${type}\ndata: ${entry.event}\n\n`,
        )
      }
    }
    const timer = setInterval(pump, 50)
    res.on('close', () => {
      clearInterval(timer)
      appendFileSync(
        path.join(this.home, 'fake-engine-events-closed.jsonl'),
        JSON.stringify({ url: req.url ?? '', pid: process.pid }) + '\n',
      )
    })
    pump()
  }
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

/** One `PUT /v1/logs/limit` the fake engine's admin socket got. */
export interface FakeLogLimit {
  /** The engine's `--name` when it got it. */
  engine: string
  /** The engine process that got it. */
  pid: number
  body: Record<string, unknown>
}

/** The log limits a fake engine was sent, in a home. */
export function fakeEngineLogLimits(home: string): FakeLogLimit[] {
  const file = path.join(home, 'fake-engine-log-limits.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as FakeLogLimit)
}

/** The admin socket's `PUT /v1/logs/limit`: recorded, then 204. */
function logLimit(
  home: string,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const limit: FakeLogLimit = {
      engine: flag(process.argv.slice(2), '--name') ?? '',
      pid: process.pid,
      body: JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<
        string,
        unknown
      >,
    }
    appendFileSync(
      path.join(home, 'fake-engine-log-limits.jsonl'),
      JSON.stringify(limit) + '\n',
    )
    res.writeHead(204).end()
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
  options: ServerOptions = {},
): Promise<Server> {
  rmSync(socket, { force: true })
  const server = createServer(options, handler)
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
  // The launcher's own variables, those its shell sets, and the one macOS
  // sets in every process it starts are not masond's.
  const shell = new Set([
    'NODE_V8_COVERAGE',
    'PWD',
    'OLDPWD',
    'SHLVL',
    '_',
    '__CF_USER_TEXT_ENCODING',
  ])
  const given = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('FAKE_ENGINE_') && !shell.has(name),
  )
  const record: FakeEngineStart = {
    start,
    pid: process.pid,
    argv,
    stdin: argv.includes('--exit-with-stdin'),
    env: given.map(([name]) => name).sort(),
    envText: given.map(([, value]) => value).join('\n'),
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
  const cloud = new FakeCloud(home, flag(argv, '--name') ?? 'node')
  servers.push(
    await listen(admin, (req, res) => {
      if (req.url !== '/v1/status')
        appendFileSync(
          path.join(home, 'fake-engine-admin.jsonl'),
          JSON.stringify({
            method: req.method,
            url: req.url,
            ...(req.headers['last-event-id'] == null
              ? {}
              : { lastEventId: req.headers['last-event-id'] }),
            ...(req.headers['cache-control'] == null
              ? {}
              : { cacheControl: req.headers['cache-control'] }),
            pid: process.pid,
          }) + '\n',
        )
      if (req.method === 'PUT' && req.url === '/v1/hub/cluster') {
        clusterPush(home, req, res)
        return
      }
      if (cloud.handle(req, res)) return
      if (/^\/v1\/audit(\/ack)?(\?|$)/.test(req.url ?? '')) {
        audit(home, req, res)
        return
      }
      if (req.method === 'PUT' && req.url === '/v1/logs/limit') {
        logLimit(home, req, res)
        return
      }
      if (req.url === '/v1/host/capture-permission') {
        const file = path.join(home, 'fake-engine-capture.json')
        if (!existsSync(file)) {
          res.writeHead(404).end()
          return
        }
        const status = JSON.parse(readFileSync(file, 'utf8')) as Record<
          string,
          unknown
        >
        if (req.method === 'POST' && status.state === 'not-determined') {
          status.state = 'waiting'
          if (status.screenSharing === 'ready') status.accepting = true
          writeFileSync(file, JSON.stringify(status))
        } else if (
          req.method === 'POST' &&
          status.state === 'waiting' &&
          status.screenSharing === 'ready' &&
          status.accept == null
        ) {
          status.accepting = true
          writeFileSync(file, JSON.stringify(status))
        }
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ ok: true, ...status }))
        return
      }
      if (
        (req.method === 'GET' && req.url === '/v1/host/browsers') ||
        (req.method === 'POST' && req.url === '/v1/host/browsers/check')
      ) {
        const file = path.join(home, 'fake-engine-browsers.json')
        if (!existsSync(file)) {
          res.writeHead(501, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              ok: false,
              error: {
                code: 'UNSUPPORTED',
                message:
                  'this daemon has no browser devices: only a hub probes its browser',
              },
            }),
          )
          return
        }
        const state = JSON.parse(readFileSync(file, 'utf8')) as {
          probe?: Record<string, unknown> | null
          fail?: number
        }
        if (state.fail != null) {
          res.writeHead(state.fail, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              ok: false,
              error: { code: 'INTERNAL', message: 'the read failed' },
            }),
          )
          return
        }
        if (req.method === 'POST')
          state.probe = { ...(state.probe ?? {}), state: 'checking' }
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ ok: true, ...state }))
        return
      }
      // The admin listing a rename's preview reads: its one linked peer,
      // its devices, as the engine names them, and one live lease.
      const named = flag(argv, '--name') ?? 'node'
      // A listing's query (`?platform=web`) leaves its route the same.
      const route = (req.url ?? '').split('?')[0]
      // A leases read held open, as a hung engine would.
      if (
        req.method === 'GET' &&
        route === '/v1/leases' &&
        existsSync(path.join(home, 'fake-engine-admin-leases-hold'))
      )
        return
      const set = (what: string): unknown[] | undefined => {
        const file = path.join(home, `fake-engine-admin-${what}.json`)
        if (!existsSync(file)) return undefined
        return JSON.parse(
          readFileSync(file, 'utf8').replaceAll('${name}', named),
        ) as unknown[]
      }
      const raw = path.join(home, 'fake-engine-admin-devices.raw')
      if (req.method === 'GET' && route === '/v1/devices' && existsSync(raw)) {
        res
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end(readFileSync(raw))
        return
      }
      const what = route === '/v1/leases' ? 'leases' : 'devices'
      const listed = set(what)
      if (
        req.method === 'GET' &&
        (route === '/v1/devices' || route === '/v1/leases') &&
        listed != null
      ) {
        const unreachableFile = path.join(
          home,
          'fake-engine-admin-unreachable.json',
        )
        const unreachable = existsSync(unreachableFile)
          ? ((
              JSON.parse(readFileSync(unreachableFile, 'utf8')) as Record<
                string,
                string[] | undefined
              >
            )[what] ?? [])
          : []
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            [what]: listed,
            ...(unreachable.length === 0
              ? {}
              : {
                  unreachable: unreachable.map((hub) => ({
                    hub,
                    error: 'connection refused',
                  })),
                }),
          }),
        )
        return
      }
      if (req.method === 'POST' && req.url === '/v1/holders/ended') {
        void readJson(req).then((body) => {
          appendFileSync(
            path.join(home, 'fake-engine-ended-holders.jsonl'),
            JSON.stringify(body) + '\n',
          )
          res
            .writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ ok: true }))
        })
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
      if (req.method === 'GET' && route === '/v1/devices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            devices: [{ id: `mock-1@${named}` }, { id: `mock-2@${named}` }, {}],
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url === '/v1/hub') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            ok: true,
            hub: { name: named, peers: [{ name: 'peer', state: 'linked' }] },
          }),
        )
        return
      }
      if (req.method === 'GET' && route === '/v1/leases') {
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
  const sessions = await listen(
    front,
    frontHandler(home, principalKey, flag(argv, '--name')),
    {
      shouldUpgradeCallback: () =>
        existsSync(path.join(home, 'fake-engine-accept-sessions')),
    },
  )
  sessions.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(
        `${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64')
    socket.on('error', () => undefined)
    socket.resume()
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
  })
  servers.push(sessions)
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
