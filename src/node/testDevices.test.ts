import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import { after, afterEach, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import { WebSocket } from 'ws'
import { localOperator, type Actor } from '../master/roles.js'
import { CLI_VERSION_HEADER } from '../shared/cliVersion.js'
import type { Permission, Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  acceptFakeSessions,
  fakeEngineBinary,
  fakeEngineRequests,
  sendFakeFrontEvent,
  setFakeFrontLeases,
  setFakeFrontListing,
  type FakeEngineRequest,
} from '../test/fakeEngine.js'
import { version } from '../version.js'
import type { EngineStatus } from './engine.js'
import { controlSocketPath } from './control.js'
import { signPrincipal, type Principal } from './principal.js'
import type { RunningNode } from './serve.js'
import {
  browserSelectorSet,
  forwardTimeout,
  testDevicesRoutes,
  type TestDevicesEngine,
} from './testDevices.js'
import { BrowserPools } from '../master/browserPools.js'
import type { BrowserDemandAnswer, PoolSetting } from '../master/cloud/pools.js'
import type { BrowserSet } from '../shared/api/testDevices.js'
import { FakeClock } from '../test/fakeClock.js'

type BrowserDemandAnswers = Partial<Record<BrowserSet, BrowserDemandAnswer>>

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'testdevices-'),
  )
const insecure = new Agent({ connect: { rejectUnauthorized: false } })
const PREFIX = '/api/v2/test-devices'
const NEEDS_LEASE = 'This needs the testDevices.lease permission'
const LIST_LACKS_LEASE =
  "This key's permission list does not include testDevices.lease"

const until = async <T>(
  check: () => T | undefined | false,
  ms = 10000,
  label = 'condition',
): Promise<T> => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** A recording server on a unix socket, standing in for the engine's front socket. */
async function frontSocket(dir: string): Promise<{
  socket: string
  seen: string[]
  principals: string[]
  headers: IncomingHttpHeaders[]
  server: Server
}> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // A long fixture root (macOS's temporary directory) moves it under /tmp, as for the engine.
  const socket = controlSocketPath(dir, 'front')
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const seen: string[] = []
  const principals: string[] = []
  const headers: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    principals.push(String(req.headers['x-mason-principal']))
    headers.push(req.headers)
    req.resume()
    req.on('end', () =>
      res
        .writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'keep-alive, x-engine-hop',
          'X-Engine-Hop': 'dropped',
          'X-Engine-Kept': 'kept',
        })
        .end('{"ok":true}'),
    )
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return { socket, seen, principals, headers, server }
}

describe('/api/v2/test-devices: the proxy on its own', function () {
  this.timeout(30_000)
  let dir: string
  let front: Awaited<ReturnType<typeof frontSocket>>
  let server: Server
  let base: string
  let actor: Actor | undefined
  let engine: TestDevicesEngine | undefined
  const key = randomBytes(32)
  const running = (
    state: EngineStatus['state'] = 'running',
  ): TestDevicesEngine => ({
    name: 'unit',
    paths: { front: front.socket },
    status: (): EngineStatus => ({ state, restarts: 0 }),
    principalKey: (): Buffer | undefined =>
      state === 'running' ? key : undefined,
  })

  before(async () => {
    dir = root()
    front = await frontSocket(path.join(dir, 'engine'))
    const app = express()
    app.use(
      testDevicesRoutes({
        engine: () => engine,
        authenticate: (_req, res, next) => {
          if (actor != null) res.locals.actor = actor
          next()
        },
        now: () => 1_764_540_000_000,
      }),
    )
    app.use((_req, res) => {
      res.status(418).end()
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => {
    server?.close()
    front?.server.close()
  })

  it('an actor that is neither an account nor a key gets 403, and the engine sees nothing', async () => {
    engine = running()
    for (const who of [
      localOperator,
      { role: 'admin', label: 'host:7' } as Actor,
      undefined,
    ]) {
      actor = who
      const reply = await fetch(`${base}${PREFIX}/devices`)
      assert.equal(reply.status, 403)
      assert.deepEqual(await reply.json(), {
        error: 'This caller cannot use test devices',
      })
    }
    assert.deepEqual(front.seen, [])
  })

  it('answers 503 for no engine, a missing one or one not running, and 502 when its socket refuses', async () => {
    actor = { role: 'developer', label: 'key:abc' }
    engine = undefined
    let reply = await fetch(`${base}${PREFIX}/devices`)
    assert.equal(reply.status, 503)
    assert.deepEqual(await reply.json(), {
      error: 'This node has no device engine',
    })
    engine = running('missing')
    reply = await fetch(`${base}${PREFIX}/devices`)
    assert.equal(reply.status, 503)
    assert.deepEqual(await reply.json(), {
      error: 'This node has no device engine: mason-engine was not found',
      engine: { state: 'missing' },
    })
    for (const state of ['restarting', 'starting', 'failed'] as const) {
      engine = running(state)
      reply = await fetch(`${base}${PREFIX}/devices`)
      assert.equal(reply.status, 503)
      assert.deepEqual(await reply.json(), {
        error: `The device engine is ${state}`,
        engine: { state },
      })
    }
    engine = {
      ...running(),
      paths: { front: path.join(dir, 'engine', 'none.sock') },
    }
    reply = await fetch(`${base}${PREFIX}/devices`)
    assert.equal(reply.status, 502)
    assert.deepEqual(await reply.json(), {
      error: 'The device engine did not answer',
    })
    assert.deepEqual(front.seen, [])
  })

  it('maps the path and query, signs the principal and drops hop-by-hop headers both ways', async () => {
    actor = { role: 'tester', label: 'account:12' }
    engine = running()
    const reply = await fetch(`${base}${PREFIX}/devices?platform=ios&x=a%20b`)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers.get('x-engine-kept'), 'kept')
    assert.equal(reply.headers.get('x-engine-hop'), null)
    assert.deepEqual(front.seen, ['GET /v1/devices?platform=ios&x=a%20b'])
    // The empty path and odd segments never reach the engine.
    for (const route of [
      '',
      '/',
      '/devices/',
      '/devices//x',
      '/devices/%2e%2e/shutdown',
      '/devices/%2Fx',
      '/%E0%A4%A',
      '/%73hutdown',
      '/config',
      '/config/devices/x',
      '/hub/link',
      '/hub/cluster',
      '/viewer',
      '/viewer/app.js',
      '/shutdown',
      // Device Farm is masond's to push, on the admin socket.
      '/cloud',
      '/cloud/devicefarm',
      '/cloud/devicefarm/budget',
      '/audit',
      '/audit/ack',
      '/audit?after=0',
      '/logs/limit',
    ]) {
      const refused = await fetch(`${base}${PREFIX}${route}`)
      assert.equal(refused.status, 404, route)
      assert.deepEqual(await refused.json(), { error: 'Not found' })
    }
    assert.equal(front.seen.length, 1)
    // Cloud catalogs and provider routes are the engine's, as before.
    actor = { role: 'developer', label: 'key:d' }
    for (const route of [
      '/catalog?location=cloud',
      '/providers/devicefarm/sessions',
      '/cloudy',
    ])
      assert.equal((await fetch(`${base}${PREFIX}${route}`)).status, 200, route)
    assert.deepEqual(front.seen.slice(1), [
      'GET /v1/catalog?location=cloud',
      'GET /v1/providers/devicefarm/sessions',
      'GET /v1/cloudy',
    ])
    front.seen.length = 1
    // A path that only starts like the prefix is not the proxy's.
    assert.equal((await fetch(`${base}${PREFIX}x/devices`)).status, 418)
  })

  it('signs the client’s address and its X-Mason-Client-Label, cleaned as a lease label', async () => {
    actor = { role: 'developer', label: 'key:7' }
    engine = running()
    const payload = (): Principal =>
      JSON.parse(
        Buffer.from(
          front.principals.at(-1)!.split('.')[1]!,
          'base64url',
        ).toString(),
      ) as Principal
    for (const [sent, label] of [
      ['  ci run 7 ', 'ci run 7'],
      [Buffer.from('café ☕').toString('latin1'), 'café ☕'],
      ['x'.repeat(70), 'x'.repeat(64)],
      [' \t ', undefined],
    ] as const) {
      const reply = await fetch(`${base}${PREFIX}/devices`, {
        headers: { 'x-mason-client-label': sent },
      })
      assert.equal(reply.status, 200)
      assert.equal(payload().label, label, JSON.stringify(sent))
      assert.equal(payload().addr, '127.0.0.1')
    }
    await fetch(`${base}${PREFIX}/devices`)
    assert.equal(payload().label, undefined)
  })

  it('signs X-Mason-Holder as the principal’s hid and strips it; a malformed one is 400 and reaches no engine', async () => {
    actor = { role: 'developer', label: 'key:7' }
    engine = running()
    const id = 'hs_0123456789abcdefghijklmnop'
    const payload = (): Principal =>
      JSON.parse(
        Buffer.from(
          front.principals.at(-1)!.split('.')[1]!,
          'base64url',
        ).toString(),
      ) as Principal
    for (const method of ['GET', 'POST']) {
      const reply = await fetch(`${base}${PREFIX}/leases`, {
        method,
        headers: { 'X-Mason-Holder': id },
      })
      assert.equal(reply.status, 200)
      assert.equal(payload().hid, id)
      assert.equal(front.headers.at(-1)!['x-mason-holder'], undefined)
    }
    await fetch(`${base}${PREFIX}/leases`)
    assert.equal('hid' in payload(), false)
    const before = front.seen.length
    for (const bad of ['', 'hs_short', id.toUpperCase(), `${id}, ${id}`]) {
      const reply = await fetch(`${base}${PREFIX}/leases`, {
        headers: { 'X-Mason-Holder': bad },
      })
      assert.equal(reply.status, 400, bad)
      assert.equal(reply.headers.get('x-maestro-error-code'), 'USAGE')
      const { ok, error } = (await reply.json()) as {
        ok: boolean
        error: { code: string; message: string }
      }
      assert.equal(ok, false)
      assert.equal(error.code, 'USAGE')
      assert.match(error.message, /X-Mason-Holder/)
    }
    assert.equal(front.seen.length, before)
  })

  it('gates each request on testDevices.*: read to list, lease to use, lease or manage to end, manage to prepare', async () => {
    engine = running()
    /** The answers to a request, and the `perms` the engine was sent. */
    const ask = async (
      who: Actor,
      method: string,
      route: string,
    ): Promise<{ status: number; body: unknown; perms?: string[] }> => {
      actor = who
      const before = front.seen.length
      const reply = await fetch(`${base}${PREFIX}${route}`, { method })
      const body: unknown =
        method === 'HEAD' ? await reply.text() : await reply.json()
      if (front.seen.length === before) return { status: reply.status, body }
      const payload = JSON.parse(
        Buffer.from(
          front.principals.at(-1)!.split('.')[1]!,
          'base64url',
        ).toString(),
      ) as Principal
      assert.deepEqual(Object.keys(payload), [
        'sub',
        'role',
        'perms',
        'node',
        'iat',
        'exp',
        'addr',
      ])
      assert.equal(payload.addr, '127.0.0.1')
      return { status: reply.status, body, perms: payload.perms }
    }
    const tester: Actor = { role: 'tester', label: 'key:t' }
    const readOnly: Actor = {
      role: 'developer',
      label: 'key:r',
      permissions: ['testDevices.read'],
    }
    // A tester lists, and reads one device or lease, but uses nothing.
    for (const route of [
      '/devices',
      '/devices/mock-1',
      '/devices/mock-1/info',
      '/leases',
      '/leases/l1',
      '/events',
      '/status',
      '/hub',
    ]) {
      const answer = await ask(tester, 'GET', route)
      assert.equal(answer.status, 200, route)
      assert.deepEqual(answer.perms, ['testDevices.read'], route)
      assert.equal((await ask(tester, 'HEAD', route)).status, 200, route)
    }
    for (const [method, route] of [
      ['POST', '/leases'],
      ['POST', '/leases/l1/renew'],
      ['DELETE', '/leases/l1'],
      ['GET', '/devices/mock-1/screenshot'],
      ['POST', '/devices/mock-1/commands/tapOn'],
      ['POST', '/reservations'],
    ] as const) {
      assert.deepEqual(await ask(tester, method, route), {
        status: 403,
        body: { error: NEEDS_LEASE },
      })
      // A key whose list lacks it is told so.
      assert.deepEqual(await ask(readOnly, method, route), {
        status: 403,
        body: { error: LIST_LACKS_LEASE },
      })
    }
    assert.deepEqual((await ask(readOnly, 'GET', '/devices/mock-1')).perms, [
      'testDevices.read',
    ])
    // A developer with no list leases, cloud phones too, and the engine
    // hears its role's permissions.
    assert.deepEqual(
      await ask({ role: 'developer', label: 'key:d' }, 'POST', '/leases'),
      {
        status: 200,
        body: { ok: true },
        perms: ['testDevices.read', 'testDevices.lease', 'testDevices.cloud'],
      },
    )
    // A developer key whose list omits it does not carry it.
    assert.deepEqual(
      (
        await ask(
          {
            role: 'developer',
            label: 'key:l',
            permissions: ['testDevices.read', 'testDevices.lease'],
          },
          'POST',
          '/leases',
        )
      ).perms,
      ['testDevices.read', 'testDevices.lease'],
    )
    // So does a developer key scoped to a project: scopes play no part.
    assert.equal(
      (
        await ask(
          {
            role: 'developer',
            label: 'key:s',
            scopes: { projects: ['fixture'], branches: ['main'] },
          },
          'POST',
          '/leases',
        )
      ).status,
      200,
    )
    // An admin key listed for builds only lists no devices.
    assert.deepEqual(
      await ask(
        { role: 'admin', label: 'key:b', permissions: ['builds.read'] },
        'GET',
        '/devices',
      ),
      {
        status: 403,
        body: {
          error: "This key's permission list does not include testDevices.read",
        },
      },
    )
    // Read and manage: ends a lease (the engine decides whose), takes none.
    const ender: Actor = {
      role: 'manager',
      label: 'key:m',
      permissions: ['testDevices.read', 'testDevices.manage'],
    }
    assert.deepEqual(await ask(ender, 'DELETE', '/leases/l1'), {
      status: 200,
      body: { ok: true },
      perms: ['testDevices.read', 'testDevices.manage'],
    })
    for (const [method, route] of [
      ['POST', '/leases'],
      ['POST', '/leases/l1/renew'],
      ['DELETE', '/devices/mock-1'],
    ] as const)
      assert.deepEqual(await ask(ender, method, route), {
        status: 403,
        body: { error: LIST_LACKS_LEASE },
      })
    // Preparing a phone again is manage's: a developer, who leases, is
    // refused before the engine hears it; the manager key goes through,
    // and GET on the path is no read.
    assert.deepEqual(
      await ask(
        { role: 'developer', label: 'account:2' },
        'POST',
        '/devices/R5CT@kefir/prepare',
      ),
      {
        status: 403,
        body: { error: 'This needs the testDevices.manage permission' },
      },
    )
    assert.deepEqual(await ask(readOnly, 'POST', '/devices/mock-1/prepare'), {
      status: 403,
      body: {
        error: "This key's permission list does not include testDevices.manage",
      },
    })
    assert.deepEqual(await ask(ender, 'POST', '/devices/mock-1/prepare'), {
      status: 200,
      body: { ok: true },
      perms: ['testDevices.read', 'testDevices.manage'],
    })
    assert.deepEqual(await ask(ender, 'GET', '/devices/mock-1/prepare'), {
      status: 403,
      body: { error: LIST_LACKS_LEASE },
    })
    // Restarting a phone goes through with either permission: the engine
    // decides which one counts for it. Following one is a read.
    const restart = '/devices/R5CT@node-1/restart'
    for (const [permissions, status] of [
      [['testDevices.lease'], 200],
      [['testDevices.manage'], 200],
      [['testDevices.lease', 'testDevices.manage'], 200],
      [['testDevices.read'], 403],
    ] as const) {
      const answer = await ask(
        { role: 'manager', label: 'key:r', permissions: [...permissions] },
        'POST',
        restart,
      )
      assert.equal(answer.status, status, permissions.join())
      if (status === 200) assert.deepEqual(answer.perms, permissions)
      else assert.deepEqual(answer.body, { error: LIST_LACKS_LEASE })
    }
    assert.deepEqual(await ask(tester, 'POST', restart), {
      status: 403,
      body: { error: NEEDS_LEASE },
    })
    assert.deepEqual((await ask(readOnly, 'GET', restart)).perms, [
      'testDevices.read',
    ])
    assert.deepEqual(
      await ask(
        {
          role: 'manager',
          label: 'key:n',
          permissions: ['testDevices.manage'],
        },
        'GET',
        restart,
      ),
      {
        status: 403,
        body: {
          error: "This key's permission list does not include testDevices.read",
        },
      },
    )
    // Nothing else of a manager's goes through beside it.
    for (const [method, route] of [
      ['DELETE', restart],
      ['POST', `${restart}/now`],
    ] as const)
      assert.equal((await ask(ender, method, route)).status, 403, route)
    // An admin with no list carries every test-device permission.
    assert.deepEqual(
      (await ask({ role: 'admin', label: 'account:1' }, 'GET', '/devices'))
        .perms,
      [
        'testDevices.read',
        'testDevices.lease',
        'testDevices.manage',
        'testDevices.cloud',
        'testDevices.shell',
      ],
    )
    // A list naming a permission its role (now) lacks: the role's sentence.
    assert.deepEqual(
      await ask(
        {
          role: 'tester',
          label: 'key:x',
          permissions: ['testDevices.read', 'testDevices.lease'],
        },
        'POST',
        '/leases',
      ),
      { status: 403, body: { error: NEEDS_LEASE } },
    )
  })

  it('a client that leaves before the engine answers ends the engine request', async () => {
    actor = { role: 'developer', label: 'key:abc' }
    const socket = controlSocketPath(path.join(dir, 'engine'), 'slow')
    const closed: string[] = []
    let asked = 0
    const slow = createServer((req, res) => {
      asked++
      res.on('close', () => closed.push(req.url ?? ''))
    })
    await new Promise<void>((resolve) => slow.listen(socket, resolve))
    try {
      engine = { ...running(), paths: { front: socket } }
      const req = httpRequest(`${base}${PREFIX}/devices/mock-1/stream`)
      req.on('error', () => undefined)
      req.end()
      await until(() => asked > 0, 5000, 'the engine request')
      await new Promise((resolve) => setTimeout(resolve, 100))
      req.destroy()
      await until(() => closed.length === 1, 5000, 'the engine side to close')
      assert.deepEqual(closed, ['/v1/devices/mock-1/stream'])
    } finally {
      slow.close()
    }
  })

  it('a chunked GET or DELETE body reaches the engine as one request with its body', async () => {
    actor = { role: 'developer', label: 'key:abc' }
    const socket = controlSocketPath(path.join(dir, 'engine'), 'bodies')
    const got: string[] = []
    const recording = createServer((req, res) => {
      const parts: Buffer[] = []
      req.on('data', (part: Buffer) => parts.push(part))
      req.on('end', () => {
        got.push(
          `${req.method} ${req.url} ${req.headers['transfer-encoding']} ${Buffer.concat(parts).toString()}`,
        )
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
      })
    })
    await new Promise<void>((resolve) => recording.listen(socket, resolve))
    // A body that reads like a request must stay a body.
    const smuggled = 'GET /v1/shutdown HTTP/1.1\r\nHost: x\r\n\r\n'
    const send = (
      method: string,
      route: string,
      parts: string[],
    ): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(`${base}${PREFIX}${route}`, {
          method,
          headers: { 'Transfer-Encoding': 'chunked' },
        })
        req.on('response', (answer) => {
          answer.resume()
          answer.on('end', () => resolve(answer.statusCode ?? 0))
        })
        req.on('error', reject)
        for (const part of parts) req.write(part)
        req.end()
      })
    try {
      engine = { ...running(), paths: { front: socket } }
      assert.equal(await send('GET', '/devices', ['{"a":', smuggled]), 200)
      assert.equal(
        await send('DELETE', '/devices/mock-1', ['{"force":', 'true}']),
        200,
      )
      // A second round on the kept-alive connection finds it in step.
      assert.equal(await send('GET', '/leases', ['x', 'y']), 200)
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.deepEqual(got, [
        `GET /v1/devices chunked {"a":${smuggled}`,
        'DELETE /v1/devices/mock-1 chunked {"force":true}',
        'GET /v1/leases chunked xy',
      ])
    } finally {
      recording.close()
    }
  })
})

interface Who {
  /** The headers that name the caller. */
  headers: Record<string, string>
  /** The principal's subject the engine should see. */
  sub: string
  csrf?: string
}

/** The first chunk of a streamed body, then the client leaves. */
async function firstChunk(response: Response): Promise<string> {
  const reader = response.body!.getReader()
  const { value } = await reader.read()
  await reader.cancel()
  return Buffer.from(value!).toString()
}

describe('/api/v2/test-devices on master and host', function () {
  this.timeout(120_000)
  let c: Cluster
  let host: RunningNode
  let dir: string
  const keys = new Map<string, { token: string; id: string }>()
  let developerAccount: number
  const url = (node: RunningNode): string =>
    node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const masterHome = (): string => path.join(dir, 'master-daemon')
  const hostHome = (): string => path.join(dir, 'h1-daemon')

  before(async () => {
    dir = root()
    const binary = fakeEngineBinary(path.join(dir, 'bin'))
    c = await cluster(dir, { engine: { binary } })
    const master = c.master.master!
    await master.settings.set(localOperator, 'host', {
      origin: 'https://builds.example.test',
    })
    host = await c.startHost('h1')
    for (const [name, role, projects, permissions] of [
      ['tester', 'tester', []],
      ['developer', 'developer', []],
      ['scoped', 'developer', ['fixture']],
      ['readonly', 'developer', [], ['testDevices.read']],
      ['admin', 'admin', []],
    ] as Array<[string, Role, string[], Permission[]?]>) {
      const made = master.keys.create(localOperator, {
        name,
        role,
        projects,
        ...(permissions == null ? {} : { permissions }),
      })
      keys.set(name, { token: made.token, id: made.id })
    }
    developerAccount = (
      await master.people.create(localOperator, {
        name: 'Devon',
        role: 'developer',
        emails: ['devon@example.test'],
      })
    ).id
    await c.until(
      () =>
        host
          .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(developerAccount) != null &&
        [...keys.values()].every(
          ({ id }) =>
            host
              .host!.cache.db.prepare('SELECT 1 FROM host_keys WHERE id=?')
              .get(id) != null,
        ),
      10000,
      'the keys and the account on the host',
    )
    for (const node of [c.master, host])
      await until(() => node.engine?.status().state === 'running')
  })
  after(async () => {
    await c?.close()
  })

  const bearer = (name: string): Who => ({
    headers: { authorization: `Bearer ${keys.get(name)!.token}` },
    sub: `key:${keys.get(name)!.id}`,
  })
  const masterSession = (): Who => {
    const { token, session } = c.master.master!.auth.start(
      developerAccount,
      '127.0.0.1',
    )
    return {
      headers: { cookie: `__Host-mason-master=${token}` },
      sub: `account:${developerAccount}`,
      csrf: session.csrf,
    }
  }
  const hostSession = (): Who => {
    const { token, session } =
      host.host!.accounts.startSession(developerAccount)
    return {
      headers: { cookie: `__Host-mason-session=${token}` },
      sub: `account:${developerAccount}`,
      csrf: session.csrf,
    }
  }
  const send = async (
    node: RunningNode,
    method: string,
    route: string,
    headers: Record<string, string> = {},
    body?: string | Buffer,
  ): Promise<Response> =>
    await fetch(url(node) + PREFIX + route, {
      method,
      headers,
      dispatcher: insecure,
      ...(body == null ? {} : { body }),
    })
  const last = (home: string): FakeEngineRequest =>
    fakeEngineRequests(home).at(-1)!
  /** Checks the recorded principal against the engine's key, as the engine does. */
  const principalOf = (
    node: RunningNode,
    seen: FakeEngineRequest,
  ): Principal => {
    const principal = seen.principal as unknown as Principal
    assert(principal != null, `refused: ${seen.refused}`)
    assert.equal(
      signPrincipal(node.engine!.principalKey()!, principal),
      seen.headers['x-mason-principal'],
    )
    assert.equal(principal.exp - principal.iat, 60)
    assert.equal(principal.node, node.engine!.name)
    return principal
  }

  /** The answer to a forward session's upgrade: its status and body. */
  const upgradeSession = async (
    node: RunningNode,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> => {
    const ws = new WebSocket(
      `${url(node).replace(/^http/, 'ws')}${PREFIX}/forwards/session`,
      { headers, rejectUnauthorized: false },
    )
    return await new Promise((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => reject(new Error('The upgrade was accepted')))
      ws.on('unexpected-response', (_req, res) => {
        let body = ''
        res.on('data', (chunk: Buffer) => (body += chunk.toString()))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
    })
  }

  it('a master serves the forward session from its own engine; a host refuses the path', async () => {
    const none = await upgradeSession(c.master)
    assert.equal(none.status, 401)
    assert.match(none.body, /A forward session needs an API key/)
    // The fake engine takes no upgrade: what counts is that it was asked,
    // as the key's caller.
    const who = bearer('developer')
    const refused = await upgradeSession(c.master, who.headers)
    assert.notEqual(refused.status, 401)
    const seen = last(masterHome())
    assert.equal(seen.url, '/v1/forwards/session')
    assert.equal(principalOf(c.master, seen).sub, who.sub)
    const before = fakeEngineRequests(hostHome()).length
    assert.equal((await upgradeSession(host, who.headers)).status, 404)
    assert.equal(fakeEngineRequests(hostHome()).length, before)
  })

  it('a forward session ends as soon as its key is revoked on the master', async () => {
    const { token, id } = c.master.master!.keys.create(localOperator, {
      name: 'broker',
      role: 'developer',
      projects: [],
    })
    acceptFakeSessions(masterHome(), true)
    try {
      const ws = new WebSocket(
        `${url(c.master).replace(/^http/, 'ws')}${PREFIX}/forwards/session`,
        {
          headers: { authorization: `Bearer ${token}` },
          rejectUnauthorized: false,
        },
      )
      ws.on('error', () => undefined)
      await until(() => ws.readyState === WebSocket.OPEN, 5000, 'the session')
      const revoked = await fetch(`${url(c.master)}/api/v2/keys/${id}`, {
        method: 'DELETE',
        headers: bearer('admin').headers,
        dispatcher: insecure,
      })
      assert.equal(revoked.ok, true, String(revoked.status))
      // The check on a timer comes every 25 s: the change itself ends it.
      await until(
        () => ws.readyState === WebSocket.CLOSED,
        5000,
        'the session to end',
      )
    } finally {
      acceptFakeSessions(masterHome(), false)
    }
  })

  for (const role of ['master', 'host'] as const) {
    const node = (): RunningNode => (role === 'master' ? c.master : host)
    const home = (): string => (role === 'master' ? masterHome() : hostHome())
    const session = (): Who =>
      role === 'master' ? masterSession() : hostSession()

    it(`${role}: maps the path and query, keeps the device headers and the CLI's version, and drops credentials and Mason's other headers`, async () => {
      const before = fakeEngineRequests(home()).length
      const who = bearer('developer')
      const reply = await send(node(), 'GET', '/devices?platform=ios', {
        ...who.headers,
        cookie: 'other=1',
        'x-mason-principal': 'v1.forged.forged',
        [CLI_VERSION_HEADER]: version,
        'x-mason-csrf': 'proof',
        'X-Maestro-Lease': 'lease-1',
        'X-Maestro-Api-Version': '1',
        'X-Maestro-Client-Machine': 'laptop',
      })
      assert.equal(reply.status, 200)
      assert.deepEqual(
        (
          (await reply.json()) as { devices: Array<{ id: string }> }
        ).devices.map((d) => d.id),
        ['mock-1', 'mock-2'],
      )
      const seen = fakeEngineRequests(home())
      assert.equal(seen.length, before + 1)
      const request = seen.at(-1)!
      assert.equal(request.url, '/v1/devices?platform=ios')
      for (const name of ['authorization', 'cookie', 'x-mason-csrf'])
        assert.equal(request.headers[name], undefined, name)
      assert.equal(request.headers['x-mason-cli-version'], version)
      assert.notEqual(request.headers['x-mason-principal'], 'v1.forged.forged')
      assert.equal(request.headers['x-maestro-lease'], 'lease-1')
      assert.equal(request.headers['x-maestro-api-version'], '1')
      assert.equal(request.headers['x-maestro-client-machine'], 'laptop')
      const principal = principalOf(node(), request)
      assert.equal(principal.sub, who.sub)
      assert.equal(principal.role, 'developer')
    })

    it(`${role}: a key, a session (with its proof on a POST), nothing → 401`, async () => {
      const none = await send(node(), 'GET', '/devices')
      assert.equal(none.status, 401)
      assert.deepEqual(await none.json(), {
        error: 'Sign in or use an API key',
      })
      const who = session()
      const read = await send(node(), 'GET', '/devices', who.headers)
      assert.equal(read.status, 200)
      assert.equal(principalOf(node(), last(home())).sub, who.sub)
      const before = fakeEngineRequests(home()).length
      const unproven = await send(
        node(),
        'POST',
        '/leases',
        {
          ...who.headers,
          origin: url(node()),
          'content-type': 'application/json',
        },
        '{"device":"mock-1"}',
      )
      assert.equal(unproven.status, 403)
      const foreign = await send(
        node(),
        'POST',
        '/leases',
        {
          ...who.headers,
          origin: 'https://elsewhere.example.test',
          'x-mason-csrf': who.csrf!,
        },
        '{}',
      )
      assert.equal(foreign.status, 403)
      // A proof of the right length in characters but not in bytes is
      // wrong, not an error.
      const wide = await send(
        node(),
        'POST',
        '/leases',
        {
          ...who.headers,
          origin: url(node()),
          'x-mason-csrf': 'é' + who.csrf!.slice(1),
        },
        '{}',
      )
      assert.equal(wide.status, 403)
      assert.deepEqual(await wide.json(), { error: 'Invalid request proof' })
      assert.equal(fakeEngineRequests(home()).length, before)
      const proven = await send(
        node(),
        'POST',
        '/leases',
        {
          ...who.headers,
          origin: url(node()),
          'x-mason-csrf': who.csrf!,
          'content-type': 'application/json',
        },
        '{"device":"mock-1"}',
      )
      assert.equal(proven.status, 200)
      assert.deepEqual(await proven.json(), {
        id: 'lease-1',
        holder: who.sub,
      })
    })

    it(`${role}: the testDevices.* gate lets a tester list, and a developer (scoped or not) use devices`, async () => {
      const tester = bearer('tester')
      for (const route of [
        '/devices',
        '/leases',
        '/leases/lease-1',
        '/status',
      ]) {
        const reply = await send(node(), 'GET', route, tester.headers)
        assert.equal(reply.status, 200, route)
        const principal = principalOf(node(), last(home()))
        assert.equal(principal.role, 'tester')
        assert.equal(principal.sub, tester.sub)
      }
      const before = fakeEngineRequests(home()).length
      for (const [method, route] of [
        ['GET', '/devices/mock-1/screenshot'],
        ['POST', '/leases'],
        ['DELETE', '/leases/lease-1'],
      ] as const) {
        const reply = await send(node(), method, route, tester.headers)
        assert.equal(reply.status, 403, `${method} ${route}`)
        assert.deepEqual(await reply.json(), { error: NEEDS_LEASE })
        const listed = await send(
          node(),
          method,
          route,
          bearer('readonly').headers,
        )
        assert.equal(listed.status, 403, `readonly ${method} ${route}`)
        assert.deepEqual(await listed.json(), { error: LIST_LACKS_LEASE })
      }
      assert.equal(fakeEngineRequests(home()).length, before)
      // The listed key's reads carry its list's permissions only.
      const listed = await send(
        node(),
        'GET',
        '/devices',
        bearer('readonly').headers,
      )
      assert.equal(listed.status, 200)
      assert.deepEqual(principalOf(node(), last(home())).perms, [
        'testDevices.read',
      ])
      for (const name of ['developer', 'scoped']) {
        const reply = await send(
          node(),
          'POST',
          '/leases',
          {
            ...bearer(name).headers,
            'content-type': 'application/json',
          },
          '{"device":"mock-1","holder":"ci run 42","attach":{"platform":"mock"}}',
        )
        assert.equal(reply.status, 200, name)
        // The principal holds it; the client's holder text is its label.
        assert.deepEqual(await reply.json(), {
          id: 'lease-1',
          holder: bearer(name).sub,
          label: 'ci run 42',
        })
        const seen = last(home())
        assert.equal(seen.method, 'POST')
        assert.equal(seen.url, '/v1/leases')
        const principal = principalOf(node(), seen)
        assert.equal(principal.sub, bearer(name).sub)
        assert.deepEqual(principal.perms, [
          'testDevices.read',
          'testDevices.lease',
          'testDevices.cloud',
        ])
      }
    })

    it(`${role}: refused paths are 404 and never reach the engine`, async () => {
      const before = fakeEngineRequests(home()).length
      for (const route of [
        '/shutdown',
        '/config',
        '/config/devices/x',
        '/hub/link',
        '/hub/cluster',
        '/viewer',
        '/logs/limit',
      ]) {
        for (const method of ['GET', 'POST', 'PUT']) {
          const reply = await send(
            node(),
            method,
            route,
            bearer('developer').headers,
          )
          assert.equal(reply.status, 404, `${method} ${route}`)
          assert.deepEqual(await reply.json(), { error: 'Not found' })
        }
      }
      // Device Farm's admin routes, even for an administrator.
      for (const [method, route] of [
        ['GET', '/cloud/devicefarm'],
        ['PUT', '/cloud/devicefarm'],
        ['GET', '/cloud'],
        ['PUT', '/cloud/devicefarm/budget'],
      ] as const) {
        const reply = await send(node(), method, route, bearer('admin').headers)
        assert.equal(reply.status, 404, `${method} ${route}`)
        assert.deepEqual(await reply.json(), { error: 'Not found' })
      }
      assert.equal(fakeEngineRequests(home()).length, before)
    })

    it(`${role}: a 5 MB PUT streams through unchanged; events and the stream arrive before the engine ends them`, async () => {
      const body = randomBytes(5 * 1024 * 1024)
      const put = await send(
        node(),
        'PUT',
        '/blobs/x',
        bearer('developer').headers,
        body,
      )
      assert.equal(put.status, 200)
      const sha256 = createHash('sha256').update(body).digest('hex')
      assert.deepEqual(await put.json(), { bytes: body.length, sha256 })
      assert.equal(last(home()).sha256, sha256)
      for (const [route, type, first] of [
        ['/events', 'text/event-stream', 'event: hello'],
        ['/devices/mock-1/stream', 'video/mp4', 'fake-mp4-chunk'],
      ] as const) {
        const reply = await send(node(), 'GET', route, {
          ...bearer('developer').headers,
          'X-Maestro-Lease': 'lease-1',
        })
        assert.equal(reply.status, 200)
        assert.equal(reply.headers.get('content-type'), type)
        // The engine never ends these: the first chunk came through unbuffered.
        assert.match(await firstChunk(reply), new RegExp(first))
        // The client left; the engine's request ends with it.
        await until(
          () =>
            fakeEngineRequests(home()).some(
              (seen) => seen.url === `/v1${route}` && seen.closedEarly === true,
            ),
          5000,
          `${route} closed on the engine`,
        )
      }
    })

    it(`${role}: an old mason CLI gets 426 before the engine`, async () => {
      const before = fakeEngineRequests(home()).length
      const [major] = version.split('.').map(Number) as [number]
      const reply = await send(node(), 'GET', '/devices', {
        ...bearer('developer').headers,
        [CLI_VERSION_HEADER]: `${major - 1}.0.0`,
      })
      assert.equal(reply.status, 426)
      assert.equal(fakeEngineRequests(home()).length, before)
      const served = await send(node(), 'GET', '/devices', {
        ...bearer('developer').headers,
        [CLI_VERSION_HEADER]: `${major}.0.0`,
      })
      assert.equal(served.status, 200)
      assert.equal(fakeEngineRequests(home()).length, before + 1)
      // The engine reads the version the node judged.
      assert.equal(last(home()).headers['x-mason-cli-version'], `${major}.0.0`)
    })
  }

  it('host: answers from its own engine, never forwarding to the master; 503 while it waits', async () => {
    const runtime = host.host!
    const masterBefore = fakeEngineRequests(masterHome()).length
    const link = runtime.options.link
    // With no master to forward to, the host still answers from its engine.
    runtime.options.link = (): undefined => undefined
    try {
      const reply = await send(
        host,
        'GET',
        '/devices',
        bearer('developer').headers,
      )
      assert.equal(reply.status, 200)
      // The forwarded routes would answer 503 now.
      const forwarded = await fetch(url(host) + '/api/v2/projects', {
        headers: bearer('developer').headers,
        dispatcher: insecure,
      })
      assert.equal(forwarded.status, 503)
    } finally {
      runtime.options.link = link
    }
    assert.equal(fakeEngineRequests(masterHome()).length, masterBefore)
    const hostBefore = fakeEngineRequests(hostHome()).length
    const saved = runtime.cache.host.bind(runtime.cache)
    runtime.cache.host = (): undefined => undefined
    try {
      const waiting = await send(
        host,
        'GET',
        '/devices',
        bearer('developer').headers,
      )
      assert.equal(waiting.status, 503)
      assert.deepEqual(await waiting.json(), {
        error: 'This Mason host is waiting for its master',
      })
    } finally {
      runtime.cache.host = saved
    }
    assert.equal(fakeEngineRequests(hostHome()).length, hostBefore)
  })

  it('the fake engine lists, grants, ends and announces the front leases a test sets, and answers as before without them', async () => {
    const home = masterHome()
    const who = bearer('developer')
    const node = c.master
    const ask = async (
      method: string,
      route: string,
      body?: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ): Promise<{ status: number; json: any }> => {
      const reply = await send(
        node,
        method,
        route,
        { ...who.headers, 'content-type': 'application/json' },
        body,
      )
      return { status: reply.status, json: await reply.json() }
    }
    const other = {
      id: 'L-1',
      device: 'a@n',
      holder: 'key:9',
      expiresAt: '2030-01-01T00:00:00.000Z',
    }
    const events = new AbortController()
    try {
      // Nothing set: the answers every other suite relies on.
      assert.equal((await ask('GET', '/leases')).json.leases, undefined)
      const plain = await ask('POST', '/leases', '{"device":"mock-1"}')
      assert.deepEqual(plain.json, { id: 'lease-1', holder: who.sub })

      setFakeFrontListing(home, [
        { id: 'a@n', platform: 'mock', lease: { holder: 'key:9' } },
        { id: 'b@n', platform: 'mock' },
      ])
      setFakeFrontLeases(home, [other])
      assert.deepEqual((await ask('GET', '/leases')).json, { leases: [other] })
      const granted = await ask(
        'POST',
        '/leases',
        '{"device":"b@n","ttlSec":60,"holder":"ci run 42"}',
      )
      const lease = granted.json.lease
      assert.equal(lease.device, 'b@n')
      assert.equal(lease.holder, who.sub)
      assert.equal(lease.label, 'ci run 42')
      assert.equal(
        Date.parse(lease.expiresAt) - Date.parse(lease.startsAt),
        60_000,
      )
      assert.deepEqual((await ask('GET', '/leases')).json.leases, [
        other,
        lease,
      ])
      const listed = async (): Promise<unknown[]> =>
        (await ask('GET', '/devices')).json.devices.map(
          (device: { lease?: { holder: string } }) => device.lease?.holder,
        )
      assert.deepEqual(await listed(), ['key:9', who.sub])
      const ended = await ask('DELETE', `/leases/${lease.id}`)
      assert.deepEqual(ended.json, { ok: true, lease })
      assert.deepEqual(await listed(), ['key:9', undefined])
      assert.equal((await ask('DELETE', `/leases/${lease.id}`)).status, 404)

      // An event reaches the streams open when it is sent, after their hello.
      sendFakeFrontEvent(home, { type: 'lease.granted', device: 'early@n' })
      const stream = await fetch(`${node.web!.url}${PREFIX}/events`, {
        dispatcher: insecure,
        headers: who.headers,
        signal: events.signal,
      })
      const reader = stream.body!.getReader()
      const decoder = new TextDecoder()
      let text = decoder.decode((await reader.read()).value)
      sendFakeFrontEvent(home, { type: 'lease.released', device: 'a@n' })
      while (!text.includes('released'))
        text += decoder.decode((await reader.read()).value)
      assert.equal(
        text,
        'event: hello\ndata: {}\n\nevent: lease.released\ndata: {"type":"lease.released","device":"a@n"}\n\n',
      )
    } finally {
      events.abort()
      setFakeFrontLeases(home, undefined)
      setFakeFrontListing(home, undefined)
    }
    assert.equal(
      (await ask('POST', '/leases', '{"device":"mock-1"}')).json.id,
      'lease-1',
    )
  })

  it('the engine answers 401 to a header it cannot verify', async () => {
    const front = c.master.engine!.paths.front
    const ask = async (header?: string): Promise<IncomingMessage> =>
      await new Promise((resolve, reject) => {
        const req = httpRequest({
          socketPath: front,
          path: '/v1/devices',
          headers: header == null ? {} : { 'x-mason-principal': header },
        })
        req.on('response', (res) => {
          res.resume()
          resolve(res)
        })
        req.on('error', reject)
        req.end()
      })
    const key = c.master.engine!.principalKey()!
    const now = Math.floor(Date.now() / 1000)
    const good: Principal = {
      sub: 'key:1',
      role: 'developer',
      perms: [],
      node: c.master.engine!.name,
      iat: now,
      exp: now + 60,
    }
    assert.equal((await ask(signPrincipal(key, good))).statusCode, 200)
    for (const header of [
      undefined,
      signPrincipal(randomBytes(32), good),
      signPrincipal(key, { ...good, iat: now - 120, exp: now - 60 }),
      signPrincipal(key, { ...good, node: 'other' }),
      // A payload with no perms: masond always sends them.
      signPrincipal(key, {
        ...good,
        perms: undefined as unknown as Principal['perms'],
      }),
    ])
      assert.equal((await ask(header)).statusCode, 401)
    const refused = fakeEngineRequests(masterHome())
      .slice(-5)
      .map((seen) => seen.refused)
    assert.deepEqual(refused, [
      'want v1.<payload>.<mac>',
      'the signature does not match',
      'expired',
      'another node',
      'principal has no perms',
    ])
  })
})

/** A lease try's scripted answer: an answer, a body cut short, or a connection dropped before any answer. */
type Scripted =
  | { status: number; body: unknown; delayMs?: number }
  | 'cut'
  | 'drop'
  | 'hold'

/** Each `POST /v1/leases` a scripted front held open, set once its caller left. */
const heldClosed: boolean[] = []

/**
 * A front socket whose `POST /v1/leases` answers come from a queue (an
 * empty queue misses); every other request answers 200.
 */
async function scriptedFront(dir: string): Promise<{
  socket: string
  queue: Scripted[]
  seen: Array<{
    method: string
    url: string
    id?: string
    cli?: string
    body: string
  }>
  /** The holder session each request's principal was signed with. */
  hids: Array<string | undefined>
  server: Server
}> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const socket = controlSocketPath(dir, 'front')
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const queue: Scripted[] = []
  const seen: Array<{
    method: string
    url: string
    id?: string
    cli?: string
    body: string
  }> = []
  const hids: Array<string | undefined> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const id = req.headers['x-maestro-request-id']
      const cli = req.headers['x-mason-cli-version']
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        ...(typeof id === 'string' ? { id } : {}),
        ...(typeof cli === 'string' ? { cli } : {}),
        body: Buffer.concat(chunks).toString('utf8'),
      })
      const header = String(req.headers['x-mason-principal'])
      hids.push(
        (
          JSON.parse(
            Buffer.from(header.split('.')[1]!, 'base64url').toString(),
          ) as Principal
        ).hid,
      )
      if (req.method !== 'POST' || req.url !== '/v1/leases') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      const next = queue.shift() ?? {
        status: 404,
        body: {
          ok: false,
          error: { code: 'DEVICE_NOT_FOUND', message: 'no device matches' },
        },
      }
      if (next === 'drop') {
        req.socket.destroy()
        return
      }
      if (next === 'hold') {
        const index = heldClosed.push(false) - 1
        res.on('close', () => (heldClosed[index] = true))
        return
      }
      if (next === 'cut') {
        res.writeHead(200, { 'Content-Length': '100' })
        res.write('{"ok":')
        setTimeout(() => req.socket.destroy(), 20)
        return
      }
      const body =
        typeof next.body === 'string' ? next.body : JSON.stringify(next.body)
      const code = (next.body as { error?: { code?: string } } | null)?.error
        ?.code
      const answer = (): void => {
        res.writeHead(next.status, {
          'Content-Type': 'application/json',
          ...(typeof code === 'string' ? { 'X-Maestro-Error-Code': code } : {}),
        })
        res.end(body)
      }
      if (next.delayMs == null) answer()
      else setTimeout(answer, next.delayMs)
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return { socket, queue, seen, hids, server }
}

const envelope = (
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Scripted => ({
  status,
  body: {
    ok: false,
    error: { code, message, ...(details == null ? {} : { details }) },
  },
})
const MISS = envelope(404, 'DEVICE_NOT_FOUND', 'no device matches')
const GRANT: Scripted = {
  status: 200,
  body: {
    ok: true,
    lease: { id: 'lease-1', device: 'browser-generic-1@web-1' },
  },
}

describe('/api/v2/test-devices: the master’s lease hook', function () {
  this.timeout(30_000)
  let dir: string
  let front: Awaited<ReturnType<typeof scriptedFront>>
  let server: Server
  let base: string
  let actor: Actor | undefined
  let state: EngineStatus['state'] = 'running'
  let clock: FakeClock
  let pools: BrowserPools
  /** The sessions the master has ended: `<caller> <id>`. */
  const endedHolders = new Set<string>()
  const key = randomBytes(32)
  const engine: TestDevicesEngine = {
    name: 'unit',
    get paths() {
      return { front: front.socket }
    },
    status: (): EngineStatus => ({ state, restarts: 0 }),
    principalKey: (): Buffer | undefined =>
      state === 'running' ? key : undefined,
  }
  const WEB = {
    name: 'web',
    type: 'browsers',
    provider: 'proxmox',
    account: 'host:pve',
    region: '',
    size: '2x2',
    image: '105',
    labels: [],
    maxNodes: 2,
    slots: 1,
    ttlMinutes: 10,
    maxHoursPerNode: 4,
    browsers: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
  } as unknown as PoolSetting

  before(async () => {
    dir = root()
    front = await scriptedFront(path.join(dir, 'engine'))
    clock = new FakeClock()
    pools = new BrowserPools({
      pools: {
        pools: (): PoolSetting[] => [WEB],
        browserNodes: (): string[] => [],
        liveBrowserNodes: (): [] => [],
        browserDemand: (): BrowserDemandAnswers => ({
          generic: {
            pool: 'web',
            reason: 'Waiting for a web machine to start',
          },
        }),
        pruneProbes: (): void => {},
        ruledOut: (): undefined => undefined,
        ownerOf: (): undefined => undefined,
        pool: (): undefined => undefined,
        endOf: (): undefined => undefined,
        keepMade: (): void => {},
        countsFor: (): undefined => undefined,
        keepsBrowsers: (): boolean => false,
      },
      registry: {
        get: (): undefined => undefined,
        link: (): undefined => undefined,
      },
      nodeDevices: {
        schedulePush: (): void => {},
        pushApplied: async (): Promise<boolean> => await Promise.resolve(true),
      },
      now: (): number => 1_764_540_000_000 + clock.now(),
      log: (): void => {},
      clock,
    })
    // No read of the mesh ever lands: the view is stale, so each tick
    // tries the head waiter.
    pools.attach({
      status: (): { state: string } => ({ state: 'starting' }),
      admin: async (): Promise<never> => await new Promise<never>(() => {}),
      meshEvents: (): (() => void) => () => {},
    })
    const app = express()
    app.use(
      testDevicesRoutes({
        engine: () => engine,
        authenticate: (_req, res, next) => {
          if (actor != null) res.locals.actor = actor
          next()
        },
        now: () => 1_764_540_000_000,
        leases: pools.hook(),
        holderEnded: (who, id) => endedHolders.has(`${who.label} ${id}`),
      }),
    )
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(() => {
    for (const waiter of [...pools.waiters()]) pools.dropWaiter(waiter)
    front.queue.length = 0
    front.seen.length = 0
    state = 'running'
  })
  after(() => {
    pools.stop()
    server?.close()
    front?.server.close()
  })

  const post = async (
    body: string,
    id?: string,
    route = 'leases',
    signal?: AbortSignal,
  ): Promise<Response> =>
    await fetch(`${base}${PREFIX}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(id == null ? {} : { 'x-maestro-request-id': id }),
      },
      body,
      ...(signal == null ? {} : { signal }),
    })

  /** A 5 s tick, and the tries it makes. */
  const tick = async (tries: number): Promise<void> => {
    clock.advance(5000)
    await until(() => front.seen.length >= tries, 5000, `${tries} tries`)
  }
  const waiting = async (n = 1): Promise<void> => {
    await until(() => pools.waiters().length === n, 5000, `${n} waiters`)
  }

  it('reads a browser selector’s set: features or platform web, no other platform, no name, hub, location, provider or boot', () => {
    assert.equal(browserSelectorSet({ platform: 'web' }), 'generic')
    assert.equal(browserSelectorSet({ features: ['gpu'] }), 'gpu')
    assert.equal(
      browserSelectorSet({
        platform: 'web',
        kind: 'browser',
        features: ['hevc'],
      }),
      'hevc',
    )
    assert.equal(
      browserSelectorSet({ features: ['videoDecode', 'gpu'] }),
      'videoDecode',
    )
    // A field the engine reads as absent (false, '') does not count.
    assert.equal(
      browserSelectorSet({ platform: 'web', boot: false }),
      'generic',
    )
    assert.equal(
      browserSelectorSet({
        features: ['gpu'],
        platform: '',
        kind: '',
        name: '',
        hub: '',
        osVersion: '',
        location: '',
        provider: '',
      }),
      'gpu',
    )
    for (const select of [
      null,
      [],
      'web',
      {},
      { features: [] },
      { platform: 'ios' },
      { platform: 'ios', features: ['gpu'] },
      { platform: 'web', kind: 'phone' },
      { features: ['teleport'] },
      { features: [1] },
      ...[
        'name',
        'osVersion',
        'osVersionMin',
        'osVersionMax',
        'hub',
        'location',
        'provider',
        'boot',
      ].map((field) => ({ platform: 'web', [field]: 'x' })),
      { platform: 'web', boot: true },
      { features: ['gpu'], platform: 'ios' },
    ])
      assert.equal(
        browserSelectorSet(select),
        undefined,
        JSON.stringify(select),
      )
  })

  it('a buffered lease carries the holder session on every try, a waiter’s later ones included', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const id = 'hs_0123456789abcdefghijklmnop'
    front.hids.length = 0
    const send = async (body: string): Promise<Response> =>
      await fetch(`${base}${PREFIX}/leases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Mason-Holder': id },
        body,
      })
    assert.equal((await send('{"device":"d"}')).status, 404)
    const waited = send('{"select":{"platform":"web","waitSec":60}}')
    await waiting()
    front.queue.push({
      status: 200,
      body: { ok: true, lease: { id: 'l1' } },
    })
    await tick(3)
    assert.equal((await waited).status, 200)
    assert.deepEqual(front.hids, [id, id, id])
  })

  it('a lease under a holder session that has ended is 410 HOLDER_ENDED, a waiting one at its next try', async () => {
    actor = { role: 'developer', label: 'key:e' }
    const id = 'hs_abcdefghijklmnop0123456789'
    const send = async (
      body?: string,
      route = 'leases',
      method = 'POST',
      holder: string | undefined = id,
    ): Promise<Response> =>
      await fetch(`${base}${PREFIX}/${route}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(holder === '' ? {} : { 'X-Mason-Holder': holder }),
        },
        ...(body == null ? {} : { body }),
      })
    const refused = async (reply: Response): Promise<void> => {
      assert.equal(reply.status, 410)
      assert.equal(reply.headers.get('x-maestro-error-code'), 'HOLDER_ENDED')
      assert.deepEqual(await reply.json(), {
        ok: false,
        error: {
          code: 'HOLDER_ENDED',
          message: `holder session ${id} has ended, so nothing can be leased or made under it: start a new one (mason session start, or connect again when the session is a JavaScript client's own)`,
          details: { holderId: id },
        },
      })
    }
    const waited = send('{"select":{"platform":"web","waitSec":60}}')
    await waiting()
    const tried = front.seen.length
    endedHolders.add(`key:e ${id}`)
    try {
      clock.advance(5000)
      await refused(await waited)
      assert.equal(pools.waiters().length, 0)
      for (const body of [
        '{"device":"d"}',
        '{"select":{"platform":"web"}}',
        'not json',
      ])
        await refused(await send(body))
      assert.equal(front.seen.length, tried)
      // What it holds is still its own; a reservation belongs to no session.
      for (const [route, method, body] of [
        ['leases', 'GET'],
        ['leases/l1', 'DELETE'],
        ['leases/l1/renew', 'POST', '{}'],
        ['reservations', 'POST', '{"device":"d"}'],
      ] as const)
        assert.notEqual((await send(body, route, method)).status, 410, route)
      // No session, another one, and another caller are not refused.
      for (const [holder, label] of [
        ['', 'key:e'],
        ['hs_zzzzzzzzzzzzzzzzzzzzzzzzzz', 'key:e'],
        [id, 'key:f'],
      ] as const) {
        actor = { role: 'developer', label }
        const reply = await send('{"device":"d"}', 'leases', 'POST', holder)
        assert.notEqual(reply.status, 410, `${label} ${holder}`)
      }
    } finally {
      endedHolders.clear()
    }
  })

  it('forwards every other lease once and byte for byte, but for a waitSec it strips; reservations and a body over 1 MB stream through', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const asIs = [
      '{ "device": "browser-generic-1@web-1", "ttlSec": 60 }',
      '{"select":{"platform":"android","location":"cloud"}}',
      '{"select":{"platform":"ios","name":"no-such-device"}}',
      'not json',
      '{"holder":"x"}',
      '{"select":"web"}',
    ]
    for (const body of asIs) {
      const reply = await post(body, 'keep-me')
      assert.equal(reply.status, 404, body)
      assert.equal(front.seen.at(-1)!.body, body)
      assert.equal(front.seen.at(-1)!.id, 'keep-me')
    }
    assert.equal(front.seen.length, asIs.length)
    // waitSec is stripped, and the rest kept.
    await post('{"select":{"platform":"ios","waitSec":30},"holder":"h"}')
    assert.deepEqual(JSON.parse(front.seen.at(-1)!.body), {
      select: { platform: 'ios' },
      holder: 'h',
    })
    await post('{"device":"d","select":{"platform":"web","waitSec":0}}')
    assert.deepEqual(JSON.parse(front.seen.at(-1)!.body), {
      device: 'd',
      select: { platform: 'web' },
    })
    const reserve = '{"select":{"platform":"web","waitSec":5}}'
    assert.equal((await post(reserve, undefined, 'reservations')).status, 200)
    assert.deepEqual(front.seen.at(-1), {
      method: 'POST',
      url: '/v1/reservations',
      body: reserve,
    })
    const big = JSON.stringify({
      select: { platform: 'web', waitSec: 5 },
      description: 'x'.repeat(1024 * 1024 + 10),
    })
    assert.equal((await post(big)).status, 404)
    assert.equal(front.seen.at(-1)!.body, big)
    assert.equal(pools.waiters().length, 0)
    // A dropped forward of a lease that does not wait is 502, as before.
    front.queue.push('drop')
    const dropped = await post('{"device":"d"}')
    assert.equal(dropped.status, 502)
    assert.deepEqual(await dropped.json(), {
      error: 'The device engine did not answer',
    })
  })

  it('streams every other lease with no time limit, and a client that leaves ends the engine’s request', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const saved = forwardTimeout.ms
    forwardTimeout.ms = 50
    try {
      // A cloud lease the engine answers after the browser tries' timeout.
      const cloud = '{"select":{"platform":"android","location":"cloud"}}'
      front.queue.push({
        status: 200,
        body: { ok: true, lease: { id: 'l1' } },
        delayMs: 200,
      })
      const slow = await post(cloud)
      assert.equal(slow.status, 200)
      assert.deepEqual(await slow.json(), { ok: true, lease: { id: 'l1' } })
      assert.equal(front.seen.at(-1)!.body, cloud)
      // A client that leaves a lease the engine holds open ends it there.
      front.queue.push('hold')
      const before = heldClosed.length
      const leaving = new AbortController()
      const left = post(
        '{"select":{"platform":"ios","boot":true,"waitSec":30}}',
        undefined,
        'leases',
        leaving.signal,
      ).catch(() => undefined)
      await until(() => heldClosed.length > before, 5000, 'the engine request')
      assert.deepEqual(JSON.parse(front.seen.at(-1)!.body), {
        select: { platform: 'ios', boot: true },
      })
      leaving.abort()
      await left
      await until(
        () => heldClosed[before] === true,
        5000,
        'the engine side to close',
      )
    } finally {
      forwardTimeout.ms = saved
    }
  })

  it('a browser lease whose client leaves during its first try ends the engine’s request, and leaves no wait', async () => {
    actor = { role: 'developer', label: 'key:d' }
    front.queue.push('hold')
    const before = heldClosed.length
    const leaving = new AbortController()
    const left = post(
      '{"select":{"platform":"web"}}',
      'gone',
      'leases',
      leaving.signal,
    ).catch(() => undefined)
    await until(() => heldClosed.length > before, 5000, 'the engine request')
    assert.equal(front.seen.at(-1)!.id, 'gone.1')
    leaving.abort()
    await left
    await until(
      () => heldClosed[before] === true,
      5000,
      'the engine side to close',
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(pools.waiters().length, 0)
  })

  it('a browser lease’s first try has no time limit, as a streamed lease had; a waiter’s later try is cut at the forward timeout and keeps its id', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const saved = forwardTimeout.ms
    forwardTimeout.ms = 50
    const slow: Scripted = {
      status: 200,
      body: (GRANT as { body: unknown }).body,
      delayMs: 200,
    }
    try {
      // An attach lease the engine answers after the forward timeout
      // (waitSec 0: a cut try would come back at once as the proxy's 502).
      front.queue.push(slow)
      const first = await post(
        '{"select":{"platform":"web","waitSec":0},"attach":{}}',
        'a1',
      )
      assert.equal(first.status, 200)
      assert.deepEqual(await first.json(), slow.body)
      // A waiter's try that takes as long is cut, an unknown outcome:
      // the next try keeps its id.
      front.queue.push(MISS, slow, GRANT)
      const reply = post('{"select":{"platform":"web"}}', 'a2')
      await waiting()
      await tick(3)
      await until(
        () =>
          pools.waiters()[0]?.unknown === true &&
          pools.waiters()[0]?.trying !== true,
        5000,
        'the cut try',
      )
      await tick(4)
      assert.equal((await reply).status, 200)
      assert.deepEqual(
        front.seen.map((entry) => entry.id),
        ['a1.1', 'a2.1', 'a2.2', 'a2.2'],
      )
    } finally {
      forwardTimeout.ms = saved
    }
  })

  it('a buffered lease carries the CLI’s version to the engine, and drops one that does not read', async () => {
    actor = { role: 'developer', label: 'key:d' }
    for (const [cli, seen] of [
      ['2.11.1', '2.11.1'],
      ['banana', undefined],
    ] as const) {
      // A browser selector goes through the hook; the other is streamed.
      for (const platform of ['web', 'ios']) {
        front.seen.length = 0
        front.queue.push(GRANT)
        const reply = await fetch(`${base}${PREFIX}/leases`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [CLI_VERSION_HEADER]: cli,
          },
          body: JSON.stringify({ select: { platform } }),
        })
        assert.equal(reply.status, 200)
        assert.equal(front.seen.length, 1)
        assert.equal(front.seen[0]!.cli, seen)
      }
    }
  })

  it('refuses a waitSec that is not a whole number from 0 to 1800 with 400 USAGE, and the engine sees nothing', async () => {
    actor = { role: 'developer', label: 'key:d' }
    for (const value of ['1801', '-1', '2.5', '"5"', 'null']) {
      const reply = await post(
        `{"select":{"platform":"web","waitSec":${value}}}`,
      )
      assert.equal(reply.status, 400, value)
      assert.equal(reply.headers.get('x-maestro-error-code'), 'USAGE')
      assert.deepEqual(await reply.json(), {
        ok: false,
        error: {
          code: 'USAGE',
          message: 'select.waitSec is a whole number of seconds from 0 to 1800',
        },
      })
    }
    assert.deepEqual(front.seen, [])
  })

  it('a miss, then an unknown outcome, then a grant: the ids are .1, .2, .2, three forwards, and the client gets the 200', async () => {
    actor = { role: 'developer', label: 'key:d' }
    front.queue.push(
      MISS,
      envelope(
        503,
        'PEER_UNAVAILABLE',
        'lease outcome at hub h is unknown; retry with the same request id',
        { hub: 'h' },
      ),
      GRANT,
    )
    const reply = post('{"select":{"platform":"web","waitSec":600}}', 'r1')
    await waiting()
    await tick(2)
    await tick(3)
    const answer = await reply
    assert.equal(answer.status, 200)
    assert.deepEqual(await answer.json(), GRANT.body)
    assert.deepEqual(
      front.seen.map((entry) => entry.id),
      ['r1.1', 'r1.2', 'r1.2'],
    )
    assert.deepEqual(JSON.parse(front.seen[0]!.body), {
      select: { platform: 'web' },
    })
    // The waits route has nothing left under it.
    const wait = await fetch(`${base}${PREFIX}/leases/waits/r1`)
    assert.equal(wait.status, 404)
  })

  it('an unknown first try waits, its next try .1 again; with waitSec 0 it is the client’s answer as is', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const unknown = envelope(
      503,
      'PEER_UNAVAILABLE',
      'hub h is unavailable; its lease outcome is pending',
      { hub: 'h' },
    )
    front.queue.push(unknown)
    const now = await post('{"select":{"platform":"web","waitSec":0}}', 'u0')
    assert.equal(now.status, 503)
    assert.deepEqual(
      await now.json(),
      typeof unknown === 'object' ? unknown.body : null,
    )
    front.queue.push(unknown, GRANT)
    const reply = post('{"select":{"platform":"web"}}', 'u1')
    await waiting()
    await tick(3)
    assert.equal((await reply).status, 200)
    assert.deepEqual(
      front.seen.map((entry) => entry.id),
      ['u0.1', 'u1.1', 'u1.1'],
    )
  })

  it('the engine not running, a 502, a body cut short and a dropped connection each keep the wait on the same id, and the try after grants it', async () => {
    actor = { role: 'developer', label: 'key:d' }
    front.queue.push(MISS)
    const reply = post('{"select":{"platform":"web"}}', 'e1')
    await waiting()
    state = 'stopped'
    clock.advance(5000)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(front.seen.length, 1, 'the engine is stopped: no forward')
    state = 'running'
    front.queue.push(
      { status: 502, body: '<html>bad gateway</html>' },
      'cut',
      'drop',
      GRANT,
    )
    await tick(2)
    await tick(3)
    await tick(4)
    await tick(5)
    assert.equal((await reply).status, 200)
    assert.deepEqual(
      front.seen.map((entry) => entry.id),
      ['e1.1', 'e1.2', 'e1.2', 'e1.2', 'e1.2'],
    )
  })

  for (const [status, code] of [
    [400, 'USAGE'],
    [503, 'BUSY'],
    [403, 'FORBIDDEN'],
  ] as const)
    it(`${code} on a retry ends the wait, to both clients of a joined wait, with no further try`, async () => {
      actor = { role: 'developer', label: 'key:d' }
      const final = envelope(status, code, `${code} from the engine`)
      front.queue.push(MISS, final)
      const first = post('{"select":{"platform":"web"}}', `f-${code}`)
      await waiting()
      const second = post('{"select":{"platform":"web"}}', `f-${code}`)
      await until(
        () => pools.waiters()[0]?.responses.size === 2,
        5000,
        'the join',
      )
      await tick(2)
      for (const reply of [await first, await second]) {
        assert.equal(reply.status, status)
        assert.deepEqual(
          await reply.json(),
          typeof final === 'object' ? final.body : null,
        )
      }
      clock.advance(5000)
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(front.seen.length, 2)
    })

  it('GET leases/waits/<id> answers the actor’s own wait, 404 for another’s, and needs testDevices.lease', async () => {
    actor = { role: 'developer', label: 'key:d' }
    const reply = post('{"select":{"platform":"web","waitSec":60}}', 'w1')
    await waiting()
    clock.advance(1500)
    const own = await fetch(`${base}${PREFIX}/leases/waits/w1`)
    assert.equal(own.status, 200)
    assert.deepEqual(await own.json(), {
      ok: true,
      wait: {
        set: 'generic',
        reason: 'Waiting for a web machine to start',
        pool: 'web',
        waitedSec: 1,
        deadline: new Date(
          1_764_540_000_000 + clock.now() - 1500 + 60_000,
        ).toISOString(),
      },
    })
    actor = { role: 'developer', label: 'key:other' }
    const other = await fetch(`${base}${PREFIX}/leases/waits/w1`)
    assert.equal(other.status, 404)
    assert.deepEqual(await other.json(), {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'No browser lease of yours waits under request id w1',
      },
    })
    actor = { role: 'tester', label: 'key:t' }
    assert.equal((await fetch(`${base}${PREFIX}/leases/waits/w1`)).status, 403)
    // Its deadline answers the client 503 BUSY with the reason.
    clock.advance(58_500)
    const answer = await reply
    assert.equal(answer.status, 503)
    assert.equal(answer.headers.get('x-maestro-error-code'), 'BUSY')
    assert.deepEqual(await answer.json(), {
      ok: false,
      error: {
        code: 'BUSY',
        message: 'Waiting for a web machine to start',
        details: { pool: 'web', set: 'generic', waitedSec: 60 },
      },
    })
  })
})
