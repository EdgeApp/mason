import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { afterEach, beforeEach, describe, it } from 'mocha'
import {
  asDeviceRestartAnswer,
  asEngineDevice,
  type BrowserProbe,
  type CapturePermissionView,
  type DiscoveredDevice,
  type TestDevicesConfig,
  type TestDevicesSeed,
  type WdaBuildRequest,
  type WdaBuilt,
} from '../shared/api/testDevices.js'
import {
  fakeAdminRequests,
  fakeEndedHolders,
  fakeEndedLeases,
  fakeEngineBinary,
  fakeEngineStarts,
  setFakeAdminListing,
  setFakeAdminListingBody,
  setFakeBrowsers,
  setFakeCapturePermission,
} from '../test/fakeEngine.js'
import { stageKeychainLimits } from '../worker/apple/keychain.js'
import { EngineSupervisor } from './engine.js'
import {
  adbDirectory,
  CAPTURE_PRIME_BACKOFF_MS,
  DISCOVERY_MS,
  CAPTURE_PRIME_MAX_MS,
  discoveredReport,
  ownDevices,
  reportKey,
  findXctestrun,
  parseXcodeMajor,
  runXcodebuild,
  seedConfig,
  signWdaTargets,
  RELAY_SECRET,
  type HolderLeasesEnded,
  TestDevicesNode,
  type RelayEndpoint,
  wdaBuildArguments,
  wdaCacheName,
  wdaProject,
  type WdaBuildTools,
} from './testDevicesConfig.js'
import { removedMarker, testDevicesDir } from './testDevicesSeed.js'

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
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const mode = (file: string): number => statSync(file).mode & 0o777
const json = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>

/** Calls of a device's own, as a master of Mason 2.19 or earlier pushes them. */
const SHAPING = {
  setTrafficShape: {
    method: 'POST',
    url: 'https://shaper.example.test/set?mbit=${mbit}',
    headers: { Authorization: 'Bearer {{secret:ROUTER_TOKEN}}' },
  },
  resetTrafficShape: {
    method: 'DELETE',
    url: 'https://shaper.example.test/reset',
  },
}

const ENGINE = {
  leaseMaxSeconds: 28800,
  reservationLeadSeconds: 86400,
  installAppHosts: [] as string[],
}

interface Harness {
  dir: string
  home: string
  engine: EngineSupervisor
  node: TestDevicesNode
  reports: DiscoveredDevice[][]
  /** Each report's capture permission, beside `reports`. */
  captures: Array<CapturePermissionView | undefined>
  /** Each report's browser probe, beside `reports`. */
  browsers: Array<BrowserProbe | undefined>
  lines: string[]
  /** Whether reports reach the master (the link is up). */
  linked: { up: boolean }
}

const running: Harness[] = []
afterEach(async () => {
  for (const h of running.splice(0)) {
    await h.node.stop()
    await h.engine.stop()
  }
})

/** A node's data directory and its engine (the fake one), started. */
async function harness(
  name: string,
  options: {
    start?: boolean
    seed?: TestDevicesSeed
    before?: (h: { dir: string; home: string }) => void
    built?: (event: WdaBuilt) => boolean
    wda?: WdaBuildTools
    now?: () => number
    relay?: () => RelayEndpoint | undefined
    shapedOn?: () => number[]
    applied?: () => void
  } = {},
): Promise<Harness> {
  const dir = root(`td-${name}-`)
  const home = path.join(dir, 'daemon')
  mkdirSync(home, { recursive: true })
  if (options.seed != null) {
    mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(testDevicesDir(dir), 'seed.json'),
      JSON.stringify(options.seed),
      { mode: 0o600 },
    )
  }
  options.before?.({ dir, home })
  const lines: string[] = []
  const reports: DiscoveredDevice[][] = []
  const captures: Array<CapturePermissionView | undefined> = []
  const browsers: Array<BrowserProbe | undefined> = []
  const linked = { up: true }
  const holder: { node?: TestDevicesNode } = {}
  const engine = new EngineSupervisor(
    dir,
    {
      binary: fakeEngineBinary(path.join(dir, 'bin')),
      home,
      name: 'w',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      onReady: (): void => holder.node?.ready(),
    },
    (line) => lines.push(line),
  )
  const node = new TestDevicesNode({
    dir,
    engine: (): EngineSupervisor => engine,
    report: (devices, capture, probe): boolean => {
      if (!linked.up) return false
      reports.push(devices)
      captures.push(capture)
      browsers.push(probe)
      return true
    },
    log: (line): void => {
      lines.push(line)
    },
    discoveryMs: 100,
    firstListingMs: 2000,
    ...(options.built == null ? {} : { built: options.built }),
    ...(options.wda == null ? {} : { wda: options.wda }),
    ...(options.now == null ? {} : { now: options.now }),
    ...(options.relay == null ? {} : { relay: options.relay }),
    ...(options.shapedOn == null ? {} : { shapedOn: options.shapedOn }),
    ...(options.applied == null ? {} : { applied: options.applied }),
  })
  holder.node = node
  const h = {
    dir,
    home,
    engine,
    node,
    reports,
    captures,
    browsers,
    lines,
    linked,
  }
  running.push(h)
  if (options.start !== false) {
    node.start()
    engine.start()
    await until(() => engine.status().state === 'running', 20_000, 'READY')
  }
  return h
}

const config = (
  revision: number,
  extra: Partial<TestDevicesConfig> = {},
): TestDevicesConfig => ({
  revision,
  devices: [],
  engine: { ...ENGINE },
  ...extra,
})

describe("A node's device configuration", function () {
  this.timeout(60_000)

  it('applies a push: config.json, the secret files and computer.json at 0600, and state.json without a secret', async () => {
    const h = await harness('apply')
    const answer = await h.node.apply(
      config(3, {
        devices: [
          {
            id: 'w-1',
            name: 'Bench A',
            description: 'Left shelf',
            capabilities: { camera: true },
            leaseMaxSeconds: 1800,
            offered: true,
          },
          { id: 'w-2', offered: false },
          { id: 'mac', name: 'Screen', offered: true },
        ],
        engine: {
          ...ENGINE,
          wda: { teamId: 'ABCDE12345', bundleId: 'test.mason.wda' },
          installAppHosts: ['builds.example.test'],
          aiMaxBudgetUsdPerCall: 0.5,
        },
        secrets: {
          screen: { vncPassword: 'vnc-pw', macosPassword: 'mac-pw' },
          ai: { jev: 'jev-key', anthropic: 'anthropic-key' },
        },
      }),
    )
    assert.equal(answer.revision, 3)
    assert.equal(answer.warning, undefined)
    const secrets = path.join(h.dir, 'test-secrets')
    const configFile = path.join(h.home, 'config.json')
    assert.equal(mode(secrets), 0o700)
    for (const file of [
      configFile,
      path.join(secrets, 'jev.key'),
      path.join(secrets, 'anthropic.key'),
      path.join(h.home, 'computer.json'),
      path.join(testDevicesDir(h.dir), 'state.json'),
    ])
      assert.equal(mode(file), 0o600, file)
    assert.deepEqual(json(configFile), {
      hubDevices: [
        {
          id: 'w-1',
          name: 'Bench A',
          description: 'Left shelf',
          capabilities: { camera: true },
          leaseMax: '1800s',
        },
        { id: 'mac', name: 'Screen' },
      ],
      engine: {
        leaseMax: '28800s',
        reservationLead: '86400s',
        wda: { teamId: 'ABCDE12345', bundleId: 'test.mason.wda' },
      },
      installApp: { allowHosts: ['builds.example.test'] },
      ai: {
        jevKeyFile: path.join(secrets, 'jev.key'),
        anthropicKeyFile: path.join(secrets, 'anthropic.key'),
        maxBudgetUsdPerCall: 0.5,
      },
    })
    // No device on a conditioner: no relay token to hold.
    assert(!existsSync(path.join(secrets, 'shaping.json')))
    assert.equal(readFileSync(path.join(secrets, 'jev.key'), 'utf8'), 'jev-key')
    assert.deepEqual(json(path.join(h.home, 'computer.json')), {
      vncPassword: 'vnc-pw',
      macosPassword: 'mac-pw',
    })
    const state = readFileSync(
      path.join(testDevicesDir(h.dir), 'state.json'),
      'utf8',
    )
    for (const secret of ['vnc-pw', 'mac-pw', 'jev-key'])
      assert(!state.includes(secret), secret)
    // config.json names the secrets and holds none of them.
    assert(!readFileSync(configFile, 'utf8').includes('jev-key"'))

    // A budget and no keys (AI checks off): no ai block; the files that
    // were not sent are dropped.
    await h.node.apply(
      config(4, {
        devices: [{ id: 'w-1', offered: true }],
        engine: { ...ENGINE, aiMaxBudgetUsdPerCall: 0.5 },
      }),
    )
    assert.deepEqual(json(configFile), {
      hubDevices: [{ id: 'w-1' }],
      engine: { leaseMax: '28800s', reservationLead: '86400s' },
    })
    for (const file of ['jev.key', 'anthropic.key'])
      assert(!existsSync(path.join(secrets, file)), file)
    // The screen is no longer shared: the computer.json masond wrote goes.
    assert(!existsSync(path.join(h.home, 'computer.json')))

    // Only the Anthropic key: an ai block with it and the budget.
    await h.node.apply(
      config(5, {
        engine: { ...ENGINE, aiMaxBudgetUsdPerCall: 0.25 },
        secrets: { ai: { anthropic: 'anthropic-key' } },
      }),
    )
    assert.deepEqual(json(configFile).ai, {
      anthropicKeyFile: path.join(secrets, 'anthropic.key'),
      maxBudgetUsdPerCall: 0.25,
    })
  })

  it('a config.json with installApp and ai before the first push keeps them from the cluster settings', async () => {
    const h = await harness('keep', {
      before: ({ home }) =>
        writeFileSync(
          path.join(home, 'config.json'),
          JSON.stringify({
            hubDevices: [],
            installApp: { allowHosts: ['builds.example.test'] },
            ai: { jevKeyFile: 'jev.key', maxBudgetUsdPerCall: 2 },
          }),
          { mode: 0o600 },
        ),
    })
    await h.node.apply(
      config(1, {
        engine: {
          ...ENGINE,
          installAppHosts: ['builds.example.test'],
          aiMaxBudgetUsdPerCall: 2,
        },
        secrets: { ai: { jev: 'jev-key' } },
      }),
    )
    const written = json(path.join(h.home, 'config.json'))
    assert.deepEqual(written.installApp, {
      allowHosts: ['builds.example.test'],
    })
    assert.deepEqual(written.ai, {
      jevKeyFile: path.join(h.dir, 'test-secrets', 'jev.key'),
      maxBudgetUsdPerCall: 2,
    })
  })

  it('a hand edit of config.json is undone at the next start and at the next push', async () => {
    const h = await harness('edit')
    await h.node.apply(config(1, { devices: [{ id: 'w-1', offered: true }] }))
    const file = path.join(h.home, 'config.json')
    const good = readFileSync(file, 'utf8')
    writeFileSync(file, JSON.stringify({ hubDevices: [{ id: 'w-2' }] }), {
      mode: 0o600,
    })
    await h.engine.stop()
    // A new masond: the saved state puts the configuration back before the engine starts.
    const again = new TestDevicesNode({
      dir: h.dir,
      engine: (): EngineSupervisor => h.engine,
      report: (): boolean => true,
      log: (line): void => {
        h.lines.push(line)
      },
    })
    again.start()
    assert.equal(readFileSync(file, 'utf8'), good)
    assert(h.lines.some((line) => line.includes('rewrote it')))
    writeFileSync(file, '{}', { mode: 0o600 })
    await again.apply(config(2, { devices: [{ id: 'w-1', offered: true }] }))
    assert.equal(readFileSync(file, 'utf8'), good)
    again.stop()
  })

  it('reports only its own devices, only when they change, and again at link up', async () => {
    const h = await harness('report', {
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [
            {
              id: 'w-1@${name}',
              name: 'Bench A',
              platform: 'mock',
              state: 'device',
            },
            {
              id: 'w-2@${name}',
              platform: 'mock',
              reservations: [
                {
                  holder: 'account:3',
                  startsAt: '2030-01-01T00:00:00Z',
                  expiresAt: '2030-01-01T01:00:00Z',
                },
              ],
            },
            { id: 'p-1@peer', platform: 'mock' },
            { id: 'df-1', platform: 'android', provider: 'devicefarm' },
            { id: 'mac', platform: 'macos', kind: 'computer' },
            {},
          ],
        }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.deepEqual(h.reports[0], [
      { id: 'mac', platform: 'macos', kind: 'computer' },
      { id: 'w-1', name: 'Bench A', platform: 'mock', state: 'device' },
      {
        id: 'w-2',
        platform: 'mock',
        reservations: [
          {
            holder: 'account:3',
            startsAt: '2030-01-01T00:00:00Z',
            expiresAt: '2030-01-01T01:00:00Z',
          },
        ],
      },
    ])
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(h.reports.length, 1, 'no report without a change')
    setFakeAdminListing(h.home, {
      devices: [
        {
          id: 'w-1@w',
          platform: 'mock',
          lease: { holder: 'account:2', expiresAt: '2030-01-01T00:00:00Z' },
        },
      ],
    })
    await until(() => h.reports.length === 2, 5000, 'the changed report')
    assert.deepEqual(h.reports[1], [
      {
        id: 'w-1',
        platform: 'mock',
        lease: { holder: 'account:2', expiresAt: '2030-01-01T00:00:00Z' },
      },
    ])
    // A report that cannot go is sent at the next change or link up.
    h.linked.up = false
    setFakeAdminListing(h.home, { devices: [{ id: 'w-3@w' }] })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(h.reports.length, 2)
    h.linked.up = true
    await until(() => h.reports.length === 3, 5000, 'the report after the link')
    h.node.linkUp()
    await until(() => h.reports.length === 4, 5000, 'the link-up report')
    assert.deepEqual(h.reports[3], [{ id: 'w-3' }])
    assert.deepEqual(ownDevices([{ id: 'a@w@x' }, 'x', { id: '' }], 'w'), [])
  })

  it('reports again when the conditioners the relay has addresses shaped on change, and says each applied push', async () => {
    let shapedOn: number[] = []
    let applied = 0
    const h = await harness('shaped-on', {
      shapedOn: () => shapedOn,
      applied: () => applied++,
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [{ id: 'w-1@w', platform: 'mock' }],
        }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(h.reports.length, 1, 'no report without a change')
    shapedOn = [7]
    h.node.reportNow()
    await until(() => h.reports.length === 2, 5000, 'the shapedOn report')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(h.reports.length, 2)
    assert.equal(applied, 0)
    await h.node.apply(config(1))
    assert.equal(applied, 1)
  })

  it('reports a phone’s prep and address; a re-read that only moves readAt is no new report', async () => {
    const phone = (ipv4: string | undefined, readAt: string): unknown => ({
      id: 'R5CT@w',
      platform: 'android',
      kind: 'device',
      prep: {
        state: 'ready',
        ...(ipv4 == null
          ? {
              reason: 'no Wi-Fi IPv4 address; join the test network',
              retryAt: '2030-01-01T00:05:00Z',
            }
          : {}),
      },
      ...(ipv4 == null
        ? {}
        : {
            address: { ipv4, mac: 'aa:bb:cc:dd:ee:ff', source: 'adb', readAt },
          }),
    })
    const h = await harness('prep', {
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [phone('10.10.5.23', '2030-01-01T00:00:00Z')],
        }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.deepEqual(h.reports[0], [
      {
        id: 'R5CT',
        platform: 'android',
        kind: 'device',
        prep: { state: 'ready' },
        address: {
          ipv4: '10.10.5.23',
          mac: 'aa:bb:cc:dd:ee:ff',
          source: 'adb',
          readAt: '2030-01-01T00:00:00Z',
        },
      },
    ])
    setFakeAdminListing(h.home, {
      devices: [phone('10.10.5.23', '2030-01-01T00:30:00Z')],
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(h.reports.length, 1, 'the same address read later')
    setFakeAdminListing(h.home, { devices: [phone(undefined, '')] })
    await until(() => h.reports.length === 2, 5000, 'the lost address')
    assert.deepEqual(h.reports[1], [
      {
        id: 'R5CT',
        platform: 'android',
        kind: 'device',
        prep: {
          state: 'ready',
          reason: 'no Wi-Fi IPv4 address; join the test network',
          retryAt: '2030-01-01T00:05:00Z',
        },
      },
    ])
    // A malformed prep or address is dropped, not the device.
    assert.deepEqual(
      ownDevices(
        [
          {
            id: 'x@w',
            prep: { step: 'address' },
            address: { ipv4: '10.0.0.1' },
          },
        ],
        'w',
      ),
      [{ id: 'x' }],
    )
    assert.equal(
      reportKey([
        { id: 'a', address: { ipv4: '1.2.3.4', source: 'mock', readAt: '1' } },
      ]),
      reportKey([
        { id: 'a', address: { ipv4: '1.2.3.4', source: 'mock', readAt: '2' } },
      ]),
    )
  })

  it('passes an iPhone’s recovery on without its empty fields, and drops a malformed one but not its prep', () => {
    const reset = {
      state: 'draining',
      devices: ['U1'],
      wantedSince: '2030-01-01T00:00:00Z',
      dueAt: '2030-01-01T00:00:00Z',
      drainAt: '2030-01-01T02:00:00Z',
      drainEndsAt: '2030-01-01T04:00:00Z',
      blockedBy: ['U2'],
    }
    assert.deepEqual(
      ownDevices(
        [
          {
            id: 'U1@w',
            prep: {
              state: 'failed',
              reason: 'x',
              since: '2029-12-31T23:40:00Z',
              recovery: {
                usbAttempts: 3,
                lastUsbAttemptAt: '2030-01-01T00:00:00Z',
                coreDeviceReset: { ...reset, lastResetAt: undefined },
              },
            },
          },
          {
            id: 'U2@w',
            prep: { state: 'ready', recovery: { coreDeviceReset: reset } },
          },
          {
            id: 'U3@w',
            prep: { state: 'ready', recovery: { usbAttempts: 'three' } },
          },
        ],
        'w',
      ),
      [
        {
          id: 'U1',
          prep: {
            state: 'failed',
            reason: 'x',
            since: '2029-12-31T23:40:00Z',
            recovery: {
              usbAttempts: 3,
              lastUsbAttemptAt: '2030-01-01T00:00:00Z',
              coreDeviceReset: reset,
            },
          },
        },
        {
          id: 'U2',
          prep: { state: 'ready', recovery: { coreDeviceReset: reset } },
        },
        { id: 'U3', prep: { state: 'ready' } },
      ],
    )
  })

  it('passes a phone’s restart and need of a hand on without their empty fields, and drops a malformed one alone', () => {
    const restart = {
      count: 0,
      lastAt: '2030-01-01T00:00:00Z',
      by: 'person',
      outcome: 'unsure',
      seen: ['sent', 'left', 'returned'],
    }
    const needsHand = {
      reason: 'passcode',
      message: 'enter the passcode on the phone',
      since: '2030-01-01T00:02:00Z',
    }
    const prep = { state: 'failed', step: 'unlock', reason: 'x' }
    const listed = (over: object): unknown =>
      ownDevices([{ id: 'U1@w', prep: { ...prep, ...over } }], 'w')[0]!.prep
    assert.deepEqual(listed({ needsHand, recovery: { restart } }), {
      ...prep,
      needsHand,
      recovery: { restart },
    })
    // One that runs has no outcome, and one of Mason's the next it may make.
    const running = {
      count: 2,
      lastAt: '2030-01-01T00:00:00Z',
      nextAt: '2030-01-02T00:00:00Z',
      by: 'mason',
      why: 'it did not answer',
    }
    assert.deepEqual(
      listed({ recovery: { usbAttempts: 3, restart: running } }),
      { ...prep, recovery: { usbAttempts: 3, restart: running } },
    )
    for (const over of [
      { count: '2' },
      { lastAt: undefined },
      { by: 'somebody' },
      { outcome: 'maybe' },
      { seen: 'sent' },
    ])
      assert.deepEqual(
        listed({
          needsHand,
          recovery: { usbAttempts: 3, restart: { ...restart, ...over } },
        }),
        { ...prep, needsHand, recovery: { usbAttempts: 3 } },
        JSON.stringify(over),
      )
    for (const over of [{ reason: 1 }, { message: undefined }, { since: 5 }])
      assert.deepEqual(
        listed({
          needsHand: { ...needsHand, ...over },
          recovery: { restart },
        }),
        { ...prep, recovery: { restart } },
        JSON.stringify(over),
      )
    // An engine from before them.
    assert.deepEqual(listed({}), prep)
  })

  it('the page’s device keeps its passcode and fault, and drops one it does not know', () => {
    const device = { id: 'px@w', platform: 'android' }
    const read = (over: object): unknown =>
      JSON.parse(JSON.stringify(asEngineDevice({ ...device, ...over })))
    for (const over of [
      {},
      { passcode: 'set' },
      { passcode: 'none' },
      { passcode: 'unknown', fault: 'untrusted' },
      { fault: 'unreachable' },
      { fault: 'other' },
    ])
      assert.deepEqual(read(over), { ...device, ...over })
    assert.deepEqual(read({ passcode: true, fault: 'later' }), device)
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          asDeviceRestartAnswer({
            ok: true,
            device: { ...device, state: 'restarting' },
            restart: { reattach: true },
          }),
        ),
      ),
      { device: { ...device, state: 'restarting' } },
    )
  })

  it('writes autoRestart into config.json only when it is off, and drops a field it does not know', async () => {
    const h = await harness('auto-restart')
    const hubDevices = (): unknown =>
      json(path.join(h.home, 'config.json')).hubDevices
    const push = async (revision: number, over: object): Promise<void> => {
      await h.node.apply(
        config(revision, {
          devices: [{ id: 'w-1', offered: true, ...over }],
        }),
      )
    }
    await push(1, { autoRestart: false })
    assert.deepEqual(hubDevices(), [{ id: 'w-1', autoRestart: false }])
    await push(2, { autoRestart: true })
    assert.deepEqual(hubDevices(), [{ id: 'w-1' }])
    await push(3, {})
    assert.deepEqual(hubDevices(), [{ id: 'w-1' }])
    // As a node from before autoRestart takes the push that has it.
    await push(4, { later: false })
    assert.deepEqual(hubDevices(), [{ id: 'w-1' }])
    assert(
      !readFileSync(
        path.join(testDevicesDir(h.dir), 'state.json'),
        'utf8',
      ).includes('later'),
    )
  })

  it('passes a wedged machine’s reset on with its wedge', () => {
    const reset = {
      state: 'draining',
      devices: ['U1', 'U2'],
      wantedSince: '2030-01-01T00:00:00Z',
      dueAt: '2030-01-01T00:00:00Z',
      drainAt: '2030-01-01T00:00:00Z',
      drainEndsAt: '2030-01-01T02:00:00Z',
      wedge: ['U1', 'U2'],
    }
    const prep = {
      state: 'failed',
      step: 'webdriveragent',
      reason: 'Timed out waiting for all destinations',
      since: '2029-12-31T23:59:00Z',
      recovery: { coreDeviceReset: reset },
    }
    assert.deepEqual(
      ownDevices(
        [
          { id: 'U1@w', prep },
          {
            id: 'U2@w',
            prep: {
              ...prep,
              recovery: { coreDeviceReset: { ...reset, wedge: 'U1' } },
            },
          },
        ],
        'w',
      ),
      [
        { id: 'U1', prep },
        {
          id: 'U2',
          prep: {
            state: prep.state,
            step: prep.step,
            reason: prep.reason,
            since: prep.since,
          },
        },
      ],
    )
  })

  it('addressNow posts the engine’s address read and answers the device it lists, or throws with the engine’s words', async () => {
    const h = await harness('address-now', {
      before: ({ home }) =>
        setFakeAdminListing(home, { devices: [{ id: 'px@${name}' }] }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    const sent: string[] = []
    const answers: Array<{ status: number; body: string }> = []
    const admin = h.engine.admin.bind(h.engine)
    h.engine.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      if (!requestPath.endsWith('/address'))
        return await admin(method, requestPath, options)
      sent.push(`${method} ${requestPath}`)
      return answers.shift() ?? { status: 500, body: '' }
    }
    answers.push({
      status: 200,
      body: JSON.stringify({
        ok: true,
        device: {
          id: `px@${h.engine.name}`,
          platform: 'android',
          address: {
            ipv4: '10.10.8.105',
            mac: '72:cc:33:14:94:ad',
            source: 'adb',
            readAt: '2026-12-09T00:00:00Z',
          },
        },
      }),
    })
    const device = await h.node.addressNow('p x')
    assert.deepEqual(sent, ['POST /v1/devices/p%20x/address'])
    assert.equal(device.id, 'px')
    assert.equal(device.address?.ipv4, '10.10.8.105')
    assert.equal(device.address?.mac, '72:cc:33:14:94:ad')
    answers.push({
      status: 409,
      body: JSON.stringify({
        ok: false,
        error: {
          code: 'DEVICE_IN_USE',
          message: 'device px is having its address read; try again',
        },
      }),
    })
    await assert.rejects(h.node.addressNow('px'), {
      message:
        'the engine answered 409: device px is having its address read; try again',
    })
    answers.push({ status: 502, body: 'not json' })
    await assert.rejects(h.node.addressNow('px'), {
      message: 'the engine answered 502',
    })
    answers.push({ status: 200, body: JSON.stringify({ ok: true }) })
    await assert.rejects(h.node.addressNow('px'), {
      message: 'the engine answered no device it can name',
    })
    h.node.stop()
  })

  it('a listing that is not JSON is a skipped report, said once; the node goes on and reports the next listing', async () => {
    const h = await harness('report-raw', {
      before: ({ home }) => setFakeAdminListingBody(home, '<html>down</html>'),
    })
    const said = (): number =>
      h.lines.filter((line) => line.includes('device listing is not JSON'))
        .length
    await until(() => said() >= 1 || undefined, 10_000, 'the log line')
    // The first discovery at READY and two more polls: still one line, no report.
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(said(), 1, h.lines.join('\n'))
    assert.equal(h.reports.length, 0)
    assert.equal(await h.node.ownDevices(), undefined)
    // The listing first: a poll in between would read the fake's own devices.
    setFakeAdminListing(h.home, { devices: [{ id: 'w-1@${name}' }] })
    setFakeAdminListingBody(h.home, undefined)
    await until(() => h.reports.length === 1, 5000, 'the report after')
    assert.deepEqual(h.reports[0], [{ id: 'w-1' }])
    // Unreadable again: said again, once.
    setFakeAdminListingBody(h.home, 'not json')
    await until(() => said() === 2 || undefined, 5000, 'the second line')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(said(), 2)
    assert.equal(h.reports.length, 1)
  })

  it('primes the capture permission once per not-determined while it has a physical iPhone, and reports it with its devices', async () => {
    const IPHONE = {
      id: '00000000-FAKE-UDID@${name}',
      platform: 'ios',
      kind: 'device',
    }
    const ANDROID = { id: 'FAKESERIAL01@${name}', platform: 'android' }
    const SIMULATOR = {
      id: 'sim-1@${name}',
      platform: 'ios',
      kind: 'simulator',
    }
    const STATUS = {
      state: 'not-determined',
      app: 'MaestroDCapture',
      screenSharing: 'credentials-missing',
      checkedAt: '2026-12-07T08:00:00Z',
      exitCode: 0,
    }
    const h = await harness('capture', {
      before: ({ home }) => {
        setFakeAdminListing(home, { devices: [ANDROID, SIMULATOR] })
        setFakeCapturePermission(home, STATUS)
      },
    })
    const captureCalls = (): Array<{ method: string }> =>
      fakeAdminRequests(h.home).filter(
        (r) => r.url === '/v1/host/capture-permission',
      )
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Android and a simulator only: no read, no prime, no capture.
    assert.deepEqual(captureCalls(), [])
    assert.equal(h.captures[0], undefined)
    // An iPhone appears: one GET reads not-determined, one POST primes it.
    setFakeAdminListing(h.home, { devices: [ANDROID, IPHONE] })
    await until(
      () => h.captures.some((c) => c?.state === 'waiting'),
      5000,
      'the waiting report',
    )
    const waiting = h.captures.find((c) => c != null)
    assert.deepEqual(JSON.parse(JSON.stringify(waiting)), {
      state: 'waiting',
      app: 'MaestroDCapture',
      screenSharing: 'credentials-missing',
      checkedAt: '2026-12-07T08:00:00Z',
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(
      captureCalls().filter((r) => r.method === 'POST').length,
      1,
      'not primed again while waiting',
    )
    assert(captureCalls().filter((r) => r.method === 'GET').length >= 3)
    const reportsWaiting = h.reports.length
    // A capture-only change is reported.
    setFakeCapturePermission(h.home, { ...STATUS, state: 'authorized' })
    await until(
      () => h.captures.at(-1)?.state === 'authorized',
      5000,
      'the authorized report',
    )
    assert.equal(h.reports.length, reportsWaiting + 1)
    // A request that ended without an answer: not-determined again, primed again.
    setFakeCapturePermission(h.home, STATUS)
    await until(
      () =>
        captureCalls().filter((r) => r.method === 'POST').length === 2 ||
        undefined,
      5000,
      'the second prime',
    )
    // Authorized: no POST.
    setFakeCapturePermission(h.home, { ...STATUS, state: 'authorized' })
    await until(
      () => h.captures.at(-1)?.state === 'authorized',
      5000,
      'authorized again',
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(captureCalls().filter((r) => r.method === 'POST').length, 2)
    // The last iPhone goes: the capture is dropped, and nothing is read.
    setFakeAdminListing(h.home, { devices: [ANDROID] })
    await until(
      () =>
        (h.reports.at(-1)?.length === 1 && h.captures.at(-1) == null) ||
        undefined,
      5000,
      'the report without the iPhone',
    )
    const calls = captureCalls().length
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(captureCalls().length, calls)
    // A non-Mac answers unsupported: reported as none.
    setFakeCapturePermission(h.home, { ...STATUS, state: 'unsupported' })
    setFakeAdminListing(h.home, { devices: [IPHONE] })
    await until(
      () =>
        (h.reports.at(-1)?.length === 1 &&
          h.reports.at(-1)?.[0]?.platform === 'ios') ||
        undefined,
      5000,
      'the iPhone report',
    )
    assert.equal(h.captures.at(-1), undefined)
    // An engine without the route (404): no capture, no prime.
    setFakeCapturePermission(h.home, undefined)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(h.captures.at(-1), undefined)
    assert.equal(captureCalls().filter((r) => r.method === 'POST').length, 2)
    assert.deepEqual(discoveredReport([], undefined), { devices: [] })
  })

  it('primes again only after a growing backoff when a prime ends without an answer, and says the repeat once', async () => {
    const clock = { now: 1_000_000 }
    const h = await harness('capture-retry', {
      before: ({ home }) => {
        setFakeAdminListing(home, {
          devices: [{ id: 'u@${name}', platform: 'ios', kind: 'device' }],
        })
      },
      now: () => clock.now,
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    const node = h.node as unknown as {
      capturePermission: () => Promise<CapturePermissionView | undefined>
    }
    const view = (state: string): { status: number; body: string } => ({
      status: 200,
      body: JSON.stringify({
        state,
        app: 'A',
        screenSharing: 'credentials-missing',
      }),
    })
    // No discovery cycle runs beside the calls below.
    await h.node.stop()
    await new Promise((resolve) => setTimeout(resolve, 300))
    const answers: Array<{ status: number; body: string }> = []
    const sent: string[] = []
    const admin = h.engine.admin.bind(h.engine)
    h.engine.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      if (requestPath !== '/v1/host/capture-permission')
        return await admin(method, requestPath, options)
      sent.push(method)
      return answers.shift() ?? { status: 500, body: '' }
    }
    const asked = (): number =>
      h.lines.filter((l) => l.includes('asking macOS on this host')).length
    const repeated = (): number =>
      h.lines.filter((l) => l.includes('macOS has not answered')).length
    const before = asked()

    // A GET that reads not-determined, and a POST the engine answers 404 to.
    answers.push(view('not-determined'), { status: 404, body: '' })
    assert.equal((await node.capturePermission())?.state, 'not-determined')
    assert.deepEqual(sent.splice(0), ['GET', 'POST'])
    assert.equal(asked(), before + 1)
    // Within the backoff: read, not primed.
    clock.now += CAPTURE_PRIME_BACKOFF_MS - 1
    answers.push(view('not-determined'))
    assert.equal((await node.capturePermission())?.state, 'not-determined')
    assert.deepEqual(sent.splice(0), ['GET'])
    // Past it: primed again, and the repeat is said. The POST answers
    // waiting, and the request stays open (the engine keeps it up to
    // 10 minutes), longer than the backoff.
    clock.now += 1
    answers.push(view('not-determined'), view('waiting'))
    assert.equal((await node.capturePermission())?.state, 'waiting')
    assert.deepEqual(sent.splice(0), ['GET', 'POST'])
    assert.equal(repeated(), 1)
    clock.now += 9 * 60_000
    answers.push(view('waiting'))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET'])
    // It ends back at not-determined: the doubled backoff starts now, not
    // at the POST, so the prompt is not raised again at once.
    answers.push(view('not-determined'))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET'])
    clock.now += 2 * CAPTURE_PRIME_BACKOFF_MS - 1
    answers.push(view('not-determined'))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET'])
    clock.now += 1
    answers.push(view('not-determined'), { status: 200, body: '{' })
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET', 'POST'])
    assert.equal(repeated(), 1, 'the repeat is said once')
    assert.equal(asked(), before + 1)
    // An answer ends the backoff: the next not-determined primes at once.
    answers.push(view('authorized'))
    await node.capturePermission()
    answers.push(view('not-determined'), view('waiting'))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET', 'GET', 'POST'])
    assert.equal(asked(), before + 2)
    assert(CAPTURE_PRIME_MAX_MS >= CAPTURE_PRIME_BACKOFF_MS)
  })

  it('primes once more when Screen Sharing turns ready while the prompt waits with no accept', async () => {
    const h = await harness('capture-accept', {
      before: ({ home }) => {
        setFakeAdminListing(home, {
          devices: [{ id: 'u@${name}', platform: 'ios', kind: 'device' }],
        })
      },
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    const node = h.node as unknown as {
      capturePermission: () => Promise<CapturePermissionView | undefined>
    }
    await h.node.stop()
    await new Promise((resolve) => setTimeout(resolve, 300))
    const answers: Array<{ status: number; body: string }> = []
    const sent: string[] = []
    const admin = h.engine.admin.bind(h.engine)
    h.engine.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      if (requestPath !== '/v1/host/capture-permission')
        return await admin(method, requestPath, options)
      sent.push(method)
      return answers.shift() ?? { status: 500, body: '' }
    }
    const view = (
      fields: Record<string, unknown>,
    ): { status: number; body: string } => ({
      status: 200,
      body: JSON.stringify({
        state: 'waiting',
        app: 'A',
        promptedAt: '2026-12-07T08:00:00Z',
        ...fields,
      }),
    })
    // The prompt waits; Screen Sharing is not ready: only read.
    answers.push(view({ screenSharing: 'credentials-missing' }))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET'])
    // It turns ready with no accept: one POST, which starts the accept.
    answers.push(
      view({ screenSharing: 'ready' }),
      view({ screenSharing: 'ready', accepting: true }),
    )
    assert.equal((await node.capturePermission())?.accepting, true)
    assert.deepEqual(sent.splice(0), ['GET', 'POST'])
    // Not again for the same prompt, while it runs or once it has ended.
    answers.push(view({ screenSharing: 'ready', accepting: true }))
    await node.capturePermission()
    answers.push(view({ screenSharing: 'ready' }))
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET', 'GET'])
    // A later prompt gets its own.
    answers.push(
      view({ screenSharing: 'ready', promptedAt: '2026-12-07T09:00:00Z' }),
      view({ screenSharing: 'ready', accepting: true }),
    )
    await node.capturePermission()
    assert.deepEqual(sent.splice(0), ['GET', 'POST'])
  })

  it('ends only the named device’s leases', async () => {
    const h = await harness('end', {
      before: ({ home }) =>
        setFakeAdminListing(home, {
          leases: [
            { id: 'lease-a', device: 'w-1@${name}' },
            { id: 'lease-b', device: 'w-2@${name}' },
            { id: 'lease-c', device: 'w-1@peer' },
            { device: 'w-1@${name}' },
          ],
        }),
    })
    assert.deepEqual(await h.node.endLeases(['w-1']), { ended: ['lease-a'] })
    assert.deepEqual(fakeEndedLeases(h.home), ['lease-a'])
  })

  it('ends only the leases its own hub holds for the caller under the holder sessions named', async () => {
    const [a, b, other] = ['a', 'b', 'c'].map((c) => `hs_${c.repeat(26)}`)
    const mine = { device: 'w-1@${name}', holder: 'key:7' }
    const h = await harness('holders', {
      before: ({ home }) =>
        setFakeAdminListing(home, {
          leases: [
            { ...mine, id: 'lease-a', holderId: a },
            { ...mine, id: 'lease-b@${name}', holderId: b },
            { ...mine, id: 'lease-other', holderId: other },
            { ...mine, id: 'lease-key', holder: 'key:8', holderId: a },
            { ...mine, id: 'lease-plain' },
            { ...mine, id: 'lease-far@peer', holderId: a },
            { ...mine, holderId: a },
          ],
        }),
    })
    const call = h.node.methods().requests!['testDevices.endHolderLeases']!
    const answer = (await call(
      { sub: 'key:7', holderIds: [a, b] },
      undefined as never,
    )) as HolderLeasesEnded
    assert.deepEqual(answer.ended.sort(), [
      'lease-a',
      `lease-b@${h.engine.name}`,
    ])
    assert.deepEqual(answer.holders, { [a!]: 1, [b!]: 1 })
    assert.deepEqual([answer.owed, answer.failed], [[], []])
    assert.deepEqual(fakeEndedLeases(h.home).sort(), answer.ended)
    // The engine refuses the sessions before it is asked what they hold.
    assert.deepEqual(fakeEndedHolders(h.home), [
      { holder: 'key:7', holderIds: [a, b] },
    ])
    assert.deepEqual(
      fakeAdminRequests(h.home)
        .map((request) => request.url)
        .filter((url) => /^\/v1\/(leases\?|holders\/)/.test(url)),
      ['/v1/holders/ended', '/v1/leases?scope=local'],
    )
  })

  /** A node over a stubbed engine: its leases, and how each `DELETE` is answered. */
  const stubbed = (
    leases: Array<string | { id: string; holderId: string }>,
    end: (id: string) => Promise<{ status: number; body: string }>,
    status = 200,
    state = 'running',
    told = 200,
    home = root('td-holders-home-'),
  ): TestDevicesNode => {
    const holderId = `hs_${'a'.repeat(26)}`
    const engine = {
      name: 'w',
      home,
      status: (): { state: string } => ({ state }),
      admin: async (
        method: string,
        url: string,
      ): Promise<{ status: number; body: string }> =>
        method === 'DELETE'
          ? await end(url.slice('/v1/leases/'.length))
          : method === 'POST'
            ? { status: told, body: '{}' }
            : {
                status,
                body: JSON.stringify({
                  leases: leases.map((lease) => ({
                    holder: 'key:7',
                    ...(typeof lease === 'string'
                      ? { id: lease, holderId }
                      : lease),
                  })),
                }),
              },
    }
    return new TestDevicesNode({
      dir: root('td-holders-'),
      engine: () => engine as unknown as EngineSupervisor,
      report: (): boolean => false,
      log: (): undefined => undefined,
    })
  }

  it('ends a session’s leases side by side, at most 8 at a time', async () => {
    const ids = Array.from({ length: 10 }, (_, n) => `lease-${n}`)
    let out = 0
    let most = 0
    const node = stubbed(ids, async () => {
      most = Math.max(most, ++out)
      await new Promise((resolve) => setTimeout(resolve, 1000))
      out--
      return { status: 200, body: '{}' }
    })
    const started = Date.now()
    const { ended } = await node.endHolderLeases('key:7', [
      `hs_${'a'.repeat(26)}`,
    ])
    assert(Date.now() - started < 5000)
    assert.deepEqual(ended.sort(), ids)
    assert.equal(most, 8)
  })

  it('counts a lease already gone as ended, answers what ended beside what did not, and fails when the listing did not come', async () => {
    const holders = [`hs_${'a'.repeat(26)}`]
    const other = `hs_${'b'.repeat(26)}`
    const gone = JSON.stringify({ error: { code: 'LEASE_EXPIRED' } })
    assert.deepEqual(
      await stubbed(
        ['l-1'],
        async () => await Promise.resolve({ status: 409, body: gone }),
      ).endHolderLeases('key:7', holders),
      { ended: [], holders: {}, owed: [], failed: [] },
    )
    // One session's leases, and another's that all end.
    const some = await stubbed(
      ['l-1', 'l-2', 'l-3', { id: 'm-1', holderId: other }],
      async (id) => {
        if (id === 'l-1') throw new Error('no answer')
        return await Promise.resolve({
          status: id === 'l-2' ? 500 : 200,
          body: '{}',
        })
      },
    ).endHolderLeases('key:7', [...holders, other])
    assert.deepEqual(some.ended.sort(), ['l-3', 'm-1'])
    assert.deepEqual(some.holders, { [holders[0]!]: 1, [other]: 1 })
    assert.deepEqual(some.owed, holders)
    assert.deepEqual(some.failed.sort(), [
      'l-1 (no answer)',
      'l-2 (status 500)',
    ])
    await assert.rejects(
      stubbed(
        [],
        async () => await Promise.reject(new Error()),
        503,
      ).endHolderLeases('key:7', holders),
      /did not list its leases \(status 503\)/,
    )
    // The engine did not take the sessions: their leases end all the same,
    // and the master asks again.
    assert.deepEqual(
      await stubbed(
        ['l-1'],
        async () => await Promise.resolve({ status: 200, body: '{}' }),
        200,
        'running',
        500,
      ).endHolderLeases('key:7', [...holders, other]),
      {
        ended: ['l-1'],
        holders: { [holders[0]!]: 1 },
        owed: [...holders, other],
        failed: ['the sessions themselves (status 500)'],
      },
    )
    // One that is starting may not have restored its leases yet, and one
    // that failed or restarts is to come back with them.
    for (const state of ['starting', 'restarting', 'failed', 'stopped'])
      await assert.rejects(
        stubbed(
          [],
          async () => await Promise.reject(new Error()),
          200,
          state,
        ).endHolderLeases('key:7', holders),
        /The engine is not running/,
        state,
      )
  })

  it('a node with no engine binary has no leases, but for those its last engine left on file', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((x) => `hs_${x.repeat(26)}`)
    const home = root('td-holders-missing-')
    const ask = async (): Promise<HolderLeasesEnded> =>
      await stubbed(
        ['l-1'],
        async () => await Promise.reject(new Error('asked')),
        200,
        'missing',
        200,
        home,
      ).endHolderLeases('key:7', [a!, b!, c!])
    const none = { ended: [], holders: {}, owed: [], failed: [] }
    assert.deepEqual(await ask(), none)
    // Engines installed again restore the leases that have not expired.
    const lease = {
      holder: 'key:7',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
    mkdirSync(path.join(home, 'hub'))
    const journal = (leases: unknown[]): void =>
      writeFileSync(
        path.join(home, 'hub', 'leases.json'),
        JSON.stringify({ version: 2, leases }),
      )
    const others = [
      {
        ...lease,
        id: 'l-over',
        holderId: b,
        expiresAt: '2026-01-01T00:00:00Z',
      },
      { ...lease, id: 'l-key', holderId: c, holder: 'key:8' },
      { ...lease, id: 'l-plain' },
    ]
    journal([
      { ...lease, id: 'l-1', holderId: a },
      { ...lease, id: 'l-2', holderId: a },
      ...others,
    ])
    assert.deepEqual(await ask(), {
      ...none,
      owed: [a],
      failed: ['l-1', 'l-2'].map(
        (id) => `${id} (this node's engine is missing)`,
      ),
    })
    journal(others)
    assert.deepEqual(await ask(), none)
    // A journal that cannot be read may hold some.
    writeFileSync(path.join(home, 'hub', 'leases.json'), '{')
    await assert.rejects(ask(), SyntaxError)
  })

  it('a new adb path restarts the engine once with its directory first on PATH', async () => {
    const h = await harness('adb')
    const stub = path.join(h.dir, 'adb-stub')
    mkdirSync(stub)
    await h.node.apply(config(1, { adbPath: `${stub}/` }))
    await until(() => fakeEngineStarts(h.home).length === 2, 20_000, 'restart')
    await until(() => h.engine.status().state === 'running')
    assert(fakeEngineStarts(h.home)[1]!.path!.startsWith(`${stub}:`))
    // The same path again restarts nothing.
    await h.node.apply(config(2, { adbPath: `${stub}/` }))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(fakeEngineStarts(h.home).length, 2)
    assert.equal(
      adbDirectory('/opt/android/platform-tools/adb'),
      '/opt/android/platform-tools',
    )
    assert.equal(adbDirectory(stub), stub)
    assert.equal(adbDirectory(undefined), undefined)
  })

  it('keeps a computer.json it did not write: moved aside and put back when the screen is unshared, left alone when changed', async () => {
    const local = JSON.stringify({
      vncPassword: 'local',
      macosPassword: 'local',
    })
    const h = await harness('computer', {
      before: ({ home }) =>
        writeFileSync(path.join(home, 'computer.json'), local, { mode: 0o600 }),
    })
    const screen = (revision: number): TestDevicesConfig =>
      config(revision, {
        devices: [{ id: 'mac', offered: true }],
        secrets: { screen: { vncPassword: 'v', macosPassword: 'm' } },
      })
    await h.node.apply(screen(1))
    const file = path.join(h.home, 'computer.json')
    const aside = path.join(testDevicesDir(h.dir), 'computer.local.json')
    assert.equal(readFileSync(aside, 'utf8'), local)
    assert.equal(mode(aside), 0o600)
    assert.deepEqual(json(file), { vncPassword: 'v', macosPassword: 'm' })
    await h.node.apply(config(2))
    assert.equal(readFileSync(file, 'utf8'), local)
    assert(!existsSync(aside))
    // Shared again, then changed by hand: it stays, with the sentence.
    await h.node.apply(screen(3))
    writeFileSync(file, '{"edited":true}', { mode: 0o600 })
    const answer = await h.node.apply(config(4))
    assert.equal(
      answer.warning,
      'computer.json on w was changed locally; it was left in place',
    )
    assert.equal(readFileSync(file, 'utf8'), '{"edited":true}')
    // Removal by the hash rule: a file masond wrote goes and the local one is back.
    const again = await harness('computer-removed', {
      before: ({ home }) =>
        writeFileSync(path.join(home, 'computer.json'), local, { mode: 0o600 }),
    })
    await again.node.apply(screen(1))
    again.node.clear()
    assert.equal(
      readFileSync(path.join(again.home, 'computer.json'), 'utf8'),
      local,
    )
  })

  it('removal deletes the secrets, the state and its computer.json, marks the node removed, and shares nothing', async () => {
    const h = await harness('removed')
    await h.node.apply(
      config(1, {
        devices: [
          { id: 'w-1', offered: true },
          { id: 'mac', offered: true },
        ],
        secrets: {
          ai: { jev: 'jev-key' },
          screen: { vncPassword: 'v', macosPassword: 'm' },
        },
      }),
    )
    writeFileSync(path.join(testDevicesDir(h.dir), 'seeded.json'), '{}', {
      mode: 0o600,
    })
    h.node.clear()
    assert(!existsSync(path.join(h.dir, 'test-secrets')))
    assert(!existsSync(testDevicesDir(h.dir)))
    assert(!existsSync(path.join(h.home, 'computer.json')))
    assert(existsSync(removedMarker(h.dir)))
    assert.deepEqual(json(path.join(h.home, 'config.json')), {
      hubDevices: [],
    })
  })

  it('applies the seed as revision 0 at the first READY, and answers the master the same seed until its first push', async () => {
    const h = await harness('seed-local', {
      seed: {
        source: 'mason',
        shareLocal: true,
        devices: [],
        installAppHosts: [],
        skipped: [],
      },
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [
            { id: 'w-1@${name}' },
            { id: 'w-2@${name}' },
            { id: 'mac@${name}' },
            { id: 'p-1@peer' },
          ],
        }),
    })
    const state = path.join(testDevicesDir(h.dir), 'state.json')
    await until(() => existsSync(state), 10_000, 'revision 0')
    assert.equal(json(state).revision, 0)
    assert.deepEqual(json(path.join(h.home, 'config.json')).hubDevices, [
      { id: 'w-1' },
      { id: 'w-2' },
    ])
    const answer = await h.node.seedAnswer()
    assert.equal(answer.seed?.source, 'mason')
    assert.deepEqual(answer.devices, [{ id: 'w-1' }, { id: 'w-2' }])
    // An answer lost with its link: asked again, the same seed.
    const seeded = path.join(testDevicesDir(h.dir), 'seeded.json')
    assert(!existsSync(seeded))
    assert.deepEqual(await h.node.seedAnswer(), answer)
    // The master's first push says it adopted the seed: none from then on.
    await h.node.apply(
      config(1, {
        devices: [
          { id: 'w-1', offered: true },
          { id: 'w-2', offered: true },
        ],
      }),
    )
    assert.equal(json(seeded).source, 'mason')
    assert.deepEqual(await h.node.seedAnswer(), { seed: null })

    // A --share-device name is matched to its device's id; an unknown one is kept.
    const named = await harness('seed-named', {
      seed: {
        source: 'maestro-d',
        shareLocal: false,
        devices: [{ id: 'Bench A', description: 'shelf' }, { id: 'later-1' }],
        installAppHosts: ['builds.example.test'],
        skipped: [],
      },
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [{ id: 'serial-9@${name}', name: 'Bench A' }],
        }),
    })
    const namedState = path.join(testDevicesDir(named.dir), 'state.json')
    await until(() => existsSync(namedState), 10_000, 'revision 0')
    assert.deepEqual(json(path.join(named.home, 'config.json')), {
      hubDevices: [{ id: 'serial-9', description: 'shelf' }, { id: 'later-1' }],
      engine: { leaseMax: '28800s', reservationLead: '86400s' },
      installApp: { allowHosts: ['builds.example.test'] },
    })
    // A node with no seed answers none.
    const none = await harness('seed-none', { start: false })
    assert.deepEqual(await none.node.seedAnswer(), { seed: null })
    assert.deepEqual(
      seedConfig(
        {
          source: 'none',
          shareLocal: false,
          devices: [],
          installAppHosts: [],
          skipped: [],
        },
        [],
      ).devices,
      [],
    )
  })

  it('a shareLocal seed waits for the listing to settle: a device listed on the second poll is shared too', async () => {
    const h = await harness('seed-settle', {
      seed: {
        source: 'mason',
        shareLocal: true,
        devices: [],
        installAppHosts: [],
        skipped: [],
      },
      before: ({ home }) =>
        setFakeAdminListing(home, { devices: [{ id: 'w-1@${name}' }] }),
    })
    // The first listing has one device; the next one (an emulator still
    // booting, an iPhone still enumerating) adds another.
    await until(
      () =>
        fakeAdminRequests(h.home).some(
          (request) =>
            request.method === 'GET' && request.url === '/v1/devices',
        ) || undefined,
      10_000,
      'the first listing',
    )
    setFakeAdminListing(h.home, {
      devices: [{ id: 'w-1@${name}' }, { id: 'w-2@${name}' }],
    })
    const state = path.join(testDevicesDir(h.dir), 'state.json')
    await until(() => existsSync(state), 10_000, 'revision 0')
    assert.equal(json(state).revision, 0)
    assert.deepEqual(json(path.join(h.home, 'config.json')).hubDevices, [
      { id: 'w-1' },
      { id: 'w-2' },
    ])
    assert.deepEqual((await h.node.seedAnswer()).devices, [
      { id: 'w-1' },
      { id: 'w-2' },
    ])
    assert(
      h.lines.some((line) => line.includes('shared 2 device(s)')),
      h.lines.join('\n'),
    )
    // Each settle poll asks for a discovery of its own; the first listing
    // and the reports after it take the engine's last one.
    const cacheControls = (): Array<string | undefined> =>
      fakeAdminRequests(h.home)
        .filter((request) => request.url === '/v1/devices')
        .map((request) => request.cacheControl)
    assert.equal(cacheControls()[0], undefined)
    assert(
      cacheControls().includes('no-cache'),
      JSON.stringify(cacheControls()),
    )
    await until(
      () => cacheControls().at(-1) === undefined,
      10_000,
      'a report’s listing',
    )
  })

  describe('a device shaped through a conditioner', function () {
    const FIXTURES = path.join(
      import.meta.dirname,
      '..',
      '..',
      'engine',
      'pkg',
      'netshape',
      'testdata',
    )
    const CONDITIONER = {
      host: '10.10.7.1',
      port: 10443,
      certHash: 'cert-hash',
      keyId: 'mldsa65:w',
      key: 'node-key',
    }

    it('generates exactly the netshape fixture for one conditioner device on relay port 41000', function () {
      const node = new TestDevicesNode({
        dir: '/var/lib/mason',
        engine: (): undefined => undefined,
        report: (): boolean => false,
        log: (): undefined => undefined,
        relay: (): RelayEndpoint => ({ port: 41000, token: 'token' }),
      })
      const text = node.configText({
        revision: 1,
        appliedAt: 0,
        devices: [
          { id: 'phone-1', shaping: { conditioner: 7 }, offered: true },
        ],
        engine: { ...ENGINE },
        secretFiles: { shaping: true, jev: false, anthropic: false },
      } as Parameters<TestDevicesNode['configText']>[0])
      assert.equal(
        text,
        readFileSync(path.join(FIXTURES, 'conditioner-config.json'), 'utf8'),
      )
      // Without the relay up, the device is written unshaped.
      const down = new TestDevicesNode({
        dir: '/var/lib/mason',
        engine: (): undefined => undefined,
        report: (): boolean => false,
        log: (): undefined => undefined,
      })
      assert.doesNotMatch(
        down.configText({
          revision: 1,
          appliedAt: 0,
          devices: [
            { id: 'phone-1', shaping: { conditioner: 7 }, offered: true },
          ],
          engine: { ...ENGINE },
          secretFiles: { shaping: false, jev: false, anthropic: false },
        } as Parameters<TestDevicesNode['configText']>[0]),
        /trafficShaping/,
      )
    })

    /** A push of Mason 2.19's master: custom calls and the secrets they name beside a conditioner's device. */
    const olderPush = (
      revision: number,
      devices: unknown[],
    ): TestDevicesConfig =>
      config(revision, {
        devices: devices as TestDevicesConfig['devices'],
        secrets: {
          shaping: { ROUTER_TOKEN: 'router', [RELAY_SECRET]: 'pushed' },
          conditioners: { '7': CONDITIONER },
        } as TestDevicesConfig['secrets'],
      })

    it('writes conditioners.json at 0600 apart from shaping.json, which holds CONDITIONER_RELAY alone, and shares a device pushed with custom calls without them', async () => {
      const relay = { port: 41000, token: 'first-token' }
      const h = await harness('relay', { relay: () => relay })
      await h.node.apply(
        olderPush(1, [
          { id: 'w-1', shaping: { conditioner: 7 }, offered: true },
          { id: 'w-2', shaping: SHAPING, offered: true },
        ]),
      )
      assert(
        h.lines.some((line) =>
          /shared without shaping, .*no longer supported: w-2$/.test(line),
        ),
        h.lines.join('\n'),
      )
      const secretsDir = path.join(h.dir, 'test-secrets')
      const conditioners = path.join(secretsDir, 'conditioners.json')
      assert.equal(mode(conditioners), 0o600)
      assert.deepEqual(json(conditioners), { '7': CONDITIONER })
      assert.deepEqual(h.node.conditioners(), { '7': CONDITIONER })
      const shaping = path.join(secretsDir, 'shaping.json')
      assert.equal(mode(shaping), 0o600)
      assert.deepEqual(json(shaping), { [RELAY_SECRET]: 'first-token' })
      const written = json(path.join(h.home, 'config.json'))
      assert.equal(written.secretsFile, shaping)
      assert.doesNotMatch(
        JSON.stringify(written),
        /conditioners\.json|node-key/,
      )
      const hub = written.hubDevices as Array<{
        id: string
        trafficShaping?: {
          setTrafficShape: { url: string }
          needsAddress?: boolean
        }
      }>
      assert.equal(
        hub[0]!.trafficShaping!.setTrafficShape.url,
        'http://127.0.0.1:41000/conditioners/7/devices/${deviceId}/shape',
      )
      // The engine lists the relay's device shapeable only with an address.
      assert.equal(hub[0]!.trafficShaping!.needsAddress, true)
      assert.deepEqual(hub[1], { id: 'w-2' })
      assert.equal(h.node.conditionerOf('w-1'), 7)
      assert.equal(h.node.conditionerOf('w-2'), undefined)
      // state.json keeps no secret.
      assert.doesNotMatch(
        readFileSync(path.join(testDevicesDir(h.dir), 'state.json'), 'utf8'),
        /node-key|first-token|router|TrafficShape/,
      )
      // A push without conditioner devices removes both.
      await h.node.apply(config(2, { devices: [{ id: 'w-1', offered: true }] }))
      assert(!existsSync(conditioners))
      assert(!existsSync(shaping))
      assert.deepEqual(h.node.conditioners(), {})
    })

    it('a masond restart with a new relay port and token rewrites shaping.json and config.json before the engine is spawned, with no push', async () => {
      const relay = { port: 41000, token: 'first-token' }
      const h = await harness('restart', { relay: () => relay })
      await h.node.apply(
        config(1, {
          devices: [{ id: 'w-1', shaping: { conditioner: 7 }, offered: true }],
          secrets: { conditioners: { '7': CONDITIONER } },
        }),
      )
      h.node.stop()
      await h.engine.stop()
      // As Mason 2.19 left it: a pushed shaping secret beside the token.
      writeFileSync(
        path.join(h.dir, 'test-secrets', 'shaping.json'),
        JSON.stringify({
          ROUTER_TOKEN: 'router',
          [RELAY_SECRET]: 'first-token',
        }),
        { mode: 0o600 },
      )
      const next = { port: 42000, token: 'second-token' }
      const again = new TestDevicesNode({
        dir: h.dir,
        engine: (): EngineSupervisor => h.engine,
        report: (): boolean => true,
        log: (line): void => {
          h.lines.push(line)
        },
        relay: (): RelayEndpoint => next,
      })
      again.start()
      const secretsDir = path.join(h.dir, 'test-secrets')
      assert.deepEqual(json(path.join(secretsDir, 'shaping.json')), {
        [RELAY_SECRET]: 'second-token',
      })
      assert.equal(mode(path.join(secretsDir, 'shaping.json')), 0o600)
      assert.match(
        readFileSync(path.join(h.home, 'config.json'), 'utf8'),
        /127\.0\.0\.1:42000\/conditioners\/7\//,
      )
      again.stop()
      // A start with an unreadable shaping.json still writes the token.
      writeFileSync(path.join(secretsDir, 'shaping.json'), 'not json', {
        mode: 0o600,
      })
      const third = new TestDevicesNode({
        dir: h.dir,
        engine: (): EngineSupervisor => h.engine,
        report: (): boolean => true,
        log: (): undefined => undefined,
        relay: (): RelayEndpoint => next,
      })
      third.start()
      assert.deepEqual(json(path.join(secretsDir, 'shaping.json')), {
        [RELAY_SECRET]: 'second-token',
      })
      third.stop()
    })

    it('a start over the state of Mason 2.19 with custom calls alone removes its shaping.json and shares the device without them', async () => {
      const relay = { port: 41000, token: 'token-a' }
      const h = await harness('older-state', { relay: () => relay })
      await h.node.apply(
        config(1, { devices: [{ id: 'w-1', name: 'Bench A', offered: true }] }),
      )
      h.node.stop()
      await h.engine.stop()
      const statePath = path.join(testDevicesDir(h.dir), 'state.json')
      const state = json(statePath) as {
        devices: Array<Record<string, unknown>>
        secretFiles: { shaping: boolean }
      }
      state.devices[0]!.shaping = SHAPING
      state.secretFiles.shaping = true
      writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 })
      const shaping = path.join(h.dir, 'test-secrets', 'shaping.json')
      writeFileSync(shaping, JSON.stringify({ ROUTER_TOKEN: 'router' }), {
        mode: 0o600,
      })
      const lines: string[] = []
      const again = new TestDevicesNode({
        dir: h.dir,
        engine: (): EngineSupervisor => h.engine,
        report: (): boolean => true,
        log: (line): void => {
          lines.push(line)
        },
        relay: (): RelayEndpoint => relay,
      })
      again.start()
      assert(!existsSync(shaping))
      const kept = json(statePath) as typeof state
      assert.equal(kept.secretFiles.shaping, false)
      assert.deepEqual(kept.devices, [
        { id: 'w-1', name: 'Bench A', offered: true },
      ])
      assert(
        lines.some((line) => /shared without shaping, .*: w-1$/.test(line)),
        lines.join('\n'),
      )
      const written = json(path.join(h.home, 'config.json'))
      assert.deepEqual(written.hubDevices, [{ id: 'w-1', name: 'Bench A' }])
      assert.equal(written.secretsFile, undefined)
      again.stop()
    })

    for (const applied of [false, true])
      it(`the seed of Mason 2.19 loses its calls at a start, and its answer names each device (${applied ? 'applied as revision 0' : 'not applied yet'})`, async () => {
        const h = await harness(`older-seed-${applied}`, {
          start: false,
          seed: {
            source: 'maestro-d',
            shareLocal: false,
            devices: [
              { id: 'w-1', description: 'Shelf', shaping: SHAPING },
              { id: 'w-2' },
            ] as TestDevicesSeed['devices'],
            installAppHosts: [],
            skipped: ['--allow-remote-shell'],
          },
        })
        const dir = testDevicesDir(h.dir)
        const statePath = path.join(dir, 'state.json')
        if (applied)
          writeFileSync(
            statePath,
            JSON.stringify({
              revision: 0,
              appliedAt: 1,
              devices: [
                {
                  id: 'w-1',
                  description: 'Shelf',
                  shaping: SHAPING,
                  offered: true,
                },
                { id: 'w-2', offered: true },
              ],
              engine: {
                leaseMaxSeconds: 28800,
                reservationLeadSeconds: 86400,
                installAppHosts: [],
              },
              secretFiles: { shaping: false, jev: false, anthropic: false },
            }),
            { mode: 0o600 },
          )
        const lines: string[] = []
        const start = (): TestDevicesNode => {
          const node = new TestDevicesNode({
            dir: h.dir,
            engine: (): EngineSupervisor => h.engine,
            report: (): boolean => true,
            log: (line): void => {
              lines.push(line)
            },
          })
          node.start()
          return node
        }
        const node = start()
        const answer = await node.seedAnswer()
        const skipped = ['--allow-remote-shell', 'trafficShaping of w-1']
        assert.deepEqual(answer.seed?.skipped, skipped)
        assert.deepEqual(answer.seed?.devices, answer.devices)
        assert.deepEqual(answer.devices, [
          { id: 'w-1', description: 'Shelf' },
          { id: 'w-2' },
        ])
        const named = (): number =>
          lines.filter((line) => /without shaping, .*: w-1$/.test(line)).length
        assert.equal(named(), 1, lines.join('\n'))
        for (const file of ['seed.json', ...(applied ? ['state.json'] : [])])
          assert.doesNotMatch(
            readFileSync(path.join(dir, file), 'utf8'),
            /TrafficShape/,
          )
        await node.stop()
        // The next start finds nothing to take out, or to say.
        const next = start()
        assert.deepEqual((await next.seedAnswer()).seed?.skipped, skipped)
        assert.equal(named(), 1)
        await next.stop()
      })

    it('a state written without a shaping file gets one at start once a device uses the relay', async () => {
      const relay = { port: 41000, token: 'token-a' }
      const h = await harness('nofile', { relay: () => relay })
      await h.node.apply(
        config(1, {
          devices: [{ id: 'w-1', shaping: { conditioner: 7 }, offered: true }],
        }),
      )
      h.node.stop()
      await h.engine.stop()
      // As if the state had been written before the relay was up.
      const statePath = path.join(testDevicesDir(h.dir), 'state.json')
      const state = json(statePath) as {
        secretFiles: { shaping: boolean }
      }
      state.secretFiles.shaping = false
      writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 })
      rmSync(path.join(h.dir, 'test-secrets', 'shaping.json'))
      const again = new TestDevicesNode({
        dir: h.dir,
        engine: (): EngineSupervisor => h.engine,
        report: (): boolean => true,
        log: (): undefined => undefined,
        relay: (): RelayEndpoint => relay,
      })
      again.start()
      assert.equal(
        (json(statePath) as { secretFiles: { shaping: boolean } }).secretFiles
          .shaping,
        true,
      )
      assert.match(
        readFileSync(path.join(h.home, 'config.json'), 'utf8'),
        /"secretsFile"/,
      )
      again.stop()
    })
  })

  it('U34: a push with browsers writes the block, none leaves config.json as before; state.json and a local edit keep it', async () => {
    const h = await harness('browsers-apply')
    const file = path.join(h.home, 'config.json')
    const devices = [{ id: 'w-1', offered: true }]
    await h.node.apply(config(1, { devices }))
    const base = readFileSync(file, 'utf8')
    assert.equal(json(file).browsers, undefined)
    // All zeros: byte for byte the file without browsers.
    await h.node.apply(
      config(2, {
        devices,
        browsers: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
      }),
    )
    assert.equal(readFileSync(file, 'utf8'), base)
    await h.node.apply(
      config(3, {
        devices,
        browsers: { generic: 2, gpu: 0, videoDecode: 1, hevc: 1 },
      }),
    )
    const good = readFileSync(file, 'utf8')
    assert.deepEqual(json(file).browsers, {
      generic: 2,
      gpu: 0,
      videoDecode: 1,
      hevc: 1,
    })
    assert.deepEqual(
      json(path.join(testDevicesDir(h.dir), 'state.json')).browsers,
      { generic: 2, gpu: 0, videoDecode: 1, hevc: 1 },
    )
    // A missing key reads 0, as the engine reads it.
    await h.node.apply(
      config(4, {
        devices,
        browsers: { gpu: 1 } as unknown as TestDevicesConfig['browsers'],
      }),
    )
    assert.deepEqual(json(file).browsers, {
      generic: 0,
      gpu: 1,
      videoDecode: 0,
      hevc: 0,
    })
    await h.node.apply(
      config(5, {
        devices,
        browsers: { generic: 2, gpu: 0, videoDecode: 1, hevc: 1 },
      }),
    )
    assert.equal(readFileSync(file, 'utf8'), good)
    // A local edit of the block is undone at the next start, from state.json.
    writeFileSync(
      file,
      JSON.stringify({ ...json(file), browsers: { hevc: 16 } }),
      { mode: 0o600 },
    )
    await h.engine.stop()
    const again = new TestDevicesNode({
      dir: h.dir,
      engine: (): EngineSupervisor => h.engine,
      report: (): boolean => true,
      log: (line): void => {
        h.lines.push(line)
      },
    })
    again.start()
    assert.equal(readFileSync(file, 'utf8'), good)
    // Back to none: the block goes.
    await again.apply(config(6, { devices }))
    assert.equal(readFileSync(file, 'utf8'), base)
    await again.stop()
  })

  it('refuses a push whose browser count is not a whole number from 0 to 16, and keeps config.json', async () => {
    const h = await harness('browsers-counts')
    const file = path.join(h.home, 'config.json')
    const devices = [{ id: 'w-1', offered: true }]
    await h.node.apply(
      config(1, {
        devices,
        browsers: { generic: 16, gpu: 0, videoDecode: 0, hevc: 1 },
      }),
    )
    const good = readFileSync(file, 'utf8')
    let revision = 2
    for (const bad of [-1, 1.5, 17, 20, Number.NaN, '2']) {
      await assert.rejects(
        h.node.apply(
          config(revision++, {
            devices,
            browsers: {
              generic: 1,
              gpu: bad,
              videoDecode: 0,
              hevc: 0,
            } as unknown as TestDevicesConfig['browsers'],
          }),
        ),
        /gpu/,
        String(bad),
      )
      assert.equal(readFileSync(file, 'utf8'), good, String(bad))
    }
  })

  it('U35: reports the engine’s probe beside its devices, a probe change alone reports, none from an engine without browsers; browser devices stay off the report', async () => {
    const probe = {
      state: 'ok',
      source: 'chrome',
      browser: 'Chrome/131.0.6778.86',
      binary: '/opt/chrome',
      fingerprint: 'Chrome/131|1|2|3',
      gpu: true,
      videoDecode: false,
      hevc: false,
      checkedAt: '2026-12-10T12:00:00Z',
    }
    const h = await harness('browsers-report', {
      before: ({ home }) => {
        setFakeAdminListing(home, {
          devices: [
            { id: 'w-1@${name}', platform: 'mock' },
            {
              id: 'browser-gpu-1@${name}',
              platform: 'web',
              kind: 'browser',
              features: ['gpu'],
            },
          ],
        })
        setFakeBrowsers(home, {
          probe,
          supported: ['generic', 'gpu'],
          counts: { generic: 0, gpu: 1, videoDecode: 0, hevc: 0 },
          offered: 1,
        })
      },
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.deepEqual(h.reports[0], [{ id: 'w-1', platform: 'mock' }])
    assert.deepEqual(JSON.parse(JSON.stringify(h.browsers[0])), {
      state: 'ok',
      source: 'chrome',
      browser: 'Chrome/131.0.6778.86',
      gpu: true,
      videoDecode: false,
      hevc: false,
      checkedAt: '2026-12-10T12:00:00Z',
    })
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          discoveredReport(h.reports[0]!, undefined, h.browsers[0]),
        ),
      ),
      {
        devices: [{ id: 'w-1', platform: 'mock' }],
        browsers: JSON.parse(JSON.stringify(h.browsers[0])),
      },
    )
    // The probe changes, the devices do not: a report.
    setFakeBrowsers(h.home, { probe: { ...probe, state: 'checking' } })
    await until(() => h.reports.length === 2, 5000, 'the probe’s report')
    assert.equal(h.browsers[1]?.state, 'checking')
    // An engine without browsers (UNSUPPORTED): no probe.
    setFakeBrowsers(h.home, undefined)
    await until(() => h.reports.length === 3, 5000, 'the report without one')
    assert.equal(h.browsers[2], undefined)
    // One that has not probed yet (probe null): none either.
    setFakeBrowsers(h.home, { probe: null, supported: [] })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(h.reports.length, 3, 'nothing changed')
  })

  it('7.harness-review.3: a failed probe read reports the last probe again; only UNSUPPORTED clears it', async () => {
    const probe = { state: 'ok', gpu: true, videoDecode: false, hevc: false }
    const h = await harness('browsers-failed-read', {
      before: ({ home }) => {
        setFakeAdminListing(home, {
          devices: [{ id: 'w-1@${name}', platform: 'mock' }],
        })
        setFakeBrowsers(home, { probe, supported: ['generic', 'gpu'] })
      },
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.equal(h.browsers[0]?.state, 'ok')
    // The read fails while the devices change: the report keeps the probe.
    setFakeBrowsers(h.home, { fail: 500 })
    setFakeAdminListing(h.home, {
      devices: [
        { id: 'w-1@${name}', platform: 'mock' },
        { id: 'w-2@${name}', platform: 'mock' },
      ],
    })
    await until(() => h.reports.length === 2, 5000, 'the devices’ report')
    assert.deepEqual(JSON.parse(JSON.stringify(h.browsers[1])), probe)
    // An engine without browsers clears it.
    setFakeBrowsers(h.home, undefined)
    await until(() => h.reports.length === 3, 5000, 'the report without one')
    assert.equal(h.browsers[2], undefined)
  })

  it('8.harness-review.5: a 200 whose probe does not clean keeps the last probe; one with no probe clears it', async () => {
    const probe = { state: 'ok', gpu: true, videoDecode: false, hevc: false }
    const h = await harness('browsers-unclean-probe', {
      before: ({ home }) => {
        setFakeAdminListing(home, {
          devices: [{ id: 'w-1@${name}', platform: 'mock' }],
        })
        setFakeBrowsers(home, { probe, supported: ['generic', 'gpu'] })
      },
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.equal(h.browsers[0]?.state, 'ok')
    // A newer engine's probe that does not clean: the report keeps it.
    setFakeBrowsers(h.home, {
      probe: { state: 'warming', gpu: 'yes' },
      supported: ['generic'],
    })
    setFakeAdminListing(h.home, {
      devices: [
        { id: 'w-1@${name}', platform: 'mock' },
        { id: 'w-2@${name}', platform: 'mock' },
      ],
    })
    await until(() => h.reports.length === 2, 5000, 'the devices’ report')
    assert.deepEqual(JSON.parse(JSON.stringify(h.browsers[1])), probe)
    // An engine that has not probed (probe: null) clears it.
    setFakeBrowsers(h.home, { probe: null, supported: [] })
    await until(() => h.reports.length === 3, 5000, 'the report without one')
    assert.equal(h.browsers[2], undefined)
  })

  it('U36: Re-check POSTs the engine’s check on the admin socket and answers its body; an engine without browsers or none at all refuses', async () => {
    const h = await harness('browsers-check', {
      before: ({ home }) =>
        setFakeBrowsers(home, {
          probe: { state: 'ok', gpu: true, videoDecode: true, hevc: true },
          supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
          counts: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
          offered: 0,
        }),
    })
    const answer = (await h.node.browserCheck()) as {
      ok: boolean
      probe: { state: string }
    }
    assert.equal(answer.ok, true)
    assert.equal(answer.probe.state, 'checking')
    assert.deepEqual(
      fakeAdminRequests(h.home)
        .filter((r) => r.url === '/v1/host/browsers/check')
        .map((r) => r.method),
      ['POST'],
    )
    const methods = h.node.methods()
    assert.equal(
      (
        (await methods.requests!['testDevices.browserCheck']!(
          {},
          undefined as never,
        )) as {
          probe: { state: string }
        }
      ).probe.state,
      'checking',
    )
    // After a check the next report goes out even when it reads as the
    // last one did, so the master never stays on checking.
    await until(() => h.reports.length >= 1, 10_000, 'a report')
    await new Promise((resolve) => setTimeout(resolve, 400))
    const before = h.reports.length
    await h.node.browserCheck()
    await until(
      () => h.reports.length > before,
      5000,
      'the report after the check',
    )
    setFakeBrowsers(h.home, undefined)
    await assert.rejects(
      h.node.browserCheck(),
      /^Error: The engine did not check its browser: this daemon has no browser devices/,
    )
    await h.engine.stop()
    await assert.rejects(h.node.browserCheck(), /runs no device engine/)
  })

  it('a node without an engine refuses a push', async () => {
    const dir = root('td-none-')
    const node = new TestDevicesNode({
      dir,
      engine: (): undefined => undefined,
      report: (): boolean => false,
      log: (): undefined => undefined,
    })
    await assert.rejects(node.apply(config(1)), /runs no device engine/)
    await assert.rejects(node.endLeases(['x']), /runs no device engine/)
    // It holds no lease, so a holder session's end has nothing to wait for.
    assert.deepEqual(await node.endHolderLeases('key:1', []), {
      ended: [],
      holders: {},
      owed: [],
      failed: [],
    })
    await assert.rejects(node.browserCheck(), /runs no device engine/)
    assert.equal(await node.ownDevices(), undefined)
    node.start()
    node.clear()
    assert(existsSync(removedMarker(dir)))
  })
})

const TEAM = 'ABCDE12345'
const BUNDLE = 'abcde12345.mason.wda'
const SHA1 = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345678'
const LOGIN = '/Users/tester/Library/Keychains/login.keychain-db'
const PROFILE_UUID = '12345678-1234-1234-1234-123456789abc'

/** A `project.pbxproj` (as `plutil -convert json` leaves it) with both targets and another. */
function fixtureProject(): Record<string, unknown> {
  const configuration = (settings: Record<string, unknown>): unknown => ({
    isa: 'XCBuildConfiguration',
    buildSettings: settings,
    name: 'Debug',
  })
  return {
    archiveVersion: '1',
    objects: {
      T1: {
        isa: 'PBXNativeTarget',
        name: 'WebDriverAgentRunner',
        buildConfigurationList: 'L1',
      },
      L1: { isa: 'XCConfigurationList', buildConfigurations: ['C1', 'C2'] },
      C1: configuration({
        PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.WebDriverAgentRunner',
        'CODE_SIGN_IDENTITY[sdk=appletvos*]': 'iPhone Developer',
      }),
      C2: configuration({
        PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.WebDriverAgentRunner',
      }),
      T2: {
        isa: 'PBXNativeTarget',
        name: 'WebDriverAgentLib',
        buildConfigurationList: 'L2',
      },
      L2: { isa: 'XCConfigurationList', buildConfigurations: ['C3'] },
      C3: configuration({
        'CODE_SIGN_IDENTITY[sdk=iphoneos*]': 'iPhone Developer',
        PROVISIONING_PROFILE_SPECIFIER: '',
        PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.WebDriverAgentLib',
      }),
      T3: {
        isa: 'PBXNativeTarget',
        name: 'IntegrationApp',
        buildConfigurationList: 'L3',
      },
      L3: { isa: 'XCConfigurationList', buildConfigurations: ['C4'] },
      C4: configuration({ PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.App' }),
      C5: { isa: 'PBXFileReference', path: 'x.m' },
    },
  }
}

/** The engine's WebDriverAgent project, beside its binary's `bin` directory. */
function writeProject(dir: string): string {
  const project = path.join(dir, 'drivers', 'ios', 'WebDriverAgent')
  mkdirSync(path.join(project, 'WebDriverAgent.xcodeproj'), {
    recursive: true,
  })
  mkdirSync(path.join(project, '.git'), { recursive: true })
  writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: x\n')
  writeFileSync(path.join(project, 'README.md'), 'WebDriverAgent\n')
  writeFileSync(
    path.join(project, 'WebDriverAgent.xcodeproj', 'project.pbxproj'),
    JSON.stringify(fixtureProject()),
  )
  return project
}

interface FakeTools {
  tools: WdaBuildTools
  /** Every `security`, `openssl` and `plutil` call. */
  calls: Array<{ file: string; args: string[] }>
  /** Every `xcodebuild` build's arguments. */
  builds: string[][]
  /** The user search list as the fake `security` keeps it. */
  list: () => string[]
  seen: Array<{ project: Record<string, unknown>; profiles: string[] }>
}

function fakeTools(
  userHome: string,
  options: {
    xcodeVersion?: string
    fail?: string
    hold?: Promise<void>
    platform?: NodeJS.Platform
    /** The project copy's removal fails with this message. */
    removeFails?: string
    /** This `security` subcommand never answers, as on a Mac whose keychain waits for a prompt. */
    hangOn?: string
  } = {},
): FakeTools {
  const calls: FakeTools['calls'] = []
  const builds: string[][] = []
  const seen: FakeTools['seen'] = []
  let list = [LOGIN]
  const profileDirs = [
    path.join(
      userHome,
      'Library',
      'Developer',
      'Xcode',
      'UserData',
      'Provisioning Profiles',
    ),
    path.join(userHome, 'Library', 'MobileDevice', 'Provisioning Profiles'),
  ]
  return {
    calls,
    builds,
    seen,
    list: () => list,
    tools: {
      platform: options.platform ?? 'darwin',
      userHome,
      remove: (target): void => {
        if (options.removeFails != null) throw new Error(options.removeFails)
        rmSync(target, { recursive: true, force: true })
      },
      run: async (file, args): Promise<string> => {
        calls.push({ file, args: [...args] })
        if (path.basename(file) !== 'security') return ''
        if (args[0] === options.hangOn)
          return await new Promise<string>(() => undefined)
        switch (args[0]) {
          case 'list-keychains':
            if (args.includes('-s')) {
              list = args.slice(args.indexOf('-s') + 1)
              return ''
            }
            return list.map((entry) => `    "${entry}"`).join('\n') + '\n'
          case 'create-keychain':
            writeFileSync(args.at(-1)!, 'keychain')
            return ''
          case 'find-identity':
            return `  1) ${SHA1} "Apple Development: Fake (XYZ)"\n`
          case 'delete-keychain':
            rmSync(args.at(-1)!, { force: true })
            return ''
          default:
            return ''
        }
      },
      xcodebuild: async (args, _log, signal): Promise<string> => {
        if (args[0] === '-version')
          return options.xcodeVersion ?? 'Xcode 26.6\nBuild version 17E100\n'
        builds.push(args)
        const projectFile = path.join(
          args[args.indexOf('-project') + 1]!,
          'project.pbxproj',
        )
        seen.push({
          project: json(projectFile),
          profiles: profileDirs.flatMap((dir) =>
            existsSync(dir)
              ? readdirSync(dir).map((name) => path.join(dir, name))
              : [],
          ),
        })
        // Held, until the build is stopped.
        if (options.hold != null)
          await new Promise<void>((resolve, reject) => {
            void options.hold!.then(resolve)
            signal?.addEventListener(
              'abort',
              () => {
                reject(signal.reason as Error)
              },
              { once: true },
            )
          })
        if (options.fail != null) throw new Error(options.fail)
        const derivedData = args[args.indexOf('-derivedDataPath') + 1]!
        mkdirSync(path.join(derivedData, 'Build', 'Products'), {
          recursive: true,
        })
        writeFileSync(
          path.join(derivedData, 'Build', 'Products', 'x.xctestrun'),
          `run ${args[args.indexOf('-destination') + 1]!}`,
        )
        return ''
      },
    },
  }
}

const wdaRequest = (buildId = 'b1'): WdaBuildRequest => ({
  buildId,
  teamId: TEAM,
  bundleId: BUNDLE,
  certificate:
    '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----',
  privateKey:
    '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----',
  sha1: SHA1,
  profile: {
    bundleId: `${BUNDLE}.xctrunner`,
    name: `Mason Development ${BUNDLE}.xctrunner 20261202`,
    uuid: PROFILE_UUID,
    content: Buffer.from('fake profile').toString('base64'),
  },
  profileDigest: '0'.repeat(64),
})

const PHONES = [
  { id: 'UDID-1', platform: 'ios', kind: 'device', osVersion: '18.6' },
  { id: 'UDID-2', platform: 'ios', kind: 'device', osVersion: '18.6' },
  { id: 'IPAD-3', platform: 'ios', kind: 'device', osVersion: '17.5' },
  { id: 'UDID-4', platform: 'ios', kind: 'device', osVersion: '16.0' },
  { id: 'sim-5', platform: 'ios', kind: 'simulator', osVersion: '18.6' },
  { id: 'pixel-6', platform: 'android', kind: 'device', osVersion: '15' },
]

/** A node sharing every phone above but UDID-4, with the fake tools. */
async function wdaHarness(
  name: string,
  options: Parameters<typeof fakeTools>[1] = {},
): Promise<{
  h: Harness
  fake: FakeTools
  events: WdaBuilt[]
  project: string
  userHome: string
}> {
  const events: WdaBuilt[] = []
  const holder: { fake?: FakeTools; project?: string; userHome?: string } = {}
  const h = await harness(name, {
    before: ({ dir, home }) => {
      holder.project = writeProject(dir)
      holder.userHome = path.join(dir, 'user')
      holder.fake = fakeTools(holder.userHome, options)
      setFakeAdminListing(home, { devices: PHONES })
    },
    built: (event): boolean => {
      events.push(event)
      return true
    },
    wda: {
      // Filled in by `before`, which runs first.
      get platform() {
        return holder.fake!.tools.platform
      },
      run: async (file, args, o) =>
        await holder.fake!.tools.run!(file, args, o),
      xcodebuild: async (args, log, signal) =>
        await holder.fake!.tools.xcodebuild!(args, log, signal),
      remove: (target) => {
        holder.fake!.tools.remove!(target)
      },
      get userHome() {
        return holder.userHome
      },
    } as WdaBuildTools,
  })
  await h.node.apply(
    config(1, {
      devices: PHONES.filter((phone) => phone.id !== 'UDID-4').map((phone) => ({
        id: phone.id,
        offered: true,
      })),
    }),
  )
  return {
    h,
    fake: holder.fake!,
    events,
    project: holder.project!,
    userHome: holder.userHome!,
  }
}

const settingsOf = (
  project: Record<string, unknown>,
  configuration: string,
): Record<string, unknown> =>
  (
    project.objects as Record<
      string,
      { buildSettings: Record<string, unknown> }
    >
  )[configuration]!.buildSettings

describe("A node's WebDriverAgent build", function () {
  this.timeout(60_000)

  it('builds from a copy of the engine’s project, signed per target, into the engine’s cache, once per iOS version, with exactly the engine’s arguments', async () => {
    const elsewhere = root('wda-runner-home-')
    const previous = process.env.MAESTRO_RUNNER_HOME
    process.env.MAESTRO_RUNNER_HOME = elsewhere
    try {
      const { h, fake, events, project, userHome } = await wdaHarness('wda')
      const pbxproj = path.join(
        project,
        'WebDriverAgent.xcodeproj',
        'project.pbxproj',
      )
      const original = readFileSync(pbxproj)
      const answer = await h.node.wdaBuild(wdaRequest())
      assert.deepEqual(answer, { buildId: 'b1', started: true })
      await h.node.wdaIdle()
      // The engine's own project, never the variable's, and never edited.
      assert(
        h.lines.some((line) =>
          line.includes(`copied the engine's project ${project} to `),
        ),
      )
      assert.deepEqual(readFileSync(pbxproj), original)
      // One build per iOS version of the shared iPhones: not the unshared
      // one, the simulator or the Pixel.
      const keychain = fake.calls
        .find((call) => call.args[0] === 'create-keychain')!
        .args.at(-1)!
      assert(keychain.startsWith(path.join(h.dir, 'tmp', 'wda-')))
      const cache = (version: string): string =>
        path.join(
          h.home,
          'cache',
          'wda-builds',
          `device-ios${version}-team${TEAM}-bundle${BUNDLE}`,
        )
      assert.equal(fake.builds.length, 2)
      const copy = fake.builds[0]![2]!
      assert(copy.startsWith(path.join(h.dir, 'tmp', 'wda-')))
      assert(copy.endsWith('/WebDriverAgent/WebDriverAgent.xcodeproj'))
      assert.deepEqual(fake.builds, [
        [
          'build-for-testing',
          '-project',
          copy,
          '-scheme',
          'WebDriverAgentRunner',
          '-destination',
          'platform=iOS,id=IPAD-3',
          '-derivedDataPath',
          path.join(cache('17.5'), 'DerivedData'),
          `OTHER_CODE_SIGN_FLAGS=--keychain ${keychain}`,
          'COMPILER_INDEX_STORE_ENABLE=NO',
        ],
        [
          'build-for-testing',
          '-project',
          copy,
          '-scheme',
          'WebDriverAgentRunner',
          '-destination',
          'platform=iOS,id=UDID-1',
          '-derivedDataPath',
          path.join(cache('18.6'), 'DerivedData'),
          `OTHER_CODE_SIGN_FLAGS=--keychain ${keychain}`,
          'COMPILER_INDEX_STORE_ENABLE=NO',
        ],
      ])
      // The copy, as xcodebuild saw it: the runner signed with the profile
      // and bundle id, the framework with no profile, others untouched.
      const signed = fake.seen[0]!.project
      for (const id of ['C1', 'C2'])
        assert.deepEqual(settingsOf(signed, id), {
          PRODUCT_BUNDLE_IDENTIFIER: BUNDLE,
          CODE_SIGN_STYLE: 'Manual',
          DEVELOPMENT_TEAM: TEAM,
          CODE_SIGN_IDENTITY: 'Apple Development',
          PROVISIONING_PROFILE_SPECIFIER: `Mason Development ${BUNDLE}.xctrunner 20261202`,
        })
      assert.deepEqual(settingsOf(signed, 'C3'), {
        PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.WebDriverAgentLib',
        CODE_SIGN_STYLE: 'Manual',
        DEVELOPMENT_TEAM: TEAM,
        CODE_SIGN_IDENTITY: 'Apple Development',
      })
      assert.deepEqual(settingsOf(signed, 'C4'), {
        PRODUCT_BUNDLE_IDENTIFIER: 'com.facebook.App',
      })
      assert.deepEqual(
        fake.calls
          .filter((call) => path.basename(call.file) === 'plutil')
          .map((call) => call.args.slice(0, 2)),
        [
          ['-convert', 'json'],
          ['-convert', 'xml1'],
        ],
      )
      // The profile was installed for the build, by its UUID, and removed.
      assert.equal(fake.seen[0]!.profiles.length, 2)
      for (const file of fake.seen[0]!.profiles) {
        assert(file.endsWith(`${PROFILE_UUID}.mobileprovision`))
        assert(file.startsWith(userHome))
        assert(!existsSync(file))
      }
      // The builds are where the engine looks, stamped as built here.
      for (const version of ['17.5', '18.6']) {
        const found = findXctestrun(path.join(cache(version), 'DerivedData'))
        assert.equal(
          found,
          path.join(
            cache(version),
            'DerivedData',
            'Build',
            'Products',
            'x.xctestrun',
          ),
        )
        assert(existsSync(path.join(cache(version), '.built-here')))
      }
      assert.equal(events.length, 1)
      assert.equal(events[0]!.buildId, 'b1')
      assert.equal(events[0]!.error, undefined)
      assert.deepEqual(
        events[0]!.builds!.map((build) => build.osVersion),
        ['17.5', '18.6'],
      )
      for (const build of events[0]!.builds!)
        assert.match(build.digest, /^[0-9a-f]{64}$/)
      // The keychain: created, used, taken off the list and deleted; the
      // list is as before, and only list-keychains named the login keychain.
      assert.deepEqual(fake.list(), [LOGIN])
      assert(
        fake.calls.some(
          (call) =>
            call.args[0] === 'delete-keychain' && call.args[1] === keychain,
        ),
      )
      assert(
        fake.calls
          .filter((call) =>
            call.args.some((arg) => arg.includes('login.keychain')),
          )
          .every((call) => call.args[0] === 'list-keychains'),
      )
      assert(!existsSync(keychain))
      // Nothing of the build is left in the scratch directory.
      assert.deepEqual(
        readdirSync(path.join(h.dir, 'tmp')).filter((entry) =>
          entry.startsWith('wda-'),
        ),
        [],
      )
      assert(
        h.lines.some((line) => line.includes('removed the build keychain')),
      )
    } finally {
      if (previous == null) delete process.env.MAESTRO_RUNNER_HOME
      else process.env.MAESTRO_RUNNER_HOME = previous
    }
  })

  it('prepares the shared iPhones that are failed or have no address again once a build is done, and none after a failed build', async () => {
    const listing = {
      devices: [
        {
          ...PHONES[0]!,
          prep: { state: 'failed', step: 'webdriveragent', reason: 'x' },
        },
        {
          ...PHONES[1]!,
          prep: { state: 'ready' },
          address: {
            ipv4: '10.10.6.20',
            source: 'wda',
            readAt: '2026-12-09T00:00:00Z',
          },
        },
        {
          ...PHONES[2]!,
          prep: { state: 'ready', reason: 'Choose an Apple team' },
        },
        {
          ...PHONES[3]!,
          prep: { state: 'failed', step: 'webdriveragent', reason: 'x' },
        },
        PHONES[4]!,
        { ...PHONES[5]!, prep: { state: 'ready' } },
      ],
    }
    const prepares = (home: string): string[] =>
      fakeAdminRequests(home)
        .filter(
          (request) =>
            request.method === 'POST' && request.url.endsWith('/prepare'),
        )
        .map((request) => request.url)
    const built = await wdaHarness('wdaprep')
    setFakeAdminListing(built.h.home, listing)
    await built.h.node.wdaBuild(wdaRequest())
    await built.h.node.wdaIdle()
    // Not UDID-2 (ready, with its address), UDID-4 (not shared), the
    // simulator or the Pixel.
    assert.deepEqual(prepares(built.h.home), [
      '/v1/devices/IPAD-3/prepare',
      '/v1/devices/UDID-1/prepare',
    ])
    const failed = await wdaHarness('wdaprepfail', { fail: 'error: no' })
    setFakeAdminListing(failed.h.home, listing)
    await failed.h.node.wdaBuild(wdaRequest())
    await failed.h.node.wdaIdle()
    assert.deepEqual(prepares(failed.h.home), [])
  })

  it('on Xcode 27 raises the deployment target; a failed build sends xcodebuild’s last lines and leaves nothing behind', async () => {
    const xcode27 = await wdaHarness('wda27', {
      xcodeVersion: 'Xcode 27.0\nBuild version 18A1\n',
    })
    await xcode27.h.node.wdaBuild(wdaRequest())
    await xcode27.h.node.wdaIdle()
    for (const args of xcode27.fake.builds)
      assert.equal(args.at(-1), 'IPHONEOS_DEPLOYMENT_TARGET=15.0')
    const failing = await wdaHarness('wdafail', {
      fail: 'xcodebuild failed (exit 65):\nerror: one\nerror: two',
    })
    await failing.h.node.wdaBuild(wdaRequest('b2'))
    await failing.h.node.wdaIdle()
    assert.equal(failing.events.length, 1)
    assert.equal(failing.events[0]!.buildId, 'b2')
    assert.equal(failing.events[0]!.builds, undefined)
    assert.match(failing.events[0]!.error!, /error: one\nerror: two/)
    assert.deepEqual(failing.fake.list(), [LOGIN])
    for (const file of failing.fake.seen[0]!.profiles) assert(!existsSync(file))
    assert.deepEqual(
      readdirSync(path.join(failing.h.dir, 'tmp')).filter((entry) =>
        entry.startsWith('wda-'),
      ),
      [],
    )
    // A missing project fails before any keychain is made.
    const missing = await wdaHarness('wdamissing')
    rmSync(missing.project, { recursive: true })
    await missing.h.node.wdaBuild(wdaRequest('b3'))
    await missing.h.node.wdaIdle()
    assert.match(
      missing.events[0]!.error!,
      /The engine's WebDriverAgent project was not found at .*drivers\/ios\/WebDriverAgent/,
    )
    // The search list is read for leftovers, and nothing else is run.
    assert.deepEqual(
      missing.fake.calls.map((call) => call.args.join(' ')),
      ['list-keychains -d user'],
    )
    // The master away: the end is logged.
    const away = await wdaHarness('wdaaway')
    const node = new TestDevicesNode({
      dir: away.h.dir,
      engine: (): EngineSupervisor => away.h.engine,
      report: (): boolean => true,
      built: (): boolean => false,
      log: (line): void => {
        away.h.lines.push(line)
      },
      wda: away.fake.tools,
    })
    await node.wdaBuild(wdaRequest('b4'))
    await node.wdaIdle()
    await node.stop()
    assert(away.h.lines.some((line) => /the master is away/.test(line)))
  })

  it('a cleanup that fails after the build is logged, the build’s end still reaches the master, and the node builds again; a build whose end throws is logged, not rejected', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const held = await wdaHarness('wdaheld', {
        removeFails: 'EBUSY: resource busy or locked',
      })
      await held.h.node.wdaBuild(wdaRequest('b5'))
      await held.h.node.wdaIdle()
      assert.equal(held.events.length, 1)
      assert.equal(held.events[0]!.buildId, 'b5')
      assert.equal(held.events[0]!.error, undefined)
      assert.equal(held.events[0]!.builds!.length, 2)
      assert(
        held.h.lines.some((line) =>
          /^WebDriverAgent: removed the build keychain; not removed: the project copy .*wda-[^:]*: EBUSY: resource busy or locked$/.test(
            line,
          ),
        ),
        held.h.lines.join('\n'),
      )
      assert.deepEqual(held.fake.list(), [LOGIN])
      // The node runs on: the next build starts.
      assert.deepEqual(await held.h.node.wdaBuild(wdaRequest('b6')), {
        buildId: 'b6',
        started: true,
      })
      await held.h.node.wdaIdle()
      assert.equal(held.events.length, 2)
      // The master's `built` throws: the build's end is logged.
      const broken = await wdaHarness('wdabroken')
      const node = new TestDevicesNode({
        dir: broken.h.dir,
        engine: (): EngineSupervisor => broken.h.engine,
        report: (): boolean => true,
        built: (): boolean => {
          throw new Error('the link broke')
        },
        log: (line): void => {
          broken.h.lines.push(line)
        },
        wda: broken.fake.tools,
      })
      assert.equal((await node.wdaBuild(wdaRequest('b7'))).started, true)
      await node.wdaIdle()
      assert.equal(
        (await node.wdaBuild(wdaRequest('b8'))).started,
        true,
        'the node builds again',
      )
      await node.wdaIdle()
      await node.stop()
      assert(
        broken.h.lines.some(
          (line) =>
            line ===
            'WebDriverAgent: the build b7 ended with an error: the link broke',
        ),
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(rejections, [])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('a restart in the middle of a build leaves nothing: the next node on the data directory removes its keychain, profile and project copy before any build', async () => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const { h, fake } = await wdaHarness('wdarestart', { hold })
    await h.node.wdaBuild(wdaRequest('cut'))
    await until(() => fake.builds.length > 0, 10_000, 'the build running')
    const keychain = fake.calls
      .find((call) => call.args[0] === 'create-keychain')!
      .args.at(-1)!
    const scratch = path.dirname(keychain)
    const profiles = fake.seen[0]!.profiles
    assert.deepEqual(fake.list(), [LOGIN, keychain])
    assert(profiles.length > 0 && profiles.every((file) => existsSync(file)))
    // The process ends here, its cleanup never run. A new node starts on
    // the same data directory.
    const lines: string[] = []
    const next = new TestDevicesNode({
      dir: h.dir,
      engine: (): EngineSupervisor => h.engine,
      report: (): boolean => true,
      log: (line): void => {
        lines.push(line)
      },
      wda: fake.tools,
    })
    await next.recoverWda()
    assert.deepEqual(fake.list(), [LOGIN])
    assert(!existsSync(keychain))
    assert(!existsSync(scratch))
    for (const file of profiles) assert(!existsSync(file))
    assert(
      lines.some(
        (line) =>
          line.startsWith(
            `WebDriverAgent: an interrupted build left ${scratch}; removed its keychain ${keychain} and its profiles `,
          ) && profiles.every((file) => line.includes(file)),
      ),
      lines.join('\n'),
    )
    await next.stop()
    // The first build's own end, which a real restart never reaches.
    release()
    await h.node.wdaIdle()
    assert.deepEqual(fake.list(), [LOGIN])
  })

  it('an older Mason’s keychain on the search list is removed before the first build, which waits for it; the login keychain and another program’s stay', async () => {
    const { h, fake } = await wdaHarness('wdaorphan')
    // An older Mason's build folder, with no record, and a stage keychain
    // whose folder is gone: both still on the list.
    const older = path.join(
      h.dir,
      'tmp',
      'wda-Old123',
      'mason-stage-wda.keychain-db',
    )
    mkdirSync(path.dirname(older), { recursive: true })
    writeFileSync(older, 'keychain')
    const stage = path.join(h.dir, 'keychains', 'mason-stage-job-1.keychain-db')
    const other = path.join(path.dirname(LOGIN), 'other.keychain-db')
    await fake.tools.run!('/usr/bin/security', [
      'list-keychains',
      '-d',
      'user',
      '-s',
      LOGIN,
      older,
      other,
      stage,
    ])
    // The first build waits for the recovery: no keychain is made before
    // the interrupted build's folder is gone.
    await h.node.wdaBuild(wdaRequest('after'))
    await h.node.wdaIdle()
    const recovered = h.lines.findIndex((line) =>
      line.includes('an interrupted build left'),
    )
    const building = h.lines.findIndex((line) =>
      line.includes('WebDriverAgent: building in the keychain'),
    )
    assert(recovered >= 0 && building > recovered, h.lines.join('\n'))
    assert.deepEqual(fake.list(), [LOGIN, other])
    assert(!existsSync(path.dirname(older)))
    assert(
      h.lines.includes(
        `WebDriverAgent: removed the orphaned keychain ${stage} from the search list`,
      ),
      h.lines.join('\n'),
    )
    assert(
      h.lines.includes(
        `WebDriverAgent: an interrupted build left ${path.dirname(older)}; removed its keychain ${older}`,
      ),
    )
    // Once per node: the next build does not recover again.
    await h.node.recoverWda()
    await h.node.wdaBuild(wdaRequest('again'))
    await h.node.wdaIdle()
    assert.deepEqual(fake.list(), [LOGIN, other])
    assert.equal(
      h.lines.filter((line) => line.includes('an interrupted build left'))
        .length,
      1,
    )
  })

  it('a security call that never answers fails the build within its limit, with the SecurityAgent error sent to the master', async () => {
    const limits = { ...stageKeychainLimits }
    stageKeychainLimits.callMs = 100
    stageKeychainLimits.slowMs = 200
    try {
      const { h, fake, events } = await wdaHarness('wdawedged', {
        hangOn: 'create-keychain',
      })
      const started = Date.now()
      await h.node.wdaBuild(wdaRequest('wedged'))
      await h.node.wdaIdle()
      assert(Date.now() - started < 5000)
      assert.equal(events.length, 1)
      assert.equal(
        events[0]!.error,
        'security create-keychain did not answer in 0.2 s: the keychain is waiting for a GUI prompt (SecurityAgent); a locked keychain is on the search list',
      )
      assert.equal(fake.builds.length, 0)
      assert.deepEqual(fake.list(), [LOGIN])
      assert.deepEqual(
        readdirSync(path.join(h.dir, 'tmp')).filter((entry) =>
          entry.startsWith('wda-'),
        ),
        [],
      )
    } finally {
      Object.assign(stageKeychainLimits, limits)
    }
  })

  it('a stop ends a running build and waits for its cleanup, and a stopping node starts no build', async () => {
    const never = new Promise<void>(() => undefined)
    const { h, fake, events } = await wdaHarness('wdastop', { hold: never })
    await h.node.wdaBuild(wdaRequest('stopped'))
    await until(() => fake.builds.length > 0, 10_000, 'the build running')
    assert.equal(h.node.wdaBusy(), true)
    const keychain = fake.calls
      .find((call) => call.args[0] === 'create-keychain')!
      .args.at(-1)!
    await h.node.stop()
    assert.equal(h.node.wdaBusy(), false)
    assert.deepEqual(fake.list(), [LOGIN])
    assert(!existsSync(path.dirname(keychain)))
    for (const file of fake.seen[0]!.profiles) assert(!existsSync(file))
    assert.equal(events.length, 1)
    assert.equal(events[0]!.error, 'The node is stopping')
    assert(
      h.lines.includes(
        'WebDriverAgent: removed the build keychain, the installed profile and the project copy',
      ),
    )
    assert.deepEqual(await h.node.wdaBuild(wdaRequest('late')), {
      buildId: 'late',
      started: false,
      error: 'w is stopping',
    })
  })

  it('answers started: false while a build runs, on a node that is not a Mac, with no engine or no shared iPhone', async () => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const busy = await wdaHarness('wdabusy', { hold })
    assert.equal(
      (await busy.h.node.wdaBuild(wdaRequest('first'))).started,
      true,
    )
    assert.deepEqual(await busy.h.node.wdaBuild(wdaRequest('second')), {
      buildId: 'second',
      started: false,
      error: 'A WebDriverAgent build is already running on w',
      running: 'first',
    })
    release()
    await busy.h.node.wdaIdle()
    assert.deepEqual(
      busy.events.map((event) => event.buildId),
      ['first'],
    )
    const linux = await wdaHarness('wdalinux', { platform: 'linux' })
    assert.deepEqual(await linux.h.node.wdaBuild(wdaRequest()), {
      buildId: 'b1',
      started: false,
      error: 'WebDriverAgent builds on macOS only, and w is not a Mac',
    })
    // Nothing shared but the Pixel.
    await linux.h.node.apply(
      config(2, { devices: [{ id: 'pixel-6', offered: true }] }),
    )
    const pixelOnly = new TestDevicesNode({
      dir: linux.h.dir,
      engine: (): EngineSupervisor => linux.h.engine,
      report: (): boolean => true,
      log: (): void => {},
      wda: { ...linux.fake.tools, platform: 'darwin' },
    })
    assert.match(
      (await pixelOnly.wdaBuild(wdaRequest())).error!,
      /shares no iPhone it can see/,
    )
    pixelOnly.stop()
    const noEngine = new TestDevicesNode({
      dir: linux.h.dir,
      engine: (): undefined => undefined,
      report: (): boolean => true,
      log: (): void => {},
      wda: { platform: 'darwin' },
    })
    assert.match(
      (await noEngine.wdaBuild(wdaRequest())).error!,
      /runs no engine/,
    )
    noEngine.stop()
    // Through the link methods, as the master asks.
    const methods = linux.h.node.methods()
    assert.equal(
      (
        (await methods.requests!['testDevices.wdaBuild']!(
          wdaRequest('linked'),
          undefined as never,
        )) as { started: boolean }
      ).started,
      false,
    )
  })

  it('finds the engine’s project from its binary’s real path, never MAESTRO_RUNNER_HOME, and refuses a binary outside a bin directory', () => {
    const dir = root('wda-project-')
    mkdirSync(path.join(dir, 'release', 'bin'), { recursive: true })
    writeFileSync(path.join(dir, 'release', 'bin', 'mason-engine'), '')
    mkdirSync(path.join(dir, 'links'), { recursive: true })
    symlinkSync(
      path.join(dir, 'release', 'bin', 'mason-engine'),
      path.join(dir, 'links', 'mason-engine'),
    )
    assert.equal(
      wdaProject(path.join(dir, 'links', 'mason-engine')),
      path.join(dir, 'release', 'drivers', 'ios', 'WebDriverAgent'),
    )
    writeFileSync(path.join(dir, 'links', 'plain-engine'), '')
    assert.throws(() => wdaProject(path.join(dir, 'links', 'plain-engine')), {
      message: `The engine's WebDriverAgent project was not found: ${path.join(dir, 'links', 'plain-engine')} is not in a bin directory`,
    })
    // A path that does not exist is judged as written.
    assert.equal(
      wdaProject('/nowhere/bin/mason-engine'),
      '/nowhere/drivers/ios/WebDriverAgent',
    )
    assert.equal(
      wdaCacheName('18.6', TEAM, BUNDLE),
      `device-ios18.6-team${TEAM}-bundle${BUNDLE}`,
    )
    assert.equal(parseXcodeMajor('Xcode 26.6\nBuild version 17E100'), 26)
    assert.equal(parseXcodeMajor('Build version 1\nXcode 27.0'), 27)
    assert.equal(parseXcodeMajor('Xcode beta'), 0)
    assert.equal(parseXcodeMajor(''), 0)
    const base = {
      project: '/p/WebDriverAgent.xcodeproj',
      udid: 'U',
      derivedData: '/d',
      keychain: '/k',
    }
    assert(
      !wdaBuildArguments({ ...base, xcodeMajor: 0 }).some((arg) =>
        arg.startsWith('IPHONEOS_DEPLOYMENT_TARGET'),
      ),
    )
    assert.equal(
      wdaBuildArguments({ ...base, xcodeMajor: 27 }).at(-1),
      'IPHONEOS_DEPLOYMENT_TARGET=15.0',
    )
    assert.equal(findXctestrun(path.join(dir, 'none')), undefined)
    assert.throws(
      () =>
        signWdaTargets(
          { objects: {} },
          { team: TEAM, bundleId: BUNDLE, profileName: 'p' },
        ),
      /no WebDriverAgentRunner target/,
    )
  })

  it('runs xcodebuild with its output in the build log, and a failure carries the last lines', async () => {
    const dir = root('wda-xcodebuild-')
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(
      path.join(bin, 'xcodebuild'),
      [
        '#!/bin/sh',
        'if [ "$1" = "-version" ]; then echo "Xcode 26.6"; exit 0; fi',
        'echo "building $*"',
        'if [ "$1" = "fail" ]; then echo "error: it broke" >&2; exit 65; fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    process.env.PATH = `${bin}:${previous ?? ''}`
    try {
      assert.match(await runXcodebuild(['-version']), /Xcode 26\.6/)
      const log = path.join(dir, 'build.log')
      assert.equal(await runXcodebuild(['build-for-testing'], log), '')
      assert.match(readFileSync(log, 'utf8'), /building build-for-testing/)
      assert.equal(mode(log), 0o600)
      await assert.rejects(runXcodebuild(['fail'], log), {
        message: 'xcodebuild failed (exit 65):\nbuilding fail\nerror: it broke',
      })
      await assert.rejects(runXcodebuild(['fail']))
    } finally {
      process.env.PATH = previous
    }
  })
})

/**
 * A node over an in-process engine whose `GET /v1/devices` can be held
 * open, on fake timers and a fake clock: each listing's start and end, and
 * each report, at the clock's time.
 */
function loopHarness(): {
  node: TestDevicesNode
  events: string[]
  listings: () => number
  reports: Array<{ at: number; devices: string[]; shapedOn: number[] }>
  hold: (on: boolean) => void
  release: () => void
  shapedOn: { value: number[] }
} {
  const dir = root('td-loop-')
  const events: string[] = []
  const reports: Array<{ at: number; devices: string[]; shapedOn: number[] }> =
    []
  let started = 0
  let holding = false
  const held: Array<() => void> = []
  const shapedOn = { value: [] as number[] }
  const engine = {
    name: 'w',
    home: path.join(dir, 'engine-home'),
    status: () => ({ state: 'running' }),
    admin: async (
      method: string,
      requestPath: string,
    ): Promise<{ status: number; body: string }> => {
      if (method !== 'GET' || requestPath !== '/v1/devices')
        return { status: 404, body: '' }
      const n = ++started
      events.push(`list ${n} start ${Date.now()}`)
      if (holding) await new Promise<void>((resolve) => held.push(resolve))
      events.push(`list ${n} end ${Date.now()}`)
      return {
        status: 200,
        body: JSON.stringify({ devices: [{ id: 'w-1@w', platform: 'mock' }] }),
      }
    },
  } as unknown as EngineSupervisor
  const node = new TestDevicesNode({
    dir,
    engine: (): EngineSupervisor => engine,
    report: (devices): boolean => {
      reports.push({
        at: Date.now(),
        devices: devices.map((d) => d.id),
        shapedOn: [...shapedOn.value],
      })
      events.push(`report ${Date.now()}`)
      return true
    },
    log: (line): void => {
      events.push(line)
    },
    shapedOn: (): number[] => shapedOn.value,
  })
  return {
    node,
    events,
    listings: () => started,
    reports,
    hold: (on): void => {
      holding = on
    },
    release: (): void => {
      for (const resolve of held.splice(0)) resolve()
    },
    shapedOn,
  }
}

/** Lets the node's promises settle (setImmediate is not faked). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++)
    await new Promise((resolve) => setImmediate(resolve))
}

describe("A node's discovery loop", function () {
  const nodes: TestDevicesNode[] = []
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  })
  afterEach(async () => {
    for (const node of nodes.splice(0)) await node.stop()
    mock.timers.reset()
  })
  const start = (): ReturnType<typeof loopHarness> => {
    const h = loopHarness()
    nodes.push(h.node)
    return h
  }
  const tick = async (ms: number): Promise<void> => {
    mock.timers.tick(ms)
    await settle()
  }

  it('waits 10 seconds after each listing finishes, however long the listing took', async () => {
    assert.equal(DISCOVERY_MS, 10_000)
    const h = start()
    h.node.ready()
    await settle()
    assert.equal(h.listings(), 1)
    assert.equal(h.reports.length, 1)
    await tick(DISCOVERY_MS - 1)
    assert.equal(h.listings(), 1)
    h.hold(true)
    await tick(1)
    assert.equal(h.listings(), 2, 'the next listing, 10 s after the first')
    // Held open for 4 seconds: no other listing starts meanwhile.
    await tick(4000)
    assert.equal(h.listings(), 2)
    h.hold(false)
    h.release()
    await settle()
    await tick(DISCOVERY_MS - 1)
    assert.equal(h.listings(), 2, 'the full 10 s after the held listing')
    await tick(1)
    assert.equal(h.listings(), 3)
    // An unchanged listing with no force sends no report.
    assert.equal(h.reports.length, 1)
    assert.deepEqual(h.events.slice(0, 4), [
      'list 1 start 1000000',
      'list 1 end 1000000',
      'report 1000000',
      'list 2 start 1010000',
    ])
    assert.ok(h.events.includes('list 2 end 1014000'))
    assert.ok(h.events.includes('list 3 start 1024000'))
  })

  it('joins a listing in flight for linkUp and reportNow, and still sends their reports', async () => {
    const h = start()
    h.node.ready()
    await settle()
    assert.equal(h.reports.length, 1)
    h.hold(true)
    await tick(DISCOVERY_MS)
    assert.equal(h.listings(), 2)
    h.node.linkUp()
    h.node.reportNow()
    await tick(1000)
    assert.equal(h.listings(), 2, 'no second listing beside the one in flight')
    // shapedOn changes while the listing is in flight: the report reads it after.
    h.shapedOn.value = [7]
    h.release()
    await settle()
    assert.equal(h.listings(), 2)
    // The loop's report carries the new shapedOn and linkUp's goes though
    // it reads the same; reportNow's reads the same too and does not go.
    assert.equal(h.reports.length, 3)
    assert.deepEqual(
      h.reports.map((r) => r.shapedOn),
      [[], [7], [7]],
    )
    h.hold(false)
    await tick(DISCOVERY_MS - 1)
    assert.equal(h.listings(), 2)
    await tick(1)
    assert.equal(h.listings(), 3, 'the timer re-armed from that listing’s end')
    assert.equal(h.reports.length, 3)
  })

  it('reports the shapedOn read after the listing, not before', async () => {
    const h = start()
    h.node.ready()
    await settle()
    h.hold(true)
    h.node.reportNow()
    await settle()
    assert.equal(
      h.listings(),
      2,
      'reportNow with nothing in flight lists at once',
    )
    h.shapedOn.value = [3]
    h.release()
    await settle()
    assert.equal(h.reports.length, 2)
    assert.deepEqual(h.reports[1]?.shapedOn, [3])
    // A second reportNow with the same shapedOn sends nothing new.
    h.hold(false)
    h.node.reportNow()
    await settle()
    assert.equal(h.listings(), 3)
    assert.equal(h.reports.length, 2)
  })

  it('lists at once for linkUp with nothing in flight, and re-arms from that listing’s end', async () => {
    const h = start()
    h.node.ready()
    await settle()
    await tick(6000)
    h.node.linkUp()
    await settle()
    assert.equal(h.listings(), 2)
    assert.equal(h.reports.length, 2, 'linkUp reports an unchanged listing')
    // The timer armed by the first listing (due at 10 s) was cancelled.
    await tick(DISCOVERY_MS - 1)
    assert.equal(h.listings(), 2)
    await tick(1)
    assert.equal(h.listings(), 3)
  })

  it('lists nothing and fires no timer after stop', async () => {
    const h = start()
    h.node.ready()
    await settle()
    h.hold(true)
    await tick(DISCOVERY_MS)
    assert.equal(h.listings(), 2)
    await h.node.stop()
    h.release()
    await settle()
    assert.equal(
      h.reports.length,
      1,
      'a listing that ends after stop is not reported',
    )
    h.node.linkUp()
    h.node.reportNow()
    h.node.ready()
    await tick(DISCOVERY_MS * 3)
    assert.equal(h.listings(), 2)
    assert.equal(h.reports.length, 1)
  })

  it('before ready: reportNow does nothing, linkUp lists once with force and arms no timer; ready starts the loop', async () => {
    const h = start()
    h.node.reportNow()
    await tick(DISCOVERY_MS * 2)
    assert.equal(h.listings(), 0)
    assert.equal(h.reports.length, 0)
    h.node.linkUp()
    await settle()
    assert.equal(h.listings(), 1)
    assert.equal(h.reports.length, 1)
    h.node.linkUp()
    await settle()
    assert.equal(
      h.reports.length,
      2,
      'linkUp reports even an unchanged listing',
    )
    await tick(DISCOVERY_MS * 3)
    assert.equal(h.listings(), 2, 'no timer before ready')
    h.hold(true)
    h.node.linkUp()
    await settle()
    assert.equal(h.listings(), 3)
    // ready joins the listing in flight and arms the timer from its end.
    h.node.ready()
    await tick(3000)
    assert.equal(h.listings(), 3)
    h.hold(false)
    h.release()
    await settle()
    await tick(DISCOVERY_MS - 1)
    assert.equal(h.listings(), 3)
    await tick(1)
    assert.equal(h.listings(), 4)
  })

  it('says a listing that cannot be reported, and keeps the loop going', async () => {
    const h = start()
    const node = new TestDevicesNode({
      dir: root('td-loop-throw-'),
      engine: (): EngineSupervisor =>
        ({
          name: 'w',
          home: '/nonexistent',
          status: () => ({ state: 'running' }),
          admin: async () => ({
            status: 200,
            body: JSON.stringify({ devices: [{ id: 'w-1@w' }] }),
          }),
        }) as unknown as EngineSupervisor,
      report: (): boolean => {
        throw new Error('the link broke')
      },
      log: (line): void => {
        h.events.push(line)
      },
    })
    nodes.push(node)
    node.ready()
    await settle()
    await tick(DISCOVERY_MS)
    assert.equal(
      h.events.filter((line) =>
        line.includes('the devices could not be reported: the link broke'),
      ).length,
      2,
    )

    // A listing that throws is said the same way, and the loop goes on.
    let reads = 0
    const broken = new TestDevicesNode({
      dir: root('td-loop-read-'),
      engine: (): EngineSupervisor =>
        ({
          name: 'w',
          home: '/nonexistent',
          status: () => {
            reads++
            throw new Error('the engine vanished')
          },
        }) as unknown as EngineSupervisor,
      report: (): boolean => true,
      log: (line): void => {
        h.events.push(line)
      },
    })
    nodes.push(broken)
    broken.ready()
    await settle()
    await tick(DISCOVERY_MS)
    assert.equal(reads, 2)
    assert.equal(
      h.events.filter((line) =>
        line.includes('the devices could not be reported: the engine vanished'),
      ).length,
      2,
    )
  })
})
