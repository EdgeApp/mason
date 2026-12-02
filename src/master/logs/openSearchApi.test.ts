import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import {
  asOpenSearchCheckResult,
  asOpenSearchStatus,
  OPENSEARCH_CHECK_PATH,
  OPENSEARCH_STATUS_PATH,
} from '../../shared/api/logShipping.js'
import { cluster, type Cluster } from '../../test/cluster.js'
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
