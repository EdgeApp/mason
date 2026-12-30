import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { subscriptionId } from './subscriptions.js'
import type { Stream } from '../../link/link.js'
import { pinnedFetch } from '../../node/pinnedFetch.js'
import {
  asPushKey,
  PUSH_PATH,
  PUSH_SUBSCRIPTION_PATH,
  PUSH_WORKER_PATH,
} from '../../shared/api/push.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakePushService } from '../../test/fakePushService.js'
import {
  newPassword,
  signInAs,
  type WebSession,
} from '../../test/webSession.js'
import type { Role } from '../../shared/permissions.js'
import type { Master } from '../runtime.js'
import { localOperator } from '../roles.js'

const PASSWORD = 'Right-Horse-9'

describe('The push routes', function () {
  this.timeout(120_000)
  let c: Cluster
  const service = new FakePushService()
  const people = {} as Record<Role, { id: number; web: WebSession }>
  const master = (): Master => c.master.master!
  before(async () => {
    c = await cluster(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'push-api-'),
      ),
      { masterOptions: { push: { services: [service.origin] } } },
    )
    const password = await newPassword(PASSWORD)
    for (const role of ['tester', 'developer', 'manager', 'admin'] as const) {
      const { id } = await master().people.create(localOperator, {
        name: role,
        username: role,
        role,
        password,
      })
      people[role] = { id, web: await signInAs(c.master, role, PASSWORD) }
    }
  })
  after(async () => {
    await c?.close()
  })
  const owners = (): number[] =>
    master()
      .database.db.prepare(
        'SELECT account_id FROM push_subscriptions ORDER BY renewed_at,id',
      )
      .all()
      .map((row) => Number(row.account_id))
  const BAD = 'https://fcm.googleapis.com/secret-path'

  it('U18 serves the pop-ups’ worker to a browser signed out, as its own check for a new one may be', async () => {
    const web = c.master.web!
    const reply = await pinnedFetch(
      web.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + PUSH_WORKER_PATH,
      {},
      web.certificate?.pin,
    )
    assert.equal(reply.status, 200)
    assert.match(reply.headers.get('content-type') ?? '', /^text\/javascript/)
    assert.equal(reply.headers.get('cache-control'), 'no-cache')
  })

  it('U12 two first requests at once are answered one key, whose private half no answer has', async () => {
    const replies = await Promise.all(
      [people.manager, people.admin].map(
        async ({ web }) => await web.request('GET', PUSH_PATH),
      ),
    )
    const keys = replies.map((reply) => {
      assert.equal(reply.status, 200, reply.text)
      return asPushKey(JSON.parse(reply.text)).publicKey
    })
    assert.equal(keys[0], keys[1])
    assert.deepEqual(JSON.parse(replies[0]!.text), { publicKey: keys[0] })
    assert.equal(
      master()
        .database.db.prepare(
          "SELECT COUNT(*) n FROM audit WHERE action='webPush.create'",
        )
        .get()!.n,
      1,
    )
    const { privateKey } = master().push.key()
    const setting = await people.admin.web.request(
      'GET',
      '/api/v2/settings/webPush',
    )
    assert.deepEqual(JSON.parse(setting.text), {
      publicKey: keys[0],
      privateKey: { set: true },
    })
    const write = await people.admin.web.request(
      'PUT',
      '/api/v2/settings/webPush',
      { publicKey: keys[0], privateKey },
    )
    assert.equal(write.status, 400)
    assert.deepEqual(JSON.parse(write.text), {
      error: 'The master makes its push key',
    })
  })

  it('U12 a manager and an administrator put, renew, take over and end a browser; every answer is null', async () => {
    const browser = service.subscribe()
    const end = { endpoint: browser.endpoint }
    const send = async (
      role: Role,
      method: string,
      body: unknown,
    ): Promise<void> => {
      const reply = await people[role].web.request(
        method,
        PUSH_SUBSCRIPTION_PATH,
        body,
      )
      assert.deepEqual(reply, { status: 200, text: 'null' })
    }
    await send('manager', 'PUT', browser)
    await send('manager', 'PUT', browser)
    assert.deepEqual(owners(), [people.manager.id])
    await send('admin', 'PUT', browser)
    assert.deepEqual(owners(), [people.admin.id])
    // No longer the manager's, and not said so.
    await send('manager', 'DELETE', end)
    assert.deepEqual(owners(), [people.admin.id])
    await send('admin', 'DELETE', end)
    await send('admin', 'DELETE', end)
    assert.deepEqual(owners(), [])
  })

  const ROUTES = [
    ['GET', PUSH_PATH],
    ['PUT', PUSH_SUBSCRIPTION_PATH],
    ['DELETE', PUSH_SUBSCRIPTION_PATH],
  ] as const

  it('U12 refuses a developer, a tester, a key of any role, and a request with no session', async () => {
    const browser = service.subscribe()
    const { token } = master().keys.create(localOperator, {
      name: 'admin',
      role: 'admin',
    })
    for (const [method, route] of ROUTES) {
      const body = method === 'GET' ? undefined : browser
      for (const role of ['developer', 'tester'] as const) {
        const reply = await people[role].web.request(method, route, body)
        assert.equal(reply.status, 403, `${role} ${method}`)
      }
      // Beside a good session too: the key is who asks.
      for (const authorization of [
        `Bearer ${token}`,
        'Bearer wrong',
        'Basic x',
      ])
        assert.equal(
          (
            await people.admin.web.request(method, route, body, {
              authorization,
            })
          ).status,
          403,
          `${authorization.slice(0, 8)} ${method}`,
        )
      assert.equal(
        (
          await people.admin.web.request(method, route, body, {
            cookie: undefined,
          })
        ).status,
        401,
      )
    }
    assert.deepEqual(owners(), [])
  })

  it('U12 refuses a change without the page’s proof, or from another origin', async () => {
    const browser = service.subscribe()
    for (const headers of [
      { 'x-mason-csrf': undefined },
      { 'x-mason-csrf': 'wrong' },
      { origin: 'https://evil.example' },
      { origin: undefined },
    ])
      for (const method of ['PUT', 'DELETE'])
        assert.equal(
          (
            await people.admin.web.request(
              method,
              PUSH_SUBSCRIPTION_PATH,
              browser,
              headers,
            )
          ).status,
          403,
          JSON.stringify(headers),
        )
    assert.deepEqual(owners(), [])
  })

  it('U12 refuses a request a host forwards, by its session or by a key', async () => {
    const { token } = master().keys.create(localOperator, {
      name: 'forwarded',
      role: 'admin',
    })
    const forward = async (
      caller: Record<string, unknown>,
      method: string,
      route: string,
    ): Promise<string> => {
      const chunks: Buffer[] = []
      let aborted = ''
      await master().forwarder.forward(
        {
          method,
          path: route,
          ...(method === 'GET'
            ? {}
            : {
                contentType: 'application/json',
                body: Buffer.from(JSON.stringify(service.subscribe())).toString(
                  'base64',
                ),
              }),
          ...caller,
        },
        {
          write: async (chunk: Buffer) => {
            chunks.push(chunk)
          },
          end: () => undefined,
          abort: (reason: string) => {
            aborted = reason
          },
        } as unknown as Stream,
      )
      return aborted === '' ? Buffer.concat(chunks).toString() : aborted
    }
    const account = {
      id: people.admin.id,
      permissionVersion: master().people.person(people.admin.id)!
        .permissionVersion,
    }
    for (const [method, route] of ROUTES) {
      assert.match(
        await forward({ account }, method, route),
        /^A host session may only/,
      )
      assert.match(
        await forward({ authorization: `Bearer ${token}` }, method, route),
        /^\{"status":403,.*\n\{"error":"Pop-ups are for a browser signed in on the master itself"\}$/,
      )
    }
    assert.deepEqual(owners(), [])
  })

  it('U12 refuses a bad body by its status, without quoting it', async () => {
    const { endpoint, keys } = service.subscribe()
    const cases: Array<[unknown, number, RegExp]> = [
      [undefined, 400, /A push address is text/],
      [{ keys }, 400, /A push address is text/],
      [{ endpoint: BAD + '#', keys }, 400, /plain https/],
      [{ endpoint: 'https://localhost/x', keys }, 400, /\(localhost\)/],
      [{ endpoint, keys: { ...keys, auth: 'short' } }, 400, /auth is 16 bytes/],
      [{ endpoint }, 400, /p256dh is 65 bytes/],
      [`{"endpoint":"${BAD}`, 400, /^\{"error":"The body is not JSON"\}$/],
      [`x${BAD}`, 400, /^\{"error":"The body is not JSON"\}$/],
      [{ endpoint, keys, pad: 'x'.repeat(8192) }, 413, /too large/],
    ]
    for (const [body, status, why] of cases) {
      const reply = await people.admin.web.request(
        'PUT',
        PUSH_SUBSCRIPTION_PATH,
        body,
      )
      assert.equal(reply.status, status, reply.text)
      assert.match(reply.text, why)
      for (const text of [endpoint, keys.p256dh, keys.auth, 'secret-path'])
        assert(!reply.text.includes(text), reply.text)
    }
    assert.deepEqual(owners(), [])
  })

  it('U12 answers 410 for an endpoint its push service dropped, repeating no part of it', async () => {
    const browser = service.subscribe()
    master()
      .database.db.prepare(
        "INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at) VALUES(?,'cloudBudget','2026-12:80','gone',?,?)",
      )
      .run(subscriptionId(browser.endpoint), Date.now(), Date.now())
    const reply = await people.manager.web.request(
      'PUT',
      PUSH_SUBSCRIPTION_PATH,
      browser,
    )
    assert.deepEqual(
      [reply.status, JSON.parse(reply.text)],
      [
        410,
        {
          error:
            "The browser's push service has dropped this subscription. The browser must subscribe again",
        },
      ],
    )
    assert.deepEqual(owners(), [])
  })

  it('U12 the half-hourly tick forgets a browser not seen for 90 days', async () => {
    const reply = await people.manager.web.request(
      'PUT',
      PUSH_SUBSCRIPTION_PATH,
      service.subscribe(),
    )
    assert.equal(reply.status, 200)
    await master().backupTick()
    assert.deepEqual(owners(), [people.manager.id])
    master()
      .database.db.prepare('UPDATE push_subscriptions SET renewed_at=0')
      .run()
    await master().backupTick()
    assert.deepEqual(owners(), [])
  })
})
