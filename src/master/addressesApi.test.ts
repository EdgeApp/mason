import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { insertClaim } from '../test/addressRig.js'
import { ProviderError } from './cloud/digitalocean.js'
import { localOperator } from './roles.js'
import {
  asAddressCandidates,
  asAddressPairs,
  asAddressRemoved,
} from '../shared/api/index.js'

// Answers are compared whole and read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** One exchange of address.api.json. */
interface Exchange {
  method: string
  path: string
  body?: Json
  status: number
  answer: Json
}

/** The Go CLI's fixture: the address routes' answers, in order. */
const recorded = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../engine/pkg/mason/cmds/testdata/address.api.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as Record<string, Exchange>

const TOKEN = 'dop_v1_' + 'a'.repeat(64)

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

describe('The address routes', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  const keys: Record<string, string> = {}
  before(async () => {
    const dir = root('addresses-')
    // address.api.json's account.
    cloud = new FakeCloud(dir)
    cloud.addReservedIp('203.0.113.10', 'nyc3')
    cloud.addReservedIp('203.0.113.11', 'sfo3')
    cloud.assignOutside('203.0.113.11', '501')
    cloud.domains_.add('example.com')
    cloud.addRecord('example.com', 'pair-1', '203.0.113.10')
    cloud.addRecord('example.com', 'pair-2', '203.0.113.11')
    cloud.addRecord('example.com', 'www', '198.51.100.5')
    cloud.addRecord('example.com', 'twice', '203.0.113.10')
    cloud.addRecord('example.com', 'twice', '198.51.100.6')
    c = await cluster(path.join(dir, 'cluster'), {
      masterOptions: { cloud: { provider: () => cloud } },
    })
    const master = c.master.master!
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('lease', { role: 'manager', permissions: ['testMachines.lease'] })
    make('other', { role: 'manager', permissions: ['testMachines.lease'] })
    make('manager', { role: 'manager' })
    make('developer', { role: 'developer' })
    make('admin', { role: 'admin' })
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do-test',
          name: 'do-test',
          provider: 'digitalocean',
          key: TOKEN,
        },
      ],
    })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
  })
  const call = async (
    method: string,
    route: string,
    body?: Json,
    key = keys.admin,
  ): Promise<{ status: number; json: Json; text: string }> =>
    await c.api(method, route, body, key)
  /** Empties the pool, releasing any claim a case left. */
  const empty = async (): Promise<void> => {
    const master = c.master.master!
    master.database.db
      .prepare(
        "UPDATE address_assignments SET state='released', release_via='reconcile', released_at=1 WHERE state<>'released'",
      )
      .run()
    for (const pair of master.addressPairs.pool())
      master.addressPairs.remove(localOperator, pair.name)
  }

  it('answers what address.api.json records, in order', async () => {
    const master = c.master.master!
    for (const name of [
      'candidates',
      'candidatesAccount',
      'import',
      'importAgain',
      'list',
      'listAvailable',
      'remove',
      'removeUnknown',
      'listEmpty',
      'importBoth',
      'listHeld',
    ]) {
      if (name === 'listHeld') {
        insertClaim(
          master.database.db,
          'pair-1.example.com',
          '203.0.113.10',
          'do-test',
          'tm-abcdefghij',
          'assigned',
        )
        master.addressPairs.markOutside(
          'pair-2.example.com',
          '501',
          localOperator,
        )
      }
      const exchange = recorded[name]!
      const reply = await call(exchange.method, exchange.path, exchange.body)
      assert.equal(reply.status, exchange.status, `${name}: ${reply.text}`)
      assert.deepEqual(reply.json, exchange.answer, name)
      if (reply.status < 300)
        (name.startsWith('candidates')
          ? asAddressCandidates
          : name === 'remove'
            ? asAddressRemoved
            : asAddressPairs)(reply.json)
    }
    await empty()
  })

  it('checks each route’s permission first: listing for testMachines.lease, the rest for testMachines.manage', async () => {
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com'],
    })
    const calls = cloud.ipCalls.length
    for (const [method, route, body] of [
      ['GET', '/api/v2/addresses/candidates', undefined],
      ['POST', '/api/v2/addresses', { names: ['pair-2.example.com'] }],
      ['DELETE', '/api/v2/addresses/pair-1.example.com', undefined],
    ] as Array<[string, string, Json]>)
      for (const key of [keys.lease, keys.manager, keys.developer]) {
        const reply = await call(method, route, body, key)
        assert.equal(reply.status, 403, `${method} ${route}: ${reply.text}`)
      }
    const developer = await call(
      'GET',
      '/api/v2/addresses',
      undefined,
      keys.developer,
    )
    assert.equal(developer.status, 403)
    assert.equal(developer.json.error, 'Not allowed for the developer role')
    assert.equal(
      (await call('GET', '/api/v2/addresses', undefined, 'nope')).status,
      401,
    )
    // The holding machine is shown to every testMachines.lease key.
    insertClaim(
      c.master.master!.database.db,
      'pair-1.example.com',
      '203.0.113.10',
      'do-test',
      'tm-bcdefghijk',
      'assigned',
    )
    for (const key of [keys.lease, keys.other, keys.manager, keys.admin]) {
      const reply = await call('GET', '/api/v2/addresses', undefined, key)
      assert.equal(reply.status, 200)
      assert.equal(reply.json.pairs[0].machine, 'tm-bcdefghijk')
    }
    assert.equal(cloud.ipCalls.length, calls)
    await empty()
    assert.deepEqual(
      (await call('GET', '/api/v2/addresses?available=1')).json,
      { pairs: [] },
    )
  })

  it('reads its queries and bodies', async () => {
    for (const [route, sentence] of [
      ['/api/v2/addresses?available=yes', 'available is 1 or absent'],
      [
        '/api/v2/addresses/candidates?account=a&account=b',
        'account is given once',
      ],
      [
        '/api/v2/addresses/candidates?account=nope',
        'No DigitalOcean account named nope',
      ],
    ]) {
      const reply = await call('GET', route!)
      assert.equal(reply.status, sentence!.startsWith('No') ? 404 : 400, route)
      assert.equal(reply.json.error, sentence, route)
    }
    assert.equal(
      (await call('GET', '/api/v2/addresses?available=0')).status,
      200,
    )
    const empty = await call('POST', '/api/v2/addresses', {})
    assert.equal(empty.status, 400)
    assert.equal(empty.json.error, 'names is a list of DNS names')
    const missing = await call('POST', '/api/v2/addresses', {
      names: ['www.example.com'],
    })
    assert.equal(missing.status, 422)
    assert.equal(
      missing.json.error,
      'www.example.com is not an A record of a reserved IP in do-test',
    )
    // A provider that refuses is 502 with its sentence.
    const reservedIps = cloud.reservedIps.bind(cloud)
    cloud.reservedIps = async (): Promise<never> => {
      throw new ProviderError(
        'DigitalOcean GET /reserved_ips: 503 down',
        'unavailable',
      )
    }
    try {
      const down = await call('GET', '/api/v2/addresses/candidates')
      assert.equal(down.status, 502)
      assert.equal(down.json.error, 'DigitalOcean GET /reserved_ips: 503 down')
    } finally {
      cloud.reservedIps = reservedIps
    }
  })

  it('is mounted before masterApi’s catch-all, and leaves the test-machine routes as they are', async () => {
    const listed = await call('GET', '/api/v2/addresses', undefined, keys.lease)
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.json, { pairs: [] })
    const nope = await call('GET', '/api/v2/nope')
    assert.equal(nope.status, 404)
    assert.deepEqual(nope.json, { error: 'Not found' })
    const machines = await call(
      'GET',
      '/api/v2/test-machines',
      undefined,
      'nope',
    )
    assert.equal(machines.status, 401)
    assert.equal(typeof machines.json.error, 'string')
    assert.equal(
      (await call('GET', '/api/v2/test-machines', undefined, keys.lease))
        .status,
      200,
    )
    const unknown = await call(
      'GET',
      '/api/v2/test-machines/tm-nonexistent',
      undefined,
      keys.lease,
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(Object.keys(unknown.json), ['error'])
  })

  it('refuses settings writes to addressPairs, and an account with pairs cannot be removed until they are', async () => {
    const master = c.master.master!
    assert.equal(
      master.settings.names().filter((name) => name === 'addressPairs').length,
      1,
    )
    const write = await call('PUT', '/api/v2/settings/addressPairs', {
      pairs: [],
    })
    assert.equal(write.status, 403)
    assert.equal(
      write.json.error,
      'Address pairs are changed with mason address',
    )
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com', 'pair-2.example.com'],
    })
    const read = await call('GET', '/api/v2/settings/addressPairs')
    assert.equal(read.status, 200)
    assert.deepEqual(
      read.json.pairs.map((pair: Json) => pair.name),
      ['pair-1.example.com', 'pair-2.example.com'],
    )
    await assert.rejects(
      master.cloudAccounts.remove(localOperator, 'do-test'),
      /Account do-test is used by address pair pair-1.example.com, address pair pair-2.example.com; change or remove them first/,
    )
    await empty()
    await master.cloudAccounts.remove(localOperator, 'do-test')
    assert.equal(master.cloudAccounts.get('do-test'), undefined)
    const none = await call('GET', '/api/v2/addresses/candidates')
    assert.equal(none.status, 404)
    assert.equal(none.json.error, 'No DigitalOcean account')
  })
})
