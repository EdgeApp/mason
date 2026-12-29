import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, type AddressInfo } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { PeerCertificate } from 'node:tls'
import express from 'express'
import { afterEach, describe, it } from 'mocha'
import { WebSocket, WebSocketServer } from 'ws'
import { createCertificate, publicKeyPin } from '../../node/certificate.js'
import { controlSocketPath } from '../../node/control.js'
import type { EngineStatus } from '../../node/engine.js'
import {
  testDevicesRoutes,
  type TestDevicesEngine,
} from '../../node/testDevices.js'
import type { MasterKey } from '../keys.js'
import { Forbidden, type Actor } from '../roles.js'
import type { Permission } from '../../shared/permissions.js'
import {
  ENGINE_SESSION_PATH,
  FORWARD_SESSION_PATH,
  isForwardSessionPath,
  serveForwardSession,
} from './forwardSession.js'
import { liveOthers } from './outbound.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'fwdsession-'),
  )

/** How the fake engine answers the session's upgrade. */
type EngineMode =
  | 'accept'
  | 'late'
  | 'refuse'
  | 'refuse-text'
  | 'cut'
  | 'silent'

/**
 * A stand-in for the engine's front socket: it takes the session's
 * upgrade (`ws`, so the client's handshake must reach it unchanged) and
 * echoes every binary message, or refuses it as the engine would.
 */
async function fakeEngine(dir: string): Promise<{
  socket: string
  upgrades: Array<{ url: string; principal: string; label: string }>
  mode: { value: EngineMode }
  /** The upgrades a silent engine has taken and not answered, still open. */
  held: Set<Duplex>
  /** The upgrades a late engine has taken: each call accepts one. */
  late: Array<() => void>
  server: Server
  wss: WebSocketServer
}> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const socket = controlSocketPath(dir, 'front')
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const upgrades: Array<{ url: string; principal: string; label: string }> = []
  const mode = { value: 'accept' as EngineMode }
  const held = new Set<Duplex>()
  const late: Array<() => void> = []
  const wss = new WebSocketServer({ noServer: true })
  const server = createServer((_req: IncomingMessage, res: ServerResponse) =>
    res.writeHead(426).end('upgrade'),
  )
  server.on('upgrade', (req: IncomingMessage, sock: Duplex, head: Buffer) => {
    upgrades.push({
      url: String(req.url),
      principal: String(req.headers['x-mason-principal']),
      label: String(req.headers['x-mason-client-label']),
    })
    if (mode.value === 'silent') {
      held.add(sock)
      sock.on('end', () => sock.destroy())
      sock.on('close', () => held.delete(sock))
      sock.resume()
      return
    }
    if (mode.value === 'cut') {
      // A refusal whose connection drops before its body is whole.
      sock.write(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 500\r\n\r\n{"error":',
        () => setTimeout(() => sock.destroy(), 20),
      )
      return
    }
    if (mode.value === 'refuse' || mode.value === 'refuse-text') {
      const body =
        mode.value === 'refuse'
          ? JSON.stringify({
              ok: false,
              error: { code: 'FORBIDDEN', message: 'a session needs a lease' },
            })
          : 'plain refusal'
      sock.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      )
      return
    }
    const accept = (): void =>
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.on('message', (data: Buffer, binary: boolean) => {
          ws.send(data, { binary })
        })
      })
    if (mode.value === 'late') late.push(accept)
    else accept()
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return { socket, upgrades, mode, held, late, server, wss }
}

interface Rig {
  url: string
  engine: Awaited<ReturnType<typeof fakeEngine>>
  state: { value: EngineStatus['state'] }
  close(): Promise<void>
  session: { close(): void }
  server: Server
}

const rigs: Rig[] = []

/**
 * Keys: `good` (a developer), `reader` (only testDevices.read), `host` (not
 * a key), `disabled` (its owner is disabled).
 */
const keys = {
  authenticate: (token: unknown): MasterKey | undefined =>
    ['good', 'reader', 'host', 'disabled'].includes(String(token))
      ? ({ id: String(token) } as MasterKey)
      : undefined,
  actor: (key: MasterKey): Actor => {
    if (key.id === 'disabled')
      throw new Forbidden('The key’s owner is disabled')
    if (key.id === 'host') return { role: 'admin', label: 'host:7' }
    if (key.id === 'reader')
      return {
        role: 'developer',
        label: 'key:reader',
        keyId: 'reader',
        permissions: ['testDevices.read'] as Permission[],
      }
    return { role: 'developer', label: 'key:good', keyId: 'good' }
  },
  current: (actor: Actor): Actor | undefined => actor,
}

/** Waits, at most 5 s, for a state to come. */
async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!ready()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function rig(
  tls?: { cert: string; key: string },
  more: Partial<Parameters<typeof serveForwardSession>[1]> = {},
): Promise<Rig> {
  const dir = root()
  const engine = await fakeEngine(path.join(dir, 'engine'))
  const state = { value: 'running' as EngineStatus['state'] }
  const principalKey = randomBytes(32)
  const testEngine = (): TestDevicesEngine => ({
    name: 'unit',
    paths: { front: engine.socket },
    status: (): EngineStatus => ({ state: state.value, restarts: 0 }),
    principalKey: (): Buffer | undefined =>
      state.value === 'running' ? principalKey : undefined,
  })
  const app = express()
  app.use(
    testDevicesRoutes({
      engine: testEngine,
      authenticate: (_req, res, next) => {
        res.locals.actor = { role: 'developer', label: 'key:good' }
        next()
      },
    }),
  )
  const server = tls == null ? createServer(app) : createHttpsServer(tls, app)
  const session = serveForwardSession(server, {
    keys,
    engine: testEngine,
    now: () => 1_764_540_000_000,
    ...more,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const made: Rig = {
    url: `${tls == null ? 'ws' : 'wss'}://127.0.0.1:${port}${FORWARD_SESSION_PATH}`,
    engine,
    state,
    session,
    server,
    close: async (): Promise<void> => {
      session.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      engine.server.closeAllConnections()
      await new Promise<void>((resolve) => engine.server.close(() => resolve()))
    },
  }
  rigs.push(made)
  return made
}

/** The upgrade's answer: 101 and the socket, or the status and body that refused it. */
async function upgrade(
  url: string,
  headers: Record<string, string>,
  options: {
    ca?: string
    checkServerIdentity?: (
      host: string,
      cert: PeerCertificate,
    ) => Error | undefined
  } = {},
): Promise<{ status: number; body: string; ws?: WebSocket; error?: Error }> {
  const ws = new WebSocket(url, {
    headers,
    ...(options.checkServerIdentity == null
      ? {}
      : {
          ca: options.ca,
          checkServerIdentity: options.checkServerIdentity,
        }),
  })
  return await new Promise((resolve) => {
    ws.once('open', () => resolve({ status: 101, body: '', ws }))
    ws.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => (body += chunk.toString()))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    ws.once('error', (error) => resolve({ status: 0, body: '', error }))
  })
}

/** The payload of a signed principal header. */
const payloadOf = (header: string): Record<string, unknown> =>
  JSON.parse(
    Buffer.from(header.split('.')[1]!, 'base64url').toString('utf8'),
  ) as Record<string, unknown>

describe('The forward session', function () {
  this.timeout(20_000)
  afterEach(async () => {
    for (const r of rigs.splice(0)) await r.close()
  })

  it('is a path /live leaves alone on the master only', () => {
    assert.equal(isForwardSessionPath(FORWARD_SESSION_PATH), true)
    assert.equal(isForwardSessionPath(`${FORWARD_SESSION_PATH}/x`), false)
    assert.equal(liveOthers(true)(FORWARD_SESSION_PATH), true)
    assert.equal(liveOthers(false)(FORWARD_SESSION_PATH), false)
  })

  it('refuses a missing or bad key, a key without testDevices.lease, and a caller that is no key', async () => {
    const r = await rig()
    const refused: Array<Record<string, string>> = [
      {},
      { Authorization: 'Bearer nope' },
      { Authorization: 'Basic good' },
    ]
    for (const headers of refused) {
      const got = await upgrade(r.url, headers)
      assert.equal(got.status, 401)
      assert.match(got.body, /needs an API key/)
    }
    let got = await upgrade(r.url, { Authorization: 'Bearer reader' })
    assert.equal(got.status, 403)
    assert.match(got.body, /testDevices\.lease/)
    got = await upgrade(r.url, { Authorization: 'Bearer host' })
    assert.equal(got.status, 403)
    assert.match(got.body, /cannot use test devices/)
    // A disabled person's key authenticates, and its actor throws.
    got = await upgrade(r.url, { Authorization: 'Bearer disabled' })
    assert.equal(got.status, 403)
    assert.match(got.body, /owner is disabled/)
    r.state.value = 'restarting'
    got = await upgrade(r.url, { Authorization: 'Bearer good' })
    assert.equal(got.status, 503)
    assert.deepEqual(r.engine.upgrades, [])
  })

  it('refuses a request that is no upgrade with 426, and the engine sees nothing', async () => {
    const r = await rig()
    const reply = await fetch(r.url.replace(/^ws/, 'http'), {
      headers: { Authorization: 'Bearer good' },
    })
    assert.equal(reply.status, 426)
    assert.deepEqual(await reply.json(), {
      error: 'The forward session is a WebSocket upgrade',
    })
    assert.deepEqual(r.engine.upgrades, [])
  })

  it('passes an accepted session to the engine as the signed caller, and its bytes unchanged both ways', async () => {
    const r = await rig()
    const got = await upgrade(r.url, {
      Authorization: 'Bearer good',
      'X-Mason-Client-Label': 'broker',
    })
    assert.equal(got.status, 101)
    assert.equal(r.engine.upgrades.length, 1)
    const seen = r.engine.upgrades[0]!
    assert.equal(seen.url, ENGINE_SESSION_PATH)
    const principal = payloadOf(seen.principal)
    assert.equal(principal.sub, 'key:good')
    assert.equal(principal.node, 'unit')
    assert.equal(principal.label, 'broker')
    assert.equal(principal.addr, '127.0.0.1')
    assert.ok((principal.perms as string[]).includes('testDevices.lease'))
    // The bytes a broker sends come back unchanged, large and small.
    const ws = got.ws!
    for (const size of [1, 700, 300_000]) {
      const sent = randomBytes(size)
      const echoed = new Promise<Buffer>((resolve) =>
        ws.once('message', (data: Buffer) => resolve(data)),
      )
      ws.send(sent)
      assert.deepEqual(await echoed, sent)
    }
    // Closing the master's side ends the session.
    const closed = new Promise((resolve) => ws.once('close', resolve))
    r.session.close()
    await closed
  })

  it("returns the engine's refusal, its 502 when its socket is gone, and ends with either side", async () => {
    const r = await rig()
    r.engine.mode.value = 'refuse'
    let got = await upgrade(r.url, { Authorization: 'Bearer good' })
    assert.equal(got.status, 403)
    assert.equal(got.body.trim(), 'a session needs a lease')
    r.engine.mode.value = 'refuse-text'
    got = await upgrade(r.url, { Authorization: 'Bearer good' })
    assert.equal(got.status, 403)
    assert.equal(got.body.trim(), 'plain refusal')
    r.engine.mode.value = 'accept'
    got = await upgrade(r.url, { Authorization: 'Bearer good' })
    assert.equal(got.status, 101)
    // The engine's side going away ends the client's.
    const closed = new Promise((resolve) => got.ws!.once('close', resolve))
    for (const client of r.engine.wss.clients) client.terminate()
    await closed
    await new Promise<void>((resolve) => r.engine.server.close(() => resolve()))
    got = await upgrade(r.url, { Authorization: 'Bearer good' })
    assert.equal(got.status, 502)
    assert.match(got.body, /did not answer/)
  })

  it('ends an upgrade the engine has not answered yet when the master closes', async () => {
    const r = await rig()
    r.engine.mode.value = 'silent'
    const got = upgrade(r.url, { Authorization: 'Bearer good' })
    await until('the engine to hold it', () => r.engine.held.size === 1)
    r.session.close()
    assert.equal((await got).status, 502)
    await until('the engine to lose it', () => r.engine.held.size === 0)
  })

  it('ends an upgrade the engine has not answered yet when the client ends or goes away', async () => {
    const r = await rig()
    r.engine.mode.value = 'silent'
    for (const leave of ['end', 'destroy'] as const) {
      const client = connect((r.server.address() as AddressInfo).port)
      client.on('error', () => undefined)
      client.write(
        `GET ${FORWARD_SESSION_PATH} HTTP/1.1\r\nHost: node\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nAuthorization: Bearer good\r\n\r\n`,
      )
      await until('the engine to hold it', () => r.engine.held.size === 1)
      client[leave]()
      await until(
        `the engine to lose it after ${leave}`,
        () => r.engine.held.size === 0,
      )
      client.destroy()
    }
  })

  it('answers 502 when the engine drops its refusal half way, or does not answer in time', async () => {
    const r = await rig(undefined, { answerMs: 200 })
    for (const mode of ['cut', 'silent'] as const) {
      r.engine.mode.value = mode
      const got = await upgrade(r.url, { Authorization: 'Bearer good' })
      assert.equal(got.status, 502, mode)
      assert.match(got.body, /did not answer/)
    }
    await until('the engine to lose both', () => r.engine.held.size === 0)
  })

  it('ends a session once its key is revoked, expires or loses what it was opened with', async () => {
    let now: Actor | undefined
    const changes = new Set<
      (entity: string, key: string, operation: 'put' | 'delete') => void
    >()
    const checked = { ...keys, current: (): Actor | undefined => now }
    const open = async (checkMs?: number): Promise<[Rig, Promise<unknown>]> => {
      now = keys.actor({ id: 'good' } as MasterKey)
      const r = await rig(undefined, {
        keys: checked,
        changes,
        ...(checkMs == null ? {} : { checkMs }),
      })
      const got = await upgrade(r.url, { Authorization: 'Bearer good' })
      assert.equal(got.status, 101)
      return [r, new Promise((resolve) => got.ws!.once('close', resolve))]
    }
    // Revoked, or its owner disabled: at once, on the change.
    let [r, closed] = await open()
    for (const changed of changes) changed('run', '1', 'put')
    for (const changed of changes) changed('key', 'good', 'put')
    assert.equal(r.engine.wss.clients.size, 1)
    now = undefined
    for (const changed of changes) changed('key', 'good', 'put')
    await closed
    await until('the engine side to end', () => r.engine.wss.clients.size === 0)
    // Its owner's role cut.
    ;[r, closed] = await open()
    now = { ...keys.actor({ id: 'reader' } as MasterKey), label: 'key:good' }
    for (const changed of changes) changed('account', '7', 'put')
    await closed
    // Expired: no change says so, the check on a timer does.
    ;[r, closed] = await open(20)
    now = undefined
    await closed
    r.session.close()
    assert.equal(changes.size, 2)
  })

  it('ends a session once its key gains a test-device permission, and for no other', async () => {
    const holding = (...permissions: Permission[]): Actor => ({
      role: 'admin',
      label: 'key:good',
      keyId: 'good',
      permissions,
    })
    const opened = holding('testDevices.lease')
    let now = opened
    const r = await rig(undefined, {
      keys: { ...keys, actor: () => opened, current: () => now },
      checkMs: 20,
    })
    const { ws } = await upgrade(r.url, { Authorization: 'Bearer good' })
    let closed = false
    ws!.once('close', () => (closed = true))
    now = holding('testDevices.lease', 'runs.request')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(closed, false)
    now = holding('testDevices.lease', 'testDevices.shell')
    await until('the session to end', () => closed)
    await until('the engine side to end', () => r.engine.wss.clients.size === 0)
  })

  it('ends a session whose key was revoked while the engine answered', async () => {
    let now: Actor | undefined = keys.actor({ id: 'good' } as MasterKey)
    const r = await rig(undefined, {
      keys: { ...keys, current: (): Actor | undefined => now },
    })
    r.engine.mode.value = 'late'
    const asked = upgrade(r.url, { Authorization: 'Bearer good' })
    await until('the engine to hold it', () => r.engine.late.length === 1)
    now = undefined
    r.engine.late[0]!()
    // The client may see the 101 before the end, or only the end.
    const { ws } = await asked
    await until(
      'the session to end',
      () => ws == null || ws.readyState === WebSocket.CLOSED,
    )
    await until('the engine side to end', () => r.engine.wss.clients.size === 0)
  })

  it("over TLS: a broker pinning the master's key gets through, one pinning another is refused before the engine sees it", async () => {
    const tls = createCertificate(['127.0.0.1'])
    const r = await rig(tls)
    const pinning =
      (pin: string) =>
      (_host: string, cert: PeerCertificate): Error | undefined =>
        publicKeyPin(cert.raw) === pin ? undefined : new Error('pin mismatch')
    const wrong = publicKeyPin(createCertificate(['127.0.0.1']).cert)
    let got = await upgrade(
      r.url,
      { Authorization: 'Bearer good' },
      { ca: tls.cert, checkServerIdentity: pinning(wrong) },
    )
    assert.equal(got.status, 0)
    assert.match(String(got.error?.message), /pin mismatch/)
    assert.deepEqual(r.engine.upgrades, [])
    got = await upgrade(
      r.url,
      { Authorization: 'Bearer good' },
      { ca: tls.cert, checkServerIdentity: pinning(publicKeyPin(tls.cert)) },
    )
    assert.equal(got.status, 101)
    got.ws!.terminate()
    assert.equal(r.engine.upgrades.length, 1)
  })
})
