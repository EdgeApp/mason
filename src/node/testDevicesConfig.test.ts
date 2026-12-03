import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import type {
  DiscoveredDevice,
  TestDevicesConfig,
  TestDevicesSeed,
} from '../shared/api/testDevices.js'
import {
  fakeEndedLeases,
  fakeEngineBinary,
  fakeEngineStarts,
  setFakeAdminListing,
} from '../test/fakeEngine.js'
import { EngineSupervisor } from './engine.js'
import {
  adbDirectory,
  ownDevices,
  seedConfig,
  TestDevicesNode,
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
    report: (devices): boolean => {
      if (!linked.up) return false
      reports.push(devices)
      return true
    },
    log: (line): void => {
      lines.push(line)
    },
    discoveryMs: 100,
    firstListingMs: 2000,
  })
  holder.node = node
  const h = { dir, home, engine, node, reports, lines, linked }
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
