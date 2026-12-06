import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch } from 'undici'
import { MASTER_AWAY } from '../host/deviceTickets.js'
import { READY_TIMEOUT_MS } from '../node/engine.js'
import type { Link } from '../link/link.js'
import type { RunningNode } from '../node/serve.js'
import type { Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { fakeEngineBinary, fakeEngineStarts } from '../test/fakeEngine.js'
import { signClaims, verifyClaims } from './artifacts.js'
import {
  deviceTicketMethods,
  HOST_DEVICE_TICKET,
  InvalidTicket,
  mintDeviceTicket,
  signDeviceTicket,
  TICKET_LIFETIME_S,
  verifyDeviceTicket,
  type DeviceTicketClaims,
} from './deviceTickets.js'
import { policy } from './permissions.js'
import { localOperator } from './roles.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'device-ticket-'),
  )
const insecure = new Agent({ connect: { rejectUnauthorized: false } })

interface Reply {
  status: number
  headers: Headers
  // API responses are read field by field in assertions.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any
  text: string
}

/** A request to a node's listener by its loopback address, redirects not followed. */
async function send(
  node: RunningNode,
  method: string,
  route: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Reply> {
  const base = node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const response = await fetch(base + route, {
    method,
    redirect: 'manual',
    dispatcher: insecure,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    headers: response.headers as unknown as Headers,
    json,
    text,
  }
}

describe('device tickets: signing', () => {
  const pair = generateKeyPairSync('ml-dsa-65')
  const other = generateKeyPairSync('ml-dsa-65')
  const node = 'mldsa65:' + 'n'.repeat(43)
  const now = 1_800_000_000_000
  const claims = (
    more: Partial<DeviceTicketClaims> = {},
  ): DeviceTicketClaims => ({
    sub: 'account:3',
    role: 'developer',
    perms: ['testDevices.read', 'testDevices.lease'],
    node,
    iat: now / 1000,
    exp: now / 1000 + TICKET_LIFETIME_S,
    ...more,
  })
  const refusal = (token: unknown): string => {
    try {
      verifyDeviceTicket(token, pair.publicKey, { node, now })
    } catch (error) {
      assert.ok(error instanceof InvalidTicket)
      return error.message
    }
    return 'accepted'
  }

  it('a ticket verifies with the master’s public key and carries its claims', () => {
    const token = signDeviceTicket(claims(), pair.privateKey)
    assert.match(token, /^mdt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    assert.deepEqual(
      verifyDeviceTicket(token, pair.publicKey, { node, now }),
      claims(),
    )
  })

  it('refuses another key, a tampered payload, a claims token, an expired ticket, another node and a malformed one', () => {
    const token = signDeviceTicket(claims(), pair.privateKey)
    const [tag, , signature] = token.split('.') as [string, string, string]
    const forged = Buffer.from(
      JSON.stringify(claims({ role: 'admin' })),
    ).toString('base64url')
    const grant = signClaims(
      {
        kind: 'download',
        host: 'h',
        key: 'k',
        digest: 'd',
        size: 1,
        expires: now + 60_000,
      } as unknown as Parameters<typeof signClaims>[0],
      pair.privateKey,
    )
    const sixMinutesAgo = now / 1000 - 360
    assert.equal(
      refusal(signDeviceTicket(claims(), other.privateKey)),
      'The device ticket’s signature does not verify',
    )
    assert.equal(
      refusal(`${tag}.${forged}.${signature}`),
      'The device ticket’s signature does not verify',
    )
    assert.equal(refusal(grant), 'The device ticket is malformed')
    assert.equal(
      refusal(`mdt1.${grant}`),
      'The device ticket’s signature does not verify',
    )
    assert.throws(
      () => verifyClaims(token, pair.publicKey, 'download', now),
      /signature does not verify/,
    )
    assert.equal(
      refusal(
        signDeviceTicket(
          claims({ iat: sixMinutesAgo - 300, exp: sixMinutesAgo }),
          pair.privateKey,
        ),
      ),
      'The device ticket has expired',
    )
    assert.equal(
      refusal(signDeviceTicket(claims({ node: 'node-a' }), pair.privateKey)),
      'The device ticket is for another node',
    )
    for (const bad of [
      '',
      'mdt1',
      'mdt1.a',
      'mdt1.a.b.c',
      'mdt2.a.b',
      'mdt1.a b.c',
    ])
      assert.equal(refusal(bad), 'The device ticket is malformed', bad)
    assert.equal(refusal(42), 'No device ticket')
    assert.equal(refusal('x'.repeat(20_000)), 'No device ticket')
    // Signed, but not a ticket's claims.
    for (const payload of [
      'not json',
      JSON.stringify({ ...claims(), sub: 'key:abc' }),
      JSON.stringify({ ...claims(), perms: 'all' }),
      JSON.stringify(null),
    ]) {
      const body = Buffer.from(payload).toString('base64url')
      const signed = sign(
        null,
        Buffer.from('mason-device-ticket-v1\n' + body),
        pair.privateKey,
      ).toString('base64url')
      assert.equal(
        refusal(`mdt1.${body}.${signed}`),
        'The device ticket is malformed',
        payload,
      )
    }
  })
})

describe('device tickets: the master’s and the host’s routes', function () {
  this.timeout(180_000)
  let c: Cluster
  let host: RunningNode
  let worker: RunningNode
  let workerFp: string
  let coWorkerFp: string
  const people = new Map<Role, number>()
  const master = (): NonNullable<RunningNode['master']> => c.master.master!
  /** A master session for a role: its cookie and CSRF proof. */
  const session = (who: Role | number): { cookie: string; csrf: string } => {
    const id = typeof who === 'number' ? who : people.get(who)!
    const { token, session } = master().auth.start(id, '127.0.0.1')
    return { cookie: `__Host-mason-master=${token}`, csrf: session.csrf }
  }
  /** A host session for a role: its cookie and CSRF proof. */
  const hostSession = (who: Role): { cookie: string; csrf: string } => {
    const { token, session } = host.host!.accounts.startSession(
      people.get(who)!,
    )
    return { cookie: `__Host-mason-session=${token}`, csrf: session.csrf }
  }
  const mint = async (
    who: { cookie: string; csrf: string },
    body: unknown,
    node: RunningNode = c.master,
  ): Promise<Reply> =>
    await send(
      node,
      'POST',
      '/api/v2/device-tickets',
      {
        cookie: who.cookie,
        'x-mason-csrf': who.csrf,
        origin: node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:'),
      },
      body,
    )
  const workerUrl = (): string =>
    worker.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')

  before(async () => {
    const dir = root()
    const binary = fakeEngineBinary(path.join(dir, 'bin'))
    c = await cluster(dir, { coWorker: true, engine: { binary } })
    host = await c.startHost('host')
    worker = await c.startWorker({ name: 'w1' })
    workerFp = c.fingerprint('w1')
    coWorkerFp = master().identity.fingerprint
    for (const role of ['tester', 'developer', 'manager'] as const)
      people.set(
        role,
        (
          await master().people.create(localOperator, {
            name: `Ticket ${role}`,
            role,
            emails: [`ticket-${role}@example.test`],
          })
        ).id,
      )
    await c.until(
      () =>
        (
          host
            .host!.cache.db.prepare(
              'SELECT COUNT(*) n FROM accounts WHERE id IN (?,?,?)',
            )
            .get(...people.values()) as { n: number }
        ).n === 3,
      5000,
      'the people on the host',
    )
    // The worker reports its address at its first key sync.
    await c.until(
      () => master().workerAuth.web(workerFp),
      10000,
      'the worker’s address',
    )
    // The co-worker shares the worker's registry name: names are not unique.
    const coWorker = master().registry.get(coWorkerFp)!
    assert.equal(coWorker.role, 'worker')
    await master().registry.assign(workerFp, {
      name: coWorker.name,
      type: '',
      labels: [],
    })
    // Its mesh certificate restarts a node's engine under its mesh name; a
    // test-devices request in that window is 503. The master's and the
    // worker's engines answer the requests below, so each first runs an
    // engine started under its certified name, past its READY.
    for (const [label, node] of [
      ['the master', c.master],
      ['w1', worker],
    ] as const)
      await c.until(
        () => {
          const name = node.mesh.saved()?.name
          const engine = node.engine!
          const { state, pid } = engine.status()
          const argv = fakeEngineStarts(engine.home).find(
            (start) => start.pid === pid,
          )?.argv
          return (
            name != null &&
            state === 'running' &&
            argv?.[argv.indexOf('--name') + 1] === name
          )
        },
        READY_TIMEOUT_MS,
        `${label}’s engine running under its mesh name`,
      )
  })
  after(async () => {
    await c?.close()
  })

  it('a signed-in developer gets a ticket and the address of the worker named by its fingerprint', async () => {
    const reply = await mint(session('developer'), {
      node: workerFp,
      next: '/api/v2/test-devices/devices',
    })
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.headers.get('cache-control'), 'no-store')
    const { ticket, url } = reply.json as { ticket: string; url: string }
    assert.equal(
      url,
      `${master().workerAuth.web(workerFp)!.url}/ticket?t=${ticket}&next=%2Fapi%2Fv2%2Ftest-devices%2Fdevices`,
    )
    assert.equal(url.startsWith(worker.web!.url + '/ticket?'), true)
    const claims = verifyDeviceTicket(ticket, master().identity.publicKey, {
      node: workerFp,
      now: Date.now(),
    })
    assert.equal(claims.sub, `account:${people.get('developer')}`)
    assert.equal(claims.role, 'developer')
    assert.deepEqual(claims.perms, [
      'testDevices.read',
      'testDevices.lease',
      'testDevices.cloud',
    ])
    assert.equal(claims.exp - claims.iat, 300)
    // No next is the worker's /.
    const bare = await mint(session('developer'), { node: workerFp })
    assert.match(bare.json.url, /&next=%2F$/)
  })

  it('GET /api/v2/device-workers: the workers a ticket opens, for a tester on the master and through the host', async () => {
    const expected = [
      {
        meshName: master().registry.get(workerFp)!.meshName,
        fingerprint: workerFp,
        name: master().registry.get(workerFp)!.name,
      },
    ]
    assert.equal(typeof expected[0]!.meshName, 'string')
    const tester = session('tester')
    const listed = await send(c.master, 'GET', '/api/v2/device-workers', {
      cookie: tester.cookie,
    })
    // The host, the in-process co-worker (no address) are left out.
    assert.equal(listed.status, 200, listed.text)
    assert.deepEqual(listed.json, expected)
    // Each listed fingerprint is one the tester may mint a ticket for.
    for (const entry of listed.json as Array<{ fingerprint: string }>)
      assert.equal(
        (await mint(tester, { node: entry.fingerprint })).status,
        200,
      )
    assert.equal(
      (await send(c.master, 'GET', '/api/v2/device-workers')).status,
      401,
    )
    const narrow = master().keys.create(localOperator, {
      name: 'no device reads',
      role: 'developer',
      permissions: ['runs.read'],
    })
    const keyed = await send(c.master, 'GET', '/api/v2/device-workers', {
      authorization: `Bearer ${narrow.token}`,
    })
    assert.equal(keyed.status, 403)
    assert.deepEqual(keyed.json, {
      error: "This key's permission list does not include testDevices.read",
    })
    // Through the host, forwarded to the master, not the engine's pass-through.
    const forwarded = await send(host, 'GET', '/api/v2/device-workers', {
      cookie: hostSession('tester').cookie,
    })
    assert.equal(forwarded.status, 200, forwarded.text)
    assert.deepEqual(forwarded.json, expected)
    // A worker that is not connected is left out.
    await c.drop('w1', 0, async () => {
      await c.until(
        () => master().registry.get(workerFp)?.connected === false,
        5000,
        'w1 to drop',
      )
      const dropped = await send(c.master, 'GET', '/api/v2/device-workers', {
        cookie: tester.cookie,
      })
      assert.deepEqual(dropped.json, [])
    })
    await c.until(
      () => master().registry.get(workerFp)?.connected === true,
      10000,
      'w1 back',
    )
  })

  it('names a worker only by its fingerprint: unknown, removed, a host, a name 404; no address, or none at its last sync, 409; a shared name is no ambiguity', async () => {
    const who = session('developer')
    const w2 = await c.startWorker({
      name: 'w2',
      webOrigin: 'https://w2.example.test',
    })
    const w2Fp = c.fingerprint('w2')
    await c.until(() => master().workerAuth.web(w2Fp), 10000, 'w2’s address')
    // A worker that names its public origin gets tickets there, never at
    // its listener's own address.
    const atOrigin = await mint(who, { node: w2Fp })
    assert.equal(atOrigin.status, 200, atOrigin.text)
    assert(
      (atOrigin.json as { url: string }).url.startsWith(
        'https://w2.example.test/ticket?t=',
      ),
    )
    // A re-sync without a listener (a restart whose port was taken) forgets
    // the address it reported before: 409, never the stale one.
    await w2.links!.current()!.request('worker.sync', { revision: 0 })
    assert.equal(master().workerAuth.web(w2Fp), undefined)
    const unlisted = await mint(who, { node: w2Fp })
    assert.equal(unlisted.status, 409)
    assert.deepEqual(unlisted.json, {
      error: 'The worker has not reported its address',
    })
    master().registry.remove(w2Fp)
    await w2.close()
    const coWorkerName = master().registry.get(coWorkerFp)!.name
    for (const node of [
      'mldsa65:' + 'z'.repeat(43),
      w2Fp,
      c.fingerprint('host'),
      coWorkerName,
      hostname(),
      '',
      42,
    ]) {
      const reply = await mint(who, { node })
      assert.equal(reply.status, 404, String(node))
      assert.deepEqual(reply.json, {
        error: 'No connected worker has that fingerprint',
      })
    }
    // The co-worker has the same name and no listener: 409, not the worker's address.
    const co = await mint(who, { node: coWorkerFp })
    assert.equal(co.status, 409)
    assert.deepEqual(co.json, {
      error: 'The worker has not reported its address',
    })
    const named = await mint(who, { node: workerFp })
    assert.equal(named.status, 200)
    assert.equal(
      master().registry.get(workerFp)!.name,
      master().registry.get(coWorkerFp)!.name,
    )
  })

  it('refuses a key, a role without testDevices.read, and a next that is not a path', async () => {
    const key = master().keys.create(localOperator, {
      name: 'ticket key',
      role: 'admin',
    }).token
    const keyed = await send(
      c.master,
      'POST',
      '/api/v2/device-tickets',
      { authorization: `Bearer ${key}` },
      { node: workerFp },
    )
    assert.equal(keyed.status, 401)
    assert.deepEqual(keyed.json, {
      error:
        'Device tickets are for signed-in people; API keys call /api/v2/test-devices directly',
    })
    const none = await send(c.master, 'POST', '/api/v2/device-tickets', {}, {})
    assert.equal(none.status, 401)
    // A fixture policy where a tester may not read test devices.
    const table = policy as Record<string, Role>
    table['testDevices.read'] = 'developer'
    try {
      const tester = await mint(session('tester'), { node: workerFp })
      assert.equal(tester.status, 403)
      assert.deepEqual(tester.json, {
        error: 'This needs the testDevices.read permission',
      })
    } finally {
      table['testDevices.read'] = 'tester'
    }
    for (const next of ['https://evil.example', '//evil.example', 'x', 7]) {
      const reply = await mint(session('developer'), { node: workerFp, next })
      assert.equal(reply.status, 400, String(next))
      assert.deepEqual(reply.json, { error: 'next must be a path' })
    }
    // Without the session's proof, as for every session write.
    const unproven = await send(
      c.master,
      'POST',
      '/api/v2/device-tickets',
      { cookie: session('developer').cookie },
      { node: workerFp },
    )
    assert.equal(unproven.status, 403)
  })

  it('GET /device-ticket: signed out to sign-in, across sites a hop page, signed in on to the worker', async () => {
    const route = `/device-ticket?node=${encodeURIComponent(workerFp)}&next=%2Fapi%2Fv2%2Ftest-devices%2Fdevices`
    const signedOut = await send(c.master, 'GET', route)
    assert.equal(signedOut.status, 302)
    assert.equal(
      signedOut.headers.get('location'),
      `/sign-in?return=${encodeURIComponent(route)}`,
    )
    assert.equal(
      (
        await send(c.master, 'GET', route, {
          'sec-fetch-site': 'same-origin',
        })
      ).headers.get('location'),
      `/sign-in?return=${encodeURIComponent(route)}`,
    )
    const hop = await send(c.master, 'GET', route + '&x="<b>', {
      'sec-fetch-site': 'cross-site',
    })
    assert.equal(hop.status, 200)
    assert.equal(hop.headers.get('cache-control'), 'no-store')
    assert.equal(hop.headers.get('location'), null)
    assert.match(hop.headers.get('content-type') ?? '', /^text\/html/)
    const escaped = (route + '&x=%22%3Cb%3E')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
    assert.ok(
      hop.text.includes(
        `<meta http-equiv="refresh" content="0;url=${escaped}">`,
      ),
      hop.text,
    )
    assert.doesNotMatch(hop.text, /<script/)
    const who = session('developer')
    for (const site of ['cross-site', 'same-origin']) {
      const signedIn = await send(c.master, 'GET', route, {
        cookie: who.cookie,
        'sec-fetch-site': site,
      })
      assert.equal(signedIn.status, 302, site)
      assert.match(
        signedIn.headers.get('location')!,
        new RegExp(
          `^${worker.web!.url.replace(/[.]/g, '\\.')}/ticket\\?t=mdt1\\.[^&]+&next=%2Fapi%2Fv2%2Ftest-devices%2Fdevices$`,
        ),
      )
    }
    const unknown = await send(c.master, 'GET', '/device-ticket?node=x', {
      cookie: who.cookie,
    })
    assert.equal(unknown.status, 404)
  })

  it('the round trip: signed in, /sign-in returns to /device-ticket, which goes on to the worker’s /ticket and its listing', async () => {
    const route = `/device-ticket?node=${encodeURIComponent(workerFp)}&next=${encodeURIComponent('/api/v2/test-devices/devices')}`
    const who = session('developer')
    const signIn = await send(
      c.master,
      'GET',
      `/sign-in?return=${encodeURIComponent(route)}`,
      { cookie: who.cookie },
    )
    assert.equal(signIn.status, 303)
    assert.equal(signIn.headers.get('location'), route)
    const onward = await send(c.master, 'GET', route, { cookie: who.cookie })
    assert.equal(onward.status, 302)
    const ticketUrl = onward.headers.get('location')!
    // The worker, reached on another site: the ticket becomes its session.
    const opened = await fetch(
      ticketUrl.replace(/\/\/[^:]+:/, '//127.0.0.1:'),
      {
        redirect: 'manual',
        dispatcher: insecure,
        headers: { 'sec-fetch-site': 'cross-site' },
      },
    )
    assert.equal(opened.status, 302)
    assert.equal(opened.headers.get('location'), '/api/v2/test-devices/devices')
    const cookie = opened.headers.get('set-cookie')!.split(';')[0]!
    const listed = await fetch(workerUrl() + '/api/v2/test-devices/devices', {
      dispatcher: insecure,
      headers: { cookie, 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(listed.status, 200)
    assert.deepEqual(
      ((await listed.json()) as { devices: Array<{ id: string }> }).devices.map(
        (device) => device.id,
      ),
      ['mock-1', 'mock-2'],
    )
    const me = (await (
      await fetch(workerUrl() + '/api/v2/session', {
        dispatcher: insecure,
        headers: { cookie },
      })
    ).json()) as { sub: string; csrf: string; permissions: string[] }
    assert.equal(me.sub, `account:${people.get('developer')}`)
    assert.deepEqual(me.permissions, [
      'testDevices.read',
      'testDevices.lease',
      'testDevices.cloud',
    ])
    const lease = await fetch(workerUrl() + '/api/v2/test-devices/leases', {
      method: 'POST',
      dispatcher: insecure,
      headers: {
        cookie,
        origin: workerUrl(),
        'x-mason-csrf': me.csrf,
        'content-type': 'application/json',
      },
      body: '{"device":"mock-1"}',
    })
    assert.equal(lease.status, 200, await lease.text())
  })

  it('/api/v2/test-devices still reaches the engine: the ticket routes shadow nothing under it', async () => {
    const key = master().keys.create(localOperator, {
      name: 'engine key',
      role: 'developer',
    }).token
    const listed = await send(c.master, 'GET', '/api/v2/test-devices/devices', {
      authorization: `Bearer ${key}`,
    })
    assert.equal(listed.status, 200)
    assert.deepEqual(
      (listed.json.devices as Array<{ id: string }>).map((device) => device.id),
      ['mock-1', 'mock-2'],
    )
  })

  it('a host session mints through host.deviceTicket; the master re-checks the account', async () => {
    const who = hostSession('developer')
    const posted = await mint(who, { node: workerFp, next: '/' }, host)
    assert.equal(posted.status, 200, posted.text)
    assert.equal(posted.headers.get('cache-control'), 'no-store')
    const claims = verifyDeviceTicket(
      posted.json.ticket,
      master().identity.publicKey,
      { node: workerFp, now: Date.now() },
    )
    assert.equal(claims.sub, `account:${people.get('developer')}`)
    const got = await send(
      host,
      'GET',
      `/device-ticket?node=${encodeURIComponent(workerFp)}&next=%2Fapi%2Fv2%2Fsession`,
      { cookie: who.cookie },
    )
    assert.equal(got.status, 302)
    assert.match(
      got.headers.get('location')!,
      /\/ticket\?t=mdt1\.[^&]+&next=%2Fapi%2Fv2%2Fsession$/,
    )
    // The master's refusals keep their status.
    assert.equal((await mint(who, { node: 'nope' }, host)).status, 404)
    assert.equal(
      (await mint(who, { node: workerFp, next: '//x' }, host)).status,
      400,
    )
    const unproven = await send(
      host,
      'POST',
      '/api/v2/device-tickets',
      { cookie: who.cookie },
      { node: workerFp },
    )
    assert.equal(unproven.status, 403)
    const keyed = await send(
      host,
      'POST',
      '/api/v2/device-tickets',
      { authorization: 'Bearer x' },
      {},
    )
    assert.equal(keyed.status, 401)
    assert.match(keyed.json.error, /^Device tickets are for signed-in people/)
    assert.equal(
      (await send(host, 'POST', '/api/v2/device-tickets', {}, {})).status,
      401,
    )
    // The master asks its own records: a disabled account is refused.
    const link = host.host!.options.link()!
    const manager = people.get('manager')!
    await master().people.update(localOperator, manager, { disabled: true })
    await assert.rejects(
      link.request(HOST_DEVICE_TICKET, { account: manager, node: workerFp }),
      (error: Error) => {
        assert.deepEqual(JSON.parse(error.message), {
          status: 403,
          error: 'This account cannot open a worker',
        })
        return true
      },
    )
    for (const account of [424242, 'x', null])
      await assert.rejects(
        link.request(HOST_DEVICE_TICKET, { account, node: workerFp }),
        /cannot open a worker/,
      )
  })

  it('only a host asks for host.deviceTicket', () => {
    const handler = deviceTicketMethods(master()).requests![HOST_DEVICE_TICKET]!
    for (const link of [
      { peerRole: 'worker', peer: { fingerprint: workerFp } },
      { peerRole: 'host', peer: { fingerprint: workerFp } },
      { peerRole: 'host' },
    ])
      assert.throws(
        () =>
          handler(
            { account: people.get('developer'), node: workerFp },
            link as unknown as Link,
          ),
        /Only a host asks for this/,
      )
    // Anything but a refusal is the master's own failure.
    assert.throws(() =>
      mintDeviceTicket(
        {
          database: master().database,
          registry: master().registry,
          workerAuth: master().workerAuth,
          identity: { privateKey: 'not a key' as never },
        },
        { role: 'developer', accountId: 1, label: 'account:1' },
        workerFp,
        '/',
      ),
    )
  })

  it('signed out, the host’s /device-ticket goes to its sign-in; with the master away, 503', async () => {
    const route = `/device-ticket?node=${encodeURIComponent(workerFp)}&next=%2F`
    const signedOut = await send(host, 'GET', route)
    assert.equal(signedOut.status, 302)
    assert.equal(
      signedOut.headers.get('location'),
      `/auth/login?return=${encodeURIComponent(route)}`,
    )
    const who = hostSession('developer')
    await c.drop('host', 0, async () => {
      await c.until(
        () => host.host!.options.link() == null,
        5000,
        'the host’s link to drop',
      )
      for (const reply of [
        await mint(who, { node: workerFp }, host),
        await send(host, 'GET', route, { cookie: who.cookie }),
      ]) {
        // The host's own answer: forwardRoutes never saw it.
        assert.equal(reply.status, 503)
        assert.deepEqual(reply.json, { error: MASTER_AWAY })
      }
      // "Open node"'s list is the master's: the forward is 503 too.
      const workers = await send(host, 'GET', '/api/v2/device-workers', {
        cookie: who.cookie,
      })
      assert.equal(workers.status, 503)
    })
  })
})
