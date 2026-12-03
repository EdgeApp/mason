import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import type { ProvisionedCluster } from '../../../shared/api/logShipping.js'
import {
  FAKE_REGIONS,
  FAKE_SIZES,
  FakeDoDatabases,
} from '../../../test/fakeDoDatabases.js'
import { FakeOpenSearch } from '../../../test/fakeOpenSearch.js'
import { DigitalOcean } from '../../cloud/digitalocean.js'
import { MasterDatabase } from '../../database.js'
import { Forbidden, type Actor } from '../../roles.js'
import { Settings, type SettingValue } from '../../settings.js'
import { detachedLogHost } from '../host.js'
import { LogShipping } from '../shipping.js'
import {
  DIGITALOCEAN_API,
  POLL_MS,
  ProvisionRefused,
  Provisioner,
  PUBLIC_ADDRESS_URL,
  WAIT_LIMIT_MS,
  type ProvisionSetting,
  type ProvisionTimers,
} from './provision.js'

const actor = (role: Actor['role']): Actor => ({ role, label: `test ${role}` })
const admin = actor('admin')
const NAME = 'mason-logs-abcdef12'

/** Timeouts the test fires by hand. */
class FakeTimers implements ProvisionTimers {
  readonly pending = new Map<number, { fn: () => void; ms: number }>()
  readonly delays: number[] = []
  private next = 1
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++
    this.pending.set(id, { fn, ms })
    this.delays.push(ms)
    return id
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number)
  }
  /** Runs the pending timeouts; how many ran. */
  fire(): number {
    const due = [...this.pending.values()]
    this.pending.clear()
    for (const entry of due) entry.fn()
    return due.length
  }
}

const refused =
  (status: number, message: RegExp, kind?: string) =>
  (error: unknown): boolean => {
    assert(error instanceof ProvisionRefused, String(error))
    assert.equal(error.status, status)
    assert.match(error.message, message)
    if (kind != null) assert.equal(error.kind, kind)
    return true
  }

describe('Provisioner: Create on DigitalOcean and Delete cluster', function () {
  this.timeout(60_000)
  let cluster: FakeOpenSearch
  let api: FakeDoDatabases
  let database: MasterDatabase
  let settings: Settings
  let shipping: LogShipping
  let timers: FakeTimers
  let clock: number
  let logs: string[]
  let touched: number
  const made: LogShipping[] = []

  type Account = {
    provider: 'digitalocean' | 'nomac'
    key: string
    adminKeyed?: true
  }
  const vouched: Account = {
    provider: 'digitalocean',
    key: 'do-token-secret',
    adminKeyed: true,
  }
  const accounts: Record<string, Account> = {
    do: vouched,
    // Added by a manager: the key may be the manager's own.
    'do-manager': { provider: 'digitalocean', key: 'managers-own-token' },
    mac: { provider: 'nomac', key: 'nomac-key' },
  }
  const NOT_VOUCHED =
    /^An administrator must re-enter the key of account do-manager before the logs cluster is made or used in it$/

  /** A LogShipping over the test's settings, started, as a master's. */
  const open = async (
    extra: Partial<ConstructorParameters<typeof LogShipping>[0]> = {},
  ): Promise<LogShipping> => {
    settings = new Settings(database)
    const next = new LogShipping({
      host: detachedLogHost(),
      setting: (): SettingValue | undefined => settings.value('logShipping'),
      save: async (who, input): Promise<unknown> =>
        await settings.set(who, 'logShipping', input),
      audit: (who, action, target): void => {
        database.audit(who, action, target)
      },
      testEndpoints: true,
      log: (line): void => {
        logs.push(line)
      },
      now: (): number => clock,
      timers: {
        setTimeout: (fn, ms): unknown => setTimeout(fn, Math.min(ms, 5)),
        clearTimeout: (handle): void => clearTimeout(handle as NodeJS.Timeout),
        setInterval: (): unknown => 0,
        clearInterval: (): void => undefined,
      },
      provision: {
        account: (id): Account | undefined => accounts[id],
        masterId: (): string => 'abcdef1234',
        timers,
      },
      ...extra,
    })
    settings.register('logShipping', next.area())
    made.push(next)
    await next.start()
    return next
  }

  const value = (): SettingValue => settings.value('logShipping')!
  const provisioned = (): ProvisionedCluster =>
    value().provisioned as unknown as ProvisionedCluster
  const audits = (): string[] =>
    (
      database.db
        .prepare('SELECT action,target,via FROM audit ORDER BY id')
        .all() as Array<{ action: string; target: string; via: string }>
    ).map((row) => `${row.via} ${row.action} ${row.target}`)
  const requests = (): string[] =>
    api.requests.map((request) => `${request.method} ${request.path}`)
  const endpoints = async (): Promise<void> => {
    await settings.set(admin, 'logShipping', {
      endpoints: { digitalocean: api.api, publicAddressUrl: `${api.url}/ip` },
    })
  }
  /** Fires the pending poll and waits for it. */
  const poll = async (): Promise<number> => {
    const ran = timers.fire()
    await shipping.provisioner.idle()
    return ran
  }
  const create = async (): Promise<ProvisionedCluster> =>
    (
      await shipping.provisioner.start(admin, {
        account: 'do',
        region: 'nyc3',
        size: FAKE_SIZES[0],
      })
    ).provisioned

  before(async () => {
    cluster = new FakeOpenSearch({ password: 'cluster-secret-pw' })
    await cluster.start()
  })
  after(async () => {
    await cluster.close()
  })
  beforeEach(async () => {
    clock = Date.UTC(2026, 11, 2, 12)
    logs = []
    timers = new FakeTimers()
    api = new FakeDoDatabases({
      connection: cluster.url,
      user: cluster.username,
      password: cluster.password,
      ca: cluster.ca,
      onlineAfterMs: 60_000,
      now: (): number => clock,
    })
    await api.start()
    database = new MasterDatabase(new DatabaseSync(':memory:'))
    touched = 0
    database.edits.add(() => {
      touched++
    })
    shipping = await open()
    await endpoints()
  })
  afterEach(async () => {
    accounts.do = vouched
    for (const entry of made.splice(0)) await entry.stop()
    await api.close()
  })

  it('options: a DigitalOcean account’s regions, versions 2 and later and one-node sizes, for administrators only', async () => {
    assert.deepEqual(await shipping.provisioner.options(admin, 'do'), {
      account: 'do',
      regions: FAKE_REGIONS,
      versions: ['2'],
      sizes: FAKE_SIZES,
    })
    assert.equal(api.requests.at(-1)!.authorization, 'Bearer do-token-secret')
    await assert.rejects(
      shipping.provisioner.options(admin, 'mac'),
      refused(400, /mac is not a DigitalOcean account/),
    )
    await assert.rejects(
      shipping.provisioner.options(admin, 'nobody'),
      refused(400, /No cloud account nobody/),
    )
    // A key no administrator entered is never used.
    const before = api.requests.length
    await assert.rejects(
      shipping.provisioner.options(admin, 'do-manager'),
      refused(409, NOT_VOUCHED),
    )
    assert.equal(api.requests.length, before)
    await assert.rejects(
      shipping.provisioner.options(admin, undefined),
      refused(400, /account is required/),
    )
    for (const role of ['manager', 'developer'] as const)
      await assert.rejects(
        shipping.provisioner.options(actor(role), 'do'),
        Forbidden,
      )
  })

  it('creates, waits, firewalls the master’s address, trusts the CA only after TLS fails, saves the credentials and connects', async () => {
    touched = 0
    const created = await create()
    assert.deepEqual(created, {
      account: 'do',
      name: NAME,
      region: 'nyc3',
      size: FAKE_SIZES[0],
      createdAt: clock,
      databaseId: created.databaseId,
      version: '2',
      state: 'creating',
    })
    const body = api.requests.find((request) => request.method === 'POST')!.body
    assert.deepEqual(body, {
      name: NAME,
      engine: 'opensearch',
      version: '2',
      region: 'nyc3',
      size: FAKE_SIZES[0],
      num_nodes: 1,
      tags: ['mason', 'mason-logs'],
    })
    assert.deepEqual(provisioned(), created)
    assert.equal(touched, 1)
    assert.equal(shipping.status().provisioned?.state, 'creating')
    // The first read at once; still creating: then every 30 s.
    assert.deepEqual(timers.delays, [0])
    assert.equal(await poll(), 1)
    assert.equal(provisioned().state, 'creating')
    assert.deepEqual(timers.delays, [0, POLL_MS])
    clock += POLL_MS
    assert.equal(await poll(), 1)
    assert.equal(provisioned().state, 'creating')
    assert.deepEqual(timers.delays, [0, POLL_MS, POLL_MS])
    clock += POLL_MS
    assert.equal(await poll(), 1)
    const online = provisioned()
    assert.equal(online.state, 'online', JSON.stringify(online))
    assert.equal(online.trustedAddress, '203.0.113.7')
    assert.equal(online.url, cluster.url)
    assert.deepEqual(api.firewalls.get(created.databaseId), [
      { type: 'ip_addr', value: '203.0.113.7' },
    ])
    const stored = value()
    assert.equal(stored.store, 'opensearch')
    assert.equal(stored.url, cluster.url)
    assert.equal(stored.username, cluster.username)
    assert.equal(stored.password, cluster.password)
    assert.equal(stored.caCertificate, cluster.ca.trim())
    // The CA is read only after the system's roots failed.
    const id = created.databaseId
    assert.deepEqual(requests().slice(-4), [
      `GET /v2/databases/${id}`,
      'GET /ip',
      `PUT /v2/databases/${id}/firewall`,
      `GET /v2/databases/${id}/ca`,
    ])
    assert.deepEqual(audits(), [
      'test admin settings.set logShipping',
      'test admin settings.set logShipping',
      'local operator settings.set logShipping',
    ])
    assert.equal(touched, 2)
    // Connecting starts the switch.
    await shipping.idle()
    assert.equal(shipping.status().switch?.phase, 'done')
    assert.equal(shipping.status().systemSource, 'opensearch')
    assert.equal(timers.pending.size, 0)
    // A second create, and Delete cluster while connected to it, are refused.
    await assert.rejects(create(), refused(409, /already provisioned/))
    await assert.rejects(
      shipping.provisioner.delete(admin, { confirm: NAME }),
      refused(409, /Disconnect first/),
    )
    for (const line of logs) assert(!line.includes(cluster.password), line)
  })

  it('a cluster whose certificate the system trusts is connected without its CA; one that fails TLS with no CA ends failed', async () => {
    // The test CA among the system's roots stands in for a public CA.
    const roots = getCACertificates('default')
    setDefaultCACertificates([...roots, cluster.ca])
    try {
      const created = await create()
      clock += 60_000
      await poll()
      assert.equal(provisioned().state, 'online', provisioned().error)
      assert.equal(value().caCertificate, undefined)
      assert(!requests().includes(`GET /v2/databases/${created.databaseId}/ca`))
      await shipping.idle()
      await settings.set(admin, 'logShipping', { store: 'local' })
      await shipping.idle()
      await shipping.provisioner.delete(admin, { confirm: NAME })
    } finally {
      setDefaultCACertificates(roots)
    }
    // TLS fails and DigitalOcean has no CA for it.
    await api.close()
    api = new FakeDoDatabases({
      connection: cluster.url,
      password: cluster.password,
      user: cluster.username,
      now: (): number => clock,
    })
    await api.start()
    await endpoints()
    await create()
    await poll()
    const failed = provisioned()
    assert.equal(failed.state, 'failed')
    assert.match(failed.error!, /certificate/)
    assert.equal(value().store, 'local')
  })

  it('errors: the quota 422, another 422 and a 401 end failed with DigitalOcean’s message; a create after a failure is allowed', async () => {
    api.failCreate = 422
    await assert.rejects(
      create(),
      refused(
        400,
        /^DigitalOcean POST \/databases: 422 You have reached the database cluster limit for your account$/,
        'quota',
      ),
    )
    assert.equal(provisioned().state, 'failed')
    assert.equal(
      provisioned().error,
      'DigitalOcean POST /databases: 422 You have reached the database cluster limit for your account',
    )
    assert.equal(provisioned().databaseId, '')
    api.failCreate = 401
    await assert.rejects(
      create(),
      refused(
        400,
        /^DigitalOcean POST \/databases: 401 Unable to authenticate you$/,
        'auth',
      ),
    )
    assert.equal(provisioned().state, 'failed')
    api.failCreate = undefined
    await assert.rejects(
      shipping.provisioner.start(admin, {
        account: 'do',
        region: 'mars1',
        size: FAKE_SIZES[0],
      }),
      refused(400, /422 invalid region or size: mars1/, 'other'),
    )
    // A version older than 2, a missing field and a NoMac account are refused before any call.
    const before = api.requests.length
    for (const [body, message] of [
      [
        { account: 'do', region: 'nyc3', size: 's', version: '1' },
        /2 or later/,
      ],
      [{ account: 'do', size: 's' }, /region is required/],
      [{ account: 'mac', region: 'nyc3', size: 's' }, /not a DigitalOcean/],
    ] as const)
      await assert.rejects(
        shipping.provisioner.start(admin, body),
        refused(400, message),
      )
    // An account whose key no administrator entered: no cluster is made in it.
    await assert.rejects(
      shipping.provisioner.start(admin, {
        account: 'do-manager',
        region: 'nyc3',
        size: FAKE_SIZES[0],
      }),
      refused(409, NOT_VOUCHED),
    )
    assert.equal(api.requests.length, before)
    // After a failure: allowed, with the version given.
    const created = await shipping.provisioner.start(admin, {
      account: 'do',
      region: 'nyc3',
      size: FAKE_SIZES[1],
      version: '2',
    })
    assert.equal(created.provisioned.state, 'creating')
    assert.equal(provisioned().error, undefined)
    await assert.rejects(
      shipping.provisioner.start(actor('manager'), {}),
      Forbidden,
    )
  })

  it('the wait: a 5xx is tried again, 45 minutes without online ends failed, a 401 ends failed', async () => {
    api.onlineAfterMs = 10 * WAIT_LIMIT_MS
    await create()
    api.failNext = [503]
    clock += POLL_MS
    await poll()
    assert.equal(provisioned().state, 'creating')
    assert(
      logs.some((line) => /503/.test(line)),
      logs.join('\n'),
    )
    clock += WAIT_LIMIT_MS
    await poll()
    assert.equal(provisioned().state, 'failed')
    assert.match(
      provisioned().error!,
      /^mason-logs-abcdef12 is still not online after 45 minutes; the cluster is left in your DigitalOcean account$/,
    )
    assert.equal(timers.pending.size, 0)
    // The failed cluster is still in the account: Create waits for its Delete.
    const left = provisioned().databaseId
    assert.notEqual(left, '')
    await assert.rejects(
      create(),
      refused(
        409,
        /^mason-logs-abcdef12 is still in your DigitalOcean account: delete it first$/,
      ),
    )
    assert.equal(provisioned().databaseId, left)
    await shipping.provisioner.delete(admin, { confirm: NAME })
    assert(requests().includes(`DELETE /v2/databases/${left}`))
    await create()
    api.failNext = [401]
    await poll()
    assert.equal(provisioned().state, 'failed')
    assert.match(provisioned().error!, /401 Unable to authenticate you/)
    assert.deepEqual(
      audits().filter((line) => line.startsWith('local operator')),
      [
        'local operator settings.set logShipping',
        'local operator settings.set logShipping',
      ],
    )
  })

  it('an online cluster that cannot be connected yet is tried again at the next poll, until the wait limit', async () => {
    let refuseOnline = 0
    shipping = await open({
      save: async (who, input): Promise<unknown> => {
        const given = (input as { provisioned?: { state?: string } })
          .provisioned
        if (given?.state === 'online' && refuseOnline > 0) {
          refuseOnline--
          throw new Error('the disk is full')
        }
        return await settings.set(who, 'logShipping', input)
      },
    })
    await endpoints()
    await create()
    clock += 60_000
    // The public address fails: the cluster stays creating.
    api.publicAddress = 'not an address'
    await poll()
    assert.equal(provisioned().state, 'creating', provisioned().error)
    assert.equal(timers.pending.size, 1)
    assert(
      logs.some((line) =>
        /^Connecting mason-logs-abcdef12: .*not an IPv4 address; trying again$/.test(
          line,
        ),
      ),
      logs.join('\n'),
    )
    // The save fails once: tried again.
    api.publicAddress = '203.0.113.7'
    refuseOnline = 1
    clock += POLL_MS
    await poll()
    assert.equal(provisioned().state, 'creating', provisioned().error)
    assert.equal(value().store, 'local')
    clock += POLL_MS
    await poll()
    assert.equal(provisioned().state, 'online', provisioned().error)
    assert.equal(value().store, 'opensearch')
    await shipping.idle()
    // Still not connected at the wait limit: failed, with the last reason.
    await settings.set(admin, 'logShipping', { store: 'local' })
    await shipping.idle()
    await shipping.provisioner.delete(admin, { confirm: NAME })
    await create()
    clock += WAIT_LIMIT_MS
    api.publicAddress = 'not an address'
    await poll()
    assert.equal(provisioned().state, 'failed')
    assert.match(
      provisioned().error!,
      /^mason-logs-abcdef12 is online but could not be connected after 45 minutes: .*not an IPv4 address; the cluster is left in your DigitalOcean account$/,
    )
    assert.equal(timers.pending.size, 0)
  })

  it('a created cluster whose record cannot be saved is deleted again', async () => {
    shipping = await open({
      save: async (who, input): Promise<unknown> => {
        const given = (input as { provisioned?: { state?: string } })
          .provisioned
        if (given?.state === 'creating') throw new Error('the disk is full')
        return await settings.set(who, 'logShipping', input)
      },
    })
    await endpoints()
    await assert.rejects(create(), /the disk is full/)
    assert(api.requests.some((r) => r.method === 'POST'))
    assert.equal(
      requests().filter((line) => line.startsWith('DELETE /v2/databases/'))
        .length,
      1,
    )
    assert(
      logs.some((line) => /deleting it$/.test(line)),
      logs.join('\n'),
    )
    assert.equal(value().provisioned, undefined)
  })

  it('a cluster connected by hand while the create is made: the create is not recorded and its cluster is deleted again', async () => {
    const createDatabase = Object.getOwnPropertyDescriptor(
      DigitalOcean.prototype,
      'createDatabase',
    )!
    DigitalOcean.prototype.createDatabase = async function (
      this: DigitalOcean,
      ...args: Parameters<DigitalOcean['createDatabase']>
    ): ReturnType<DigitalOcean['createDatabase']> {
      const database = await (
        createDatabase.value as DigitalOcean['createDatabase']
      ).apply(this, args)
      await settings.set(admin, 'logShipping', {
        store: 'opensearch',
        url: cluster.url,
        username: cluster.username,
        password: cluster.password,
        caCertificate: cluster.ca,
      })
      return database
    }
    try {
      await assert.rejects(
        create(),
        /Disconnect first: the logs are kept in OpenSearch/,
      )
    } finally {
      Object.defineProperty(
        DigitalOcean.prototype,
        'createDatabase',
        createDatabase,
      )
    }
    assert.equal(
      requests().filter((line) => line.startsWith('DELETE /v2/databases/'))
        .length,
      1,
    )
    assert.equal(api.databases.size, 0)
    assert.equal(value().provisioned, undefined)
    assert.equal(value().store, 'opensearch')
    assert.equal(value().url, new URL(cluster.url).origin)
    assert.equal(timers.pending.size, 0)
  })

  it('a key replaced while the cluster is made: the cluster is deleted again and not recorded; replaced while waiting: the wait fails and Delete is refused', async () => {
    const createDatabase = Object.getOwnPropertyDescriptor(
      DigitalOcean.prototype,
      'createDatabase',
    )!
    DigitalOcean.prototype.createDatabase = async function (
      this: DigitalOcean,
      ...args: Parameters<DigitalOcean['createDatabase']>
    ): ReturnType<DigitalOcean['createDatabase']> {
      const database = await (
        createDatabase.value as DigitalOcean['createDatabase']
      ).apply(this, args)
      // A manager replaces the key meanwhile.
      accounts.do = { provider: 'digitalocean', key: 'managers-own-token' }
      return database
    }
    try {
      await assert.rejects(
        create(),
        refused(409, /must re-enter the key of account do before/),
      )
    } finally {
      Object.defineProperty(
        DigitalOcean.prototype,
        'createDatabase',
        createDatabase,
      )
    }
    const deleted = api.requests.filter(
      (request) => request.method === 'DELETE',
    )
    assert.equal(deleted.length, 1)
    // Deleted with the key it was made with.
    assert.equal(deleted[0]!.authorization, 'Bearer do-token-secret')
    assert.equal(api.databases.size, 0)
    assert.equal(value().provisioned, undefined)
    assert.equal(timers.pending.size, 0)
    assert(
      logs.some((line) =>
        /^The new cluster mason-logs-abcdef12 was not recorded \(An administrator must re-enter .*\): deleting it$/.test(
          line,
        ),
      ),
      logs.join('\n'),
    )
    // The same key re-entered by an administrator, then replaced while waiting.
    accounts.do = vouched
    const created = await create()
    accounts.do = { provider: 'digitalocean', key: 'managers-own-token' }
    const reads = api.requests.length
    // Delete is refused, and the wait goes on.
    await assert.rejects(
      shipping.provisioner.delete(admin, { confirm: NAME }),
      refused(409, /must re-enter the key of account do before/),
    )
    assert.equal(timers.pending.size, 1)
    assert.equal(provisioned().state, 'creating')
    clock += 60_000
    await poll()
    assert.equal(api.requests.length, reads)
    assert.equal(provisioned().state, 'failed')
    assert.match(
      provisioned().error!,
      /^An administrator must re-enter the key of account do before/,
    )
    assert.equal(provisioned().databaseId, created.databaseId)
    // Re-entered: Delete removes it.
    accounts.do = vouched
    await shipping.provisioner.delete(admin, { confirm: NAME })
    assert(requests().includes(`DELETE /v2/databases/${created.databaseId}`))
    assert.equal(value().provisioned, undefined)
  })

  it('a restart while creating resumes the wait at once', async () => {
    const created = await create()
    await shipping.stop()
    assert.equal(timers.pending.size, 0)
    timers = new FakeTimers()
    shipping = await open()
    assert.deepEqual(timers.delays, [0])
    await poll()
    assert.equal(provisioned().state, 'creating')
    assert.equal(
      requests().filter(
        (line) => line === `GET /v2/databases/${created.databaseId}`,
      ).length,
      1,
    )
    clock += 60_000
    await poll()
    assert.equal(provisioned().state, 'online')
  })

  it('the address: master start and the hourly tick update the firewall only when it changed; a non-IPv4 answer changes nothing', async () => {
    const created = await create()
    clock += 60_000
    await poll()
    assert.equal(provisioned().trustedAddress, '203.0.113.7')
    const firewalls = (): number =>
      requests().filter((line) => line.startsWith('PUT ')).length
    assert.equal(firewalls(), 1)
    await shipping.tick()
    assert.equal(firewalls(), 1)
    api.publicAddress = '203.0.113.8'
    await shipping.tick()
    assert.equal(firewalls(), 2)
    assert.deepEqual(api.firewalls.get(created.databaseId), [
      { type: 'ip_addr', value: '203.0.113.8' },
    ])
    assert.equal(provisioned().trustedAddress, '203.0.113.8')
    api.publicAddress = 'not an address'
    await shipping.tick()
    assert.equal(firewalls(), 2)
    assert.equal(provisioned().trustedAddress, '203.0.113.8')
    assert(logs.some((line) => /not an IPv4 address/.test(line)))
    // At master start.
    api.publicAddress = '203.0.113.9'
    await shipping.stop()
    shipping = await open()
    await shipping.provisioner.idle()
    assert.equal(firewalls(), 3)
    assert.equal(provisioned().trustedAddress, '203.0.113.9')
    // The tick does nothing for a cluster that is not online, or with none.
    await settings.set(admin, 'logShipping', { store: 'local' })
    await shipping.idle()
    await shipping.provisioner.delete(admin, { confirm: NAME })
    api.publicAddress = '203.0.113.10'
    await shipping.tick()
    assert.equal(firewalls(), 3)
  })

  it('endpoints are used only under --test-endpoints; publicAddressUrl must be an http(s) URL', async () => {
    await assert.rejects(
      settings.set(admin, 'logShipping', {
        endpoints: { publicAddressUrl: '203.0.113.7' },
      }),
      /endpoints.publicAddressUrl is an http\(s\) URL/,
    )
    const bases: string[] = []
    const fetched: string[] = []
    const plain = new Provisioner({
      setting: (): ProvisionSetting => ({
        store: 'local',
        endpoints: { digitalocean: api.api, publicAddressUrl: `${api.url}/ip` },
        provisioned: {
          account: 'do',
          databaseId: 'db-x',
          name: NAME,
          region: 'nyc3',
          size: FAKE_SIZES[0]!,
          version: '2',
          state: 'online',
          createdAt: clock,
          trustedAddress: '203.0.113.7',
        },
      }),
      save: async (): Promise<void> => undefined,
      account: (id): Account | undefined => accounts[id],
      masterId: (): string => 'abcdef1234',
      testEndpoints: false,
      log: (line): void => {
        logs.push(line)
      },
      provider: (token, base): DigitalOcean => {
        bases.push(base)
        // Never DigitalOcean's own API in a test.
        return new DigitalOcean(token, api.api)
      },
      fetch: (async (url: string) => {
        fetched.push(url)
        return new Response('203.0.113.7')
      }) as unknown as typeof fetch,
    })
    await plain.options(admin, 'do')
    await plain.tick()
    assert.deepEqual(bases, [DIGITALOCEAN_API])
    assert.deepEqual(fetched, [PUBLIC_ADDRESS_URL])
    await plain.stop()
    // A failed address read is logged.
    const failing = new Provisioner({
      setting: (): ProvisionSetting => ({
        store: 'local',
        provisioned: {
          account: 'do',
          databaseId: 'db-x',
          name: NAME,
          region: 'nyc3',
          size: FAKE_SIZES[0]!,
          version: '2',
          state: 'online',
          createdAt: clock,
        },
      }),
      save: async (): Promise<void> => undefined,
      account: (id): Account | undefined => accounts[id],
      masterId: (): string => 'abcdef1234',
      testEndpoints: false,
      log: (line): void => {
        logs.push(line)
      },
      fetch: (async () =>
        new Response('', { status: 500 })) as unknown as typeof fetch,
    })
    failing.resume()
    await failing.idle()
    assert(
      logs.some((line) => /answered 500/.test(line)),
      logs.join('\n'),
    )
    await failing.stop()
  })

  it('Delete cluster: the name confirms it; refused while connected; a creating cluster’s wait stops; the matching connection is cleared, a hand-entered one kept; audited', async () => {
    await assert.rejects(
      shipping.provisioner.delete(admin, { confirm: NAME }),
      refused(404, /No cluster was created/),
    )
    const created = await create()
    await assert.rejects(
      shipping.provisioner.delete(admin, { confirm: 'wrong' }),
      refused(400, /Type the cluster's name, mason-logs-abcdef12/),
    )
    await assert.rejects(
      shipping.provisioner.delete(actor('manager'), { confirm: NAME }),
      Forbidden,
    )
    assert.equal(timers.pending.size, 1)
    // While creating, with a connection entered by hand (store local): kept.
    await settings.set(admin, 'logShipping', {
      url: 'https://opensearch.example.test:9200',
      username: 'mason',
      password: 'hand-entered',
    })
    await shipping.provisioner.delete(admin, { confirm: NAME })
    assert.equal(timers.pending.size, 0)
    assert(requests().includes(`DELETE /v2/databases/${created.databaseId}`))
    assert.equal(api.databases.size, 0)
    assert.equal(value().provisioned, undefined)
    assert.equal(value().url, 'https://opensearch.example.test:9200')
    assert.equal(value().password, 'hand-entered')
    assert.equal(audits().at(-1), `test admin logs.cluster.delete ${NAME}`)
    // Online, connected, then disconnected: the connection fields are cleared.
    await create()
    clock += 60_000
    await poll()
    await shipping.idle()
    await settings.set(admin, 'logShipping', { store: 'local' })
    await shipping.idle()
    await shipping.provisioner.delete(admin, { confirm: NAME })
    const cleared = value()
    for (const field of [
      'provisioned',
      'url',
      'username',
      'password',
      'caCertificate',
    ])
      assert.equal(cleared[field], undefined, field)
    assert.equal(cleared.store, 'local')
    // A failed create made no cluster: nothing to delete on DigitalOcean.
    api.failCreate = 422
    await assert.rejects(create())
    const deletes = requests().filter((line) => line.startsWith('DELETE'))
    await shipping.provisioner.delete(admin, { confirm: NAME })
    assert.deepEqual(
      requests().filter((line) => line.startsWith('DELETE')),
      deletes,
    )
    assert.equal(value().provisioned, undefined)
    // A delete after a delete: none left.
    await assert.rejects(
      shipping.provisioner.delete(admin, { confirm: NAME }),
      refused(404, /No cluster/),
    )
    // Allowed again after the delete.
    api.failCreate = undefined
    assert.equal((await create()).state, 'creating')
  })
})
