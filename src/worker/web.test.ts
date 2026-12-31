import assert from 'node:assert/strict'
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import type { Link } from '../link/link.js'
import { signClaims, verifyClaims } from '../master/artifacts.js'
import {
  signDeviceTicket,
  type DeviceTicketClaims,
} from '../master/deviceTickets.js'
import { localOperator } from '../master/roles.js'
import { nodeName } from '../node/engine.js'
import { savedMeshName } from '../node/mesh.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { signPrincipal, type Principal } from '../node/principal.js'
import { asWorkerNodeInfo, type WorkerRun } from '../shared/api/index.js'
import { CLI_VERSION_HEADER } from '../shared/cliVersion.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  fakeEngineBinary,
  fakeEngineRequests,
  fakeEngineRunsAs,
  FAKE_ENGINE_VERSION,
} from '../test/fakeEngine.js'
import { version } from '../version.js'
import {
  AuthReplica,
  notReachedFor,
  WAITING_FOR_MASTER,
} from './authReplica.js'
import { Journal } from './journal.js'
import {
  workerApp,
  workerMaster,
  workerNodeInfo,
  workerSessionCookie,
  workerRuns,
  workerSessionKey,
  WorkerSessions,
  WORKER_SESSION_MS,
} from './web.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'wweb-'))
const insecure = new Agent({ connect: { rejectUnauthorized: false } })
const quiet = (): void => undefined
/** A value as JSON carries it: a cleaner's absent fields dropped. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

/** Waits for an asynchronous check to hold, up to 10 s. */
async function eventually(
  check: () => Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** A stand-in for a link: only whether there is one matters here. */
const someLink = {} as unknown as Link

describe('a worker’s node info', () => {
  it('node info: waiting for the master without a link or a replica', () => {
    const link = someLink
    const info = workerNodeInfo({ link: () => undefined, version: '1.3.0' })
    assert.deepEqual(plain(asWorkerNodeInfo(info)), info)
    assert.equal(info.state, 'waitingForMaster')
    assert.deepEqual(info.cli, { oldest: '1.0.0' })
    assert.equal(info.engine, undefined)
    const running = workerNodeInfo({
      link: () => link,
      engine: () => ({ state: 'running', restarts: 2 }),
    })
    // Without a replica, every credential waits for the master.
    assert.equal(running.state, 'waitingForMaster')
    assert.equal(running.version, version)
    assert.deepEqual(running.engine, { state: 'running', restarts: 2 })
    assert.throws(() => asWorkerNodeInfo({ ...info, role: 'master' }))
  })

  it('past the grace: every key is 503 with the hours, and node info says offlineGraceOver; linked again, it works', async () => {
    const db = new DatabaseSync(':memory:')
    new Journal(db)
    const clock = { now: 1_800_000_000_000 }
    const replica = new AuthReplica(db, { now: (): number => clock.now })
    const id = 'ab'.repeat(16)
    const token = `mason_v1_${id}.${'x'.repeat(43)}`
    replica.apply({
      kind: 'snapshot',
      revision: 2,
      entities: {
        key: [
          {
            row: {
              id,
              hash: createHash('sha256').update(token).digest('hex'),
              role: 'developer',
              projects: '[]',
              branches: '[]',
              format: 'v1',
              creator: null,
              expires_at: null,
              permissions: null,
            },
          },
        ],
        workerAccount: [],
        setting: [],
      },
    })
    let linked: Link | undefined
    const app = workerApp({ link: () => linked, replica })
    const server = createServer(app)
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const devices = async (): Promise<Response> =>
      await fetch(base + '/api/v2/test-devices/devices', {
        headers: { authorization: `Bearer ${token}` },
      })
    const state = async (): Promise<string> =>
      asWorkerNodeInfo(await (await fetch(base + '/api/v2/node')).json()).state
    try {
      // Within the grace the key gets past authentication (no engine: 503 of its own).
      clock.now += 71 * 3_600_000 + 59 * 60_000
      const within = await devices()
      assert.notDeepEqual(await within.json(), {
        error: notReachedFor(71),
      })
      assert.equal(await state(), 'waitingForMaster')
      clock.now += 2 * 3_600_000
      const over = await devices()
      assert.equal(over.status, 503)
      assert.deepEqual(await over.json(), { error: notReachedFor(73) })
      assert.equal(await state(), 'offlineGraceOver')
      // No credential is still 401.
      const none = await fetch(base + '/api/v2/test-devices/devices')
      assert.equal(none.status, 401)
      // Linked again, it is waiting until a sync is applied on that link.
      linked = someLink
      assert.equal(await state(), 'offlineGraceOver')
      replica.setCurrent(true)
      assert.equal(await state(), 'ok')
      const back = await devices()
      assert.notDeepEqual(await back.json(), { error: notReachedFor(73) })
      // A worker app with no replica waits for its master.
      const bare = workerApp({ link: () => someLink })
      const other = createServer(bare)
      await new Promise<void>((resolve) =>
        other.listen(0, '127.0.0.1', () => resolve()),
      )
      try {
        const waiting = await fetch(
          `http://127.0.0.1:${(other.address() as AddressInfo).port}/api/v2/test-devices/devices`,
          { headers: { authorization: `Bearer ${token}` } },
        )
        assert.equal(waiting.status, 503)
        assert.deepEqual(await waiting.json(), { error: WAITING_FOR_MASTER })
      } finally {
        other.close()
      }
    } finally {
      server.close()
    }
  })
})

describe('a worker’s own listener', function () {
  this.timeout(120_000)
  let c: Cluster
  let dir: string
  let worker: RunningNode
  const keys = new Map<string, { token: string; id: string }>()
  const home = (): string => path.join(dir, 'w1-daemon')
  const url = (node: RunningNode): string =>
    node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const get = async (
    route: string,
    headers: Record<string, string> = {},
    method = 'GET',
    body?: string,
  ): Promise<Response> =>
    await fetch(url(worker) + route, {
      method,
      headers,
      dispatcher: insecure,
      ...(body == null ? {} : { body }),
    })
  const bearer = (name: string): Record<string, string> => ({
    authorization: `Bearer ${keys.get(name)!.token}`,
  })

  before(async () => {
    dir = root()
    const binary = fakeEngineBinary(path.join(dir, 'bin'))
    c = await cluster(dir, { engine: { binary } })
    for (const [name, role] of [
      ['tester', 'tester'],
      ['developer', 'developer'],
      ['other', 'developer'],
      ['late', 'developer'],
      ['revoked', 'developer'],
    ] as const) {
      const made = c.master.master!.keys.create(localOperator, { name, role })
      keys.set(name, { token: made.token, id: made.id })
    }
    worker = await c.startWorker({ name: 'w1' })
    // The master's mesh update renames the engine, which restarts it: wait
    // for the engine's running child to be the one started under its mesh
    // name (the engine's name changes before the old child exits), so no
    // test meets that restart.
    await c.until(
      () =>
        fakeEngineRunsAs(
          home(),
          worker.engine,
          savedMeshName(path.join(dir, 'w1')),
        ),
      30_000,
      'the engine running under its mesh name',
    )
    // The version comes from a separate `mason-engine --version`.
    await c.until(() => worker.engine?.status().version != null)
    // Its copy of the master's keys arrives with its first sync.
    await eventually(
      async () =>
        (await get('/api/v2/test-devices/devices', bearer('developer')))
          .status !== 503,
      'the worker’s first key sync',
    )
  })
  after(async () => {
    await c?.close()
  })

  it('listens on its own ephemeral HTTPS port, apart from its link', async () => {
    assert.match(worker.web!.url, /^https:\/\/127\.0\.0\.1:\d+$/)
    const port = Number(new URL(worker.web!.url).port)
    assert.notEqual(port, 9320)
    assert.notEqual(port, worker.link!.port)
    assert.equal(worker.status().web, worker.web!.url)
    assert.equal(worker.status().pin, worker.web!.certificate!.pin)
  })

  it('answers WorkerNodeInfo to anyone, its page to a key, and 404 JSON for everything else', async () => {
    const reply = await get('/api/v2/node')
    assert.equal(reply.status, 200)
    const info = asWorkerNodeInfo(await reply.json())
    assert.equal(info.role, 'worker')
    assert.equal(info.state, 'ok')
    assert.equal(info.version, version)
    assert.equal(info.engine?.state, 'running')
    assert.equal(info.engine?.version, FAKE_ENGINE_VERSION)
    for (const route of ['/api/v2/runs', '/health', '/api/v2/status']) {
      const other = await get(route, bearer('developer'))
      assert.equal(other.status, 404, route)
      assert.deepEqual(await other.json(), { error: 'Not found' }, route)
    }
    for (const route of ['/', '/_web/']) {
      const page = await get(route, bearer('developer'))
      assert.equal(page.status, 200, route)
      assert.match(page.headers.get('content-type')!, /text\/html/, route)
    }
    assert.equal(reply.headers.get('cache-control'), 'no-store')
  })

  it('refuses an old mason CLI with 426 before the engine', async () => {
    const before = fakeEngineRequests(home()).length
    const [major] = version.split('.').map(Number) as [number]
    const reply = await get('/api/v2/test-devices/devices', {
      ...bearer('developer'),
      [CLI_VERSION_HEADER]: `${major - 1}.0.0`,
    })
    assert.equal(reply.status, 426)
    assert.match(
      ((await reply.json()) as { error: string }).error,
      /this worker runs/,
    )
    assert.equal(fakeEngineRequests(home()).length, before)
    const served = await get('/api/v2/test-devices/devices', {
      ...bearer('developer'),
      [CLI_VERSION_HEADER]: `${major}.0.0`,
    })
    assert.equal(served.status, 200)
    assert.equal(fakeEngineRequests(home()).length, before + 1)
  })

  it('tells a mason CLI both versions for a route it does not have, and anyone else Not found', async () => {
    const [major] = version.split('.').map(Number) as [number]
    const newer = `${major + 1}.0.0`
    const missing = await get('/api/v2/runs', {
      ...bearer('developer'),
      [CLI_VERSION_HEADER]: newer,
    })
    assert.equal(missing.status, 404)
    assert.deepEqual(await missing.json(), {
      error: `This worker runs Mason ${version} and has no GET /api/v2/runs, which mason ${newer} asked for. A worker serves only calls about itself; ask a master or a host.`,
      version,
    })
    const plain = await get('/api/v2/runs', bearer('developer'))
    assert.equal(plain.status, 404)
    assert.deepEqual(await plain.json(), { error: 'Not found' })
  })

  it('no key or a bad one is 401; a key in its copy of the master’s reaches the engine as key:<id>', async () => {
    for (const headers of [
      {} as Record<string, string>,
      { authorization: 'Basic eDp5' },
      { authorization: 'Bearer mason_v1_nope.nope' },
    ]) {
      const reply = await get('/api/v2/test-devices/devices', headers)
      assert.equal(reply.status, 401)
      assert.deepEqual(await reply.json(), {
        error: 'An API key is required',
      })
    }
    const reply = await get(
      '/api/v2/test-devices/devices?platform=ios',
      bearer('developer'),
    )
    assert.equal(reply.status, 200)
    assert.deepEqual(
      ((await reply.json()) as { devices: Array<{ id: string }> }).devices.map(
        (device) => device.id,
      ),
      ['mock-1', 'mock-2'],
    )
    const seen = fakeEngineRequests(home()).at(-1)!
    assert.equal(seen.url, '/v1/devices?platform=ios')
    assert.equal(seen.headers.authorization, undefined)
    const principal = seen.principal as unknown as Principal
    assert.equal(principal.sub, `key:${keys.get('developer')!.id}`)
    assert.equal(principal.role, 'developer')
    assert.equal(principal.node, worker.engine!.name)
    assert.equal(
      signPrincipal(worker.engine!.principalKey()!, principal),
      seen.headers['x-mason-principal'],
    )
  })

  it('with no lease hook, a browser lease and a waits read reach the engine as sent: waitSec kept, the request id unchanged', async () => {
    const body = '{"select":{"platform":"web","waitSec":30},"holder":"w"}'
    const before = fakeEngineRequests(home()).length
    await get(
      '/api/v2/test-devices/leases',
      {
        ...bearer('developer'),
        'content-type': 'application/json',
        'x-maestro-request-id': 'w-1',
      },
      'POST',
      body,
    )
    await get('/api/v2/test-devices/leases/waits/w-1', bearer('developer'))
    const seen = fakeEngineRequests(home()).slice(before)
    assert.deepEqual(
      seen.map((entry) => `${entry.method} ${entry.url}`),
      ['POST /v1/leases', 'GET /v1/leases/waits/w-1'],
    )
    assert.equal(seen[0]!.headers['x-maestro-request-id'], 'w-1')
    assert.equal(
      seen[0]!.sha256,
      createHash('sha256').update(body).digest('hex'),
    )
  })

  it('a tester lists devices but cannot lease', async () => {
    const list = await get('/api/v2/test-devices/devices', bearer('tester'))
    assert.equal(list.status, 200)
    const lease = await get(
      '/api/v2/test-devices/leases',
      { ...bearer('tester'), 'content-type': 'application/json' },
      'POST',
      '{"device":"mock-1"}',
    )
    assert.equal(lease.status, 403)
    assert.deepEqual(await lease.json(), {
      error: 'This needs the testDevices.lease permission',
    })
  })

  it('a revoked key is 401', async () => {
    const before = await get('/api/v2/test-devices/devices', bearer('revoked'))
    assert.equal(before.status, 200)
    c.master.master!.keys.revoke(localOperator, keys.get('revoked')!.id)
    await eventually(
      async () =>
        (await get('/api/v2/test-devices/devices', bearer('revoked')))
          .status === 401,
      'the revocation’s push',
    )
  })

  it('with its master away: keys in its copy still serve, a key made meanwhile is 401; back, 200', async () => {
    await c.drop('w1', 0, async () => {
      await c.until(() => worker.links!.current() == null, 5000, 'the drop')
      const info = asWorkerNodeInfo(await (await get('/api/v2/node')).json())
      assert.equal(info.state, 'waitingForMaster')
      const kept = await get('/api/v2/test-devices/devices', bearer('late'))
      assert.equal(kept.status, 200)
      const made = c.master.master!.keys.create(localOperator, {
        name: 'meanwhile',
        role: 'developer',
      })
      keys.set('meanwhile', { token: made.token, id: made.id })
      const unknown = await get(
        '/api/v2/test-devices/devices',
        bearer('meanwhile'),
      )
      assert.equal(unknown.status, 401)
    })
    await c.until(() => worker.links!.current(), 10000, 'the relink')
    await eventually(
      async () =>
        (await get('/api/v2/test-devices/devices', bearer('meanwhile')))
          .status === 200,
      'the key after the relink',
    )
  })
})

describe('the worker listener’s options', function () {
  this.timeout(60_000)
  let dir: string
  before(() => {
    dir = root()
  })

  it('--web-plain serves HTTP on a loopback --listen and is refused elsewhere', async () => {
    const node = await startNode(
      {
        role: 'worker',
        data: path.join(dir, 'plain'),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        webPlain: true,
        heartbeatMs: 0,
      },
      quiet,
    )
    try {
      assert.match(node.web!.url, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.equal(node.web!.certificate, undefined)
      const info = asWorkerNodeInfo(
        await (await fetch(node.web!.url + '/api/v2/node')).json(),
      )
      assert.equal(info.state, 'waitingForMaster')
      assert.equal(info.engine, undefined)
      const devices = await fetch(
        node.web!.url + '/api/v2/test-devices/devices',
        { headers: { authorization: 'Bearer x' } },
      )
      assert.equal(devices.status, 503)
      assert.deepEqual(await devices.json(), { error: WAITING_FOR_MASTER })
    } finally {
      await node.close()
    }
    await assert.rejects(
      startNode(
        {
          role: 'worker',
          data: path.join(dir, 'open'),
          port: 0,
          linkPort: 0,
          listen: '0.0.0.0',
          webPlain: true,
          heartbeatMs: 0,
        },
        quiet,
      ),
      /--web-plain needs a loopback --listen address/,
    )
  })

  it('a co-worker opens no listener of its own: the master’s serves', async () => {
    const node = await startNode(
      {
        role: 'master',
        coWorker: true,
        data: path.join(dir, 'co'),
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      quiet,
    )
    try {
      const reply = await fetch(node.web!.url + '/api/v2/node', {
        dispatcher: insecure,
      })
      assert.equal(((await reply.json()) as { role: string }).role, 'master')
      assert.equal(node.link, undefined)
    } finally {
      await node.close()
    }
  })
})

describe('a worker’s device tickets and sessions', () => {
  const FP = 'mldsa65:' + 'w'.repeat(43)
  const OTHER = 'mldsa65:' + 'o'.repeat(43)
  const pair = generateKeyPairSync('ml-dsa-65')
  const stranger = generateKeyPairSync('ml-dsa-65')
  const sessionKey = randomBytes(32)
  const clock = { now: 1_800_000_000_000 }
  let revision = 1
  let replica: AuthReplica
  let linked: Link | undefined
  let server: Server
  let base: string
  /** The replica's accounts and settings, as a push would leave them. */
  const push = (
    accounts: Array<[number, string, number?, number?]>,
    settings: Record<string, Record<string, unknown>> = {},
  ): void => {
    replica.apply({
      kind: 'snapshot',
      revision: ++revision,
      entities: {
        key: [],
        workerAccount: accounts.map(([id, role, disabled, removed]) => ({
          row: {
            id,
            role,
            disabled: disabled ?? 0,
            removed_at: removed ?? null,
          },
        })),
        setting: Object.entries(settings).map(([area, value]) => ({
          row: { area, value: JSON.stringify(value) },
        })),
      },
    })
  }
  const ticket = (
    claims: Partial<DeviceTicketClaims> = {},
    key: KeyObject = pair.privateKey,
  ): string => {
    const iat = Math.floor(clock.now / 1000)
    return signDeviceTicket(
      {
        sub: 'account:7',
        role: 'developer',
        perms: ['testDevices.read', 'testDevices.lease'],
        node: FP,
        iat,
        exp: iat + 300,
        ...claims,
      },
      key,
    )
  }
  const call = async (
    route: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ): Promise<Response> =>
    await fetch(base + route, { method, headers, redirect: 'manual' })
  /** Opens a ticket and answers the session cookie it set. */
  const open = async (t: string = ticket()): Promise<string> => {
    const reply = await call(`/ticket?t=${t}&next=%2Fapi%2Fv2%2Fsession`)
    assert.equal(reply.status, 302, await reply.text())
    return reply.headers.get('set-cookie')!.split(';')[0]!
  }
  const json = async (reply: Response): Promise<unknown> => await reply.json()

  before(async () => {
    const db = new DatabaseSync(':memory:')
    new Journal(db)
    replica = new AuthReplica(db, { now: (): number => clock.now })
    push([
      [7, 'developer'],
      [8, 'tester'],
      [9, 'manager'],
    ])
    // As a sync applied on the link that is up leaves it.
    replica.setCurrent(true)
    linked = someLink
    server = createServer(
      workerApp({
        link: () => linked,
        replica,
        masterKey: () => pair.publicKey,
        fingerprint: FP,
        sessionKey,
        now: (): number => clock.now,
      }),
    )
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => {
    server?.close()
  })

  it('a good ticket sets an eight-hour Lax session cookie and goes on to next; none goes to /', async () => {
    const reply = await call(
      `/ticket?t=${ticket()}&next=${encodeURIComponent('/api/v2/test-devices/devices?platform=ios')}`,
    )
    assert.equal(reply.status, 302)
    assert.equal(
      reply.headers.get('location'),
      '/api/v2/test-devices/devices?platform=ios',
    )
    const cookie = reply.headers.get('set-cookie')!
    assert.equal(cookie.split('=')[0], workerSessionCookie(FP))
    assert.match(
      cookie,
      /^mason_worker_[0-9a-f]{16}=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+;/,
    )
    for (const flag of [
      'Max-Age=28800',
      'Path=/',
      'HttpOnly',
      'Secure',
      'SameSite=Lax',
    ])
      assert.ok(cookie.includes(flag), `${flag} in ${cookie}`)
    const bare = await call(`/ticket?t=${ticket()}`)
    assert.equal(bare.status, 302)
    assert.equal(bare.headers.get('location'), '/')
  })

  it('a next that is not a path on this worker is 400, before the ticket, with no cookie', async () => {
    for (const next of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/\tx',
    ]) {
      const reply = await call(
        `/ticket?t=${ticket()}&next=${encodeURIComponent(next)}`,
      )
      assert.equal(reply.status, 400, next)
      assert.deepEqual(await json(reply), {
        error: 'next must be a path on this worker',
      })
      assert.equal(reply.headers.get('set-cookie'), null)
      assert.equal(reply.headers.get('location'), null)
    }
    // Checked first: a bad next with a bad ticket is still the next's 400.
    assert.equal((await call('/ticket?t=nope&next=//x')).status, 400)
  })

  it('a bad ticket is 401 naming the check: form, key, claims prefix, expiry and node', async () => {
    const good = ticket()
    const [tag, payload, signature] = good.split('.') as [
      string,
      string,
      string,
    ]
    const tampered = JSON.parse(Buffer.from(payload, 'base64url').toString())
    tampered.role = 'admin'
    const claims = signClaims(
      {
        kind: 'download',
        host: 'h',
        key: 'k',
        digest: 'd',
        size: 1,
        expires: clock.now + 60_000,
      } as unknown as Parameters<typeof signClaims>[0],
      pair.privateKey,
    )
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'No device ticket'],
      ['nope', 'The device ticket is malformed'],
      [claims, 'The device ticket is malformed'],
      [`mdt1.${claims}`, 'The device ticket’s signature does not verify'],
      [
        `${tag}.${Buffer.from(JSON.stringify(tampered)).toString('base64url')}.${signature}`,
        'The device ticket’s signature does not verify',
      ],
      [
        ticket({}, stranger.privateKey),
        'The device ticket’s signature does not verify',
      ],
      [
        ticket({
          iat: Math.floor(clock.now / 1000) - 660,
          exp: Math.floor(clock.now / 1000) - 360,
        }),
        'The device ticket has expired',
      ],
      [ticket({ node: OTHER }), 'The device ticket is for another node'],
      [ticket({ node: 'w1' }), 'The device ticket is for another node'],
      [ticket({ node: nodeName() }), 'The device ticket is for another node'],
    ]
    for (const [t, error] of cases) {
      const reply = await call(
        t == null ? '/ticket' : `/ticket?t=${encodeURIComponent(t)}`,
      )
      assert.equal(reply.status, 401, error)
      assert.deepEqual(await json(reply), { error }, String(t))
      assert.equal(reply.headers.get('set-cookie'), null)
    }
    // A ticket is never a claims token either.
    assert.throws(
      () => verifyClaims(good, pair.publicKey, 'download', clock.now),
      /signature does not verify/,
    )
  })

  it('a ticket for an account the replica does not know, or has disabled or removed, is 401', async () => {
    push([
      [7, 'developer'],
      [10, 'developer', 1],
      [11, 'developer', 0, clock.now],
    ])
    try {
      for (const sub of ['account:10', 'account:11', 'account:12']) {
        const reply = await call(`/ticket?t=${ticket({ sub })}`)
        assert.equal(reply.status, 401, sub)
        assert.deepEqual(await json(reply), {
          error: 'This account cannot use this worker',
        })
      }
    } finally {
      push([
        [7, 'developer'],
        [8, 'tester'],
        [9, 'manager'],
      ])
    }
  })

  it('a session reaches the gate as its account; writes need its csrf; GET /api/v2/session answers it', async () => {
    const cookie = await open()
    const session = await call('/api/v2/session', { cookie })
    assert.equal(session.status, 200)
    const body = (await json(session)) as {
      sub: string
      role: string
      permissions: string[]
      csrf: string
    }
    assert.equal(body.sub, 'account:7')
    assert.equal(body.role, 'developer')
    assert.deepEqual(body.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
    assert.match(body.csrf, /^[A-Za-z0-9_-]{32}$/)
    // Past authentication and the gate: this app has no engine.
    const list = await call('/api/v2/test-devices/devices', { cookie })
    assert.equal(list.status, 503)
    assert.deepEqual(await json(list), {
      error: 'This node has no device engine',
    })
    // The host's rule: an Origin on the worker's own Host, and the proof.
    const attempts: Array<Record<string, string>> = [
      { cookie, origin: base },
      { cookie, origin: base, 'x-mason-csrf': 'x'.repeat(32) },
      { cookie, 'x-mason-csrf': body.csrf },
      {
        cookie,
        origin: 'https://elsewhere.example',
        'x-mason-csrf': body.csrf,
      },
      { cookie, origin: 'null', 'x-mason-csrf': body.csrf },
    ]
    for (const headers of attempts) {
      const refused = await call('/api/v2/test-devices/leases', headers, 'POST')
      assert.equal(refused.status, 403, JSON.stringify(headers))
      assert.deepEqual(await json(refused), { error: 'Invalid request proof' })
    }
    const proven = await call(
      '/api/v2/test-devices/leases',
      { cookie, origin: base, 'x-mason-csrf': body.csrf },
      'POST',
    )
    assert.equal(proven.status, 503)
    // A key is not a session.
    const keyed = await call('/api/v2/session', {
      authorization: `Bearer mason_v1_${'ab'.repeat(16)}.${'x'.repeat(43)}`,
    })
    assert.equal(keyed.status, 401)
    assert.equal((await call('/api/v2/session')).status, 401)
  })

  it('permissions are the ticket’s cut to the account’s current role', async () => {
    // A developer whose ticket carries only testDevices.read cannot lease.
    const reader = await open(ticket({ perms: ['testDevices.read'] }))
    const csrf = (
      (await json(await call('/api/v2/session', { cookie: reader }))) as {
        csrf: string
      }
    ).csrf
    const refused = await call(
      '/api/v2/test-devices/leases',
      { cookie: reader, origin: base, 'x-mason-csrf': csrf },
      'POST',
    )
    assert.equal(refused.status, 403)
    // A session is not a key: the refusal names the permission, not a list.
    assert.deepEqual(await json(refused), {
      error: 'This needs the testDevices.lease permission',
    })
    // A tester's ticket claiming more gets only the tester's.
    const tester = await open(
      ticket({
        sub: 'account:8',
        perms: ['testDevices.read', 'testDevices.lease', 'testDevices.shell'],
      }),
    )
    const session = (await json(
      await call('/api/v2/session', { cookie: tester }),
    )) as { role: string; permissions: string[]; csrf: string }
    assert.equal(session.role, 'tester')
    assert.deepEqual(session.permissions, ['testDevices.read'])
    const lease = await call(
      '/api/v2/test-devices/leases',
      { cookie: tester, origin: base, 'x-mason-csrf': session.csrf },
      'POST',
    )
    assert.equal(lease.status, 403)
    assert.deepEqual(await json(lease), {
      error: 'This needs the testDevices.lease permission',
    })
    // The role is re-read: demoted to tester, the developer's session lists only.
    const cookie = await open()
    push([
      [7, 'tester'],
      [8, 'tester'],
      [9, 'manager'],
    ])
    try {
      const demoted = (await json(
        await call('/api/v2/session', { cookie }),
      )) as { role: string; permissions: string[] }
      assert.deepEqual(
        [demoted.role, demoted.permissions],
        ['tester', ['testDevices.read']],
      )
      // Disabled since: 401 on the next request.
      push([
        [7, 'developer', 1],
        [8, 'tester'],
        [9, 'manager'],
      ])
      const disabled = await call('/api/v2/test-devices/devices', { cookie })
      assert.equal(disabled.status, 401)
      assert.deepEqual(await json(disabled), {
        error: 'This account cannot use this worker',
      })
    } finally {
      push([
        [7, 'developer'],
        [8, 'tester'],
        [9, 'manager'],
      ])
    }
  })

  it('sessions on two workers at one host name both stay valid: each worker has its own cookie', async () => {
    assert.notEqual(workerSessionCookie(FP), workerSessionCookie(OTHER))
    assert.equal(workerSessionCookie(undefined), 'mason_worker')
    const other = createServer(
      workerApp({
        link: () => linked,
        replica,
        masterKey: () => pair.publicKey,
        fingerprint: OTHER,
        sessionKey: randomBytes(32),
        now: (): number => clock.now,
      }),
    )
    await new Promise<void>((resolve) =>
      other.listen(0, '127.0.0.1', () => resolve()),
    )
    const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    try {
      const mine = await open()
      const theirs = (
        await fetch(
          `${otherBase}/ticket?t=${ticket({ node: OTHER })}&next=%2Fapi%2Fv2%2Fsession`,
          { redirect: 'manual' },
        )
      ).headers
        .get('set-cookie')!
        .split(';')[0]!
      assert.notEqual(mine.split('=')[0], theirs.split('=')[0])
      // The browser sends both cookies to either port of the host name.
      const jar = `${mine}; ${theirs}`
      for (const at of [base, otherBase]) {
        const session = await fetch(`${at}/api/v2/session`, {
          headers: { cookie: jar },
        })
        assert.equal(session.status, 200, at)
        assert.equal(
          ((await session.json()) as { sub: string }).sub,
          'account:7',
        )
      }
    } finally {
      other.close()
    }
  })

  it('a forged or expired cookie is 401', async () => {
    const cookie = await open()
    const [name, value] = cookie.split('=') as [string, string]
    const [payload] = value.split('.') as [string]
    const forged = new WorkerSessions(randomBytes(32)).seal(
      JSON.parse(Buffer.from(payload, 'base64url').toString()),
    )
    const expired = new WorkerSessions(sessionKey).seal({
      sub: 'account:7',
      perms: ['testDevices.read'],
      csrf: 'c',
      exp: clock.now,
    })
    for (const sent of [
      `${name}=${forged}`,
      `${name}=${expired}`,
      `${name}=${payload}`,
      `${name}=x.y.z`,
      `${cookie}; ${cookie}`,
    ]) {
      const reply = await call('/api/v2/test-devices/devices', {
        cookie: sent,
      })
      assert.equal(reply.status, 401, sent)
    }
    // And one past its eight hours.
    clock.now += WORKER_SESSION_MS
    try {
      const late = await call('/api/v2/test-devices/devices', { cookie })
      assert.equal(late.status, 401)
      assert.deepEqual(await json(late), {
        error: 'The worker session has expired; open the worker again',
      })
    } finally {
      clock.now -= WORKER_SESSION_MS
    }
  })

  it('a browser without credentials goes to the host’s sign-in, else the master’s; with neither, 401 JSON', async () => {
    const page = { accept: 'text/html,application/xhtml+xml' }
    const route = '/api/v2/test-devices/devices?platform=android'
    const none = await call(route, page)
    assert.equal(none.status, 401)
    assert.deepEqual(await json(none), {
      error: 'Sign in on the master: no address is set',
    })
    const accounts: Array<[number, string]> = [
      [7, 'developer'],
      [8, 'tester'],
      [9, 'manager'],
    ]
    try {
      push(accounts, { master: { origin: 'https://master.example' } })
      const master = await call(route, page)
      assert.equal(master.status, 302)
      assert.equal(
        master.headers.get('location'),
        `https://master.example/device-ticket?node=${encodeURIComponent(FP)}&next=${encodeURIComponent(route)}`,
      )
      push(accounts, {
        master: { origin: 'https://master.example' },
        host: { origin: 'https://host.example' },
      })
      const host = await call('/', page)
      assert.equal(
        host.headers.get('location'),
        `https://host.example/device-ticket?node=${encodeURIComponent(FP)}&next=%2F`,
      )
      // A cookie that does not open is no credential to a page: expired,
      // or signed with a key since recreated.
      const claims = {
        sub: 'account:7',
        perms: ['testDevices.read' as const],
        csrf: 'c',
      }
      for (const sent of [
        new WorkerSessions(sessionKey).seal({ ...claims, exp: clock.now }),
        new WorkerSessions(randomBytes(32)).seal({
          ...claims,
          exp: clock.now + WORKER_SESSION_MS,
        }),
      ]) {
        const again = await call(route, {
          ...page,
          cookie: `${workerSessionCookie(FP)}=${sent}`,
        })
        assert.equal(again.status, 302)
        assert.equal(
          again.headers.get('location'),
          `https://host.example/device-ticket?node=${encodeURIComponent(FP)}&next=${encodeURIComponent(route)}`,
        )
        // Anything but a page is still 401 JSON.
        const refused = await call(route, {
          accept: 'application/json',
          cookie: `${workerSessionCookie(FP)}=${sent}`,
        })
        assert.equal(refused.status, 401)
        assert.deepEqual(await json(refused), {
          error: 'The worker session has expired; open the worker again',
        })
      }
      // Anything but a page is 401 JSON, as before.
      const api = await call(route, { accept: 'application/json' })
      assert.equal(api.status, 401)
      assert.deepEqual(await json(api), { error: 'An API key is required' })
    } finally {
      push(accounts)
    }
  })

  it('past the grace, a ticket and a session cookie are 503 too', async () => {
    const cookie = await open()
    linked = undefined
    clock.now += 73 * 3_600_000
    try {
      const t = ticket()
      for (const reply of [
        await call('/api/v2/test-devices/devices', { cookie }),
        await call(`/ticket?t=${t}`),
      ]) {
        assert.equal(reply.status, 503)
        assert.deepEqual(await json(reply), { error: notReachedFor(73) })
      }
    } finally {
      clock.now -= 73 * 3_600_000
      linked = someLink
    }
  })

  it('only GET /api/v2/node and GET /ticket answer without credentials', async () => {
    assert.equal((await call('/api/v2/node')).status, 200)
    const t = await call('/ticket')
    assert.deepEqual(await json(t), { error: 'No device ticket' })
    for (const [method, route] of [
      ['GET', '/'],
      ['GET', '/api/v2/session'],
      ['GET', '/api/v2/test-devices/devices'],
      ['POST', '/api/v2/test-devices/leases'],
      ['POST', '/ticket'],
      ['GET', '/api/v2/runs'],
      ['GET', '/health'],
    ] as const) {
      const reply = await call(route, {}, method)
      assert.equal(reply.status, 401, `${method} ${route}`)
      assert.deepEqual(await json(reply), { error: 'An API key is required' })
    }
  })

  it('without a replica or a master key, a ticket waits for the master', async () => {
    const app = workerApp({ link: () => someLink, fingerprint: FP })
    const other = createServer(app)
    await new Promise<void>((resolve) =>
      other.listen(0, '127.0.0.1', () => resolve()),
    )
    const keyless = createServer(
      workerApp({ link: () => someLink, replica, fingerprint: FP }),
    )
    await new Promise<void>((resolve) =>
      keyless.listen(0, '127.0.0.1', () => resolve()),
    )
    try {
      for (const server of [other, keyless]) {
        const reply = await fetch(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/ticket?t=${ticket()}`,
          { redirect: 'manual' },
        )
        assert.equal(reply.status, 503)
        assert.deepEqual(await reply.json(), { error: WAITING_FOR_MASTER })
      }
      const cookie = await open()
      const waiting = await fetch(
        `http://127.0.0.1:${(other.address() as AddressInfo).port}/api/v2/test-devices/devices`,
        { headers: { cookie } },
      )
      assert.equal(waiting.status, 503)
    } finally {
      other.close()
      keyless.close()
    }
  })

  it('keeps its session key in the data directory, owner-only, and reuses it', () => {
    const dir = root()
    const key = workerSessionKey(dir)
    assert.equal(key.length, 32)
    const file = path.join(dir, 'worker-session.key')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(workerSessionKey(dir), key)
    writeFileSync(file, 'short\n', { mode: 0o600 })
    const renewed = workerSessionKey(dir)
    assert.equal(renewed.length, 32)
    assert.notDeepEqual(renewed, key)
  })
})

describe('a worker’s page and its reads', () => {
  const FP = 'mldsa65:' + 'p'.repeat(43)
  const pair = generateKeyPairSync('ml-dsa-65')
  const clock = { now: 1_800_000_000_000 }
  const HOUR = 3_600_000
  let revision = 1
  let db: DatabaseSync
  let replica: AuthReplica
  let journal: Journal
  let linked: Link | undefined
  let server: Server
  let base: string
  let webDir: string
  const tokens = new Map<string, string>()
  /** A key row as the master's projection sends it, and its token. */
  const keyRow = (
    name: string,
    fields: { role?: string; permissions?: string[]; projects?: string[] },
  ): Record<string, unknown> => {
    const id = randomBytes(16).toString('hex')
    const token = `mason_v1_${id}.${randomBytes(32).toString('base64url').slice(0, 43)}`
    tokens.set(name, token)
    return {
      id,
      hash: createHash('sha256').update(token).digest('hex'),
      role: fields.role ?? 'developer',
      projects: JSON.stringify(fields.projects ?? []),
      branches: '[]',
      format: 'v1',
      creator: null,
      expires_at: null,
      permissions:
        fields.permissions == null ? null : JSON.stringify(fields.permissions),
    }
  }
  const call = async (
    route: string,
    headers: Record<string, string> = {},
  ): Promise<Response> =>
    await fetch(base + route, { headers, redirect: 'manual' })
  const sessionFor = async (sub: string, role: string): Promise<string> => {
    const iat = Math.floor(clock.now / 1000)
    const t = signDeviceTicket(
      {
        sub,
        role: role as DeviceTicketClaims['role'],
        perms: ['testDevices.read', 'testDevices.lease'],
        node: FP,
        iat,
        exp: iat + 300,
      },
      pair.privateKey,
    )
    const reply = await call(`/ticket?t=${t}&next=%2F`)
    assert.equal(reply.status, 302, await reply.text())
    return reply.headers.get('set-cookie')!.split(';')[0]!
  }
  /** A stage the journal ran and reported. */
  const ran = (n: number, project: string, result: string): void => {
    const key = `job${n}/page/1`
    journal.start(key, 'stage', {
      kind: 'stage',
      key,
      project,
      stage: 'page',
      run: { id: `run${n}`, branch: 'master' },
    })
    journal.finish(key, { status: result })
    journal.reported(key)
  }

  before(async () => {
    webDir = root()
    writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><title>Mason</title><div id="root"></div>',
    )
    writeFileSync(path.join(webDir, 'app-ABCDEFGH.js'), 'console.log(1)')
    db = new DatabaseSync(':memory:')
    journal = new Journal(db)
    replica = new AuthReplica(db, { now: (): number => clock.now })
    replica.apply({
      kind: 'snapshot',
      revision: ++revision,
      entities: {
        key: [
          { row: keyRow('developer', {}) },
          {
            row: keyRow('devices', {
              permissions: ['testDevices.read'],
            }),
          },
          { row: keyRow('scoped', { projects: ['pages'] }) },
          { row: keyRow('runs-only', { permissions: ['runs.read'] }) },
        ],
        workerAccount: [
          {
            row: {
              id: 7,
              role: 'developer',
              disabled: 0,
              removed_at: null,
              name: 'Devon',
            },
          },
          {
            row: {
              id: 8,
              role: 'tester',
              disabled: 0,
              removed_at: null,
              name: 'Tess',
            },
          },
        ],
        setting: [
          {
            row: {
              area: 'master',
              value: JSON.stringify({
                origin: 'https://master.example:19501/',
              }),
            },
          },
          {
            row: {
              area: 'host',
              value: JSON.stringify({ origin: 'https://host.example' }),
            },
          },
        ],
      },
    })
    ran(1, 'pages', 'succeeded')
    ran(2, 'other', 'failed')
    journal.start('job3/page/1', 'stage', {
      kind: 'stage',
      key: 'job3/page/1',
      project: 'pages',
      stage: 'page',
      run: { id: 'run3', branch: 'master' },
    })
    journal.start('job4/@setup/1', 'setup', {
      kind: 'setup',
      project: 'pages',
    })
    linked = someLink
    // Current on that link, as ReplicaLink marks it after an applied sync:
    // the node's state is ok only then.
    replica.setCurrent(true)
    server = createServer(
      workerApp({
        link: () => linked,
        replica,
        journal,
        webDir,
        masterKey: () => pair.publicKey,
        fingerprint: FP,
        now: (): number => clock.now,
      }),
    )
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => {
    server?.close()
  })

  it('serves its page, the shell and the bundles only to a session or a key', async () => {
    const html = { accept: 'text/html' }
    const anonymous = await call('/', html)
    assert.equal(anonymous.status, 302)
    assert.match(
      anonymous.headers.get('location')!,
      /^https:\/\/host\.example\/device-ticket\?node=/,
    )
    assert.equal((await call('/assets/web/app-ABCDEFGH.js')).status, 401)
    assert.equal((await call('/_web')).status, 401)
    const cookie = await sessionFor('account:7', 'developer')
    const page = await call('/', { cookie, ...html })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<div id="root">/)
    assert.match(
      page.headers.get('content-security-policy')!,
      /media-src blob:/,
    )
    assert.equal(
      (await call('/_web/anything', { cookie, ...html })).status,
      200,
    )
    const bundle = await call('/assets/web/app-ABCDEFGH.js', { cookie })
    assert.equal(bundle.status, 200)
    assert.match(bundle.headers.get('cache-control')!, /immutable/)
    const keyed = await call('/', {
      authorization: `Bearer ${tokens.get('developer')!}`,
    })
    assert.equal(keyed.status, 200)
    // Another page is the shell with 404; another JSON path is 404 JSON.
    const other = await call('/runs/12', { cookie, ...html })
    assert.equal(other.status, 404)
    assert.match(await other.text(), /<div id="root">/)
    const json = await call('/api/v2/status', { cookie })
    assert.equal(json.status, 404)
    assert.deepEqual(await json.json(), { error: 'Not found' })
    // The node answer stays anonymous, with P4's fields and no address.
    const node = await call('/api/v2/node')
    assert.equal(node.status, 200)
    const info = (await node.json()) as Record<string, unknown>
    assert.deepEqual(plain(asWorkerNodeInfo(info)), info)
    assert(!JSON.stringify(info).includes('example'))
  })

  it('GET /api/v2/session answers SessionInfo with sub and the account’s name', async () => {
    const cookie = await sessionFor('account:7', 'developer')
    const session = (await (
      await call('/api/v2/session', { cookie })
    ).json()) as Record<string, unknown>
    assert.equal(session.accountId, 7)
    assert.equal(session.name, 'Devon')
    assert.equal(session.role, 'developer')
    assert.equal(session.sub, 'account:7')
    assert.deepEqual(session.emails, [])
    assert.match(String(session.csrf), /^[A-Za-z0-9_-]{32}$/)
    assert.deepEqual(session.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
  })

  it('GET /api/v2/worker/master: linked, away within the grace, past it; 401 anonymous, 403 without testDevices.read', async () => {
    const cookie = await sessionFor('account:8', 'tester')
    replica.touch()
    const seen = clock.now
    const linkedNow = (await (
      await call('/api/v2/worker/master', { cookie })
    ).json()) as Record<string, unknown>
    assert.deepEqual(linkedNow, {
      name: 'master.example',
      address: 'https://master.example:19501',
      connected: true,
      lastSeen: seen,
      state: 'ok',
    })
    linked = undefined
    clock.now += HOUR
    try {
      const away = (await (
        await call('/api/v2/worker/master', { cookie })
      ).json()) as Record<string, unknown>
      assert.equal(away.connected, false)
      assert.equal(away.lastSeen, seen)
      assert.equal(away.state, 'waitingForMaster')
      clock.now += 200 * HOUR
      const over = await call('/api/v2/worker/master', { cookie })
      assert.equal(over.status, 503)
      assert.equal(
        workerMaster({ link: () => undefined, replica }).state,
        'offlineGraceOver',
      )
    } finally {
      linked = someLink
      clock.now = seen
      replica.touch()
    }
    assert.equal((await call('/api/v2/worker/master')).status, 401)
    // A key whose list lacks testDevices.read: 403 with the master's sentence.
    const refused = await call('/api/v2/worker/master', {
      authorization: `Bearer ${tokens.get('runs-only')!}`,
    })
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: "This key's permission list does not include testDevices.read",
    })
    // No origin known: the master's name and address are left out (and,
    // never synced, it waits for its master).
    const bareDb = new DatabaseSync(':memory:')
    new Journal(bareDb)
    const bare = new AuthReplica(bareDb)
    assert.deepEqual(
      plain(workerMaster({ link: () => someLink, replica: bare })),
      { connected: true, state: 'waitingForMaster' },
    )
  })

  it('GET /api/v2/worker/runs: current and recent stages under runs.read and a key’s scopes', async () => {
    const developer = await sessionFor('account:7', 'developer')
    const answer = (await (
      await call('/api/v2/worker/runs', { cookie: developer })
    ).json()) as { current: WorkerRun[]; recent: WorkerRun[] }
    assert.deepEqual(
      answer.current.map((run) => [run.key, run.result, run.finished]),
      [['job3/page/1', undefined, undefined]],
    )
    assert.deepEqual(
      answer.recent.map((run) => [run.project, run.result]),
      [
        ['other', 'failed'],
        ['pages', 'succeeded'],
      ],
    )
    const tester = await sessionFor('account:8', 'tester')
    const refused = await call('/api/v2/worker/runs', { cookie: tester })
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: 'Not allowed for the tester role',
    })
    const listed = await call('/api/v2/worker/runs', {
      authorization: `Bearer ${tokens.get('devices')!}`,
    })
    assert.equal(listed.status, 403)
    assert.deepEqual(await listed.json(), {
      error: "This key's permission list does not include runs.read",
    })
    const scoped = (await (
      await call('/api/v2/worker/runs', {
        authorization: `Bearer ${tokens.get('scoped')!}`,
      })
    ).json()) as { current: WorkerRun[]; recent: WorkerRun[] }
    assert.deepEqual(
      [...scoped.current, ...scoped.recent].map((run) => run.project),
      ['pages', 'pages'],
    )
    // No journal: nothing listed.
    assert.deepEqual(
      workerRuns(
        { role: 'developer', label: 'account:7', accountId: 7 },
        undefined,
      ),
      { current: [], recent: [] },
    )
  })
})
