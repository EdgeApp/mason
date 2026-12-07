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
import { afterEach, describe, it } from 'mocha'
import type {
  AdbStatus,
  DiscoveredDevice,
  TestDevicesConfig,
  TestDevicesSeed,
  WdaBuildRequest,
  WdaBuilt,
} from '../shared/api/testDevices.js'
import {
  fakeAdminRequests,
  fakeEndedLeases,
  fakeEngineBinary,
  fakeEngineStarts,
  setFakeAdminListing,
  setFakeAdminListingBody,
} from '../test/fakeEngine.js'
import { EngineSupervisor } from './engine.js'
import type { InstalledXcode } from './xcodeChoice.js'
import { platformOs } from '../worker/baseInventory.js'
import { defaultSources, writeMarker } from '../worker/tools/common.js'
import { lockToolsDir } from '../worker/tools/lock.js'
import type { AdbRun } from './adb.js'
import {
  type AdbTools,
  adbDirectory,
  ownDevices,
  findXctestrun,
  parseXcodeMajor,
  RESTART_ADB_MS,
  runXcodebuild,
  seedConfig,
  signWdaTargets,
  TestDevicesNode,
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
  /** The adb each report carried. */
  adbReports: Array<AdbStatus | undefined>
  lines: string[]
  /** Whether reports reach the master (the link is up). */
  linked: { up: boolean }
}

const running: Harness[] = []
afterEach(async () => {
  for (const h of running.splice(0)) {
    h.node.stop()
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
    /** The node's adb tools, given its data directory. */
    adb?: (dir: string) => AdbTools
    reportRefreshMs?: number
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
  const adbReports: Array<AdbStatus | undefined> = []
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
    report: (devices, adb): boolean => {
      if (!linked.up) return false
      reports.push(devices)
      adbReports.push(adb)
      return true
    },
    log: (line): void => {
      lines.push(line)
    },
    discoveryMs: 100,
    firstListingMs: 2000,
    ...(options.reportRefreshMs == null
      ? {}
      : { reportRefreshMs: options.reportRefreshMs }),
    ...(options.built == null ? {} : { built: options.built }),
    ...(options.wda == null ? {} : { wda: options.wda }),
    ...(options.adb == null ? {} : { adb: options.adb(dir) }),
  })
  holder.node = node
  const h = { dir, home, engine, node, reports, adbReports, lines, linked }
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
            shaping: SHAPING,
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
          shaping: { ROUTER_TOKEN: 'router-secret' },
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
      path.join(secrets, 'shaping.json'),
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
          trafficShaping: SHAPING,
          leaseMax: '1800s',
        },
        { id: 'mac', name: 'Screen' },
      ],
      engine: {
        leaseMax: '28800s',
        reservationLead: '86400s',
        wda: { teamId: 'ABCDE12345', bundleId: 'test.mason.wda' },
      },
      secretsFile: path.join(secrets, 'shaping.json'),
      installApp: { allowHosts: ['builds.example.test'] },
      ai: {
        jevKeyFile: path.join(secrets, 'jev.key'),
        anthropicKeyFile: path.join(secrets, 'anthropic.key'),
        maxBudgetUsdPerCall: 0.5,
      },
    })
    assert.deepEqual(json(path.join(secrets, 'shaping.json')), {
      ROUTER_TOKEN: 'router-secret',
    })
    assert.equal(readFileSync(path.join(secrets, 'jev.key'), 'utf8'), 'jev-key')
    assert.deepEqual(json(path.join(h.home, 'computer.json')), {
      vncPassword: 'vnc-pw',
      macosPassword: 'mac-pw',
    })
    const state = readFileSync(
      path.join(testDevicesDir(h.dir), 'state.json'),
      'utf8',
    )
    for (const secret of ['vnc-pw', 'mac-pw', 'router-secret', 'jev-key'])
      assert(!state.includes(secret), secret)
    // config.json names the secrets and holds none of them.
    assert(!readFileSync(configFile, 'utf8').includes('router-secret'))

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
    for (const file of ['shaping.json', 'jev.key', 'anthropic.key'])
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

  it('reports an unchanged listing again once REPORT_REFRESH_MS has passed, so the master’s last-seen time stays fresh', async () => {
    const h = await harness('refresh', {
      reportRefreshMs: 1000,
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [{ id: 'w-1@${name}', platform: 'mock' }],
        }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    const first = Date.now()
    // Polled every 100 ms, but not reported again before the refresh.
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(h.reports.length, 1)
    await until(() => h.reports.length >= 2, 5000, 'the refreshed report')
    assert(Date.now() - first >= 800)
    assert.deepEqual(h.reports[1], h.reports[0])
    assert.deepEqual(h.reports[1], [{ id: 'w-1', platform: 'mock' }])
  })

  it('U28 reports each device’s ready and statusMessage, and a readiness change is a new report', async () => {
    const message = 'Allow USB debugging on the phone (tap Always allow)'
    const h = await harness('readiness', {
      before: ({ home }) =>
        setFakeAdminListing(home, {
          devices: [
            {
              id: 'RFCW208HXPL@${name}',
              platform: 'android',
              kind: 'device',
              state: 'unauthorized',
              ready: false,
              statusMessage: message,
            },
          ],
        }),
    })
    await until(() => h.reports.length >= 1, 10_000, 'the first report')
    assert.deepEqual(h.reports[0], [
      {
        id: 'RFCW208HXPL',
        platform: 'android',
        kind: 'device',
        state: 'unauthorized',
        ready: false,
        statusMessage: message,
      },
    ])
    setFakeAdminListing(h.home, {
      devices: [
        {
          id: 'RFCW208HXPL@w',
          platform: 'android',
          kind: 'device',
          model: 'SM-S911U',
          state: 'device',
          ready: true,
        },
      ],
    })
    await until(() => h.reports.length === 2, 5000, 'the ready report')
    assert.deepEqual(h.reports[1], [
      {
        id: 'RFCW208HXPL',
        platform: 'android',
        kind: 'device',
        model: 'SM-S911U',
        state: 'device',
        ready: true,
      },
    ])
    // Only ready changing is still a change.
    setFakeAdminListing(h.home, {
      devices: [
        {
          id: 'RFCW208HXPL@w',
          platform: 'android',
          kind: 'device',
          model: 'SM-S911U',
          state: 'device',
          ready: false,
        },
      ],
    })
    await until(() => h.reports.length === 3, 5000, 'the not-ready report')
    assert.equal(h.reports[2]?.[0]?.ready, false)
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
    setFakeAdminListingBody(h.home, undefined)
    setFakeAdminListing(h.home, { devices: [{ id: 'w-1@${name}' }] })
    await until(() => h.reports.length === 1, 5000, 'the report after')
    assert.deepEqual(h.reports[0], [{ id: 'w-1' }])
    // Unreadable again: said again, once.
    setFakeAdminListingBody(h.home, 'not json')
    await until(() => said() === 2 || undefined, 5000, 'the second line')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(said(), 2)
    assert.equal(h.reports.length, 1)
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
          { id: 'w-1', shaping: SHAPING, offered: true },
          { id: 'mac', offered: true },
        ],
        secrets: {
          shaping: { ROUTER_TOKEN: 'router-secret' },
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
    assert.deepEqual(json(path.join(h.home, 'config.json')), { hubDevices: [] })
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
  /** Every `xcodebuild` call, with the `DEVELOPER_DIR` it was given. */
  xcodebuilds: Array<{ args: string[]; developerDir?: string }>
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
    /** The installed Xcodes; by default Xcode 26.6 with the iPhoneOS 26.6 SDK. */
    xcodes?: InstalledXcode[]
  } = {},
): FakeTools {
  const calls: FakeTools['calls'] = []
  const builds: string[][] = []
  const xcodebuilds: FakeTools['xcodebuilds'] = []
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
    xcodebuilds,
    seen,
    list: () => list,
    tools: {
      platform: options.platform ?? 'darwin',
      xcodes: async (): Promise<InstalledXcode[]> =>
        options.xcodes ?? [XCODE_26_6],
      userHome,
      remove: (target): void => {
        if (options.removeFails != null) throw new Error(options.removeFails)
        rmSync(target, { recursive: true, force: true })
      },
      run: async (file, args): Promise<string> => {
        calls.push({ file, args: [...args] })
        if (path.basename(file) !== 'security') return ''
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
      xcodebuild: async (args, _log, env): Promise<string> => {
        xcodebuilds.push({
          args,
          ...(env?.DEVELOPER_DIR == null
            ? {}
            : { developerDir: env.DEVELOPER_DIR }),
        })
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
        await options.hold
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

/** An installed Xcode as `installedXcodes` lists it. */
function xcode(version: string, sdk: string, beta = false): InstalledXcode {
  const app = `/Applications/Xcode-${version}${beta ? '-beta' : ''}.app`
  return {
    name: `Xcode ${version}${beta ? ' beta' : ''}`,
    version,
    path: app,
    beta,
    sdk,
    developerDir: `${app}/Contents/Developer`,
  }
}
const XCODE_26_6 = xcode('26.6', '26.6')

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
      // The engine already runs with the default fake Xcode, as after an
      // earlier build: choosing it again restarts nothing.
      mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
      writeFileSync(
        path.join(testDevicesDir(dir), 'xcode.json'),
        JSON.stringify({ developerDir: XCODE_26_6.developerDir }),
      )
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
      xcodebuild: async (args, log, env) =>
        await holder.fake!.tools.xcodebuild!(args, log, env),
      xcodes: async () => await holder.fake!.tools.xcodes!(),
      remove: (target) => {
        holder.fake!.tools.remove!(target)
      },
      // The fake Xcodes are not on disk.
      developerDirExists: () => true,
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

  it('builds with the newest Xcode covering the shared iPhones, never xcode-select: DEVELOPER_DIR on every xcodebuild, named first in the log and in the end; the engine restarts with it and xcode.json keeps it', async () => {
    const { h, fake, events } = await wdaHarness('wdaxcode', {
      xcodes: [xcode('26.6', '26.5'), xcode('27.1', '27.1')],
    })
    const starts = fakeEngineStarts(h.home).length
    await h.node.wdaBuild(wdaRequest())
    await h.node.wdaIdle()
    // Build again at once, while the engine restarts with the new Xcode:
    // the build waits for its listing instead of finding no iPhone.
    assert.equal(fakeEngineStarts(h.home).length, starts)
    assert.deepEqual(await h.node.wdaBuild(wdaRequest('b1-again')), {
      buildId: 'b1-again',
      started: true,
    })
    await h.node.wdaIdle()
    const chosen = '/Applications/Xcode-27.1.app/Contents/Developer'
    // `-version` and both builds, each with the chosen DEVELOPER_DIR.
    assert.deepEqual(
      fake.xcodebuilds.map((call) => [call.args[0], call.developerDir]),
      [
        ['-version', chosen],
        ['build-for-testing', chosen],
        ['build-for-testing', chosen],
        ['-version', chosen],
        ['build-for-testing', chosen],
        ['build-for-testing', chosen],
      ],
    )
    assert(
      !fake.calls.some((call) => path.basename(call.file) === 'xcode-select'),
    )
    const wda = h.lines.filter((line) => line.startsWith('WebDriverAgent:'))
    assert.equal(
      wda[0],
      'WebDriverAgent: building with Xcode 27.1 (/Applications/Xcode-27.1.app, iPhoneOS SDK 27.1) for iOS 17.5, 18.6',
    )
    assert.equal(events.length, 2)
    assert.equal(events[0]!.error, undefined)
    assert.equal(events[0]!.xcode, 'Xcode 27.1')
    // Its listing shows no lease: the engine restarts with it at once.
    await until(
      () => fakeEngineStarts(h.home).length === starts + 1,
      20_000,
      'the restart',
    )
    assert.equal(fakeEngineStarts(h.home).at(-1)!.developerDir, chosen)
    assert.equal(h.engine.xcodeDeveloperDir, chosen)
    assert(h.lines.includes(`engine: restarting with DEVELOPER_DIR=${chosen}`))
    const saved = json(path.join(testDevicesDir(h.dir), 'xcode.json'))
    assert.equal(saved.name, 'Xcode 27.1')
    assert.equal(saved.developerDir, chosen)
    // The same choice again restarts nothing.
    assert.equal(events[1]!.xcode, 'Xcode 27.1')
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(fakeEngineStarts(h.home).length, starts + 1)
  })

  it('with no Xcode that builds for every shared iPhone, the build ends at once naming the Xcode each iOS needs, and nothing runs', async () => {
    const { h, fake, events } = await wdaHarness('wdanoxcode', {
      xcodes: [xcode('16.4', '18.5')],
    })
    const starts = fakeEngineStarts(h.home).length
    await h.node.wdaBuild(wdaRequest())
    await h.node.wdaIdle()
    assert.equal(events.length, 1)
    assert.equal(
      events[0]!.error,
      'No Xcode on w builds for iOS 18.6: install an Xcode with the iPhoneOS 18.6 SDK or newer (Settings → Nodes)',
    )
    assert.equal(events[0]!.xcode, undefined)
    assert.equal(events[0]!.builds, undefined)
    assert.deepEqual(fake.xcodebuilds, [])
    assert.deepEqual(fake.calls, [])
    // The engine keeps the Xcode it had.
    assert.equal(
      json(path.join(testDevicesDir(h.dir), 'xcode.json')).developerDir,
      XCODE_26_6.developerDir,
    )
    assert.equal(h.engine.xcodeDeveloperDir, XCODE_26_6.developerDir)
    assert.equal(fakeEngineStarts(h.home).length, starts)
  })

  it('a build that fails with a newer Xcode leaves the engine, and xcode.json, with the Xcode before', async () => {
    const { h, events } = await wdaHarness('wdafailxcode', {
      xcodes: [XCODE_26_6, xcode('27.1', '27.1')],
      fail: 'xcodebuild failed (exit 65):\nerror: it broke',
    })
    const starts = fakeEngineStarts(h.home).length
    await h.node.wdaBuild(wdaRequest())
    await h.node.wdaIdle()
    assert.equal(events.length, 1)
    assert.equal(events[0]!.xcode, 'Xcode 27.1')
    assert.equal(events[0]!.builds, undefined)
    assert.match(events[0]!.error!, /error: it broke/)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(fakeEngineStarts(h.home).length, starts)
    assert.equal(h.engine.xcodeDeveloperDir, XCODE_26_6.developerDir)
    assert.equal(
      json(path.join(testDevicesDir(h.dir), 'xcode.json')).developerDir,
      XCODE_26_6.developerDir,
    )
  })

  it('defers a new Xcode while the engine lists a lease, applies it at the first poll without one, and applies xcode.json at start', async () => {
    const leased = PHONES.map((phone) =>
      phone.id === 'UDID-1' ? { ...phone, lease: { holder: 'tester' } } : phone,
    )
    const { h, events } = await wdaHarness('wdadefer', {
      xcodes: [xcode('27.1', '27.1')],
    })
    setFakeAdminListing(h.home, { devices: leased })
    // The poll reads the lease before the build ends.
    await new Promise((resolve) => setTimeout(resolve, 400))
    const starts = fakeEngineStarts(h.home).length
    await h.node.wdaBuild(wdaRequest())
    await h.node.wdaIdle()
    assert.equal(events[0]!.xcode, 'Xcode 27.1')
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(fakeEngineStarts(h.home).length, starts)
    assert.equal(h.engine.xcodeDeveloperDir, XCODE_26_6.developerDir)
    assert.equal(
      json(path.join(testDevicesDir(h.dir), 'xcode.json')).name,
      'Xcode 27.1',
    )
    // The lease ends: the next poll restarts the engine with it.
    setFakeAdminListing(h.home, { devices: PHONES })
    const chosen = '/Applications/Xcode-27.1.app/Contents/Developer'
    await until(
      () => fakeEngineStarts(h.home).length === starts + 1,
      20_000,
      'the deferred restart',
    )
    assert.equal(fakeEngineStarts(h.home).at(-1)!.developerDir, chosen)
    // A later masond start applies xcode.json before the engine starts.
    const again = await harness('wdadefer-again', {
      before: ({ dir }) => {
        mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
        writeFileSync(
          path.join(testDevicesDir(dir), 'xcode.json'),
          JSON.stringify({ developerDir: chosen }),
        )
      },
      wda: { developerDirExists: (dir) => dir === chosen },
    })
    assert.equal(fakeEngineStarts(again.home)[0]!.developerDir, chosen)
    assert.equal(again.engine.xcodeDeveloperDir, chosen)
    // An Xcode removed since is not applied: the engine keeps masond's own.
    const removed = path.join(
      root('xcode-gone-'),
      'Xcode.app/Contents/Developer',
    )
    const gone = await harness('wdadefer-gone', {
      before: ({ dir }) => {
        mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
        writeFileSync(
          path.join(testDevicesDir(dir), 'xcode.json'),
          JSON.stringify({ developerDir: removed }),
        )
      },
    })
    assert.equal(gone.engine.xcodeDeveloperDir, undefined)
    assert(
      gone.lines.includes(
        `WebDriverAgent: the saved Xcode ${removed} is gone; the engine runs with masond's own until the next build chooses again`,
      ),
    )
    // One that is on disk is applied by the default check.
    const real = root('xcode-real-')
    const present = await harness('wdadefer-present', {
      before: ({ dir }) => {
        mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
        writeFileSync(
          path.join(testDevicesDir(dir), 'xcode.json'),
          JSON.stringify({ developerDir: real }),
        )
      },
    })
    assert.equal(present.engine.xcodeDeveloperDir, real)
    // A file that does not read as a choice changes nothing.
    for (const [name, text] of [
      ['bad', '{'],
      ['empty', '{"developerDir":""}'],
    ] as const) {
      const other = await harness(`wdadefer-${name}`, {
        before: ({ dir }) => {
          mkdirSync(testDevicesDir(dir), { recursive: true, mode: 0o700 })
          writeFileSync(path.join(testDevicesDir(dir), 'xcode.json'), text)
        },
      })
      assert.equal(other.engine.xcodeDeveloperDir, undefined)
    }
  })

  it('reads the engine’s listing again when the build ends: a lease granted in its last seconds defers the new Xcode', async () => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const { h, fake, events } = await wdaHarness('wdafresh', {
      xcodes: [xcode('27.1', '27.1')],
      hold,
    })
    const starts = fakeEngineStarts(h.home).length
    await h.node.wdaBuild(wdaRequest())
    await until(() => fake.builds.length > 0, 20_000, 'the build')
    // The polls meanwhile list no lease; one is granted as the build ends.
    await new Promise((resolve) => setTimeout(resolve, 300))
    setFakeAdminListing(h.home, {
      devices: PHONES.map((phone) =>
        phone.id === 'UDID-1'
          ? { ...phone, lease: { holder: 'tester' } }
          : phone,
      ),
    })
    release()
    await h.node.wdaIdle()
    assert.equal(events[0]!.xcode, 'Xcode 27.1')
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(fakeEngineStarts(h.home).length, starts)
    assert.equal(h.engine.xcodeDeveloperDir, XCODE_26_6.developerDir)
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
    assert.equal(missing.fake.calls.length, 0)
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
    node.stop()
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
      node.stop()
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
        'if [ "$1" = "-version" ]; then echo "Xcode 26.6 in ${DEVELOPER_DIR:-none}"; exit 0; fi',
        'echo "building $* in ${DEVELOPER_DIR:-none}"',
        'if [ "$1" = "fail" ]; then echo "error: it broke" >&2; exit 65; fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    const developerDir = process.env.DEVELOPER_DIR
    process.env.PATH = `${bin}:${previous ?? ''}`
    delete process.env.DEVELOPER_DIR
    try {
      assert.match(await runXcodebuild(['-version']), /Xcode 26\.6 in none/)
      const log = path.join(dir, 'build.log')
      assert.equal(await runXcodebuild(['build-for-testing'], log), '')
      assert.match(readFileSync(log, 'utf8'), /building build-for-testing/)
      assert.equal(mode(log), 0o600)
      await assert.rejects(runXcodebuild(['fail'], log), {
        message:
          'xcodebuild failed (exit 65):\nbuilding fail in none\nerror: it broke',
      })
      await assert.rejects(runXcodebuild(['fail']))
      // The chosen Xcode's DEVELOPER_DIR reaches both kinds of call.
      const env = { ...process.env, DEVELOPER_DIR: '/Applications/X.app' }
      assert.match(
        await runXcodebuild(['-version'], undefined, env),
        /Xcode 26\.6 in \/Applications\/X\.app/,
      )
      await runXcodebuild(['build-for-testing'], log, env)
      assert.match(
        readFileSync(log, 'utf8'),
        /building build-for-testing in \/Applications\/X\.app/,
      )
    } finally {
      process.env.PATH = previous
      if (developerDir != null) process.env.DEVELOPER_DIR = developerDir
    }
  })
})

describe("A node's adb (U21)", function () {
  /** An executable stub at `file`. */
  const stub = (file: string): string => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    return file
  }
  /** A JDK Mason installed: `<tools>/java/<version>` with its marker. */
  const jdk = (toolsDir: string, version = '21.0.5'): void => {
    const dir = path.join(toolsDir, 'java', version)
    mkdirSync(dir, { recursive: true })
    writeMarker(dir, {
      tool: 'java',
      version,
      digest: 'x',
      source: 'test',
      installed: 1,
    })
  }
  const sdkAdb = (dir: string): string =>
    path.join(dir, 'worker/tools/android/sdk/platform-tools/adb')
  /** A run where nothing listens on the adb port, recording each call. */
  const quiet = (calls: string[] = []): AdbRun => {
    return async (file, args) => {
      calls.push([file, ...args].join(' '))
      return { stdout: '', code: 1 }
    }
  }
  const ACCEPTED = {
    ...ENGINE,
    nodeType: 'mac',
    android: { nodeType: 'mac', licencesAccepted: true as const },
  }

  it('with no adb, the licences accepted for its type and a JDK: installs platform-tools once, then uses the Mason SDK’s adb and restarts the engine once', async () => {
    const installs: Array<{
      request: unknown
      context: Record<string, unknown>
    }> = []
    const sources = { ...defaultSources, android: 'http://127.0.0.1:1/android' }
    const h = await harness('adb-install', {
      adb: (dir) => {
        jdk(path.join(dir, 'worker', 'tools'))
        return {
          env: { PATH: '/usr/bin:/bin' },
          toolsDir: path.join(dir, 'worker', 'tools'),
          sources,
          run: quiet(),
          loginShell: async (): Promise<undefined> => undefined,
          install: async (request, context): Promise<string> => {
            installs.push({
              request,
              context: context as unknown as Record<string, unknown>,
            })
            context.log('$ sdkmanager --sdk_root=/x platform-tools\nnoise\n')
            context.log('Installed Android packages platform-tools\n')
            stub(sdkAdb(dir))
            return 'platform-tools'
          },
        }
      },
    })
    // Before a push the node knows no node type: none, and only the adb
    // path to set.
    await h.node.adbSettled()
    assert.equal(h.node.adb?.source, 'none')
    assert.equal(
      h.node.adb?.error,
      "No adb on this node: Android phones can't be found. Set the adb path.",
    )
    await until(
      () => h.adbReports.some((adb) => adb?.source === 'none'),
      20_000,
      'the no-adb report',
    )
    await h.node.apply(config(1, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs.length, 1)
    assert.deepEqual(installs[0]!.request, {
      tool: 'android',
      packages: ['platform-tools'],
      nodeType: 'mac',
      acceptLicences: true,
    })
    const context = installs[0]!.context
    assert.equal(context.toolsDir, path.join(h.dir, 'worker', 'tools'))
    assert.equal(context.sources, sources)
    assert.equal(context.os, platformOs())
    assert.equal(context.arch, process.arch === 'arm64' ? 'arm64' : 'x64')
    assert.deepEqual(h.node.adb, { path: sdkAdb(h.dir), source: 'mason' })
    assert(h.lines.includes('adb: $ sdkmanager --sdk_root=/x platform-tools'))
    assert(h.lines.includes('adb: Installed Android packages platform-tools'))
    assert(!h.lines.some((line) => line.includes('noise')))
    assert(
      h.lines.includes(`adb: using ${sdkAdb(h.dir)} (Mason's Android SDK)`),
    )
    await until(() => fakeEngineStarts(h.home).length === 2, 20_000, 'restart')
    await until(() => h.engine.status().state === 'running')
    assert(
      fakeEngineStarts(h.home)[1]!.path!.startsWith(
        `${path.dirname(sdkAdb(h.dir))}:`,
      ),
    )
    await until(
      () => h.adbReports.some((adb) => adb?.source === 'mason'),
      20_000,
      'the Mason SDK report',
    )
    // Another push installs nothing and restarts nothing.
    await h.node.apply(config(2, { engine: ACCEPTED }))
    await h.node.adbSettled()
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(installs.length, 1)
    assert.equal(fakeEngineStarts(h.home).length, 2)
  })

  it('platform-tools installed while the engine lists a lease: the new adb directory waits for the first poll with no lease, then restarts the engine once', async () => {
    let installs = 0
    const h = await harness('adb-install-leased', {
      adb: (dir) => {
        jdk(path.join(dir, 'worker', 'tools'))
        return {
          env: { PATH: '/usr/bin:/bin' },
          toolsDir: path.join(dir, 'worker', 'tools'),
          sources: defaultSources,
          run: quiet(),
          loginShell: async (): Promise<undefined> => undefined,
          install: async (): Promise<string> => {
            installs++
            stub(sdkAdb(dir))
            return 'platform-tools'
          },
        }
      },
    })
    await h.node.adbSettled()
    const lease = { holder: 'account:2', expiresAt: '2030-01-01T00:00:00Z' }
    setFakeAdminListing(h.home, {
      devices: [{ id: 'w-1@w', platform: 'ios', lease }],
    })
    await until(
      () => h.reports.some((report) => report?.[0]?.lease != null),
      20_000,
      'the leased report',
    )
    const starts = fakeEngineStarts(h.home).length
    await h.node.apply(config(1, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs, 1)
    assert.deepEqual(h.node.adb, { path: sdkAdb(h.dir), source: 'mason' })
    // The leased phone's session goes on: no restart while it is leased.
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(fakeEngineStarts(h.home).length, starts)
    assert.notEqual(h.engine.pathFirst, path.dirname(sdkAdb(h.dir)))
    // The lease ends: the next poll restarts the engine once with it.
    setFakeAdminListing(h.home, { devices: [{ id: 'w-1@w', platform: 'ios' }] })
    await until(
      () => fakeEngineStarts(h.home).length === starts + 1,
      20_000,
      'the held restart',
    )
    assert(
      fakeEngineStarts(h.home)
        .at(-1)!
        .path!.startsWith(`${path.dirname(sdkAdb(h.dir))}:`),
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(fakeEngineStarts(h.home).length, starts + 1)
  })

  it('no accepted licences or no JDK: the error names what is missing and nothing installs; an install that fails says so, once per start', async () => {
    let installs = 0
    const h = await harness('adb-missing', {
      adb: (dir) => ({
        env: {},
        toolsDir: path.join(dir, 'tools'),
        sources: defaultSources,
        run: quiet(),
        loginShell: async (): Promise<undefined> => undefined,
        install: async (): Promise<string> => {
          installs++
          throw new Error('dl.google.com is unreachable')
        },
      }),
    })
    const start = "No adb on this node: Android phones can't be found."
    await h.node.apply(config(1, { engine: { ...ENGINE, nodeType: 'mac' } }))
    await h.node.adbSettled()
    assert.equal(
      h.node.adb?.error,
      `${start} Accept the Android SDK licences for node type mac in Settings → Node types and install Java (a stage's tools.java), or set the adb path.`,
    )
    await h.node.apply(config(2, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(
      h.node.adb?.error,
      `${start} Install Java (a stage's tools.java), or set the adb path.`,
    )
    assert.equal(installs, 0)
    jdk(path.join(h.dir, 'tools'))
    await h.node.apply(config(3, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs, 1)
    assert.equal(
      h.node.adb?.error,
      `${start} Set the adb path.`.replace(
        'Set the adb path.',
        'Installing Android platform-tools failed: dl.google.com is unreachable',
      ),
    )
    assert(
      h.lines.includes(
        'adb: installing Android platform-tools failed: dl.google.com is unreachable',
      ),
    )
    // Once per start: the next push does not try again.
    await h.node.apply(config(4, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs, 1)
    assert.equal(
      h.node.adb?.error,
      `${start} Installing Android platform-tools failed: dl.google.com is unreachable`,
    )
    // Another JDK since: tried again.
    jdk(path.join(h.dir, 'tools'), '22.0.1')
    await h.node.apply(config(5, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs, 2)
    assert.equal(
      h.node.adb?.error,
      `${start} Installing Android platform-tools failed: dl.google.com is unreachable`,
    )
    // The licences no longer accepted: the current reason, not the old failure.
    await h.node.apply(config(6, { engine: { ...ENGINE, nodeType: 'mac' } }))
    await h.node.adbSettled()
    assert.equal(
      h.node.adb?.error,
      `${start} Accept the Android SDK licences for node type mac in Settings → Node types, or set the adb path.`,
    )
    // Accepted again: tried again.
    await h.node.apply(config(7, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.equal(installs, 3)
    // Only the engine's own start: no adb, no restart.
    assert.equal(fakeEngineStarts(h.home).length, 1)
  })

  it('installs platform-tools while it holds the tools directory; restartAdb is refused while it installs, and otherwise runs in turn within the link timeout', async () => {
    let installs = 0
    let finish!: () => void
    const installed = new Promise<void>((resolve) => {
      finish = resolve
    })
    const gate: { closed?: Promise<void> } = {}
    const calls: Array<{ line: string; timeoutMs?: number }> = []
    const h = await harness('adb-lock', {
      adb: (dir) => {
        jdk(path.join(dir, 'worker', 'tools'))
        return {
          env: {},
          toolsDir: path.join(dir, 'worker', 'tools'),
          sources: defaultSources,
          run: async (
            file,
            args,
            options,
          ): Promise<{ stdout: string; code: number }> => {
            const line = [file, ...args].join(' ')
            calls.push({
              line,
              ...(options?.timeoutMs == null
                ? {}
                : { timeoutMs: options.timeoutMs }),
            })
            return {
              stdout: '',
              code: /(kill|start)-server$/.test(line) ? 0 : 1,
            }
          },
          loginShell: async (): Promise<undefined> => {
            await gate.closed
            return undefined
          },
          install: async (): Promise<string> => {
            installs++
            await installed
            stub(sdkAdb(dir))
            return 'platform-tools'
          },
        }
      },
    })
    await until(
      () => h.adbReports.some((adb) => adb?.source === 'none'),
      20_000,
      'the no-adb report',
    )
    await new Promise((resolve) => setTimeout(resolve, 200))
    await h.node.adbSettled()
    // A worker's install holds the tools directory; the next resolution
    // waits in the login shell.
    let open!: () => void
    gate.closed = new Promise<void>((resolve) => {
      open = resolve
    })
    const release = await lockToolsDir(path.join(h.dir, 'worker', 'tools'))
    await h.node.apply(config(1, { engine: ACCEPTED }))
    // A restart waits its turn behind that resolution, and is refused
    // once the resolution starts installing.
    const waiting = h.node.restartAdb()
    const refusal =
      /w is installing Android platform-tools; restart its adb server once that is done/
    const refused = assert.rejects(waiting, refusal)
    open()
    await refused
    // The node's install waits for the worker's.
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(installs, 0)
    // Refused at once meanwhile.
    await assert.rejects(h.node.restartAdb(), refusal)
    release()
    await until(() => installs === 1, 20_000, 'the install')
    await assert.rejects(h.node.restartAdb(), refusal)
    finish()
    await h.node.adbSettled()
    assert.equal(h.node.adb?.source, 'mason')
    assert(!calls.some((call) => call.line.endsWith('-server')))
    // Installed: a restart runs, each step within 20 s.
    assert.deepEqual(await h.node.restartAdb(), {
      path: sdkAdb(h.dir),
      source: 'mason',
    })
    const steps = calls.filter((call) => call.line.endsWith('-server'))
    assert.deepEqual(
      steps.map((call) => call.line),
      [`${sdkAdb(h.dir)} kill-server`, `${sdkAdb(h.dir)} start-server`],
    )
    assert(steps.every((call) => call.timeoutMs! <= 20_000))
    assert(RESTART_ADB_MS < 60_000)
  })

  it('a JDK installed after the push is found by the discovery poll, which installs platform-tools without another push', async () => {
    let installs = 0
    const h = await harness('adb-late-java', {
      adb: (dir) => ({
        env: {},
        toolsDir: path.join(dir, 'worker', 'tools'),
        sources: defaultSources,
        run: quiet(),
        loginShell: async (): Promise<undefined> => undefined,
        foreignCheckMs: 50,
        install: async (): Promise<string> => {
          installs++
          stub(sdkAdb(dir))
          return 'platform-tools'
        },
      }),
    })
    await h.node.apply(config(1, { engine: ACCEPTED }))
    await h.node.adbSettled()
    assert.match(h.node.adb?.error ?? '', /Install Java/)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(installs, 0)
    jdk(path.join(h.dir, 'worker', 'tools'))
    await until(() => installs === 1, 20_000, 'the install')
    await until(
      () => h.node.adb?.source === 'mason' || undefined,
      20_000,
      'the Mason SDK adb',
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(installs, 1)
  })

  it('the setting wins at start, before the engine runs; a login-shell adb found later restarts it once; masond’s own PATH adb needs no prefix', async () => {
    const shellDir = root('adb-shell-bin-')
    const shellAdb = stub(path.join(shellDir, 'adb'))
    let asked = 0
    const h = await harness('adb-shell', {
      adb: (dir) => ({
        env: {},
        toolsDir: path.join(dir, 'tools'),
        sources: defaultSources,
        run: quiet(),
        loginShell: async (): Promise<string> => {
          asked++
          return shellAdb
        },
      }),
    })
    await h.node.adbSettled()
    assert.deepEqual(h.node.adb, { path: shellAdb, source: 'path' })
    assert(h.lines.includes(`adb: using ${shellAdb} (the login shell's PATH)`))
    // The engine runs with its directory first: from its first start when
    // the shell answered before the spawn, else after one restart.
    const last = (): string | undefined =>
      fakeEngineStarts(h.home).slice(-1)[0]?.path
    await until(
      () => last()?.startsWith(`${shellDir}:`) === true,
      20_000,
      'the login shell’s adb first on PATH',
    )
    await until(() => h.engine.status().state === 'running')
    const starts = fakeEngineStarts(h.home).length
    assert(starts <= 2)
    // A setting wins; its directory goes first.
    const settingDir = root('adb-setting-')
    writeFileSync(path.join(settingDir, 'adb'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    await h.node.apply(config(1, { adbPath: `${settingDir}/` }))
    await h.node.adbSettled()
    assert.deepEqual(h.node.adb, {
      path: path.join(settingDir, 'adb'),
      source: 'setting',
    })
    await until(
      () => fakeEngineStarts(h.home).length === starts + 1,
      20_000,
      'restart',
    )
    assert(last()!.startsWith(`${settingDir}:`))
    assert.equal(asked, 1)
    // A mistyped setting still wins, and the status says it names no adb.
    const mistyped = path.join(settingDir, 'platform-tool')
    const error = `The adb path ${mistyped} is not an executable file: Android phones can't be found`
    await h.node.apply(config(2, { adbPath: mistyped }))
    await h.node.adbSettled()
    assert.deepEqual(h.node.adb, { path: mistyped, source: 'setting', error })
    assert(h.lines.includes(`adb: ${error}`))
    const restart = h.node.methods().requests?.['testDevices.restartAdb']
    await assert.rejects(
      async () => await Promise.resolve(restart!({}, undefined as never)),
      /has no adb to restart its server with/,
    )

    // At the next start the setting is the engine's PATH from its first run.
    const again = await harness('adb-start', {
      start: false,
      adb: (dir) => ({
        env: { PATH: `${shellDir}:/usr/bin` },
        toolsDir: path.join(dir, 'tools'),
        sources: defaultSources,
        run: quiet(),
        loginShell: async (): Promise<undefined> => undefined,
      }),
    })
    again.node.start()
    again.engine.start()
    await until(() => again.engine.status().state === 'running')
    await again.node.adbSettled()
    // masond's own PATH finds it: the engine inherits it, no prefix.
    assert.deepEqual(again.node.adb, { path: shellAdb, source: 'masond-path' })
    assert(again.lines.includes(`adb: using ${shellAdb} (masond's PATH)`))
    assert.equal(fakeEngineStarts(again.home).length, 1)
    assert(
      !fakeEngineStarts(again.home)[0]!.path!.startsWith(
        `${shellDir}:${shellDir}`,
      ),
    )
  })

  it('logs a foreign adb server once per pid, reports it, and restartAdb restarts the server with the node’s adb and answers without it', async () => {
    const dir0 = root('adb-foreign-sdk-')
    let pid = 4242
    let foreign = true
    const calls: string[] = []
    const other =
      '/opt/homebrew/Caskroom/android-platform-tools/37.0.1/platform-tools/adb'
    const run: AdbRun = async (file, args) => {
      const line = [file, ...args].join(' ')
      calls.push(line)
      if (line === 'lsof -nP -iTCP:5038 -sTCP:LISTEN -Fp')
        return { stdout: `p${pid}\n`, code: 0 }
      if (line === `lsof -p ${pid} -a -d txt -Fn`)
        return {
          stdout: `n${foreign ? other : path.join(dir0, 'adb')}\n`,
          code: 0,
        }
      if (line.endsWith(' kill-server') || line.endsWith(' start-server')) {
        if (line.endsWith(' start-server')) foreign = false
        return { stdout: '', code: 0 }
      }
      return { stdout: '', code: 1 }
    }
    const h = await harness('adb-foreign', {
      adb: (dir) => ({
        env: { ANDROID_ADB_SERVER_PORT: '5038' },
        toolsDir: path.join(dir, 'tools'),
        sources: defaultSources,
        run,
        loginShell: async (): Promise<undefined> => undefined,
        foreignCheckMs: 50,
      }),
    })
    // No adb: restartAdb refuses.
    await h.node.adbSettled()
    const restart = h.node.methods().requests?.['testDevices.restartAdb']
    assert(restart != null)
    await assert.rejects(
      async () => await Promise.resolve(restart({}, undefined as never)),
      /w has no adb to restart its server with/,
    )
    writeFileSync(path.join(dir0, 'adb'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    await h.node.apply(config(1, { adbPath: path.join(dir0, 'adb') }))
    await h.node.adbSettled()
    assert.deepEqual(h.node.adb, {
      path: path.join(dir0, 'adb'),
      source: 'setting',
      foreignServer: { pid: 4242, path: other },
    })
    const line = `adb: the adb server on port 5038 is ${other} (pid 4242), not this node's ${path.join(dir0, 'adb')}; newly plugged-in phones may not be found`
    await until(
      () => h.adbReports.some((adb) => adb?.foreignServer != null),
      20_000,
      'the foreign server report',
    )
    // The poll looks again: the same pid is not logged twice; a new one is.
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(h.lines.filter((l) => l === line).length, 1)
    pid = 4343
    await until(
      () => h.lines.some((l) => l.includes('(pid 4343)')),
      20_000,
      'the new pid',
    )
    const answer = await h.node.restartAdb()
    assert.deepEqual(answer, {
      path: path.join(dir0, 'adb'),
      source: 'setting',
    })
    assert(calls.includes(`${path.join(dir0, 'adb')} kill-server`))
    assert(
      calls.indexOf(`${path.join(dir0, 'adb')} kill-server`) <
        calls.indexOf(`${path.join(dir0, 'adb')} start-server`),
    )
    assert(
      h.lines.includes(
        `adb: restarted the adb server on port 5038 with ${path.join(dir0, 'adb')}`,
      ),
    )
    await until(
      () => {
        const last = h.adbReports[h.adbReports.length - 1]
        return last != null && last.foreignServer == null
      },
      20_000,
      'the report without it',
    )
  })
})
