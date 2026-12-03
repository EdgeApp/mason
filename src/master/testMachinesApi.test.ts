import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import { DigitalOcean } from './cloud/digitalocean.js'
import type { DigitalOceanPages } from './machines/catalog.js'
import { localOperator } from './roles.js'
import { asTestMachinePlatforms } from '../shared/api/index.js'

// Answers are compared whole and read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** One exchange of machine.api.json, and the cloud accounts the master holds for it. */
interface Exchange {
  accounts: string[]
  method: string
  path: string
  status: number
  answer: Json
}

/** The Go CLI's fixture: the route's answers for the DigitalOcean pages it names. */
const recorded = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../engine/pkg/mason/cmds/testdata/machine.api.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as Record<string, Exchange> & { digitalocean: DigitalOceanPages }

/** The two accounts the exchanges name: do-test answers, do-refused is refused. */
const TOKENS: Record<string, string> = {
  'do-test': 'dop_v1_' + 'a'.repeat(64),
  'do-refused': 'dop_v1_' + 'b'.repeat(64),
}

/** DigitalOcean's catalog routes, answering the recorded pages to do-test's token. */
class FakeDigitalOcean {
  server!: Server
  base = ''
  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://api')
      const send = (status: number, value: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (req.headers.authorization !== `Bearer ${TOKENS['do-test']}`) {
        send(401, { id: 'Unauthorized', message: 'Unable to authenticate you' })
        return
      }
      const field = url.pathname.replace('/v2/', '') as keyof DigitalOceanPages
      if (!['regions', 'sizes', 'images'].includes(field)) {
        send(404, { id: 'not_found', message: 'not found' })
        return
      }
      send(200, { [field]: recorded.digitalocean[field], links: {} })
    })
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v2`
  }
}

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

describe('The test-machine platforms route', function () {
  this.timeout(120_000)
  const api = new FakeDigitalOcean()
  let c: Cluster
  const keys: Record<string, string> = {}
  before(async () => {
    await api.start()
    c = await cluster(root('test-machines-'), {
      masterOptions: {
        cloud: {
          provider: (token: string) => new DigitalOcean(token, api.base),
        },
      },
    })
    const master = c.master.master!
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('lease', { role: 'manager', permissions: ['testMachines.lease'] })
    make('manager', { role: 'manager' })
    make('listed', { role: 'manager', permissions: ['settings.read'] })
    make('developer', { role: 'developer' })
    make('admin', { role: 'admin' })
  })
  after(async () => {
    await c?.close()
    api.server.close()
  })

  const holding = async (accounts: string[]): Promise<void> => {
    await c.master.master!.settings.set(localOperator, 'cloudAccounts', {
      accounts: accounts.map((id) => ({
        id,
        name: id,
        provider: 'digitalocean',
        key: TOKENS[id],
      })),
    })
  }
  const get = async (route: string, key = keys.lease): Promise<Json> =>
    await c.api('GET', route, undefined, key)

  it('answers what machine.api.json records, for the pages it names', async () => {
    for (const name of [
      'platforms',
      'resolution',
      'unmatched',
      'failed',
      'unanswered',
    ]) {
      const exchange = recorded[name]!
      await holding(exchange.accounts)
      const reply = await get(exchange.path)
      assert.equal(reply.status, exchange.status, `${name}: ${reply.text}`)
      assert.deepEqual(reply.json, exchange.answer, name)
      if (reply.status === 200) asTestMachinePlatforms(reply.json)
    }
  })

  it('needs testMachines.lease before anything else', async () => {
    await holding(['do-test'])
    const developer = await get(
      '/api/v2/test-machines/platforms?request=latest',
      keys.developer,
    )
    assert.equal(developer.status, 403)
    assert.equal(developer.json.error, 'Not allowed for the developer role')
    const listed = await get('/api/v2/test-machines/platforms', keys.listed)
    assert.equal(listed.status, 403)
    assert.equal(
      listed.json.error,
      "This key's permission list does not include testMachines.lease",
    )
    for (const key of [keys.manager, keys.lease, keys.admin])
      assert.equal(
        (await get('/api/v2/test-machines/platforms', key)).status,
        200,
      )
    assert.equal(
      (await c.api('GET', '/api/v2/test-machines/platforms', undefined, 'nope'))
        .status,
      401,
    )
  })

  it('refuses a request it cannot read', async () => {
    await holding(['do-test'])
    for (const [query, sentence] of [
      ['request=ubuntu%40latest', 'Version range latest is invalid'],
      ['request=Ubuntu', 'Ubuntu is not a platform name'],
      ['request=ubuntu&minCores=0', 'minCores is a positive whole number'],
      ['request=ubuntu&minDiskGb=1.5', 'minDiskGb is a positive whole number'],
      ['request=ubuntu&lts=yes', 'lts is true or false'],
      ['request=ubuntu&request=debian', 'request is given once'],
      ['request=ubuntu&arch=ARM', 'ARM is not an architecture'],
    ]) {
      const reply = await get(`/api/v2/test-machines/platforms?${query}`)
      assert.equal(reply.status, 400, query)
      assert.equal(reply.json.error, sentence, query)
    }
  })

  it('resolves with the flags, the arch and the regions setting', async () => {
    await holding(['do-test'])
    const resolution = async (query: string): Promise<Json> => {
      const reply = await get(`/api/v2/test-machines/platforms?${query}`)
      assert.equal(reply.status, 200, reply.text)
      return reply.json.resolution
    }
    assert.equal(
      (
        await resolution(
          'request=ubuntu&lts=true&publicIp=1&addressPair=true&snapshot=true&arch=x64',
        )
      ).version,
      '26.04',
    )
    assert.equal(
      (await resolution('request=ubuntu%40%5E24&lts=false')).version,
      '24.04',
    )
    assert.equal((await resolution('request=debian')).region, 'nyc1')
    await c.master.master!.settings.set(localOperator, 'testMachines', {
      regions: ['ams3'],
    })
    try {
      assert.equal((await resolution('request=debian')).region, 'ams3')
    } finally {
      await c.master.master!.settings.set(localOperator, 'testMachines', {})
    }
    const arm = await get(
      '/api/v2/test-machines/platforms?request=ubuntu&arch=arm64',
    )
    assert.equal(arm.status, 422)
    assert.deepEqual(arm.json, {
      error: 'No platform satisfies ubuntu@* on arm64',
      failed: [],
    })
    const big = await get(
      '/api/v2/test-machines/platforms?request=debian&minCores=64',
    )
    assert.equal(big.json.error, 'No size has 64 cores for debian 13')
  })

  it('with no provider at all, lists no platforms and resolves nothing', async () => {
    await holding([])
    const listing = await get('/api/v2/test-machines/platforms')
    assert.equal(listing.status, 200)
    assert.deepEqual(listing.json, { platforms: [], skipped: 0, failed: [] })
    const request = await get('/api/v2/test-machines/platforms?request=ubuntu')
    assert.equal(request.status, 422)
    assert.deepEqual(request.json, {
      error: 'No platform satisfies ubuntu@*',
      failed: [],
    })
  })

  it('keeps the testMachines setting to stored DigitalOcean accounts, regions and the TTL bound, edited with testMachines.manage', async () => {
    const master = c.master.master!
    await holding(['do-test'])
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do-test',
          name: 'do-test',
          provider: 'digitalocean',
          key: TOKENS['do-test'],
        },
        {
          id: 'mac',
          name: 'mac',
          provider: 'nomac',
          key: 'nmk_' + 'm'.repeat(20),
        },
      ],
    })
    const put = async (body: Json, key = keys.admin): Promise<Json> =>
      await c.api('PUT', '/api/v2/settings/testMachines', body, key)
    for (const [body, sentence] of [
      [
        { accounts: ['gone'] },
        'testMachines.accounts: no cloud account named gone',
      ],
      [
        { accounts: ['mac'] },
        'testMachines.accounts: mac is not a DigitalOcean account',
      ],
      [
        { accounts: 'do-test' },
        'testMachines.accounts is a list of cloud account IDs',
      ],
      [
        { regions: ['NYC 3'] },
        'testMachines.regions is a list of region slugs',
      ],
      [
        { maxTtlMinutes: 4 },
        'testMachines.maxTtlMinutes is a whole number of minutes from 5 to 43200',
      ],
      [
        { maxTtlMinutes: 43201 },
        'testMachines.maxTtlMinutes is a whole number of minutes from 5 to 43200',
      ],
      [
        { maxTtlMinutes: 60.5 },
        'testMachines.maxTtlMinutes is a whole number of minutes from 5 to 43200',
      ],
    ] as const) {
      const reply = await put(body)
      assert.equal(reply.status, 400, JSON.stringify(body))
      assert.equal(reply.json.error, sentence)
    }
    const manager = await put({ maxTtlMinutes: 600 }, keys.manager)
    assert.equal(manager.status, 403)
    const saved = await put({
      accounts: ['do-test', 'do-test'],
      regions: ['nyc3', 'ams3'],
      maxTtlMinutes: 43200,
    })
    assert.equal(saved.status, 200, saved.text)
    assert.deepEqual(master.settings.value('testMachines'), {
      accounts: ['do-test'],
      regions: ['nyc3', 'ams3'],
      maxTtlMinutes: 43200,
    })
    assert.equal((await put({})).status, 200)
    assert.deepEqual(master.settings.value('testMachines'), {})
    await holding([])
  })
})
