import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  DigitalOcean,
  type MachineSpec,
  type ProviderMachine,
} from './cloud/digitalocean.js'
import type { DigitalOceanPages } from './machines/catalog.js'
import type { MachineProvider, PlatformCatalog } from './machines/providers.js'
import { monthStart } from './machines/spend.js'
import { localOperator } from './roles.js'
import { FakeMachine } from '../test/fakeMachine.js'
import { proofLog } from '../test/proofLog.js'
import { Recorded } from '../test/relayRig.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import ssh2 from 'ssh2'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { sshKeyPair } from './relay/onward.js'
import { parseCertificate } from './relay/sshCert.js'
import { UNBACKED_CA } from './relay/sshCa.js'
import {
  asTestMachine,
  asTestMachineLogs,
  asTestMachinePlatforms,
  asTestMachines,
  asTestMachineSpend,
  asTestMachineSshCertificate,
} from '../shared/api/index.js'

// Answers are compared whole and read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** One exchange of machine.api.json, and the cloud accounts the master holds for it. */
interface Exchange {
  accounts: string[]
  method: string
  path: string
  /** The request body, recorded for the exchanges a route test replays. */
  body?: Json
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
        send(401, {
          id: 'Unauthorized',
          message: 'Unable to authenticate you',
        })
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
      'platformsRegion',
      'platformsCpuClass',
    ]) {
      const exchange = recorded[name]!
      await holding(exchange.accounts)
      const reply = await get(exchange.path)
      assert.equal(reply.status, exchange.status, `${name}: ${reply.text}`)
      assert.deepEqual(reply.json, exchange.answer, name)
      if (reply.status === 200) asTestMachinePlatforms(reply.json)
    }
  })

  it('answers the region exchanges machine.api.json records: the narrowed resolution and the refused create', async () => {
    const listed = recorded.platformsRegion!
    await holding(listed.accounts)
    // Without the region the same request resolves elsewhere.
    assert.equal(
      (await get('/api/v2/test-machines/platforms?request=debian')).json
        .resolution.region,
      'nyc1',
    )
    const refused = recorded.createRegionRefused!
    await holding(refused.accounts)
    const reply = await c.api(
      refused.method,
      refused.path,
      refused.body,
      keys.lease,
    )
    assert.equal(reply.status, refused.status, reply.text)
    assert.deepEqual(reply.json, refused.answer)
    const machines = await get('/api/v2/test-machines')
    assert.deepEqual(machines.json, [])
  })

  it('U8.4 answers the CPU class exchanges machine.api.json records: the class’s cheapest size, the refused create, and an unknown class', async () => {
    const amd = recorded.platformsCpuClass!
    await holding(amd.accounts)
    // Without the class the same request resolves to the cheaper regular size.
    const plain = (await get(recorded.resolution!.path)).json.resolution
    assert.deepEqual([plain.size, plain.cpuClass], ['s-2vcpu-4gb', 'regular'])
    assert.deepEqual(
      [amd.answer.resolution.size, amd.answer.resolution.cpuClass],
      ['s-2vcpu-4gb-amd', 'premium-amd'],
    )
    const refused = recorded.createCpuClassRefused!
    await holding(refused.accounts)
    const reply = await c.api(
      refused.method,
      refused.path,
      refused.body,
      keys.lease,
    )
    assert.equal(reply.status, refused.status, reply.text)
    assert.deepEqual(reply.json, refused.answer)
    assert.deepEqual((await get('/api/v2/test-machines')).json, [])
    const classes =
      'cpuClass is one of regular, premium-amd, premium-intel, cpu-optimized, cpu-optimized-intel, general-purpose, memory-optimized, storage-optimized, gpu, other'
    const fast = await c.api(
      'POST',
      '/api/v2/test-machines',
      { ...(refused.body as object), cpuClass: 'fast' },
      keys.lease,
    )
    assert.equal(fast.status, 400)
    assert.equal(fast.json.error, classes)
    for (const [query, sentence] of [
      ['request=debian&cpuClass=fast', classes],
      ['request=debian&cpuClass=', classes],
      ['request=debian&cpuClass=gpu&cpuClass=gpu', 'cpuClass is given once'],
    ]) {
      const bad = await get(`/api/v2/test-machines/platforms?${query}`)
      assert.equal(bad.status, 400, query)
      assert.equal(bad.json.error, sentence, query)
    }
    // The class narrows a region's resolution too.
    const both = await get(
      '/api/v2/test-machines/platforms?request=debian&region=ams3&cpuClass=premium-amd',
    )
    assert.deepEqual(
      [both.json.resolution.region, both.json.resolution.size],
      ['ams3', 's-2vcpu-4gb-amd'],
    )
    // And the bare listing: only platforms with a size of the class, and
    // only that class.
    const every = (await get('/api/v2/test-machines/platforms')).json
    assert(
      every.platforms.some(
        (platform: { cpuClasses: string[] }) => platform.cpuClasses.length > 1,
      ),
    )
    const premium = (
      await get('/api/v2/test-machines/platforms?cpuClass=premium-amd')
    ).json
    assert(premium.platforms.length > 0)
    for (const platform of premium.platforms)
      assert.deepEqual(platform.cpuClasses, ['premium-amd'])
    const gpu = await get('/api/v2/test-machines/platforms?cpuClass=gpu')
    assert.equal(gpu.status, 200)
    assert.deepEqual(gpu.json.platforms, [])
    const fastListing = await get(
      '/api/v2/test-machines/platforms?cpuClass=fast',
    )
    assert.equal(fastListing.status, 400)
    assert.equal(fastListing.json.error, classes)
  })

  it('narrows the bare listing and the resolution to ?region=, and refuses a region that is not a slug', async () => {
    await holding(['do-test'])
    const every = (await get('/api/v2/test-machines/platforms')).json
    const ams3 = (await get('/api/v2/test-machines/platforms?region=ams3')).json
    assert.deepEqual(ams3, every)
    // sfo1 is listed unavailable: nothing is offered there.
    const sfo1 = await get('/api/v2/test-machines/platforms?region=sfo1')
    assert.equal(sfo1.status, 200)
    assert.deepEqual(sfo1.json, { platforms: [], skipped: 3, failed: [] })
    const none = await get(
      '/api/v2/test-machines/platforms?request=debian&region=sfo1',
    )
    assert.equal(none.status, 422)
    assert.deepEqual(none.json, {
      error: 'No region sfo1 offers debian@*',
      failed: [],
    })
    assert.equal(
      (
        await get(
          '/api/v2/test-machines/platforms?request=ubuntu%40%5E24&minCores=2&region=fra1',
        )
      ).json.resolution.region,
      'fra1',
    )
    for (const [query, sentence] of [
      ['region=SFO3', 'region is a region slug, as sfo3'],
      ['region=', 'region is a region slug, as sfo3'],
      ['request=debian&region=a%20b', 'region is a region slug, as sfo3'],
      ['region=sfo3&region=nyc1', 'region is given once'],
    ]) {
      const reply = await get(`/api/v2/test-machines/platforms?${query}`)
      assert.equal(reply.status, 400, query)
      assert.equal(reply.json.error, sentence, query)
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
          'request=ubuntu&lts=true&publicIp=1&snapshot=true&arch=x64',
        )
      ).version,
      '26.04',
    )
    // do-test holds no address pair, so no region offers one.
    const paired = await get(
      '/api/v2/test-machines/platforms?request=ubuntu&lts=true&publicIp=1&snapshot=true&arch=x64&addressPair=true',
    )
    assert.equal(paired.status, 422)
    assert.deepEqual(paired.json, {
      error: 'No region offers addressPair for ubuntu 26.04',
      failed: [],
    })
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
      [
        { snapshotTtlHours: 0 },
        'testMachines.snapshotTtlHours is a whole number of hours from 1 to 720',
      ],
      [
        { snapshotTtlHours: 721 },
        'testMachines.snapshotTtlHours is a whole number of hours from 1 to 720',
      ],
      [
        { snapshotTtlHours: 1.5 },
        'testMachines.snapshotTtlHours is a whole number of hours from 1 to 720',
      ],
      [
        { snapshotTtlHours: '24' },
        'testMachines.snapshotTtlHours is a whole number of hours from 1 to 720',
      ],
      ...[59, 901, 120.5, '300'].map(
        (value) =>
          [
            { maxReadyTimeoutSeconds: value },
            'testMachines.maxReadyTimeoutSeconds is a whole number of seconds from 60 to 900',
          ] as const,
      ),
      ...[-1, 6, 1.5, true].map(
        (value) =>
          [
            { maxReplaceAttempts: value },
            'testMachines.maxReplaceAttempts is a whole number from 0 to 5',
          ] as const,
      ),
    ] as const) {
      const reply = await put(body)
      assert.equal(reply.status, 400, JSON.stringify(body))
      assert.equal(reply.json.error, sentence)
    }
    const manager = await put({ maxTtlMinutes: 600 }, keys.manager)
    assert.equal(manager.status, 403)
    // A VM host's region is local-<its name>, up to 40 characters.
    const host = `local-${'a'.repeat(34)}`
    assert.equal(
      (await put({ regions: [`${host}a`] })).json.error,
      'testMachines.regions is a list of region slugs',
    )
    const saved = await put({
      accounts: ['do-test', 'do-test'],
      regions: ['nyc3', 'ams3', host],
      maxTtlMinutes: 43200,
    })
    assert.equal(saved.status, 200, saved.text)
    assert.deepEqual(master.settings.value('testMachines'), {
      accounts: ['do-test'],
      regions: ['nyc3', 'ams3', host],
      maxTtlMinutes: 43200,
    })
    for (const hours of [1, 720]) {
      assert.equal((await put({ snapshotTtlHours: hours })).status, 200)
      assert.deepEqual(master.settings.value('testMachines'), {
        snapshotTtlHours: hours,
      })
    }
    for (const [seconds, attempts] of [
      [60, 0],
      [900, 5],
    ]) {
      const capped = await put({
        maxReadyTimeoutSeconds: seconds,
        maxReplaceAttempts: attempts,
      })
      assert.equal(capped.status, 200, capped.text)
      assert.deepEqual(master.settings.value('testMachines'), {
        maxReadyTimeoutSeconds: seconds,
        maxReplaceAttempts: attempts,
      })
    }
    // A write without it leaves it absent: 168 applies at each use.
    assert.equal((await put({})).status, 200)
    assert.deepEqual(master.settings.value('testMachines'), {})
    assert.equal(master.testSnapshots.ttlHours({ ttl_hours: null }), 168)
    await holding([])
  })

  it('refuses to remove an account while a test machine in it is not destroyed', async () => {
    await holding(['do-test'])
    const db = c.master.master!.database.db
    const now = Date.now()
    db.prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
       VALUES('tm-uuuuuuuuuu','key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean','do-test','nyc3','s',1,1,1,0,'{}','inbound','k','k','ready','d-1',?,?)`,
    ).run(now, now + 3_600_000)
    const refused = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/do-test',
      undefined,
      keys.admin,
    )
    assert.equal(refused.status, 400, refused.text)
    assert.equal(
      refused.json.error,
      'Account do-test is used by test machine tm-uuuuuuuuuu; change or remove it first',
    )
    db.prepare(
      "UPDATE test_machines SET state='destroyed', destroyed_at=? WHERE id='tm-uuuuuuuuuu'",
    ).run(now)
    const removed = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/do-test',
      undefined,
      keys.admin,
    )
    assert.equal(removed.status, 200, removed.text)
  })

  it('refuses to remove an account the testMachines setting names', async () => {
    await holding(['do-test'])
    const master = c.master.master!
    await master.settings.set(localOperator, 'testMachines', {
      accounts: ['do-test'],
    })
    const refused = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/do-test',
      undefined,
      keys.admin,
    )
    assert.equal(refused.status, 400, refused.text)
    assert.equal(
      refused.json.error,
      'Account do-test is used by the testMachines setting; change or remove it first',
    )
    await master.settings.set(localOperator, 'testMachines', {})
    const removed = await c.api(
      'DELETE',
      '/api/v2/cloud/accounts/do-test',
      undefined,
      keys.admin,
    )
    assert.equal(removed.status, 200, removed.text)
  })
})

/** A provider over one in-process machine, as the fixture provider is over a VM. */
class InProcessProvider implements MachineProvider {
  name = 'fixture'
  destroyed: string[] = []
  readinessCheck?: MachineProvider['readinessCheck']
  constructor(readonly machine: FakeMachine) {}
  platforms = async (): Promise<PlatformCatalog> =>
    await Promise.resolve({
      skipped: 0,
      offers: [
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          lts: true,
          image: 'vm',
          region: 'fixture',
          sizes: [
            {
              slug: 'vm',
              cores: 2,
              memoryGb: 4,
              diskGb: 20,
              priceHourly: 0.5,
              cpuClass: 'regular',
            },
          ],
          capabilities: {
            publicIp: false,
            addressPair: false,
            snapshot: false,
          },
          reach: 'inbound' as const,
          entry: 'vm',
        },
      ],
    })
  create = async (spec: MachineSpec): Promise<ProviderMachine> => {
    this.machine.bootstrap(spec.userData)
    return await Promise.resolve({
      id: 'vm',
      name: spec.name,
      status: 'active' as const,
      tags: spec.tags,
      address: '127.0.0.1',
      port: this.machine.port,
    })
  }
  get = async (): Promise<undefined> => await Promise.resolve(undefined)
  destroy = async (id: string): Promise<void> => {
    this.destroyed.push(id)
    await Promise.resolve()
  }
  priceHourly = async (): Promise<number> => await Promise.resolve(0.5)
  list = async (): Promise<ProviderMachine[]> => await Promise.resolve([])
}

describe('The test-machine routes', function () {
  this.timeout(120_000)
  const machine = new FakeMachine()
  const records = new Recorded()
  let provider: InProcessProvider
  let c: Cluster
  const keys: Record<string, string> = {}
  before(async () => {
    await machine.start()
    provider = new InProcessProvider(machine)
    c = await cluster(root('test-machine-routes-'), {
      masterOptions: {
        testMachines: { fixture: provider, relayRecords: records },
      },
    })
    const master = c.master.master!
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('lease', { role: 'manager', permissions: ['testMachines.lease'] })
    make('other', { role: 'manager', permissions: ['testMachines.lease'] })
    make('developer', { role: 'developer' })
    make('admin', { role: 'admin' })
  })
  after(async () => {
    await c?.close()
    await machine.close()
  })

  const api = async (
    method: string,
    route: string,
    body?: unknown,
    key = keys.lease,
  ): Promise<{ status: number; json: Json; text: string }> =>
    await c.api(method, route, body, key)
  const create = {
    platform: { os: 'ubuntu', version: '>=24.04' },
    ttlMinutes: 30,
    purpose: 'routes',
  }
  const until = async (id: string, want: string): Promise<Json> => {
    const end = Date.now() + 20_000
    for (;;) {
      const reply = await api('GET', `/api/v2/test-machines/${id}`)
      if (reply.json?.state === want) return reply.json
      if (Date.now() > end)
        throw new Error(`${id} is ${reply.json?.state}, not ${want}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('needs testMachines.lease on every route before the body or the id', async () => {
    const developer = keys.developer
    for (const [method, route, body] of [
      ['POST', '/api/v2/test-machines', { bad: true }],
      ['GET', '/api/v2/test-machines', undefined],
      ['GET', '/api/v2/test-machines/spend', undefined],
      ['GET', '/api/v2/test-machines/tm-aaaaaaaaaa', undefined],
      ['GET', '/api/v2/test-machines/tm-aaaaaaaaaa/logs', undefined],
      ['DELETE', '/api/v2/test-machines/tm-aaaaaaaaaa', undefined],
      [
        'POST',
        '/api/v2/test-machines/tm-aaaaaaaaaa/ssh-certificate',
        { publicKey: 'nope' },
      ],
    ] as const) {
      const reply = await api(method, route, body, developer)
      assert.equal(reply.status, 403, `${method} ${route}: ${reply.text}`)
      assert.doesNotMatch(reply.text, /No test machine/)
    }
    assert.equal((await api('GET', '/api/v2/test-machines?all=1')).status, 403)
  })

  it('answers the literal routes before /:id', async () => {
    const spend = await api('GET', '/api/v2/test-machines/spend')
    assert.equal(spend.status, 200, spend.text)
    asTestMachineSpend(spend.json)
    const platforms = await api('GET', '/api/v2/test-machines/platforms')
    assert.equal(platforms.status, 200, platforms.text)
  })

  it('refuses a bad body with its sentence; reads 1 MiB of script past masterApi’s limit, and refuses one byte more with the route’s 413', async () => {
    const ttl = await api('POST', '/api/v2/test-machines', {
      ...create,
      ttlMinutes: 1,
    })
    assert.equal(ttl.status, 400)
    assert.equal(
      ttl.json.error,
      'ttlMinutes is a whole number of minutes from 5 to 10080',
    )
    for (const [field, value, sentence] of [
      [
        'readyTimeoutSeconds',
        59,
        'readyTimeoutSeconds is a whole number of seconds from 60 to 900',
      ],
      [
        'readyTimeoutSeconds',
        901,
        'readyTimeoutSeconds is a whole number of seconds from 60 to 900',
      ],
      ['replaceAttempts', 3, 'replaceAttempts is a whole number from 0 to 2'],
      ['replaceAttempts', -1, 'replaceAttempts is a whole number from 0 to 2'],
    ] as const) {
      const refused = await api('POST', '/api/v2/test-machines', {
        ...create,
        [field]: value,
      })
      assert.equal(refused.status, 400, `${field} ${value}`)
      assert.equal(refused.json.error, sentence)
    }
    // The setting's caps name the sentence's bound.
    const master = c.master.master!
    await master.settings.set(localOperator, 'testMachines', {
      maxReadyTimeoutSeconds: 120,
      maxReplaceAttempts: 0,
    })
    try {
      for (const [field, value, sentence] of [
        [
          'readyTimeoutSeconds',
          300,
          'readyTimeoutSeconds is a whole number of seconds from 60 to 120',
        ],
        ['replaceAttempts', 1, 'replaceAttempts is a whole number from 0 to 0'],
      ] as const) {
        const refused = await api('POST', '/api/v2/test-machines', {
          ...create,
          [field]: value,
        })
        assert.equal(refused.status, 400, `${field} ${value}`)
        assert.equal(refused.json.error, sentence)
      }
    } finally {
      await master.settings.set(localOperator, 'testMachines', {})
    }
    const bang = await api('POST', '/api/v2/test-machines', {
      ...create,
      initScript: 'echo hi',
    })
    assert.equal(bang.status, 400)
    assert.match(bang.json.error, /starts with #!/)
    const script = ('#!/bin/bash\ntrue\n' + '#\n'.repeat(600_000)).slice(
      0,
      1_048_576,
    )
    assert(JSON.stringify(script).length > 1_048_576 + 500_000)
    const over = await api('POST', '/api/v2/test-machines', {
      ...create,
      initScript: script + '#',
    })
    assert.equal(over.status, 413)
    assert.equal(over.json.error, 'The init script is over 1 MiB')
    const fits = await api('POST', '/api/v2/test-machines', {
      ...create,
      initScript: script,
    })
    assert.equal(fits.status, 201, fits.text)
    assert.equal(fits.json.state, 'creating')
    await until(fits.json.id, 'ready')
    assert.equal(
      (await api('DELETE', `/api/v2/test-machines/${fits.json.id}`)).status,
      202,
    )
    await until(fits.json.id, 'destroyed')
  })

  it('creates, follows, shows only to the owner and manage, and destroys', async () => {
    const made = await api('POST', '/api/v2/test-machines', {
      ...create,
      labels: ['ci'],
      initScript: '#!/bin/bash\necho one\necho two\necho three\n',
    })
    assert.equal(made.status, 201, made.text)
    const id = asTestMachine(made.json).id
    assert.doesNotMatch(made.text, /PRIVATE|echo one/)
    // U2.2 create answers before the provider is asked, so with no
    // address; once the provider has given it, get and the listing carry it.
    assert.equal('address' in made.json, false)
    const ready = asTestMachine(await until(id, 'ready'))
    assert.equal(ready.address, '127.0.0.1')
    assert.equal(
      asTestMachines((await api('GET', '/api/v2/test-machines')).json).find(
        (entry) => entry.id === id,
      )?.address,
      '127.0.0.1',
    )
    assert.deepEqual(ready.platform, {
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
    })
    assert.equal(ready.provider, 'fixture')
    assert.match(ready.owner, /^key:/)
    const logs = asTestMachineLogs(
      (await api('GET', `/api/v2/test-machines/${id}/logs?after=0`)).json,
    )
    assert.equal(
      logs.chunks.map((chunk) => chunk.data).join(''),
      'one\ntwo\nthree\n',
    )
    assert.equal(logs.done, true)
    assert.equal(
      (await api('GET', `/api/v2/test-machines/${id}/logs?after=x`)).status,
      400,
    )
    assert.deepEqual(
      asTestMachines((await api('GET', '/api/v2/test-machines')).json)
        .map((entry) => entry.id)
        .includes(id),
      true,
    )
    for (const route of [
      `/api/v2/test-machines/${id}`,
      '/api/v2/test-machines/tm-aaaaaaaaaa',
    ]) {
      const hidden = await api('GET', route, undefined, keys.other)
      assert.equal(hidden.status, 404)
      assert.equal(
        hidden.json.error,
        `No test machine ${route.split('/').pop()}`,
      )
    }
    assert.equal(
      (
        await api(
          'DELETE',
          `/api/v2/test-machines/${id}`,
          undefined,
          keys.other,
        )
      ).status,
      404,
    )
    assert.deepEqual(
      asTestMachines(
        (await api('GET', '/api/v2/test-machines', undefined, keys.other)).json,
      ),
      [],
    )
    const all = asTestMachines(
      (await api('GET', '/api/v2/test-machines?all=1', undefined, keys.admin))
        .json,
    )
    assert(all.some((entry) => entry.id === id))
    assert.equal(
      (await api('GET', `/api/v2/test-machines/${id}`, undefined, keys.admin))
        .status,
      200,
    )
    const byKey = asTestMachineSpend(
      (
        await api(
          'GET',
          '/api/v2/test-machines/spend?by=key',
          undefined,
          keys.admin,
        )
      ).json,
    )
    assert(
      byKey.rows.some((row) => row.key === ready.owner && row.machines >= 1),
    )
    const own = asTestMachineSpend(
      (
        await api(
          'GET',
          '/api/v2/test-machines/spend?by=project',
          undefined,
          keys.other,
        )
      ).json,
    )
    assert.deepEqual(own.rows, [])
    assert.equal(
      (await api('GET', '/api/v2/test-machines/spend?by=team')).status,
      400,
    )
    const gone = await api('DELETE', `/api/v2/test-machines/${id}`)
    assert.equal(gone.status, 202)
    assert.equal(gone.json.state, 'destroying')
    const destroyed = await until(id, 'destroyed')
    assert.match(destroyed.initSha256, /^[0-9a-f]{64}$/)
    const audit = c.master
      .master!.database.db.prepare(
        'SELECT action,via FROM audit WHERE target=? ORDER BY id',
      )
      .all(id)
    assert.deepEqual(
      audit.map((row) => row.action),
      ['testMachine.create', 'testMachine.destroy'],
    )
  })

  it('U3.13 refuses a create while the monthly budget is spent (409) or cannot be read (503)', async () => {
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 0,
      pools: [],
    })
    try {
      const refused = await api('POST', '/api/v2/test-machines', create)
      assert.equal(refused.status, 409)
      assert.equal(
        refused.json.error,
        'The monthly cloud budget of $0 is spent',
      )
    } finally {
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [],
      })
    }
    let down = true
    master.cloudSpend.register({
      kind: 'broken',
      spends: (): boolean => down,
      rows: async () => {
        await Promise.resolve()
        if (down) throw new Error('the meter is down')
        return []
      },
    })
    try {
      const unread = await api('POST', '/api/v2/test-machines', create)
      assert.equal(unread.status, 503)
      assert.equal(
        unread.json.error,
        'The monthly cloud budget cannot be checked: The cloud spend of broken (the meter is down) could not be read',
      )
    } finally {
      down = false
    }
  })

  it('answers one instance-wide snapshots line in every spend answer, beside unchanged rows and total', async () => {
    const master = c.master.master!
    const db = master.database.db
    const now = master.database.now()
    const completed = Math.max(now - 60_000, monthStart(now))
    const insert = db.prepare(
      `INSERT INTO test_snapshots(id,name,machine,creator,provider,provider_id,provider_name,os,version,arch,size,region,size_gb,mode,state,created_at,completed_at,expires_at)
       VALUES(?,?,'tm-spendaaaaa','key:k1','digitalocean',?,?,'ubuntu','24.04','x64','s','nyc3',?,'live','available',?,?,?)`,
    )
    insert.run(
      'ts-spendaaaaa',
      'spend-a',
      '1',
      'mason-tm-x-ts-spendaaaaa',
      1000,
      completed,
      completed,
      now + 3_600_000,
    )
    insert.run(
      'ts-spendbbbbb',
      'spend-b',
      '2',
      'mason-tm-x-ts-spendbbbbb',
      500,
      completed,
      completed,
      now + 3_600_000,
    )
    try {
      const answers = []
      for (const key of [keys.lease, keys.other, keys.admin])
        for (const by of ['key', 'project'])
          answers.push(
            asTestMachineSpend(
              (
                await api(
                  'GET',
                  `/api/v2/test-machines/spend?by=${by}`,
                  undefined,
                  key,
                )
              ).json,
            ),
          )
      const line = answers[0]!.snapshots
      assert.equal(line.count, 2)
      assert(line.dollars > 0)
      for (const answer of answers) {
        // The same line for each caller; storage accrues by the
        // millisecond between the answers, so the dollars may differ in
        // their last place.
        assert.equal(answer.snapshots.count, line.count)
        assert(Math.abs(answer.snapshots.dollars - line.dollars) < 1e-5)
        // The rows are the machines', and the total is theirs alone.
        assert(answer.rows.every((row) => row.key !== 'instance'))
        assert(
          Math.abs(
            answer.total -
              answer.rows.reduce((sum, row) => sum + row.dollars, 0),
          ) < 1e-5,
        )
      }
      // Another month's line counts only what was stored in it.
      const other = asTestMachineSpend(
        (await api('GET', '/api/v2/test-machines/spend?month=2020-01')).json,
      )
      assert.deepEqual(other.snapshots, { count: 0, dollars: 0 })
    } finally {
      db.prepare(
        "DELETE FROM test_snapshots WHERE id IN ('ts-spendaaaaa','ts-spendbbbbb')",
      ).run()
    }
  })

  it('answers in the shapes machine.api.json records for the Go CLI', async () => {
    const made = await api('POST', '/api/v2/test-machines', create)
    const live = {
      machine: made.json,
      list: (await api('GET', '/api/v2/test-machines')).json,
      logs: (
        await api('GET', `/api/v2/test-machines/${made.json.id}/logs?after=0`)
      ).json,
      spend: (await api('GET', '/api/v2/test-machines/spend?by=key')).json,
    }
    const fixture = recorded as unknown as Record<string, Exchange> & {
      logsSequence: Record<string, Exchange[]>
    }
    const required = (value: Json): string[] =>
      Object.keys(value)
        .filter(
          (key) =>
            ![
              'reason',
              'address',
              'addressPair',
              'readyAt',
              'destroyedAt',
              'initSha256',
              'initExit',
              'restore',
              'fromSnapshot',
            ].includes(key),
        )
        .sort()
    for (const name of [
      'create',
      'createFailed',
      'show',
      'showFailed',
      'destroy',
      'destroyed',
    ]) {
      asTestMachine(fixture[name]!.answer)
      assert.deepEqual(
        required(fixture[name]!.answer),
        required(live.machine),
        name,
      )
    }
    // address is the public IPv4 once the provider gives one: create's
    // answer, live or recorded, comes before the provider is asked.
    for (const name of ['create', 'createFailed'])
      assert.equal('address' in fixture[name]!.answer, false, name)
    for (const name of ['show', 'showFailed', 'destroy', 'destroyed'])
      assert.match(
        asTestMachine(fixture[name]!.answer).address ?? '',
        /^\d+\.\d+\.\d+\.\d+$/,
        name,
      )
    // A restored machine's answers: show's keys, and restore.
    for (const name of ['restore', 'showRestored']) {
      const answer = asTestMachine(fixture[name]!.answer)
      assert.notEqual(answer.restore, undefined, name)
      assert.deepEqual(
        Object.keys(fixture[name]!.answer).sort(),
        [...Object.keys(fixture.show!.answer), 'restore'].sort(),
        name,
      )
    }
    assert.equal(fixture.restore!.status, 202)
    assert.equal(fixture.restore!.answer.restore.state, 'running')
    assert.equal(fixture.showRestored!.answer.restore.state, 'done')
    assert.equal('restore' in live.machine, false)
    // A machine made from a snapshot: show's keys, and fromSnapshot.
    const fromSnapshot = asTestMachine(fixture.showFromSnapshot!.answer)
    assert.match(fromSnapshot.fromSnapshot ?? '', /^ts-[a-z2-7]{10}$/)
    assert.deepEqual(
      required(fixture.showFromSnapshot!.answer),
      required(fixture.show!.answer),
    )
    assert.ok(
      Object.keys(fixture.showFromSnapshot!.answer).every(
        (key) => key === 'fromSnapshot' || key in fixture.show!.answer,
      ),
    )
    assert.equal('fromSnapshot' in live.machine, false)
    for (const name of ['list', 'listAll'])
      asTestMachines(fixture[name]!.answer)
    asTestMachineLogs(fixture.logs!.answer)
    assert.deepEqual(
      Object.keys(fixture.logs!.answer).sort(),
      Object.keys(live.logs).sort(),
    )
    for (const sequence of Object.values(fixture.logsSequence))
      for (const exchange of sequence) asTestMachineLogs(exchange.answer)
    for (const name of ['spend', 'spendProject']) {
      asTestMachineSpend(fixture[name]!.answer)
      assert.deepEqual(
        Object.keys(fixture[name]!.answer).sort(),
        Object.keys(live.spend).sort(),
      )
    }
    assert.equal(fixture.create!.status, 201)
    assert.equal(fixture.destroy!.status, 202)
    await api('DELETE', `/api/v2/test-machines/${made.json.id}`)
    await until(made.json.id, 'destroyed')
  })

  it('trades a key’s ed25519 public key for a certificate on its ready machine, as long as cluster.sshCertHours says', async () => {
    const master = c.master.master!
    const made = await api('POST', '/api/v2/test-machines', create)
    const id = asTestMachine(made.json).id
    await until(id, 'ready')
    const pair = sshKeyPair('me')
    const trade = async (
      machineId: string,
      key = keys.lease,
      body: Json = { publicKey: pair.public },
    ): Promise<{ status: number; json: Json; text: string }> =>
      await api(
        'POST',
        `/api/v2/test-machines/${machineId}/ssh-certificate`,
        body,
        key,
      )
    for (const target of [id, 'tm-aaaaaaaaaa']) {
      const developer = await trade(target, keys.developer)
      assert.equal(developer.status, 403, developer.text)
      const other = await trade(target, keys.other)
      assert.equal(other.status, 404)
      assert.equal(other.json.error, `No test machine ${target}`)
    }
    // A signed-in person's session is refused: certificates are for keys.
    const admin = master.database.db
      .prepare("SELECT id FROM accounts WHERE role='admin' LIMIT 1")
      .get() as { id: number }
    const { token, session } = master.auth.start(admin.id, '127.0.0.1')
    const origin = c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    const browser = await pinnedFetch(
      `${origin}/api/v2/test-machines/${id}/ssh-certificate`,
      {
        method: 'POST',
        headers: {
          cookie: `${MASTER_SESSION_COOKIE}=${token}`,
          'x-mason-csrf': session.csrf,
          origin: new URL(origin).origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ publicKey: pair.public }),
      },
      master.identity.pin,
    )
    assert.equal(browser.status, 403)
    assert.equal(
      ((await browser.json()) as Json).error,
      'SSH certificates are for API keys',
    )
    const ecdsa = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 })
    for (const body of [{ publicKey: ecdsa.public }, { publicKey: 7 }, {}]) {
      const bad = await trade(id, keys.lease, body)
      assert.equal(bad.status, 400, bad.text)
      assert.equal(
        bad.json.error,
        'publicKey is an ssh-ed25519 public key line',
      )
    }
    // Only a ready (or init-failed) machine trades.
    master.database.db
      .prepare("UPDATE test_machines SET state='creating' WHERE id=?")
      .run(id)
    const early = await trade(id)
    assert.equal(early.status, 409)
    assert.match(early.json.error, /is creating/)
    master.database.db
      .prepare("UPDATE test_machines SET state='ready' WHERE id=?")
      .run(id)
    const first = await trade(id)
    assert.equal(first.status, 200, first.text)
    const answer = asTestMachineSshCertificate(first.json)
    assert.equal(answer.user, id)
    assert.equal(answer.relayHostKey, master.sshCa.stored()!.hostPublicKey)
    // The suite's master has no backups: the CA is unbacked, and says so.
    assert.equal(answer.warning, UNBACKED_CA)
    assert(master.notices().includes(UNBACKED_CA))
    assert.equal(
      answer.validBefore - answer.validAfter,
      24 * 3_600_000 + 300_000,
    )
    const cert = parseCertificate(answer.certificate)
    assert.deepEqual(cert.principals, [id])
    assert.equal(cert.keyId, `${made.json.owner}/${id}`)
    assert.equal(cert.serial, BigInt(answer.serial))
    assert.equal(records.certificates.at(-1)!.serial, answer.serial)
    assert.equal(records.certificates.at(-1)!.machine, id)
    await master.settings.set(localOperator, 'cluster', {
      offlineGraceHours: 72,
      sshCertHours: 48,
    })
    try {
      const second = asTestMachineSshCertificate((await trade(id)).json)
      assert.equal(second.serial, answer.serial + 1)
      assert.equal(
        second.validBefore - second.validAfter,
        48 * 3_600_000 + 300_000,
      )
      // A manager of every machine trades for its own key.
      const managed = await trade(id, keys.admin)
      assert.equal(managed.status, 200, managed.text)
      assert.match(
        parseCertificate(managed.json.certificate).keyId,
        /^key:[0-9a-f]+\//,
      )
    } finally {
      await master.settings.set(localOperator, 'cluster', {
        offlineGraceHours: 72,
      })
    }
    assert.deepEqual(
      master.database.db
        .prepare(
          "SELECT action,via FROM audit WHERE action='ssh.certificate' AND target=? ORDER BY id",
        )
        .all(id)
        .map((row) => row.via),
      [
        made.json.owner,
        made.json.owner,
        records.certificates.at(-1)!.principal,
      ],
    )
    await api('DELETE', `/api/v2/test-machines/${id}`)
    await until(id, 'destroyed')
    assert.equal((await trade(id)).status, 409)
  })

  it('E1 readiness probe: creating while the check fails, ready after three fresh passes, then the relay path and an init script', async () => {
    const master = c.master.master!
    const runs = path.join(machine.dir, '.probe-runs')
    // Fails its first two runs on each machine, then passes.
    const check = [
      'n=$(cat /root/.probe-runs 2>/dev/null || echo 0)',
      'n=$((n+1))',
      'echo $n > /root/.probe-runs',
      '[ "$n" -gt 2 ] || { echo "probe run $n: no default route"; exit 1; }',
    ].join('\n')
    const ran = (): number =>
      existsSync(runs) ? Number(readFileSync(runs, 'utf8').trim()) : 0
    provider.readinessCheck = (): string => check
    /** Polls until `want`, logging each state change with the runs and connections so far. */
    const follow = async (
      id: string,
      want: string,
      since: number,
    ): Promise<Array<{ state: string; runs: number; connections: number }>> => {
      const seen: Array<{ state: string; runs: number; connections: number }> =
        []
      const end = Date.now() + 20_000
      for (;;) {
        const reply = await api('GET', `/api/v2/test-machines/${id}`)
        const at = {
          state: String(reply.json.state),
          runs: ran(),
          connections: machine.connections - since,
        }
        if (seen.at(-1)?.state !== at.state || seen.at(-1)?.runs !== at.runs) {
          seen.push(at)
          proofLog(
            `GET /api/v2/test-machines/${id}`,
            `${reply.status} state=${at.state} reason=${reply.json.reason ?? ''} (checks run: ${at.runs}, new SSH connections: ${at.connections})`,
          )
        }
        if (at.state === want) return seen
        if (Date.now() > end)
          throw new Error(`${id} is ${at.state}, not ${want}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    try {
      rmSync(runs, { force: true })
      let since = machine.connections
      const made = await api('POST', '/api/v2/test-machines', create)
      proofLog(
        `POST /api/v2/test-machines ${JSON.stringify(create)}`,
        `${made.status} ${JSON.stringify({ id: made.json.id, state: made.json.state })}`,
      )
      assert.equal(made.status, 201, made.text)
      const id = asTestMachine(made.json).id
      const seen = await follow(id, 'ready', since)
      // Two failing checks, then three passes, each on its own connection.
      for (const at of seen.slice(0, -1)) assert.equal(at.state, 'creating')
      assert(seen.some((at) => at.state === 'creating' && at.runs >= 1))
      assert.equal(ran(), 5)
      assert.equal(machine.connections - since, 5)
      proofLog(
        'FakeMachine connections and checks',
        `${machine.connections - since} SSH connections, ${ran()} checks: two failed, then three passed`,
      )
      // The relay's sessions take the same onward path, at once.
      const echoed = await master.testMachines.connect(
        id,
        async (client) =>
          await new Promise<string>((resolve, reject) => {
            client.exec('echo relay session up', (error, stream) => {
              if (error != null) {
                reject(error)
                return
              }
              let out = ''
              stream.on('data', (chunk: Buffer) => (out += chunk.toString()))
              stream.on('close', () => resolve(out.trim()))
            })
          }),
      )
      assert.equal(echoed, 'relay session up')
      proofLog(`onward session on ${id}: echo relay session up`, echoed)
      await api('DELETE', `/api/v2/test-machines/${id}`)
      await until(id, 'destroyed')

      // With an init script: the probe first, then the script.
      rmSync(runs, { force: true })
      since = machine.connections
      const commandsBefore = machine.commands.length
      const scripted = { ...create, initScript: '#!/bin/bash\necho init ran\n' }
      const second = await api('POST', '/api/v2/test-machines', scripted)
      proofLog(
        `POST /api/v2/test-machines ${JSON.stringify({ ...create, initScript: '…' })}`,
        `${second.status} ${JSON.stringify({ id: second.json.id, state: second.json.state })}`,
      )
      const initId = asTestMachine(second.json).id
      const states = await follow(initId, 'ready', since)
      for (const at of states)
        if (at.state !== 'creating') assert.equal(at.runs, 5, at.state)
      const commands = machine.commands.slice(commandsBefore)
      const upload = commands.findIndex((command) =>
        command.includes('/root/.mason-init'),
      )
      assert.deepEqual(commands.slice(0, upload), [
        check,
        check,
        check,
        check,
        check,
      ])
      const logs = await api('GET', `/api/v2/test-machines/${initId}/logs`)
      assert.match(logs.text, /init ran/)
      proofLog(
        `GET /api/v2/test-machines/${initId}/logs`,
        `${logs.status} ${logs.text}\n(commands on the machine, in order: ${upload} checks, then the init script)`,
      )
      assert.equal(machine.connections - since, 5)
      await api('DELETE', `/api/v2/test-machines/${initId}`)
      await until(initId, 'destroyed')
    } finally {
      delete provider.readinessCheck
      rmSync(runs, { force: true })
    }
  })
})

/**
 * A provider whose droplets are fake machines handed out in turn: each
 * create takes the next one, so a scenario makes its first droplet
 * unreachable or failing and its second good.
 */
class FlakyProvider extends InProcessProvider {
  creates: string[] = []
  constructor(readonly droplets: FakeMachine[]) {
    super(droplets[0]!)
  }
  create = async (spec: MachineSpec): Promise<ProviderMachine> => {
    this.creates.push(spec.name)
    const droplet = this.droplets[this.creates.length - 1]!
    droplet.bootstrap(spec.userData)
    return await Promise.resolve({
      id: `vm-${this.creates.length}`,
      name: spec.name,
      status: 'active' as const,
      tags: spec.tags,
      address: '127.0.0.1',
      port: droplet.port,
    })
  }
}

describe('Replacing unready test machines on a running master', function () {
  this.timeout(120_000)
  const droplets = [new FakeMachine(), new FakeMachine()]
  let provider: FlakyProvider
  let c: Cluster
  let key = ''
  /** How far the master's clock runs ahead of this process's. */
  let ahead = 0
  before(async () => {
    for (const droplet of droplets) await droplet.start()
    provider = new FlakyProvider(droplets)
    c = await cluster(root('test-machine-replace-'), {
      masterOptions: {
        now: (): number => Date.now() + ahead,
        testMachines: { fixture: provider },
      },
    })
    key = c.master.master!.keys.create(localOperator, {
      name: 'lease',
      role: 'manager',
      permissions: ['testMachines.lease'],
    }).token
  })
  after(async () => {
    await c?.close()
    for (const droplet of droplets) await droplet.close()
  })
  const api = async (
    method: string,
    route: string,
    body?: unknown,
  ): Promise<{ status: number; json: Json; text: string }> =>
    await c.api(method, route, body, key)
  const create = {
    platform: { os: 'ubuntu', version: '>=24.04' },
    ttlMinutes: 30,
    purpose: 'replace',
    readyTimeoutSeconds: 60,
  }
  /**
   * Polls the machine until `done`, logging each change of state, attempt
   * or reason. A second into each attempt in `expire`, the master's clock
   * is moved on past its 60 s window.
   */
  const follow = async (
    id: string,
    done: (machine: Json) => boolean,
    expire: number[] = [],
  ): Promise<Json> => {
    const end = Date.now() + 30_000
    let last = ''
    let attempt = 0
    let since = Date.now()
    for (;;) {
      const reply = await api('GET', `/api/v2/test-machines/${id}`)
      const seen = `${reply.status} id=${reply.json.id} state=${reply.json.state} attempt=${reply.json.attempt ?? 1}${reply.json.reason == null ? '' : ` reason=${reply.json.reason}`}`
      if (seen !== last) {
        proofLog(`GET /api/v2/test-machines/${id}`, seen)
        last = seen
      }
      if (done(reply.json)) return reply.json
      if (Date.now() > end) throw new Error(`${id}: ${seen}`)
      const now = Number(reply.json.attempt ?? 1)
      if (now !== attempt) {
        attempt = now
        since = Date.now()
      }
      // A second of probes on this attempt, then its window is over.
      if (
        reply.json.state === 'creating' &&
        expire.includes(attempt) &&
        Date.now() - since > 1000
      ) {
        expire = expire.filter((entry) => entry !== attempt)
        ahead += 61_000
        proofLog(
          'master clock',
          `moved on 61 s, past attempt ${attempt}'s ready window`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('E2 replaces an unreachable machine under the same id: ready with attempt 2, a relay session, and a cap refusal', async () => {
    provider.creates.length = 0
    provider.destroyed.length = 0
    droplets[0]!.down = true
    const made = await api('POST', '/api/v2/test-machines', {
      ...create,
      replaceAttempts: 2,
    })
    proofLog(
      `POST /api/v2/test-machines ${JSON.stringify({ ...create, replaceAttempts: 2 })}`,
      `${made.status} ${JSON.stringify({ id: made.json.id, state: made.json.state })}`,
    )
    assert.equal(made.status, 201, made.text)
    const id = asTestMachine(made.json).id
    const ready = await follow(id, (machine) => machine.state !== 'creating', [
      1,
    ])
    assert.equal(ready.state, 'ready', JSON.stringify(ready))
    assert.equal(ready.id, id)
    assert.equal(asTestMachine(ready).attempt, 2)
    assert.deepEqual(provider.creates, [id, id])
    assert.deepEqual(provider.destroyed, ['vm-1'])
    assert.equal(droplets[0]!.connections, 0)
    proofLog(
      'provider',
      `creates: ${provider.creates.join(', ')}; destroyed: ${provider.destroyed.join(', ')}`,
    )
    const echoed = await c.master.master!.testMachines.connect(
      id,
      async (client) =>
        await new Promise<string>((resolve, reject) => {
          client.exec('echo relay session up', (error, stream) => {
            if (error != null) {
              reject(error)
              return
            }
            let out = ''
            stream.on('data', (chunk: Buffer) => (out += chunk.toString()))
            stream.on('close', () => resolve(out.trim()))
          })
        }),
    )
    assert.equal(echoed, 'relay session up')
    proofLog(`onward session on ${id}: echo relay session up`, echoed)
    const capped = await api('POST', '/api/v2/test-machines', {
      ...create,
      replaceAttempts: 9,
    })
    proofLog(
      `POST /api/v2/test-machines ${JSON.stringify({ ...create, replaceAttempts: 9 })}`,
      `${capped.status} ${capped.text}`,
    )
    assert.equal(capped.status, 400)
    assert.equal(
      capped.json.error,
      'replaceAttempts is a whole number from 0 to 2',
    )
    await api('DELETE', `/api/v2/test-machines/${id}`)
    await follow(id, (machine) => machine.state === 'destroyed')
  })

  it('E3 destroys a machine unready once its attempts are spent', async () => {
    provider.creates.length = 0
    provider.destroyed.length = 0
    const check = 'echo "no default route"; exit 1'
    provider.readinessCheck = (): string => check
    droplets[0]!.down = false
    try {
      const body = { ...create, replaceAttempts: 1 }
      const made = await api('POST', '/api/v2/test-machines', body)
      proofLog(
        `POST /api/v2/test-machines ${JSON.stringify(body)}`,
        `${made.status} ${JSON.stringify({ id: made.json.id, state: made.json.state })}`,
      )
      assert.equal(made.status, 201, made.text)
      const id = asTestMachine(made.json).id
      const ended = await follow(
        id,
        (machine) => machine.state === 'destroyed',
        [1, 2],
      )
      assert.equal(
        ended.reason,
        'unready: the readiness check exited 1: no default route (after 2 attempts)',
      )
      assert.equal(ended.attempt, 2)
      assert.deepEqual(provider.creates, [id, id])
      assert.deepEqual(provider.destroyed, ['vm-1', 'vm-2'])
      proofLog(
        'provider',
        `creates: ${provider.creates.join(', ')}; destroyed: ${provider.destroyed.join(', ')}`,
      )
    } finally {
      delete provider.readinessCheck
    }
  })
})
