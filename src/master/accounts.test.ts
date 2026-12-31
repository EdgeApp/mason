import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type express from 'express'
import { after, before, describe, it } from 'mocha'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
  type ArgonParameters,
} from '../auth/passwordProtocol.js'
import type { Stream } from '../link/link.js'
import { controlRequest } from '../node/control.js'
import { nodeMain, type MainIO } from '../node/main.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { LOCKOUT, MasterAuth, SetupGate, SignInRefused } from './auth.js'
import { MasterDatabase } from './database.js'
import { createPasswordRecord } from './passwords.js'
import {
  asForwardRequest,
  isAccountChange,
  isRunAction,
  isRunRead,
} from './forward.js'
import { policy, type Action } from './permissions.js'
import { localOperator, roles, type Role } from './roles.js'
import { masterApp } from './web.js'
import { seedSecret } from '../test/secrets.js'
import { assertShell } from '../test/webShell.js'
import { NO_HOST_ERROR } from '../shared/api/index.js'
import { ProviderError, type CloudProvider } from './cloud/digitalocean.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const quiet = (): void => undefined
const cliIO = (): MainIO & { lines: string[] } => {
  const lines: string[] = []
  return {
    lines,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    system: (): never => {
      throw new Error('unused')
    },
    stopped: async () => undefined,
    program: () => [],
  }
}
const parameters = (salt: string): ArgonParameters =>
  clientParameters(salt.repeat(16), DEFAULT_PASSWORD_COSTS)
const newPassword = async (
  password: string,
  salt = 'a1',
): Promise<{ clientHash: string; clientParameters: ArgonParameters }> => {
  const p = parameters(salt)
  return {
    clientHash: await clientPasswordHash(password, p),
    clientParameters: p,
  }
}

interface Reply {
  status: number
  json: Json
  text: string
  headers: { get: (name: string) => string | null }
}
/** A request to a node's web listener with an optional session cookie, CSRF proof and origin. */
async function request(
  node: RunningNode,
  method: string,
  route: string,
  options: {
    body?: unknown
    cookie?: string
    csrf?: string
    origin?: string
    bearer?: string
  } = {},
): Promise<Reply> {
  const url = node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const response = await pinnedFetch(
    url + route,
    {
      method,
      redirect: 'manual',
      headers: {
        ...(options.body === undefined
          ? {}
          : { 'content-type': 'application/json' }),
        ...(options.cookie == null ? {} : { cookie: options.cookie }),
        ...(options.csrf == null ? {} : { 'x-mason-csrf': options.csrf }),
        ...(options.origin == null ? {} : { origin: options.origin }),
        ...(options.bearer == null
          ? {}
          : { authorization: `Bearer ${options.bearer}` }),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    },
    node.web!.certificate?.pin,
  )
  const text = await response.text()
  let json: Json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text, headers: response.headers }
}
const sessionCookie = (reply: Reply): string => {
  const set = reply.headers.get('set-cookie') ?? ''
  const match = /__Host-mason-master=([^;]+)/.exec(set)
  assert(match != null, `no session cookie in ${set}`)
  return `__Host-mason-master=${match[1]}`
}

/**
 * The suite's DigitalOcean: every call is refused as the real API refuses
 * the fake key the cloud-budget test stores, so no request leaves the
 * machine. It records each call.
 */
const refusedCalls: string[] = []
const refusingDigitalOcean = new Proxy({} as CloudProvider, {
  get: (_target, name): unknown =>
    name === 'then' || name === 'supportsSnapshots'
      ? undefined
      : async (): Promise<never> => {
          refusedCalls.push(String(name))
          throw new ProviderError(
            'DigitalOcean GET /v2/account: 401 Unable to authenticate you',
            'auth',
          )
        },
})

describe('Master sign-in, setup, people and permissions', function () {
  this.timeout(180_000)
  let c: Cluster
  let host: RunningNode
  const admin = localOperator
  before(async () => {
    c = await cluster(root('accounts-'), {
      masterOptions: { cloud: { provider: () => refusingDigitalOcean } },
    })
    host = await c.startHost('host')
  })
  after(async () => {
    await c?.close()
  })
  const master = (): NonNullable<RunningNode['master']> => c.master.master!
  const origin = (): string =>
    c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')

  /** Signs a username in through the API the browser uses. */
  const signIn = async (
    username: string,
    password: string,
  ): Promise<{ reply: Reply; cookie?: string; csrf?: string }> => {
    const p = await request(c.master, 'POST', '/api/v2/session/parameters', {
      body: { username },
    })
    assert.equal(p.status, 200, p.text)
    const reply = await request(c.master, 'POST', '/api/v2/session', {
      body: {
        username,
        clientHash: await clientPasswordHash(password, p.json),
      },
    })
    if (reply.status !== 200) return { reply }
    return { reply, cookie: sessionCookie(reply), csrf: reply.json.csrf }
  }

  it('U13.1 signs in with the client-hash protocol, a Secure host-only session cookie and CSRF on changes', async () => {
    // Unknown usernames get stable decoy parameters, different per name.
    const decoy = await request(
      c.master,
      'POST',
      '/api/v2/session/parameters',
      {
        body: { username: 'nobody' },
      },
    )
    const again = await request(
      c.master,
      'POST',
      '/api/v2/session/parameters',
      {
        body: { username: 'Nobody' },
      },
    )
    const other = await request(
      c.master,
      'POST',
      '/api/v2/session/parameters',
      {
        body: { username: 'someone' },
      },
    )
    assert.deepEqual(decoy.json, again.json)
    assert.notEqual(decoy.json.salt, other.json.salt)
    // Raw passwords are refused before anything is checked.
    const raw = await request(c.master, 'POST', '/api/v2/session', {
      body: { username: 'paul', password: 'Correct-Horse-9' },
    })
    assert.equal(raw.status, 400)
    assert.match(raw.json.error, /client password hash/)
    assert.equal((await signIn('paul', 'Wrong-Horse-9')).reply.status, 401)
    assert.equal((await signIn('nobody', 'Correct-Horse-9')).reply.status, 401)
    const { reply, cookie, csrf } = await signIn('paul', 'Correct-Horse-9')
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.role, 'admin')
    const set = reply.headers.get('set-cookie')!
    assert.match(set, /__Host-mason-master=/)
    assert.match(set, /; Path=\//)
    assert.match(set, /; HttpOnly/)
    assert.match(set, /; Secure/)
    assert.match(set, /; SameSite=Strict/)
    assert.doesNotMatch(set, /Domain=/)
    const me = await request(c.master, 'GET', '/api/v2/session', { cookie })
    assert.equal(me.json.role, 'admin')
    // A session reads without a proof and changes nothing without one.
    assert.equal(
      (await request(c.master, 'GET', '/api/v2/keys', { cookie })).status,
      200,
    )
    const body = { role: 'tester', name: 'from a session' }
    assert.equal(
      (
        await request(c.master, 'POST', '/api/v2/keys', {
          cookie,
          body,
          origin: origin(),
        })
      ).status,
      403,
    )
    assert.equal(
      (
        await request(c.master, 'POST', '/api/v2/keys', {
          cookie,
          body,
          csrf,
          origin: 'https://evil.example',
        })
      ).status,
      403,
    )
    assert.equal(
      (
        await request(c.master, 'POST', '/api/v2/keys', {
          cookie,
          body,
          csrf,
          origin: origin(),
        })
      ).status,
      201,
    )
    // The pages need the session; the session ends at sign-out.
    assert.equal((await request(c.master, 'GET', '/')).status, 303)
    assert.equal((await request(c.master, 'GET', '/projects')).status, 303)
    // Projects & apps is the web app's: it reads the session and the status.
    const home = await request(c.master, 'GET', '/projects', { cookie })
    assertShell(home)
    const viewer = (
      await request(c.master, 'GET', '/api/v2/session', { cookie })
    ).json
    assert.deepEqual([viewer.name, viewer.role], ['paul', 'admin'])
    assert.match(
      (await request(c.master, 'GET', '/api/v2/notifications', { cookie }))
        .text,
      /This master is not backed up/,
    )
    // Only the password workers may run WebAssembly: sign-in is the web
    // app's shell, which starts its worker and compiles nothing itself.
    assert.doesNotMatch(
      home.headers.get('content-security-policy')!,
      /wasm-unsafe-eval/,
    )
    const signInPage = await request(c.master, 'GET', '/sign-in')
    assertShell(signInPage)
    // The old pages' worker is gone; the shell names the hashed one.
    assert.equal(
      (await request(c.master, 'GET', '/assets/password-worker.js')).status,
      404,
    )
    const worker = /name="mason-password-worker" content="([^"]+)"/.exec(
      signInPage.text,
    )![1]!
    const bundle = await request(c.master, 'GET', worker)
    assert.equal(bundle.status, 200)
    assert.match(bundle.headers.get('content-type')!, /javascript/)
    assert.match(
      bundle.headers.get('content-security-policy')!,
      /'wasm-unsafe-eval'/,
    )
    assert.equal(
      (
        await request(c.master, 'DELETE', '/api/v2/session', {
          cookie,
          csrf,
          origin: origin(),
        })
      ).status,
      200,
    )
    assert.equal(
      (await request(c.master, 'GET', '/api/v2/session', { cookie })).status,
      401,
    )
  })

  it('U13.1 locks an account after repeated failures and refuses during the lock without checking', async () => {
    await master().people.create(admin, {
      emails: ['person1@example.test'],
      name: 'Lock',
      username: 'lock',
      role: 'developer',
      password: await newPassword('Lock-Horse-9'),
    })
    assert.equal((await signIn('lock', 'Lock-Horse-9')).reply.status, 200)
    for (let attempt = 0; attempt < LOCKOUT.account; attempt++)
      assert.equal((await signIn('lock', 'Wrong-Horse-9')).reply.status, 401)
    const locked = (await signIn('lock', 'Lock-Horse-9')).reply
    assert.equal(locked.status, 429)
    assert(locked.json.retryAt > Date.now())
    // Other accounts still sign in from the same address.
    assert.equal((await signIn('paul', 'Correct-Horse-9')).reply.status, 200)
  })

  it('U13.1 locks an address, expires locks and sessions, and ends sessions on a permission change', async () => {
    let clock = 1_000_000
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock,
    )
    const auth = new MasterAuth(database)
    database.db
      .prepare(
        "INSERT INTO accounts(name,username,password,role,created_at) VALUES('a','a',?,'admin',0)",
      )
      .run(
        await createPasswordRecord(
          await clientPasswordHash('Right-Horse-9', parameters('b2')),
          parameters('b2'),
        ),
      )
    const wrong = { username: 'a', clientHash: '11'.repeat(32) }
    for (let attempt = 0; attempt < LOCKOUT.address; attempt++)
      await assert.rejects(
        auth.signIn({ ...wrong, username: `user${attempt}` }, '10.0.0.9'),
        (error: unknown) =>
          error instanceof SignInRefused && error.retryAt == null,
      )
    await assert.rejects(
      auth.signIn(wrong, '10.0.0.9'),
      (error: unknown) =>
        error instanceof SignInRefused &&
        error.retryAt === clock + LOCKOUT.lockMs,
    )
    // Another address is not locked; the lock ends after its time.
    await assert.rejects(auth.signIn(wrong, '10.0.0.10'), /wrong/)
    clock += LOCKOUT.lockMs + 1
    await assert.rejects(auth.signIn(wrong, '10.0.0.9'), /wrong/)
    // Sessions end on expiry and on a permission change.
    const started = auth.start(1, '10.0.0.9')
    assert.equal(auth.session(started.token)?.role, 'admin')
    database.db
      .prepare('UPDATE accounts SET permission_version=permission_version+1')
      .run()
    assert.equal(auth.session(started.token), undefined)
    const next = auth.start(1, '10.0.0.9')
    clock += 15 * 24 * 60 * 60 * 1000
    assert.equal(auth.session(next.token), undefined)
    assert.equal(auth.session('short'), undefined)
    auth.signOut(undefined)
    auth.prune()
    assert.equal(
      database.db.prepare('SELECT COUNT(*) n FROM sign_in_failures').get()!.n,
      0,
    )
  })

  it('U13.2 the setup code gate doubles its wait after each wrong guess and refuses guesses during it', () => {
    let clock = 0
    const gate = new SetupGate(
      () => '123456',
      () => clock,
    )
    assert.equal(gate.waitUntil(), 0)
    const refused = (guess: unknown): number | undefined => {
      try {
        gate.check(guess)
        return undefined
      } catch (error) {
        return (error as SignInRefused).retryAt
      }
    }
    assert.equal(refused('000000'), 5000)
    // The right code during the wait is refused without being checked.
    assert.equal(refused('123456'), 5000)
    clock = 5000
    assert.equal(refused('111111'), 15_000)
    clock = 15_000
    assert.equal(refused('not a code'), 35_000)
    clock = 35_000
    assert.equal(refused('123456'), undefined)
    // A restart makes a new gate, with no wait.
    assert.equal(
      new SetupGate(
        () => '654321',
        () => clock,
      ).waitUntil(),
      0,
    )
    assert.throws(() => new SetupGate(() => undefined).check('123456'))
  })

  it('U13.2 first-run page: the setup code makes the first admin, then setup is gone and everything needs a session or key', async function () {
    this.timeout(60_000)
    const data = path.join(root('setup-'), 'master')
    const node = await startNode(
      { role: 'master', data, port: 0, listen: '127.0.0.1', heartbeatMs: 0 },
      quiet,
    )
    try {
      // Setup and restore are the web app's (its node info says setup is needed).
      assertShell(await request(node, 'GET', '/'))
      assert.equal(
        (await request(node, 'GET', '/api/v2/node')).json.setupNeeded,
        true,
      )
      // Before the first account: every page leads to setup.
      assert.equal(
        (await request(node, 'GET', '/sign-in')).headers.get('location'),
        '/',
      )
      assert.equal(
        (await request(node, 'GET', '/backups')).headers.get('location'),
        '/',
      )
      assert.equal(
        (await request(node, 'GET', '/elsewhere')).headers.get('location'),
        '/',
      )
      const code = (await import('node:fs'))
        .readFileSync(path.join(data, 'setup-code'), 'utf8')
        .trim()
      const account = {
        username: 'owner',
        ...(await newPassword('Owner-Horse-9')),
      }
      const wrong = await request(node, 'POST', '/api/setup', {
        body: { ...account, code: code === '000000' ? '111111' : '000000' },
      })
      assert.equal(wrong.status, 429)
      const wait = wrong.json.retryAt as number
      assert(wait > Date.now() + 4000)
      const early = await request(node, 'POST', '/api/setup', {
        body: { ...account, code },
      })
      assert.equal(early.status, 429)
      assert.equal(early.json.retryAt, wait)
      assert.equal(
        (await request(node, 'GET', '/api/setup')).json.waitUntil,
        wait,
      )
      await new Promise((resolve) =>
        setTimeout(resolve, wait - Date.now() + 50),
      )
      const created = await request(node, 'POST', '/api/setup', {
        body: { ...account, code },
      })
      assert.equal(created.status, 201, created.text)
      const cookie = sessionCookie(created)
      assert.equal(existsSync(path.join(data, 'setup-code')), false)
      assert.equal(
        node.master!.people.person(created.json.accountId)!.role,
        'admin',
      )
      assert.deepEqual((await request(node, 'GET', '/api/setup')).json, {
        configured: true,
      })
      assert.equal(
        (
          await request(node, 'POST', '/api/setup', {
            body: { ...account, code },
          })
        ).status,
        404,
      )
      const signedOut = await request(node, 'GET', '/')
      assert.equal(signedOut.status, 303)
      assert.equal(signedOut.headers.get('location'), '/sign-in')
      assert.equal((await request(node, 'GET', '/backups')).status, 303)
      assert.equal((await request(node, 'GET', '/api/v2/projects')).status, 401)
      assertShell(await request(node, 'GET', '/sign-in'))
      assertShell(await request(node, 'GET', '/sign-in?signed_out=1'))
      assert.equal(
        (await request(node, 'GET', '/api/v2/node')).json.setupNeeded,
        false,
      )
      // A master with no host yet opens Projects & apps (the web app's) for
      // developers and up; the backup notice is among its notifications.
      assertShell(await request(node, 'GET', '/', { cookie }))
      assert.match(
        (await request(node, 'GET', '/api/v2/notifications', { cookie })).text,
        /This master is not backed up/,
      )
      // Testers, and everyone's Install apps and Devices, hear installs come
      // from a host: the pages answer the web app's shell, their JSON 503.
      const someone = async (
        role: Role,
      ): Promise<{ cookie: string; csrf: string }> => {
        const person = await node.master!.people.create(localOperator, {
          name: `A ${role}`,
          emails: [`${role}@lone.example.test`],
          role,
        })
        const started = node.master!.auth.start(person.id, '127.0.0.1')
        return {
          cookie: `__Host-mason-master=${started.token}`,
          csrf: started.session.csrf,
        }
      }
      const tester = await someone('tester')
      const developer = await someone('developer')
      for (const [who, route] of [
        [tester, '/'],
        [tester, '/apps'],
        [tester, '/devices'],
        [developer, '/apps'],
        [developer, `/apps/1`],
        [developer, '/apps/1/branches/bWFzdGVy'],
        [developer, '/devices'],
        [developer, `/devices/complete/${'A'.repeat(43)}`],
      ] as const)
        assertShell(await request(node, 'GET', route, { cookie: who.cookie }))
      for (const route of [
        '/api/v2/catalog/apps',
        '/api/v2/catalog/apps/1',
        '/api/v2/devices',
      ]) {
        const reply = await request(node, 'GET', route, {
          cookie: tester.cookie,
        })
        assert.equal(reply.status, 503, route)
        assert.deepEqual(reply.json, { error: NO_HOST_ERROR }, route)
      }
      assertShell(await request(node, 'GET', '/', { cookie: developer.cookie }))
      assertShell(
        await request(node, 'GET', '/projects', { cookie: tester.cookie }),
        404,
      )
      // Nothing can be installed without a host, nor a grant's file fetched.
      const install = await request(
        node,
        'POST',
        '/api/v2/catalog/builds/1/install',
        {
          cookie: tester.cookie,
          csrf: tester.csrf,
          origin: node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:'),
        },
      )
      assert.deepEqual(
        [install.status, install.json],
        [503, { error: NO_HOST_ERROR }],
      )
      assert.equal(
        (await request(node, 'GET', `/install/${'A'.repeat(43)}/artifact`))
          .status,
        503,
      )
      assertShell(await request(node, 'GET', '/backups', { cookie }))
      assert.equal(
        (await request(node, 'GET', '/api/v2/settings/backup', { cookie })).json
          .configured,
        false,
      )
      assert.equal(
        (await request(node, 'GET', '/sign-in', { cookie })).status,
        303,
      )
      // Signed in already, sign-in goes on to a device ticket, and to / otherwise.
      for (const [from, to] of [
        ['/device-ticket?node=w', '/device-ticket?node=w'],
        ['/projects', '/'],
      ] as const) {
        const reply = await request(
          node,
          'GET',
          `/sign-in?return=${encodeURIComponent(from)}`,
          { cookie },
        )
        assert.equal(reply.status, 303, from)
        assert.equal(reply.headers.get('location'), to, from)
      }
    } finally {
      await node.close()
    }
  })

  it('U13.3/U13.14 people: roles, plain emails, disabling, and the last enabled admin', async () => {
    const people = master().people
    const mia = await people.create(admin, {
      emails: ['person2@example.test', 'Mia@Example.test', 'mia@example.test'],
      name: 'Mia',
      username: 'mia',
      role: 'manager',
      password: await newPassword('Mia-Horse-9'),
    })
    // Lower-cased, without repeats, in order, and confirmed when an admin sets them.
    assert.deepEqual(mia.emails, [
      { email: 'person2@example.test', confirmed: true },
      { email: 'mia@example.test', confirmed: true },
    ])
    await assert.rejects(
      people.create(admin, {
        emails: ['person3@example.test', 'MIA@example.test'],
        name: 'Copy',
      }),
      /That email address belongs to someone else/,
    )
    // The fields emails replaced are refused by name.
    for (const old of [
      { email: 'old@example.test' },
      { addresses: { google: 'old@example.test' } },
    ])
      await assert.rejects(
        people.create(admin, { name: 'Old', ...old }),
        /email and addresses are gone: send emails/,
      )
    await assert.rejects(
      people.create(admin, {
        name: 'Many',
        emails: Array.from({ length: 11 }, (_, n) => `m${n}@example.test`),
      }),
      /at most 10 email addresses/,
    )
    await assert.rejects(
      people.create(admin, { name: 'Bad', emails: 'bad@example.test' }),
      /emails is a list of email addresses/,
    )
    await assert.rejects(
      people.create(admin, {
        emails: ['person4@example.test'],
        name: 'Raw',
        username: 'raw',
        password: 'secret',
      }),
      /client password hash/,
    )
    await assert.rejects(people.create(admin, {}), /name or a username/)
    await assert.rejects(
      people.create(admin, { name: 'No mail' }),
      /needs a username or an email address/,
    )
    // An email is enough for a password.
    assert.equal(
      (
        await people.create(admin, {
          emails: ['person5@example.test'],
          name: 'p',
          password: await newPassword('Password-1x'),
        })
      ).password,
      true,
    )
    await assert.rejects(
      people.create(admin, {
        emails: ['person6@example.test'],
        username: 'mia',
      }),
      /username is taken/,
    )
    // A manager may not add, remove or re-role people.
    const managerActor = {
      role: 'manager' as const,
      accountId: mia.id,
      label: 'm',
    }
    await assert.rejects(
      people.create(managerActor, {
        emails: ['person7@example.test'],
        name: 'X',
      }),
      /Not allowed for the manager role/,
    )
    assert.equal(
      people.list(managerActor).some((p) => p.id === mia.id),
      true,
    )
    // Replacing the list keeps the order given and audits what moved.
    const db = master().database.db
    const replaced = await people.update(admin, mia.id, {
      emails: ['mia@team.test', 'mia@example.test'],
    })
    assert.deepEqual(
      replaced.emails.map((entry) => entry.email),
      ['mia@team.test', 'mia@example.test'],
    )
    assert.deepEqual(
      db
        .prepare(
          "SELECT action,target FROM audit WHERE action LIKE 'person.email.%' AND target LIKE ? ORDER BY id",
        )
        .all(`${mia.id} %`)
        .map((row) => [row.action, row.target]),
      [
        ['person.email.add', `${mia.id} mia@team.test`],
        ['person.email.remove', `${mia.id} person2@example.test`],
      ],
    )
    await assert.rejects(
      people.update(admin, mia.id, { confirmEmails: ['other@example.test'] }),
      /not one of this person's addresses/,
    )
    // Each change bumps the permission version, which ends sessions.
    const { cookie } = await signIn('mia', 'Mia-Horse-9')
    const changed = await people.update(admin, mia.id, { role: 'developer' })
    assert.equal(changed.permissionVersion, replaced.permissionVersion + 1)
    assert.equal(
      (await request(c.master, 'GET', '/api/v2/session', { cookie })).status,
      401,
    )
    // An admin removing an address that was never confirmed leaves her
    // signed in: she could not have signed in with it (review 4.3).
    const self = { role: 'developer' as const, accountId: mia.id, label: 's' }
    const still = await signIn('mia', 'Mia-Horse-9')
    const pending = await people.update(self, mia.id, {
      emails: [...changed.emails.map((entry) => entry.email), 'mia@new.test'],
    })
    assert.equal(
      pending.emails.find((entry) => entry.email === 'mia@new.test')?.confirmed,
      false,
    )
    const unconfirmed = await people.update(admin, mia.id, {
      emails: changed.emails.map((entry) => entry.email),
    })
    assert.equal(unconfirmed.permissionVersion, pending.permissionVersion)
    assert.equal(
      (
        await request(c.master, 'GET', '/api/v2/session', {
          cookie: still.cookie,
        })
      ).status,
      200,
    )
    // Someone may change their own password, and only that.
    await people.update(self, mia.id, {
      password: await newPassword('Mia-Horse-10'),
    })
    await assert.rejects(
      people.update(self, mia.id, { role: 'admin' }),
      /Not allowed/,
    )
    assert.equal((await signIn('mia', 'Mia-Horse-10')).reply.status, 200)
    await people.update(admin, mia.id, { disabled: true })
    assert.equal((await signIn('mia', 'Mia-Horse-10')).reply.status, 401)
    // The last enabled admin.
    const paul = people.list(admin).find((p) => p.username === 'paul')!
    for (const change of [{ role: 'manager' }, { disabled: true }])
      await assert.rejects(
        people.update(admin, paul.id, change),
        /last enabled admin/,
      )
    assert.throws(() => people.remove(admin, paul.id), /last enabled admin/)
    const second = await people.create(admin, {
      emails: ['person8@example.test'],
      name: 'Ada',
      role: 'admin',
    })
    await people.update(admin, second.id, { role: 'tester' })
    await assert.rejects(
      people.update(admin, paul.id, { role: 'manager' }),
      /last enabled admin/,
    )
    // Removing someone keeps the row for the audit history and revokes their keys.
    const key = master().keys.create(
      { role: 'admin', accountId: second.id, label: `account:${second.id}` },
      { role: 'tester' },
    )
    people.remove(admin, second.id)
    assert.equal(people.person(second.id), undefined)
    assert.equal(master().keys.get(key.id)!.revoked, true)
    assert.throws(() => people.remove(admin, second.id), /No such person/)
    await assert.rejects(people.update(admin, 9999, {}), /No such person/)
    assert.throws(() => people.get(admin, 9999), /No such person/)
    assert.equal(people.get(self, mia.id).id, mia.id)
    // The people API maps the same rules to status codes.
    const list = await c.api('GET', '/api/v2/people')
    assert(list.json.some((p: Json) => p.username === 'paul'))
    assert.equal(
      (await c.api('PUT', `/api/v2/people/${paul.id}`, { role: 'tester' }))
        .status,
      409,
    )
    assert.equal((await c.api('GET', '/api/v2/people/0')).status, 404)
    const made = await c.api('POST', '/api/v2/people', {
      emails: ['via-api@example.test'],
      name: 'Via API',
      role: 'tester',
    })
    assert.equal(made.status, 201)
    assert.equal(
      (await c.api('GET', `/api/v2/people/${made.json.id}`)).json.name,
      'Via API',
    )
    assert.equal(
      (await c.api('DELETE', `/api/v2/people/${made.json.id}`)).status,
      200,
    )
  })

  it('M2.1 a username is optional with an email; a password signs in by username or any confirmed email', async () => {
    const people = master().people
    // Signs in by `identifier`, as this release's pages send it.
    const signInAs = async (
      identifier: string,
      password: string,
    ): Promise<{ reply: Reply; cookie?: string }> => {
      const p = await request(c.master, 'POST', '/api/v2/session/parameters', {
        body: { identifier },
      })
      assert.equal(p.status, 200, p.text)
      const reply = await request(c.master, 'POST', '/api/v2/session', {
        body: {
          identifier,
          clientHash: await clientPasswordHash(password, p.json),
        },
      })
      return reply.status === 200
        ? { reply, cookie: sessionCookie(reply) }
        : { reply }
    }
    const nora = await people.create(admin, {
      name: 'Nora',
      emails: ['nora@example.test', 'nora2@example.test'],
      password: await newPassword('Nora-Horse-9'),
    })
    assert.equal(nora.username, undefined)
    for (const identifier of [
      'nora@example.test',
      'NORA2@Example.test',
      ' nora@example.test ',
    ])
      assert.equal(
        (await signInAs(identifier, 'Nora-Horse-9')).reply.status,
        200,
        identifier,
      )
    assert.equal(
      (await signInAs('nora@example.test', 'Wrong-Horse-9')).reply.json.error,
      'The username or password is wrong',
    )
    // An unknown email gets stable decoy parameters, like an unknown username.
    const decoy = async (identifier: string): Promise<unknown> =>
      (
        await request(c.master, 'POST', '/api/v2/session/parameters', {
          body: { identifier },
        })
      ).json
    assert.deepEqual(
      await decoy('nobody@example.test'),
      await decoy('NOBODY@example.test'),
    )
    assert.notDeepEqual(
      await decoy('nobody@example.test'),
      await decoy('somebody@example.test'),
    )
    assert.equal(
      (
        await request(c.master, 'POST', '/api/v2/session/parameters', {
          body: { identifier: 'not an@email' },
        })
      ).status,
      400,
    )
    // A username, or emails, or both; never neither.
    const uma = await people.create(admin, {
      name: 'Uma',
      username: 'uma',
      password: await newPassword('Uma-Horse-9'),
    })
    assert.deepEqual(uma.emails, [])
    assert.equal((await signInAs('uma', 'Uma-Horse-9')).reply.status, 200)
    await assert.rejects(
      people.create(admin, { name: 'Nobody' }),
      /needs a username or an email address/,
    )
    await assert.rejects(
      people.update(admin, uma.id, { username: null }),
      /needs a username or an email address/,
    )
    await assert.rejects(
      people.update(admin, uma.id, { username: '' }),
      /A username is 1–64/,
    )
    const cleared = await people.update(admin, nora.id, { username: 'nora' })
    assert.equal(cleared.username, 'nora')
    assert.equal(
      (await people.update(admin, nora.id, { username: null })).username,
      undefined,
    )
    // Lockouts follow the account whichever identifier fails.
    const tries = await people.create(admin, {
      name: 'Locked',
      emails: ['locked@example.test'],
      username: 'locked',
      password: await newPassword('Lock-Horse-9'),
    })
    for (let n = 0; n < LOCKOUT.account; n++)
      await signInAs('locked@example.test', 'Wrong-Horse-9')
    assert.equal((await signInAs('locked', 'Lock-Horse-9')).reply.status, 429)
    assert.ok(tries.id > 0)
    // The address's failures would lock later tests out too.
    master().database.db.prepare('DELETE FROM sign_in_failures').run()
  })

  it('M2.2 people change their own name and emails and stay signed in; what they add waits for an admin', async () => {
    const people = master().people
    const tess = await people.create(admin, {
      name: 'Tess',
      role: 'tester',
      emails: ['tess.self@example.test'],
      password: await newPassword('Tess-Horse-9'),
    })
    const other = await people.create(admin, {
      name: 'Other',
      emails: ['other.self@example.test'],
    })
    const self = { role: 'tester' as const, accountId: tess.id, label: 't' }
    const { cookie } = await signIn('tess.self@example.test', 'Tess-Horse-9')
    const renamed = await people.update(self, tess.id, {
      name: 'Tess Renamed',
      emails: ['tess.self@example.test', 'tess.claim@example.test'],
    })
    assert.equal(renamed.name, 'Tess Renamed')
    assert.equal(renamed.permissionVersion, tess.permissionVersion)
    assert.deepEqual(renamed.emails, [
      { email: 'tess.self@example.test', confirmed: true },
      { email: 'tess.claim@example.test', confirmed: false },
    ])
    // Still signed in.
    assert.equal(
      (await request(c.master, 'GET', '/api/v2/session', { cookie })).status,
      200,
    )
    // The unconfirmed address signs nobody in.
    assert.equal(
      (await signIn('tess.claim@example.test', 'Tess-Horse-9')).reply.status,
      401,
    )
    // Not their role, username or confirmations, nor anyone else.
    for (const change of [
      { role: 'admin' },
      { username: 'tess' },
      { confirmEmails: ['tess.claim@example.test'] },
    ])
      await assert.rejects(people.update(self, tess.id, change), /Not allowed/)
    await assert.rejects(
      people.update(self, other.id, { name: 'Mine' }),
      /Not allowed/,
    )
    // An admin may not clear the username of someone whose emails are all
    // unconfirmed: they could not sign in at all (review 1.harness-review.3).
    const only = await people.create(admin, {
      name: 'Only Username',
      username: 'onlyuser',
      password: await newPassword('Only-Horse-9'),
    })
    await people.update(
      { role: 'tester', accountId: only.id, label: 'o' },
      only.id,
      { emails: ['only.claim@example.test'] },
    )
    await assert.rejects(
      people.update(admin, only.id, { username: null }),
      /Keep a confirmed email or a username/,
    )
    // Someone who already has neither (an import, a migration's dropped
    // duplicate) can still be disabled or re-roled (review 2.harness-review.2).
    master()
      .database.db.prepare('UPDATE accounts SET username=NULL WHERE id=?')
      .run(only.id)
    master()
      .database.db.prepare('DELETE FROM account_emails WHERE account_id=?')
      .run(only.id)
    assert.equal(
      (await people.update(admin, only.id, { disabled: true })).disabled,
      true,
    )
    // Their own last confirmed email stays while they have no username.
    await assert.rejects(
      people.update(self, tess.id, { emails: ['tess.claim@example.test'] }),
      /Keep a confirmed email or a username/,
    )
    // Another person's confirmed address is refused; an admin takes over a claim.
    await assert.rejects(
      people.update(self, tess.id, {
        emails: ['tess.self@example.test', 'other.self@example.test'],
      }),
      /belongs to someone else/,
    )
    const given = await people.update(admin, other.id, {
      emails: ['other.self@example.test', 'tess.claim@example.test'],
    })
    assert.deepEqual(given.emails.at(-1), {
      email: 'tess.claim@example.test',
      confirmed: true,
    })
    assert.deepEqual(
      people.get(admin, tess.id).emails.map((entry) => entry.email),
      ['tess.self@example.test'],
    )
    // An admin confirms an address the person added.
    await people.update(self, tess.id, {
      emails: ['tess.self@example.test', 'tess.second@example.test'],
    })
    const confirmed = await people.update(admin, tess.id, {
      confirmEmails: ['tess.second@example.test'],
    })
    assert.deepEqual(confirmed.emails.at(-1), {
      email: 'tess.second@example.test',
      confirmed: true,
    })
    assert.equal(
      (await signIn('tess.second@example.test', 'Tess-Horse-9')).reply.status,
      200,
    )
    // An admin taking an address away ends the person's sessions; a role
    // change does too.
    const removed = await people.update(admin, tess.id, {
      emails: ['tess.self@example.test'],
    })
    assert.equal(removed.permissionVersion, confirmed.permissionVersion + 1)
    assert.equal(
      (await request(c.master, 'GET', '/api/v2/session', { cookie })).status,
      401,
    )
    const promoted = await people.update(admin, tess.id, { role: 'developer' })
    assert.equal(promoted.permissionVersion, removed.permissionVersion + 1)
    // Renaming someone else keeps their sessions.
    const kept = await people.update(admin, tess.id, { name: 'Tess Again' })
    assert.equal(kept.permissionVersion, promoted.permissionVersion)
    // An open-admission sign-in with a verified email takes it from a claim.
    await people.update(self, tess.id, {
      emails: ['tess.self@example.test', 'owner@example.test'],
    })
    const owner = people.admit('first', {
      name: 'Owner',
      email: 'owner@example.test',
    })
    assert.notEqual(owner, tess.id)
    assert.deepEqual(people.get(admin, owner).emails, [
      { email: 'owner@example.test', confirmed: true },
    ])
    assert.deepEqual(
      people.get(admin, tess.id).emails.map((entry) => entry.email),
      ['tess.self@example.test'],
    )
    // Each takeover is recorded as whoever did it: the sign-in, or the admin.
    const takeover = (email: string): unknown =>
      master()
        .database.db.prepare(
          "SELECT via FROM audit WHERE action='person.email.remove' AND target=? ORDER BY id DESC LIMIT 1",
        )
        .get(`${tess.id} ${email}`)?.via
    assert.equal(takeover('owner@example.test'), 'first sign-in')
    assert.equal(takeover('tess.claim@example.test'), admin.label)
  })

  it('U13.12 groups decide which apps a tester sees on the host, within a second', async () => {
    const people = master().people
    const repo = c.repo('fixtures/groups')
    master().saveProject(admin, 'groups', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
      apps: [
        { bundleId: 'test.groups.one', name: 'One', platforms: ['ios'] },
        { bundleId: 'test.groups.two', name: 'Two', platforms: ['ios'] },
      ],
    })
    const app = (slug: string): number =>
      Number(
        master()
          .database.db.prepare('SELECT id FROM apps WHERE slug=?')
          .get(slug)!.id,
      )
    const tess = await people.create(admin, {
      emails: ['person9@example.test', 'tess@example.test'],
      name: 'Tess',
      role: 'tester',
    })
    const scope = (): ReadonlySet<number> | 'all' | undefined =>
      host
        .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
        .get(tess.id) == null
        ? undefined
        : host.host!.cache.scope(tess.id)
    await c.until(() => scope(), 2000, 'the tester on the host')
    assert.deepEqual([...(scope() as Set<number>)], [])
    const one = people.createGroup(admin, {
      name: 'Testers one',
      apps: [app('test.groups.one')],
      members: [tess.id],
    })
    const two = people.createGroup(admin, {
      name: 'Testers two',
      apps: [app('test.groups.two')],
    })
    await c.until(
      () => (scope() as Set<number>).size === 1,
      1000,
      'the group on the host',
    )
    assert.deepEqual([...(scope() as Set<number>)], [app('test.groups.one')])
    people.updateGroup(admin, two.id, { members: [tess.id] })
    await c.until(() => (scope() as Set<number>).size === 2, 1000, 'the union')
    people.updateGroup(admin, one.id, { apps: [] })
    await c.until(
      () => (scope() as Set<number>).size === 1,
      1000,
      'an app removed',
    )
    people.removeGroup(admin, two.id)
    await c.until(
      () => (scope() as Set<number>).size === 0,
      1000,
      'the group removed',
    )
    assert.throws(
      () => people.createGroup(admin, { name: 'Testers one' }),
      /exists/,
    )
    assert.throws(() => people.createGroup(admin, {}), /needs a name/)
    assert.throws(
      () =>
        people.updateGroup(admin, one.id, {
          name: 'Testers one',
          members: [424242],
        }),
      /No person/,
    )
    assert.throws(() => people.updateGroup(admin, 9999, {}), /No such group/)
    assert.throws(() => people.removeGroup(admin, 9999), /No such group/)
    assert.throws(
      () => people.createGroup(admin, { name: 'Bad', apps: [424242] }),
      /No app/,
    )
    people.createGroup(admin, { name: 'Other name' })
    assert.throws(
      () => people.updateGroup(admin, one.id, { name: 'Other name' }),
      /exists/,
    )
    people.updateGroup(admin, one.id, { name: 'Renamed' })
    // Developers, managers and admins see every app.
    const dev = await people.create(admin, {
      emails: ['person10@example.test'],
      name: 'Dev',
      role: 'developer',
    })
    await c.until(
      () =>
        host
          .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(dev.id),
      2000,
      'the developer on the host',
    )
    assert.equal(host.host!.cache.scope(dev.id), 'all')
    const groups = await c.api('GET', '/api/v2/groups')
    assert(groups.json.some((group: Json) => group.name === 'Renamed'))
    const made = await c.api('POST', '/api/v2/groups', { name: 'API group' })
    assert.equal(made.status, 201)
    assert.equal(
      (
        await c.api('PUT', `/api/v2/groups/${made.json.id}`, {
          name: 'API group 2',
        })
      ).json.name,
      'API group 2',
    )
    assert.equal(
      (await c.api('DELETE', `/api/v2/groups/${made.json.id}`)).status,
      200,
    )
  })

  /** Every API route of the master, as the express app registers it. */
  const routes = (): Array<{ method: string; path: string }> => {
    const app = masterApp({
      role: 'master',
      testEndpoints: false,
      configured: () => true,
      master: master(),
    })
    const out: Array<{ method: string; path: string }> = []
    const walk = (stack: Json[]): void => {
      for (const layer of stack) {
        if (layer.route != null) {
          for (const method of Object.keys(layer.route.methods))
            if (String(layer.route.path).startsWith('/api/'))
              out.push({ method: method.toUpperCase(), path: layer.route.path })
        } else if (layer.handle?.stack != null) walk(layer.handle.stack)
      }
    }
    walk((app as express.Express & { router: { stack: Json[] } }).router.stack)
    return out
  }

  it('U5.2 the Settings form creates a key: the token once, never in the list; no upload keys', async () => {
    const developer = await c.api('POST', '/api/v2/keys', {
      name: 'from the page',
      role: 'developer',
      apps: '',
    })
    assert.equal(developer.status, 201, developer.text)
    assert.match(developer.json.token, /^mason_v1_[0-9a-f]{32}\./)
    assert.equal(developer.json.token.slice(9, 41), developer.json.id)
    // The cluster publishes only through ctx.publish: no upload role.
    assert.match(
      (
        await c.api('POST', '/api/v2/keys', {
          name: 'uploads',
          role: 'upload',
        })
      ).json.error,
      /Expected a role: admin, manager, developer or tester/,
    )
    const listed = (await c.api('GET', '/api/v2/keys')).json as Json[]
    const mine = listed.find((key) => key.id === developer.json.id)!
    assert.equal(mine.name, 'from the page')
    assert.equal(mine.token, undefined)
    assert.equal(mine.hash, undefined)
    assert(!JSON.stringify(listed).includes(developer.json.token))
  })

  it('U6.2/U6.3 Settings cards save their part of an area and keep the rest as stored', async () => {
    // Host: an empty worker address is left out by the form, and accepted.
    const host = await c.api('PUT', '/api/v2/settings/host', {
      origin: 'https://builds.example.test',
    })
    assert.equal(host.status, 200, host.text)
    assert.equal(host.json.workerOrigin, undefined)
    const cluster = await c.api('PUT', '/api/v2/settings/cluster', {
      offlineGraceHours: 48,
    })
    assert.equal(cluster.status, 200, cluster.text)
    assert.equal(cluster.json.offlineGraceHours, 48)
    assert.match(
      (
        await c.api('PUT', '/api/v2/settings/host', {
          origin: 'http://insecure.example.test',
        })
      ).json.error,
      /https/i,
    )
    // Cloud budget: the pools stored at the moment of the save stay.
    const master = c.master.master!
    const pools = [
      {
        name: 'p1',
        type: 'linux-x86',
        account: 'digitalocean',
        region: 'sfo3',
        size: 's-1vcpu-1gb',
        image: 'ubuntu-24-04-x64',
      },
    ]
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'digitalocean',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'c'.repeat(64),
        },
      ],
    })
    await master.settings.set(localOperator, 'cloud', { pools })
    const budget = await c.api('PUT', '/api/v2/settings/cloud/budget', {
      monthlyBudget: 75,
    })
    assert.equal(budget.status, 200, budget.text)
    const cloud = master.settings.value('cloud') as Json
    assert.equal(cloud.monthlyBudget, 75)
    assert.deepEqual(
      cloud.pools.map((pool: Json) => pool.name),
      ['p1'],
    )
    assert.equal(
      (
        await c.api('PUT', '/api/v2/settings/cloud/budget', {
          monthlyBudget: -1,
        })
      ).status,
      400,
    )
    // A cleared field sends no budget: refused, not reset to the default.
    assert.match(
      (await c.api('PUT', '/api/v2/settings/cloud/budget', {})).json.error,
      /monthlyBudget is a number of dollars/,
    )
    assert.equal((master.settings.value('cloud') as Json).monthlyBudget, 75)
    // Sign-in: one method at a time, the others and every stored secret kept.
    const oidc = {
      type: 'oidc',
      enabled: true,
      name: 'Google',
      issuer: 'https://accounts.google.com',
      clientId: 'gid',
      clientSecret: 'g-secret',
      authentication: 'post',
      signingAlgorithm: 'RS256',
    }
    assert.equal(
      (await c.api('PUT', '/api/v2/settings/signIn/methods/google', oidc))
        .status,
      200,
    )
    const added = await c.api('PUT', '/api/v2/settings/signIn/methods/gh', {
      type: 'oauth2',
      enabled: false,
      name: 'GitHub',
      issuer: 'https://github.com',
      clientId: 'hid',
      clientSecret: 'h-secret',
      authorizationEndpoint: 'https://github.com/login/oauth/authorize',
      tokenEndpoint: 'https://github.com/login/oauth/access_token',
      userinfoEndpoint: 'https://api.github.com/user',
      scopes: ['read:user'],
      claims: { subject: 'id' },
    })
    assert.equal(added.status, 200, added.text)
    const edited = await c.api(
      'PUT',
      '/api/v2/settings/signIn/methods/google',
      {
        ...oidc,
        name: 'Google Workspace',
        clientSecret: { keep: true },
      },
    )
    assert.equal(edited.status, 200, edited.text)
    const methods = (master.settings.value('signIn') as Json).methods as Json[]
    assert.deepEqual(
      methods.map((method) => [method.id, method.name, method.clientSecret]),
      [
        ['google', 'Google Workspace', 'g-secret'],
        ['gh', 'GitHub', 'h-secret'],
      ],
    )
    assert.match(
      (
        await c.api('PUT', '/api/v2/settings/signIn/methods/google', {
          ...oidc,
          scopes: ['openid'],
        })
      ).json.error,
      /Unknown field/,
    )
    // Add refuses an ID that exists; a type change carries none of the old type's fields.
    assert.match(
      (
        await c.api('PUT', '/api/v2/settings/signIn/methods/gh', {
          ...oidc,
          create: 'yes',
        })
      ).json.error,
      /A sign-in method named gh already exists/,
    )
    const retyped = await c.api('PUT', '/api/v2/settings/signIn/methods/gh', {
      ...oidc,
      name: 'GitHub OIDC',
      clientSecret: { keep: true },
    })
    assert.equal(retyped.status, 200, retyped.text)
    const gh = (
      (master.settings.value('signIn') as Json).methods as Json[]
    ).find((method) => method.id === 'gh')
    assert.equal(gh.type, 'oidc')
    assert.equal(gh.scopes, undefined)
    assert.equal(gh.claims, undefined)
    assert.equal(gh.clientSecret, 'h-secret')
    assert.equal(
      (await c.api('DELETE', '/api/v2/settings/signIn/methods/google')).status,
      200,
    )
    const left = (master.settings.value('signIn') as Json).methods as Json[]
    assert.deepEqual(
      left.map((method) => [method.id, method.clientSecret]),
      [['gh', 'h-secret']],
    )
    assert.equal(
      (await c.api('DELETE', '/api/v2/settings/signIn/methods/google')).status,
      404,
    )
    await master.settings.set(localOperator, 'signIn', { methods: [] })
    // Areas not on the page still save through the API.
    assert.equal(
      (await c.api('PUT', '/api/v2/settings/buildNumbers', { countBase: 5 }))
        .status,
      200,
    )
    assert.equal((master.settings.value('buildNumbers') as Json).countBase, 5)
    await master.settings.set(localOperator, 'buildNumbers', { countBase: 0 })
  })

  it('U7.2 a node type card saves only its type, keeps every licence acceptance, and adds or removes one type', async () => {
    const master = c.master.master!
    await master.settings.set(localOperator, 'nodeTypes', {
      mac: {
        software: { android: ['platform-tools'] },
        androidLicensesAccepted: true,
      },
      linux: { software: { apt: ['jq'] }, androidLicensesAccepted: true },
    })
    const stored = (): Json => master.settings.value('nodeTypes')
    const macAccepted = stored().mac.androidLicensesAccepted
    assert.equal(macAccepted.by, localOperator.label)
    let reconciled = 0
    const reconcileAll = master.nodeStates.reconcileAll.bind(master.nodeStates)
    master.nodeStates.reconcileAll = (): void => {
      reconciled++
    }
    try {
      const saved = await c.api('PUT', '/api/v2/settings/nodeTypes/linux', {
        software: { apt: ['jq', 'zip'], node: '24' },
        settings: { noSleep: true },
        diskThresholdGb: 30,
      })
      assert.equal(saved.status, 200, saved.text)
      assert.equal(reconciled, 1)
    } finally {
      master.nodeStates.reconcileAll = reconcileAll
    }
    assert.deepEqual(stored().linux.software.apt, ['jq', 'zip'])
    assert.equal(stored().linux.software.node, '24')
    assert.equal(stored().linux.settings.noSleep, true)
    assert.equal(stored().linux.diskThresholdGb, 30)
    // The edited type and its neighbour keep their acceptance.
    assert.equal(stored().linux.androidLicensesAccepted.by, localOperator.label)
    assert.deepEqual(stored().mac.androidLicensesAccepted, macAccepted)
    assert.deepEqual(stored().mac.software.android, ['platform-tools'])
    assert.match(
      (
        await c.api('PUT', '/api/v2/settings/nodeTypes/linux', {
          software: { node: 'bad version!' },
        })
      ).json.error,
      /software\.node is a version/,
    )
    // Add: a new type with defaults; an existing name is refused.
    const added = await c.api('PUT', '/api/v2/settings/nodeTypes/e2e-type', {
      name: 'e2e-type',
      create: 'yes',
      software: { apt: ['jq'] },
    })
    assert.equal(added.status, 200, added.text)
    assert.equal(stored()['e2e-type'].diskThresholdGb, 40)
    assert.equal(stored()['e2e-type'].name, undefined)
    assert.match(
      (
        await c.api('PUT', '/api/v2/settings/nodeTypes/mac', {
          name: 'mac',
          create: 'yes',
        })
      ).json.error,
      /A node type named mac already exists/,
    )
    assert.equal(
      (await c.api('DELETE', '/api/v2/settings/nodeTypes/e2e-type')).status,
      200,
    )
    assert.deepEqual(Object.keys(stored()).sort(), ['linux', 'mac'])
    assert.equal(
      (await c.api('DELETE', '/api/v2/settings/nodeTypes/e2e-type')).status,
      404,
    )
    assert.deepEqual(stored().mac.androidLicensesAccepted, macAccepted)
    await master.settings.set(localOperator, 'nodeTypes', {})
  })

  it('U13.13 every API route is checked against the policy table for every role', async () => {
    // Open routes: sign-in and first-run setup.
    const open = [
      'GET /api/v2/node',
      'GET /api/setup',
      'POST /api/setup',
      'POST /api/setup/restore',
      'POST /api/v2/session/parameters',
      'POST /api/v2/session',
      'GET /api/v2/session',
      'DELETE /api/v2/session',
      // mason login's start and poll (M3 of P2).
      'POST /api/v2/cli/login',
      'POST /api/v2/cli/login/token',
    ]
    // A signed-in person's routes, which every key is answered 401: the
    // CLI sign-in's read, approve and deny (cliLogin.test.ts checks roles),
    // and a device ticket.
    const personal = [
      'GET /api/v2/cli/login/:code',
      'POST /api/v2/cli/login/:code/approve',
      'POST /api/v2/cli/login/:code/deny',
      // A device ticket opens a worker for a person (deviceTickets.test.ts).
      'POST /api/v2/device-tickets',
    ]
    // A browser's own session alone: every key is 403 (push/api.test.ts
    // checks roles).
    const browser = [
      'GET /api/v2/push',
      'PUT /api/v2/push/subscription',
      'DELETE /api/v2/push/subscription',
    ]
    const table: Record<string, Action> = {
      'GET /api/v2/settings/backup': 'settings.read',
      'PUT /api/v2/settings/backup': 'settings.change',
      'POST /api/v2/settings/backup/confirm': 'backups.key',
      'GET /api/v2/backups': 'backups.run',
      'POST /api/v2/backups': 'backups.run',
      'GET /api/v2/cloud/accounts': 'settings.read',
      'POST /api/v2/cloud/accounts': 'settings.change',
      'PUT /api/v2/cloud/accounts/:id/key': 'settings.change',
      'POST /api/v2/cloud/accounts/:id/check': 'settings.read',
      'DELETE /api/v2/cloud/accounts/:id': 'settings.change',
      'GET /api/v2/cloud/accounts/:id/catalog': 'settings.read',
      'GET /api/v2/cloud/pools': 'settings.read',
      'POST /api/v2/cloud/pools': 'settings.change',
      'PUT /api/v2/cloud/pools/:name': 'settings.change',
      'DELETE /api/v2/cloud/pools/:name': 'settings.change',
      'GET /api/v2/cloud/hosts': 'settings.read',
      'POST /api/v2/cloud/hosts': 'hosts.change',
      'POST /api/v2/cloud/hosts/:name/reconcile': 'hosts.change',
      'DELETE /api/v2/cloud/hosts/:name': 'hosts.change',
      'POST /api/v2/cloud/hosts/:name/space': 'settings.change',
      'GET /api/v2/cloud/vm-hosts': 'nodes.read',
      'POST /api/v2/cloud/vm-hosts/:fingerprint/tart': 'nodes.change',
      'POST /api/v2/cloud/vm-hosts/:fingerprint/proxmox': 'nodes.change',
      'POST /api/v2/cloud/vm-hosts/:fingerprint/templates': 'nodes.change',
      'PUT /api/v2/cloud/vm-hosts/:fingerprint/wan/:ip': 'nodes.change',
      'DELETE /api/v2/cloud/vm-hosts/:fingerprint/wan/:ip': 'nodes.change',
      'GET /api/v2/vnc/:pool/:machine': 'nodes.change',
      'GET /api/v2/cloud/nodes': 'settings.read',
      'POST /api/v2/cloud/nodes': 'settings.change',
      'POST /api/v2/cloud/nodes/:name/reconcile': 'settings.change',
      'DELETE /api/v2/cloud/nodes/:name': 'settings.change',
      'GET /api/v2/storage': 'settings.read',
      'POST /api/v2/storage/space': 'settings.change',
      'POST /api/v2/storage/space/new': 'settings.change',
      'PUT /api/v2/settings/signIn/methods/:id': 'signIn.change',
      'DELETE /api/v2/settings/signIn/methods/:id': 'signIn.change',
      'PUT /api/v2/settings/cloud/budget': 'settings.change',
      'GET /api/v2/settings/cloud/deviceFarm': 'settings.read',
      'PUT /api/v2/settings/cloud/deviceFarm': 'settings.change',
      'PUT /api/v2/settings/nodeTypes/:type': 'settings.change',
      'DELETE /api/v2/settings/nodeTypes/:type': 'settings.change',
      'POST /api/v2/storage/disk': 'settings.change',
      'POST /api/v2/storage/locations/:id/use': 'settings.change',
      'DELETE /api/v2/storage/locations/:id': 'settings.change',
      'POST /api/v2/test-storage': 'testStorage.use',
      'GET /api/v2/test-storage': 'testStorage.use',
      'GET /api/v2/test-storage/:name': 'testStorage.use',
      'DELETE /api/v2/test-storage/:name': 'testStorage.use',
      'PUT /api/v2/test-storage/:name/cors': 'testStorage.use',
      'GET /api/v2/people': 'people.read',
      'POST /api/v2/people': 'people.change',
      'GET /api/v2/people/:id': 'people.read',
      'PUT /api/v2/people/:id': 'people.change',
      'DELETE /api/v2/people/:id': 'people.change',
      'POST /api/v2/people/:id/invitation': 'people.change',
      'DELETE /api/v2/people/:id/invitation': 'people.change',
      'GET /api/v2/groups': 'groups.read',
      'POST /api/v2/groups': 'groups.change',
      'PUT /api/v2/groups/:id': 'groups.change',
      'DELETE /api/v2/groups/:id': 'groups.change',
      'GET /api/v2/projects': 'projects.read',
      'GET /api/v2/projects/:slug': 'projects.read',
      'PUT /api/v2/projects/:slug': 'projects.change',
      'DELETE /api/v2/projects/:slug': 'projects.change',
      'POST /api/v2/projects/:slug/apps': 'projects.change',
      'DELETE /api/v2/projects/:slug/apps/:bundleId': 'projects.change',
      'GET /api/v2/projects/:slug/secrets': 'projects.read',
      'GET /api/v2/projects/:slug/secrets/audit': 'secrets.read',
      'GET /api/v2/projects/:slug/secrets/:id': 'secrets.read',
      'POST /api/v2/projects/:slug/secrets': 'secrets.change',
      'PUT /api/v2/projects/:slug/secrets/:id': 'secrets.change',
      'PUT /api/v2/projects/:slug/secrets/:id/file': 'secrets.change',
      'PUT /api/v2/projects/:slug/secrets/:id/configs': 'secrets.change',
      'DELETE /api/v2/projects/:slug/secrets/:id': 'secrets.change',
      'PUT /api/v2/projects/:slug/rules': 'projects.change',
      'POST /api/v2/build-numbers/seed': 'buildNumbers.seed',
      'POST /api/jobs': 'runs.request',
      'GET /api/jobs/:id': 'runs.read',
      'GET /api/jobs/:id/log': 'runs.read',
      'GET /api/jobs/:id/logs': 'runs.read',
      'POST /api/jobs/:id/cancel': 'runs.request',
      'GET /api/queue': 'runs.read',
      'GET /api/apps': 'apps.read',
      'GET /api/apps/:slug/build-settings': 'apps.read',
      'PUT /api/apps/:slug/build-settings': 'projects.change',
      'GET /api/v2/runs': 'runs.read',
      'POST /api/v2/runs': 'runs.request',
      'GET /api/v2/runs/:id': 'runs.read',
      'POST /api/v2/runs/:id/cancel': 'runs.request',
      'POST /api/v2/runs/:id/restart': 'runs.request',
      'POST /api/v2/runs/:id/approve': 'runs.approve',
      'GET /api/v2/runs/:id/logs': 'runs.read',
      'GET /api/v2/builds': 'builds.read',
      'GET /api/v2/builds/:id': 'builds.read',
      'GET /api/v2/builds/:id/download': 'builds.read',
      'POST /api/v2/projects/check': 'projects.change',
      'POST /api/v2/projects/:slug/discover': 'projects.change',
      'GET /api/v2/projects/:slug/discover': 'projects.change',
      'POST /api/v2/projects/:slug/wizard/apps': 'projects.change',
      'POST /api/v2/projects/:slug/wizard/rules': 'projects.change',
      'POST /api/v2/projects/:slug/webhook': 'projects.change',
      'GET /api/v2/projects/:slug/masonfile': 'projects.read',
      // The pages' reads, which the host also answers from its cache.
      'GET /api/v2/status': 'builds.read',
      'GET /api/v2/notifications': 'builds.read',
      'GET /api/v2/search': 'builds.read',
      'GET /api/v2/dashboard': 'projects.read',
      'GET /api/v2/queue': 'runs.read',
      'GET /api/v2/artifacts': 'runs.read',
      'GET /api/v2/artifacts/runs/:id': 'runs.read',
      'GET /api/v2/projects/:slug/overview': 'projects.read',
      'GET /api/v2/projects/:slug/runs': 'projects.read',
      'GET /api/v2/projects/:slug/apps/:appId': 'projects.read',
      'GET /api/v2/projects/:slug/branches': 'projects.read',
      'GET /api/v2/projects/:slug/masonfile/commits': 'projects.read',
      // Every role has an account; a key is answered 401, never 403.
      'GET /api/v2/account': 'builds.read',
      'GET /api/v2/projects/:slug/secrets/backups': 'projects.read',
      'GET /api/v2/groups/:id': 'groups.read',
      'GET /api/v2/apps': 'apps.read',
      'GET /api/v2/apple/signing': 'settings.read',
      'GET /api/v2/cloud/accounts/:id/domains': 'nodes.read',
      'GET /api/v2/cloud/budget': 'settings.read',
      // Test machines: a manager reaches the route (the refusing stub
      // answers 502 for the platforms), a developer is refused first.
      'GET /api/v2/test-machines/platforms': 'testMachines.lease',
      // The rest: a manager's key is 404 (an unknown id), 400 ({} to
      // create) or 200; a developer's is refused before the id or body.
      'POST /api/v2/test-machines': 'testMachines.lease',
      'GET /api/v2/test-machines': 'testMachines.lease',
      'GET /api/v2/test-machines/spend': 'testMachines.lease',
      'GET /api/v2/test-machines/:id': 'testMachines.lease',
      'GET /api/v2/test-machines/:id/logs': 'testMachines.lease',
      'DELETE /api/v2/test-machines/:id': 'testMachines.lease',
      'POST /api/v2/test-machines/:id/keep': 'testMachines.lease',
      'POST /api/v2/test-machines/:id/ssh-certificate': 'testMachines.lease',
      'GET /api/v2/addresses': 'testMachines.lease',
      'POST /api/v2/addresses': 'testMachines.manage',
      'GET /api/v2/addresses/candidates': 'testMachines.manage',
      'DELETE /api/v2/addresses/:name': 'testMachines.manage',
      'PUT /api/v2/addresses/:name/labels': 'testMachines.manage',
      'POST /api/v2/test-machines/:id/address': 'testMachines.lease',
      'DELETE /api/v2/test-machines/:id/address': 'testMachines.lease',
      'GET /api/v2/addresses/spend': 'testMachines.lease',
      'POST /api/v2/test-machines/:id/snapshots': 'testMachines.lease',
      'GET /api/v2/snapshots': 'testMachines.lease',
      'GET /api/v2/snapshots/:id': 'testMachines.lease',
      'DELETE /api/v2/snapshots/:id': 'testMachines.lease',
      'POST /api/v2/snapshots/:id/regions': 'testMachines.lease',
      'POST /api/v2/test-machines/:id/restore': 'testMachines.lease',
      // Holder sessions: testDevices.lease or testMachines.lease
      // (holders.test.ts checks a key with either one alone).
      'POST /api/v2/holders/:id/heartbeat': 'testDevices.lease',
      'GET /api/v2/holders': 'testDevices.lease',
      'GET /api/v2/holders/:id': 'testDevices.lease',
      'DELETE /api/v2/holders/:id': 'testDevices.lease',
      // Install apps and Devices are a signed-in person's: a key gets 401.
      'GET /api/v2/catalog/apps': 'builds.read',
      'GET /api/v2/catalog/apps/:id': 'builds.read',
      'GET /api/v2/catalog/apps/:id/branches/:key': 'builds.read',
      'POST /api/v2/catalog/builds/:id/install': 'builds.read',
      'POST /api/v2/catalog/builds/:id/prepare': 'devices.register',
      'GET /api/v2/devices': 'devices.register',
      'POST /api/v2/devices/registrations': 'devices.register',
      'GET /api/v2/devices/complete/:token': 'devices.register',
      'POST /api/v2/devices/:id/:action': 'devices.register',
      'GET /api/v2/settings/:area': 'settings.read',
      'PUT /api/v2/settings/:area': 'settings.change',
      'GET /api/v2/logs/opensearch': 'settings.read',
      // It may send a stored password to any URL: administrators only.
      'POST /api/v2/logs/opensearch/check': 'signIn.change',
      // Create on DigitalOcean and Delete cluster: administrators only.
      'GET /api/v2/logs/opensearch/options': 'signIn.change',
      'POST /api/v2/logs/opensearch/provision': 'signIn.change',
      'DELETE /api/v2/logs/opensearch/provisioned': 'signIn.change',
      'GET /api/v2/keys': 'keys.read',
      'GET /api/v2/keys/permissions': 'keys.create',
      'POST /api/v2/keys': 'keys.create',
      'DELETE /api/v2/keys/:id': 'keys.revoke',
      'GET /api/v2/nodes': 'nodes.read',
      'GET /api/v2/mesh': 'nodes.read',
      'GET /api/v2/topology': 'nodes.read',
      'GET /api/v2/topology/load': 'nodes.read',
      'POST /api/v2/nodes': 'nodes.change',
      'PUT /api/v2/nodes/:fingerprint': 'nodes.change',
      'DELETE /api/v2/nodes/:fingerprint': 'nodes.change',
      // UDM conditioners: listed for nodes.read or testDevices.manage, both
      // a manager's (conditionersApi.test.ts checks each permission list).
      'GET /api/v2/conditioners': 'nodes.read',
      'PATCH /api/v2/conditioners/:id': 'nodes.change',
      'DELETE /api/v2/conditioners/:id': 'nodes.change',
      // It changes device ids cluster-wide: nodes.change and hosts.change.
      'POST /api/v2/nodes/:fingerprint/mesh-name': 'hosts.change',
      // A node's device configuration (nodeDevices.test.ts).
      'GET /api/v2/nodes/:fingerprint/devices': 'testDevices.manage',
      'PUT /api/v2/nodes/:fingerprint/devices': 'testDevices.manage',
      'PUT /api/v2/nodes/:fingerprint/devices/:id': 'testDevices.manage',
      'DELETE /api/v2/nodes/:fingerprint/devices/:id': 'testDevices.manage',
      'GET /api/v2/nodes/:fingerprint/browsers': 'testDevices.manage',
      'PUT /api/v2/nodes/:fingerprint/browsers': 'testDevices.manage',
      'POST /api/v2/nodes/:fingerprint/browsers/check': 'testDevices.manage',
      // Build WebDriverAgent again (wda.test.ts).
      'POST /api/v2/nodes/:fingerprint/wda/build': 'testDevices.manage',
      // Lease holders' names (principals.test.ts).
      'GET /api/v2/principals': 'testDevices.read',
      // The workers "Open node" reaches (nodeDevices.test.ts).
      'GET /api/v2/device-workers': 'testDevices.read',
      'GET /api/v2/apple/certificates': 'apple.change',
      'POST /api/v2/apple/certificates': 'apple.change',
      'DELETE /api/v2/apple/certificates/:id': 'apple.change',
      'GET /api/v2/apple/profiles': 'apple.change',
      'GET /api/v2/apple/session': 'apple.change',
      'POST /api/v2/apple/session': 'apple.change',
      'POST /api/v2/apple/session/code': 'apple.change',
      'POST /api/v2/apple/session/resend': 'apple.change',
      'GET /api/v2/apple/setup': 'apple.change',
      'POST /api/v2/apple/setup': 'apple.change',
      // The audit log needs testDevices.read and audit.read, a manager's.
      'GET /api/v2/logs/device-commands': 'audit.read',
      'GET /api/v2/logs/ssh-sessions': 'audit.read',
      'GET /api/v2/logs/system': 'audit.read',
      'GET /api/v2/logs/status': 'audit.read',
      'POST /api/v2/apple/teams/:team/connection': 'apple.change',
    }
    const registered = routes().map((route) => `${route.method} ${route.path}`)
    assert.deepEqual(
      [...new Set(registered)].sort(),
      [...open, ...personal, ...browser, ...Object.keys(table)].sort(),
    )
    const keys = Object.fromEntries(
      roles.map((role) => [
        role,
        master().keys.create(admin, { role, name: `policy ${role}` }).token,
      ]),
    ) as Record<Role, string>
    const fill = (route: string): string =>
      route
        .replace(':slug', 'no-such-project')
        .replace(':bundleId', 'no.such.app')
        .replace(':area', 'no-such-area')
        .replace(':fingerprint', 'no-such-node')
        .replace(':id', '424242')
        .replace(':name', 'no-such-pool')
        .replace(':team', 'ZZZZZ99999')
    // The platforms route asks the accounts of the tester pools.
    const settings = master().settings
    const cloud = settings.value('cloud') as Json
    await settings.set(localOperator, 'cloud', {
      ...cloud,
      pools: cloud.pools.map((pool: Json) => ({
        ...pool,
        labels: ['builder', 'tester'],
      })),
    })
    const failures: string[] = []
    for (const [route, action] of Object.entries(table)) {
      const [method, pathname] = route.split(' ') as [string, string]
      for (const role of roles) {
        const reply = await c.api(
          method,
          fill(pathname),
          method === 'GET' || method === 'DELETE' ? undefined : {},
          keys[role],
        )
        const allowed = roles.indexOf(role) >= roles.indexOf(policy[action])
        if ((reply.status === 403) === allowed)
          failures.push(`${route} as ${role}: ${reply.status} ${reply.text}`)
      }
    }
    // The platforms route asked the suite's DigitalOcean, which refused.
    assert(refusedCalls.includes('platforms'), refusedCalls.join(' '))
    await settings.set(localOperator, 'cloud', cloud)
    for (const route of personal) {
      const [method, pathname] = route.split(' ') as [string, string]
      for (const role of roles) {
        const reply = await c.api(
          method,
          pathname.replace(':code', 'ABCD-EFGH'),
          method === 'GET' ? undefined : {},
          keys[role],
        )
        if (reply.status !== 401)
          failures.push(`${route} as ${role}: ${reply.status} ${reply.text}`)
      }
    }
    for (const route of browser) {
      const [method, pathname] = route.split(' ') as [string, string]
      for (const role of roles) {
        const reply = await c.api(
          method,
          pathname,
          method === 'GET' ? undefined : {},
          keys[role],
        )
        if (reply.status !== 403)
          failures.push(`${route} as ${role}: ${reply.status} ${reply.text}`)
      }
    }
    assert.deepEqual(failures, [])
  })

  it('U13.4 keys act as their role within their project and branch scopes, and never above their creator', async () => {
    const repo = c.repo('fixtures/scoped')
    repo.commit({ 'Masonfile.ts': 'export function setup() {}' })
    master().saveProject(admin, 'scoped', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
    const scoped = master().keys.create(admin, {
      role: 'developer',
      projects: ['scoped'],
      branches: ['feature/*'],
    }).token
    const listed = await c.api('GET', '/api/v2/projects', undefined, scoped)
    assert.deepEqual(
      listed.json.map((project: Json) => project.slug),
      ['scoped'],
    )
    assert.equal(
      (await c.api('GET', '/api/v2/projects/scoped', undefined, scoped)).status,
      200,
    )
    assert.equal(
      (await c.api('GET', '/api/v2/projects/groups', undefined, scoped)).status,
      403,
    )
    assert.equal(
      (await c.api('GET', '/api/apps', undefined, scoped)).json.length,
      1,
    )
    assert.deepEqual(
      (await c.api('GET', '/api/v2/runs', undefined, scoped)).json,
      [],
    )
    assert.deepEqual(
      (await c.api('GET', '/api/queue', undefined, scoped)).json,
      [],
    )
    const outside = await c.api(
      'POST',
      '/api/v2/runs',
      { project: 'scoped', branch: 'master' },
      scoped,
    )
    assert.equal(outside.status, 403)
    assert.equal(
      (
        await c.api(
          'POST',
          '/api/jobs',
          { app: 'scoped', branch: 'master' },
          scoped,
        )
      ).status,
      403,
    )
    const manager = master().keys.create(admin, {
      role: 'manager',
      projects: ['scoped'],
    }).token
    // A scoped key cannot reach anything that is not about a project.
    const settings = await c.api(
      'GET',
      '/api/v2/settings/github',
      undefined,
      manager,
    )
    assert.equal(settings.status, 403)
    assert.match(settings.json.error, /scoped to projects/)
    assert.equal(
      (
        await c.api(
          'PUT',
          '/api/v2/projects/scoped/rules',
          [{ pattern: '*', mode: 'request' }],
          manager,
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await c.api(
          'PUT',
          '/api/v2/projects/groups/rules',
          [{ pattern: '*', mode: 'request' }],
          manager,
        )
      ).status,
      403,
    )
    // Nobody makes a key above their own role.
    const developer = master().keys.create(admin, { role: 'developer' }).token
    assert.equal(
      (await c.api('POST', '/api/v2/keys', { role: 'manager' }, developer))
        .status,
      403,
    )
    assert.equal(
      (await c.api('POST', '/api/v2/keys', { role: 'developer' }, developer))
        .status,
      201,
    )
  })

  it('U13.5 the host forwards API-key requests and run actions of its sessions, with CSRF, and 503 while the master is away', async () => {
    const repo = c.repo('fixtures/forward')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('one', { on: 'linux', run: one })
}
export async function one(ctx: Stage) { return 1 }
`,
    })
    master().saveProject(admin, 'forward', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
    const developer = master().keys.create(admin, { role: 'developer' }).token
    // An API key's request reaches the master as it is.
    const direct = await c.api('GET', '/api/v2/projects', undefined, developer)
    const forwarded = await request(host, 'GET', '/api/v2/projects', {
      bearer: developer,
    })
    assert.equal(forwarded.status, 200, forwarded.text)
    assert.deepEqual(forwarded.json, direct.json)
    assert.equal(
      (await request(host, 'GET', '/api/v2/projects', { bearer: 'mason_v1_x' }))
        .status,
      401,
    )
    assert.equal((await request(host, 'GET', '/api/queue')).status, 401)
    // Sign-in belongs to the master's own listener.
    assert.equal(
      (
        await request(host, 'POST', '/api/v2/session', {
          body: { username: 'paul', clientHash: '00'.repeat(32) },
          bearer: developer,
        })
      ).status,
      403,
    )
    // A host session may only make the run actions, with its proof.
    const dev = await master().people.create(admin, {
      emails: ['person11@example.test', 'hostdev@example.test'],
      name: 'Host developer',
      role: 'developer',
    })
    await c.until(
      () =>
        host
          .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(dev.id),
      2000,
      'the developer on the host',
    )
    const { token, session } = host.host!.accounts.startSession(dev.id)
    const cookie = `__Host-mason-session=${token}`
    const hostOrigin = host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    assert.equal(
      (await request(host, 'GET', '/api/v2/projects', { cookie })).status,
      403,
    )
    const body = { project: 'forward', branch: 'master' }
    assert.equal(
      (
        await request(host, 'POST', '/api/v2/runs', {
          cookie,
          body,
          origin: hostOrigin,
        })
      ).status,
      403,
    )
    assert.equal(
      (
        await request(host, 'POST', '/api/v2/runs', {
          cookie,
          body,
          csrf: session.csrf,
          origin: 'https://evil.example',
        })
      ).status,
      403,
    )
    const run = await request(host, 'POST', '/api/v2/runs', {
      cookie,
      body,
      csrf: session.csrf,
      origin: hostOrigin,
    })
    assert.equal(run.status, 202, run.text)
    const audit = master()
      .database.db.prepare(
        "SELECT actor,via FROM audit WHERE action='run.request' AND target=?",
      )
      .get(run.json.id)!
    assert.deepEqual({ ...audit }, { actor: dev.id, via: `host:${dev.id}` })
    const cancel = await request(
      host,
      'POST',
      `/api/v2/runs/${run.json.id}/cancel`,
      {
        cookie,
        body: {},
        csrf: session.csrf,
        origin: hostOrigin,
      },
    )
    assert.equal(cancel.status, 200, cancel.text)
    // A host session changes its own name and emails through the master (M4),
    // and stays signed in; never another's record, nor its own role or username.
    const own = await request(host, 'PUT', `/api/v2/people/${dev.id}`, {
      cookie,
      body: {
        name: 'Host developer renamed',
        emails: [
          'person11@example.test',
          'hostdev@example.test',
          'mine@example.test',
        ],
      },
      csrf: session.csrf,
      origin: hostOrigin,
    })
    assert.equal(own.status, 200, own.text)
    assert.equal(own.json.name, 'Host developer renamed')
    assert.deepEqual(own.json.emails.at(-1), {
      email: 'mine@example.test',
      confirmed: false,
    })
    for (const [path, change] of [
      [`/api/v2/people/${admin.accountId ?? 1}`, { name: 'Not mine' }],
      [`/api/v2/people/${dev.id}`, { role: 'admin' }],
      [`/api/v2/people/${dev.id}`, { username: 'mine' }],
    ] as const) {
      const refused = await request(host, 'PUT', path, {
        cookie,
        body: change,
        csrf: session.csrf,
        origin: hostOrigin,
      })
      assert.equal(refused.status, 403, `${path} ${JSON.stringify(change)}`)
    }
    assert.equal(
      (
        await request(host, 'PUT', `/api/v2/people/${dev.id}`, {
          cookie,
          body: { name: 'No proof' },
          origin: hostOrigin,
        })
      ).status,
      403,
    )
    // The host answers once its own copy has the change: the page that
    // reloads after Save reads it.
    assert.ok(
      host
        .host!.cache.db.prepare(
          "SELECT 1 FROM accounts WHERE id=? AND name='Host developer renamed'",
        )
        .get(dev.id),
    )
    assert.ok(host.host!.accounts.session(token), 'still signed in on the host')
    // Catch-ups at once share syncs: the first, and one more for those that
    // came while it ran (reviews 2.harness-review.4, 3.harness-review.1).
    const link = host.host!.options.link()!
    const ask = link.request.bind(link)
    let syncs = 0
    link.request = (async (method: string, ...rest: unknown[]) => {
      if (method === 'host.sync') syncs++
      return await (ask as (...args: unknown[]) => Promise<unknown>)(
        method,
        ...rest,
      )
    }) as typeof link.request
    try {
      await Promise.all([
        host.host!.catchUp(),
        host.host!.catchUp(),
        host.host!.catchUp(),
      ])
    } finally {
      link.request = ask
    }
    assert.equal(syncs, 2)
    // A caller arriving while a sync is in flight still sees what changed
    // after that sync was computed (review 3.harness-review.1).
    let computed: () => void = () => undefined
    const firstComputed = new Promise<void>((resolve) => {
      computed = resolve
    })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    link.request = (async (method: string, ...rest: unknown[]) => {
      const answer = await (ask as (...args: unknown[]) => Promise<unknown>)(
        method,
        ...rest,
      )
      if (method === 'host.sync' && calls++ === 0) {
        computed()
        await gate
      }
      return answer
    }) as typeof link.request
    try {
      const first = host.host!.catchUp()
      await firstComputed
      await master().people.update(admin, dev.id, { name: 'Renamed after' })
      const second = host.host!.catchUp()
      release()
      await Promise.all([first, second])
    } finally {
      link.request = ask
    }
    assert.equal(calls, 2)
    assert.ok(
      host
        .host!.cache.db.prepare(
          "SELECT 1 FROM accounts WHERE id=? AND name='Renamed after'",
        )
        .get(dev.id),
    )
    // Through the host, only a tester's password is taken, and an address is
    // never confirmed, whoever the host says is asking (review 2.harness-review.1).
    const throughHost = async (
      accountId: number,
      body: unknown,
    ): Promise<Reply> => {
      const started = host.host!.accounts.startSession(accountId)
      return await request(host, 'PUT', `/api/v2/people/${accountId}`, {
        cookie: `__Host-mason-session=${started.token}`,
        body,
        csrf: started.session.csrf,
        origin: hostOrigin,
      })
    }
    const refusedPassword = await throughHost(dev.id, {
      password: await newPassword('Dev-Horse-9'),
    })
    assert.equal(refusedPassword.status, 403, refusedPassword.text)
    assert.match(
      refusedPassword.json.error,
      /Change your password on the master/,
    )
    const paulId = Number(
      master()
        .database.db.prepare("SELECT id FROM accounts WHERE username='paul'")
        .get()!.id,
    )
    const before = master().people.get(admin, paulId)
    assert.equal(
      (
        await throughHost(paulId, {
          password: await newPassword('Stolen-Horse-9'),
        })
      ).status,
      403,
    )
    const added = await throughHost(paulId, {
      emails: [
        ...before.emails.map((entry) => entry.email),
        'attacker@example.test',
      ],
    })
    assert.equal(added.status, 200, added.text)
    assert.deepEqual(added.json.emails.at(-1), {
      email: 'attacker@example.test',
      confirmed: false,
    })
    await master().people.update(admin, paulId, {
      emails: before.emails.map((entry) => entry.email),
    })
    // Your account on the host is the web app's, read from the cache:
    // editable over the link, read-only without it.
    assertShell(await request(host, 'GET', '/account', { cookie }))
    const account = await request(host, 'GET', '/api/v2/account', { cookie })
    assert.equal(account.status, 200, account.text)
    assert.equal(account.json.id, dev.id)
    assert.equal(account.json.editable, true)
    // A developer sets their password on the master, not through the host.
    assert.equal(account.json.passwordHere, false)
    assert.deepEqual(
      (account.json.emails as Json[]).find(
        (entry) => entry.email === 'mine@example.test',
      ),
      { email: 'mine@example.test', confirmed: false },
    )
    let offline: Json
    await c.drop('host', 2000, async () => {
      assertShell(await request(host, 'GET', '/account', { cookie }))
      offline = (await request(host, 'GET', '/api/v2/account', { cookie })).json
    })
    assert.equal(offline.editable, false)
    assert.equal(offline.id, dev.id)
    // Signed out, it sends to sign in and back.
    const signedOut = await request(host, 'GET', '/account')
    assert.equal(signedOut.status, 303)
    assert.equal(
      signedOut.headers.get('location'),
      '/auth/login?return=%2Faccount',
    )
    // A tester's session is refused by its role; a stale permission version by the master.
    const answer = async (
      params: unknown,
    ): Promise<{ status?: number; aborted?: string }> => {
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
      return { status: JSON.parse(text.slice(0, text.indexOf('\n'))).status }
    }
    const version = master().people.person(dev.id)!.permissionVersion
    assert.equal(
      (
        await answer({
          method: 'POST',
          path: '/api/v2/runs',
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(body)).toString('base64'),
          account: { id: dev.id, permissionVersion: version - 1 },
        })
      ).status,
      403,
    )
    assert.match(
      (
        await answer({
          method: 'GET',
          path: '/api/v2/projects',
          account: { id: dev.id, permissionVersion: version },
        })
      ).aborted!,
      /only request, cancel, restart or approve/,
    )
    const tester = await master().people.create(admin, {
      emails: ['person12@example.test'],
      name: 'T',
      role: 'tester',
    })
    assert.equal(
      (
        await answer({
          method: 'POST',
          path: '/api/v2/runs',
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(body)).toString('base64'),
          account: {
            id: tester.id,
            permissionVersion: tester.permissionVersion,
          },
        })
      ).status,
      403,
    )
    assert.match(
      (await answer({ method: 'GET', path: '/etc/passwd' })).aborted!,
      /not forwarded/,
    )
    // While the master is away the host answers 503.
    await c.drop('host', 500, async () => {
      await c.until(() => !host.host!.online(), 2000, 'offline')
      assert.equal(
        (await request(host, 'GET', '/api/v2/projects', { bearer: developer }))
          .status,
        503,
      )
    })
  })

  it('U18.12 a secret viewed through the host is audited with the client address the host saw, and the host keeps its own body limit', async () => {
    master().saveProject(admin, 'forward-secrets', {
      repository: 'https://github.com/a/forward-secrets',
    })
    const id = seedSecret(master().database.db, 'forward-secrets', {
      name: 'HOST_TOKEN',
      kind: 'value',
      value: 'host-token-value',
    })
    const managerKey = master().keys.create(admin, { role: 'manager' }).token
    const seen = await request(
      host,
      'GET',
      `/api/v2/projects/forward-secrets/secrets/${id}`,
      { bearer: managerKey },
    )
    assert.equal(seen.status, 200, seen.text)
    assert.deepEqual(seen.json, { value: 'host-token-value' })
    const last = (): { address: string } =>
      master()
        .database.db.prepare(
          'SELECT address FROM secret_audit ORDER BY id DESC LIMIT 1',
        )
        .get() as { address: string }
    assert.equal(last().address, '127.0.0.1 via host')
    // A direct client cannot claim an address: the header counts only on the API socket.
    const direct = await pinnedFetch(
      c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') +
        `/api/v2/projects/forward-secrets/secrets/${id}`,
      {
        headers: {
          authorization: `Bearer ${managerKey}`,
          'x-mason-forwarded-for': '10.9.9.9',
        },
      },
      c.master.identity.pin,
    )
    assert.equal(direct.status, 200)
    assert.equal(last().address, '127.0.0.1')
    // Through a host a body is at most 512 KB: a larger file goes to the master directly.
    const large = await request(
      host,
      'POST',
      '/api/v2/projects/forward-secrets/secrets',
      {
        bearer: managerKey,
        body: {
          name: 'large.bin',
          kind: 'file',
          contents: Buffer.alloc(600 * 1024).toString('base64'),
        },
      },
    )
    assert.equal(large.status, 413)
  })

  it('U13.5 forwarded requests are limited to the API paths and the four run actions', () => {
    assert.throws(
      () => asForwardRequest({ method: 'PATCH', path: '/api/v2/x' }),
      /Unsupported/,
    )
    for (const bad of [
      '/etc/passwd',
      '/api/v2/../x',
      '/api/v2/a\nb',
      '/api/admin/apps',
    ])
      assert.throws(
        () => asForwardRequest({ method: 'GET', path: bad }),
        /not forwarded/,
      )
    assert.throws(
      () =>
        asForwardRequest({
          method: 'GET',
          path: '/api/queue',
          authorization: 'a\r\nb',
        }),
      /Invalid authorization/,
    )
    assert.throws(
      () =>
        asForwardRequest({
          method: 'GET',
          path: '/api/queue',
          account: { id: 'x' },
        }),
      /Invalid account/,
    )
    assert.deepEqual(
      asForwardRequest({ method: 'GET', path: '/api/queue?x=1' }),
      {
        method: 'GET',
        path: '/api/queue?x=1',
      },
    )
    // The CLI's version, for the master's gate (M3 of P2).
    assert.equal(
      asForwardRequest({
        method: 'GET',
        path: '/api/queue',
        cliVersion: '1'.repeat(64),
      }).cliVersion,
      '1'.repeat(64),
    )
    for (const bad of ['1'.repeat(65), '1.2.3\r\nx: y', '1.2.3\n', 7])
      assert.throws(
        () =>
          asForwardRequest({
            method: 'GET',
            path: '/api/queue',
            cliVersion: bad,
          }),
        /Invalid cliVersion/,
      )
    assert(isRunAction('POST', '/api/v2/runs'))
    assert(isRunAction('POST', '/api/v2/runs/abc/approve?x=1'))
    assert(isRunAction('POST', '/api/jobs/abc/cancel'))
    assert(!isRunAction('GET', '/api/v2/runs'))
    assert(!isRunAction('POST', '/api/v2/keys'))
    // The reads a host session may make: a run's logs, and the device
    // workers the Test devices page's "Open node" reads; nothing beside them.
    assert(isRunRead('GET', '/api/v2/runs/abc/logs'))
    assert(isRunRead('GET', '/api/v2/device-workers'))
    assert(isRunRead('GET', '/api/v2/device-workers?x=1'))
    assert(!isRunRead('POST', '/api/v2/device-workers'))
    assert(!isRunRead('GET', '/api/v2/device-workers/abc'))
    assert(!isRunRead('GET', '/api/v2/device-workersx'))
    assert(!isRunRead('GET', '/api/v2/nodes'))
    assert(!isRunRead('GET', '/api/v2/test-devices/devices'))
    // A person's own record, through the host (M4).
    assert(isAccountChange('PUT', '/api/v2/people/12'))
    assert(isAccountChange('PUT', '/api/v2/people/12?x=1'))
    assert(!isAccountChange('POST', '/api/v2/people/12'))
    assert(!isAccountChange('PUT', '/api/v2/people/12/invitation'))
    assert(!isAccountChange('PUT', '/api/v2/people'))
  })

  it('U13.10 the master’s pages: Backups is the web app’s, which reads the backup state that sends an administrator there; sessions on every page', async () => {
    const { cookie } = await signIn('paul', 'Correct-Horse-9')
    assert.equal((await request(c.master, 'GET', '/elsewhere')).status, 303)
    assert.equal(
      (await request(c.master, 'GET', '/elsewhere', { cookie })).status,
      404,
    )
    const people = master().people
    await people.create(admin, {
      emails: ['person13@example.test'],
      name: 'Pages developer',
      username: 'pagesdev',
      role: 'developer',
      password: await newPassword('Pages-Horse-9'),
    })
    const developer = await signIn('pagesdev', 'Pages-Horse-9')
    assertShell(
      await request(c.master, 'GET', '/backups', { cookie: developer.cookie }),
      403,
    )
    const bare = path.join(c.root, 'pages-backup.git')
    ;(await import('node:child_process')).execFileSync('git', [
      'init',
      '-q',
      '--bare',
      bare,
    ])
    assert.equal(
      (
        await c.api('PUT', '/api/v2/settings/backup', {
          repository: bare,
          branch: 'b',
        })
      ).status,
      200,
    )
    /** Backups as the signed-in administrator reads it. */
    const backup = async (): Promise<Json> => {
      const reply = await request(c.master, 'GET', '/api/v2/settings/backup', {
        cookie,
      })
      assert.equal(reply.status, 200, reply.text)
      return reply.json
    }
    // The server sends no one to Backups: the web app does, once per browser
    // session, for an administrator whose key is not confirmed.
    const home = await request(c.master, 'GET', '/', { cookie })
    assertShell(home)
    assert.equal(home.headers.get('set-cookie'), null)
    // "Skip for now" is the web app's too: the old address is the home page.
    assertShell(await request(c.master, 'GET', '/?later=backups', { cookie }))
    // The reminder is the banner the web app reads from the status.
    const banners = async (): Promise<string> =>
      JSON.stringify(
        (await request(c.master, 'GET', '/api/v2/status', { cookie })).json
          .banners,
      )
    assert.match(await banners(), /This master is not backed up/)
    assertShell(await request(c.master, 'GET', '/backups', { cookie }))
    let state = await backup()
    assert.equal(state.repository, bare)
    assert.equal(state.branch, 'b')
    assert.match(state.deployKey, /^ssh-ed25519 /)
    assert.equal(state.backedUp, false)
    assert.equal(state.lastSuccess, undefined)
    assert.equal(state.lastFailure, undefined)
    assert.equal(typeof state.backupKey, 'string')
    assert.equal(state.keyConfirmed, false)
    assert.equal(
      (await c.api('POST', '/api/v2/backups', {})).json.backedUp,
      true,
    )
    state = await backup()
    assert.equal(state.backedUp, true)
    // It names what pushed the backup.
    assert.equal(state.lastSuccess.auth, 'deployKey')
    c.master
      .master!.database.db.prepare(
        "UPDATE backup_runs SET auth='github' WHERE id=(SELECT MAX(id) FROM backup_runs)",
      )
      .run()
    assert.equal((await backup()).lastSuccess.auth, 'github')
    // Backed up, the reminder is the key still to confirm.
    assert.match(await banners(), /The backup key is not confirmed as stored/)
    assert.equal(
      (await c.api('POST', '/api/v2/settings/backup/confirm', {})).status,
      200,
    )
    assert.equal((await backup()).keyConfirmed, true)
    assertShell(await request(c.master, 'GET', '/', { cookie }))
    await c.api('PUT', '/api/v2/settings/backup', {
      repository: path.join(c.root, 'missing.git'),
    })
    await c.api('POST', '/api/v2/backups', {})
    assert.equal(typeof (await backup()).lastFailure.error, 'string')
    // The `backup` control command reports a failure as not backed up.
    const failed = (await controlRequest(c.master.dir, 'backup')) as Json
    assert.equal(failed.backedUp, false)
    assert.equal(typeof failed.lastFailure.error, 'string')
    // `backup` is the mason CLI's now; masond only points there.
    const out = cliIO()
    assert.equal(
      await nodeMain(['backup', 'now', '--data', c.master.dir], out),
      1,
    )
    assert.deepEqual(out.lines, [
      '`backup` is a mason command now: run `mason backup …`',
    ])
  })

  it('U13.3 mason people, mason groups and mason api act through the control socket and the API', async () => {
    const dir = c.master.dir
    const added = (await controlRequest(dir, 'people.add', {
      value: {
        name: 'CLI person',
        emails: ['cli.person@example.test'],
        role: 'tester',
      },
    })) as Json
    assert.equal(added.name, 'CLI person')
    const id = Number(added.id)
    assert(Number.isInteger(id))
    assert.match(
      JSON.stringify(await controlRequest(dir, 'people.list')),
      /CLI person/,
    )
    assert.equal(
      (
        (await controlRequest(dir, 'people.set', {
          id,
          value: { name: 'CLI renamed' },
        })) as Json
      ).name,
      'CLI renamed',
    )
    assert.equal(await controlRequest(dir, 'people.remove', { id }), null)
    assert.doesNotMatch(
      JSON.stringify(await controlRequest(dir, 'people.list')),
      /CLI renamed/,
    )
    const group = (await controlRequest(dir, 'groups.add', {
      value: { name: 'CLI group' },
    })) as Json
    const groupId = Number(group.id)
    assert(Number.isInteger(groupId))
    assert.equal(
      (
        (await controlRequest(dir, 'groups.set', {
          id: groupId,
          value: { name: 'CLI group 2' },
        })) as Json
      ).name,
      'CLI group 2',
    )
    assert.match(
      JSON.stringify(await controlRequest(dir, 'groups.list')),
      /CLI group 2/,
    )
    assert.equal(
      await controlRequest(dir, 'groups.remove', { id: groupId }),
      null,
    )
    // These are the mason CLI's now; masond only points there.
    for (const command of ['people', 'groups', 'api']) {
      const out = cliIO()
      assert.equal(await nodeMain([command, 'set', '--data', dir], out), 1)
      assert.deepEqual(out.lines, [
        `\`${command}\` is a mason command now: run \`mason ${command} …\``,
      ])
    }
    // An API key reaches the master's API with its role's permissions.
    const developer = master().keys.create(admin, { role: 'developer' }).token
    const projects = await request(c.master, 'GET', '/api/v2/projects', {
      bearer: developer,
    })
    assert.equal(projects.status, 200, projects.text)
    assert(Array.isArray(projects.json))
    const refused = await request(c.master, 'PUT', '/api/v2/settings/github', {
      body: {},
      bearer: developer,
    })
    assert.equal(refused.status, 403, refused.text)
    assert.match(refused.text, /Not allowed for the developer role/)
    const deleted = await request(c.master, 'DELETE', '/api/v2/keys/x', {
      bearer: developer,
    })
    assert.equal(deleted.status, 403, deleted.text)
    assert.match(deleted.text, /Not allowed/)
  })

  it('U13.5 the host refuses a session request without a readable proof or origin, and answers 502 when the master refuses to forward', async () => {
    const dev = await master().people.create(admin, {
      emails: ['person14@example.test'],
      name: 'Proof developer',
      role: 'developer',
    })
    await c.until(
      () =>
        host
          .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(dev.id),
      2000,
      'the developer on the host',
    )
    const { token } = host.host!.accounts.startSession(dev.id)
    const url = host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    const post = async (
      headers: Record<string, string>,
      body: string,
    ): Promise<number> =>
      (
        await pinnedFetch(
          url + '/api/v2/runs',
          {
            method: 'POST',
            headers: { cookie: `__Host-mason-session=${token}`, ...headers },
            body,
          },
          host.web!.certificate!.pin,
        )
      ).status
    assert.equal(
      await post({ origin: url, 'content-type': 'text/plain' }, 'not json'),
      403,
    )
    assert.equal(
      await post(
        { origin: 'not a url', 'content-type': 'application/json' },
        '{}',
      ),
      403,
    )
    const developer = master().keys.create(admin, { role: 'developer' }).token
    const long = await request(
      host,
      'GET',
      `/api/v2/projects?${'x'.repeat(3000)}`,
      {
        bearer: developer,
      },
    )
    assert.equal(long.status, 502)
    assert.match(long.json.error, /not forwarded/)
  })
})
