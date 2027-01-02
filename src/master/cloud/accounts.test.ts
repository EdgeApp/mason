import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { controlRequest } from '../../node/control.js'
import { nodeMain, type MainIO } from '../../node/main.js'
import { pinnedFetch } from '../../node/pinnedFetch.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeDeviceFarm, fakeProjectArn } from '../../test/fakeDeviceFarm.js'
import { MASTER_SESSION_COOKIE } from '../auth.js'
import { assertShell, type ShellReply } from '../../test/webShell.js'
import { localOperator } from '../roles.js'
import { migrateMaster } from '../schema.js'
import type { Settings } from '../settings.js'
import { accountId, cloudAccountsArea, storedAccounts } from './accounts.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'accounts-'),
  )
const DO_KEY = 'dop_v1_' + 'a'.repeat(64)
const MAC_KEY = 'nmk_' + 'b'.repeat(40)
const WRONG = 'dop_v1_' + 'e'.repeat(64)
// AWS's documented example key, never a real one.
const AWS_ID = 'AKIAIOSFODNN7EXAMPLE'
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
const AWS_WRONG = 'x'.repeat(40)

describe('Cloud accounts', function () {
  this.timeout(120_000)
  let c: Cluster
  let offset = 0
  let mode: 'ok' | 'timeout' | 'down' | 'odd' = 'ok'
  const calls: string[] = []
  const people: Record<string, number> = {}
  const deviceFarm = new FakeDeviceFarm({
    accessKeyId: AWS_ID,
    secretAccessKey: AWS_SECRET,
    projects: ['other', 'mason'],
    trialMinutes: { total: 1000, remaining: 600 },
    pageSize: 1,
  })

  /** DigitalOcean and NoMac as the master's checks see them. */
  const providers = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url)
    // Device Farm's fake verifies each signature itself.
    if (target.startsWith(deviceFarm.endpoint)) return await fetch(url, init)
    calls.push(target)
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    if (mode === 'timeout') {
      const error = new Error('The operation was aborted due to timeout')
      error.name = 'TimeoutError'
      throw error
    }
    if (mode === 'down')
      return new Response('<h1>Bad gateway</h1>', { status: 502 })
    if (mode === 'odd')
      return Response.json(
        { error: { message: 'Mac use is paused' } },
        { status: 409 },
      )
    if (auth.endsWith(WRONG))
      return Response.json(
        { id: 'unauthorized', message: 'Unable to authenticate you' },
        { status: 401 },
      )
    if (target === 'https://do.example.test/v2/account')
      return Response.json({
        account: {
          email: 'ops@example.com',
          droplet_limit: 25,
          status: 'active',
        },
      })
    if (target === 'https://nomac.example.test/api/v1/me')
      return Response.json({ org: { name: 'Example' } })
    if (target === 'https://nomac.example.test/api/v1/mac/credits')
      return Response.json({
        credits: {
          spendable_microunits: '10000000',
          spendable_seconds: 45000,
          concurrency_limit: 1,
          spending_blocked: false,
        },
      })
    return new Response('{}', { status: 404 })
  }) as typeof fetch

  const origin = (): string =>
    c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const request = async (
    method: string,
    route: string,
    options: { cookie?: string; csrf?: string; body?: unknown } = {},
  ): Promise<{
    status: number
    text: string
    json: Json
    headers: ShellReply['headers']
  }> => {
    const response = await pinnedFetch(
      origin() + route,
      {
        method,
        redirect: 'manual',
        headers: {
          ...(options.cookie == null ? {} : { cookie: options.cookie }),
          ...(options.csrf == null
            ? {}
            : { 'x-mason-csrf': options.csrf, origin: origin() }),
          ...(options.body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      },
      c.master.web!.certificate!.pin,
    )
    const text = await response.text()
    let json: Json
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: response.status, text, json, headers: response.headers }
  }
  /** Asserts a reply is the web app's shell with that status. */
  const shell = (
    reply: Awaited<ReturnType<typeof request>>,
    status = 200,
  ): void => {
    assertShell(reply, status)
  }
  const signIn = (role: string): { cookie: string; csrf: string } => {
    const { token, session } = c.master.master!.auth.start(
      people[role]!,
      '127.0.0.1',
    )
    return { cookie: `${MASTER_SESSION_COOKIE}=${token}`, csrf: session.csrf }
  }
  const io = (): MainIO & { lines: string[] } => {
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

  before(async () => {
    await deviceFarm.start()
    c = await cluster(path.join(root(), 'cluster'), {
      workers: [],
      masterOptions: {
        now: () => Date.now() + offset,
        cloudAccounts: {
          fetch: providers,
          endpoints: {
            digitalocean: 'https://do.example.test/v2',
            nomac: 'https://nomac.example.test/api/v1',
            aws: deviceFarm.endpoint,
          },
        },
      },
    })
    for (const role of ['admin', 'manager', 'developer'] as const)
      people[role] = (
        await c.master.master!.people.create(localOperator, {
          emails: [`${role}@example.test`, `${role}@example.test`],
          name: `${role} person`,
          role,
        })
      ).id
  })
  after(async () => {
    await c?.close()
    await deviceFarm.close()
  })

  it('U1.1 validates provider, id, name and key, and keeps keys write-only', async () => {
    const settings = c.master.master!.settings
    const account = (
      extra: Record<string, unknown>,
    ): Record<string, unknown> => ({
      id: 'do',
      name: 'DigitalOcean',
      provider: 'digitalocean',
      key: DO_KEY,
      ...extra,
    })
    const refuses = async (
      accounts: unknown,
      pattern: RegExp,
    ): Promise<void> => {
      await assert.rejects(
        settings.set(localOperator, 'cloudAccounts', { accounts }),
        pattern,
      )
    }
    await refuses('none', /accounts is a list/)
    await refuses([account({ id: 'Not A Slug' })], /account.id is a slug/)
    await refuses(
      [account({ provider: 'gcp' })],
      /provider is digitalocean, nomac or aws/,
    )
    await refuses([account({ name: '' })], /name is up to 80 characters/)
    await refuses([account({ name: 'x'.repeat(81) })], /name is up to 80/)
    await refuses([account({ name: 'tab\there' })], /name is up to 80/)
    await refuses(
      [account({ key: 'short' })],
      /key is a DigitalOcean API token/,
    )
    await refuses(
      [account({ provider: 'nomac', key: DO_KEY })],
      /key is a NoMac API key/,
    )
    await refuses([account({ key: { keep: true } })], /no stored key to keep/)
    await refuses([account({}), account({})], /listed twice/)
    await refuses([null], /account.id is a slug/)
    await settings.set(localOperator, 'cloudAccounts', {
      accounts: [account({ name: '  DigitalOcean  ' })],
    })
    const shown = settings.get(localOperator, 'cloudAccounts') as Json
    assert.deepEqual(shown.accounts, [
      {
        id: 'do',
        name: 'DigitalOcean',
        provider: 'digitalocean',
        key: { set: true },
        adminKeyed: true,
      },
    ])
    assert(!JSON.stringify(shown).includes(DO_KEY))
    // Keep reuses the stored key; a different provider cannot keep it.
    await settings.set(localOperator, 'cloudAccounts', {
      accounts: [account({ name: 'DO', key: { keep: true } })],
    })
    assert.equal(c.master.master!.cloudAccounts.get('do')!.key, DO_KEY)
    await refuses(
      [account({ provider: 'nomac', key: { keep: true } })],
      /no stored key/,
    )
    // An empty area is no accounts.
    await settings.set(localOperator, 'cloudAccounts', {})
    assert.deepEqual(c.master.master!.cloudAccounts.all(), [])
    assert.deepEqual(storedAccounts(undefined), [])
    assert.equal(accountId('DigitalOcean (prod)', []), 'digitalocean-prod')
    assert.equal(accountId('NoMac', ['nomac', 'nomac-2']), 'nomac-3')
    assert.equal(accountId('***', []), 'account')
    // A replaced provider counts as removal for what uses the account.
    const area = cloudAccountsArea((id) => (id === 'do' ? ['pool p'] : []))
    assert.throws(
      () =>
        area.validate(
          { accounts: [account({ provider: 'nomac', key: MAC_KEY })] },
          { accounts: [account({})] },
          { actor: localOperator, now: 0 },
        ),
      /Account do is used by pool p; change or remove it first/,
    )
  })

  it('U1.2 schema 11 moves cloud.token into the digitalocean account and names it in every pool', () => {
    const dir = root()
    const legacy = (cloud: unknown): DatabaseSync => {
      const db = new DatabaseSync(path.join(dir, `${Math.random()}.sqlite`))
      migrateMaster(db)
      // Back to schema 10 as a master upgraded from 0.1.8 has it.
      db.exec(`ALTER TABLE cloud_machines DROP COLUMN account;
        ALTER TABLE cloud_snapshots DROP COLUMN account;
        DROP TABLE cloud_hosts;
        UPDATE meta SET value='10' WHERE key='master_schema';`)
      if (cloud != null)
        db.prepare(
          "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloud',?,0,'fixture')",
        ).run(JSON.stringify(cloud))
      db.exec(
        "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('linux','ready','s-1vcpu-1gb',0)",
      )
      migrateMaster(db)
      return db
    }
    const setting = (db: DatabaseSync, area: string): Json =>
      JSON.parse(
        (
          (db.prepare('SELECT value FROM settings WHERE area=?').get(area) as
            | { value: string }
            | undefined) ?? { value: 'null' }
        ).value,
      )
    const upgraded = legacy({
      token: DO_KEY,
      monthlyBudget: 50,
      pools: [
        { name: 'linux', type: 'linux' },
        { name: 'big', type: 'big', account: 'other' },
      ],
    })
    assert.deepEqual(setting(upgraded, 'cloudAccounts'), {
      accounts: [
        {
          id: 'digitalocean',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: DO_KEY,
        },
      ],
    })
    assert.deepEqual(setting(upgraded, 'cloud'), {
      monthlyBudget: 50,
      // Schema 24 then labels every pool's machines for setup.
      pools: [
        {
          name: 'linux',
          type: 'linux',
          account: 'digitalocean',
          labels: ['setup'],
        },
        { name: 'big', type: 'big', account: 'other', labels: ['setup'] },
      ],
    })
    assert.equal(
      (
        upgraded.prepare('SELECT account FROM cloud_machines').get() as {
          account: string
        }
      ).account,
      'digitalocean',
    )
    upgraded.close()
    // Without a token there is no account; without a cloud area nothing changes.
    const tokenless = legacy({ monthlyBudget: 10 })
    assert.equal(setting(tokenless, 'cloudAccounts'), null)
    assert.deepEqual(setting(tokenless, 'cloud'), {
      monthlyBudget: 10,
      pools: [],
    })
    assert.equal(
      (
        tokenless.prepare('SELECT account FROM cloud_machines').get() as {
          account: string | null
        }
      ).account,
      null,
    )
    tokenless.close()
    const empty = legacy(undefined)
    assert.equal(setting(empty, 'cloud'), null)
    empty.close()
  })

  it('U1.3 checks show the DigitalOcean account and NoMac credit, each failure its own state, cached for a minute', async () => {
    const admin = c.admin
    const added = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      {
        provider: 'digitalocean',
        name: 'DigitalOcean',
        key: ` ${DO_KEY}\n`,
      },
      admin,
    )
    assert.equal(added.status, 201, added.text)
    assert.deepEqual(added.json, {
      id: 'digitalocean',
      name: 'DigitalOcean',
      provider: 'digitalocean',
      key: { set: true },
      adminKeyed: true,
    })
    const mac = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      {
        id: 'mac',
        provider: 'nomac',
        name: 'NoMac',
        key: MAC_KEY,
      },
      admin,
    )
    assert.equal(mac.status, 201, mac.text)
    // Its limit is there at once, for the pool added next; a new key's too.
    assert.equal(mac.json.mostMacs, 1)
    const keyed = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/mac/key',
      { key: MAC_KEY },
      admin,
    )
    assert.equal(keyed.json.mostMacs, 1, keyed.text)
    const taken = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      {
        id: 'mac',
        provider: 'nomac',
        name: 'Again',
        key: MAC_KEY,
      },
      admin,
    )
    assert.equal(taken.status, 400)
    assert.match(taken.json.error, /already exists/)

    const check = async (id: string): Promise<Json> => {
      const reply = await c.api(
        'POST',
        `/api/v2/cloud/accounts/${id}/check`,
        {},
        admin,
      )
      assert.equal(reply.status, 200, reply.text)
      return reply.json.check
    }
    const digitalocean = await check('digitalocean')
    assert.equal(digitalocean.state, 'ok')
    assert.deepEqual(digitalocean.digitalocean, {
      email: 'ops@example.com',
      dropletLimit: 25,
      status: 'active',
    })
    const nomac = await check('mac')
    assert.equal(nomac.state, 'ok')
    assert.deepEqual(nomac.nomac, {
      credit: 10,
      spendableSeconds: 45000,
      concurrency: 1,
      spendingBlocked: false,
    })
    mode = 'timeout'
    assert.equal((await check('digitalocean')).state, 'timeout')
    mode = 'down'
    const down = await check('mac')
    assert.equal(down.state, 'unavailable')
    assert.match(down.message, /NoMac answered 502/)
    mode = 'odd'
    const odd = await check('mac')
    assert.equal(odd.state, 'error')
    assert.match(odd.message, /409 Mac use is paused/)
    mode = 'ok'
    // A refused key.
    const wrong = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      {
        id: 'wrong',
        provider: 'digitalocean',
        name: 'Wrong',
        key: WRONG,
      },
      admin,
    )
    assert.equal(wrong.status, 201)
    const refused = await check('wrong')
    assert.equal(refused.state, 'refused')
    assert.match(refused.message, /DigitalOcean refused the key/)
    assert.equal(
      (await c.api('POST', '/api/v2/cloud/accounts/none/check', {}, admin))
        .status,
      404,
    )

    // The list shows the last checks; the page's checks reuse them for a minute.
    await check('mac')
    await check('digitalocean')
    const listed = await c.api(
      'GET',
      '/api/v2/cloud/accounts',
      undefined,
      admin,
    )
    assert.deepEqual(
      listed.json.map((entry: Json) => [entry.id, entry.check.state]),
      [
        ['digitalocean', 'ok'],
        ['mac', 'ok'],
        ['wrong', 'refused'],
      ],
    )
    assert(!listed.text.includes(DO_KEY) && !listed.text.includes(MAC_KEY))
    const accounts = c.master.master!.cloudAccounts
    calls.length = 0
    await accounts.checked(localOperator)
    assert.equal(calls.length, 0, 'cached')
    offset += 61_000
    await accounts.checked(localOperator)
    assert.equal(
      calls.length,
      4,
      'one DigitalOcean call each, and /me and /mac/credits',
    )
    // An unreachable provider is unavailable, not refused.
    const failing =
      new (accounts.constructor as typeof import('./accounts.js').CloudAccounts)(
        {
          settings: c.master.master!.settings,
          now: Date.now,
          fetch: (async () => {
            throw new TypeError('fetch failed')
          }) as typeof fetch,
        },
      )
    const unreachable = await failing.check(localOperator, 'digitalocean')
    assert.equal(unreachable.check!.state, 'unavailable')
    assert.match(unreachable.check!.message!, /unreachable: fetch failed/)
    const odder =
      new (accounts.constructor as typeof import('./accounts.js').CloudAccounts)(
        {
          settings: c.master.master!.settings,
          now: Date.now,
          fetch: (async () => Response.json({})) as typeof fetch,
        },
      )
    const blank = await odder.check(localOperator, 'mac')
    assert.deepEqual(blank.check!.nomac, {
      credit: 0,
      spendableSeconds: 0,
      concurrency: 0,
      spendingBlocked: false,
    })
    const blankDo = await odder.check(localOperator, 'digitalocean')
    assert.deepEqual(blankDo.check!.digitalocean, {
      email: '',
      dropletLimit: 0,
      status: '',
    })
  })

  it('U1.4 an account a pool uses cannot be removed, and the refusal names the pool', async () => {
    const admin = c.admin
    await c.master.master!.settings.set(localOperator, 'cloud', {
      pools: [
        {
          name: 'linux',
          type: 'linux',
          account: 'digitalocean',
          region: 'sfo3',
          size: 's-1vcpu-1gb',
          image: 'ubuntu-24-04-x64',
        },
      ],
    })
    const refused = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/digitalocean',
      undefined,
      admin,
    )
    assert.equal(refused.status, 400)
    assert.match(
      refused.json.error,
      /Account digitalocean is used by pool linux/,
    )
    const removed = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/wrong',
      undefined,
      admin,
    )
    assert.equal(removed.status, 200, removed.text)
    assert.equal(
      (await c.api('DELETE', '/api/v2/cloud/accounts/wrong', undefined, admin))
        .status,
      404,
    )
    // With the pool gone, the account can go.
    await c.master.master!.settings.set(localOperator, 'cloud', { pools: [] })
    assert.equal(
      (
        await c.api(
          'DELETE',
          '/api/v2/cloud/accounts/digitalocean',
          undefined,
          admin,
        )
      ).status,
      200,
    )
    assert.deepEqual(
      c.master.master!.cloudAccounts.all().map((account) => account.id),
      ['mac'],
    )
  })

  it('U1.5 /cloud is for administrators and managers, sends changes with CSRF, and never echoes a key', async () => {
    const admin = signIn('admin')
    // The page is the web app's; it reads the accounts with their last
    // check, and Check asks the provider again.
    shell(await request('GET', '/cloud', admin))
    const checked = await request(
      'POST',
      '/api/v2/cloud/accounts/mac/check',
      admin,
    )
    assert.equal(checked.status, 200, checked.text)
    const page = await request('GET', '/api/v2/cloud/accounts', admin)
    assert.equal(page.status, 200, page.text)
    const mac = (page.json as Json[]).find((account) => account.id === 'mac')
    assert.deepEqual(mac.key, { set: true })
    assert.equal(mac.check.nomac.credit, 10)
    assert.equal(mac.check.nomac.spendableSeconds, 45000)
    assert(!page.text.includes(MAC_KEY))
    shell(await request('GET', '/cloud', signIn('manager')))
    const managerSession = await request(
      'GET',
      '/api/v2/session',
      signIn('manager'),
    )
    assert(managerSession.json.permissions.includes('settings.change'))
    shell(await request('GET', '/cloud', signIn('developer')), 403)
    assert.equal(
      (await request('GET', '/api/v2/cloud/accounts', signIn('developer')))
        .status,
      403,
    )
    assert.equal((await request('GET', '/cloud')).status, 303)
    // Changes need the session's CSRF token.
    const body = { provider: 'digitalocean', name: 'Session', key: DO_KEY }
    const forged = await request('POST', '/api/v2/cloud/accounts', {
      cookie: admin.cookie,
      body,
    })
    assert.equal(forged.status, 403)
    const sent = await request('POST', '/api/v2/cloud/accounts', {
      ...admin,
      body,
    })
    assert.equal(sent.status, 201, sent.text)
    assert.equal(sent.json.id, 'session')
    const developerAdd = await request('POST', '/api/v2/cloud/accounts', {
      ...signIn('developer'),
      body: { ...body, name: 'Nope' },
    })
    assert.equal(developerAdd.status, 403)
    // Failed and unchecked accounts read as such.
    mode = 'down'
    await c.api('POST', '/api/v2/cloud/accounts/session/check', {}, c.admin)
    mode = 'ok'
    const failed = (
      (await request('GET', '/api/v2/cloud/accounts', admin)).json as Json[]
    ).find((account) => account.id === 'session')
    assert.equal(failed.check.state, 'unavailable')
    assert.equal(
      failed.check.message,
      'DigitalOcean answered 502; try again later',
    )
    await c.api('DELETE', '/api/v2/cloud/accounts/session', undefined, c.admin)
  })

  it('U1 keeps the most Macs NoMac last said for an account’s key, asks every five minutes or after a start hit the limit, and never for a listing', async () => {
    const { CloudAccounts } = await import('./accounts.js')
    let now = 1_000_000
    let stored = [
      { id: 'mac', name: 'NoMac', provider: 'nomac', key: MAC_KEY },
      { id: 'do', name: 'DO', provider: 'digitalocean', key: DO_KEY },
    ]
    let says: () => Response = () => Response.json({})
    let unreadable = false
    const asked: string[] = []
    const logged: string[] = []
    const accounts = new CloudAccounts({
      settings: {
        value: (): unknown => {
          if (unreadable) throw new Error('disk I/O error')
          return { accounts: stored }
        },
      } as unknown as Settings,
      now: (): number => now,
      log: (line): unknown => logged.push(line),
      fetch: (async (url: string): Promise<Response> => {
        asked.push(url.replace(/^.*\/api\/v1/, ''))
        return await Promise.resolve(says())
      }) as typeof fetch,
    })
    const credits = (most: unknown) => (): Response =>
      Response.json({ credits: { concurrency_limit: most } })
    const after = async (answer: () => Response): Promise<unknown> => {
      says = answer
      now += 5 * 60_000
      await accounts.readMostMacs()
      return accounts.mostMacs('mac')
    }
    assert.equal(accounts.mostMacs('mac'), undefined)
    assert.equal(await after(credits(undefined)), undefined)
    assert.equal(await after(credits(2)), 2)
    assert.equal(await after(credits(10)), 10)
    // No number, a wrong one and no answer keep the last.
    for (const wrong of [undefined, 0, -1, 2.5, 'many'])
      assert.equal(await after(credits(wrong)), 10)
    assert.equal(await after(() => new Response('', { status: 500 })), 10)
    assert.equal(
      await after(() => {
        throw new TypeError('fetch failed')
      }),
      10,
    )
    assert.equal(await after(credits(1)), 1)
    // Only NoMac is asked, once in five minutes, by calls that share a read.
    assert(
      asked.every((route) => route === '/mac/credits' || route === '/account'),
    )
    assert.deepEqual(logged, [
      'NoMac did not say how many Macs the account mac may run at once',
      'NoMac did not say how many Macs the account mac may run at once',
    ])
    // A check whose answer is no number says 0, which the page can read.
    says = credits('many')
    const odd = await accounts.check(localOperator, 'mac')
    assert.deepEqual([odd.check!.nomac!.concurrency, odd.mostMacs], [0, 1])
    // The account's own answer failing says nothing of the number.
    assert.equal(await after(credits(1)), 1)
    logged.length = 0
    assert.equal(
      await after(() =>
        asked.at(-1) === '/account'
          ? new Response('', { status: 503 })
          : Response.json({}),
      ),
      1,
    )
    assert.deepEqual(logged, [])
    // A credit answer without the number: the account's own has it.
    assert.equal(
      await after(() =>
        Response.json(
          asked.at(-1) === '/account' ? { limits: { macs: 6 } } : {},
        ),
      ),
      6,
    )
    // A settings read that fails ends nothing and keeps the last.
    unreadable = true
    now += 5 * 60_000
    await accounts.readMostMacs()
    unreadable = false
    assert.equal(accounts.mostMacs('mac'), 6)
    assert.equal(logged.at(-1), "NoMac's limits were not read: disk I/O error")
    // The ask is still due, and goes out once the settings read again.
    assert.equal(await after(credits(6)), 6)
    asked.length = 0
    says = credits(3)
    await accounts.readMostMacs()
    now += 5 * 60_000 - 1
    await accounts.readMostMacs()
    for (let i = 0; i < 5; i++) accounts.list(localOperator)
    assert.deepEqual(asked, [])
    now += 1
    await Promise.all([accounts.readMostMacs(), accounts.readMostMacs()])
    assert.equal(asked.length, 1)
    assert.deepEqual(
      accounts.list(localOperator).map(({ mostMacs }) => mostMacs),
      [3, undefined],
    )
    // A start that hit the limit has it read at once.
    says = credits(2)
    accounts.limitReached('mac')
    accounts.limitReached('unknown')
    await accounts.readMostMacs()
    assert.equal(accounts.mostMacs('mac'), 2)
    // A person's check reads it too, and a failed one keeps it.
    says = credits(4)
    assert.equal((await accounts.check(localOperator, 'mac')).mostMacs, 4)
    says = (): Response => new Response('', { status: 502 })
    const down = await accounts.check(localOperator, 'mac')
    assert.deepEqual([down.check!.state, down.mostMacs], ['unavailable', 4])
    // A start that hit the limit while a read was under way has it read again.
    says = (): Response => {
      accounts.limitReached('mac')
      return credits(3)()
    }
    now += 5 * 60_000
    await accounts.readMostMacs()
    says = credits(4)
    await accounts.readMostMacs()
    assert.equal(accounts.mostMacs('mac'), 4)
    // An answer for a key replaced meanwhile is dropped.
    const before = stored
    says = (): Response => {
      stored = [{ ...before[0]!, key: `${MAC_KEY}1` }]
      return credits(9)()
    }
    await accounts.check(localOperator, 'mac')
    assert.equal(accounts.mostMacs('mac'), undefined)
    stored = before
    assert.equal(accounts.mostMacs('mac'), 4)
    // Another key may be another account's; a removed account is forgotten.
    stored = [{ ...stored[0]!, key: `${MAC_KEY}2` }]
    assert.equal(accounts.mostMacs('mac'), undefined)
    says = credits(5)
    await accounts.readMostMacs()
    assert.equal(accounts.mostMacs('mac'), 5)
    const again = stored
    stored = []
    await accounts.readMostMacs()
    stored = again
    assert.equal(accounts.mostMacs('mac'), undefined)
  })

  it('U1 gives NoMac’s two reads of a limit one deadline between them', async () => {
    const { CloudAccounts } = await import('./accounts.js')
    const signals: Array<AbortSignal | null | undefined> = []
    const accounts = new CloudAccounts({
      settings: {
        value: (): unknown => ({
          accounts: [
            { id: 'mac', name: 'NoMac', provider: 'nomac', key: MAC_KEY },
          ],
        }),
      } as unknown as Settings,
      now: (): number => 1_000_000,
      fetch: (async (url: string, init: RequestInit): Promise<Response> => {
        signals.push(init.signal)
        return await Promise.resolve(
          Response.json(
            url.endsWith('/account') ? { limits: { macs: 6 } } : {},
          ),
        )
      }) as typeof fetch,
    })
    await accounts.readMostMacs()
    assert.equal(accounts.mostMacs('mac'), 6)
    assert.equal(signals.length, 2)
    assert(signals[0] instanceof AbortSignal)
    assert.equal(signals[1], signals[0])
  })

  it('U1.6 the cloud accounts commands add, list, check and remove', async () => {
    const data = c.master.dir
    const added = (await controlRequest(data, 'cloud.accounts.add', {
      provider: 'digitalocean',
      name: 'Ops',
      key: DO_KEY,
    })) as Json
    assert.equal(added.id, 'ops')
    assert.equal(added.provider, 'digitalocean')
    assert.equal(added.name, 'Ops')
    assert.deepEqual(added.key, { set: true })
    assert(!JSON.stringify(added).includes(DO_KEY))
    const withId = (await controlRequest(data, 'cloud.accounts.add', {
      provider: 'nomac',
      name: 'Mac two',
      key: MAC_KEY,
      id: 'mac2',
    })) as Json
    assert.equal(withId.id, 'mac2')
    const checked = (await controlRequest(data, 'cloud.accounts.check', {
      id: 'ops',
    })) as Json
    assert.equal(checked.id, 'ops')
    assert.equal(checked.provider, 'digitalocean')
    assert.equal(checked.name, 'Ops')
    assert.equal(checked.check.state, 'ok')
    assert.equal(checked.check.digitalocean.email, 'ops@example.com')
    assert.equal(checked.check.digitalocean.dropletLimit, 25)
    const macChecked = (await controlRequest(data, 'cloud.accounts.check', {
      id: 'mac2',
    })) as Json
    assert.equal(macChecked.provider, 'nomac')
    assert.equal(macChecked.name, 'Mac two')
    assert.equal(macChecked.check.state, 'ok')
    assert.equal(macChecked.check.nomac.credit, 10)
    assert.equal(macChecked.check.nomac.concurrency, 1)
    mode = 'down'
    const failed = (await controlRequest(data, 'cloud.accounts.check', {
      id: 'ops',
    })) as Json
    assert.notEqual(failed.check.state, 'ok')
    assert.equal(failed.check.state, 'unavailable')
    assert.match(failed.check.message, /^DigitalOcean answered 502/)
    mode = 'ok'
    const listed = (await controlRequest(data, 'cloud.accounts.list')) as Json[]
    assert(
      listed.some(
        (account) =>
          account.id === 'mac' &&
          account.provider === 'nomac' &&
          account.name === 'NoMac',
      ),
    )
    assert(
      listed.some(
        (account) =>
          account.id === 'ops' &&
          account.provider === 'digitalocean' &&
          account.name === 'Ops' &&
          account.check?.state === 'unavailable',
      ),
    )
    await controlRequest(data, 'cloud.accounts.add', {
      provider: 'nomac',
      name: 'Fresh',
      key: MAC_KEY,
    })
    const unchecked = (await controlRequest(
      data,
      'cloud.accounts.list',
    )) as Json[]
    const fresh = unchecked.find((account) => account.id === 'fresh')
    assert.equal(fresh.provider, 'nomac')
    assert.equal(fresh.name, 'Fresh')
    assert.equal(fresh.check, undefined)
    assert(unchecked.every((entry) => entry.key.set === true))
    assert(!JSON.stringify(unchecked).includes(DO_KEY))
    for (const id of ['ops', 'mac2', 'fresh'])
      assert.equal(
        await controlRequest(data, 'cloud.accounts.remove', { id }),
        null,
      )
    const left = (await controlRequest(data, 'cloud.accounts.list')) as Json[]
    for (const id of ['ops', 'mac2', 'fresh'])
      assert(!left.some((account) => account.id === id))
    await assert.rejects(
      controlRequest(data, 'cloud.accounts.remove', { id: 'ops' }),
      /No cloud account named ops/,
    )
    const moved = io()
    assert.equal(
      await nodeMain(['cloud', 'accounts', 'list', '--data', data], moved),
      1,
    )
    assert.deepEqual(moved.lines, [
      '`cloud` is a mason command now: run `mason cloud …`',
    ])
  })

  it('U1.7 an aws account takes a key id, a write-only secret, a region and a project, each checked', async () => {
    const settings = c.master.master!.settings
    const aws = (extra: Record<string, unknown>): Record<string, unknown> => ({
      id: 'df',
      name: 'Device Farm',
      provider: 'aws',
      key: AWS_SECRET,
      accessKeyId: AWS_ID,
      ...extra,
    })
    const mac = {
      id: 'mac',
      name: 'NoMac',
      provider: 'nomac',
      key: { keep: true },
    }
    const refuses = async (entry: unknown, pattern: RegExp): Promise<void> => {
      await assert.rejects(
        settings.set(localOperator, 'cloudAccounts', {
          accounts: [mac, entry],
        }),
        pattern,
      )
    }
    await refuses(aws({ key: 'short' }), /key is an AWS secret access key/)
    await refuses(aws({ key: DO_KEY }), /key is an AWS secret access key/)
    await refuses(
      aws({ accessKeyId: undefined }),
      /accessKeyId is an AWS access key id/,
    )
    await refuses(
      aws({ accessKeyId: 'AKIDEXAMPLE' }),
      /accessKeyId is an AWS access key id/,
    )
    await refuses(
      aws({ accessKeyId: 'akiaiosfodnn7example' }),
      /df: accessKeyId/,
    )
    // A temporary key id needs a session token the account does not keep.
    await refuses(
      aws({ accessKeyId: 'ASIAIOSFODNN7EXAMPLE' }),
      /df: accessKeyId ASIA… is a temporary key id; temporary credentials are not supported, so use a long-lived access key \(AKIA…\)/,
    )
    await refuses(aws({ region: 'Mars' }), /df: region is an AWS region/)
    await refuses(aws({ region: 7 }), /df: region is an AWS region/)
    await refuses(
      aws({ deviceFarmProject: '' }),
      /deviceFarmProject is a project name/,
    )
    await refuses(
      aws({ deviceFarmProject: 'x'.repeat(257) }),
      /deviceFarmProject/,
    )
    await refuses(aws({ deviceFarmProject: 'tab\there' }), /deviceFarmProject/)
    await refuses(
      aws({ deviceFarmProject: 'arn:aws:devicefarm:nope' }),
      /deviceFarmProject/,
    )
    // A DigitalOcean or NoMac account takes none of the AWS fields.
    await refuses(
      {
        id: 'do2',
        name: 'DO',
        provider: 'digitalocean',
        key: DO_KEY,
        accessKeyId: AWS_ID,
      },
      /do2: accessKeyId is for AWS accounts only/,
    )
    await refuses(
      {
        id: 'm2',
        name: 'M',
        provider: 'nomac',
        key: MAC_KEY,
        region: 'us-west-2',
      },
      /m2: region is for AWS accounts only/,
    )
    // The defaults: us-west-2 and the project `mason`.
    await settings.set(localOperator, 'cloudAccounts', {
      accounts: [mac, aws({})],
    })
    assert.deepEqual(c.master.master!.cloudAccounts.get('df'), {
      id: 'df',
      name: 'Device Farm',
      provider: 'aws',
      key: AWS_SECRET,
      adminKeyed: true,
      accessKeyId: AWS_ID,
      region: 'us-west-2',
      deviceFarmProject: 'mason',
    })
    const shown = settings.get(localOperator, 'cloudAccounts') as Json
    assert.deepEqual(shown.accounts[1].key, { set: true })
    assert(!JSON.stringify(shown).includes(AWS_SECRET))
    // Keep reuses the secret; an ARN is a project too.
    const arn = fakeProjectArn(2)
    await settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        mac,
        aws({
          key: { keep: true },
          region: 'eu-central-1',
          deviceFarmProject: arn,
        }),
      ],
    })
    const kept = c.master.master!.cloudAccounts.get('df')!
    assert.equal(kept.key, AWS_SECRET)
    assert.equal(kept.region, 'eu-central-1')
    assert.equal(kept.deviceFarmProject, arn)
    // Every read shows the secret only as set, with the readable fields.
    const listed = await c.api(
      'GET',
      '/api/v2/cloud/accounts',
      undefined,
      c.admin,
    )
    assert.equal(listed.status, 200, listed.text)
    assert.deepEqual(
      (listed.json as Json[]).find((entry) => entry.id === 'df'),
      {
        id: 'df',
        name: 'Device Farm',
        provider: 'aws',
        key: { set: true },
        adminKeyed: true,
        accessKeyId: AWS_ID,
        region: 'eu-central-1',
        deviceFarmProject: arn,
      },
    )
    assert(!listed.text.includes(AWS_SECRET))
    const control = (await controlRequest(
      c.master.dir,
      'cloud.accounts.list',
    )) as Json[]
    assert(!JSON.stringify(control).includes(AWS_SECRET))
    await settings.set(localOperator, 'cloudAccounts', { accounts: [mac] })
  })

  it('U1.8 an aws account keeps its key id, region and project through every other write', async () => {
    const admin = c.admin
    const added = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      {
        id: 'df',
        name: 'Device Farm',
        provider: 'aws',
        key: ` ${AWS_SECRET}\n`,
        accessKeyId: ` ${AWS_ID} `,
        region: '',
        deviceFarmProject: 'mason-e2e',
      },
      admin,
    )
    assert.equal(added.status, 201, added.text)
    assert.deepEqual(added.json, {
      id: 'df',
      name: 'Device Farm',
      provider: 'aws',
      key: { set: true },
      adminKeyed: true,
      accessKeyId: AWS_ID,
      region: 'us-west-2',
      deviceFarmProject: 'mason-e2e',
    })
    const fields = (): Json => {
      const { accessKeyId, region, deviceFarmProject, key } =
        c.master.master!.cloudAccounts.get('df')!
      return { accessKeyId, region, deviceFarmProject, key }
    }
    const before = fields()
    const other = await c.api(
      'POST',
      '/api/v2/cloud/accounts',
      { id: 'other', name: 'Other', provider: 'digitalocean', key: DO_KEY },
      admin,
    )
    assert.equal(other.status, 201, other.text)
    assert.deepEqual(fields(), before)
    assert.equal(
      (await c.api('DELETE', '/api/v2/cloud/accounts/other', undefined, admin))
        .status,
      200,
    )
    assert.deepEqual(fields(), before)
    // Its own key replaced: the three fields stay.
    const replaced = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_WRONG },
      admin,
    )
    assert.equal(replaced.status, 200, replaced.text)
    assert.equal(replaced.json.accessKeyId, AWS_ID)
    assert.deepEqual(fields(), { ...before, key: AWS_WRONG })
    const back = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_SECRET },
      admin,
    )
    assert.equal(back.status, 200, back.text)
    assert.deepEqual(fields(), before)
    // A rotation replaces the key id with the secret; a bad id is refused.
    const NEW_ID = 'AKIAI44QH8DHBEXAMPLE'
    const rotated = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_WRONG, accessKeyId: ` ${NEW_ID} ` },
      admin,
    )
    assert.equal(rotated.status, 200, rotated.text)
    assert.equal(rotated.json.accessKeyId, NEW_ID)
    assert.deepEqual(fields(), {
      ...before,
      accessKeyId: NEW_ID,
      key: AWS_WRONG,
    })
    const badId = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_SECRET, accessKeyId: 'AKIDEXAMPLE' },
      admin,
    )
    assert.equal(badId.status, 400, badId.text)
    assert.match(badId.text, /accessKeyId is an AWS access key id/)
    assert.deepEqual(fields(), {
      ...before,
      accessKeyId: NEW_ID,
      key: AWS_WRONG,
    })
    const rotatedBack = await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_SECRET, accessKeyId: AWS_ID },
      admin,
    )
    assert.equal(rotatedBack.status, 200, rotatedBack.text)
    assert.deepEqual(fields(), before)
    // The control command takes the same fields.
    const made = (await controlRequest(c.master.dir, 'cloud.accounts.add', {
      provider: 'aws',
      name: 'Second',
      key: AWS_SECRET,
      accessKeyId: 'AKIAI44QH8DHBEXAMPLE',
    })) as Json
    assert.equal(made.id, 'second')
    assert.equal(made.region, 'us-west-2')
    assert.equal(made.deviceFarmProject, 'mason')
    assert.deepEqual(made.key, { set: true })
    await controlRequest(c.master.dir, 'cloud.accounts.remove', {
      id: 'second',
    })
    assert.deepEqual(fields(), before)
  })

  it('U1.9 an aws account check reports Device Farm: trial minutes, the project by name or ARN, a refused key', async () => {
    const admin = c.admin
    const accounts = c.master.master!.cloudAccounts
    const check = async (id = 'df'): Promise<Json> => {
      const reply = await c.api(
        'POST',
        `/api/v2/cloud/accounts/${id}/check`,
        {},
        admin,
      )
      assert.equal(reply.status, 200, reply.text)
      return reply.json.check
    }
    // A name the fake does not have: made on first use, not a failure.
    deviceFarm.calls.length = 0
    const missing = await check()
    assert.equal(missing.state, 'ok', JSON.stringify(missing))
    assert.deepEqual(missing.aws, {
      trialMinutes: { total: 1000, remaining: 600 },
      unmeteredDevices: { ANDROID: 0, IOS: 0 },
      project: { name: 'mason-e2e', missing: true },
    })
    // Signed with the account's key, in us-west-2, paging through projects.
    assert.deepEqual(
      deviceFarm.calls.map((call) => [call.target, call.accessKeyId]),
      [
        ['GetAccountSettings', AWS_ID],
        ['ListProjects', AWS_ID],
        ['ListProjects', AWS_ID],
      ],
    )
    // Found by name.
    const arn = deviceFarm.addProject('mason-e2e')
    assert.deepEqual((await check()).aws.project, { name: 'mason-e2e', arn })
    // Found by ARN, and an unknown ARN is an error.
    const settings = c.master.master!.settings
    const withProject = async (project: string): Promise<void> => {
      await settings.set(localOperator, 'cloudAccounts', {
        accounts: accounts.all().map((entry) => ({
          ...entry,
          key: { keep: true },
          ...(entry.id === 'df' ? { deviceFarmProject: project } : {}),
        })),
      })
    }
    await withProject(fakeProjectArn(2))
    const byArn = await check()
    assert.equal(byArn.state, 'ok')
    assert.deepEqual(byArn.aws.project, {
      name: 'mason',
      arn: fakeProjectArn(2),
    })
    await withProject(fakeProjectArn(99))
    const unknown = await check()
    assert.equal(unknown.state, 'error')
    assert.match(
      unknown.message,
      /Device Farm has no project arn:aws:devicefarm:us-west-2:111122223333:project:/,
    )
    await withProject('mason-e2e')
    // A bad secret is refused, and no error names the key id.
    await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_WRONG },
      admin,
    )
    const refused = await check()
    assert.equal(refused.state, 'refused')
    assert.equal(refused.message, 'Device Farm refused the key')
    await c.api(
      'PUT',
      '/api/v2/cloud/accounts/df/key',
      { key: AWS_SECRET },
      admin,
    )
    // Throttled or failing, Device Farm is unavailable; another refusal is an error.
    deviceFarm.failNext('GetAccountSettings', 400, 'ThrottlingException')
    const throttled = await check()
    assert.equal(throttled.state, 'unavailable')
    assert.match(throttled.message, /ThrottlingException; try again later/)
    deviceFarm.failNext(
      'GetAccountSettings',
      500,
      'ServiceUnavailableException',
    )
    assert.equal((await check()).state, 'unavailable')
    deviceFarm.failNext(
      'ListProjects',
      400,
      'ArgumentException',
      `bad key ${AWS_ID}`,
    )
    const argument = await check()
    assert.equal(argument.state, 'error')
    assert.match(argument.message, /ArgumentException: bad key \[redacted\]/)
    assert(!JSON.stringify(argument).includes(AWS_ID))
    // An unreachable or slow Device Farm.
    const options = {
      settings,
      now: Date.now,
      endpoints: { aws: deviceFarm.endpoint },
    }
    const Accounts =
      accounts.constructor as typeof import('./accounts.js').CloudAccounts
    const down = new Accounts({
      ...options,
      fetch: (async () => {
        throw new TypeError('fetch failed')
      }) as typeof fetch,
    })
    const unreachable = (await down.check(localOperator, 'df')).check!
    assert.equal(unreachable.state, 'unavailable')
    assert.match(
      unreachable.message!,
      /Amazon Web Services is unreachable: fetch failed/,
    )
    const slow = new Accounts({
      ...options,
      fetch: (async () => {
        const error = new Error('The operation was aborted due to timeout')
        error.name = 'TimeoutError'
        throw error
      }) as typeof fetch,
    })
    assert.equal(
      (await slow.check(localOperator, 'df')).check!.state,
      'timeout',
    )
    // A blank answer has no trial and no unmetered devices.
    const blank = new Accounts({
      ...options,
      fetch: (async () => Response.json({})) as typeof fetch,
    })
    assert.deepEqual((await blank.check(localOperator, 'df')).check!.aws, {
      unmeteredDevices: {},
      project: { name: 'mason-e2e', missing: true },
    })
    // Checks are cached for a minute.
    await check()
    deviceFarm.calls.length = 0
    await accounts.check(localOperator, 'df', false)
    assert.equal(deviceFarm.calls.length, 0, 'cached')
    offset += 61_000
    await accounts.check(localOperator, 'df', false)
    assert.equal(deviceFarm.calls[0]?.target, 'GetAccountSettings')
    await c.api('DELETE', '/api/v2/cloud/accounts/df', undefined, admin)
  })
})
