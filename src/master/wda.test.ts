import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { afterEach, describe, it } from 'mocha'
import { appleArea, AppleService } from '../apple/service.js'
import { LinkError, type Link } from '../link/link.js'
import type {
  DiscoveredDevice,
  TestDevicesConfig,
  WdaBuildRequest,
  WdaStatus,
} from '../shared/api/testDevices.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  FakeAppleConnect,
  fakeConnectKey,
  fakeSigningCertificate,
} from '../test/fakeAppleConnect.js'
import { fakeEngineBinary, setFakeAdminListing } from '../test/fakeEngine.js'
import { MasterDatabase } from './database.js'
import type { Jobs } from './jobs.js'
import { MasterKeys } from './keys.js'
import { IPHONE_GONE_MS, NodeDevices, PUSH_DEBOUNCE_MS } from './nodeDevices.js'
import type { NodeRecord, NodeRegistry } from './nodes.js'
import type { Projects } from './projects.js'
import { Provisioning } from './provisioning.js'
import { localOperator, type Actor } from './roles.js'
import { Settings, type SettingValue } from './settings.js'
import { testDevicesArea, testSecretsArea } from './testDevicesSettings.js'
import { wdaBundleId, WdaSigning } from './wda.js'

const TEAM = 'ABCDE12345'
const TEAM2 = 'FGHIJ67890'
const UDID = '00008110-000A1B2C3D4E5F01'
const UDID2 = '00008110-000A1B2C3D4E5F02'
const OWN = 'mldsa65:master'
const manager: Actor = { role: 'manager', label: 'key:wda-manager' }
const admin: Actor = { role: 'admin', label: 'wda-test' }
const DAY = 86_400_000

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

async function until<T>(
  check: () => T | undefined | false,
  ms = 20_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const sleep = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

const iphone = (
  id: string,
  osVersion = '18.6',
  extra: Partial<DiscoveredDevice> = {},
): DiscoveredDevice => ({
  id,
  name: 'iPhone 13 Pro',
  platform: 'ios',
  kind: 'device',
  model: 'iPhone14,2',
  osVersion,
  state: 'available',
  ...extra,
})

/** A link that answers with a handler and records every request in order. */
class FakeLink {
  closed = false
  readonly requests: Array<{ method: string; params: unknown }> = []
  constructor(
    readonly peer: { fingerprint: string; version: string },
    public answer: (method: string, params: unknown) => unknown,
  ) {}
  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    return await Promise.resolve(this.answer(method, params))
  }
  event(): void {}
  builds(): WdaBuildRequest[] {
    return this.requests
      .filter((request) => request.method === 'testDevices.wdaBuild')
      .map((request) => request.params as WdaBuildRequest)
  }
}

class FakeRegistry extends EventEmitter {
  readonly nodes = new Map<string, NodeRecord>()
  readonly links = new Map<string, FakeLink>()
  get(fingerprint: string): NodeRecord | undefined {
    return this.nodes.get(fingerprint)
  }
  link(fingerprint: string): Link | undefined {
    return this.links.get(fingerprint) as unknown as Link | undefined
  }
}

interface Unit {
  apple: FakeAppleConnect
  database: MasterDatabase
  settings: Settings
  service: AppleService
  devices: NodeDevices
  wda: WdaSigning
  registry: FakeRegistry
  logs: string[]
  clock: { now: number }
  macOS: Map<string, boolean>
  connect(fingerprint: string): Promise<FakeLink>
  share(fingerprint: string, ...found: DiscoveredDevice[]): void
  appleCalls(method: string, prefix: string): number
}

const units: Unit[] = []
afterEach(async () => {
  for (const u of units.splice(0)) {
    u.devices.stop()
    u.wda.stop()
    await u.apple.close()
  }
})

async function unit(
  options: {
    teams?: number
    buildTimeoutMs?: number
    renewMs?: number
    started?: (request: WdaBuildRequest) => unknown
  } = {},
): Promise<Unit> {
  const key = fakeConnectKey()
  const apple = new FakeAppleConnect(key, TEAM)
  await apple.start()
  const clock = { now: Date.now() }
  const database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  const settings = new Settings(database)
  settings.register('apple', appleArea(true))
  const holder: { devices?: NodeDevices; wda?: WdaSigning } = {}
  settings.register(
    'testDevices',
    testDevicesArea({
      teams: () => service.teams(),
      changed: (): void => holder.devices?.pushAll(),
    }),
  )
  settings.register(
    'testSecrets',
    testSecretsArea({
      usedBy: (name): string | undefined => holder.devices?.usedBy(name),
    }),
  )
  const service = new AppleService(database, {
    setting: (): SettingValue | undefined => settings.value('apple'),
    testEndpoints: true,
    sleep: async (): Promise<void> => {},
    scratch: root('wda-apple-'),
  })
  const teams: Record<string, unknown> = { [TEAM]: key }
  if ((options.teams ?? 1) > 1) {
    const second = fakeConnectKey()
    apple.teamKeys.push({ team: TEAM2, key: second })
    teams[TEAM2] = second
  }
  await settings.set(admin, 'apple', { teams, endpoints: apple.endpoints })
  const provisioning = new Provisioning({
    master: database,
    apple: service,
    projects: {} as Projects,
    jobs: {} as Jobs,
    scheduler: { deviceRegistered: (): never[] => [], poke: (): void => {} },
  })
  const registry = new FakeRegistry()
  const logs: string[] = []
  const macOS = new Map<string, boolean>()
  const devices = new NodeDevices({
    master: database,
    registry: registry as unknown as NodeRegistry,
    settings,
    fingerprint: OWN,
    own: (): { name: string } => ({ name: 'main' }),
    wda: (fingerprint): { teamId: string; bundleId: string } | undefined =>
      holder.wda!.pushed(fingerprint),
    wdaStatus: (fingerprint): WdaStatus | undefined =>
      holder.wda!.status(fingerprint),
    pushed: (fingerprint): void => {
      void holder.wda!.check(fingerprint)
    },
    log: (line): void => {
      logs.push(line)
    },
  })
  const wda = new WdaSigning({
    master: database,
    apple: service,
    provisioning,
    setting: (): { appleTeam?: string } =>
      (settings.value('testDevices') ?? {}) as { appleTeam?: string },
    iphones: (fingerprint): DiscoveredDevice[] =>
      devices.sharedIphones(fingerprint),
    fingerprint: OWN,
    link: (fingerprint): Link | undefined => registry.link(fingerprint),
    local: (): ((request: WdaBuildRequest) => Promise<unknown>) | undefined =>
      devices.localWdaBuild(),
    macOS: (fingerprint): boolean | undefined => macOS.get(fingerprint),
    node: (fingerprint): { name: string; version: string } => ({
      name: registry.get(fingerprint)?.name ?? 'main',
      version: '2.0.0',
    }),
    log: (line): void => {
      logs.push(line)
    },
    ...(options.buildTimeoutMs == null
      ? {}
      : { buildTimeoutMs: options.buildTimeoutMs }),
    ...(options.renewMs == null ? {} : { renewMs: options.renewMs }),
  })
  holder.devices = devices
  holder.wda = wda
  devices.listen()
  registry.on('disconnected', (fingerprint: string) => {
    wda.linkDown(fingerprint)
  })
  const u: Unit = {
    apple,
    database,
    settings,
    service,
    devices,
    wda,
    registry,
    logs,
    clock,
    macOS,
    async connect(fingerprint) {
      registry.nodes.set(fingerprint, {
        id: registry.nodes.size + 1,
        fingerprint,
        role: 'worker',
        host: '192.0.2.1',
        port: 9310,
        name: fingerprint.split(':')[1]!,
        type: '',
        labels: [],
        slots: 1,
        workspaceRoots: [],
        version: '2.0.0',
        addedAt: 1,
        connected: true,
        meshName: fingerprint.split(':')[1]!,
        meshPort: null,
      })
      const link = new FakeLink(
        { fingerprint, version: '2.0.0' },
        (method, params): unknown =>
          method === 'testDevices.config'
            ? {
                revision: (params as TestDevicesConfig).revision,
                appliedAt: 1,
              }
            : method === 'testDevices.seed'
              ? { seed: null }
              : method === 'testDevices.wdaBuild'
                ? (options.started?.(params as WdaBuildRequest) ?? {
                    buildId: (params as WdaBuildRequest).buildId,
                    started: true,
                  })
                : { ended: [] },
      )
      registry.links.set(fingerprint, link)
      await devices.linkUp(fingerprint, link as unknown as Link)
      return link
    },
    share(fingerprint, ...found) {
      devices.discovered(fingerprint, { devices: found })
      for (const device of found)
        devices.put(manager, fingerprint, device.id, {})
    },
    appleCalls(method, prefix) {
      return apple.calls.filter(
        (call) => call.method === method && call.path.startsWith(prefix),
      ).length
    },
  }
  units.push(u)
  return u
}

describe('WebDriverAgent signed with the master’s Apple team', function () {
  this.timeout(120_000)

  it('registers a shared iPhone’s UDID once (already registered: no call); an Android device starts nothing', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', {
      id: 'pixel-1',
      platform: 'android',
      kind: 'device',
      osVersion: '15',
    })
    await sleep(PUSH_DEBOUNCE_MS * 3)
    assert.equal(
      u.apple.calls.length,
      0,
      'an Android device asks Apple nothing',
    )
    assert.equal(link.builds().length, 0)
    assert.equal(u.devices.view('mldsa65:w').wda, undefined)
    assert.equal(u.wda.pushed('mldsa65:w'), undefined)
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    assert.equal(u.appleCalls('POST', '/v1/devices'), 1)
    assert(u.logs.some((line) => line.includes(`registered ${UDID}`)))
    // A fresh signing (another master, the same team) finds it registered.
    const again = await unit()
    again.apple.devices.push(...u.apple.devices)
    again.macOS.set('mldsa65:w', true)
    const second = await again.connect('mldsa65:w')
    again.share('mldsa65:w', iphone(UDID))
    await until(() => second.builds().length === 1, 20_000, 'a build')
    assert.equal(again.appleCalls('POST', '/v1/devices'), 0)
    assert(
      again.logs.some((line) =>
        line.includes(
          `${UDID} is already registered with team ${TEAM}; skipped`,
        ),
      ),
    )
    // The push named the team before the build was asked for.
    const order = second.requests.map((request) => request.method)
    const named = second.requests.findIndex(
      (request) =>
        request.method === 'testDevices.config' &&
        (request.params as TestDevicesConfig).engine.wda?.teamId === TEAM,
    )
    assert(named >= 0 && named < order.indexOf('testDevices.wdaBuild'))
  })

  it('reuses a current development certificate with its key, and creates one when there is none', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const made = await u.service.certificates.create(TEAM, 'development')
    const before = u.appleCalls('POST', '/v1/certificates')
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    const [request] = await until(
      () => (link.builds().length === 1 ? link.builds() : undefined),
      20_000,
      'a build',
    )
    assert.equal(u.appleCalls('POST', '/v1/certificates'), before)
    assert.equal(request!.sha1, made.sha1)
    assert.match(request!.privateKey, /BEGIN PRIVATE KEY/)
    assert.match(request!.certificate, /BEGIN CERTIFICATE/)
    // None: one is created, with a key generated on the master.
    const fresh = await unit()
    fresh.macOS.set('mldsa65:w', true)
    const other = await fresh.connect('mldsa65:w')
    fresh.share('mldsa65:w', iphone(UDID))
    await until(() => other.builds().length === 1, 20_000, 'a build')
    assert.equal(fresh.appleCalls('POST', '/v1/certificates'), 1)
    assert.equal(
      fresh.service.certificates.current(TEAM, 'development')?.sha1,
      other.builds()[0]!.sha1,
    )
    assert(
      fresh.logs.some((line) =>
        /created the development certificate/.test(line),
      ),
    )
  })

  it('makes the <bundleId>.xctrunner profile after a fresh device list; a new iPhone gives a new profile; one expiring within 14 days is renewed at the six-hourly check', async () => {
    const u = await unit({ renewMs: 60 * 60 * 1000 })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const bundleId = `${TEAM.toLowerCase()}.mason.wda`
    const first = link.builds()[0]!
    assert.equal(first.bundleId, bundleId)
    assert.equal(first.teamId, TEAM)
    assert.equal(first.profile.bundleId, `${bundleId}.xctrunner`)
    assert.match(first.profileDigest, /^[0-9a-f]{64}$/)
    // The device list was asked for fresh, before the profile was made.
    const calls = u.apple.calls.map((call) => `${call.method} ${call.path}`)
    const list = calls.findIndex(
      (call) =>
        call.startsWith('GET /v1/devices?filter%5Bstatus%5D=ENABLED') ||
        call.startsWith('GET /v1/devices?filter[status]=ENABLED'),
    )
    assert(
      list >= 0 && list < calls.indexOf('POST /v1/profiles'),
      calls.join('\n'),
    )
    const created = u.apple.calls.find(
      (call) => call.method === 'POST' && call.path === '/v1/bundleIds',
    )
    assert.equal(
      created?.body?.data.attributes.identifier,
      `${bundleId}.xctrunner`,
    )
    const status = u.devices.view('mldsa65:w').wda!
    assert.equal(status.state, 'building')
    assert.equal(status.team, TEAM)
    assert(status.profileExpires! > u.clock.now + 300 * DAY)
    // The same iPhones again: nothing new is asked of Apple or the node.
    const posts = u.appleCalls('POST', '/v1/profiles')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 1)
    assert.equal(u.appleCalls('POST', '/v1/profiles'), posts)
    // A second iPhone: registered, a new profile with both, and a new
    // build once the running one ends (the node runs one at a time).
    u.share('mldsa65:w', iphone(UDID2, '17.5'))
    await until(
      () => u.appleCalls('POST', '/v1/profiles') === posts + 1 || undefined,
      20_000,
      'the new profile',
    )
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 1)
    u.wda.built('mldsa65:w', {
      buildId: first.buildId,
      builds: [{ osVersion: '18.6', digest: 'a'.repeat(64) }],
      at: 1,
    })
    await until(() => link.builds().length === 2, 20_000, 'a second build')
    assert.equal(u.appleCalls('POST', '/v1/devices'), 2)
    assert.equal(u.appleCalls('POST', '/v1/profiles'), posts + 1)
    assert.notEqual(link.builds()[1]!.profile.uuid, first.profile.uuid)
    // The six-hourly check: nothing changed, nothing built.
    u.wda.built('mldsa65:w', {
      buildId: link.builds()[1]!.buildId,
      builds: [
        { osVersion: '17.5', digest: 'a'.repeat(64) },
        { osVersion: '18.6', digest: 'b'.repeat(64) },
      ],
      at: 1,
    })
    u.wda.renew()
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    // Within 14 days of expiry: the next check renews it, and builds again.
    u.clock.now += 355 * DAY
    u.wda.renew()
    await until(() => link.builds().length === 3, 20_000, 'a renewal build')
    assert.equal(u.appleCalls('POST', '/v1/profiles'), posts + 2)
    // The renewal runs on its own every six hours.
    const timed = await unit({ renewMs: 50 })
    timed.macOS.set('mldsa65:w', true)
    const timedLink = await timed.connect('mldsa65:w')
    timed.share('mldsa65:w', iphone(UDID))
    await until(() => timedLink.builds().length === 1, 20_000, 'a build')
    timed.wda.built('mldsa65:w', {
      buildId: timedLink.builds()[0]!.buildId,
      builds: [{ osVersion: '18.6', digest: 'a'.repeat(64) }],
      at: 1,
    })
    timed.wda.start()
    timed.clock.now += 355 * DAY
    await until(
      () => timedLink.builds().length === 2,
      20_000,
      'a timed renewal',
    )
  })

  it('notices a certificate revoked or a profile deleted at Apple, and makes a new one at the next check', async () => {
    const u = await unit({ renewMs: 60 * 60 * 1000 })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const first = link.builds()[0]!
    const certificates = u.appleCalls('POST', '/v1/certificates')
    const profiles = u.appleCalls('POST', '/v1/profiles')
    u.wda.built('mldsa65:w', {
      buildId: first.buildId,
      builds: [{ osVersion: '18.6', digest: 'a'.repeat(64) }],
      at: 1,
    })
    // The profile deleted at Apple: a new profile, the same certificate.
    u.apple.profiles.clear()
    u.wda.renew()
    await until(() => link.builds().length === 2, 20_000, 'a second build')
    const second = link.builds()[1]!
    assert.equal(u.appleCalls('POST', '/v1/profiles'), profiles + 1)
    assert.equal(u.appleCalls('POST', '/v1/certificates'), certificates)
    assert.equal(second.sha1, first.sha1)
    assert.notEqual(second.profile.uuid, first.profile.uuid)
    assert(
      u.logs.some((line) => /is no longer valid at Apple/.test(line)),
      u.logs.join('\n'),
    )
    // Unchanged at Apple: the renewal builds nothing.
    u.wda.built('mldsa65:w', {
      buildId: second.buildId,
      builds: [{ osVersion: '18.6', digest: 'a'.repeat(64) }],
      at: 1,
    })
    u.wda.renew()
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    // A stage's distribution certificate that Apple still lists stays usable
    // through the check's sync.
    const distribution = await u.service.certificates.create(
      TEAM,
      'distribution',
    )
    u.wda.renew()
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    assert.equal(
      u.service.certificates.current(TEAM, 'distribution')?.sha1,
      distribution.sha1,
    )
    // The certificate revoked at Apple: a new certificate, and a new profile with it.
    const beforeRevoke = u.appleCalls('POST', '/v1/certificates')
    u.apple.certificates.clear()
    u.wda.renew()
    await until(() => link.builds().length === 3, 20_000, 'a third build')
    const third = link.builds()[2]!
    assert.equal(u.appleCalls('POST', '/v1/certificates'), beforeRevoke + 1)
    assert.notEqual(third.sha1, first.sha1)
    assert.notEqual(third.profile.uuid, second.profile.uuid)
    assert.equal(
      u.service.certificates.current(TEAM, 'development')?.sha1,
      third.sha1,
    )
  })

  it('is needsTeam with several teams and no choice, and builds with the team chosen under its own bundle id, a stored prefix ignored; the only team is the default', async () => {
    const u = await unit({ teams: 2 })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await sleep(PUSH_DEBOUNCE_MS * 3)
    assert.deepEqual(u.devices.view('mldsa65:w').wda, {
      builds: [],
      state: 'needsTeam',
      error: 'Choose a team for test devices',
    })
    assert.equal(link.builds().length, 0)
    assert.equal(u.wda.pushed('mldsa65:w'), undefined)
    // A prefix stored before the setting was dropped changes nothing.
    u.database.db
      .prepare(
        'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value',
      )
      .run(
        'testDevices',
        JSON.stringify({
          appleTeam: TEAM2,
          wdaBundlePrefix: 'com.example.lab',
        }),
        1,
        'test',
      )
    u.devices.pushAll()
    void u.wda.check('mldsa65:w')
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const bundleId = `${TEAM2.toLowerCase()}.mason.wda`
    assert.equal(link.builds()[0]!.teamId, TEAM2)
    assert.equal(link.builds()[0]!.bundleId, bundleId)
    assert.equal(link.builds()[0]!.profile.bundleId, `${bundleId}.xctrunner`)
    assert.deepEqual(u.wda.pushed('mldsa65:w'), { teamId: TEAM2, bundleId })
    assert.equal(wdaBundleId(TEAM), `${TEAM.toLowerCase()}.mason.wda`)
    // The chosen team's key removed: the only team left signs instead.
    const apple = u.settings.value('apple') as {
      teams: Record<string, unknown>
    }
    await u.settings.set(admin, 'apple', {
      ...apple,
      teams: Object.fromEntries(
        Object.entries(apple.teams).filter(([team]) => team !== TEAM2),
      ),
    })
    assert.equal(u.wda.team(), TEAM)
    // No team at all says where to add one.
    const none = await unit()
    await none.settings.set(admin, 'apple', { teams: {} })
    await none.connect('mldsa65:w')
    none.share('mldsa65:w', iphone(UDID))
    assert.match(none.wda.status('mldsa65:w')!.error!, /Settings → Apple/)
    await none.wda.check('mldsa65:w')
    assert.equal(none.apple.calls.length, 0)
  })

  it('asks only macOS nodes that share an iPhone to build; another is failed with the reason', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:linux', false)
    const linux = await u.connect('mldsa65:linux')
    u.share('mldsa65:linux', iphone(UDID))
    await until(
      () => u.devices.view('mldsa65:linux').wda?.state === 'failed',
      20_000,
      'failed',
    )
    assert.equal(linux.builds().length, 0)
    assert.match(
      u.devices.view('mldsa65:linux').wda!.error!,
      /builds on macOS only, and linux is not a Mac/,
    )
    // A node the master knows nothing of is asked; its own refusal is the status.
    const unknown = await unit({
      started: (request) => ({
        buildId: request.buildId,
        started: false,
        error: 'WebDriverAgent builds on macOS only, and host is not a Mac',
      }),
    })
    const host = await unknown.connect('mldsa65:host')
    unknown.share('mldsa65:host', iphone(UDID))
    await until(
      () => unknown.devices.view('mldsa65:host').wda?.state === 'failed',
      20_000,
      'refused',
    )
    assert.equal(host.builds().length, 1)
    assert.match(
      unknown.devices.view('mldsa65:host').wda!.error!,
      /host is not a Mac/,
    )
    // A failed build is tried again at the next push.
    unknown.devices.schedulePush('mldsa65:host')
    await until(() => host.builds().length === 2, 20_000, 'a retry')
  })

  it('follows the build asynchronously: started is building, wdaBuilt ready or failed, a timeout or a dropped link failed, an unknown buildId ignored', async () => {
    const u = await unit({ buildTimeoutMs: 300 })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const event = u.wda.methods().events['testDevices.wdaBuilt']!
    const id = link.builds()[0]!.buildId
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
    // Another build's end, or one from another link, changes nothing.
    event(
      { buildId: 'not-this-one', builds: [], at: 1 },
      link as unknown as Link,
    )
    event(
      { buildId: id, builds: [], at: 1 },
      new FakeLink(
        { fingerprint: 'mldsa65:w', version: '2' },
        () => ({}),
      ) as unknown as Link,
    )
    event('not an event', link as unknown as Link)
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
    event(
      {
        buildId: id,
        builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
        at: 2,
      },
      link as unknown as Link,
    )
    assert.deepEqual(u.devices.view('mldsa65:w').wda!.builds, [
      { osVersion: '18.6', digest: 'c'.repeat(64) },
    ])
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'ready')
    // A late duplicate is ignored too.
    event({ buildId: id, error: 'late', at: 3 }, link as unknown as Link)
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'ready')
    // An error with xcodebuild's lines.
    await u.wda.check('mldsa65:w', { force: true })
    const second = link.builds()[1]!.buildId
    event(
      {
        buildId: second,
        error: 'xcodebuild failed (exit 65):\nline one\nline two',
        at: 4,
      },
      link as unknown as Link,
    )
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'failed')
    assert.match(u.devices.view('mldsa65:w').wda!.error!, /line one\nline two/)
    // No wdaBuilt within the timeout.
    await u.wda.check('mldsa65:w', { force: true })
    await until(
      () =>
        u.devices.view('mldsa65:w').wda?.error ===
        'The build on w did not finish',
      5000,
      'the timeout',
    )
    // The link drops while it builds.
    await u.wda.check('mldsa65:w', { force: true })
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
    u.registry.emit('disconnected', 'mldsa65:w')
    assert.equal(
      u.devices.view('mldsa65:w').wda!.error,
      'The build on w did not finish',
    )
    u.wda.linkDown('mldsa65:w')
    // An older node, a closed link, an answer that is not one.
    link.answer = (method, params): unknown => {
      if (method === 'testDevices.wdaBuild')
        throw new LinkError(
          'Unknown method testDevices.wdaBuild',
          'not_allowed',
        )
      return { revision: (params as TestDevicesConfig).revision, appliedAt: 1 }
    }
    await u.wda.check('mldsa65:w', { force: true })
    assert.match(
      u.devices.view('mldsa65:w').wda!.error!,
      /runs Mason 2\.0\.0; WebDriverAgent builds after it is upgraded/,
    )
    link.answer = (): unknown => {
      throw new Error('the link closed')
    }
    await u.wda.check('mldsa65:w', { force: true })
    assert.match(
      u.devices.view('mldsa65:w').wda!.error!,
      /did not start: the link closed/,
    )
    u.registry.links.delete('mldsa65:w')
    await u.wda.check('mldsa65:w', { force: true })
    assert.match(u.devices.view('mldsa65:w').wda!.error!, /w is not connected/)
    // Apple failing is the status too, and retried later.
    u.registry.links.set('mldsa65:w', link)
    u.apple.unsignedAgreements.add(TEAM)
    await u.wda.check('mldsa65:w', { force: true })
    assert.match(
      u.devices.view('mldsa65:w').wda!.error!,
      /Signing WebDriverAgent with team ABCDE12345 failed: .*required agreement/,
    )
    u.apple.unsignedAgreements.delete(TEAM)
    // Unsharing the iPhone forgets it; a removed node too.
    u.devices.put(manager, 'mldsa65:w', UDID, {})
    await u.devices.remove(manager, 'mldsa65:w', UDID, false)
    await u.wda.check('mldsa65:w')
    assert.equal(u.devices.view('mldsa65:w').wda, undefined)
    u.wda.forget('mldsa65:w')
  })

  it('names the Xcode the build used from its end, and a build no Xcode could make is failed with which Xcode it needs', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const event = u.wda.methods().events['testDevices.wdaBuilt']!
    event(
      {
        buildId: link.builds()[0]!.buildId,
        builds: [{ osVersion: '26.6', digest: 'c'.repeat(64) }],
        xcode: 'Xcode 27.1',
        at: 1,
      },
      link as unknown as Link,
    )
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'ready')
    assert.equal(u.devices.view('mldsa65:w').wda!.xcode, 'Xcode 27.1')
    // Building again keeps the last Xcode until the end says otherwise.
    await u.wda.check('mldsa65:w', { force: true })
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
    // A failed build with an Xcode names it with the error.
    event(
      {
        buildId: link.builds()[1]!.buildId,
        error: 'xcodebuild failed (exit 70):\nno destination',
        xcode: 'Xcode 27.2 beta',
        at: 2,
      },
      link as unknown as Link,
    )
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'failed')
    assert.equal(u.devices.view('mldsa65:w').wda!.xcode, 'Xcode 27.2 beta')
    // No Xcode: failed with the node's sentence, and no Xcode named.
    await u.wda.check('mldsa65:w', { force: true })
    const needs =
      'No Xcode on w builds for iOS 99.0: install Xcode 99.0 or newer (Settings → Nodes)'
    event(
      { buildId: link.builds()[2]!.buildId, error: needs, at: 3 },
      link as unknown as Link,
    )
    const status = u.devices.view('mldsa65:w').wda!
    assert.equal(status.state, 'failed')
    assert.equal(status.error, needs)
    assert.equal(status.xcode, undefined)
    assert(!('xcode' in status))
  })

  it('U15 Apple’s 409 on the development certificate names the key’s current one and what to do, in the status and a notice until a certificate is held; with none found, Apple’s text follows', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    // Another master made the key's development certificate.
    const elsewhere = u.apple.addCertificate(
      fakeSigningCertificate(
        'Apple Development: Created via API (ELSEWHERE1)',
        TEAM,
        { uid: 'FAKEKEY123' },
      ).certificate,
    )
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(
      () => u.devices.view('mldsa65:w').wda?.state === 'failed',
      20_000,
      'the failed status',
    )
    const expires = elsewhere.attributes.expirationDate.slice(0, 10)
    const message = `App Store Connect allows one current development certificate per API key, and team ${TEAM}'s key FAKEKEY123 already has one: Apple Development: Created via API (ELSEWHERE1) (${elsewhere.id}), expires ${expires}. Import its .p12 into this master (Settings → Apple → Certificates, or POST /api/v2/apple/certificates), or revoke it at Apple if nothing uses it. Another Mason master that shares this team key may hold it.`
    assert.equal(u.devices.view('mldsa65:w').wda!.error, message)
    assert.equal(link.builds().length, 0)
    assert.deepEqual(
      u.service.notices().filter((notice) => notice.startsWith('App Store')),
      [message],
    )
    // Revoked at Apple: the next check makes one, and the notice goes.
    u.apple.certificates.clear()
    await u.wda.check('mldsa65:w', { force: true })
    await until(() => link.builds().length === 1, 20_000, 'a build')
    assert.deepEqual(
      u.service.notices().filter((notice) => notice.startsWith('App Store')),
      [],
    )
    // A 409 with no holder listed: Apple's own words after the instructions.
    u.apple.certificates.clear()
    u.database.db.prepare('UPDATE apple_certificates SET revoked=1').run()
    u.apple.refuseCertificates = 'A pending certificate request.'
    u.wda.built('mldsa65:w', {
      buildId: link.builds()[0]!.buildId,
      builds: [{ osVersion: '18.6', digest: 'a'.repeat(64) }],
      at: 1,
    })
    await u.wda.check('mldsa65:w', { force: true })
    const error = u.devices.view('mldsa65:w').wda!.error!
    assert.match(
      error,
      /^App Store Connect allows one current development certificate per API key, and team ABCDE12345's key FAKEKEY123 already has one\. Import its \.p12 .* may hold it\. Apple said: POST \/v1\/certificates: HTTP 409: .*A pending certificate request\.$/,
    )
    assert.deepEqual(
      u.service.notices().filter((notice) => notice.startsWith('App Store')),
      [error],
    )
  })

  it('U15 a change to the Apple teams’ keys or certificates checks a node failed on the 409 again, and drops the notice of a team WebDriverAgent no longer signs with', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    u.apple.addCertificate(
      fakeSigningCertificate(
        'Apple Development: Created via API (ELSEWHERE1)',
        TEAM,
        { uid: 'FAKEKEY123' },
      ).certificate,
    )
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(
      () => u.devices.view('mldsa65:w').wda?.state === 'failed',
      20_000,
      'the failed status',
    )
    const notices = (): string[] =>
      u.service.notices().filter((notice) => notice.startsWith('App Store'))
    assert.equal(notices().length, 1)
    // An earlier team's notice goes; nothing else changed, so the node
    // fails again with its own.
    u.service.wdaCertificate('ZZZZZ99999', 'App Store Connect: old team')
    u.wda.appleChanged()
    await until(
      () => notices().length === 1 || undefined,
      20_000,
      'the old team’s notice gone',
    )
    assert.doesNotMatch(notices()[0]!, /old team/)
    // The certificate is revoked at Apple (or its .p12 imported): the
    // next change builds, and the notice goes.
    u.apple.certificates.clear()
    u.wda.appleChanged()
    await until(() => link.builds().length === 1, 20_000, 'a build')
    assert.deepEqual(notices(), [])
  })

  it('U15 with no node left to check, a change to the Apple teams asks Apple whether the certificate still conflicts, and the notice goes once it does not', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    u.apple.addCertificate(
      fakeSigningCertificate(
        'Apple Development: Created via API (ELSEWHERE1)',
        TEAM,
        { uid: 'FAKEKEY123' },
      ).certificate,
    )
    await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(
      () => u.devices.view('mldsa65:w').wda?.state === 'failed',
      20_000,
      'the failed status',
    )
    const notices = (): string[] =>
      u.service.notices().filter((notice) => notice.startsWith('App Store'))
    assert.equal(notices().length, 1)
    // The node unshares its iPhone: nothing is left to check.
    await u.devices.remove(manager, 'mldsa65:w', UDID, false)
    assert.equal(u.devices.view('mldsa65:w').wda, undefined)
    // Apple still lists the key's certificate: the notice stays.
    const asked = u.appleCalls('GET', '/v1/certificates')
    u.wda.appleChanged()
    await until(
      () => u.appleCalls('GET', '/v1/certificates') > asked + 1 || undefined,
      20_000,
      'Apple asked again',
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(notices().length, 1)
    // Revoked at Apple (or a key of this master's own): the notice goes.
    u.apple.certificates.clear()
    u.wda.appleChanged()
    await until(() => notices().length === 0 || undefined, 20_000, 'no notice')
  })

  it('builds the master’s own engine in process', async () => {
    const u = await unit()
    u.macOS.set(OWN, true)
    const asked: WdaBuildRequest[] = []
    // No engine that builds: said, not thrown.
    await u.devices.attachLocal({
      apply: async (config) => ({ revision: config.revision, appliedAt: 1 }),
      seed: async () => ({ seed: null }),
      endLeases: async () => ({ ended: [] }),
    })
    u.share(OWN, iphone(UDID))
    await until(
      () => u.devices.view(OWN).wda?.state === 'failed',
      20_000,
      'no local build',
    )
    assert.match(u.devices.view(OWN).wda!.error!, /runs no engine/)
    await u.devices.attachLocal({
      apply: async (config) => ({ revision: config.revision, appliedAt: 1 }),
      seed: async () => ({ seed: null }),
      endLeases: async () => ({ ended: [] }),
      wdaBuild: async (request) => {
        asked.push(request)
        return { buildId: request.buildId, started: true }
      },
    })
    await until(() => asked.length === 1, 20_000, 'a local build')
    u.wda.built(OWN, {
      buildId: asked[0]!.buildId,
      builds: [{ osVersion: '18.6', digest: 'd'.repeat(64) }],
      at: 1,
    })
    assert.equal(u.devices.view(OWN).wda!.state, 'ready')
    // "Build again" through the route, with `master` for the master's own
    // engine: building at once, and built again though nothing changed.
    const keys = new MasterKeys(u.database)
    const token = keys.create(localOperator, {
      role: 'manager',
      name: 'wda manager',
    }).token
    const app = express()
    app.use(u.wda.routes({ keys }))
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const { port } = server.address() as AddressInfo
      const answer = await fetch(
        `http://127.0.0.1:${port}/api/v2/nodes/master/wda/build`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: '{}',
        },
      )
      assert.deepEqual(
        [answer.status, await answer.json()],
        [200, { started: true }],
      )
      assert.equal(u.devices.view(OWN).wda!.state, 'building')
      await until(() => asked.length === 2, 20_000, 'the build again')
    } finally {
      server.close()
    }
  })

  it('is pending when no check ran since the master started; "Build again" is building at once, builds after a running check that sent nothing, is met by one that sent a build, and changes nothing while the node builds', async () => {
    let refuse = false
    const u = await unit({
      started: (request) =>
        refuse
          ? { buildId: request.buildId, started: false, error: 'busy' }
          : { buildId: request.buildId, started: true },
    })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const event = u.wda.methods().events['testDevices.wdaBuilt']!
    const end = (n: number): void => {
      event(
        {
          buildId: link.builds()[n]!.buildId,
          builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
          at: n + 1,
        },
        link as unknown as Link,
      )
    }
    const state = (): string => u.devices.view('mldsa65:w').wda!.state
    end(0)
    assert.equal(state(), 'ready')
    // A master restart (or a node never pushed since): nothing is building.
    u.wda.forget('mldsa65:w')
    assert.deepEqual(u.devices.view('mldsa65:w').wda, {
      team: TEAM,
      builds: [],
      state: 'pending',
    })
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    // "Build again" while the node builds (a stale page, or the API): the
    // running build's end stands, and no second build is sent.
    u.wda.buildAgain('mldsa65:w')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    end(1)
    assert.equal(state(), 'ready')
    // Checks held in their Apple calls.
    const sync = u.service.certificates.sync.bind(u.service.certificates)
    let holding = false
    let open: () => void = () => {}
    let held = Promise.resolve()
    const hold = (): void => {
      holding = false
      held = new Promise((resolve) => {
        open = resolve
      })
    }
    u.service.certificates.sync = async (team): Promise<void> => {
      holding = true
      await held
      await sync(team)
    }
    // "Build again" during a renewal that finds nothing changed: built
    // after it, although the profile is the same.
    hold()
    const renewal = u.wda.check('mldsa65:w', { renew: true })
    await until(() => holding || undefined, 20_000, 'the held renewal')
    u.wda.buildAgain('mldsa65:w')
    assert.equal(state(), 'building')
    open()
    await renewal
    assert.equal(link.builds().length, 3)
    assert.equal(state(), 'building')
    end(2)
    assert.equal(state(), 'ready')
    // A build the node refused: failed, with nothing kept of it.
    refuse = true
    await u.wda.check('mldsa65:w', { force: true })
    refuse = false
    assert.equal(link.builds().length, 4)
    assert.equal(state(), 'failed')
    // "Build again" during a push's check that then sends a build: that
    // build meets it, so no second one is sent (the node would refuse it
    // and its end be lost), and its end is ready.
    hold()
    const pushed = u.wda.check('mldsa65:w')
    await until(() => holding || undefined, 20_000, 'the held check')
    u.wda.buildAgain('mldsa65:w')
    assert.equal(state(), 'building')
    open()
    await pushed
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 5)
    assert.equal(state(), 'building')
    end(4)
    assert.equal(state(), 'ready')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 5)
  })

  it('a build the node still runs after its link dropped, or after a master restart, is followed to its end, and checked again after it when it may be stale', async () => {
    let running: string | undefined
    const u = await unit({
      started: (request) => {
        if (running != null)
          return {
            buildId: request.buildId,
            started: false,
            error: 'A WebDriverAgent build is already running on w',
            running,
          }
        running = request.buildId
        return { buildId: request.buildId, started: true }
      },
    })
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const event = u.wda.methods().events['testDevices.wdaBuilt']!
    const end = (n: number): void => {
      running = undefined
      event(
        {
          buildId: link.builds()[n]!.buildId,
          builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
          at: n + 1,
        },
        link as unknown as Link,
      )
    }
    const state = (): WdaStatus => u.devices.view('mldsa65:w').wda!
    // The link drops while build 0 runs, and comes back: the push's check
    // is refused, naming build 0, which is followed; it was this very
    // build, so nothing is built after it.
    u.registry.emit('disconnected', 'mldsa65:w')
    assert.equal(state().state, 'failed')
    await u.devices.linkUp('mldsa65:w', link as unknown as Link)
    await until(() => link.builds().length === 2, 20_000, 'the refused build')
    await u.wda.check('mldsa65:w')
    assert.equal(state().state, 'building')
    assert.equal(state().error, undefined)
    end(0)
    assert.equal(state().state, 'ready')
    assert.deepEqual(state().builds, [
      { osVersion: '18.6', digest: 'c'.repeat(64) },
    ])
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    // A master restart while build 2 runs: pending, then the push's check
    // follows build 2, and builds after it for the profile it cannot vouch
    // for.
    await u.wda.check('mldsa65:w', { force: true })
    assert.equal(link.builds().length, 3)
    u.wda.forget('mldsa65:w')
    assert.equal(state().state, 'pending')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 4)
    assert.equal(state().state, 'building')
    end(2)
    await until(() => link.builds().length === 5, 20_000, 'the build after')
    assert.equal(state().state, 'building')
    end(4)
    assert.equal(state().state, 'ready')
    // "Build again" after the link dropped during build 5: build 5 is
    // followed, and built again once it ends.
    await u.wda.check('mldsa65:w', { force: true })
    assert.equal(link.builds().length, 6)
    u.registry.emit('disconnected', 'mldsa65:w')
    u.wda.buildAgain('mldsa65:w')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 7)
    assert.equal(state().state, 'building')
    end(5)
    await until(() => link.builds().length === 8, 20_000, 'the build again')
    end(7)
    assert.equal(state().state, 'ready')
    // The log says which build is followed.
    assert(
      u.logs.some((line) => /w is still building .*; following it/.test(line)),
    )
  })

  it('"Build again" whose check throws before it sends a build is failed with the reason, not left building', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    u.wda.built('mldsa65:w', {
      buildId: link.builds()[0]!.buildId,
      builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
      at: 1,
    })
    const identity = u.service.certificates.identity.bind(
      u.service.certificates,
    )
    // The certificate row is removed during the check's Apple calls.
    u.service.certificates.identity = (): never => {
      throw new Error('No such certificate')
    }
    u.wda.buildAgain('mldsa65:w')
    await u.wda.check('mldsa65:w')
    const wda = u.devices.view('mldsa65:w').wda!
    assert.equal(wda.state, 'failed')
    assert.equal(
      wda.error,
      'Signing WebDriverAgent failed: No such certificate',
    )
    assert.equal(link.builds().length, 1)
    // Not stuck: "Build again" builds once the certificate is back.
    u.service.certificates.identity = identity
    u.wda.buildAgain('mldsa65:w')
    await u.wda.check('mldsa65:w')
    assert.equal(link.builds().length, 2)
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
  })

  it('a renewal whose Apple call fails while the node builds leaves the build running, and asks Apple again once it ends', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const buildId = link.builds()[0]!.buildId
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
    const sync = u.service.certificates.sync.bind(u.service.certificates)
    let syncs = 0
    u.service.certificates.sync = async (): Promise<never> => {
      throw new Error('App Store Connect is down')
    }
    // The six-hourly renewal, per node.
    await u.wda.check('mldsa65:w', { renew: true })
    const during = u.devices.view('mldsa65:w').wda!
    assert.equal(during.state, 'building')
    assert.equal(during.error, undefined)
    assert.equal(link.builds().length, 1)
    assert(
      u.logs.some((line) =>
        line.includes(
          `WebDriverAgent: w: Signing WebDriverAgent with team ${TEAM} failed: App Store Connect is down`,
        ),
      ),
    )
    // The build's end is still this build's: ready, and the renewal that
    // failed runs after it.
    u.service.certificates.sync = async (team): Promise<void> => {
      syncs++
      await sync(team)
    }
    u.wda.built('mldsa65:w', {
      buildId,
      builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
      at: 1,
    })
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'ready')
    await u.wda.check('mldsa65:w')
    assert.equal(syncs, 1)
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'ready')
    assert.equal(link.builds().length, 1)
  })

  it('an iPhone shared while a check runs is registered after it, and built for once the running build ends', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    const sync = u.service.certificates.sync.bind(u.service.certificates)
    let holding = false
    let open: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      open = resolve
    })
    u.service.certificates.sync = async (team): Promise<void> => {
      holding = true
      await held
      await sync(team)
    }
    u.share('mldsa65:w', iphone(UDID))
    await until(() => holding || undefined, 20_000, 'the held check')
    // The second iPhone's push asks for a check while the first one runs.
    u.share('mldsa65:w', iphone(UDID2, '17.5'))
    await until(
      () =>
        link.requests.some(
          (request) =>
            request.method === 'testDevices.config' &&
            JSON.stringify(request.params).includes(UDID2),
        ) || undefined,
      20_000,
      'the second push',
    )
    await sleep(50)
    open()
    await u.wda.check('mldsa65:w')
    // The running check built for the first iPhone; the one after it
    // registered the second and made a profile with both, and its build
    // waits for the running one.
    assert.equal(link.builds().length, 1)
    assert.equal(u.appleCalls('POST', '/v1/devices'), 2)
    const first = link.builds()[0]!
    u.wda.methods().events['testDevices.wdaBuilt']!(
      {
        buildId: first.buildId,
        builds: [{ osVersion: '18.6', digest: 'c'.repeat(64) }],
        at: 1,
      },
      link as unknown as Link,
    )
    await until(() => link.builds().length === 2, 20_000, 'a second build')
    assert.notEqual(link.builds()[1]!.profile.uuid, first.profile.uuid)
    assert.equal(u.devices.view('mldsa65:w').wda!.state, 'building')
  })

  it('an iPhone missing from the reports still counts for a while, and is dropped after IPHONE_GONE_MS', async () => {
    const u = await unit()
    u.macOS.set('mldsa65:w', true)
    const link = await u.connect('mldsa65:w')
    u.share('mldsa65:w', iphone(UDID))
    await until(() => link.builds().length === 1, 20_000, 'a build')
    const pushes = (): number =>
      link.requests.filter((r) => r.method === 'testDevices.config').length
    const before = pushes()
    // Unplugged: still shared within the grace, so nothing is pushed.
    u.devices.discovered('mldsa65:w', { devices: [] })
    assert.equal(u.devices.sharedIphones('mldsa65:w').length, 1)
    await sleep(PUSH_DEBOUNCE_MS * 2)
    assert.equal(pushes(), before)
    // Back within the grace: the same iPhone, nothing new.
    u.clock.now += IPHONE_GONE_MS / 2
    u.devices.discovered('mldsa65:w', { devices: [iphone(UDID)] })
    u.devices.discovered('mldsa65:w', { devices: [] })
    u.clock.now += IPHONE_GONE_MS - 1
    u.devices.discovered('mldsa65:w', { devices: [] })
    assert.equal(u.devices.sharedIphones('mldsa65:w').length, 1)
    await sleep(PUSH_DEBOUNCE_MS * 2)
    assert.equal(pushes(), before)
    // Gone for good: dropped at the next report (or its timer), pushed
    // without engine.wda, and the six-hourly renewal asks neither Apple
    // nor the node.
    u.clock.now += 2
    u.devices.discovered('mldsa65:w', { devices: [] })
    assert.equal(u.devices.sharedIphones('mldsa65:w').length, 0)
    await until(() => pushes() > before, 5000, 'the push without the iPhone')
    const last = link.requests
      .filter((r) => r.method === 'testDevices.config')
      .at(-1)!.params as TestDevicesConfig
    assert.equal(last.engine.wda, undefined)
    const posts = u.appleCalls('POST', '/v1/devices')
    u.wda.renew()
    await sleep(50)
    assert.equal(link.builds().length, 1)
    assert.equal(u.appleCalls('POST', '/v1/devices'), posts)
    assert.equal(u.devices.view('mldsa65:w').wda, undefined)
  })

  describe('in a cluster', function () {
    let c: Cluster
    let apple: FakeAppleConnect
    let tokens: { manager: string; developer: string }
    afterEach(async () => {
      await c?.close()
      await apple?.close()
    })

    it('a worker sharing an iPhone is asked over its link, answers at once and sends its build’s end; "Build again" needs testDevices.manage', async () => {
      const dir = root('wda-cluster-')
      const binary = fakeEngineBinary(path.join(dir, 'bin'))
      c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary },
        workers: [{ name: 'w1' }],
        master: { testEndpoints: true },
      })
      const master = c.master.master!
      tokens = {
        manager: master.keys.create(localOperator, {
          role: 'manager',
          name: 'wda manager',
        }).token,
        developer: master.keys.create(localOperator, {
          role: 'developer',
          name: 'wda developer',
        }).token,
      }
      const key = fakeConnectKey()
      apple = new FakeAppleConnect(key, TEAM)
      await apple.start()
      await master.settings.set(admin, 'apple', {
        teams: { [TEAM]: key },
        endpoints: apple.endpoints,
      })
      const fp = c.fingerprint('w1')
      setFakeAdminListing(path.join(c.root, 'w1-daemon'), {
        devices: [iphone(UDID)],
      })
      await c.until(
        () => master.nodeDevices.view(fp).discovered.length === 1 || undefined,
        20_000,
        'the iPhone reported',
      )
      const route = `/api/v2/nodes/${encodeURIComponent(fp)}/wda/build`
      const nothing = await c.api('POST', route, {}, tokens.manager)
      assert.deepEqual(
        [nothing.status, nothing.json],
        [404, { error: 'That node shares no iPhone' }],
      )
      const put = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/${UDID}`,
        { name: 'iPhone 13 Pro' },
        tokens.manager,
      )
      assert.equal(put.status, 200, put.text)
      // The worker answered and its build ended: on Linux it is not a Mac;
      // on a Mac the fake engine's directory has no WebDriverAgent project
      // (or, on a Mac with no Xcode for the iPhone's iOS, that comes first).
      const ended = await c.until(
        () => {
          const wda = master.nodeDevices.view(fp).wda
          return wda?.state === 'failed' ? wda : undefined
        },
        30_000,
        'the build’s end',
      )
      assert.match(
        ended.error!,
        process.platform === 'darwin'
          ? /The engine's WebDriverAgent project was not found at .*drivers\/ios\/WebDriverAgent|^No Xcode on /
          : /builds on macOS only/,
      )
      assert.equal(ended.team, TEAM)
      const developer = await c.api('POST', route, {}, tokens.developer)
      assert.deepEqual(
        [developer.status, developer.json],
        [403, { error: 'Not allowed for the developer role' }],
      )
      const again = await c.api('POST', route, {}, tokens.manager)
      assert.deepEqual([again.status, again.json], [200, { started: true }])
      await master.wda.check(fp)
      // The worker's engine may be restarting with the Xcode the first
      // build chose: this build waits for its listing, then ends.
      await c.until(
        () => master.nodeDevices.view(fp).wda?.state === 'failed' || undefined,
        45_000,
        'the second build’s end',
      )
    })
  })
})
