import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import { after, before, describe, it } from 'mocha'
import type { Stream } from '../link/link.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type { RunningNode } from '../node/serve.js'
import { CLI_VERSION_HEADER, oldestCliVersion } from '../shared/cliVersion.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { proofLog } from '../test/proofLog.js'
import { version } from '../version.js'
import {
  CliLogins,
  cliLoginRoutes,
  HOST_ORIGIN_UNSET,
  limitKey,
  TooManyLogins,
} from './cliLogin.js'
import {
  isCliLoginAction,
  isCliLoginAnonymous,
  isCliLoginRead,
  isHostSessionRequest,
} from './forward.js'
import { localOperator, type Role } from './roles.js'
import { clearSetting } from './settings.js'

/** The host's public origin, as the master's host setting holds it. */
const HOST_ORIGIN = 'https://builds.example.test'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cli-login-'),
  )

interface Reply {
  status: number
  // API responses are read field by field in assertions.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any
  text: string
}

interface Options {
  body?: unknown
  headers?: Record<string, string>
}

/** A request to `base` (pinned for a node's HTTPS listener), logged to the proof log. */
async function send(
  base: string,
  pin: string | undefined,
  method: string,
  route: string,
  options: Options = {},
): Promise<Reply> {
  const init = {
    method,
    redirect: 'manual' as const,
    headers: {
      ...(options.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  }
  const response =
    pin == null
      ? await fetch(base + route, init)
      : await pinnedFetch(base + route, init, pin)
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  proofLog(`${method} ${route}`, `${response.status} ${text}`)
  return { status: response.status, json, text }
}

/** A node's web listener, by its loopback address. */
const nodeBase = (node: RunningNode): string =>
  node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')

const CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/

describe('mason login: device-code sign-in', function () {
  this.timeout(180_000)
  let c: Cluster
  let host: RunningNode
  // The master's CLI rule is stricter than the host's: it runs two minors on.
  const [major, minor] = version.split('.').map(Number) as [number, number]
  const masterVersion = `${major}.${minor + 2}.0`
  const people = new Map<Role, number>()
  before(async () => {
    c = await cluster(root(), { master: { webVersion: masterVersion } })
    host = await c.startHost('host')
    for (const role of ['tester', 'developer', 'admin'] as const)
      people.set(
        role,
        (
          await master().people.create(localOperator, {
            name: `CLI ${role}`,
            role,
            emails: [`cli-${role}@example.test`],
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
      'all three people on the host',
    )
    // A start through the host names the host's page: its origin is set.
    await master().settings.set(localOperator, 'host', { origin: HOST_ORIGIN })
  })
  after(async () => {
    await c?.close()
  })
  const master = (): NonNullable<RunningNode['master']> => c.master.master!

  /** A master session for a role: its cookie and CSRF proof. */
  const masterSession = (
    who: Role | number,
  ): { cookie: string; csrf: string; id: number } => {
    const id = typeof who === 'number' ? who : people.get(who)!
    const { token, session } = master().auth.start(id, '127.0.0.1')
    return { cookie: `__Host-mason-master=${token}`, csrf: session.csrf, id }
  }

  /**
   * The sign-in routes on their own listener with a clock the test moves:
   * the master's database, keys and sessions, a fresh set of sign-ins.
   */
  const withClock = async (
    body: (app: {
      base: string
      tick: (ms: number) => void
      call: (method: string, route: string, options?: Options) => Promise<Reply>
      /** Calls as a master session of `who`: a role's person, or an account. */
      as: (
        who: Role | number,
        method: string,
        route: string,
        options?: Options,
      ) => Promise<Reply>
      start: (client?: string, address?: string) => Promise<Reply>
      poll: (deviceCode: unknown) => Promise<Reply>
    }) => Promise<void>,
  ): Promise<void> => {
    let clock = Date.now()
    const app = express()
    app.set('trust proxy', 'loopback')
    app.use(cliLoginRoutes(master(), { now: () => clock }))
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = async (
      method: string,
      route: string,
      options: Options = {},
    ): Promise<Reply> => await send(base, undefined, method, route, options)
    try {
      await body({
        base,
        tick: (ms) => {
          clock += ms
        },
        call,
        as: async (who, method, route, options = {}) => {
          const session = masterSession(who)
          return await call(method, route, {
            ...options,
            headers: {
              cookie: session.cookie,
              origin: base,
              'x-mason-csrf': session.csrf,
              ...options.headers,
            },
          })
        },
        start: async (client = 'someone@laptop', address) =>
          await call('POST', '/api/v2/cli/login', {
            body: { client },
            ...(address == null
              ? {}
              : { headers: { 'x-forwarded-for': address } }),
          }),
        poll: async (deviceCode) =>
          await call('POST', '/api/v2/cli/login/token', {
            body: { deviceCode },
          }),
      })
    } finally {
      server.close()
    }
  }

  /** The role a minted key acts as now. */
  const actsAs = (token: string): Role => {
    const key = master().keys.authenticate(token)
    assert(key != null, 'the key authenticates')
    return master().keys.actor(key).role
  }

  it('M3 starts a sign-in with the documented shape, codes and limits', async () => {
    await withClock(async ({ base, start, as }) => {
      const reply = await start('someone@laptop')
      assert.equal(reply.status, 200, reply.text)
      assert.deepEqual(Object.keys(reply.json).sort(), [
        'deviceCode',
        'expiresIn',
        'interval',
        'userCode',
        'verificationUri',
        'verificationUriComplete',
      ])
      assert.match(reply.json.userCode, CODE)
      assert.match(reply.json.deviceCode, /^[A-Za-z0-9_-]{43}$/)
      assert.equal(reply.json.expiresIn, 600)
      assert.equal(reply.json.interval, 5)
      assert.equal(reply.json.verificationUri, `${base}/cli/login`)
      assert.equal(
        reply.json.verificationUriComplete,
        `${base}/cli/login?code=${reply.json.userCode}`,
      )
      // The client label is 1 to 109 characters of text.
      for (const client of ['x'.repeat(110), '', 'a\nb', 42]) {
        const refused = await start(client as string, '10.0.0.2')
        assert.equal(refused.status, 400, JSON.stringify(client))
        assert.match(refused.json.error, /1 to 109 characters/)
      }
      const longest = 'y'.repeat(109)
      const long = await start(longest, '10.0.0.3')
      assert.equal(long.status, 200, long.text)
      const approved = await as(
        'developer',
        'POST',
        `/api/v2/cli/login/${long.json.userCode}/approve`,
      )
      assert.equal(approved.status, 200, approved.text)
      assert.equal(approved.json.key.name, `mason CLI: ${longest}`)
      // Ten starts a minute from one address; the eleventh is 429.
      for (let n = 0; n < 10; n++)
        assert.equal((await start('a@b', '10.0.0.4')).status, 200, `start ${n}`)
      const limited = await start('a@b', '10.0.0.4')
      assert.equal(limited.status, 429)
      assert.match(limited.json.error, /wait a minute/)
      // Another address has its own ten.
      assert.equal((await start('a@b', '10.0.0.5')).status, 200)
    })
  })

  it('M3 the limit is per minute, and the userCode is unique and unambiguous', async () => {
    await withClock(async ({ start, tick }) => {
      const codes = new Set<string>()
      for (let n = 0; n < 10; n++) {
        const reply = await start('a@b', '10.0.1.1')
        assert.match(reply.json.userCode, CODE)
        codes.add(reply.json.userCode)
      }
      assert.equal(codes.size, 10)
      assert.equal((await start('a@b', '10.0.1.1')).status, 429)
      tick(60_001)
      assert.equal((await start('a@b', '10.0.1.1')).status, 200)
    })
  })

  it('M3 the token: pending, slow_down, the key once, denied, expired and unknown', async () => {
    await withClock(async ({ start, poll, tick, as }) => {
      const started = (await start()).json
      const pending = await poll(started.deviceCode)
      assert.equal(pending.status, 400)
      assert.deepEqual(pending.json, { error: 'authorization_pending' })
      // Polled again within the interval.
      tick(4_000)
      assert.deepEqual((await poll(started.deviceCode)).json, {
        error: 'slow_down',
      })
      tick(5_000)
      assert.deepEqual((await poll(started.deviceCode)).json, {
        error: 'authorization_pending',
      })
      const approved = await as(
        'developer',
        'POST',
        `/api/v2/cli/login/${started.userCode}/approve`,
      )
      assert.equal(approved.status, 200, approved.text)
      tick(5_000)
      const token = await poll(started.deviceCode)
      assert.equal(token.status, 200, token.text)
      assert.match(token.json.token, /^mason_v1_[a-f0-9]{32}\./)
      assert.deepEqual(token.json.key, approved.json.key)
      assert.equal(token.json.key.role, 'developer')
      assert.equal(token.json.account, 'CLI developer')
      // Handed over once.
      tick(5_000)
      assert.deepEqual((await poll(started.deviceCode)).json, {
        error: 'expired_token',
      })
      // Denied.
      const denied = (await start()).json
      assert.deepEqual(
        (
          await as(
            'developer',
            'POST',
            `/api/v2/cli/login/${denied.userCode}/deny`,
          )
        ).json,
        { denied: true },
      )
      assert.deepEqual((await poll(denied.deviceCode)).json, {
        error: 'access_denied',
      })
      // Past ten minutes.
      const old = (await start()).json
      tick(600_000)
      assert.deepEqual((await poll(old.deviceCode)).json, {
        error: 'expired_token',
      })
      assert.equal(
        (
          await as(
            'developer',
            'POST',
            `/api/v2/cli/login/${old.userCode}/approve`,
          )
        ).status,
        404,
      )
      // Unknown, or no code at all.
      for (const code of ['nope', undefined, 7])
        assert.deepEqual((await poll(code)).json, { error: 'expired_token' })
    })
  })

  it('M3 GET names the client, address and times, and whether the viewer may approve', async () => {
    await withClock(async ({ start, as, call }) => {
      const started = (await start('someone@laptop', '10.0.2.1')).json
      const route = `/api/v2/cli/login/${started.userCode}`
      const read = await as('developer', 'GET', route)
      assert.equal(read.status, 200, read.text)
      assert.equal(read.json.client, 'someone@laptop')
      assert.equal(read.json.address, '10.0.2.1')
      assert.equal(read.json.expiresAt - read.json.createdAt, 600_000)
      assert.equal(read.json.canApprove, true)
      assert.equal((await as('tester', 'GET', route)).json.canApprove, false)
      // The code reads in either case.
      assert.equal((await as('admin', 'GET', route.toLowerCase())).status, 200)
      const unknown = await as(
        'developer',
        'GET',
        '/api/v2/cli/login/ABCD-EFGH',
      )
      assert.equal(unknown.status, 404)
      assert.deepEqual(unknown.json, {
        error:
          'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.',
      })
      // A person, not a key, and never anonymous.
      assert.equal((await call('GET', route)).status, 401)
      const key = master().keys.create(localOperator, {
        role: 'admin',
        name: 'not a person',
      }).token
      const byKey = await call('GET', route, {
        headers: { authorization: `Bearer ${key}` },
      })
      assert.equal(byKey.status, 401)
      assert.match(byKey.json.error, /an API key cannot/)
      assert.equal(
        (
          await call('POST', `${route}/approve`, {
            headers: { authorization: `Bearer ${key}` },
          })
        ).status,
        401,
      )
    })
  })

  it('M3 approving needs a session and its proof, makes a personal key of the approver’s role, and is audited', async () => {
    await withClock(async ({ start, as, call, poll, tick, base }) => {
      const started = (await start('someone@laptop', '10.0.3.1')).json
      const route = `/api/v2/cli/login/${started.userCode}/approve`
      assert.equal((await call('POST', route)).status, 401)
      const session = masterSession('developer')
      const noProof = await call('POST', route, {
        headers: { cookie: session.cookie, origin: base },
      })
      assert.equal(noProof.status, 403)
      assert.equal(
        (
          await call('POST', route, {
            headers: {
              cookie: session.cookie,
              origin: 'https://evil.example',
              'x-mason-csrf': session.csrf,
            },
          })
        ).status,
        403,
      )
      const approved = await call('POST', route, {
        headers: {
          cookie: session.cookie,
          origin: base,
          'x-mason-csrf': session.csrf,
        },
      })
      assert.equal(approved.status, 200, approved.text)
      assert.equal(approved.json.approved, true)
      assert.equal(approved.json.key.role, 'developer')
      assert.equal(approved.json.key.name, 'mason CLI: someone@laptop')
      const row = master()
        .database.db.prepare(
          'SELECT creator,created_by,role,expires_at,projects,branches FROM api_keys WHERE id=?',
        )
        .get(approved.json.key.id) as Record<string, unknown>
      assert.deepEqual(
        { ...row },
        {
          creator: session.id,
          created_by: `account:${session.id}`,
          role: 'developer',
          expires_at: null,
          projects: '[]',
          branches: '[]',
        },
      )
      const audit = master()
        .database.db.prepare(
          "SELECT actor,via,target FROM audit WHERE action='cli.login' ORDER BY id DESC LIMIT 1",
        )
        .get() as { actor: number; via: string; target: string }
      assert.equal(audit.actor, session.id)
      assert.equal(audit.via, `account:${session.id}`)
      assert.deepEqual(JSON.parse(audit.target), {
        key: approved.json.key.id,
        client: 'someone@laptop',
        address: '10.0.3.1',
      })
      // Used: approving again is 404.
      assert.equal((await as('developer', 'POST', route)).status, 404)
      tick(5_000)
      const token = (await poll(started.deviceCode)).json.token as string
      assert.equal(actsAs(token), 'developer')
      // An admin's sign-in makes an admin key.
      const adminStart = (await start('admin@laptop', '10.0.3.2')).json
      const adminKey = await as(
        'admin',
        'POST',
        `/api/v2/cli/login/${adminStart.userCode}/approve`,
      )
      assert.equal(adminKey.json.key.role, 'admin')
      tick(5_000)
      assert.equal(
        actsAs((await poll(adminStart.deviceCode)).json.token),
        'admin',
      )
    })
  })

  it('M3 a tester approves nothing, can deny, and a demoted approver’s key acts as tester', async () => {
    await withClock(async ({ start, as, poll, tick }) => {
      const started = (await start('tess@laptop', '10.0.4.1')).json
      const route = `/api/v2/cli/login/${started.userCode}`
      const refused = await as('tester', 'POST', `${route}/approve`)
      assert.equal(refused.status, 403)
      assert.deepEqual(refused.json, {
        error:
          'Your role (tester) cannot make API keys; ask a developer or an administrator to approve this sign-in',
      })
      assert.deepEqual((await poll(started.deviceCode)).json, {
        error: 'authorization_pending',
      })
      assert.equal((await as('tester', 'POST', `${route}/deny`)).status, 200)
      tick(5_000)
      assert.deepEqual((await poll(started.deviceCode)).json, {
        error: 'access_denied',
      })
      assert.equal((await as('tester', 'POST', `${route}/deny`)).status, 404)
      // A developer who is demoted later: the key follows their role.
      const demoted = await master().people.create(localOperator, {
        name: 'CLI demoted',
        role: 'developer',
        emails: ['cli-demoted@example.test'],
      })
      const later = (await start('dev@laptop', '10.0.4.2')).json
      assert.equal(
        (
          await as(
            demoted.id,
            'POST',
            `/api/v2/cli/login/${later.userCode}/approve`,
          )
        ).status,
        200,
      )
      tick(5_000)
      const token = (await poll(later.deviceCode)).json.token as string
      assert.equal(actsAs(token), 'developer')
      await master().people.update(localOperator, demoted.id, {
        role: 'tester',
      })
      assert.equal(actsAs(token), 'tester')
    })
  })

  /** A request to the master's own listener, from a client address (loopback trusts its forwarded-for). */
  const toMaster = async (
    method: string,
    route: string,
    options: Options & { from?: string } = {},
  ): Promise<Reply> =>
    await send(
      nodeBase(c.master),
      c.master.web!.certificate?.pin,
      method,
      route,
      {
        ...options,
        headers: {
          ...(options.from == null ? {} : { 'x-forwarded-for': options.from }),
          ...options.headers,
        },
      },
    )
  /** A request to the host's listener, from a client address. */
  const toHost = async (
    method: string,
    route: string,
    options: Options & { from?: string } = {},
  ): Promise<Reply> =>
    await send(nodeBase(host), host.web!.certificate?.pin, method, route, {
      ...options,
      headers: {
        ...(options.from == null ? {} : { 'x-forwarded-for': options.from }),
        ...options.headers,
      },
    })
  /** A host session for a role's person: its cookie and proof, from the host's own origin. */
  const hostSession = (
    role: Role,
  ): { headers: Record<string, string>; id: number } => {
    const id = people.get(role)!
    const { token, session } = host.host!.accounts.startSession(id)
    return {
      id,
      headers: {
        cookie: `__Host-mason-session=${token}`,
        origin: nodeBase(host),
        'x-mason-csrf': session.csrf,
      },
    }
  }

  it('M3 the master serves the sign-in on its listener, and verificationUri follows the master setting', async () => {
    const started = await toMaster('POST', '/api/v2/cli/login', {
      body: { client: 'someone@laptop' },
      from: '10.1.0.1',
    })
    assert.equal(started.status, 200, started.text)
    assert.equal(
      started.json.verificationUri,
      `${nodeBase(c.master)}/cli/login`,
    )
    await master().settings.set(localOperator, 'master', {
      origin: 'https://mason.example.test',
    })
    try {
      const named = await toMaster('POST', '/api/v2/cli/login', {
        body: { client: 'someone@laptop' },
        from: '10.1.0.1',
      })
      assert.equal(
        named.json.verificationUri,
        'https://mason.example.test/cli/login',
      )
      assert.equal(
        named.json.verificationUriComplete,
        `https://mason.example.test/cli/login?code=${named.json.userCode}`,
      )
      // Approved with the master session, through the real listener.
      const session = masterSession('developer')
      const route = `/api/v2/cli/login/${named.json.userCode}`
      assert.equal(
        (await toMaster('GET', route, { headers: { cookie: session.cookie } }))
          .json.address,
        '10.1.0.1',
      )
      const approved = await toMaster('POST', `${route}/approve`, {
        headers: {
          cookie: session.cookie,
          origin: nodeBase(c.master),
          'x-mason-csrf': session.csrf,
        },
      })
      assert.equal(approved.status, 200, approved.text)
    } finally {
      clearSetting(master().settings, localOperator, 'master')
    }
    // The page is a signed-in page; signed out it goes to sign-in and back.
    const page = await toMaster('GET', '/cli/login?code=ABCD-EFGH')
    assert.equal(page.status, 303)
    const signedIn = await send(
      nodeBase(c.master),
      c.master.web!.certificate?.pin,
      'GET',
      '/cli/login?code=ABCD-EFGH',
      { headers: { cookie: masterSession('tester').cookie } },
    )
    assert.equal(signedIn.status, 200)
  })

  it('M3 through the host: start and token reach the master, a host session reads and approves with its proof, and the address is the client’s', async () => {
    const started = await toHost('POST', '/api/v2/cli/login', {
      body: { client: 'host@laptop' },
      from: '10.2.0.1',
    })
    assert.equal(started.status, 200, started.text)
    assert.match(started.json.userCode, CODE)
    const route = `/api/v2/cli/login/${started.json.userCode}`
    const poll = async (): Promise<Reply> =>
      await toHost('POST', '/api/v2/cli/login/token', {
        body: { deviceCode: started.json.deviceCode },
        from: '10.2.0.1',
      })
    assert.deepEqual((await poll()).json, { error: 'authorization_pending' })
    const dev = hostSession('developer')
    // A read needs the session and no proof: a browser sends no Origin on a same-origin GET.
    assert.equal((await toHost('GET', route)).status, 401)
    const read = await toHost('GET', route, {
      headers: { cookie: dev.headers.cookie! },
    })
    assert.equal(read.status, 200, read.text)
    assert.equal(read.json.address, '10.2.0.1')
    assert.equal(read.json.client, 'host@laptop')
    assert.equal(read.json.canApprove, true)
    // Approve needs the host's proof and its own origin.
    assert.equal(
      (
        await toHost('POST', `${route}/approve`, {
          headers: { cookie: dev.headers.cookie!, origin: nodeBase(host) },
        })
      ).status,
      403,
    )
    assert.equal(
      (
        await toHost('POST', `${route}/approve`, {
          headers: { ...dev.headers, origin: 'https://evil.example' },
        })
      ).status,
      403,
    )
    const approved = await toHost('POST', `${route}/approve`, {
      headers: dev.headers,
    })
    assert.equal(approved.status, 200, approved.text)
    assert.equal(approved.json.key.role, 'developer')
    const row = master()
      .database.db.prepare('SELECT creator,created_by FROM api_keys WHERE id=?')
      .get(approved.json.key.id) as { creator: number; created_by: string }
    assert.deepEqual(
      { ...row },
      {
        creator: dev.id,
        created_by: `host:${dev.id}`,
      },
    )
    const audit = master()
      .database.db.prepare(
        "SELECT via,target FROM audit WHERE action='cli.login' ORDER BY id DESC LIMIT 1",
      )
      .get() as { via: string; target: string }
    assert.equal(audit.via, `host:${dev.id}`)
    assert.equal(JSON.parse(audit.target).address, '10.2.0.1')
    await new Promise((resolve) => setTimeout(resolve, 5_100))
    const token = await poll()
    assert.equal(token.status, 200, token.text)
    assert.equal(actsAs(token.json.token), 'developer')
    // The key is the host session's person's.
    assert.equal(token.json.account, 'CLI developer')
    // A tester's host session: no approval, but a deny.
    const denied = (
      await toHost('POST', '/api/v2/cli/login', {
        body: { client: 'tess@laptop' },
        from: '10.2.0.2',
      })
    ).json
    const tester = hostSession('tester')
    const testerRoute = `/api/v2/cli/login/${denied.userCode}`
    assert.equal(
      (
        await toHost('GET', testerRoute, {
          headers: { cookie: tester.headers.cookie! },
        })
      ).json.canApprove,
      false,
    )
    assert.equal(
      (
        await toHost('POST', `${testerRoute}/approve`, {
          headers: tester.headers,
        })
      ).status,
      403,
    )
    assert.deepEqual(
      (await toHost('POST', `${testerRoute}/deny`, { headers: tester.headers }))
        .json,
      { denied: true },
    )
    // A host session still makes no key otherwise.
    const keys = await toHost('POST', '/api/v2/keys', {
      body: { role: 'developer' },
      headers: dev.headers,
    })
    assert.equal(keys.status, 403)
    assert.match(keys.json.error, /A host session may only/)
  })

  it('M3 through the host each client address has its own limit, and verificationUri is the host’s origin', async () => {
    const start = async (from: string): Promise<Reply> =>
      await toHost('POST', '/api/v2/cli/login', {
        body: { client: 'a@b' },
        from,
      })
    for (let n = 0; n < 10; n++) {
      assert.equal((await start('10.3.0.1')).status, 200, `first ${n}`)
      assert.equal((await start('10.3.0.2')).status, 200, `second ${n}`)
    }
    assert.equal((await start('10.3.0.1')).status, 429)
    assert.equal((await start('10.3.0.2')).status, 429)
    // Neither setting: a forwarded start has no page a browser can open
    // (its Host is the API socket's), so it is refused, saying what to set,
    // and starts nothing.
    clearSetting(master().settings, localOperator, 'host')
    const unset = await start('10.3.0.3')
    assert.equal(unset.status, 409, unset.text)
    assert.equal(unset.json.error, HOST_ORIGIN_UNSET)
    assert.match(unset.json.error, /mason settings set host/)
    // No host setting: the master's.
    await master().settings.set(localOperator, 'master', {
      origin: 'https://mason.example.test',
    })
    try {
      assert.equal(
        (await start('10.3.0.3')).json.verificationUri,
        'https://mason.example.test/cli/login',
      )
      await master().settings.set(localOperator, 'host', {
        origin: 'https://builds.example.test',
      })
      const viaHost = await start('10.3.0.3')
      assert.equal(
        viaHost.json.verificationUri,
        'https://builds.example.test/cli/login',
      )
      // A direct start still names the master.
      assert.equal(
        (
          await toMaster('POST', '/api/v2/cli/login', {
            body: { client: 'a@b' },
            from: '10.3.0.4',
          })
        ).json.verificationUri,
        'https://mason.example.test/cli/login',
      )
    } finally {
      await master().settings.set(localOperator, 'host', {
        origin: HOST_ORIGIN,
      })
      clearSetting(master().settings, localOperator, 'master')
    }
  })

  it('M3 the master takes only the two sign-in paths anonymously from the host, and judges the CLI the host forwarded', async () => {
    const answer = async (
      params: unknown,
    ): Promise<{ status?: number; body?: string; aborted?: string }> => {
      const chunks: Buffer[] = []
      let aborted: string | undefined
      await master().forwarder.forward(params, {
        write: async (chunk: Buffer) => {
          chunks.push(chunk)
        },
        end: () => undefined,
        abort: (reason: string) => {
          aborted = reason
        },
      } as unknown as Stream)
      if (aborted != null) return { aborted }
      const text = Buffer.concat(chunks).toString()
      const end = text.indexOf('\n')
      return {
        status: JSON.parse(text.slice(0, end)).status,
        body: text.slice(end + 1),
      }
    }
    for (const [method, route] of [
      ['GET', '/api/v2/projects'],
      ['POST', '/api/v2/keys'],
      ['GET', '/api/v2/cli/login/ABCD-EFGH'],
      ['POST', '/api/v2/cli/login/ABCD-EFGH/approve'],
    ] as const)
      assert.match(
        (await answer({ method, path: route })).aborted ?? '',
        /needs an API key or a host session/,
        route,
      )
    const anonymous = await answer({
      method: 'POST',
      path: '/api/v2/cli/login',
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ client: 'x@y' })).toString('base64'),
      address: '10.4.0.1',
    })
    assert.equal(anonymous.status, 200, anonymous.body)
    // The master's rule is stricter than the host's: the host passes this
    // CLI, and the master refuses what it forwards.
    const cli = version
    assert.equal(oldestCliVersion(masterVersion), `${major}.${minor + 1}.0`)
    const key = master().keys.create(localOperator, {
      role: 'developer',
      name: 'forwarded gate',
    }).token
    // The host's own gate passes it: no key, so the host's own 401.
    assert.equal(
      (
        await toHost('GET', '/api/v2/projects', {
          headers: { [CLI_VERSION_HEADER]: cli },
        })
      ).status,
      401,
    )
    const refused = await toHost('GET', '/api/v2/projects', {
      headers: { authorization: `Bearer ${key}`, [CLI_VERSION_HEADER]: cli },
    })
    assert.equal(refused.status, 426, refused.text)
    assert.deepEqual(refused.json, {
      error: `This mason CLI (${cli}) is older than the oldest master ${masterVersion} accepts (${major}.${minor + 1}.0). Run \`mason update\`.`,
      oldest: `${major}.${minor + 1}.0`,
      version: masterVersion,
    })
    assert.equal(
      (
        await toHost('GET', '/api/v2/projects', {
          headers: {
            authorization: `Bearer ${key}`,
            [CLI_VERSION_HEADER]: `${major}.${minor + 1}.0`,
          },
        })
      ).status,
      200,
    )
    // The master's own node description names its rule.
    assert.equal(
      (await toMaster('GET', '/api/v2/node')).json.cli.oldest,
      `${major}.${minor + 1}.0`,
    )
  })

  it('M3 the forwarder’s rules: the sign-in reads, actions and anonymous paths', () => {
    assert(isCliLoginRead('GET', '/api/v2/cli/login/ABCD-EFGH'))
    assert(isCliLoginRead('GET', '/api/v2/cli/login/ABCD-EFGH?x=1'))
    assert(!isCliLoginRead('GET', '/api/v2/cli/login/token'))
    assert(!isCliLoginRead('GET', '/api/v2/cli/login'))
    assert(!isCliLoginRead('POST', '/api/v2/cli/login/ABCD-EFGH'))
    assert(!isCliLoginRead('GET', '/api/v2/cli/login/ABCD-EFGH/approve'))
    assert(isCliLoginAction('POST', '/api/v2/cli/login/ABCD-EFGH/approve'))
    assert(isCliLoginAction('POST', '/api/v2/cli/login/ABCD-EFGH/deny'))
    assert(!isCliLoginAction('GET', '/api/v2/cli/login/ABCD-EFGH/deny'))
    assert(!isCliLoginAction('POST', '/api/v2/cli/login/ABCD-EFGH/other'))
    assert(isCliLoginAnonymous('POST', '/api/v2/cli/login'))
    assert(isCliLoginAnonymous('POST', '/api/v2/cli/login/token'))
    assert(!isCliLoginAnonymous('GET', '/api/v2/cli/login'))
    assert(!isCliLoginAnonymous('POST', '/api/v2/cli/login/ABCD-EFGH/approve'))
    assert(isHostSessionRequest('POST', '/api/v2/cli/login/ABCD-EFGH/approve'))
    assert(isHostSessionRequest('POST', '/api/v2/runs'))
    assert(!isHostSessionRequest('POST', '/api/v2/keys'))
  })
})

describe('CliLogins: the sign-ins kept in memory', () => {
  it('M3 a flood of starts drops the oldest sign-in, a denied one first, and never refuses every address', () => {
    const logins = new CliLogins(() => 1_000_000)
    const first = logins.start('a@b', '10.1.0.0')
    const denied = logins.start('a@b', '10.1.0.1')
    logins.denied(denied)
    for (let n = 2; n < 1000; n++)
      logins.start('a@b', `10.1.${n >> 8}.${n & 255}`)
    // Full: a real start still works, and the denied sign-in makes room.
    const real = logins.start('someone@laptop', '192.0.2.1')
    assert.deepEqual(logins.poll(denied.deviceCode), { error: 'expired_token' })
    assert.equal(logins.pending(first.userCode), first)
    assert.equal(logins.pending(real.userCode), real)
    // With none finished, the oldest pending one goes.
    logins.start('someone@laptop', '192.0.2.2')
    assert.equal(logins.pending(first.userCode), undefined)
    assert.equal(logins.pending(real.userCode), real)
  })

  it('M3 a flood after an approval keeps the approved sign-in until its CLI polls', () => {
    let clock = 1_000_000
    const logins = new CliLogins(() => clock)
    const approved = logins.start('a@b', '10.3.0.0')
    const pending = logins.start('a@b', '10.3.0.1')
    const token = {
      token: 'mason_v1_x.y',
      key: { id: 'k', name: 'mason CLI: a@b', role: 'developer' as const },
      account: 'paul',
    }
    logins.approved(approved, token)
    for (let n = 2; n < 1000; n++)
      logins.start('a@b', `10.3.${n >> 8}.${n & 255}`)
    // Full, with the approved sign-in the oldest: the oldest pending one goes.
    logins.start('someone@laptop', '192.0.2.1')
    logins.start('someone@laptop', '192.0.2.2')
    assert.equal(logins.pending(pending.userCode), undefined)
    clock += 5_000
    assert.deepEqual(logins.poll(approved.deviceCode), { token })
    // Handed over once, it is gone.
    assert.deepEqual(logins.poll(approved.deviceCode), {
      error: 'expired_token',
    })
  })

  it('M3 with every kept sign-in approved, a start drops the oldest approved one', () => {
    const logins = new CliLogins(() => 1_000_000)
    const token = {
      token: 'mason_v1_x.y',
      key: { id: 'k', name: 'mason CLI: a@b', role: 'developer' as const },
      account: 'paul',
    }
    const all = []
    for (let n = 0; n < 1000; n++) {
      const login = logins.start('a@b', `10.4.${n >> 8}.${n & 255}`)
      logins.approved(login, token)
      all.push(login)
    }
    logins.start('someone@laptop', '192.0.2.1')
    assert.deepEqual(logins.poll(all[0]!.deviceCode), {
      error: 'expired_token',
    })
    assert.deepEqual(logins.poll(all[1]!.deviceCode), { token })
  })

  it('M3 a sign-in approved or denied in its last seconds still answers the next poll', () => {
    let clock = 1_000_000
    const logins = new CliLogins(() => clock)
    const approved = logins.start('a@b', '10.2.0.1')
    const denied = logins.start('a@b', '10.2.0.2')
    clock += 597_000
    const token = {
      token: 'mason_v1_x.y',
      key: { id: 'k', name: 'mason CLI: a@b', role: 'developer' as const },
      account: 'paul',
    }
    logins.approved(approved, token)
    logins.denied(denied)
    clock += 5_000
    assert.deepEqual(logins.poll(approved.deviceCode), { token })
    assert.deepEqual(logins.poll(denied.deviceCode), { error: 'access_denied' })
    // The grace is short: a sign-in nobody polls still goes.
    const late = logins.start('a@b', '10.2.0.3')
    clock += 597_000
    logins.denied(late)
    clock += 31_000
    assert.deepEqual(logins.poll(late.deviceCode), { error: 'expired_token' })
  })

  it('M3 counts an IPv6 address’s starts by its /64, with a message that says how long to wait', () => {
    const logins = new CliLogins(() => 1_000_000)
    for (let n = 1; n <= 10; n++) logins.start('a@b', `2001:db8:1:2::${n}`)
    assert.throws(
      () => logins.start('a@b', '2001:db8:1:2:ffff:ffff:ffff:ffff'),
      (error: unknown) =>
        error instanceof TooManyLogins &&
        error.message ===
          'Too many sign-ins from this address; wait a minute and run mason login again',
    )
    logins.start('a@b', '2001:db8:1:3::1')
    for (const [address, key] of [
      ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
      ['2001:0DB8:0001:0002:0:0:0:9', '2001:db8:1:2::/64'],
      ['::1', '0:0:0:0::/64'],
      ['fe80::1:2:3:4', 'fe80:0:0:0::/64'],
      ['10.0.0.1', '10.0.0.1'],
      ['via host', 'via host'],
    ])
      assert.equal(limitKey(address!), key, address)
  })
})
