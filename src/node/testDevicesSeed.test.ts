import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'mocha'
import { cluster, isolatedEngineEnv } from '../test/cluster.js'
import { fakeEngineBinary, fakeEngineStarts } from '../test/fakeEngine.js'
import type { EngineClock } from './engine.js'
import { startNode } from './serve.js'
import {
  durationSeconds,
  hubFlags,
  plistArguments,
  readMaestroDSharing,
  readSeed,
  recordSeed,
  removedMarker,
  seedPath,
  SERVICE_LABEL,
  serviceLabel,
} from './testDevicesSeed.js'

const FIXTURES = path.resolve('src/test/fixtures/maestro-d')
const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** A maestro-d home as a hub leaves it, and the user home its plist lives under. */
function fixtureHome(name: string): {
  home: string
  user: string
  data: string
} {
  const dir = root(`seed-${name}-`)
  const home = path.join(dir, 'maestro-d')
  const user = path.join(dir, 'user')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(user, { recursive: true })
  return { home, user, data: path.join(dir, 'data') }
}

const writeJson = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
}

/** Every file under a directory with its modification time. */
function tree(dir: string): string[] {
  const out: string[] = []
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name)
      out.push(`${file} ${statSync(file).mtimeMs}`)
      if (entry.isDirectory()) walk(file)
    }
  }
  walk(dir)
  return out.sort()
}

const SHAPING_1 = JSON.parse(
  readFileSync(path.join(FIXTURES, 'devices.json'), 'utf8'),
).hubDevices[0].trafficShaping

describe('The first-boot seed from maestro-d', function () {
  this.timeout(60_000)

  it('reads durations, flags and a LaunchAgent plist as maestro-d writes them', () => {
    assert.equal(durationSeconds('30m'), 1800)
    assert.equal(durationSeconds('1h30m'), 5400)
    assert.equal(durationSeconds('90'), 90)
    assert.equal(durationSeconds('8h'), 28800)
    assert.equal(durationSeconds('1500ms'), 2)
    assert.equal(durationSeconds('1h500ms'), 3601)
    assert.equal(durationSeconds('2m30s'), 150)
    assert.equal(durationSeconds('soon'), undefined)
    assert.equal(durationSeconds(''), undefined)
    const flags = hubFlags([
      'hub',
      'start',
      '--share-device=mock-3',
      '--share-device',
      'mock-3',
      '--share-tv',
      'tv-1',
      '--lease-max',
      'mock-1=30m',
      '--lease-max=2h',
      '--reservation-lead',
      '12h',
      '--allow-remote-shell',
      '--network-config=/n.json',
      '--config',
    ])
    assert.deepEqual(flags.shared, ['mock-3', 'tv-1'])
    assert.deepEqual([...flags.leaseMax], [['mock-1', 1800]])
    assert.equal(flags.networkConfig, '/n.json')
    assert.equal(flags.config, undefined)
    assert.deepEqual(flags.skipped, [
      '--lease-max 2h',
      '--reservation-lead 12h',
      '--allow-remote-shell',
    ])
    const plist = plistArguments(
      readFileSync(path.join(FIXTURES, 'hub.plist'), 'utf8'),
    )!
    assert.deepEqual(plist.args.slice(0, 3), ['hub', 'start', '--foreground'])
    assert.equal(plist.env.MAESTRO_D_TOKEN_NOTE, 'a & b')
    assert.equal(plistArguments('<plist><dict></dict></plist>'), undefined)
    // maestro-d's serviceLabel: plain for <HOME>/.maestro-d, else suffixed.
    assert.equal(serviceLabel('/u/.maestro-d', '/u'), SERVICE_LABEL)
    const sum = createHash('sha256')
      .update('/tmp/x/my home')
      .digest('hex')
      .slice(0, 8)
    assert.equal(
      serviceLabel('/tmp/x/my home', '/u'),
      `${SERVICE_LABEL}.my-home-${sum}`,
    )
  })

  it('a released 3.4.x hub: --share-device, --share-tv, per-device --lease-max and its --config devices, and nothing changes in its home', () => {
    const { home, user, data } = fixtureHome('34')
    copyFileSync(
      path.join(FIXTURES, 'devices.json'),
      path.join(home, 'devices.json'),
    )
    writeJson(path.join(home, 'run', 'hub', 'daemon.json'), {
      name: 'hub',
      hub: 'fixture',
      startArgs: [
        'hub',
        'start',
        '--foreground',
        '--daemon',
        'hub',
        '--share-device',
        'mock-3',
        '--share-tv',
        'tv-1',
        '--lease-max',
        'mock-1=30m',
        '--config',
        path.join(home, 'devices.json'),
      ],
    })
    const before = tree(home)
    const seed = readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data)
    assert.deepEqual(tree(home), before, 'the reader writes nothing there')
    assert.deepEqual(seed, {
      source: 'maestro-d',
      shareLocal: false,
      devices: [
        {
          id: 'mock-1',
          description: 'Bench phone A',
          capabilities: { camera: true },
          shaping: SHAPING_1,
          leaseMaxSeconds: 1800,
        },
        { id: 'mock-2' },
        { id: 'mock-3' },
        { id: 'tv-1' },
      ],
      installAppHosts: ['builds.example.test'],
      skipped: [],
    })
  })

  it('with no daemon.json the arguments come from the plist at the label for that home, never the default label', () => {
    const { home, user, data } = fixtureHome('plist')
    copyFileSync(
      path.join(FIXTURES, 'devices.json'),
      path.join(home, 'devices.json'),
    )
    const agents = path.join(user, 'Library', 'LaunchAgents')
    mkdirSync(agents, { recursive: true })
    const xml = readFileSync(path.join(FIXTURES, 'hub.plist'), 'utf8')
    // The machine's own hub's plist, under the default label, is not this home's.
    writeFileSync(
      path.join(agents, `${SERVICE_LABEL}.plist`),
      xml.replace('__CONFIG__', path.join(home, 'devices.json')),
    )
    assert.equal(
      readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data).source,
      'none',
    )
    const label = serviceLabel(home, user)
    writeFileSync(
      path.join(agents, `${label}.plist`),
      xml
        .replace('__LABEL__', label)
        .replace('__CONFIG__', path.join(home, 'devices.json')),
    )
    const seed = readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data)
    assert.deepEqual(
      seed.devices.map((device) => [device.id, device.leaseMaxSeconds]),
      [
        ['mock-1', 1800],
        ['mock-2', undefined],
        ['mock-3', undefined],
        ['tv-1', undefined],
      ],
    )
    assert.deepEqual(seed.installAppHosts, ['builds.example.test'])
  })

  it('--share-device=, <home>/config.json without --config, and an older network.json that only adds shaping calls', () => {
    const { home, user, data } = fixtureHome('net')
    const env = { MAESTRO_D_HOME: home, HOME: user }
    writeJson(path.join(home, 'run', 'hub', 'daemon.json'), {
      hub: 'fixture',
      startArgs: ['hub', 'start', '--share-device=mock-3'],
    })
    copyFileSync(
      path.join(FIXTURES, 'devices.json'),
      path.join(home, 'config.json'),
    )
    assert.deepEqual(
      readMaestroDSharing(env, data).devices.map((device) => device.id),
      ['mock-1', 'mock-2', 'mock-3'],
    )
    // Neither file: --network-config gives mock-3 its calls; mock-9 is not shared.
    const other = path.join(home, '..', 'network.json')
    copyFileSync(path.join(FIXTURES, 'network.json'), other)
    writeFileSync(path.join(home, 'config.json'), '')
    const { home: home2, user: user2, data: data2 } = fixtureHome('net2')
    writeJson(path.join(home2, 'run', 'hub', 'daemon.json'), {
      hub: 'fixture',
      startArgs: [
        'hub',
        'start',
        '--share-device=mock-3',
        '--network-config',
        other,
      ],
    })
    const network = JSON.parse(readFileSync(other, 'utf8')).devices
    const seed = readMaestroDSharing(
      { MAESTRO_D_HOME: home2, HOME: user2 },
      data2,
    )
    assert.deepEqual(seed.devices, [
      { id: 'mock-3', shaping: network['mock-3'] },
    ])
    // The default <home>/network.json too.
    copyFileSync(other, path.join(home2, 'network.json'))
    writeJson(path.join(home2, 'run', 'hub', 'daemon.json'), {
      hub: 'fixture',
      startArgs: ['hub', 'start', '--share-device', 'mock-3'],
    })
    assert.deepEqual(
      readMaestroDSharing({ MAESTRO_D_HOME: home2, HOME: user2 }, data2)
        .devices,
      [{ id: 'mock-3', shaping: network['mock-3'] }],
    )
    // A daemon.json without a hub field is a daemon's, not a hub's.
    writeJson(path.join(home2, 'run', 'hub', 'daemon.json'), {
      startArgs: ['serve', '--share-device', 'mock-3'],
    })
    assert.equal(
      readMaestroDSharing({ MAESTRO_D_HOME: home2, HOME: user2 }, data2).source,
      'none',
    )
  })

  it('a 4.0 maestro-d-hub: hub/run/daemon.json and its config.json', () => {
    const { home, user, data } = fixtureHome('40')
    writeJson(path.join(home, 'hub', 'run', 'daemon.json'), {
      name: 'hub',
      startArgs: ['start', '--lease-max', 'mock-1=30m'],
    })
    copyFileSync(
      path.join(FIXTURES, 'config-4.0.json'),
      path.join(home, 'config.json'),
    )
    assert.deepEqual(
      readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data),
      {
        source: 'maestro-d',
        shareLocal: false,
        devices: [
          {
            id: 'mock-1',
            description: 'Bench phone A',
            capabilities: { camera: true },
            leaseMaxSeconds: 1800,
          },
        ],
        installAppHosts: [],
        skipped: [],
      },
    )
  })

  it('a hub-wide --lease-max, --reservation-lead, --allow-remote-shell and the ai block are skipped; --share-local is no hub flag', () => {
    const { home, user, data } = fixtureHome('skip')
    writeJson(path.join(home, 'run', 'hub', 'daemon.json'), {
      hub: 'fixture',
      startArgs: [
        'hub',
        'start',
        '--share-local',
        '--share-device',
        'mock-3',
        '--lease-max',
        '2h',
        '--reservation-lead',
        '12h',
        '--allow-remote-shell',
      ],
    })
    writeJson(path.join(home, 'config.json'), {
      hubDevices: [],
      ai: { jevKeyFile: 'jev.key' },
    })
    const seed = readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data)
    assert.equal(seed.shareLocal, false)
    assert.deepEqual(seed.devices, [{ id: 'mock-3' }])
    assert.deepEqual(seed.skipped, [
      '--lease-max 2h',
      '--reservation-lead 12h',
      '--allow-remote-shell',
      'ai',
    ])
  })

  it('a node from before this release shared every local device; nothing at all seeds nothing', () => {
    const { home, user, data } = fixtureHome('mason')
    mkdirSync(path.join(data, 'engine'), { recursive: true })
    assert.deepEqual(
      readMaestroDSharing({ MAESTRO_D_HOME: home, HOME: user }, data),
      {
        source: 'mason',
        shareLocal: true,
        devices: [],
        installAppHosts: [],
        skipped: [],
      },
    )
    const empty = fixtureHome('empty')
    assert.deepEqual(
      readMaestroDSharing(
        { MAESTRO_D_HOME: path.join(empty.home, 'absent'), HOME: empty.user },
        empty.data,
      ),
      {
        source: 'none',
        shareLocal: false,
        devices: [],
        installAppHosts: [],
        skipped: [],
      },
    )
    // MAESTRO_D_HOME unset: <HOME>/.maestro-d.
    mkdirSync(path.join(empty.user, '.maestro-d', 'hub', 'run'), {
      recursive: true,
    })
    writeJson(
      path.join(empty.user, '.maestro-d', 'hub', 'run', 'daemon.json'),
      {
        startArgs: ['start'],
      },
    )
    writeJson(path.join(empty.user, '.maestro-d', 'config.json'), {
      hubDevices: [{ id: 'mock-7' }],
    })
    assert.deepEqual(
      readMaestroDSharing({ HOME: empty.user }, empty.data).devices,
      [{ id: 'mock-7' }],
    )
  })

  it('records the seed once: a second start, or a removed node, reads no hub; a leftover .tmp is read again', () => {
    const { home, user, data } = fixtureHome('record')
    const env = { MAESTRO_D_HOME: home, HOME: user }
    writeJson(path.join(home, 'config.json'), {
      hubDevices: [{ id: 'mock-1' }],
    })
    mkdirSync(data, { recursive: true })
    // A crash before the rename left a .tmp: it goes, and the seed is read.
    mkdirSync(path.join(data, 'test-devices.tmp'), { recursive: true })
    writeFileSync(path.join(data, 'test-devices.tmp', 'seed.json'), '{}')
    recordSeed(data, env)
    assert(!existsSync(path.join(data, 'test-devices.tmp')))
    assert.equal(statSync(seedPath(data)).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(data, 'test-devices')).mode & 0o777, 0o700)
    assert.deepEqual(readSeed(data)?.devices, [{ id: 'mock-1' }])
    writeJson(path.join(home, 'config.json'), {
      hubDevices: [{ id: 'mock-2' }],
    })
    recordSeed(data, env)
    assert.deepEqual(readSeed(data)?.devices, [{ id: 'mock-1' }])
    const removed = fixtureHome('removed')
    mkdirSync(removed.data, { recursive: true })
    writeFileSync(removedMarker(removed.data), '')
    recordSeed(removed.data, env)
    assert(!existsSync(path.join(removed.data, 'test-devices')))
    assert.equal(readSeed(removed.data), undefined)
  })

  /** An engine clock whose timers fire when the test says. */
  function manualClock(): EngineClock & { fire(ms: number): void } {
    const timers = new Set<{ run: () => void; ms: number }>()
    return {
      now: (): number => Date.now(),
      setTimeout: (run, ms): unknown => {
        const timer = { run, ms }
        timers.add(timer)
        return timer
      },
      clearTimeout: (handle): void => {
        timers.delete(handle as { run: () => void; ms: number })
      },
      fire(ms): void {
        for (const timer of [...timers])
          if (timer.ms === ms) {
            timers.delete(timer)
            timer.run()
          }
      },
    }
  }

  for (const how of ['no READY', 'an exit at start'] as const)
    it(`a first boot that stops before READY (${how}) keeps its recorded seed; the next start reads no hub`, async () => {
      const { home, user } = fixtureHome(how === 'no READY' ? 'silent' : 'exit')
      const dir = path.dirname(home)
      const data = path.join(dir, 'node')
      const env = isolatedEngineEnv(dir, 'node', { ...process.env, HOME: user })
      env.MAESTRO_D_HOME = home
      // A hub that shares nothing.
      writeJson(path.join(home, 'config.json'), { hubDevices: [] })
      const daemonHome = path.join(dir, 'daemon')
      const clock = manualClock()
      const first = await startNode(
        {
          role: 'worker',
          data,
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          engine: {
            binary: fakeEngineBinary(path.join(dir, 'bin-first'), {
              mode: how === 'no READY' ? 'silent' : 'exit:1',
            }),
            home: daemonHome,
            env,
            clock,
          },
        },
        () => undefined,
      )
      try {
        const deadline = Date.now() + 20_000
        while (
          fakeEngineStarts(daemonHome).length === 0 &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 50))
        // The seed was on disk before the engine was spawned.
        assert.equal(fakeEngineStarts(daemonHome)[0]!.seed, true)
        if (how === 'no READY') clock.fire(30_000)
        assert.equal(statSync(seedPath(data)).mode & 0o777, 0o600)
        assert.equal(readSeed(data)?.source, 'none')
      } finally {
        await first.close()
      }
      assert(existsSync(path.join(data, 'engine')))
      assert(!existsSync(path.join(data, 'test-devices', 'state.json')))
      // The hub now shares mock-1; the recorded seed stands.
      writeJson(path.join(home, 'config.json'), {
        hubDevices: [{ id: 'mock-1' }],
      })
      const second = await startNode(
        {
          role: 'worker',
          data,
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          engine: {
            binary: fakeEngineBinary(path.join(dir, 'bin-second')),
            home: daemonHome,
            env,
          },
        },
        () => undefined,
      )
      try {
        const deadline = Date.now() + 20_000
        while (
          !existsSync(path.join(data, 'test-devices', 'state.json')) &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 50))
        const seed = readSeed(data)!
        assert.equal(seed.source, 'none')
        assert.equal(seed.shareLocal, false)
        const state = JSON.parse(
          readFileSync(path.join(data, 'test-devices', 'state.json'), 'utf8'),
        )
        assert.equal(state.revision, 0)
        assert.deepEqual(state.devices, [])
        assert.deepEqual(
          JSON.parse(readFileSync(path.join(daemonHome, 'config.json'), 'utf8'))
            .hubDevices,
          [],
        )
        assert.deepEqual(await second.testDevices.seedAnswer(), {
          seed,
          devices: [],
        })
        // The same seed until the master's first push reaches the node.
        assert.deepEqual(await second.testDevices.seedAnswer(), {
          seed,
          devices: [],
        })
        await second.testDevices.apply({
          revision: 1,
          devices: [],
          engine: {
            leaseMaxSeconds: 28800,
            reservationLeadSeconds: 86400,
            installAppHosts: [],
          },
        })
        assert.deepEqual(await second.testDevices.seedAnswer(), { seed: null })
      } finally {
        await second.close()
      }
    })

  describe('test isolation', function () {
    const saved = process.env.MAESTRO_D_HOME
    after(() => {
      if (saved == null) delete process.env.MAESTRO_D_HOME
      else process.env.MAESTRO_D_HOME = saved
    })

    it("a harness node, and one started with isolatedEngineEnv, never read the test process's own maestro-d home", async () => {
      const { home } = fixtureHome('process')
      writeJson(path.join(home, 'config.json'), {
        hubDevices: [{ id: 'mock-1' }],
      })
      process.env.MAESTRO_D_HOME = home
      assert.deepEqual(
        readMaestroDSharing(process.env, path.join(home, 'none')).devices,
        [{ id: 'mock-1' }],
        'the fixture home would share mock-1',
      )
      const dir = root('seed-harness-')
      const binary = fakeEngineBinary(path.join(dir, 'bin'))
      const c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary },
        workers: [{ name: 'w' }],
      })
      try {
        assert.equal(readSeed(c.workers.get('w')!.dir)?.source, 'none')
        assert.equal(readSeed(c.master.dir)?.source, 'none')
      } finally {
        await c.close()
      }
      const data = path.join(dir, 'alone')
      const node = await startNode(
        {
          role: 'worker',
          data,
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          engine: {
            binary,
            home: path.join(dir, 'alone-daemon'),
            env: isolatedEngineEnv(dir, 'alone', process.env),
          },
        },
        () => undefined,
      )
      try {
        assert.equal(readSeed(data)?.source, 'none')
        assert.deepEqual(readSeed(data)?.devices, [])
      } finally {
        await node.close()
      }
    })
  })
})
