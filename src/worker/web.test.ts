import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import { LinkError, type Link } from '../link/link.js'
import { localOperator } from '../master/roles.js'
import { TEST_DEVICES_AUTHENTICATE } from '../master/testDevicesAuth.js'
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
  KEY_CACHE_MS,
  MASTER_AWAY,
  MASTER_FAILED,
  MASTER_SLOW,
  WorkerKeys,
  workerNodeInfo,
} from './web.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'wweb-'))
const insecure = new Agent({ connect: { rejectUnauthorized: false } })
const quiet = (): void => undefined
/** A value as JSON carries it: a cleaner's absent fields dropped. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

const actorAnswer = {
  actor: { role: 'developer', keyId: 'k1', label: 'key:k1' },
}

/** A link to a master that answers with `answer` and counts its questions. */
function fakeLink(answer: () => unknown): {
  link: Link
  asked: Array<{ method: string; params: unknown }>
} {
  const asked: Array<{ method: string; params: unknown }> = []
  const link = {
    request: async (method: string, params: unknown): Promise<unknown> => {
      asked.push({ method, params })
      return answer()
    },
  } as unknown as Link
  return { link, asked }
}

describe('a worker’s keys, checked with its master', () => {
  it('asks the master once per token for 60 s, keeping only the digest', async () => {
    let now = 1_000_000
    const { link, asked } = fakeLink(() => actorAnswer)
    const keys = new WorkerKeys({
      link: (): Link => link,
      now: (): number => now,
    })
    const token = 'mason_v1_abc.secret'
    assert.deepEqual(plain(await keys.check(token)), actorAnswer)
    assert.deepEqual(asked, [
      { method: TEST_DEVICES_AUTHENTICATE, params: { token } },
    ])
    now += 59_000
    assert.deepEqual(plain(await keys.check(token)), actorAnswer)
    assert.equal(asked.length, 1)
    now += 2_000
    assert.deepEqual(plain(await keys.check(token)), actorAnswer)
    assert.equal(asked.length, 2)
    assert.equal(KEY_CACHE_MS, 60_000)
    assert.deepEqual(keys.digests(), [
      createHash('sha256').update(token).digest('hex'),
    ])
    assert(!keys.digests().some((digest) => digest.includes('secret')))
  })

  it('keeps a refusal too, and a malformed answer is no answer', async () => {
    const refusal = { error: 'An API key is required', status: 401 }
    let answer: unknown = refusal
    const { link, asked } = fakeLink(() => answer)
    const keys = new WorkerKeys({ link: (): Link => link })
    assert.deepEqual(await keys.check('bad'), refusal)
    assert.deepEqual(await keys.check('bad'), refusal)
    assert.equal(asked.length, 1)
    answer = { actor: { role: 'emperor', keyId: 'x', label: 'key:x' } }
    assert.deepEqual(await keys.check('other'), { unavailable: MASTER_FAILED })
    answer = { what: true }
    assert.deepEqual(await keys.check('third'), { unavailable: MASTER_FAILED })
    assert.deepEqual(keys.digests().length, 1)
  })

  it('says whether the master is away, slow, or answered with an error, and keeps none of it', async () => {
    const away = new WorkerKeys({ link: (): undefined => undefined })
    assert.deepEqual(await away.check('t'), { unavailable: MASTER_AWAY })
    for (const [error, unavailable] of [
      [new LinkError('Link closed', 'closed'), MASTER_AWAY],
      [
        new LinkError('testDevices.authenticate timed out', 'timeout'),
        MASTER_SLOW,
      ],
      [new LinkError('Unknown method testDevices.authenticate'), MASTER_FAILED],
      [new LinkError('No', 'not_allowed'), MASTER_FAILED],
      [new Error('boom'), MASTER_FAILED],
    ] as const) {
      const failing = {
        request: async (): Promise<unknown> => {
          throw error
        },
      } as unknown as Link
      const broken = new WorkerKeys({ link: (): Link => failing })
      assert.deepEqual(await broken.check('t'), { unavailable }, error.message)
      assert.deepEqual(broken.digests(), [])
    }
    assert.notEqual(MASTER_SLOW, MASTER_AWAY)
    assert.notEqual(MASTER_FAILED, MASTER_AWAY)
  })

  it('asks the master once for concurrent checks of one token', async () => {
    const asked: Array<{ token: string; answer: (value: unknown) => void }> = []
    const link = {
      request: (_method: string, params: { token: string }): Promise<unknown> =>
        new Promise((resolve) => {
          asked.push({ token: params.token, answer: resolve })
        }),
    } as unknown as Link
    const keys = new WorkerKeys({ link: (): Link => link })
    const checks = Array.from(
      { length: 5 },
      async () => await keys.check('same'),
    )
    const other = keys.check('other')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      asked.map((question) => question.token),
      ['same', 'other'],
    )
    for (const question of asked) question.answer(actorAnswer)
    for (const answer of [...(await Promise.all(checks)), await other])
      assert.deepEqual(plain(answer), actorAnswer)
    // Answered, the question is closed: the next check is served from the cache.
    await keys.check('same')
    assert.equal(asked.length, 2)
  })

  it('forgets the oldest answers past its limit, and refusals never push out vouched keys', async () => {
    const { link } = fakeLink(() => actorAnswer)
    const keys = new WorkerKeys({ link: (): Link => link })
    for (let i = 0; i < 1001; i++) await keys.check(`t${i}`)
    assert.equal(keys.digests().length, 1000)
    assert(
      !keys.digests().includes(createHash('sha256').update('t0').digest('hex')),
    )
    const refusal = { error: 'An API key is required', status: 401 }
    let vouch = true
    const mixed = fakeLink(() => (vouch ? actorAnswer : refusal))
    const guarded = new WorkerKeys({ link: (): Link => mixed.link })
    await guarded.check('good')
    vouch = false
    for (let i = 0; i < 1500; i++) await guarded.check(`junk${i}`)
    assert.equal(mixed.asked.length, 1501)
    assert(
      guarded
        .digests()
        .includes(createHash('sha256').update('good').digest('hex')),
    )
    assert.equal(guarded.digests().length, 101)
    assert.deepEqual(plain(await guarded.check('good')), actorAnswer)
    assert.equal(mixed.asked.length, 1501)
  })

  it('node info: waiting for the master without a link, ok with one', () => {
    const { link } = fakeLink(() => actorAnswer)
    const info = workerNodeInfo({ link: () => undefined, version: '1.3.0' })
    assert.deepEqual(plain(asWorkerNodeInfo(info)), info)
    assert.equal(info.state, 'waitingForMaster')
    assert.deepEqual(info.cli, { oldest: '1.2.0' })
    assert.equal(info.engine, undefined)
    const running = workerNodeInfo({
      link: () => link,
      engine: () => ({ state: 'running', restarts: 2 }),
    })
    assert.equal(running.state, 'ok')
    assert.equal(running.version, version)
    assert.deepEqual(running.engine, { state: 'running', restarts: 2 })
    assert.throws(() => asWorkerNodeInfo({ ...info, role: 'master' }))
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

  it('no key or a bad one is 401; a key the master vouches for reaches the engine as key:<id>', async () => {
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
      error: 'Your role (tester) can only list test devices and leases',
    })
  })

  it('a revoked key is 401', async () => {
    c.master.master!.keys.revoke(localOperator, keys.get('revoked')!.id)
    const reply = await get('/api/v2/test-devices/devices', bearer('revoked'))
    assert.equal(reply.status, 401)
  })

  it('with its master away: a kept answer still serves, any other key is 503; back, 200', async () => {
    const warm = await get('/api/v2/test-devices/devices', bearer('other'))
    assert.equal(warm.status, 200)
    await c.drop('w1', 0, async () => {
      await c.until(() => worker.links!.current() == null, 5000, 'the drop')
      const info = asWorkerNodeInfo(await (await get('/api/v2/node')).json())
      assert.equal(info.state, 'waitingForMaster')
      const away = await get('/api/v2/test-devices/devices', bearer('late'))
      assert.equal(away.status, 503)
      assert.deepEqual(await away.json(), { error: MASTER_AWAY })
      const kept = await get('/api/v2/test-devices/devices', bearer('other'))
      assert.equal(kept.status, 200)
    })
    await c.until(() => worker.links!.current(), 10000, 'the relink')
    const back = await get('/api/v2/test-devices/devices', bearer('late'))
    assert.equal(back.status, 200)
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
      assert.deepEqual(await devices.json(), { error: MASTER_AWAY })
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
