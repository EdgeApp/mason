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
import { after, afterEach, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import type { Actor } from './roles.js'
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
import { FakeCloud } from '../test/fakeCloud.js'
import {
  fakeEndedHolders,
  fakeEndedLeases,
  fakeEngineBinary,
  setFakeAdminListing,
} from '../test/fakeEngine.js'
import { proofLog } from '../test/proofLog.js'
import { Recorded } from '../test/relayRig.js'
import { certAuth, run } from '../test/ssh2ProxyClient.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import ssh2 from 'ssh2'
import { createWebSocketStream, WebSocket } from 'ws'
import { MASTER_SESSION_COOKIE } from './auth.js'
import { sshKeyPair } from './relay/onward.js'
import { certKey, parseCertificate } from './relay/sshCert.js'
import { UNBACKED_CA } from './relay/sshCa.js'
import { holderEndedMessage } from '../shared/api/holders.js'
import {
  asPools,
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

/**
 * A session on a ready machine as `mason ssh` opens one: a certificate from
 * the machine's route for a fresh key, the master's SSH WebSocket, and the
 * relay's host key pinned. Answers the echo and what the relay recorded.
 */
async function relaySession(
  c: Cluster,
  id: string,
  key: string,
  records: Recorded,
): Promise<string> {
  const pair = sshKeyPair('me')
  const traded = await c.api(
    'POST',
    `/api/v2/test-machines/${id}/ssh-certificate`,
    { publicKey: pair.public },
    key,
  )
  assert.equal(traded.status, 200, traded.text)
  const issued = asTestMachineSshCertificate(traded.json)
  const pinned = ssh2.utils.parseKey(issued.relayHostKey)
  assert(!(pinned instanceof Error))
  const ws = new WebSocket(
    `${c.master.web!.url.replace(/^https:\/\/[^:]+:/, 'wss://127.0.0.1:')}/api/v2/ssh/${id}`,
    {
      headers: { authorization: `Bearer ${key}` },
      rejectUnauthorized: false,
    },
  )
  const client = new ssh2.Client()
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject)
      ws.once('open', () => {
        client.once('ready', () => resolve())
        client.once('error', reject)
        client.connect({
          sock: createWebSocketStream(ws),
          username: issued.user,
          authHandler: certAuth(
            issued.user,
            certKey(pair.private, issued.certificate),
          ),
          hostVerifier: (presented: Buffer): boolean =>
            presented.equals(pinned.getPublicSSH()),
        })
      })
    })
    const out = await run(client, 'echo relay session up')
    assert.equal(out.code, 0, out.stderr)
    const session = records.starts.at(-1)!
    assert.equal(session.machine, id)
    return `${out.stdout}(relay session record: machine=${session.machine} transport=${session.transport}, certificate serial ${issued.serial})`
  } finally {
    client.end()
    ws.close()
  }
}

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

  /** Sets the tester pools; with none, no test machine is made. */
  const pooled = async (
    pools: Array<{
      name: string
      account: string
      region: string
      size: string
    }>,
    labels = ['tester'],
  ): Promise<void> => {
    await c.master.master!.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: pools.map((pool) => ({
        ...pool,
        provider: 'digitalocean',
        image: 'ubuntu-24-04-x64',
        labels,
        maxNodes: 1,
      })),
    })
  }
  /**
   * The accounts the master holds, with a tester pool for each region and
   * size of do-test, named `<region>-<size>`, and one for any other.
   */
  const holding = async (accounts: string[]): Promise<void> => {
    await pooled([])
    await c.master.master!.settings.set(localOperator, 'cloudAccounts', {
      accounts: accounts.map((id) => ({
        id,
        name: id,
        provider: 'digitalocean',
        key: TOKENS[id],
      })),
    })
    const { regions, sizes } = recorded.digitalocean
    await pooled(
      accounts.flatMap((account) =>
        account === 'do-test'
          ? regions.flatMap(({ slug: region }) =>
              sizes.map(({ slug: size }) => ({
                name: `${region}-${size}`,
                account,
                region,
                size,
              })),
            )
          : [{ name: account, account, region: 'nyc1', size: 's-1vcpu-1gb' }],
      ),
    )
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
      error: 'No region sfo1 offers debian@* in the tester pools',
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
      error:
        'No region offers addressPair for ubuntu 26.04 in the tester pools',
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
      error: 'No platform satisfies ubuntu@* on arm64 in the tester pools',
      failed: [],
    })
    const big = await get(
      '/api/v2/test-machines/platforms?request=debian&minCores=64',
    )
    assert.equal(
      big.json.error,
      'No size has 64 cores for debian 13 in the tester pools',
    )
  })

  it('U13 with no tester pool, lists no platforms, and a resolution and a create are 409', async () => {
    await holding(['do-test'])
    const { account, region, size } = {
      account: 'do-test',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
    }
    // A pool without the label serves builds alone.
    await pooled([{ name: 'builds', account, region, size }], ['builder'])
    const listing = await get('/api/v2/test-machines/platforms')
    assert.equal(listing.status, 200)
    assert.deepEqual(listing.json, { platforms: [], skipped: 0, failed: [] })
    const request = await get('/api/v2/test-machines/platforms?request=ubuntu')
    const refused = recorded.createNoPool!
    assert.equal(request.status, 409)
    assert.deepEqual(request.json, refused.answer)
    const create = await c.api(
      refused.method,
      refused.path,
      refused.body,
      keys.lease,
    )
    assert.equal(create.status, refused.status, create.text)
    assert.deepEqual(create.json, refused.answer)
    assert.equal(create.headers.get('retry-after'), null)
    // A pool whose size its region does not sell makes nothing: a 422.
    await pooled([{ name: 'unsold', account, region: 'sfo1', size }])
    assert.deepEqual(
      (await get('/api/v2/test-machines/platforms?request=ubuntu')).json,
      {
        error: 'No platform satisfies ubuntu@* in the tester pools',
        failed: [],
      },
    )
  })

  it('U13 a create whose pool is full is 503 with Retry-After and a code, while the resolution still names the pool', async () => {
    const full = recorded.createPoolsFull!
    await holding(full.accounts)
    const db = c.master.master!.database.db
    const now = Date.now()
    db.prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,pool,created_at,expires_at)
       VALUES('tm-full000000','key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean','do-test','ams3','s-8vcpu-16gb',8,16,320,0,'{"publicIp":true,"addressPair":false,"snapshot":true}','inbound','k','k','ready','d-9','ams3-s-8vcpu-16gb',?,?)`,
    ).run(now, now + 3_600_000)
    const create = async (): Promise<Json> =>
      await c.api(full.method, full.path, full.body, keys.lease)
    const refused = await create()
    assert.equal(refused.status, full.status, refused.text)
    assert.deepEqual(refused.json, full.answer)
    assert.equal(refused.headers.get('retry-after'), '30')
    // The resolution says what a request would get, and holds nothing.
    const would = await get(
      '/api/v2/test-machines/platforms?request=debian&region=ams3&minCores=8',
    )
    assert.equal(would.json.resolution.pool, 'ams3-s-8vcpu-16gb')
    // The machine answers its pool, alone and listed, and the pool counts it.
    const one = asTestMachine(
      (await get('/api/v2/test-machines/tm-full000000', keys.admin)).json,
    )
    assert.equal(one.pool, 'ams3-s-8vcpu-16gb')
    assert.deepEqual(
      asTestMachines(
        (await get('/api/v2/test-machines?all=1', keys.admin)).json,
      ).map((machine) => machine.pool),
      ['ams3-s-8vcpu-16gb'],
    )
    const pools = await c.api(
      'GET',
      '/api/v2/cloud/pools',
      undefined,
      keys.admin,
    )
    assert.equal(pools.status, 200, pools.text)
    assert.deepEqual(
      asPools(pools.json)
        .filter((pool) => pool.testMachines !== 0)
        .map((pool) => [pool.name, pool.testMachines, pool.machines.length]),
      [['ams3-s-8vcpu-16gb', 1, 0]],
    )
    db.prepare(
      "UPDATE test_machines SET state='destroyed', destroyed_at=? WHERE id='tm-full000000'",
    ).run(now)
  })

  it('keeps the testMachines setting to regions and the TTL bounds, naming no account, edited with testMachines.manage', async () => {
    const master = c.master.master!
    await holding(['do-test'])
    const put = async (body: Json, key = keys.admin): Promise<Json> =>
      await c.api('PUT', '/api/v2/settings/testMachines', body, key)
    for (const [body, sentence] of [
      [
        { accounts: ['do-test'] },
        'testMachines.accounts is not a setting: label a pool tester',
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
      regions: ['nyc3', 'ams3', host],
      maxTtlMinutes: 43200,
    })
    assert.equal(saved.status, 200, saved.text)
    assert.deepEqual(master.settings.value('testMachines'), {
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
    // An account no pool uses is held by its machines alone.
    await pooled([])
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
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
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

  it('answers one instance-wide snapshots line in every spend answer, its dollars also in the rows of whoever may see them', async () => {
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
      for (const [index, answer] of answers.entries()) {
        // An administrator's rows, the last two, hold the snapshots too.
        const admin = index >= 4
        assert.equal(answer.snapshots.included, admin ? true : undefined)
        assert.equal(answer.total >= line.dollars, admin)
        // The same line for each caller; storage accrues by the
        // millisecond between the answers, so the dollars may differ in
        // their last place.
        assert.equal(answer.snapshots.count, line.count)
        assert(Math.abs(answer.snapshots.dollars - line.dollars) < 1e-5)
        // Whoever took them is named, never the instance.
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
      assert.deepEqual(other.snapshots, {
        count: 0,
        dollars: 0,
        included: undefined,
      })
    } finally {
      db.prepare(
        "DELETE FROM test_snapshots WHERE id IN ('ts-spendaaaaa','ts-spendbbbbb')",
      ).run()
    }
  })

  /** A finished machine of November 2020, which nothing else here was made in. */
  const past = Date.UTC(2020, 10, 1)
  const pastMachine = (id: string, owner: string, labels: string[]): void => {
    c.master
      .master!.database.db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
         VALUES(?,?,'p',?,'{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s',1,1,1,1,'{}','inbound','k','k','destroyed',?,?,?)`,
      )
      .run(
        id,
        owner,
        JSON.stringify(labels),
        past,
        past,
        // Each an hour longer than the one before.
        past + Number(id.replace(/^\D+/, '')) * 3_600_000,
      )
  }
  const pastSpend = async (
    query: string,
  ): Promise<{ status: number; json: Json }> =>
    await api(
      'GET',
      `/api/v2/test-machines/spend?month=2020-11${query}`,
      undefined,
      keys.admin,
    )
  const clearPast = (): void => {
    const { db } = c.master.master!.database
    db.prepare("DELETE FROM test_machines WHERE id LIKE 'tm-past%'").run()
    db.prepare("DELETE FROM test_snapshots WHERE id LIKE 'ts-past%'").run()
  }

  it('U8 answers by key, label and project, the largest rows of a limit with the rest summed, and 400 for anything else', async () => {
    try {
      for (let i = 1; i <= 12; i++)
        pastMachine(`tm-past${i}`, 'key:k1', [`l${i}`])
      const short = await pastSpend('&by=label&limit=8')
      const answer = asTestMachineSpend(short.json)
      assert.deepEqual(
        answer.rows.map((row) => [row.label, row.dollars]),
        [12, 11, 10, 9, 8, 7, 6, 5].map((n) => [`l${n}`, n]),
      )
      assert.deepEqual(answer.more, { count: 4, dollars: 10 })
      assert.equal(answer.total, 78)
      const every = asTestMachineSpend((await pastSpend('&by=label')).json)
      assert.equal(every.rows.length, 12)
      assert.equal(every.more, undefined)
      const { rows } = asTestMachineSpend((await pastSpend('&by=project')).json)
      assert.deepEqual(
        rows.map((row) => [row.project, row.machines, row.dollars]),
        [['none', 12, 78]],
      )
      // By key is the default, and names who the key is.
      const [byKey] = asTestMachineSpend((await pastSpend('')).json).rows
      assert.deepEqual([byKey!.key, byKey!.name], ['key:k1', 'key k1'])
      for (const [query, error] of [
        ['&by=team', 'by is key, label or project'],
        ['&limit=0', 'limit is a positive whole number'],
        ['&limit=x', 'limit is a positive whole number'],
      ]) {
        const refused = await pastSpend(query!)
        assert.equal(refused.status, 400, query)
        assert.equal(refused.json.error, error)
      }
    } finally {
      clearPast()
    }
  })

  it('U8 runs each source’s statements once however many machines there are; the budget’s own reads ask for no caller', async () => {
    const master = c.master.master!
    const { db } = master.database
    const prepare = db.prepare.bind(db)
    /** The statements about spend that `run` prepares, on one line each. */
    const during = async (run: () => Promise<unknown>): Promise<string[]> => {
      const seen: string[] = []
      db.prepare = ((sql: string) => {
        seen.push(sql.replace(/\s+/g, ' '))
        return prepare(sql)
      }) as typeof db.prepare
      try {
        await run()
      } finally {
        db.prepare = prepare
      }
      return seen.filter((sql) =>
        /^SELECT (?!1 ).*FROM (test_machines WHERE created_at<|\(?SELECT .*test_snapshot|test_snapshot|test_storage WHERE bytes>0 AND created_at<|cloud_(machines|snapshots) .*created_at<|device_farm_sessions)/.test(
          sql,
        ),
      )
    }
    try {
      pastMachine('tm-past1', 'key:k1', ['l'])
      const one: string[][] = []
      for (const by of ['key', 'label', 'project'])
        one.push(await during(async () => await pastSpend(`&by=${by}`)))
      for (let i = 2; i <= 40; i++) pastMachine(`tm-past${i}`, 'key:k1', ['l'])
      for (const [index, by] of ['key', 'label', 'project'].entries()) {
        const many = await during(async () => await pastSpend(`&by=${by}`))
        assert.deepEqual(many, one[index], by)
        assert.equal(
          many.filter((sql) => /LEFT JOIN test_machines m/.test(sql)).length,
          2,
        )
        assert.equal(
          many.filter((sql) => /JOIN job_stages/.test(sql)).length,
          by === 'project' ? 1 : 0,
        )
      }
      // The pools' stages are read for nobody else.
      const own = await during(
        async () => await api('GET', '/api/v2/test-machines/spend?by=project'),
      )
      assert(own.length > 0)
      assert(own.every((sql) => !/job_stages/.test(sql)))
      const budget = [
        'SELECT pool,account,size,browsers,created_at,destroyed_at FROM cloud_machines WHERE created_at<? AND (destroyed_at IS NULL OR destroyed_at>?)',
        'SELECT s.pool,s.account,s.size_gb,s.created_at,s.deleted_at,m.browsers FROM cloud_snapshots s LEFT JOIN cloud_machines m ON m.id=s.source_machine WHERE s.created_at<? AND (s.deleted_at IS NULL OR s.deleted_at>?)',
        'SELECT id,owner,project,provider,account,price_hourly,created_at,destroyed_at FROM test_machines WHERE created_at<? AND (destroyed_at IS NULL OR destroyed_at>?)',
        "SELECT id,provider,account,size_gb,completed_at,deleted_at FROM test_snapshots WHERE completed_at IS NOT NULL AND size_gb IS NOT NULL AND completed_at<? AND (deleted_at IS NULL OR deleted_at>?) AND (account IS NULL OR account NOT LIKE 'host:%')",
        "SELECT s.id, s.provider, s.account, t.region, s.size_gb, t.ended_at, s.deleted_at FROM test_snapshot_transfers t JOIN test_snapshots s ON s.id=t.snapshot WHERE t.state='done' AND t.ended_at IS NOT NULL AND s.size_gb IS NOT NULL AND t.ended_at<? AND (s.deleted_at IS NULL OR s.deleted_at>?) ORDER BY t.id",
        'SELECT * FROM device_farm_sessions WHERE started_at>=? AND started_at<? ORDER BY started_at, ref',
        'SELECT name,account,owner,bytes,created_at,deleted_at FROM test_storage WHERE bytes>0 AND created_at<? AND (deleted_at IS NULL OR deleted_at>?) ORDER BY name',
      ]
      assert.deepEqual(
        await during(async () => await master.cloudSpend.spent()),
        budget,
      )
      assert.deepEqual(
        await during(async () =>
          (
            await master.cloudSpend.checkBudget(1e9, 'testMachines', 0)
          ).release(),
        ),
        budget,
      )
    } finally {
      clearPast()
    }
  })

  it('U8 leaves the budget route’s split by account as it was: a snapshot is still under VM snapshots', async () => {
    const { db } = c.master.master!.database
    const now = c.master.master!.database.now()
    const from = Math.max(now - 3_600_000, monthStart(now))
    db.prepare(
      `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,size_gb,mode,state,created_at,completed_at,expires_at)
       VALUES('ts-past1','past','tm-gone','key:k1','digitalocean','do','p','ubuntu','24.04','x64','s','nyc3',5000,'live','available',?,?,?)`,
    ).run(from, from, now + 3_600_000)
    try {
      const reply = await api(
        'GET',
        '/api/v2/cloud/budget',
        undefined,
        keys.admin,
      )
      assert.equal(reply.status, 200, reply.text)
      const { categories } = reply.json.byAccount.do
      assert.deepEqual(Object.keys(categories), ['testMachines'])
      assert.deepEqual(
        categories.testMachines.items.map((item: Json) => item.name),
        ['VM snapshots'],
      )
    } finally {
      clearPast()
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
      spend: (
        await api(
          'GET',
          '/api/v2/test-machines/spend?by=key',
          undefined,
          keys.admin,
        )
      ).json,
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
              'pool',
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
    for (const name of ['spend', 'spendLabel', 'spendProject']) {
      asTestMachineSpend(fixture[name]!.answer)
      assert.deepEqual(
        Object.keys(fixture[name]!.answer).sort(),
        // The label answer could not read two of the kinds.
        [
          ...Object.keys(live.spend),
          ...(name === 'spendLabel' ? ['unread'] : []),
        ].sort(),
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

  describe('U19 the live listing', () => {
    /** Copies one real machine's row: another id, owner, state, price and account. */
    const copy = (id: string, fields: Record<string, unknown>): void => {
      const { db } = c.master.master!.database
      const row = {
        ...db.prepare('SELECT * FROM test_machines LIMIT 1').get(),
        destroyed_at: null,
        provider_id: `none-${id}`,
        expires_at: Date.now() + 3_600_000,
        created_at: Date.now(),
        ready_at: Date.now(),
        state: 'ready',
        ...fields,
        id,
      } as Record<string, string | number | null>
      const names = Object.keys(row)
      db.prepare(
        `INSERT INTO test_machines(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`,
      ).run(...Object.values(row))
    }
    /** A person of a role, and their session's reads. */
    const person = (
      name: string,
      role: 'manager' | 'admin' | 'tester',
    ): {
      id: number
      get: (route: string) => Promise<{ status: number; json: Json }>
    } => {
      const master = c.master.master!
      const id = Number(
        master.database.db
          .prepare(
            'INSERT INTO accounts(username,name,role,created_at) VALUES(?,?,?,?)',
          )
          .run(name, name, role, Date.now()).lastInsertRowid,
      )
      const { token } = master.auth.start(id, '127.0.0.1')
      const origin = c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
      return {
        id,
        get: async (route): Promise<{ status: number; json: Json }> => {
          const reply = await pinnedFetch(
            `${origin}${route}`,
            { headers: { cookie: `${MASTER_SESSION_COOKIE}=${token}` } },
            master.identity.pin,
          )
          return { status: reply.status, json: (await reply.json()) as Json }
        },
      }
    }
    const LIVE = '/api/v2/test-machines?live=1'
    const ids = (json: Json): string[] =>
      asTestMachines(json)
        .map((machine) => machine.id)
        .filter((id) => id.startsWith('u19-'))
        .sort()
    const states = [
      'creating',
      'initializing',
      'ready',
      'init-failed',
      'snapshotting',
      'restoring',
      'destroying',
    ]
    before(async () => {
      const made = await api('POST', '/api/v2/test-machines', create)
      assert.equal(typeof made.json.priceHourly, 'number', 'on create')
      await until(made.json.id, 'ready')
      await api('DELETE', `/api/v2/test-machines/${made.json.id}`)
      await until(made.json.id, 'destroyed')
    })
    afterEach(() => {
      c.master
        .master!.database.db.prepare(
          "DELETE FROM test_machines WHERE id LIKE 'u19-%'",
        )
        .run()
    })

    it('leaves out only destroyed machines, needs manage for all, and refuses another value', async () => {
      const owner = `key:${c.master.master!.keys.list().find((key) => key.name === 'lease')!.id}`
      for (const state of [...states, 'destroyed'])
        copy(`u19-${state}`, { state, owner })
      const own = await api('GET', LIVE)
      assert.equal(own.status, 200, own.text)
      assert.deepEqual(ids(own.json), states.map((s) => `u19-${s}`).sort())
      const all = await api('GET', `${LIVE}&all=1`, undefined, keys.admin)
      assert.deepEqual(ids(all.json), ids(own.json))
      assert.equal((await api('GET', `${LIVE}&all=1`)).status, 403)
      // Without live, as before: the destroyed one too.
      const plain = await api('GET', '/api/v2/test-machines')
      assert.equal(ids(plain.json).length, states.length + 1)
      for (const value of ['2', '0', 'true', '']) {
        const bad = await api('GET', `/api/v2/test-machines?live=${value}`)
        assert.equal(bad.status, 400, value)
        assert.equal(bad.json.error, 'live is 1 or absent')
      }
    })

    it('shows a person their own machines and their keys’, a key its own, and leaves showing one as it was', async () => {
      const ann = person('u19-ann', 'manager')
      const bob = person('u19-bob', 'manager')
      const cli = c.master.master!.keys.create(
        { role: 'manager', accountId: ann.id, label: `account:${ann.id}` },
        { name: 'u19 CLI', role: 'manager' },
      )
      copy('u19-page', { owner: `account:${ann.id}`, creator_account: ann.id })
      copy('u19-cli', { owner: `key:${cli.id}`, creator_account: ann.id })
      copy('u19-bob', { owner: `account:${bob.id}`, creator_account: bob.id })
      assert.deepEqual(ids((await ann.get(LIVE)).json), ['u19-cli', 'u19-page'])
      assert.deepEqual(ids((await bob.get(LIVE)).json), ['u19-bob'])
      assert.deepEqual(
        ids((await api('GET', LIVE, undefined, cli.token)).json),
        ['u19-cli'],
      )
      // The plain listing and showing one keep the owner rule.
      assert.deepEqual(ids((await ann.get('/api/v2/test-machines')).json), [
        'u19-page',
      ])
      assert.equal((await ann.get('/api/v2/test-machines/u19-cli')).status, 404)
      assert.equal(
        (await ann.get('/api/v2/test-machines/u19-page')).status,
        200,
      )
      assert.equal((await person('u19-tess', 'tester').get(LIVE)).status, 403)
    })

    it('answers each machine’s hourly price, 0 on a VM host', async () => {
      copy('u19-paid', { price_hourly: 0.0625 })
      copy('u19-host', {
        price_hourly: 0,
        provider: 'proxmox',
        account: 'host:abc',
        region: 'local-corona',
      })
      const listed = asTestMachines(
        (await api('GET', `${LIVE}&all=1`, undefined, keys.admin)).json,
      )
      const price = (id: string): number | undefined =>
        listed.find((machine) => machine.id === id)?.priceHourly
      assert.equal(price('u19-paid'), 0.0625)
      assert.equal(price('u19-host'), 0)
      const shown = await api(
        'GET',
        '/api/v2/test-machines/u19-paid',
        undefined,
        keys.admin,
      )
      assert.equal(shown.json.priceHourly, 0.0625)
    })

    it('U5 shows each machine’s reading on show and list: absent before the first and after the destroy', async () => {
      const master = c.master.master!
      const made = await api('POST', '/api/v2/test-machines', create)
      const id = made.json.id as string
      await until(id, 'ready')
      const read = async (): Promise<Json[]> => [
        (await api('GET', `/api/v2/test-machines/${id}`)).json,
        (await api('GET', LIVE)).json.find((entry: Json) => entry.id === id),
      ]
      for (const answer of await read())
        assert.equal('monitor' in answer || 'monitorError' in answer, false)
      await master.monitors.tick()
      await master.monitors.tick()
      for (const answer of await read()) {
        assert.equal(answer.monitor.memoryTotalBytes, 2_000_000_000)
        assert.equal('cpuPercent' in answer.monitor, false)
        assert.equal('monitorError' in answer, false)
      }
      machine.monitor.answer = 'x'.repeat(5000)
      await master.monitors.tick()
      machine.monitor.answer = undefined
      for (const answer of await read()) {
        assert.equal(answer.monitorError, 'the monitor’s answer is over 4 KB')
        assert.equal(answer.monitor.memoryTotalBytes, 2_000_000_000)
      }
      await api('DELETE', `/api/v2/test-machines/${id}`)
      const gone = await until(id, 'destroyed')
      assert.equal('monitor' in gone || 'monitorError' in gone, false)
    })

    it('takes as many queries for 40 machines as for one, and reads none of 15,000 destroyed', () => {
      const master = c.master.master!
      const { db } = master.database
      const admin = { role: 'admin' as const, label: 'account:1', accountId: 1 }
      const key = { role: 'admin' as const, label: 'account:1', keyId: 'k1' }
      const recorded = (
        all: boolean,
        actor: Actor = admin,
      ): { count: number; sql: string[] } => {
        const sql: string[] = []
        const { prepare } = db
        db.prepare = ((text: string) => {
          sql.push(text)
          return prepare.call(db, text)
        }) as typeof db.prepare
        try {
          return {
            count: master.testMachines.list(actor, all, true).length,
            sql,
          }
        } finally {
          db.prepare = prepare
        }
      }
      copy('u19-n0', { creator_account: 1 })
      const one = recorded(true)
      for (let n = 1; n < 40; n++) copy(`u19-n${n}`, { creator_account: 1 })
      const forty = recorded(true)
      assert.equal(forty.count - one.count, 39)
      assert.equal(forty.sql.length, one.sql.length)
      copy('u19-gone', { state: 'destroyed' })
      const names = Object.keys(
        db.prepare("SELECT * FROM test_machines WHERE id='u19-gone'").get()!,
      )
      db.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<15000)
         INSERT INTO test_machines(${names.join(',')}) SELECT ${names
           .map((name) => (name === 'id' ? "'u19-gone-'||i" : name))
           .join(',')} FROM test_machines, n WHERE id='u19-gone'`,
      )
      for (const [all, actor, values] of [
        [true, admin, []],
        [false, admin, ['account:1', 1]],
        // An API key sees its own machines alone.
        [false, key, ['account:1']],
      ] as Array<[boolean, Actor, Array<string | number>]>) {
        const read = recorded(all, actor)
        if (actor === admin) assert.equal(read.count, forty.count)
        assert(read.sql.every((text) => !/\*|init_script/.test(text)))
        for (const sql of read.sql.filter((text) =>
          text.includes('FROM test_machines'),
        )) {
          const plan = db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...values)
            .map((step) => String(step.detail))
            .filter((detail) => detail.includes('test_machines'))
          assert(plan.length > 0, sql)
          for (const detail of plan)
            assert.match(
              detail,
              /SEARCH test_machines USING .*test_machines_state/,
            )
        }
      }
    })
  })

  it('E1 readiness probe: creating while the check fails, ready after three fresh passes, then the relay path and an init script', async () => {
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
      const echoed = await relaySession(c, id, keys.lease!, records)
      assert.match(echoed, /^relay session up\n/)
      proofLog(
        `ssh ${id} through the relay (wss /api/v2/ssh/${id}): echo relay session up`,
        echoed,
      )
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
  const records = new Recorded()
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
        testMachines: { fixture: provider, relayRecords: records },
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
    const echoed = await relaySession(c, id, key, records)
    assert.match(echoed, /^relay session up\n/)
    proofLog(
      `ssh ${id} through the relay (wss /api/v2/ssh/${id}): echo relay session up`,
      echoed,
    )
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

describe('A holder session’s test machines', function () {
  this.timeout(120_000)
  const machine = new FakeMachine()
  const A = `hs_${'a'.repeat(26)}`
  const B = `hs_${'b'.repeat(26)}`
  let provider: InProcessProvider
  let cloud: FakeCloud
  let c: Cluster
  let clock = Date.now()
  let sub: string
  const keys: Record<string, string> = {}
  before(async () => {
    await machine.start()
    provider = new InProcessProvider(machine)
    const dir = root('holder-machines-')
    cloud = new FakeCloud(dir)
    cloud.addReservedIp('203.0.113.10', 'nyc3')
    cloud.domains_.add('example.com')
    cloud.addRecord('example.com', 'pair-1', '203.0.113.10')
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [{ name: 'w1' }],
      engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
      masterOptions: {
        now: () => clock,
        cloud: { provider: () => cloud },
        // Only the cases' own passes reap, on the fake clock.
        testMachines: { fixture: provider, reaperMs: 3_600_000 },
      },
    })
    const master = c.master.master!
    for (const name of ['lease', 'other'])
      keys[name] = master.keys.create(localOperator, {
        name,
        role: 'manager',
        permissions: ['testMachines.lease', 'testDevices.lease'],
      }).token
    sub = `key:${master.keys.list().find((key) => key.name === 'lease')!.id}`
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do-test',
          name: 'do-test',
          provider: 'digitalocean',
          key: TOKENS['do-test'],
        },
      ],
    })
    const added = await c.api('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com'],
    })
    assert(added.status < 300, added.text)
    for (const node of [c.master, c.workers.get('w1')!])
      await c.until(
        () => node.engine!.status().state === 'running',
        30_000,
        'the engines to run',
      )
    for (const node of NODES)
      setFakeAdminListing(home(node), {
        leases: [
          { id: `${node}-a`, holder: sub, holderId: A },
          { id: `${node}-b`, holder: sub, holderId: B },
          { id: `${node}-none`, holder: sub },
        ],
      })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
    await machine.close()
  })
  const NODES = ['master', 'w1']
  const home = (node: string): string => path.join(c.root, `${node}-daemon`)
  /** A request under a holder session. */
  const call = async (
    method: string,
    route: string,
    options: { holder?: string; key?: string; body?: unknown } = {},
  ): Promise<{ status: number; json: Json }> => {
    const reply = await pinnedFetch(
      c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
      {
        method,
        headers: {
          Authorization: `Bearer ${options.key ?? keys.lease}`,
          'Content-Type': 'application/json',
          ...(options.holder == null
            ? {}
            : { 'X-Mason-Holder': options.holder }),
        },
        ...(options.body == null ? {} : { body: JSON.stringify(options.body) }),
      },
      c.master.identity.pin,
    )
    return { status: reply.status, json: await reply.json() }
  }
  const create = async (
    holder?: string,
    key?: string,
  ): Promise<{ status: number; json: Json }> =>
    await call('POST', '/api/v2/test-machines', {
      ...(holder == null ? {} : { holder }),
      ...(key == null ? {} : { key }),
      body: {
        platform: { os: 'ubuntu', version: '>=24.04' },
        region: 'fixture',
        ttlMinutes: 60,
        purpose: 'holders',
      },
    })
  const beat = async (holder: string): Promise<number> =>
    (await call('POST', `/api/v2/holders/${holder}/heartbeat`)).status
  const until = async (id: string, want: string): Promise<Json> => {
    const end = Date.now() + 20_000
    for (;;) {
      const { json } = await call('GET', `/api/v2/test-machines/${id}`)
      if (json.state === want) return json
      if (Date.now() > end) throw new Error(`${id} is ${json.state}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('E3 a session that misses two beats loses its machine, the pair on it and its leases on every node', async () => {
    const master = c.master.master!
    assert.equal(await beat(A), 200)
    const made = await create(A)
    assert.equal(made.status, 201, JSON.stringify(made.json))
    assert.equal(asTestMachine(made.json).holder, A)
    const id = made.json.id as string
    await until(id, 'ready')
    const plain = await create()
    assert.equal('holder' in plain.json, false)
    await until(plain.json.id, 'ready')
    // The pair pool is a DigitalOcean account's: the machine is moved there.
    master.database.db
      .prepare(
        "UPDATE test_machines SET provider='digitalocean',account='do-test',region='nyc3',provider_id='601' WHERE id=?",
      )
      .run(id)
    const claim = await call('POST', `/api/v2/test-machines/${id}/address`, {
      body: {},
    })
    assert.equal(claim.status, 200, JSON.stringify(claim.json))
    // The master is awake all along: it looks at its clock.
    for (let n = 0; n < 27; n++) {
      clock += 5_000
      master.holders.look()
    }
    await master.holderReaper.tick()
    assert.equal((await until(id, 'ready')).holder, A)
    for (const node of NODES) assert.deepEqual(fakeEndedLeases(home(node)), [])
    clock += 1_000
    await master.holderReaper.tick()
    const gone = await until(id, 'destroyed')
    assert.equal(gone.reason, 'holder gone')
    assert.equal('addressPair' in gone, false)
    assert(cloud.deleted.includes('601'))
    await c.until(
      () => master.addressPairs.claimOf(id) == null,
      5000,
      'the pair to be free',
    )
    assert.equal(
      master.database.db
        .prepare(
          'SELECT release_via FROM address_assignments WHERE machine=? ORDER BY id DESC',
        )
        .get(id)?.release_via,
      'destroy',
    )
    for (const node of NODES)
      assert.deepEqual(fakeEndedLeases(home(node)), [`${node}-a`], node)
    const session = await call('GET', `/api/v2/holders/${A}`)
    assert.equal(session.json.holder.endedVia, 'missed')
    assert.equal(await beat(A), 410)
    // A machine made under no session keeps its own time to live.
    assert.equal(
      (await call('GET', `/api/v2/test-machines/${plain.json.id}`)).json.state,
      'ready',
    )
  })

  it('E3 a machine’s teardown that hangs delays no reap of a dead session', async () => {
    const master = c.master.master!
    const S = `hs_${'s'.repeat(26)}`
    // A teardown that failed: every pass of the machines' reaper runs it again.
    const stuck = await create()
    await until(stuck.json.id, 'ready')
    assert.equal(await beat(S), 200)
    const made = await create(S)
    await until(made.json.id, 'ready')
    master.database.db
      .prepare(
        "UPDATE test_machines SET state='destroying',provider='digitalocean',account='do-test',region='nyc3',provider_id='602' WHERE id=?",
      )
      .run(stuck.json.id)
    const destroy = cloud.destroy
    let release!: () => void
    const asked = new Promise<void>((resolve) => {
      cloud.destroy = async (): Promise<void> => {
        resolve()
        await new Promise<void>((done) => (release = done))
      }
    })
    let over = false
    const pass = master.reaper.tick().then(() => (over = true))
    try {
      await asked
      for (let n = 0; n < 14; n++) {
        clock += 10_000
        master.holders.look()
      }
      // On its own timer, which a restart runs at once.
      await master.holderReaper.stop()
      master.holderReaper.start()
      const gone = await until(made.json.id, 'destroyed')
      assert.equal(gone.reason, 'holder gone')
      assert.equal(
        (await call('GET', `/api/v2/holders/${S}`)).json.holder.endedVia,
        'missed',
      )
      for (const node of NODES)
        assert.deepEqual(
          fakeEndedHolders(home(node)).at(-1),
          { holder: sub, holderIds: [S] },
          node,
        )
      assert.equal(over, false)
      assert.equal(master.testMachines.row(stuck.json.id)!.state, 'destroying')
    } finally {
      cloud.destroy = destroy
      release()
      await pass
    }
    assert.equal(master.testMachines.row(stuck.json.id)!.state, 'destroyed')
  })

  it('E3 a session ended by its client is reaped at once, and answers what it ended', async () => {
    assert.equal(await beat(B), 200)
    const made = await create(B)
    assert.equal(made.status, 201)
    const { status, json } = await call('DELETE', `/api/v2/holders/${B}`)
    assert.equal(status, 200)
    assert.deepEqual(
      { ...json.ended, leases: json.ended.leases.sort() },
      {
        leases: ['master-b', 'w1-b'],
        machines: [made.json.id],
        ending: [],
        unreached: [],
      },
    )
    assert.equal(json.holder.endedVia, 'end')
    await until(made.json.id, 'destroyed')
    const later = await call('POST', `/api/v2/holders/${B}/heartbeat`)
    assert.equal(later.status, 410)
    assert.equal(later.json.code, 'HOLDER_ENDED')
  })

  it('leases no device under a session that has ended: the master refuses it, and every node is told', async () => {
    const X = `hs_${'x'.repeat(26)}`
    const lease = async (
      holder: string,
    ): Promise<{ status: number; json: Json }> =>
      await call('POST', '/api/v2/test-devices/leases', {
        holder,
        body: { device: 'mock-1' },
      })
    assert.equal(await beat(X), 200)
    assert.equal((await lease(X)).status, 200)
    assert.equal((await call('DELETE', `/api/v2/holders/${X}`)).status, 200)
    const refused = await lease(X)
    assert.equal(refused.status, 410)
    assert.equal(refused.json.error.code, 'HOLDER_ENDED')
    assert.equal(refused.json.error.details.holderId, X)
    for (const node of NODES)
      assert.deepEqual(
        fakeEndedHolders(home(node)).at(-1),
        { holder: sub, holderIds: [X] },
        node,
      )
    // An id the master has not seen can be another master's: it is granted.
    assert.equal((await lease(`hs_${'y'.repeat(26)}`)).status, 200)
  })

  it('makes no machine under a session that is ended, another key’s, unknown or malformed', async () => {
    const C = `hs_${'c'.repeat(26)}`
    assert.equal(await beat(C), 200)
    const ended = await create(A)
    assert.equal(ended.status, 410)
    assert.deepEqual(ended.json, {
      error: holderEndedMessage(A),
      code: 'HOLDER_ENDED',
    })
    assert.match(ended.json.error, /mason session start, or connect again/)
    for (const [holder, key] of [
      // Another key learns no more of an ended one.
      [A, keys.other],
      [C, keys.other],
      [`hs_${'z'.repeat(26)}`, keys.lease],
    ] as const) {
      const refused = await create(holder, key)
      assert.equal(refused.status, 409, holder)
      assert.equal(
        refused.json.error,
        `holder session ${holder} is not live at this master for this key`,
      )
    }
    const malformed = await create('hs_nope')
    assert.equal(malformed.status, 400)
    assert.equal(malformed.json.code, 'USAGE')
  })

  it('makes no machine when its session ends while the providers are asked', async () => {
    const D = `hs_${'d'.repeat(26)}`
    assert.equal(await beat(D), 200)
    const platforms = provider.platforms
    provider.platforms = async (): Promise<PlatformCatalog> => {
      await call('DELETE', `/api/v2/holders/${D}`)
      return await platforms()
    }
    // The catalog kept from the case before is let go.
    clock += 3_600_000
    await beat(D)
    try {
      const refused = await create(D)
      assert.equal(refused.status, 410, JSON.stringify(refused.json))
      assert.equal(refused.json.code, 'HOLDER_ENDED')
    } finally {
      provider.platforms = platforms
    }
    assert.equal(
      c.master
        .master!.database.db.prepare(
          'SELECT count(*) n FROM test_machines WHERE holder=?',
        )
        .get(D)?.n,
      0,
    )
  })
})
