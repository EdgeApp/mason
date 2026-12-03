import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { SESSION_COOKIE } from '../auth/routes.js'
import { hostPrincipalNames } from '../host/principals.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type { RunningNode } from '../node/serve.js'
import { asPrincipalNames } from '../shared/api/testDevices.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { askedPrincipals, PRINCIPALS_MAX } from './principals.js'
import { localOperator } from './roles.js'

const root = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'principals-'),
  )

describe('Lease holders’ names: GET /api/v2/principals', function () {
  this.timeout(120_000)
  let c: Cluster
  let host: RunningNode
  let tester: number
  let keys: { tester: string; listed: string; testerId: string }

  before(async () => {
    c = await cluster(path.join(root(), 'cluster'))
    host = await c.startHost('host')
    const master = c.master.master!
    // The host serves sessions once it knows its origin.
    await master.settings.set(localOperator, 'host', {
      origin: host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:'),
      workerOrigin: host.web!.url,
    })
    tester = (
      await master.people.create(localOperator, {
        name: 'Tess Tester',
        role: 'tester',
        emails: ['tess@example.test'],
      })
    ).id
    const testerKey = master.keys.create(localOperator, {
      role: 'tester',
      name: 'bench runner',
    })
    keys = {
      tester: testerKey.token,
      testerId: testerKey.id,
      listed: master.keys.create(localOperator, {
        role: 'manager',
        name: 'no devices',
        permissions: ['nodes.read'],
      }).token,
    }
    await c.until(
      () =>
        host
          .host!.cache.db.prepare('SELECT 1 FROM accounts WHERE id=?')
          .get(tester) ?? undefined,
      20_000,
      'the tester on the host',
    )
  })
  after(async () => {
    await c?.close()
  })

  it('reads the asked principals: repeated or comma-separated, each once, at most 100', () => {
    assert.deepEqual(askedPrincipals('account:1,key:7, ,account:1'), [
      'account:1',
      'key:7',
    ])
    assert.deepEqual(askedPrincipals(['a', 'b,c']), ['a', 'b', 'c'])
    assert.deepEqual(askedPrincipals(undefined), [])
    assert.equal(
      askedPrincipals(
        Array.from({ length: 150 }, (_, i) => `key:${i}`).join(','),
      ).length,
      PRINCIPALS_MAX,
    )
    assert.deepEqual(askedPrincipals('x'.repeat(201)), [])
  })

  it('on the master: accounts and keys by name, an unknown one raw; testDevices.read needed', async () => {
    const sub = `account:${tester},key:${keys.testerId},key:99,account:999,local operator`
    const answer = await c.api(
      'GET',
      `/api/v2/principals?sub=${encodeURIComponent(sub)}`,
      undefined,
      keys.tester,
    )
    assert.equal(answer.status, 200, answer.text)
    assert.deepEqual(asPrincipalNames(answer.json), {
      [`account:${tester}`]: 'Tess Tester',
      [`key:${keys.testerId}`]: 'key "bench runner"',
      'key:99': 'key:99',
      'account:999': 'account:999',
      'local operator': 'local operator',
    })
    const refused = await c.api(
      'GET',
      '/api/v2/principals?sub=account:1',
      undefined,
      keys.listed,
    )
    assert.deepEqual(
      [refused.status, refused.json],
      [
        403,
        {
          error: "This key's permission list does not include testDevices.read",
        },
      ],
    )
  })

  it('on the host: accounts from its cache, keys as "key <id>"', async () => {
    const { token } = host.host!.accounts.startSession(tester)
    const origin = host.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    const response = await pinnedFetch(
      `${origin}/api/v2/principals?sub=account:${tester},key:${keys.testerId}`,
      { headers: { cookie: `${SESSION_COOKIE}=${token}` } },
      host.web!.certificate!.pin,
    )
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      [`account:${tester}`]: 'Tess Tester',
      [`key:${keys.testerId}`]: `key ${keys.testerId}`,
    })
    assert.deepEqual(
      hostPrincipalNames(host.host!, ['account:999', 'someone']),
      { 'account:999': 'account:999', someone: 'someone' },
    )
    const anonymous = await pinnedFetch(
      `${origin}/api/v2/principals?sub=account:1`,
      {},
      host.web!.certificate!.pin,
    )
    assert.equal(anonymous.status, 401)
  })
})
