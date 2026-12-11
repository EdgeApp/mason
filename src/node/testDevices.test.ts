import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import { localOperator, type Actor } from '../master/roles.js'
import { CLI_VERSION_HEADER } from '../shared/cliVersion.js'
import type { Permission, Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  fakeEngineBinary,
  fakeEngineRequests,
  type FakeEngineRequest,
} from '../test/fakeEngine.js'
import { version } from '../version.js'
import type { EngineStatus } from './engine.js'
import { controlSocketPath } from './control.js'
import { signPrincipal, type Principal } from './principal.js'
import type { RunningNode } from './serve.js'
import { testDevicesRoutes, type TestDevicesEngine } from './testDevices.js'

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
  server: Server
}> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // A long fixture root (macOS's temporary directory) moves it under /tmp, as for the engine.
  const socket = controlSocketPath(dir, 'front')
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const seen: string[] = []
  const principals: string[] = []
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    principals.push(String(req.headers['x-mason-principal']))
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
  return { socket, seen, principals, server }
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

  for (const role of ['master', 'host'] as const) {
    const node = (): RunningNode => (role === 'master' ? c.master : host)
    const home = (): string => (role === 'master' ? masterHome() : hostHome())
    const session = (): Who =>
      role === 'master' ? masterSession() : hostSession()

    it(`${role}: maps the path and query, keeps the device headers and drops credentials and Mason's own`, async () => {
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
      for (const name of [
        'authorization',
        'cookie',
        'x-mason-cli-version',
        'x-mason-csrf',
      ])
        assert.equal(request.headers[name], undefined, name)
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
        [CLI_VERSION_HEADER]: `${major + 1}.0.0`,
      })
      assert.equal(reply.status, 426)
      assert.equal(fakeEngineRequests(home()).length, before)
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
