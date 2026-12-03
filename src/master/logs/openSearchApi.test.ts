import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import {
  asOpenSearchCheckResult,
  asOpenSearchOptions,
  asOpenSearchStatus,
  asProvisionStatus,
  OPENSEARCH_CHECK_PATH,
  OPENSEARCH_OPTIONS_PATH,
  OPENSEARCH_PROVISION_PATH,
  OPENSEARCH_PROVISIONED_PATH,
  OPENSEARCH_STATUS_PATH,
} from '../../shared/api/logShipping.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import {
  FAKE_REGIONS,
  FAKE_SIZES,
  FakeDoDatabases,
} from '../../test/fakeDoDatabases.js'
import { FakeOpenSearch } from '../../test/fakeOpenSearch.js'
import { localOperator } from '../roles.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'opensearch-api-'),
  )

describe('The OpenSearch routes, through the master’s whole app', function () {
  this.timeout(120_000)
  let c: Cluster
  let fake: FakeOpenSearch
  const texts: string[] = []
  const call = async (
    method: string,
    route: string,
    body: unknown,
    key: string,
    // API responses are read field by field in assertions.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ status: number; json: any; text: string }> => {
    const reply = await c.api(method, route, body, key)
    texts.push(reply.text)
    return reply
  }
  const key = (role: 'admin' | 'manager' | 'developer' | 'tester'): string =>
    c.master.master!.keys.create(localOperator, { role, name: `os ${role}` })
      .token

  before(async () => {
    fake = new FakeOpenSearch({ password: 'route-test-opensearch-secret' })
    await fake.start()
    c = await cluster(root())
  })
  after(async () => {
    await c?.close()
    await fake?.close()
  })

  it('GET …/opensearch answers anyone who reads settings; its systemSource follows the host', async () => {
    const manager = await call(
      'GET',
      OPENSEARCH_STATUS_PATH,
      undefined,
      key('manager'),
    )
    assert.equal(manager.status, 200, manager.text)
    const status = asOpenSearchStatus(manager.json)
    assert.equal(status.store, 'local')
    assert.equal(status.systemSource, 'link')
    assert.equal(status.retentionDays, 30)
    assert.equal(status.retention, 'master')
    assert.deepEqual(status.queue, {
      rows: 0,
      bytes: 0,
      boundBytes: 1024 * 1024 * 1024,
      droppedSystem: 0,
    })
    const developer = await call(
      'GET',
      OPENSEARCH_STATUS_PATH,
      undefined,
      key('developer'),
    )
    assert.equal(developer.status, 403, developer.text)
    const anonymous = await call(
      'GET',
      OPENSEARCH_STATUS_PATH,
      undefined,
      'v1.nope',
    )
    assert.equal(anonymous.status, 401, anonymous.text)
  })

  it('POST …/check is an administrator’s: the version and health, or the reason; {keep: true} uses the stored password', async () => {
    const admin = key('admin')
    const body = {
      url: fake.url,
      username: fake.username,
      password: fake.password,
      caCertificate: fake.ca,
    }
    const ok = await call('POST', OPENSEARCH_CHECK_PATH, body, admin)
    assert.equal(ok.status, 200, ok.text)
    assert.deepEqual(asOpenSearchCheckResult(ok.json), {
      ok: true,
      version: '2.19.0',
      clusterName: 'fake-cluster',
      health: 'green',
      ism: true,
    })
    const manager = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      body,
      key('manager'),
    )
    assert.equal(manager.status, 403, manager.text)
    const wrong = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      { ...body, password: 'wrong' },
      admin,
    )
    assert.equal(wrong.status, 400)
    assert.equal(wrong.json.error, 'OpenSearch refused the credentials')
    const unreachable = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      { ...body, url: 'https://127.0.0.1:1' },
      admin,
    )
    assert.equal(unreachable.status, 400)
    assert.match(unreachable.json.error, /^OpenSearch is unreachable: /)
    fake.version = '1.3.0'
    const old = await call('POST', OPENSEARCH_CHECK_PATH, body, admin)
    fake.version = '2.19.0'
    assert.equal(old.status, 400)
    assert.match(old.json.error, /Mason needs OpenSearch 2.0 or later/)
    const noCa = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      { ...body, caCertificate: undefined },
      admin,
    )
    assert.equal(noCa.status, 400)
    assert.match(noCa.json.error, /^OpenSearch is unreachable: /)
    // A stored password, kept: stored with the local store, so no check.
    const stored = await call(
      'PUT',
      '/api/v2/settings/logShipping',
      { url: fake.url, username: fake.username, password: fake.password },
      admin,
    )
    assert.equal(stored.status, 200, stored.text)
    const kept = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      { ...body, password: { keep: true } },
      admin,
    )
    assert.equal(kept.status, 200, kept.text)
    // Only for the stored URL and username.
    const elsewhere = await call(
      'POST',
      OPENSEARCH_CHECK_PATH,
      { ...body, username: 'someone', password: { keep: true } },
      admin,
    )
    assert.equal(elsewhere.status, 400, elsewhere.text)
    assert.match(
      elsewhere.json.error,
      /Enter the password for the new username/,
    )
  })

  it('connecting and disconnecting through the settings route: the status follows, and no answer holds the password', async () => {
    const admin = key('admin')
    const connected = await call(
      'PUT',
      '/api/v2/settings/logShipping',
      {
        store: 'opensearch',
        url: fake.url,
        username: fake.username,
        password: fake.password,
        caCertificate: fake.ca,
        retentionDays: 45,
      },
      admin,
    )
    assert.equal(connected.status, 200, connected.text)
    assert.deepEqual(connected.json.password, { set: true })
    await c.until(
      () => c.master.master!.logShipping.status().switch?.phase === 'done',
      10_000,
      'the switch',
    )
    const status = asOpenSearchStatus(
      (await call('GET', OPENSEARCH_STATUS_PATH, undefined, key('manager')))
        .json,
    )
    assert.equal(status.store, 'opensearch')
    assert.equal(status.switch?.phase, 'done')
    assert.equal(status.switch?.copied, 0)
    assert.equal(status.retentionDays, 45)
    assert.equal(status.retention, 'ism')
    assert.equal(status.systemSource, 'opensearch')
    assert.equal(status.connection?.host, new URL(fake.url).host)
    assert.equal(status.connection?.version, '2.19.0')
    assert.equal(fake.templates.size, 4)
    const local = await call(
      'PUT',
      '/api/v2/settings/logShipping',
      { store: 'local' },
      admin,
    )
    assert.equal(local.status, 200, local.text)
    await c.until(
      () => c.master.master!.logShipping.status().systemSource === 'link',
      10_000,
      'the disconnect',
    )
    const after = asOpenSearchStatus(
      (await call('GET', OPENSEARCH_STATUS_PATH, undefined, admin)).json,
    )
    assert.equal(after.store, 'local')
    assert.equal(after.switch, undefined)
    for (const text of texts) assert(!text.includes(fake.password), text)
  })
})

describe('Create on DigitalOcean’s routes, through the master’s whole app', function () {
  this.timeout(120_000)
  let c: Cluster
  let fake: FakeOpenSearch
  let api: FakeDoDatabases
  const texts: string[] = []
  const call = async (
    method: string,
    route: string,
    body: unknown,
    key: string,
    // API responses are read field by field in assertions.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ status: number; json: any; text: string }> => {
    const reply = await c.api(method, route, body, key)
    texts.push(reply.text)
    return reply
  }
  const key = (role: 'admin' | 'manager'): string =>
    c.master.master!.keys.create(localOperator, { role, name: `do ${role}` })
      .token

  before(async () => {
    fake = new FakeOpenSearch({ password: 'provision-route-secret' })
    await fake.start()
    api = new FakeDoDatabases({
      connection: fake.url,
      user: fake.username,
      password: fake.password,
      ca: fake.ca,
    })
    await api.start()
    c = await cluster(root(), { master: { testEndpoints: true } })
    const master = c.master.master!
    await master.cloudAccounts.add(localOperator, {
      id: 'do',
      name: 'do',
      provider: 'digitalocean',
      key: 'route-do-token-0123456789',
    })
    // A manager's account: its key may be the manager's own.
    await master.cloudAccounts.add(
      { role: 'manager', label: 'test manager' },
      {
        id: 'do-manager',
        name: 'do-manager',
        provider: 'digitalocean',
        key: 'route-do-token-managers-own',
      },
    )
    await master.settings.set(localOperator, 'logShipping', {
      endpoints: { digitalocean: api.api, publicAddressUrl: `${api.url}/ip` },
    })
  })
  after(async () => {
    await c?.close()
    await api?.close()
    await fake?.close()
  })

  it('options, provision and delete are an administrator’s: 202 with the cluster, 409 when one exists or while connected, the delete’s 400, 404 and 204', async () => {
    const admin = key('admin')
    const manager = key('manager')
    const options = await call(
      'GET',
      `${OPENSEARCH_OPTIONS_PATH}?account=do`,
      undefined,
      admin,
    )
    assert.equal(options.status, 200, options.text)
    assert.deepEqual(asOpenSearchOptions(options.json), {
      account: 'do',
      regions: FAKE_REGIONS,
      versions: ['2'],
      sizes: FAKE_SIZES,
    })
    const unknown = await call(
      'GET',
      `${OPENSEARCH_OPTIONS_PATH}?account=nobody`,
      undefined,
      admin,
    )
    assert.equal(unknown.status, 400, unknown.text)
    const requests = api.requests.length
    for (const [method, route, body] of [
      ['GET', `${OPENSEARCH_OPTIONS_PATH}?account=do-manager`, undefined],
      [
        'POST',
        OPENSEARCH_PROVISION_PATH,
        { account: 'do-manager', region: 'nyc3', size: FAKE_SIZES[0] },
      ],
    ] as const) {
      const unvouched = await call(method, route, body, admin)
      assert.equal(
        unvouched.status,
        409,
        `${method} ${route} ${unvouched.text}`,
      )
      assert.match(
        unvouched.text,
        /An administrator must re-enter the key of account do-manager/,
      )
    }
    assert.equal(api.requests.length, requests)
    for (const [method, route, body] of [
      ['GET', `${OPENSEARCH_OPTIONS_PATH}?account=do`, undefined],
      [
        'POST',
        OPENSEARCH_PROVISION_PATH,
        { account: 'do', region: 'nyc3', size: FAKE_SIZES[0] },
      ],
      ['DELETE', OPENSEARCH_PROVISIONED_PATH, { confirm: 'x' }],
    ] as const) {
      const refused = await call(method, route, body, manager)
      assert.equal(refused.status, 403, `${method} ${route} ${refused.text}`)
    }
    const none = await call(
      'DELETE',
      OPENSEARCH_PROVISIONED_PATH,
      { confirm: 'x' },
      admin,
    )
    assert.equal(none.status, 404, none.text)
    const made = await call(
      'POST',
      OPENSEARCH_PROVISION_PATH,
      { account: 'do', region: 'nyc3', size: FAKE_SIZES[0] },
      admin,
    )
    assert.equal(made.status, 202, made.text)
    const { provisioned } = asProvisionStatus(made.json)
    assert.equal(provisioned.state, 'creating')
    assert.match(provisioned.name, /^mason-logs-[0-9a-f]{8}$/)
    const again = await call(
      'POST',
      OPENSEARCH_PROVISION_PATH,
      { account: 'do', region: 'nyc3', size: FAKE_SIZES[0] },
      admin,
    )
    assert.equal(again.status, 409, again.text)
    // Online 0 s after the create; a restart resumes the wait at once.
    await c.restartMaster()
    await c.until(
      () =>
        c.master.master!.logShipping.status().switch?.phase === 'done' ||
        undefined,
      30_000,
      'online and connected',
    )
    const status = asOpenSearchStatus(
      (await call('GET', OPENSEARCH_STATUS_PATH, undefined, manager)).json,
    )
    assert.equal(status.store, 'opensearch')
    assert.equal(status.provisioned?.state, 'online')
    assert.equal(status.provisioned?.trustedAddress, '203.0.113.7')
    const connected = await call(
      'DELETE',
      OPENSEARCH_PROVISIONED_PATH,
      { confirm: provisioned.name },
      admin,
    )
    assert.equal(connected.status, 409, connected.text)
    const local = await call(
      'PUT',
      '/api/v2/settings/logShipping',
      { store: 'local' },
      admin,
    )
    assert.equal(local.status, 200, local.text)
    const wrong = await call(
      'DELETE',
      OPENSEARCH_PROVISIONED_PATH,
      { confirm: 'wrong' },
      admin,
    )
    assert.equal(wrong.status, 400, wrong.text)
    const deleted = await call(
      'DELETE',
      OPENSEARCH_PROVISIONED_PATH,
      { confirm: provisioned.name },
      admin,
    )
    assert.equal(deleted.status, 204, deleted.text)
    assert.equal(api.databases.size, 0)
    const setting = await call(
      'GET',
      '/api/v2/settings/logShipping',
      undefined,
      admin,
    )
    assert.equal(setting.json.provisioned, undefined)
    assert.equal(setting.json.url, undefined)
    // A failed create answers 400 with DigitalOcean's message; the status shows it.
    api.failCreate = 422
    const quota = await call(
      'POST',
      OPENSEARCH_PROVISION_PATH,
      { account: 'do', region: 'nyc3', size: FAKE_SIZES[0] },
      admin,
    )
    assert.equal(quota.status, 400, quota.text)
    assert.equal(
      quota.json.error,
      'DigitalOcean POST /databases: 422 You have reached the database cluster limit for your account',
    )
    assert.equal(
      c.master.master!.logShipping.status().provisioned?.state,
      'failed',
    )
    for (const text of texts) {
      assert(!text.includes(fake.password), text)
      assert(!text.includes('route-do-token-0123456789'), text)
    }
  })
})
