import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { LinkError, type Link } from '../link/link.js'
import type {
  DeviceShaping,
  NodeDevicesView,
  TestDevicesConfig,
} from '../shared/api/testDevices.js'
import { controlRequest } from '../node/control.js'
import { asNodeDevicesView } from '../shared/api/testDevices.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import {
  fakeEngineBinary,
  fakeEngineStarts,
  setFakeAdminListing,
} from '../test/fakeEngine.js'
import { MasterDatabase } from './database.js'
import {
  deviceShaping,
  literalCredential,
  NodeDevices,
  NodeDevicesRefusal,
  NodeRequestFailed,
  PUSH_DEBOUNCE_MS,
  SEEN_REFRESH_MS,
} from './nodeDevices.js'
import type { NodeRecord, NodeRegistry } from './nodes.js'
import { localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'
import { testDevicesArea, testSecretsArea } from './testDevicesSettings.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const sleep = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

const manager: Actor = { role: 'manager', label: 'key:nd-manager' }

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

/** A link that answers each request with its handler and records it. */
class FakeLink {
  closed = false
  readonly requests: Array<{ method: string; params: unknown }> = []
  constructor(
    readonly peer: { fingerprint: string; version: string },
    private readonly answer: (method: string, params: unknown) => unknown,
  ) {}
  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    return await Promise.resolve(this.answer(method, params))
  }
  event(): void {}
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
  add(fingerprint: string, role: 'worker' | 'host' = 'worker'): void {
    this.nodes.set(fingerprint, {
      id: this.nodes.size + 1,
      fingerprint,
      role,
      host: '192.0.2.1',
      port: 9310,
      name: fingerprint.split(':')[1] ?? fingerprint,
      type: '',
      labels: [],
      slots: 1,
      workspaceRoots: [],
      version: '2.0.0',
      addedAt: 1,
      connected: true,
      meshName: fingerprint.split(':')[1] ?? null,
      meshPort: null,
    })
  }
}

interface Unit {
  devices: NodeDevices
  registry: FakeRegistry
  database: MasterDatabase
  settings: Settings
  edits: { count: number }
  logs: string[]
  connect(
    fingerprint: string,
    answer?: (method: string, params: unknown) => unknown,
  ): Promise<FakeLink>
  pushes(link: FakeLink): TestDevicesConfig[]
}

function unit(
  options: {
    wda?: ConstructorParameters<typeof NodeDevices>[0]['wda']
    masonHosts?: () => string[]
    androidLicencesAccepted?: (nodeType: string) => boolean
  } = {},
): Unit {
  const database = new MasterDatabase(
    new DatabaseSync(path.join(root('nd-unit-'), 'master.sqlite')),
  )
  const settings = new Settings(database)
  const registry = new FakeRegistry()
  const logs: string[] = []
  const edits = { count: 0 }
  database.edits.add(() => edits.count++)
  const holder: { devices?: NodeDevices } = {}
  settings.register(
    'testDevices',
    testDevicesArea({
      teams: () => ['ABCDE12345'],
      changed: (): void => holder.devices?.pushAll(),
    }),
  )
  settings.register(
    'testSecrets',
    testSecretsArea({
      usedBy: (name): string | undefined => holder.devices?.usedBy(name),
      changed: (): void => holder.devices?.pushAll(),
    }),
  )
  const devices = new NodeDevices({
    master: database,
    registry: registry as unknown as NodeRegistry,
    settings,
    fingerprint: 'mldsa65:master',
    own: (): { name: string; meshName: string } => ({
      name: 'main',
      meshName: 'main',
    }),
    log: (line): void => {
      logs.push(line)
    },
    ...(options.wda == null ? {} : { wda: options.wda }),
    ...(options.masonHosts == null ? {} : { masonHosts: options.masonHosts }),
    ...(options.androidLicencesAccepted == null
      ? {}
      : { androidLicencesAccepted: options.androidLicencesAccepted }),
  })
  holder.devices = devices
  devices.listen()
  const out: Unit = {
    devices,
    registry,
    database,
    settings,
    edits,
    logs,
    async connect(fingerprint, answer) {
      if (!registry.nodes.has(fingerprint)) registry.add(fingerprint)
      const link = new FakeLink(
        { fingerprint, version: '2.0.0' },
        answer ??
          ((method, params): unknown =>
            method === 'testDevices.config'
              ? {
                  revision: (params as TestDevicesConfig).revision,
                  appliedAt: 1234,
                }
              : method === 'testDevices.seed'
                ? { seed: null }
                : { ended: [] }),
      )
      registry.links.set(fingerprint, link)
      await devices.linkUp(fingerprint, link as unknown as Link)
      return link
    },
    pushes(link) {
      return link.requests
        .filter((request) => request.method === 'testDevices.config')
        .map((request) => request.params as TestDevicesConfig)
    },
  }
  return out
}

describe('Node device configuration on the master', function () {
  this.timeout(120_000)

  describe('the rules', function () {
    it('validates every field of a shared device, with the sentences a manager reads', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      const put = (id: string, body: unknown): NodeDevicesView =>
        u.devices.put(manager, 'mldsa65:w', id, body)
      const refused: Array<[string, unknown, RegExp]> = [
        ['a@b', {}, /without @ or control characters/],
        ['x'.repeat(129), {}, /1–128 characters/],
        ['w-1', { name: '' }, /name is 1–64 characters/],
        ['w-1', { name: 'n'.repeat(65) }, /name is 1–64 characters/],
        ['w-1', { description: 'a\u0001' }, /up to 500 characters/],
        ['w-1', { description: 'd'.repeat(501) }, /up to 500 characters/],
        ['w-1', { capabilities: [] }, /capabilities are a JSON object/],
        ['w-1', { capabilities: { big: 'x'.repeat(17000) } }, /at most 16 KB/],
        [
          'w-1',
          { leaseMaxSeconds: 30 },
          /from 60 to the cluster's maximum, 28800/,
        ],
        ['w-1', { leaseMaxSeconds: 28801 }, /from 60 to the cluster's maximum/],
        ['w-1', { other: 1 }, /A device has no field other/],
        ['w-1', { id: 'w-2' }, /The body's id is not the path's/],
        [
          'w-1',
          { shaping: { setTrafficShape: SHAPING.setTrafficShape } },
          /has setTrafficShape but no resetTrafficShape/,
        ],
        [
          'w-1',
          { shaping: { resetTrafficShape: SHAPING.resetTrafficShape } },
          /has resetTrafficShape but no setTrafficShape/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: { method: 'GO', url: 'https://x.test' },
            },
          },
          /method "GO" is not one of/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'GET',
                url: 'https://x.test',
                body: {},
              },
            },
          },
          /a GET call has no body/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'POST',
                url: 'https://${deviceId}.test/',
              },
            },
          },
          /not the host/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: { method: 'POST', url: '/relative' },
            },
          },
          /not an absolute http or https URL/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'POST',
                url: 'https://x.test/${speed}',
              },
            },
          },
          /unknown placeholder \$\{speed\}/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              resetTrafficShape: {
                ...SHAPING.resetTrafficShape,
                directionValues: { both: 'b' },
              },
            },
          },
          /directionValues belongs on setTrafficShape only/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'POST',
                url: 'https://x.test',
                directionValues: { sideways: 's' },
              },
            },
          },
          /is not one of download, upload, both/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'POST',
                url: 'https://x.test',
                headers: { A: '{{secret:lower}}' },
              },
            },
          },
          /is not A-Z, 0-9 and _/,
        ],
        [
          'w-1',
          {
            shaping: {
              ...SHAPING,
              setTrafficShape: {
                method: 'POST',
                url: 'https://x.test',
                headers: { A: '{{secret:OPEN' },
              },
            },
          },
          /has no closing/,
        ],
        [
          'w-1',
          { shaping: SHAPING },
          /Secret ROUTER_TOKEN is not in Test secrets/,
        ],
        ['mac', { capabilities: {} }, /only a name and a description/],
        ['mac', { leaseMaxSeconds: 60 }, /only a name and a description/],
      ]
      for (const [id, body, error] of refused)
        assert.throws(
          () => put(id, body),
          error,
          `${id} ${JSON.stringify(body).slice(0, 80)}`,
        )
      assert.throws(
        () => u.devices.put(manager, 'mldsa65:gone', 'w-1', {}),
        (error: NodeDevicesRefusal) =>
          error.status === 404 &&
          error.message === 'No node has that fingerprint',
      )
      assert.throws(
        () =>
          u.devices.replace(manager, 'mldsa65:w', {
            devices: [{ id: 'a' }, { id: 'a' }],
          }),
        /a is listed twice/,
      )
      assert.throws(
        () => u.devices.replace(manager, 'mldsa65:w', { devices: {} }),
        /devices lists/,
      )
      assert.throws(
        () =>
          u.devices.replace(manager, 'mldsa65:w', {
            devices: [],
            engine: { adbPath: 'adb' },
          }),
        /absolute path/,
      )
      assert.throws(
        () =>
          u.devices.replace(manager, 'mldsa65:w', {
            devices: [],
            engine: { other: 1 },
          }),
        /engine has no field other/,
      )
      assert.throws(
        () =>
          u.devices.replace(manager, 'mldsa65:w', { devices: [], extra: 1 }),
        /has no field extra/,
      )
      // With the secret in Test secrets the call is taken; a GET call needs no body.
      await u.settings.set(localOperator, 'testSecrets', {
        shaping: { ROUTER_TOKEN: 'secret' },
      })
      const view = put('w-1', {
        name: 'Bench A',
        shaping: {
          ...SHAPING,
          setTrafficShape: {
            ...SHAPING.setTrafficShape,
            directionValues: { download: 'down' },
            insecureSkipVerify: true,
            body: { mbit: '${mbit}' },
          },
        },
      })
      assert.deepEqual(
        view.shared.map((device) => device.id),
        ['w-1'],
      )
      assert.equal(view.shared[0]!.literalCredential, undefined)
      assert.equal(
        asNodeDevicesView(JSON.parse(JSON.stringify(view))).shared.length,
        1,
      )
      // A literal credential (a seeded call) is flagged.
      assert(
        literalCredential(
          deviceShaping(
            {
              setTrafficShape: {
                method: 'POST',
                url: 'https://x.test/?token=abc',
              },
              resetTrafficShape: { method: 'DELETE', url: 'https://x.test/' },
            },
            () => true,
          ),
        ),
      )
      assert(
        literalCredential({
          setTrafficShape: {
            method: 'POST',
            url: 'https://x.test/',
            headers: { Authorization: 'Bearer EXAMPLE' },
          },
          resetTrafficShape: { method: 'DELETE', url: 'https://x.test/' },
        }),
      )
      assert(!literalCredential(SHAPING))
      assert(!literalCredential(undefined))
      // A literal `%` (a seeded credential) or a parameter name that is no
      // pattern is read as written: never thrown, so the view still loads.
      const calling = (url: string): DeviceShaping => ({
        ...SHAPING,
        setTrafficShape: { method: 'POST', url },
      })
      assert(
        literalCredential(calling('https://router.test/x?password=50%off')),
      )
      assert(literalCredential(calling('https://router.test/x?a(=1&token=x')))
      assert(!literalCredential(calling('https://router.test/x?a(=1&b=%')))
      assert(
        !literalCredential(
          calling(
            'https://router.test/x?token={{secret:ROUTER_TOKEN}}#token=x',
          ),
        ),
      )
      const odd = put('w-1', {
        shaping: calling('https://router.test/x?password=50%off&a(=1'),
      })
      assert.equal(odd.shared[0]!.literalCredential, true)
      assert.equal(
        u.devices.view('mldsa65:w').shared[0]!.literalCredential,
        true,
      )
    })

    it('pushes the whole configuration at link up and once per burst of changes, with a rising revision and the applied answer', async () => {
      const u = unit()
      const link = await u.connect('mldsa65:w')
      assert.deepEqual(
        link.requests.map((request) => request.method),
        ['testDevices.seed', 'testDevices.config'],
      )
      assert.deepEqual(u.pushes(link)[0], {
        revision: 1,
        devices: [],
        engine: {
          leaseMaxSeconds: 28800,
          reservationLeadSeconds: 86400,
          installAppHosts: [],
        },
      })
      // The seed was asked once: the marker is set and nothing else changed.
      assert.equal(u.edits.count, 0)
      u.devices.put(manager, 'mldsa65:w', 'w-1', {
        name: 'Bench A',
        description: 'Shelf',
        capabilities: { camera: true },
        leaseMaxSeconds: 600,
      })
      u.devices.put(manager, 'mldsa65:w', 'w-2', {})
      assert.equal(u.devices.view('mldsa65:w').pending, true)
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.equal(u.pushes(link).length, 2, 'one push for the burst')
      assert.deepEqual(u.pushes(link)[1]!.devices, [
        {
          id: 'w-1',
          name: 'Bench A',
          description: 'Shelf',
          capabilities: { camera: true },
          leaseMaxSeconds: 600,
          offered: true,
        },
        { id: 'w-2', offered: true },
      ])
      assert.equal(u.pushes(link)[1]!.revision, 2)
      const view = u.devices.view('mldsa65:w')
      assert.deepEqual(view.applied, { revision: 2, at: 1234 })
      assert.equal(view.pending, false)
      // A cluster setting pushes every node; the device's maximum stays within the cluster's.
      await u.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 5,
        reservationLeadHours: 2,
        installAppHosts: ['builds.example.test'],
        aiMaxBudgetUsdPerCall: 1,
      })
      await sleep(PUSH_DEBOUNCE_MS + 150)
      const third = u.pushes(link)[2]!
      assert.equal(third.revision, 3)
      assert.deepEqual(third.engine, {
        leaseMaxSeconds: 300,
        reservationLeadSeconds: 7200,
        installAppHosts: ['builds.example.test'],
        aiMaxBudgetUsdPerCall: 1,
      })
      assert.equal(third.devices[0]!.leaseMaxSeconds, 300)
      // An error answer is the applied state; a warning too.
      const failing = await u.connect('mldsa65:f', (method) => {
        if (method === 'testDevices.seed') return { seed: null }
        throw new LinkError('This node runs no device engine')
      })
      assert.equal(
        u.devices.view('mldsa65:f').applied?.error,
        'This node runs no device engine',
      )
      assert.equal(failing.requests.length, 2)
      await u.connect('mldsa65:warn', (method, params) =>
        method === 'testDevices.seed'
          ? { seed: null }
          : {
              revision: (params as TestDevicesConfig).revision,
              appliedAt: 5,
              warning:
                'computer.json on warn was changed locally; it was left in place',
            },
      )
      assert.equal(
        u.devices.view('mldsa65:warn').applied?.error,
        'computer.json on warn was changed locally; it was left in place',
      )
      // A node away is pending, and its rows wait for its link.
      u.registry.nodes.get('mldsa65:w')!.connected = false
      u.registry.links.delete('mldsa65:w')
      u.registry.emit('disconnected', 'mldsa65:w')
      u.devices.put(manager, 'mldsa65:w', 'w-3', {})
      await sleep(PUSH_DEBOUNCE_MS + 100)
      assert.equal(u.pushes(link).length, 3)
      assert.equal(u.devices.view('mldsa65:w').pending, true)
      u.devices.stop()
    })

    it('a node one release behind: the older-node sentence and no seed, nothing else; its seed is adopted once it is upgraded', async () => {
      const u = unit()
      const seedAsked = (): unknown =>
        JSON.parse(
          (
            u.database.db
              .prepare(
                "SELECT settings FROM node_engines WHERE node='mldsa65:old'",
              )
              .get() as { settings: string } | undefined
          )?.settings ?? '{}',
        ).seedAsked
      const audits = (): number =>
        (
          u.database.db.prepare('SELECT count(*) n FROM audit').get() as {
            n: number
          }
        ).n
      await u.connect('mldsa65:old', (method) => {
        throw new LinkError(`${method} is not allowed`, 'not_allowed')
      })
      assert.equal(
        u.devices.view('mldsa65:old').notice,
        'This node runs Mason 2.0.0; its configuration applies after it is upgraded',
      )
      // Not asked: an older node has no seed method, so nothing is recorded.
      assert.equal(seedAsked(), undefined)
      assert.equal(audits(), 0)
      // The notice stands in for the push it cannot take: nothing is pending.
      assert.equal(u.devices.view('mldsa65:old').pending, false)
      assert.equal(u.devices.view('mldsa65:old').applied, null)
      // Upgraded, it links up again: its seed is asked now and adopted.
      const upgraded = await u.connect('mldsa65:old', (method, params) =>
        method === 'testDevices.seed'
          ? {
              seed: {
                source: 'mason',
                shareLocal: true,
                devices: [{ id: 'old-1' }, { id: 'old-2' }],
                installAppHosts: [],
                skipped: [],
              },
            }
          : { revision: (params as TestDevicesConfig).revision, appliedAt: 1 },
      )
      assert.deepEqual(
        upgraded.requests.map((request) => request.method),
        ['testDevices.seed', 'testDevices.config'],
      )
      assert.deepEqual(
        u.devices.view('mldsa65:old').shared.map((device) => device.id),
        ['old-1', 'old-2'],
      )
      assert.equal(u.devices.view('mldsa65:old').notice, undefined)
      assert.equal(u.devices.view('mldsa65:old').pending, false)
      assert.deepEqual(
        u.pushes(upgraded)[0]!.devices.map((device) => device.id),
        ['old-1', 'old-2'],
      )
      assert.equal(seedAsked(), true)
      assert.equal(audits(), 1)
    })

    it('an upgraded node whose first push fails: the older-node notice gives way to the error', async () => {
      const u = unit()
      await u.connect('mldsa65:old', (method) => {
        throw new LinkError(`${method} is not allowed`, 'not_allowed')
      })
      assert.equal(
        u.devices.view('mldsa65:old').notice,
        'This node runs Mason 2.0.0; its configuration applies after it is upgraded',
      )
      // Upgraded, its engine is not up yet when the push arrives.
      await u.connect('mldsa65:old', (method) => {
        if (method === 'testDevices.seed') return { seed: null }
        throw new Error('This node runs no device engine')
      })
      const view = u.devices.view('mldsa65:old')
      assert.equal(view.notice, undefined)
      assert.equal(view.applied?.error, 'This node runs no device engine')
      assert.equal(view.pending, false)
      // A link that closed mid-push proves nothing: the notice stands.
      await u.connect('mldsa65:old2', (method) => {
        throw new LinkError(`${method} is not allowed`, 'not_allowed')
      })
      await u.connect('mldsa65:old2', (method) => {
        if (method === 'testDevices.seed') return { seed: null }
        throw new LinkError('closed', 'closed')
      })
      assert.equal(
        u.devices.view('mldsa65:old2').notice,
        'This node runs Mason 2.0.0; its configuration applies after it is upgraded',
      )
      assert.equal(u.devices.view('mldsa65:old2').applied, null)
      u.devices.stop()
    })

    it('a configuration that cannot be built is the push’s error, the pushes queued behind it run, and nothing rejects', async () => {
      let failures = 1
      const u = unit({
        wda: (): undefined => {
          if (failures-- > 0)
            throw new Error('The WebDriverAgent rows are unreadable')
          return undefined
        },
      })
      const rejections: unknown[] = []
      const onRejection = (reason: unknown): void => {
        rejections.push(reason)
      }
      process.on('unhandledRejection', onRejection)
      try {
        // Link up: the first push cannot build its configuration, the
        // second (the burst behind it) can.
        const link = await u.connect('mldsa65:w')
        const view = u.devices.view('mldsa65:w')
        assert.equal(view.pending, false)
        assert.equal(
          view.applied?.error,
          'The WebDriverAgent rows are unreadable',
        )
        assert.equal(view.applied?.revision, 1)
        assert.equal(u.pushes(link).length, 0)
        const chained = Promise.all([
          u.devices.push('mldsa65:w'),
          u.devices.push('mldsa65:w'),
        ])
        await chained
        assert.equal(u.pushes(link).length, 2)
        assert.equal(u.devices.view('mldsa65:w').applied?.error, undefined)
        assert.equal(u.devices.view('mldsa65:w').applied?.revision, 3)
        // The debounced push behind a failed one runs too.
        failures = 1
        u.devices.schedulePush('mldsa65:w')
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(
          u.devices.view('mldsa65:w').applied?.error,
          'The WebDriverAgent rows are unreadable',
        )
        u.devices.schedulePush('mldsa65:w')
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, 3)
        assert.equal(u.devices.view('mldsa65:w').applied?.error, undefined)
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.deepEqual(rejections, [])
      } finally {
        process.off('unhandledRejection', onRejection)
        u.devices.stop()
      }
    })

    it('adopts a node’s seed once: rows, one audit row, the install hosts joined (a stored bundle prefix dropped), then the same devices pushed', async () => {
      const u = unit()
      await u.settings.set(localOperator, 'testDevices', {
        installAppHosts: ['a.example.test'],
      })
      // A bundle prefix stored before the area refused it.
      u.database.db
        .prepare(
          "UPDATE settings SET value=json_set(value,'$.wdaBundlePrefix','com.example') WHERE area='testDevices'",
        )
        .run()
      const literal = {
        setTrafficShape: {
          method: 'POST',
          url: 'https://shaper.example.test/set',
          headers: { Authorization: 'Bearer EXAMPLE-TOKEN' },
        },
        resetTrafficShape: {
          method: 'DELETE',
          url: 'https://shaper.example.test/set',
        },
      }
      const seed = {
        source: 'maestro-d',
        shareLocal: false,
        devices: [
          {
            id: 'host-1',
            description: 'Shelf',
            capabilities: { camera: true },
            shaping: literal,
          },
          { id: 'host-2', leaseMaxSeconds: 1800 },
        ],
        installAppHosts: ['b.example.test', 'a.example.test', 'bad host/'],
        skipped: ['--reservation-lead 12h'],
      }
      const before = u.edits.count
      const link = await u.connect('mldsa65:h', (method, params) =>
        method === 'testDevices.seed'
          ? {
              seed,
              devices: [
                ...seed.devices,
                { id: 'bad@id' },
                {
                  id: 'host-3',
                  shaping: { setTrafficShape: { method: 'GO' } },
                },
                { id: 'host-4', leaseMaxSeconds: 5 },
              ],
            }
          : { revision: (params as TestDevicesConfig).revision, appliedAt: 1 },
      )
      const view = u.devices.view('mldsa65:h')
      assert.deepEqual(
        view.shared.map((device) => [
          device.id,
          device.leaseMaxSeconds,
          device.literalCredential,
        ]),
        [
          ['host-1', undefined, true],
          ['host-2', 1800, undefined],
          ['host-3', undefined, undefined],
          ['host-4', undefined, undefined],
        ],
      )
      assert.equal(view.shared[0]!.description, 'Shelf')
      const audit = u.database.db
        .prepare('SELECT action,target,via FROM audit')
        .all()
        .map((row) => ({ ...row }))
      assert.deepEqual(audit.slice(-1), [
        {
          action: 'testDevices.seed',
          target: 'mldsa65:h',
          via: 'node:mldsa65:h',
        },
      ])
      assert.equal(u.edits.count, before + 1, 'one backup mark')
      assert.deepEqual(u.settings.value('testDevices')?.installAppHosts, [
        'a.example.test',
        'b.example.test',
      ])
      assert.equal(u.settings.value('testDevices')?.wdaBundlePrefix, undefined)
      assert(
        u.logs.some((line) => line.includes('skipped --reservation-lead 12h')),
      )
      assert(u.logs.some((line) => line.includes('host-3 was dropped')))
      const pushed = u.pushes(link)
      assert.equal(pushed.length, 1)
      assert.deepEqual(
        pushed[0]!.devices.map((device) => device.id),
        ['host-1', 'host-2', 'host-3', 'host-4'],
      )
      assert.deepEqual(pushed[0]!.devices[0]!.shaping, literal)
      // A second link up asks nothing: it has rows.
      const again = await u.connect('mldsa65:h')
      assert.deepEqual(
        again.requests.map((request) => request.method),
        ['testDevices.config'],
      )
      // A node with seedAsked and no rows is not asked either.
      await u.connect('mldsa65:n')
      const third = await u.connect('mldsa65:n')
      assert.deepEqual(
        third.requests.map((request) => request.method),
        ['testDevices.config'],
      )
      // A node whose seed cannot be read gets no push over what it shares.
      const failing = await u.connect('mldsa65:slow', (method) => {
        if (method === 'testDevices.seed')
          throw new LinkError('testDevices.seed timed out', 'timeout')
        return { revision: 1, appliedAt: 1 }
      })
      assert.deepEqual(
        failing.requests.map((request) => request.method),
        ['testDevices.seed'],
      )
      assert(
        u.logs.some((line) =>
          line.includes('could not read the seed of mldsa65:slow'),
        ),
      )
      assert.equal(u.devices.view('mldsa65:slow').pending, true)
      u.devices.stop()
    })

    it('drops a seeded device’s capabilities over 16 KB, so the node saves afterwards', async () => {
      const u = unit()
      await u.connect('mldsa65:h', (method, params) =>
        method === 'testDevices.seed'
          ? {
              seed: {
                source: 'maestro-d',
                shareLocal: false,
                devices: [
                  { id: 'host-1', capabilities: { big: 'x'.repeat(17000) } },
                  { id: 'host-2', capabilities: { camera: true } },
                ],
                installAppHosts: [],
                skipped: [],
              },
            }
          : { revision: (params as TestDevicesConfig).revision, appliedAt: 1 },
      )
      const view = u.devices.view('mldsa65:h')
      assert.deepEqual(
        view.shared.map((device) => [device.id, device.capabilities]),
        [
          ['host-1', undefined],
          ['host-2', { camera: true }],
        ],
      )
      assert(
        u.logs.some((line) =>
          line.includes(
            'the seeded capabilities of host-1 were dropped: over 16 KB',
          ),
        ),
      )
      // A save of the whole node, as the editor sends it, passes.
      const saved = u.devices.replace(manager, 'mldsa65:h', {
        devices: view.shared.map((device) => ({
          id: device.id,
          ...(device.capabilities == null
            ? {}
            : { capabilities: device.capabilities }),
        })),
      })
      assert.deepEqual(
        saved.shared.map((device) => device.id),
        ['host-1', 'host-2'],
      )
      u.devices.stop()
    })

    it("pushes the cluster's Mason hosts with the setting empty, and the setting's hosts besides", async () => {
      let hosts = ['mason.example.test', '10.0.0.5']
      const u = unit({ masonHosts: () => hosts })
      const link = await u.connect('mldsa65:w')
      assert.deepEqual(u.pushes(link)[0]!.engine.installAppHosts, [
        '10.0.0.5',
        'mason.example.test',
      ])
      await u.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 480,
        reservationLeadHours: 24,
        installAppHosts: ['builds.example.test', 'mason.example.test'],
      })
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.deepEqual(u.pushes(link)[1]!.engine.installAppHosts, [
        '10.0.0.5',
        'builds.example.test',
        'mason.example.test',
      ])
      // The setting keeps only what it was given.
      assert.deepEqual(u.settings.value('testDevices')?.installAppHosts, [
        'builds.example.test',
        'mason.example.test',
      ])
      hosts = []
      u.devices.pushAll()
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.deepEqual(u.pushes(link)[2]!.engine.installAppHosts, [
        'builds.example.test',
        'mason.example.test',
      ])
    })

    it('a seed that adds install hosts reaches every node, not only the seeded one', async () => {
      const u = unit()
      const other = await u.connect('mldsa65:other')
      assert.equal(u.pushes(other).length, 1)
      await u.connect('mldsa65:h', (method, params) =>
        method === 'testDevices.seed'
          ? {
              seed: {
                source: 'maestro-d',
                shareLocal: false,
                devices: [{ id: 'host-1' }],
                installAppHosts: ['c.example.test'],
                skipped: [],
              },
            }
          : { revision: (params as TestDevicesConfig).revision, appliedAt: 1 },
      )
      await sleep(PUSH_DEBOUNCE_MS + 150)
      const pushed = u.pushes(other)
      assert.equal(pushed.length, 2)
      assert.deepEqual(pushed[1]!.engine.installAppHosts, ['c.example.test'])
      u.devices.stop()
    })

    it('keeps a lease maximum above the cluster’s that a device already holds (seeded, or the maximum lowered), and the push caps it', async () => {
      const u = unit()
      const link = await u.connect('mldsa65:w')
      u.devices.put(manager, 'mldsa65:w', 'w-1', { leaseMaxSeconds: 7230 })
      u.devices.put(manager, 'mldsa65:w', 'w-2', {})
      await u.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 60,
      })
      // A save of the whole node sends the stored value back: kept.
      const view = u.devices.replace(manager, 'mldsa65:w', {
        devices: [
          { id: 'w-1', leaseMaxSeconds: 7230, description: 'Shelf' },
          { id: 'w-2' },
        ],
      })
      assert.equal(view.shared[0]!.leaseMaxSeconds, 7230)
      assert.equal(view.shared[0]!.description, 'Shelf')
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.equal(u.pushes(link).at(-1)!.devices[0]!.leaseMaxSeconds, 3600)
      // A new value above the maximum, or another device's, is refused.
      for (const [id, seconds] of [
        ['w-1', 7200],
        ['w-2', 7230],
      ] as const)
        assert.throws(
          () =>
            u.devices.put(manager, 'mldsa65:w', id, {
              leaseMaxSeconds: seconds,
            }),
          /from 60 to the cluster's maximum, 3600/,
        )
      u.devices.stop()
    })

    it('unshares: at once when free; after the lease or reservation ends when held, or once the device is gone; at once when the manager ends the lease', async () => {
      const u = unit()
      const ended: unknown[] = []
      const link = await u.connect('mldsa65:w', (method, params) => {
        if (method === 'testDevices.seed') return { seed: null }
        if (method === 'testDevices.endLeases') {
          ended.push(params)
          return { ended: ['lease-1'] }
        }
        return {
          revision: (params as TestDevicesConfig).revision,
          appliedAt: 1,
        }
      })
      for (const id of ['w-1', 'w-2', 'w-3'])
        u.devices.put(manager, 'mldsa65:w', id, {})
      const report = (devices: unknown[]): void => {
        u.devices.methods().events['testDevices.discovered']!(
          { devices },
          link as unknown as Link,
        )
      }
      report([
        { id: 'w-1' },
        { id: 'w-2', lease: { holder: 'account:2', expiresAt: 'x' } },
        {
          id: 'w-3',
          reservations: [
            { holder: 'account:2', startsAt: 'a', expiresAt: 'b' },
          ],
        },
        { id: 'w-4' },
        'junk',
      ])
      assert.deepEqual(
        u.devices
          .view('mldsa65:w')
          .discovered.map((device) => [device.id, device.shared]),
        [
          ['w-1', true],
          ['w-2', true],
          ['w-3', true],
          ['w-4', false],
        ],
      )
      await u.devices.remove(manager, 'mldsa65:w', 'w-1', false)
      await u.devices.remove(manager, 'mldsa65:w', 'w-2', false)
      await u.devices.remove(manager, 'mldsa65:w', 'w-3', false)
      await assert.rejects(
        u.devices.remove(manager, 'mldsa65:w', 'w-9', false),
        /w-9 is not shared on this node/,
      )
      let view = u.devices.view('mldsa65:w')
      assert.deepEqual(
        view.shared.map((device) => [device.id, device.unshareAfterLease]),
        [
          ['w-2', true],
          ['w-3', true],
        ],
      )
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.deepEqual(u.pushes(link).at(-1)!.devices, [
        { id: 'w-2', offered: false },
        { id: 'w-3', offered: false },
      ])
      // The reservation became a lease: still held.
      report([
        { id: 'w-2', lease: { holder: 'account:2', expiresAt: 'x' } },
        { id: 'w-3', lease: { holder: 'account:2', expiresAt: 'y' } },
      ])
      assert.equal(u.devices.view('mldsa65:w').shared.length, 2)
      // Gone from the report (unplugged, deleted): it holds nothing, so its
      // row goes, and is pushed. Still held: kept.
      report([{ id: 'w-2', lease: { holder: 'account:2', expiresAt: 'x' } }])
      view = u.devices.view('mldsa65:w')
      assert.deepEqual(
        view.shared.map((device) => device.id),
        ['w-2'],
      )
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.deepEqual(u.pushes(link).at(-1)!.devices, [
        { id: 'w-2', offered: false },
      ])
      // Free: gone, and pushed.
      report([{ id: 'w-2' }])
      assert.deepEqual(u.devices.view('mldsa65:w').shared, [])
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.deepEqual(u.pushes(link).at(-1)!.devices, [])
      // Shared again while waiting: offered again.
      u.devices.put(manager, 'mldsa65:w', 'w-2', {})
      report([{ id: 'w-2', lease: { holder: 'account:2', expiresAt: 'x' } }])
      await u.devices.remove(manager, 'mldsa65:w', 'w-2', false)
      assert.equal(
        u.devices.view('mldsa65:w').shared[0]!.unshareAfterLease,
        true,
      )
      u.devices.put(manager, 'mldsa65:w', 'w-2', {})
      assert.equal(
        u.devices.view('mldsa65:w').shared[0]!.unshareAfterLease,
        false,
      )
      report([{ id: 'w-2', lease: { holder: 'account:2', expiresAt: 'x' } }])
      await u.devices.remove(manager, 'mldsa65:w', 'w-2', true)
      assert.deepEqual(ended, [{ devices: ['w-2'] }])
      assert.deepEqual(u.devices.view('mldsa65:w').shared, [])
      // A whole replace keeps a held device waiting, and the engine's adb path.
      u.devices.put(manager, 'mldsa65:w', 'w-2', {})
      u.devices.replace(manager, 'mldsa65:w', {
        devices: [{ id: 'w-5' }],
        engine: { adbPath: '/opt/adb' },
      })
      view = u.devices.view('mldsa65:w')
      assert.deepEqual(
        view.shared.map((device) => [device.id, device.unshareAfterLease]),
        [
          ['w-2', true],
          ['w-5', false],
        ],
      )
      assert.deepEqual(view.engine, { adbPath: '/opt/adb' })
      u.devices.replace(manager, 'mldsa65:w', { devices: [], engine: {} })
      assert.deepEqual(u.devices.view('mldsa65:w').engine, {})
      // A report from a link that is not the node's is ignored.
      u.devices.methods().events['testDevices.discovered']!({ devices: [] }, {
        peer: { fingerprint: 'mldsa65:w' },
      } as unknown as Link)
      u.devices.methods().events['testDevices.discovered']!(
        { devices: [] },
        {} as unknown as Link,
      )
      assert.equal(u.devices.view('mldsa65:w').discovered.length, 1)
      // Away, its lease cannot be ended.
      u.registry.nodes.get('mldsa65:w')!.connected = false
      await assert.rejects(
        u.devices.remove(manager, 'mldsa65:w', 'w-2', true),
        /not connected, so its leases cannot be ended now/,
      )
      u.devices.stop()
    })

    it('sends each node only its own secrets: its screen when mac is shared, the shaping names its calls use, the AI keys with AI checks', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      await u.connect('mldsa65:v')
      await u.settings.set(localOperator, 'testSecrets', {
        screens: {
          'mldsa65:w': { vncPassword: 'w-vnc', macosPassword: 'w-mac' },
          'mldsa65:v': { vncPassword: 'v-vnc', macosPassword: 'v-mac' },
        },
        shaping: { ROUTER_TOKEN: 'router', OTHER: 'other' },
        ai: { jev: 'jev', anthropic: 'anthropic' },
      })
      u.devices.put(manager, 'mldsa65:w', 'w-1', { shaping: SHAPING })
      assert.equal(
        u.devices.configFor('mldsa65:w', 1).secrets?.screen,
        undefined,
      )
      u.devices.put(manager, 'mldsa65:w', 'mac', { name: 'Screen' })
      assert.deepEqual(u.devices.configFor('mldsa65:w', 1).secrets, {
        screen: { vncPassword: 'w-vnc', macosPassword: 'w-mac' },
        shaping: { ROUTER_TOKEN: 'router' },
      })
      assert.equal(u.devices.configFor('mldsa65:v', 1).secrets, undefined)
      await u.settings.set(localOperator, 'testDevices', { aiChecks: true })
      assert.deepEqual(u.devices.configFor('mldsa65:v', 1).secrets, {
        ai: { jev: 'jev', anthropic: 'anthropic' },
      })
      assert.equal(u.devices.usedBy('ROUTER_TOKEN'), 'mldsa65:w/w-1')
      assert.equal(u.devices.usedBy('OTHER'), undefined)
      await assert.rejects(
        u.settings.set(localOperator, 'testSecrets', {
          shaping: { OTHER: { keep: true } },
        }),
        /Secret ROUTER_TOKEN is used by mldsa65:w\/w-1/,
      )
      u.devices.stop()
    })

    it('each change writes one audit row in its transaction and marks the database edited once', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      const count = (): number =>
        (
          u.database.db
            .prepare(
              "SELECT count(*) n FROM audit WHERE action='testDevices.config'",
            )
            .get() as { n: number }
        ).n
      for (const [change, target] of [
        [
          (): unknown => u.devices.put(manager, 'mldsa65:w', 'w-1', {}),
          'mldsa65:w/w-1',
        ],
        [
          (): unknown =>
            u.devices.replace(manager, 'mldsa65:w', {
              devices: [{ id: 'w-1' }, { id: 'w-2' }],
            }),
          'mldsa65:w',
        ],
        [
          async (): Promise<unknown> =>
            await u.devices.remove(manager, 'mldsa65:w', 'w-2', false),
          'mldsa65:w/w-2',
        ],
      ] as const) {
        const before = { audit: count(), edits: u.edits.count }
        await change()
        assert.equal(count(), before.audit + 1)
        assert.equal(u.edits.count, before.edits + 1)
        assert.deepEqual(
          {
            ...u.database.db
              .prepare(
                'SELECT action,target,via FROM audit ORDER BY rowid DESC LIMIT 1',
              )
              .get(),
          },
          { action: 'testDevices.config', target, via: 'key:nd-manager' },
        )
      }
      // A refused change writes nothing.
      const before = count()
      assert.throws(() =>
        u.devices.put(manager, 'mldsa65:w', 'w-1', { name: '' }),
      )
      assert.equal(count(), before)
      u.devices.stop()
    })
  })

  describe("a found device's readiness", function () {
    it('U28 a report’s ready and statusMessage reach the view’s discovered devices', async () => {
      const u = unit()
      await u.connect('mldsa65:w1')
      const message = 'Allow USB debugging on the phone (tap Always allow)'
      u.devices.discovered('mldsa65:w1', {
        devices: [
          {
            id: 'RFCW208HXPL',
            platform: 'android',
            kind: 'device',
            state: 'unauthorized',
            ready: false,
            statusMessage: message,
          },
          { id: 'a-1', platform: 'mock', state: 'device', ready: true },
        ],
      })
      const [phone, mock] = u.devices.view('mldsa65:w1').discovered
      assert.equal(phone?.ready, false)
      assert.equal(phone?.statusMessage, message)
      assert.equal(phone?.state, 'unauthorized')
      assert.equal(mock?.ready, true)
      assert.equal(mock?.statusMessage, undefined)
      // Approved: the next report says ready, with no message.
      u.devices.discovered('mldsa65:w1', {
        devices: [
          {
            id: 'RFCW208HXPL',
            platform: 'android',
            kind: 'device',
            model: 'SM-S911U',
            state: 'device',
            ready: true,
          },
        ],
      })
      const [ready] = u.devices.view('mldsa65:w1').discovered
      assert.equal(ready?.ready, true)
      assert.equal(ready?.statusMessage, undefined)
      assert.equal(ready?.model, 'SM-S911U')
    })
  })

  describe('what a shared device was last seen as', function () {
    it('U30 follows its node’s reports, keeps a model a later report lacks, survives the device leaving, and is written for no unshared device', async () => {
      const u = unit()
      await u.connect('mldsa65:w1')
      const seen = (id: string): unknown =>
        u.devices.view('mldsa65:w1').shared.find((device) => device.id === id)
          ?.lastSeen
      const s23 = {
        id: 'RFCW208HXPL',
        name: 'Galaxy S23',
        platform: 'android',
        kind: 'device',
        model: 'SM-S911U',
        osVersion: '16',
        state: 'device',
        ready: true,
      }
      u.devices.discovered('mldsa65:w1', {
        devices: [s23, { id: 'b-1', platform: 'mock', name: 'b-1' }],
      })
      // Shared now: named by what the node lists it as.
      const before = u.database.now()
      u.devices.put(manager, 'mldsa65:w1', 'RFCW208HXPL', {})
      u.devices.put(manager, 'mldsa65:w1', 'never-1', {})
      const first = seen('RFCW208HXPL') as { at: number }
      assert.deepEqual(first, {
        name: 'Galaxy S23',
        platform: 'android',
        kind: 'device',
        model: 'SM-S911U',
        osVersion: '16',
        at: first.at,
      })
      assert(first.at >= before)
      // Shared but never reported: nothing seen.
      assert.equal(seen('never-1'), undefined)
      // b-1 is not shared: no row is written for it.
      const rows = (): number =>
        (
          u.database.db
            .prepare('SELECT count(*) AS n FROM node_devices')
            .get() as { n: number }
        ).n
      assert.equal(rows(), 2)
      // Not allowed yet: the report has no name or model; what was seen stays, unwritten.
      u.devices.discovered('mldsa65:w1', {
        devices: [
          {
            id: 'RFCW208HXPL',
            platform: 'android',
            kind: 'device',
            state: 'unauthorized',
            ready: false,
          },
        ],
      })
      assert.deepEqual(seen('RFCW208HXPL'), first)
      // Still listed and unchanged half an hour on: seen then, so with a
      // node's report every 20 minutes a device that leaves while the
      // master is down was seen within the hour.
      const clock = u.database as unknown as { now: () => number }
      const real = clock.now
      clock.now = (): number => real() + SEEN_REFRESH_MS
      try {
        u.devices.discovered('mldsa65:w1', { devices: [s23] })
        assert(
          (seen('RFCW208HXPL') as { at: number }).at >=
            first.at + SEEN_REFRESH_MS,
        )
      } finally {
        clock.now = real
      }
      // A new OS version is written.
      u.devices.discovered('mldsa65:w1', {
        devices: [{ ...s23, osVersion: '17' }],
      })
      const updated = seen('RFCW208HXPL') as { osVersion: string; at: number }
      assert.equal(updated.osVersion, '17')
      assert(updated.at >= first.at)
      // Unplugged: still named, and seen until now.
      u.devices.discovered('mldsa65:w1', { devices: [] })
      const gone = seen('RFCW208HXPL') as { model: string; at: number }
      assert.equal(gone.model, 'SM-S911U')
      assert(gone.at >= updated.at)
      assert.equal(rows(), 2)
      // A node with nothing shared keeps nothing.
      await u.connect('mldsa65:w2')
      u.devices.discovered('mldsa65:w2', { devices: [s23] })
      assert.deepEqual(u.devices.view('mldsa65:w2').shared, [])
      u.devices.stop()
    })
  })

  describe("a node's adb", function () {
    const typed = (u: Unit, fingerprint: string, type: string): void => {
      u.registry.add(fingerprint)
      ;(u.registry.nodes.get(fingerprint) as { type: string }).type = type
    }

    it('U21 pushes engine.android only for a node whose type has the Android licences accepted, and always names its type', () => {
      const accepted = new Set(['droid'])
      const u = unit({ androidLicencesAccepted: (type) => accepted.has(type) })
      typed(u, 'mldsa65:w1', 'droid')
      typed(u, 'mldsa65:w2', 'mac')
      typed(u, 'mldsa65:w3', '')
      const engine = (fp: string): TestDevicesConfig['engine'] =>
        u.devices.configFor(fp, 1).engine
      assert.equal(engine('mldsa65:w1').nodeType, 'droid')
      assert.deepEqual(engine('mldsa65:w1').android, {
        nodeType: 'droid',
        licencesAccepted: true,
      })
      assert.equal(engine('mldsa65:w2').nodeType, 'mac')
      assert.equal(engine('mldsa65:w2').android, undefined)
      assert.equal(engine('mldsa65:w3').nodeType, undefined)
      assert.equal(engine('mldsa65:w3').android, undefined)
      accepted.add('mac')
      assert.deepEqual(engine('mldsa65:w2').android, {
        nodeType: 'mac',
        licencesAccepted: true,
      })
      // Without the option no node may install.
      const plain = unit()
      typed(plain, 'mldsa65:w1', 'droid')
      assert.equal(
        plain.devices.configFor('mldsa65:w1', 1).engine.android,
        undefined,
      )
    })

    it("U22 a report's adb reaches engine.adb; a report without one, or one that does not read, leaves none", async () => {
      const u = unit()
      await u.connect('mldsa65:w1')
      const adb = {
        path: '/data/worker/tools/android/sdk/platform-tools/adb',
        source: 'mason',
        foreignServer: { pid: 7, path: '/opt/homebrew/bin/adb' },
      }
      u.devices.discovered('mldsa65:w1', { devices: [], adb })
      assert.deepEqual(u.devices.view('mldsa65:w1').engine, { adb })
      u.devices.discovered('mldsa65:w1', { devices: [] })
      assert.deepEqual(u.devices.view('mldsa65:w1').engine, {})
      u.devices.discovered('mldsa65:w1', {
        devices: [],
        adb: { source: 'elsewhere' },
      })
      assert.deepEqual(u.devices.view('mldsa65:w1').engine, {})
      u.devices.discovered('mldsa65:w1', {
        devices: [],
        adb: { source: 'none', error: 'No adb on this node' },
      })
      assert.equal(
        u.devices.view('mldsa65:w1').engine.adb?.error,
        'No adb on this node',
      )
      // A removed node's adb is forgotten.
      u.registry.emit('removed', 'mldsa65:w1')
      u.registry.add('mldsa65:w1')
      assert.deepEqual(u.devices.view('mldsa65:w1').engine, {})
    })

    it("U22 restartAdb asks the node's testDevices.restartAdb and keeps its answer; an older node is 409; any other failure is a 502 refusal", async () => {
      const u = unit()
      let answer: unknown = { path: '/opt/adb', source: 'setting' }
      let fail: Error | undefined
      const link = await u.connect('mldsa65:w1', (method, params) => {
        if (method === 'testDevices.restartAdb') {
          if (fail != null) throw fail
          return answer
        }
        return method === 'testDevices.config'
          ? { revision: (params as TestDevicesConfig).revision, appliedAt: 1 }
          : { seed: null }
      })
      assert.deepEqual(await u.devices.restartAdb('mldsa65:w1'), {
        path: '/opt/adb',
        source: 'setting',
      })
      assert(link.requests.some((r) => r.method === 'testDevices.restartAdb'))
      assert.deepEqual(u.devices.view('mldsa65:w1').engine.adb, {
        path: '/opt/adb',
        source: 'setting',
      })
      answer = {
        path: '/opt/adb',
        source: 'setting',
        foreignServer: { pid: 9, path: '/other/adb' },
      }
      await u.devices.restartAdb('mldsa65:w1')
      assert(
        u.logs.some((line) =>
          line.includes('/other/adb (pid 9) still listens'),
        ),
      )
      fail = new LinkError(
        'testDevices.restartAdb is not allowed',
        'not_allowed',
      )
      await assert.rejects(
        u.devices.restartAdb('mldsa65:w1'),
        (error: unknown) =>
          error instanceof NodeDevicesRefusal &&
          error.status === 409 &&
          error.message === 'Update w1 to restart its adb server from here',
      )
      fail = new LinkError('The link closed', 'closed')
      await assert.rejects(
        u.devices.restartAdb('mldsa65:w1'),
        (error: unknown) =>
          error instanceof NodeRequestFailed &&
          error.message === 'The link closed',
      )
      fail = undefined
      answer = { source: 'nowhere' }
      await assert.rejects(
        u.devices.restartAdb('mldsa65:w1'),
        (error: unknown) =>
          error instanceof NodeRequestFailed &&
          error.message === 'w1 answered no adb status',
      )
      // Not connected, unknown, and the master with no engine of its own.
      u.registry.links.delete('mldsa65:w1')
      await assert.rejects(
        u.devices.restartAdb('mldsa65:w1'),
        (error: unknown) =>
          error instanceof NodeDevicesRefusal &&
          error.status === 409 &&
          error.message === 'w1 is not connected',
      )
      await assert.rejects(
        u.devices.restartAdb('mldsa65:nobody'),
        (error: unknown) =>
          error instanceof NodeDevicesRefusal && error.status === 404,
      )
      await assert.rejects(
        u.devices.restartAdb('mldsa65:master'),
        (error: unknown) =>
          error instanceof NodeDevicesRefusal &&
          error.status === 409 &&
          error.message === 'main runs no device engine',
      )
      // The master's own engine, in process.
      let localAnswer: unknown = { path: '/m/adb', source: 'mason' }
      await u.devices.attachLocal({
        apply: async (config) => ({ revision: config.revision, appliedAt: 1 }),
        seed: async () => ({ seed: null }),
        endLeases: async () => ({ ended: [] }),
        restartAdb: async () => {
          if (localAnswer instanceof Error) throw localAnswer
          return localAnswer
        },
      })
      assert.deepEqual(await u.devices.restartAdb('mldsa65:master'), {
        path: '/m/adb',
        source: 'mason',
      })
      assert.deepEqual(u.devices.view('mldsa65:master').engine.adb, {
        path: '/m/adb',
        source: 'mason',
      })
      localAnswer = new Error('main has no adb to restart its server with')
      await assert.rejects(
        u.devices.restartAdb('mldsa65:master'),
        (error: unknown) =>
          error instanceof NodeRequestFailed &&
          error.message === 'main has no adb to restart its server with',
      )
    })
  })

  describe('on a cluster', function () {
    let c: Cluster
    let keys: {
      manager: string
      developer: string
      listed: string
      tester: string
    }
    let binary: string
    before(async () => {
      const dir = root('nd-cluster-')
      binary = fakeEngineBinary(path.join(dir, 'bin'))
      c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary },
        workers: [{ name: 'w1' }],
      })
      await c.startHost('h')
      const master = c.master.master!
      keys = {
        manager: master.keys.create(localOperator, {
          role: 'manager',
          name: 'nd manager',
        }).token,
        developer: master.keys.create(localOperator, {
          role: 'developer',
          name: 'nd developer',
        }).token,
        listed: master.keys.create(localOperator, {
          role: 'manager',
          name: 'nd listed',
          permissions: ['testDevices.read', 'nodes.read'],
        }).token,
        tester: master.keys.create(localOperator, {
          role: 'tester',
          name: 'nd tester',
        }).token,
      }
    })
    after(async () => {
      await c?.close()
    })
    const home = (name: string): string => path.join(c.root, `${name}-daemon`)
    const config = (name: string): Record<string, unknown> =>
      JSON.parse(
        readFileSync(path.join(home(name), 'config.json'), 'utf8'),
      ) as Record<string, unknown>
    /**
     * How many devices a node's `config.json` shares, for polling: undefined
     * until the node first writes the file (its seed at its engine's first
     * READY, or the master's first push).
     */
    const shared = (name: string): number | undefined =>
      existsSync(path.join(home(name), 'config.json'))
        ? (config(name).hubDevices as unknown[]).length
        : undefined

    it('GET shows discovered and shared side by side to a manager; 403 to a developer and to a key without testDevices.manage', async () => {
      const fp = c.fingerprint('w1')
      await c.until(
        () =>
          c.master.master!.nodeDevices.view(fp).discovered.length === 2 ||
          undefined,
        20_000,
        'w1 report',
      )
      const got = await c.api(
        'GET',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        undefined,
        keys.manager,
      )
      assert.equal(got.status, 200, got.text)
      const clean = asNodeDevicesView(got.json)
      assert.deepEqual(clean.node.role, 'worker')
      assert.deepEqual(clean.shared, [])
      assert.deepEqual(
        clean.discovered.map((device) => [device.id, device.shared]),
        [
          ['mock-1', false],
          ['mock-2', false],
        ],
      )
      assert.equal(clean.applied?.revision, 1)
      const developer = await c.api(
        'GET',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        undefined,
        keys.developer,
      )
      assert.deepEqual(
        [developer.status, developer.json],
        [403, { error: 'Not allowed for the developer role' }],
      )
      const listed = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/mock-1`,
        {},
        keys.listed,
      )
      assert.deepEqual(
        [listed.status, listed.json],
        [
          403,
          {
            error:
              "This key's permission list does not include testDevices.manage",
          },
        ],
      )
      const missing = await c.api(
        'GET',
        '/api/v2/nodes/mldsa65%3Anone/devices',
        undefined,
        keys.manager,
      )
      assert.deepEqual(
        [missing.status, missing.json],
        [404, { error: 'No node has that fingerprint' }],
      )
      const bad = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/mac`,
        { capabilities: {} },
        keys.manager,
      )
      assert.equal(bad.status, 400)
    })

    it('PUT reaches the worker’s config.json within the debounce, with its audit row; NodeView counts it', async () => {
      const fp = c.fingerprint('w1')
      const put = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/mock-1`,
        {
          name: 'Bench A',
          description: 'Shelf',
          capabilities: { camera: true },
        },
        keys.manager,
      )
      assert.equal(put.status, 200, put.text)
      await c.until(() => shared('w1') === 1 || undefined, 5000, 'the push')
      assert.deepEqual(config('w1').hubDevices, [
        {
          id: 'mock-1',
          name: 'Bench A',
          description: 'Shelf',
          capabilities: { camera: true },
        },
      ])
      const applied = await c.until(() => {
        const view = c.master.master!.nodeDevices.view(fp)
        return view.applied != null &&
          view.applied.revision >= 2 &&
          !view.pending
          ? view
          : undefined
      })
      assert.equal(applied.applied?.error, undefined)
      const audit = c.master
        .master!.database.db.prepare(
          'SELECT action,target FROM audit ORDER BY rowid DESC LIMIT 1',
        )
        .get()
      assert.deepEqual(
        { ...audit },
        { action: 'testDevices.config', target: `${fp}/mock-1` },
      )
      const nodes = await c.api('GET', '/api/v2/nodes')
      assert.equal(
        nodes.json.find(
          (node: { fingerprint: string }) => node.fingerprint === fp,
        ).sharedDevices,
        1,
      )
      // The whole configuration at once.
      const whole = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        { devices: [{ id: 'mock-1' }, { id: 'mock-2', leaseMaxSeconds: 600 }] },
        keys.manager,
      )
      assert.equal(whole.status, 200, whole.text)
      await c.until(
        () => shared('w1') === 2 || undefined,
        5000,
        'the whole push',
      )
      const removed = await c.api(
        'DELETE',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/mock-2`,
        undefined,
        keys.manager,
      )
      assert.equal(removed.status, 200, removed.text)
      assert.deepEqual(
        removed.json.shared.map((device: { id: string }) => device.id),
        ['mock-1'],
      )
    })

    it('a host is configured the same way', async () => {
      const fp = c.fingerprint('h')
      const put = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices/mock-2`,
        {},
        keys.manager,
      )
      assert.equal(put.status, 200, put.text)
      assert.equal(put.json.node.role, 'host')
      await c.until(() => shared('h') === 1 || undefined, 5000, 'the host push')
    })

    it("the master's own fingerprint configures its engine in process, with its adb path, and its seed was asked once", async () => {
      const master = c.master.master!
      const fp = c.master.identity.fingerprint
      const db = master.database.db
      assert.equal(
        db.prepare('SELECT 1 FROM nodes WHERE fingerprint=?').get(fp),
        undefined,
        'no co-worker row',
      )
      assert.deepEqual(
        JSON.parse(
          (
            db
              .prepare('SELECT settings FROM node_engines WHERE node=?')
              .get(fp) as { settings: string }
          ).settings,
        ),
        { seedAsked: true },
      )
      const got = await c.api(
        'GET',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        undefined,
        keys.manager,
      )
      assert.equal(got.status, 200, got.text)
      assert.equal(got.json.node.role, 'master')
      assert.equal(got.json.node.connected, true)
      const starts = fakeEngineStarts(home('master')).length
      const adb = path.join(c.root, 'adb-stub')
      const put = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        { devices: [{ id: 'mock-1' }], engine: { adbPath: `${adb}/` } },
        keys.manager,
      )
      assert.equal(put.status, 200, put.text)
      await c.until(
        () =>
          fakeEngineStarts(home('master')).length === starts + 1 || undefined,
        20_000,
        'the restart',
      )
      assert(
        fakeEngineStarts(home('master')).at(-1)!.path!.startsWith(`${adb}:`),
      )
      assert.deepEqual(config('master').hubDevices, [{ id: 'mock-1' }])
      // A restart asks nothing again: seedAsked stays, and nothing is audited.
      const audits = (
        db
          .prepare(
            "SELECT count(*) n FROM audit WHERE action='testDevices.seed'",
          )
          .get() as { n: number }
      ).n
      await c.restartMaster()
      const again = c.master.master!.database.db
      await c.until(
        () => c.master.master!.nodeDevices.view(fp).applied ?? undefined,
        20_000,
        'the own push after the restart',
      )
      assert.equal(
        (
          again
            .prepare(
              "SELECT count(*) n FROM audit WHERE action='testDevices.seed'",
            )
            .get() as { n: number }
        ).n,
        audits,
      )
      assert.equal(
        existsSync(path.join(c.master.dir, 'test-devices', 'seeded.json')),
        true,
      )
    })

    it('removing a paired worker deletes its rows in both tables and its screen’s passwords', async () => {
      const master = c.master.master!
      await c.startWorker({ name: 'w2' })
      const fp = c.fingerprint('w2')
      await c.until(
        () => master.nodeDevices.view(fp).applied ?? undefined,
        20_000,
        'w2 configured',
      )
      const own = c.master.identity.fingerprint
      await master.settings.set(localOperator, 'testSecrets', {
        screens: {
          [fp]: { vncPassword: 'v2', macosPassword: 'm2' },
          [own]: { vncPassword: 'v1', macosPassword: 'm1' },
        },
      })
      master.nodeDevices.put(localOperator, fp, 'mock-1', {})
      master.nodeDevices.replace(localOperator, fp, {
        devices: [{ id: 'mock-1' }],
        engine: { adbPath: '/opt/adb' },
      })
      const db = master.database.db
      const rows = (): number[] =>
        ['node_devices', 'node_engines'].map(
          (table) =>
            (
              db
                .prepare(`SELECT count(*) n FROM ${table} WHERE node=?`)
                .get(fp) as { n: number }
            ).n,
        )
      assert.deepEqual(rows(), [1, 1])
      const done = await c.api(
        'DELETE',
        `/api/v2/nodes/${encodeURIComponent(fp)}`,
      )
      assert.equal(done.status, 200, done.text)
      assert.deepEqual(rows(), [0, 0])
      const screens = (
        master.settings.value('testSecrets') as {
          screens: Record<string, unknown>
        }
      ).screens
      assert.deepEqual(Object.keys(screens), [own])
      const gone = await c.api(
        'GET',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        undefined,
        keys.manager,
      )
      assert.equal(gone.status, 404)
      // The node itself let go of what it had.
      const data = c.workers.get('w2')!.dir
      await c.until(
        () => existsSync(path.join(data, 'test-devices-removed')) || undefined,
        10_000,
        'the removal on w2',
      )
      await c.stopWorker('w2')
    })

    it('a master with its co-worker: removing the co-worker’s row leaves the engine’s rows', async () => {
      const dir = root('nd-coworker-')
      const co = await cluster(path.join(dir, 'cluster'), {
        coWorker: true,
        engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
      })
      try {
        const master = co.master.master!
        const fp = co.master.identity.fingerprint
        await co.until(
          () => master.nodeDevices.view(fp).applied ?? undefined,
          20_000,
          'the own push',
        )
        master.nodeDevices.replace(localOperator, fp, {
          devices: [{ id: 'mock-1' }],
          engine: { adbPath: '/opt/adb' },
        })
        // The Nodes page cannot remove the master's own worker; the control
        // socket can.
        const refused = await co.api(
          'DELETE',
          `/api/v2/nodes/${encodeURIComponent(fp)}`,
        )
        assert.equal(refused.status, 409, refused.text)
        await controlRequest(co.master.dir, 'nodes.remove', { fingerprint: fp })
        const got = await co.api(
          'GET',
          `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        )
        assert.equal(got.status, 200, got.text)
        assert.deepEqual(
          got.json.shared.map((device: { id: string }) => device.id),
          ['mock-1'],
        )
        // The setting stays; the engine's own adb report is beside it.
        assert.equal(got.json.engine.adbPath, '/opt/adb')
      } finally {
        await co.close()
      }
    })

    it('a seeded worker: its maestro-d hub’s devices become its rows at its first link up', async () => {
      const master = c.master.master!
      // A fake engine that lists the seeded ids.
      const name = 'seeded'
      setFakeAdminListing(home(name), {
        devices: [{ id: 'host-1@${name}' }, { id: 'host-2@${name}' }],
      })
      const maestro = path.join(c.root, `${name}-maestro-d`)
      mkdirSync(path.join(maestro, 'run', 'hub'), { recursive: true })
      writeFileSync(
        path.join(maestro, 'config.json'),
        JSON.stringify({
          hubDevices: [{ id: 'host-1', description: 'Shelf' }],
        }),
        { mode: 0o600 },
      )
      writeFileSync(
        path.join(maestro, 'run', 'hub', 'daemon.json'),
        JSON.stringify({
          hub: 'fixture',
          startArgs: [
            'hub',
            'start',
            '--share-device',
            'host-2',
            '--lease-max',
            'host-2=30m',
            '--reservation-lead',
            '12h',
          ],
        }),
      )
      await c.startWorker({ name })
      const fp = c.fingerprint(name)
      const view = await c.until(
        () => {
          const current = master.nodeDevices.view(fp)
          return current.shared.length === 2 ? current : undefined
        },
        20_000,
        'the seed adopted',
      )
      assert.deepEqual(
        view.shared.map((device) => [
          device.id,
          device.description,
          device.leaseMaxSeconds,
        ]),
        [
          ['host-1', 'Shelf', undefined],
          ['host-2', '', 1800],
        ],
      )
      const audit = master.database.db
        .prepare("SELECT target,via FROM audit WHERE action='testDevices.seed'")
        .all()
        .map((row) => ({ ...row }))
      assert.deepEqual(audit, [{ target: fp, via: `node:${fp}` }])
      await c.until(() => shared(name) === 2 || undefined, 5000, 'the push')
      await c.stopWorker(name)
    })
  })

  describe("the cluster's Mason hosts on a master", function () {
    let c: Cluster
    let cloud: FakeCloud
    let listing: Promise<void> = Promise.resolve()
    let release = (): void => undefined
    let pushes = 0
    const home = (name: string): string => path.join(c.root, `${name}-daemon`)
    /** w1's pushed `installApp.allowHosts`, once its config.json has one. */
    const allowed = (): string[] | undefined => {
      const file = path.join(home('w1'), 'config.json')
      if (!existsSync(file)) return undefined
      const config = JSON.parse(readFileSync(file, 'utf8')) as {
        installApp?: { allowHosts?: string[] }
      }
      return config.installApp?.allowHosts
    }
    const settles = async (want: string[], label: string): Promise<void> => {
      await c.until(
        () => JSON.stringify(allowed()) === JSON.stringify(want) || undefined,
        5000,
        label,
      )
    }
    /** pushAll calls during `step`, once its pushes settled. */
    const pushAlls = async (step: () => unknown): Promise<number> => {
      const before = pushes
      await step()
      await sleep(PUSH_DEBOUNCE_MS + 150)
      return pushes - before
    }
    /** CloudHosts' own write, as the provisioning poll makes it. */
    const cloudUpdate = (name: string, fields: Record<string, unknown>): void =>
      (
        c.master.master!.cloudHosts as unknown as {
          update(name: string, fields: Record<string, unknown>): void
        }
      ).update(name, fields)

    before(async () => {
      const dir = root('nd-mason-hosts-')
      cloud = new FakeCloud(dir)
      c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
        workers: [{ name: 'w1' }],
        masterOptions: {
          ownHosts: ['Kefir', '10.0.0.5'],
          cloudHosts: {
            // While `listing` is held, a reconcile waits before its first write.
            provider: () =>
              new Proxy(cloud, {
                get: (target, key): unknown => {
                  const value = Reflect.get(target, key) as unknown
                  if (key === 'list')
                    return async (
                      tag: string,
                    ): ReturnType<FakeCloud['list']> => {
                      await listing
                      return await target.list(tag)
                    }
                  return typeof value === 'function'
                    ? (value as (...args: unknown[]) => unknown).bind(target)
                    : value
                },
              }),
            publicAddress: async () => '203.0.113.7',
            tickMs: 3_600_000,
            settleMs: 3_600_000,
          },
        },
      })
      await c.master.master!.settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'd'.repeat(64),
          },
        ],
      })
      cloud.domains_.add('example.test')
      const devices = c.master.master!.nodeDevices
      const pushAll = devices.pushAll.bind(devices)
      devices.pushAll = (): void => {
        pushes++
        pushAll()
      }
    })
    after(async () => {
      release()
      await c?.close()
      await cloud?.close()
    })

    it("U8 pushes the master's own names with the setting and origins empty, then follows the host nodes, the origins and the cloud hosts", async () => {
      const master = c.master.master!
      assert.equal(master.settings.value('master')?.origin, undefined)
      assert.deepEqual(
        master.settings.value('testDevices')?.installAppHosts ?? [],
        [],
      )
      await settles(['10.0.0.5', 'kefir'], "w1's first push")
      // A host-role node added: its address joins, and every node is pushed.
      assert.equal(await pushAlls(async () => await c.startHost('h')), 1)
      await settles(['10.0.0.5', '127.0.0.1', 'kefir'], 'the host node')
      const host = c.fingerprint('h')
      // Renamed, the list is the same: nothing is pushed for it.
      assert.equal(
        await pushAlls(
          async () =>
            await master.registry.assign(host, {
              name: 'h2',
              type: '',
              labels: [],
            }),
        ),
        0,
      )
      // The master's origin, and the same origin again.
      assert.equal(
        await pushAlls(
          async () =>
            await master.settings.set(localOperator, 'master', {
              origin: 'https://Mason.Example.test',
            }),
        ),
        1,
      )
      await settles(
        ['10.0.0.5', '127.0.0.1', 'kefir', 'mason.example.test'],
        'the master origin',
      )
      assert.equal(
        await pushAlls(
          async () =>
            await master.settings.set(localOperator, 'master', {
              origin: 'https://mason.example.test',
            }),
        ),
        0,
      )
      // The host's origins come and go.
      assert.equal(
        await pushAlls(
          async () =>
            await master.settings.set(localOperator, 'host', {
              origin: 'https://builds.example.test',
              workerOrigin: 'https://workers.example.test',
            }),
        ),
        1,
      )
      await settles(
        [
          '10.0.0.5',
          '127.0.0.1',
          'builds.example.test',
          'kefir',
          'mason.example.test',
          'workers.example.test',
        ],
        'the host origins',
      )
      await master.settings.set(localOperator, 'host', {
        origin: 'https://127.0.0.1',
      })
      await settles(
        ['10.0.0.5', '127.0.0.1', 'kefir', 'mason.example.test'],
        'the host origins removed',
      )
      // The setting adds its own.
      await master.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 480,
        reservationLeadHours: 24,
        installAppHosts: ['cdn.example.test'],
      })
      await settles(
        [
          '10.0.0.5',
          '127.0.0.1',
          'cdn.example.test',
          'kefir',
          'mason.example.test',
        ],
        'the setting',
      )
      assert.deepEqual(master.settings.value('testDevices')?.installAppHosts, [
        'cdn.example.test',
      ])
      // The host node removed: its address goes (the host origin still
      // names 127.0.0.1, so take it away first).
      await master.settings.set(localOperator, 'host', {
        origin: 'https://h.example.test',
      })
      assert.equal(await pushAlls(() => master.registry.remove(host)), 1)
      await settles(
        [
          '10.0.0.5',
          'cdn.example.test',
          'h.example.test',
          'kefir',
          'mason.example.test',
        ],
        'the host node removed',
      )
    })

    it('U8 a cloud host pushes again when it is made with a DNS name, when its poll sets its address and when that changes, and when it is removed; a state-only write and a cloud node push nothing', async () => {
      const master = c.master.master!
      const base = master.masonHosts()
      // Made with a DNS name: its name joins, before its reconcile writes
      // anything.
      listing = new Promise((resolve) => (release = resolve))
      assert.equal(
        await pushAlls(async () => {
          const made = await c.api('POST', '/api/v2/cloud/hosts', {
            name: 'ch',
            account: 'do',
            region: 'sfo3',
            size: 's-1vcpu-1gb',
            dns: { domain: 'example.test', name: 'ch' },
          })
          assert.equal(made.status, 201, made.text)
        }),
        1,
      )
      // Its droplet fails, which writes only its state.
      cloud.failCreate = 'quota'
      assert.equal(
        await pushAlls(async () => {
          release()
          await c.until(
            () => master.cloudHosts.get('ch')?.state === 'error' || undefined,
            10_000,
            'the failed droplet',
          )
        }),
        0,
      )
      cloud.failCreate = undefined
      assert.deepEqual(master.masonHosts(), [...base, 'ch.example.test'].sort())
      // A cloud node is not a Mason host.
      assert.equal(
        await pushAlls(async () => {
          const node = await c.api('POST', '/api/v2/cloud/nodes', {
            name: 'cn',
            account: 'do',
            region: 'sfo3',
            size: 's-1vcpu-1gb',
            type: 'linux-x86',
          })
          assert.equal(node.status, 201, node.text)
        }),
        0,
      )
      assert.equal(
        await pushAlls(() => cloudUpdate('ch', { address: '203.0.113.9' })),
        1,
      )
      await settles(
        [...base, '203.0.113.9', 'ch.example.test', 'cdn.example.test'].sort(),
        "the cloud host's address",
      )
      assert.equal(
        await pushAlls(() => cloudUpdate('ch', { address: '203.0.113.10' })),
        1,
      )
      assert(master.masonHosts().includes('203.0.113.10'))
      assert(!master.masonHosts().includes('203.0.113.9'))
      assert.equal(
        await pushAlls(() => cloudUpdate('ch', { state: 'installing' })),
        0,
      )
      // Removed: its names go.
      assert.equal(
        await pushAlls(async () => {
          const removed = await c.api('DELETE', '/api/v2/cloud/hosts/ch', {
            confirm: 'ch',
          })
          assert.equal(removed.status, 200, removed.text)
        }),
        1,
      )
      assert.deepEqual(master.masonHosts(), base)
    })
  })

  describe("a node's adb on a cluster", function () {
    let c: Cluster
    let developer: string
    const stubDir = (): string => path.join(c.root, 'adb-stub')
    const OTHER =
      '/opt/homebrew/Caskroom/android-platform-tools/37.0.1/platform-tools/adb'
    /** The adb server on the adb port: another adb's until a start-server. */
    const server = { foreign: true }
    before(async () => {
      const dir = root('nd-adb-')
      c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary: fakeEngineBinary(path.join(dir, 'bin')) },
        workers: [{ name: 'w1', type: 'droid' }],
        // No adb anywhere but the setting; lsof and adb answer from `server`.
        adb: {
          env: { PATH: '/usr/bin:/bin' },
          run: async (file, args) => {
            const line = [file, ...args].join(' ')
            if (line === 'lsof -nP -iTCP:5037 -sTCP:LISTEN -Fp')
              return {
                stdout: server.foreign ? 'p77\n' : '',
                code: server.foreign ? 0 : 1,
              }
            if (line === 'lsof -p 77 -a -d txt -Fn')
              return { stdout: `n${OTHER}\n`, code: 0 }
            if (args[0] === 'start-server') server.foreign = false
            if (args[0] === 'kill-server' || args[0] === 'start-server')
              return { stdout: '', code: 0 }
            return { stdout: '', code: 1 }
          },
        },
      })
      developer = c.master.master!.keys.create(localOperator, {
        role: 'developer',
        name: 'nd adb developer',
      }).token
      mkdirSync(stubDir(), { recursive: true })
      writeFileSync(path.join(stubDir(), 'adb'), '#!/bin/sh\n', { mode: 0o755 })
    })
    after(async () => {
      await c?.close()
    })
    const adbOf = (fp: string): NodeDevicesView['engine']['adb'] =>
      c.master.master!.nodeDevices.view(fp).engine.adb
    const restart = (fp: string): string =>
      `/api/v2/nodes/${encodeURIComponent(fp)}/adb/restart`

    it("U21 U22 a node with no adb says how in engine.adb; accepting its type's licences pushes again and the error follows", async () => {
      const fp = c.fingerprint('w1')
      const start = "No adb on this node: Android phones can't be found."
      await c.until(
        () =>
          adbOf(fp)?.error ===
            `${start} Accept the Android SDK licences for node type droid in Settings → Node types and install Java (a stage's tools.java), or set the adb path.` ||
          undefined,
        20_000,
        "w1's no-adb report",
      )
      const got = await c.api(
        'GET',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
      )
      assert.equal(asNodeDevicesView(got.json).engine.adb?.source, 'none')
      await c.master.master!.settings.set(localOperator, 'nodeTypes', {
        droid: { androidLicensesAccepted: true },
      })
      await c.until(
        () =>
          adbOf(fp)?.error ===
            `${start} Install Java (a stage's tools.java), or set the adb path.` ||
          undefined,
        20_000,
        'the push after the licences',
      )
      const state = JSON.parse(
        readFileSync(
          path.join(c.root, 'w1', 'test-devices', 'state.json'),
          'utf8',
        ),
      ) as TestDevicesConfig
      assert.deepEqual(state.engine.android, {
        nodeType: 'droid',
        licencesAccepted: true,
      })
      // With no adb, a restart is the node's error: 502.
      const none = await c.api('POST', restart(fp), {})
      assert.equal(none.status, 502, none.text)
      assert.match(none.json.error, /has no adb to restart its server with/)
      const own = await c.api('POST', restart('master'), {})
      assert.equal(own.status, 502, own.text)
    })

    it("U22 POST …/adb/restart restarts the node's adb server and answers its adb without the foreign server; testDevices.manage only; 404 for no node", async () => {
      const fp = c.fingerprint('w1')
      const saved = await c.api(
        'PUT',
        `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        { devices: [], engine: { adbPath: stubDir() } },
      )
      assert.equal(saved.status, 200, saved.text)
      await c.until(
        () => adbOf(fp)?.foreignServer?.pid === 77 || undefined,
        20_000,
        'the foreign server report',
      )
      assert.deepEqual(adbOf(fp), {
        path: path.join(stubDir(), 'adb'),
        source: 'setting',
        foreignServer: { pid: 77, path: OTHER },
      })
      const refused = await c.api('POST', restart(fp), {}, developer)
      assert.equal(refused.status, 403, refused.text)
      const nobody = await c.api('POST', restart('mldsa65:nobody'), {})
      assert.equal(nobody.status, 404, nobody.text)
      const done = await c.api('POST', restart(fp), {})
      assert.equal(done.status, 200, done.text)
      assert.deepEqual(done.json, {
        path: path.join(stubDir(), 'adb'),
        source: 'setting',
      })
      assert.deepEqual(adbOf(fp), done.json)
      // An older node refuses the method: 409; any other link failure: 502.
      const link = c.master.master!.registry.link(fp)!
      const request = link.request.bind(link)
      let fail: Error = new LinkError(
        'testDevices.restartAdb is not allowed',
        'not_allowed',
      )
      link.request = (async (method: string, params: unknown) => {
        if (method === 'testDevices.restartAdb') throw fail
        return await request(method, params)
      }) as Link['request']
      try {
        const older = await c.api('POST', restart(fp), {})
        assert.equal(older.status, 409, older.text)
        assert.equal(
          older.json.error,
          'Update w1 to restart its adb server from here',
        )
        fail = new LinkError('The link closed', 'closed')
        const closed = await c.api('POST', restart(fp), {})
        assert.equal(closed.status, 502, closed.text)
        assert.equal(closed.json.error, 'The link closed')
      } finally {
        link.request = request
      }
    })
  })
})
