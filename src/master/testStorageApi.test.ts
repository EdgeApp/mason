import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { pinnedFetch } from '../node/pinnedFetch.js'
import {
  asTestSpace,
  asTestSpaceCreated,
  asTestSpaces,
} from '../shared/api/testStorage.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeSpaces } from '../test/fakeSpaces.js'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { ProviderError } from './cloud/digitalocean.js'
import { localOperator, type Role } from './roles.js'
import type { Master } from './runtime.js'

// API replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

describe('The test storage API', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  const spaces = new FakeSpaces()
  const people: Record<string, number> = {}
  const master = (): Master => c.master.master!

  before(async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'ts-api-'),
    )
    await spaces.start()
    cloud = new FakeCloud(dir)
    cloud.spaces = spaces
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      masterOptions: {
        cloudHosts: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          tickMs: 3_600_000,
          settleMs: 50,
        },
        spaces: {
          endpoint: () => spaces.endpoint,
          fetch: spaces.fetch,
          wait: async () => undefined,
          regions: ['sfo3'],
        },
      },
    })
    await master().settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'e2e',
          name: 'E2E',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    for (const [name, role] of [
      ['mona', 'manager'],
      ['devon', 'developer'],
    ] as Array<[string, Role]>)
      people[name] = (
        await master().people.create(localOperator, {
          name,
          role,
          emails: [`${name}@example.test`],
        })
      ).id
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
    await spaces.close()
  })

  const origin = (): string =>
    c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  /** A request as a signed-in person, with the CSRF proof. */
  const asPerson = async (
    name: string,
    method: string,
    route: string,
    body?: unknown,
    raw?: string,
  ): Promise<{ status: number; json: Json }> => {
    const { token, session } = master().auth.start(people[name]!, '127.0.0.1')
    const response = await pinnedFetch(
      origin() + route,
      {
        method,
        headers: {
          cookie: `${MASTER_SESSION_COOKIE}=${token}`,
          'x-mason-csrf': session.csrf,
          origin: origin(),
          ...(body === undefined && raw === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        ...(body === undefined && raw === undefined
          ? {}
          : { body: raw ?? JSON.stringify(body) }),
      },
      c.master.identity.pin,
    )
    return { status: response.status, json: await response.json() }
  }
  const key = (creator: string, fields: Record<string, unknown>): string =>
    master().keys.create(
      {
        role: 'manager',
        accountId: people[creator]!,
        label: `account:${people[creator]!}`,
      },
      { role: 'manager', ...fields },
    ).token

  it('TA1 a developer is refused; a manager makes, lists, reads and deletes a Space', async () => {
    const refused = await asPerson('devon', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
    })
    assert.equal(refused.status, 403)
    assert.equal(refused.json.error, 'Not allowed for the developer role')
    const made = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-one',
      ttlHours: 2,
    })
    assert.equal(made.status, 201, JSON.stringify(made.json))
    const created = asTestSpaceCreated(made.json)
    assert.equal(created.owner, `account:${people.mona}`)
    const listed = await asPerson('mona', 'GET', '/api/v2/test-storage')
    assert.equal(listed.status, 200)
    assert.deepEqual(
      asTestSpaces(listed.json).spaces.map((space) => space.name),
      ['api-one'],
    )
    const read = await asPerson('mona', 'GET', '/api/v2/test-storage/api-one')
    assert.equal(asTestSpace(read.json).ownerLabel, 'mona')
    for (const shown of [listed.json, read.json])
      for (const field of ['accessKeyId', 'secretAccessKey', 'key_id'])
        assert(!JSON.stringify(shown).includes(field), field)
    const deleting = await asPerson(
      'mona',
      'DELETE',
      '/api/v2/test-storage/api-one',
    )
    assert.equal(deleting.status, 202)
    assert.equal(deleting.json.state, 'deleting')
    await c.until(
      () =>
        (
          master()
            .database.db.prepare(
              "SELECT state FROM test_storage WHERE name='api-one'",
            )
            .get() as { state: string }
        ).state === 'deleted',
      10_000,
      'the teardown',
    )
    const deleted = await asPerson('mona', 'GET', '/api/v2/test-storage')
    assert.deepEqual(deleted.json.spaces, [])
    const all = await asPerson('mona', 'GET', '/api/v2/test-storage?deleted=1')
    assert.equal(all.json.spaces[0].deleteReason, 'deleted')
    assert.equal(
      (await asPerson('mona', 'DELETE', '/api/v2/test-storage/api-one')).status,
      404,
    )
  })

  it('TA2 a key’s permission list narrows it, and a cluster permission ignores its project scope', async () => {
    const builds = await c.api(
      'POST',
      '/api/v2/test-storage',
      { region: 'sfo3' },
      key('mona', { name: 'builds', permissions: ['builds.read'] }),
    )
    assert.equal(builds.status, 403)
    assert.equal(
      builds.json.error,
      "This key's permission list does not include testStorage.use",
    )
    const ci = key('mona', {
      name: 'ci',
      projects: ['fixture'],
      permissions: ['testStorage.use'],
    })
    const made = await c.api(
      'POST',
      '/api/v2/test-storage',
      { region: 'sfo3', name: 'api-ci' },
      ci,
    )
    assert.equal(made.status, 201, made.text)
    // Mona sees her CI key's Space.
    const listed = await asPerson('mona', 'GET', '/api/v2/test-storage')
    assert(
      listed.json.spaces.some(
        (space: { name: string }) => space.name === 'api-ci',
      ),
    )
  })

  it('TA3 answers 400, 404, 409, 413, 502 and 503 with their sentences', async () => {
    const send = async (
      method: string,
      route: string,
      body?: unknown,
    ): Promise<{ status: number; error: string }> => {
      const reply = await c.api(method, route, body)
      return { status: reply.status, error: reply.json?.error }
    }
    assert.deepEqual(
      await send('POST', '/api/v2/test-storage', { region: 'xyz1' }),
      {
        status: 400,
        error:
          'region is one of sfo3, nyc3, ams3, fra1, lon1, sgp1, syd1, blr1, tor1, atl1',
      },
    )
    assert.deepEqual(
      await send('POST', '/api/v2/test-storage', {
        region: 'sfo3',
        name: 'api-ci',
      }),
      { status: 409, error: 'A test Space named api-ci already exists' },
    )
    assert.deepEqual(await send('GET', '/api/v2/test-storage/nope-404'), {
      status: 404,
      error: 'No test Space named nope-404',
    })
    const original = cloud.createSpacesKey.bind(cloud)
    cloud.createSpacesKey = async (
      name,
      grants,
    ): Promise<{ id: string; secret: string }> => {
      if (name.startsWith('mason-ts-'))
        throw new ProviderError('DigitalOcean POST /spaces/keys: 503', 'rate')
      return await original(name, grants)
    }
    try {
      assert.deepEqual(
        await send('POST', '/api/v2/test-storage', {
          region: 'sfo3',
          name: 'api-upstream',
        }),
        {
          status: 502,
          error:
            'Test Space api-upstream could not be made: DigitalOcean POST /spaces/keys: 503',
        },
      )
    } finally {
      cloud.createSpacesKey = original
    }
    // A spend source that cannot be read closes the one budget: 503.
    let down = true
    master().cloudSpend.register({
      kind: 'broken',
      spends: (): boolean => down,
      rows: async () => {
        await Promise.resolve()
        if (down) throw new Error('the meter is down')
        return []
      },
    })
    try {
      assert.deepEqual(
        await send('POST', '/api/v2/test-storage', {
          region: 'sfo3',
          name: 'api-unread',
        }),
        {
          status: 503,
          error:
            'The monthly cloud budget cannot be checked: The cloud spend of broken (the meter is down) could not be read',
        },
      )
    } finally {
      down = false
    }
    // U3.8, U3.13: a spent budget is 409 with the one sentence.
    const cloudSetting = master().settings.value('cloud')
    await master().settings.set(localOperator, 'cloud', {
      monthlyBudget: 0,
      pools: [],
    })
    try {
      assert.deepEqual(
        await send('POST', '/api/v2/test-storage', {
          region: 'sfo3',
          name: 'api-spent',
        }),
        { status: 409, error: 'The monthly cloud budget of $0 is spent' },
      )
    } finally {
      await master().settings.set(
        localOperator,
        'cloud',
        cloudSetting ?? { monthlyBudget: 200, pools: [] },
      )
    }
    const large = await asPerson(
      'mona',
      'POST',
      '/api/v2/test-storage',
      undefined,
      JSON.stringify({ region: 'sfo3', pad: 'x'.repeat(70_000) }),
    )
    assert.equal(large.status, 413)
  })

  it('TA4 an account holding a live test Space cannot be removed', async () => {
    const removed = await c.api('DELETE', '/api/v2/cloud/accounts/e2e')
    assert.equal(removed.status, 400)
    assert.equal(
      removed.json.error,
      'Account e2e is used by test storage (1 Spaces); change or remove it first',
    )
  })
})
