import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
import { proofLog } from '../test/proofLog.js'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { ProviderError } from './cloud/digitalocean.js'
import { SpaceClient } from './cloud/spaces.js'
import { localOperator, type Role } from './roles.js'
import type { Master } from './runtime.js'

// API replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** A testdata/storage answer of the Go CLI's tests. */
const recording = (name: string): Json =>
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../engine/pkg/mason/cmds/testdata/storage/${name}`,
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  )

/**
 * Whether a route's answer and a recording have the same keys at every
 * level and the same value types; an array's every recorded element is
 * held to the route's first.
 */
function sameShape(answered: Json, recorded: Json, at: string): void {
  assert.equal(typeof answered, typeof recorded, `${at}: type`)
  assert.equal(Array.isArray(answered), Array.isArray(recorded), `${at}: array`)
  if (Array.isArray(answered)) {
    if (answered.length > 0)
      recorded.forEach((entry: Json, index: number) => {
        sameShape(answered[0], entry, `${at}[${index}]`)
      })
    return
  }
  if (answered == null || typeof answered !== 'object') return
  assert.deepEqual(
    Object.keys(answered).sort(),
    Object.keys(recorded).sort(),
    `${at}: keys`,
  )
  for (const key of Object.keys(answered))
    sameShape(answered[key], recorded[key], `${at}.${key}`)
}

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
      ['max', 'manager'],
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
        {
          status: 409,
          error:
            'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
        },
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

  it('U6.4 the cors route changes and clears a Space’s cors, for its owner or an admin, and refuses the rest', async () => {
    const route = '/api/v2/test-storage/api-cors/cors'
    const made = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-cors',
      cors: { origins: ['https://example.com'], methods: ['GET'] },
    })
    assert.equal(made.status, 201, JSON.stringify(made.json))
    assert.deepEqual(made.json.cors, {
      origins: ['https://example.com'],
      methods: ['GET'],
      allowedHeaders: ['*'],
      maxAgeSeconds: 3000,
    })
    const changed = await asPerson('mona', 'PUT', route, {
      origins: ['https://a.example', 'https://b.example'],
      methods: ['GET', 'PUT'],
      allowedHeaders: ['content-type'],
      maxAgeSeconds: 600,
    })
    assert.equal(changed.status, 200, JSON.stringify(changed.json))
    assert.deepEqual(asTestSpace(changed.json).cors, {
      origins: ['https://a.example', 'https://b.example'],
      methods: ['GET', 'PUT'],
      allowedHeaders: ['content-type'],
      maxAgeSeconds: 600,
    })
    assert.deepEqual(spaces.corsRule('api-cors')?.headers, ['content-type'])
    const read = await asPerson('mona', 'GET', '/api/v2/test-storage/api-cors')
    assert.deepEqual(read.json.cors, changed.json.cors)
    // Another manager's is 404; a developer is 403; a bad body is 400.
    assert.deepEqual(
      (await asPerson('max', 'PUT', route, { origins: [] })).json,
      { error: 'No test Space named api-cors' },
    )
    assert.equal(
      (await asPerson('devon', 'PUT', route, { origins: [] })).status,
      403,
    )
    const bad = await asPerson('mona', 'PUT', route, {
      origins: ['https://a.example/path'],
      methods: ['GET'],
    })
    assert.equal(bad.status, 400)
    assert.equal(
      bad.json.error,
      'origins is 1 to 20 origins, each * or an http(s) origin with no path, as https://example.com',
    )
    // A Spaces failure is 502 and leaves the row as it was.
    spaces.failNext.set('DeleteBucketCors', 1)
    const down = await asPerson('mona', 'PUT', route, { origins: [] })
    assert.equal(down.status, 502)
    assert.equal(
      down.json.error,
      'The CORS of test Space api-cors could not be changed: Clearing the CORS of Space api-cors: InternalError',
    )
    assert.deepEqual(
      (await asPerson('mona', 'GET', '/api/v2/test-storage/api-cors')).json
        .cors,
      changed.json.cors,
    )
    // The admin clears it (DELETE ?cors), audited.
    const cleared = await c.api('PUT', route, { origins: [] })
    assert.equal(cleared.status, 200, cleared.text)
    assert.equal(cleared.json.cors, undefined)
    assert.equal(spaces.corsRule('api-cors'), undefined)
    assert.deepEqual(
      (
        master()
          .database.db.prepare(
            "SELECT target FROM audit WHERE action='testStorage.cors' ORDER BY id",
          )
          .all() as Json[]
      ).map((entry) => entry.target),
      ['api-cors set', 'api-cors cleared'],
    )
    // Not ready: 409.
    const db = master().database.db
    db.prepare(
      "UPDATE test_storage SET state='deleting' WHERE name='api-cors'",
    ).run()
    try {
      const refused = await asPerson('mona', 'PUT', route, { origins: [] })
      assert.equal(refused.status, 409)
      assert.equal(
        refused.json.error,
        'Test Space api-cors is deleting; its CORS changes only while it is ready',
      )
    } finally {
      db.prepare(
        "UPDATE test_storage SET state='ready' WHERE name='api-cors'",
      ).run()
    }
  })

  it('U6.9 the testdata/storage recordings, cors ones among them, match the routes’ answers', async () => {
    const make = async (name: string, extra: Json = {}): Promise<Json> => {
      const made = await asPerson('mona', 'POST', '/api/v2/test-storage', {
        region: 'sfo3',
        name,
        ...extra,
      })
      assert.equal(made.status, 201, JSON.stringify(made.json))
      return made.json
    }
    sameShape(
      await make('rec-created'),
      recording('created.json'),
      'created.json',
    )
    const withCors = recording('created-cors.json')
    const createdCors = await make('rec-created-cors', {
      cors: { origins: withCors.cors.origins, methods: withCors.cors.methods },
    })
    sameShape(createdCors, withCors, 'created-cors.json')
    assert.deepEqual(createdCors.cors, withCors.cors)
    const set = recording('cors.json')
    const route = '/api/v2/test-storage/rec-created-cors/cors'
    const changed = await asPerson('mona', 'PUT', route, {
      origins: set.cors.origins,
      methods: set.cors.methods,
    })
    sameShape(changed.json, set, 'cors.json')
    assert.deepEqual(changed.json.cors, set.cors)
    const cleared = await asPerson('mona', 'PUT', route, { origins: [] })
    sameShape(cleared.json, recording('cors-cleared.json'), 'cors-cleared.json')
    // Each listed Space, its row set to the recording's state.
    await make('rec-list', { labels: ['rec'] })
    const db = master().database.db
    for (const [index, entry] of (
      recording('list.json').spaces as Json[]
    ).entries()) {
      db.prepare(
        'UPDATE test_storage SET state=?,bytes=?,measured_at=?,error=? WHERE name=?',
      ).run(
        entry.state,
        entry.bytes,
        entry.measuredAt ?? null,
        entry.error ?? null,
        'rec-list',
      )
      const listed = await asPerson('mona', 'GET', '/api/v2/test-storage')
      const answered = (listed.json.spaces as Json[]).find(
        (space) => space.name === 'rec-list',
      )
      sameShape(
        { spaces: [answered] },
        { spaces: [entry] },
        `list.json[${index}]`,
      )
    }
    db.prepare(
      "UPDATE test_storage SET state='ready',measured_at=NULL,error=NULL WHERE name='rec-list'",
    ).run()
    // A recording missing a field the route answers fails, and so does the reverse.
    const lacking = { ...set }
    delete lacking.cors
    assert.throws(() => {
      sameShape(changed.json, lacking, 'lacking')
    }, /lacking: keys/)
    assert.throws(() => {
      sameShape(cleared.json, set, 'extra')
    }, /extra: keys/)
    assert.throws(() => {
      sameShape(changed.json, { ...set, bytes: '0' }, 'typed')
    }, /typed\.bytes: type/)
  })

  it('TA4 an account holding a live test Space cannot be removed', async () => {
    const removed = await c.api('DELETE', '/api/v2/cloud/accounts/e2e')
    assert.equal(removed.status, 400)
    assert.equal(
      removed.json.error,
      'Account e2e is used by test storage (5 Spaces); change or remove it first',
    )
  })

  it('U9.3 U9.5 labels at create, in every answer and in ?label=, and the label recordings, match the routes', async () => {
    const made = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-label',
      labels: ['ci', 'run:42'],
    })
    assert.equal(made.status, 201, JSON.stringify(made.json))
    const recorded = recording('created-labels.json')
    sameShape(made.json, recorded, 'created-labels.json')
    assert.deepEqual(made.json.labels, recorded.labels)
    assert.deepEqual(
      (await asPerson('mona', 'GET', '/api/v2/test-storage/api-label')).json
        .labels,
      ['ci', 'run:42'],
    )
    // Measured, as the recording's Space is.
    master()
      .database.db.prepare(
        "UPDATE test_storage SET bytes=5242880,measured_at=1 WHERE name='api-label'",
      )
      .run()
    // Max's labelled Space: hidden from Mona, shown to the admin.
    assert.equal(
      (
        await asPerson('max', 'POST', '/api/v2/test-storage', {
          region: 'sfo3',
          name: 'api-label-max',
          labels: ['ci'],
        })
      ).status,
      201,
    )
    const names = (answer: Json): string[] =>
      (answer.spaces as Json[]).map((space) => space.name).sort()
    const labelled = await asPerson(
      'mona',
      'GET',
      '/api/v2/test-storage?label=run%3A42',
    )
    assert.equal(labelled.status, 200)
    assert.deepEqual(names(labelled.json), ['api-label'])
    sameShape(labelled.json, recording('list-label.json'), 'list-label.json')
    assert.deepEqual(
      names(
        (await asPerson('mona', 'GET', '/api/v2/test-storage?label=ci')).json,
      ),
      ['api-label'],
    )
    assert.deepEqual(
      names((await c.api('GET', '/api/v2/test-storage?label=ci')).json),
      ['api-label', 'api-label-max'],
    )
    // A bad label, or two, is 400.
    for (const query of ['label=has%20space', 'label=a&label=b']) {
      const bad = await asPerson('mona', 'GET', `/api/v2/test-storage?${query}`)
      assert.equal(bad.status, 400, query)
      assert.equal(
        bad.json.error,
        'label is one label: 1 to 60 letters, digits, colons, hyphens or underscores',
      )
    }
    const refused = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-label-bad',
      labels: ['mason-own'],
    })
    assert.equal(refused.status, 400)
    assert.equal(
      refused.json.error,
      'The label mason-own starts with mason-, which Mason keeps for its own tags',
    )
    // Deleted: the 202 carries them; ?label= finds it again with deleted=1.
    const deleting = await asPerson(
      'mona',
      'DELETE',
      '/api/v2/test-storage/api-label',
    )
    assert.equal(deleting.status, 202)
    assert.deepEqual(deleting.json.labels, ['ci', 'run:42'])
    await c.until(
      () =>
        (
          master()
            .database.db.prepare(
              "SELECT state FROM test_storage WHERE name='api-label'",
            )
            .get() as { state: string }
        ).state === 'deleted',
      10_000,
      'the teardown',
    )
    assert.deepEqual(
      names(
        (await asPerson('mona', 'GET', '/api/v2/test-storage?label=run%3A42'))
          .json,
      ),
      [],
    )
    assert.deepEqual(
      names(
        (
          await asPerson(
            'mona',
            'GET',
            '/api/v2/test-storage?label=run%3A42&deleted=1',
          )
        ).json,
      ),
      ['api-label'],
    )
  })
  it('E4 a Space create rides out a dropped and a cut-off bucket PUT and a 500 key create, and four 500s are a clean 502', async () => {
    const show = (reply: { status: number; json: Json }): string =>
      `${reply.status} ${JSON.stringify(reply.json, (field, value) =>
        field === 'secretAccessKey' ? '<secret>' : value,
      )}`
    spaces.dropNext.set('CreateBucket', { count: 1, after: false })
    spaces.cutNext.set('CreateBucket', 1)
    cloud.createSpacesKeyFaults = ['500']
    const calls = cloud.spacesCalls.length
    proofLog(
      'faults',
      "FakeSpaces.dropNext CreateBucket {count: 1, after: false}, then cutNext CreateBucket 1 (a 500 cut off after 3 of 500 bytes); FakeCloud.createSpacesKeyFaults ['500']",
    )
    const made = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-retry',
    })
    proofLog(
      'POST /api/v2/test-storage {"region":"sfo3","name":"api-retry"}',
      show(made),
    )
    assert.equal(made.status, 201, JSON.stringify(made.json))
    const created = asTestSpaceCreated(made.json)
    assert.equal(spaces.dropNext.get('CreateBucket')!.count, 0)
    assert.equal(spaces.cutNext.get('CreateBucket'), 0)
    assert.deepEqual(cloud.createSpacesKeyFaults, [])
    proofLog(
      'faults left after the create',
      `dropNext CreateBucket count ${spaces.dropNext.get('CreateBucket')!.count} (the dropped PUT was sent again); cutNext CreateBucket ${spaces.cutNext.get('CreateBucket')} (so was the cut-off one); createSpacesKeyFaults ${JSON.stringify(cloud.createSpacesKeyFaults)} (the 500 key create was tried again)`,
    )
    const keyCalls = cloud.spacesCalls.slice(calls)
    proofLog('DigitalOcean Spaces key calls', keyCalls.join('\n'))
    assert.deepEqual(
      keyCalls.filter((call) => call.startsWith('create ')),
      [
        `create mason-tss-${master().masterId}-api-retry-setup`,
        `create mason-tss-${master().masterId}-api-retry-setup`,
        `create mason-ts-${master().masterId}-api-retry`,
      ],
    )
    // The Space works with its key.
    const client = new SpaceClient(
      { endpoint: spaces.endpoint, region: created.region },
      {
        accessKeyId: created.accessKeyId,
        secretAccessKey: created.secretAccessKey,
      },
      spaces.fetch,
    )
    await client.put('api-retry', 'proof.txt', Buffer.from('retried'))
    const read = (await client.get('api-retry', 'proof.txt')).toString()
    proofLog('PUT then GET api-retry/proof.txt with the key', read)
    assert.equal(read, 'retried')
    // Four 500s on the bucket PUT: the retries end, and the create is undone.
    spaces.failNext.set('CreateBucket', 4)
    const failed = await asPerson('mona', 'POST', '/api/v2/test-storage', {
      region: 'sfo3',
      name: 'api-retry-fails',
    })
    proofLog(
      'POST /api/v2/test-storage {"region":"sfo3","name":"api-retry-fails"} (failNext CreateBucket 4)',
      show(failed),
    )
    assert.equal(failed.status, 502)
    assert.equal(
      failed.json.error,
      'Test Space api-retry-fails could not be made: Could not make Space api-retry-fails: InternalError',
    )
    assert.equal(spaces.failNext.get('CreateBucket'), 0)
    const left = {
      bucket: spaces.buckets.has('api-retry-fails'),
      keys: [...spaces.keys.values()]
        .map((key) => key.name)
        .filter((name) => name.includes('api-retry-fails')),
    }
    proofLog('What api-retry-fails left', JSON.stringify(left))
    assert.deepEqual(left, { bucket: false, keys: [] })
    const deleted = await asPerson(
      'mona',
      'GET',
      '/api/v2/test-storage/api-retry-fails',
    )
    assert.equal(deleted.json.state, 'deleted')
    assert.equal(deleted.json.deleteReason, 'failedCreate')
    proofLog(
      'GET /api/v2/test-storage/api-retry-fails',
      `${deleted.status} state=${deleted.json.state} deleteReason=${deleted.json.deleteReason}`,
    )
  })
})
