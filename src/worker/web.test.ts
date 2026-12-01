import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import type { Link } from '../link/link.js'
import { localOperator } from '../master/roles.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { signPrincipal, type Principal } from '../node/principal.js'
import { asWorkerNodeInfo } from '../shared/api/index.js'
import { CLI_VERSION_HEADER } from '../shared/cliVersion.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  fakeEngineBinary,
  fakeEngineRequests,
  FAKE_ENGINE_VERSION,
} from '../test/fakeEngine.js'
import { version } from '../version.js'
import {
  AuthReplica,
  notReachedFor,
  WAITING_FOR_MASTER,
} from './authReplica.js'
import { Journal } from './journal.js'
import { workerApp, workerNodeInfo } from './web.js'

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
    assert.deepEqual(info.cli, { oldest: '1.2.0' })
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
    await c.until(() => worker.engine?.status().state === 'running')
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

  it('answers WorkerNodeInfo to anyone, and 404 JSON for everything else', async () => {
    const reply = await get('/api/v2/node')
    assert.equal(reply.status, 200)
    const info = asWorkerNodeInfo(await reply.json())
    assert.equal(info.role, 'worker')
    assert.equal(info.state, 'ok')
    assert.equal(info.version, version)
    assert.equal(info.engine?.state, 'running')
    assert.equal(info.engine?.version, FAKE_ENGINE_VERSION)
    for (const route of ['/', '/api/v2/runs', '/health', '/_web/']) {
      const other = await get(route, bearer('developer'))
      assert.equal(other.status, 404, route)
      assert.deepEqual(await other.json(), { error: 'Not found' }, route)
    }
    assert.equal(reply.headers.get('cache-control'), 'no-store')
  })

  it('refuses an old mason CLI with 426 before the engine', async () => {
    const before = fakeEngineRequests(home()).length
    const [major] = version.split('.').map(Number) as [number]
    const reply = await get('/api/v2/test-devices/devices', {
      ...bearer('developer'),
      [CLI_VERSION_HEADER]: `${major + 1}.0.0`,
    })
    assert.equal(reply.status, 426)
    assert.match(
      ((await reply.json()) as { error: string }).error,
      /this worker runs/,
    )
    assert.equal(fakeEngineRequests(home()).length, before)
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
