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
  NodeDevicesView,
  TestDevicesConfig,
} from '../shared/api/testDevices.js'
import { controlRequest } from '../node/control.js'
import {
  asNodeBrowsersView,
  asNodeDevicesView,
  nodeBrowsersCheckPath,
  nodeBrowsersPath,
} from '../shared/api/testDevices.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  fakeAdminRequests,
  fakeEngineBinary,
  fakeEngineStarts,
  setFakeAdminListing,
  setFakeBrowsers,
} from '../test/fakeEngine.js'
import { MasterDatabase } from './database.js'
import {
  CUSTOM_SHAPING_GONE,
  HOLDER_CALLS,
  nodeShaping,
  NodeDevices,
  NodeDevicesRefusal,
  PUSH_DEBOUNCE_MS,
  type PoolBrowsers,
} from './nodeDevices.js'
import { IN_PROCESS, type NodeRecord, type NodeRegistry } from './nodes.js'
import { localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'
import { testDevicesArea, testSecretsArea } from './testDevicesSettings.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const sleep = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

const manager: Actor = { role: 'manager', label: 'key:nd-manager' }

/** Calls of a device's own, as Mason 2.19 and earlier took them. */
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
  list(): NodeRecord[] {
    return [...this.nodes.values()]
  }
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
  /** How many reports changed the conditioners a relay has addresses shaped on. */
  shapedOnChanges: { count: number }
  connect(
    fingerprint: string,
    answer?: (method: string, params: unknown) => unknown,
  ): Promise<FakeLink>
  pushes(link: FakeLink): TestDevicesConfig[]
}

/** The paired conditioners a unit's master has: their ids, and the credentials a push carries. */
const paired = new Set<number>([7])
const conditionerOption: ConstructorParameters<
  typeof NodeDevices
>[0]['conditioners'] = {
  paired: (id) => paired.has(id),
  credentials: (id, fingerprint) =>
    paired.has(id)
      ? {
          host: '10.10.7.1',
          port: 10443,
          certHash: 'cert-hash',
          keyId: fingerprint,
          key: `node-key-${id}-${fingerprint}`,
        }
      : undefined,
}

function unit(
  options: {
    wda?: ConstructorParameters<typeof NodeDevices>[0]['wda']
    poolBrowsers?: ConstructorParameters<typeof NodeDevices>[0]['poolBrowsers']
    probed?: ConstructorParameters<typeof NodeDevices>[0]['probed']
    /** What the database holds before the master starts. */
    before?: (db: DatabaseSync) => void
  } = {},
): Unit {
  const database = new MasterDatabase(
    new DatabaseSync(path.join(root('nd-unit-'), 'master.sqlite')),
  )
  const settings = new Settings(database)
  const registry = new FakeRegistry()
  const logs: string[] = []
  const edits = { count: 0 }
  const shapedOnChanges = { count: 0 }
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
    conditioners: conditionerOption,
    shapedOnChanged: (): void => {
      shapedOnChanges.count++
    },
    ...(options.wda == null ? {} : { wda: options.wda }),
    ...(options.poolBrowsers == null
      ? {}
      : { poolBrowsers: options.poolBrowsers }),
    ...(options.probed == null ? {} : { probed: options.probed }),
  })
  holder.devices = devices
  options.before?.(database.db)
  devices.listen()
  const out: Unit = {
    devices,
    registry,
    database,
    settings,
    edits,
    logs,
    shapedOnChanges,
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
        ['w-1', { shaping: SHAPING }, /calls are no longer supported/],
        ['w-1', { shaping: {} }, /a paired conditioner's id/],
        ['w-1', { shaping: [] }, /a paired conditioner's id/],
        ['w-1', { shaping: 'conditioner' }, /a paired conditioner's id/],
        ['mac', { capabilities: {} }, /only a name and a description/],
        ['mac', { leaseMaxSeconds: 60 }, /only a name and a description/],
        ['mac', { autoRestart: false }, /only a name and a description/],
        ['w-1', { autoRestart: 'no' }, /autoRestart is true or false/],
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
      const view = put('w-1', { name: 'Bench A', shaping: { conditioner: 7 } })
      assert.deepEqual(
        view.shared.map((device) => device.id),
        ['w-1'],
      )
      assert.equal(
        asNodeDevicesView(JSON.parse(JSON.stringify(view))).shared.length,
        1,
      )
      // Custom calls refuse a whole node's save, and nothing of it applies.
      assert.throws(
        () =>
          u.devices.replace(manager, 'mldsa65:w', {
            devices: [
              { id: 'w-1', name: 'Renamed' },
              { id: 'w-2', shaping: SHAPING },
            ],
          }),
        (error: NodeDevicesRefusal) =>
          error.status === 400 && error.message.includes(CUSTOM_SHAPING_GONE),
      )
      assert.deepEqual(u.devices.view('mldsa65:w').shared, view.shared)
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

    it('keeps whether Mason may restart a phone: on unless it is turned off, which alone is shown and pushed', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      const fp = 'mldsa65:w'
      const shown = (): unknown => [
        u.devices.view(fp).shared[0]!.autoRestart,
        u.devices.configFor(fp, 1).devices[0],
      ]
      const on = [undefined, { id: 'w-1', offered: true }]
      const off = [false, { id: 'w-1', autoRestart: false, offered: true }]
      u.devices.put(manager, fp, 'w-1', {})
      assert.deepEqual(shown(), on)
      u.devices.put(manager, fp, 'w-1', { autoRestart: false })
      assert.deepEqual(shown(), off)
      assert.equal(
        asNodeDevicesView(JSON.parse(JSON.stringify(u.devices.view(fp))))
          .shared[0]!.autoRestart,
        false,
      )
      // A save of the whole node carries it, as any field.
      u.devices.replace(manager, fp, {
        devices: [{ id: 'w-1', autoRestart: false }],
      })
      assert.deepEqual(shown(), off)
      u.devices.put(manager, fp, 'w-1', { autoRestart: true })
      assert.deepEqual(shown(), on)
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

    it('adopts a node’s seed once: rows, one audit row, the install hosts joined, then the same devices pushed', async () => {
      const u = unit()
      await u.settings.set(localOperator, 'testDevices', {
        installAppHosts: ['a.example.test'],
      })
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
          device.shaping,
        ]),
        [
          ['host-1', undefined, undefined],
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
      assert(
        u.logs.some((line) => line.includes('skipped --reservation-lead 12h')),
      )
      // An older node's seed may carry its hub's calls: shared without them.
      for (const id of ['host-1', 'host-3'])
        assert(
          u.logs.some((line) =>
            line.includes(`the seeded shaping of ${id} was dropped`),
          ),
          id,
        )
      assert(!u.logs.join('\n').includes('EXAMPLE-TOKEN'))
      const pushed = u.pushes(link)
      assert.equal(pushed.length, 1)
      assert.deepEqual(
        pushed[0]!.devices.map((device) => device.id),
        ['host-1', 'host-2', 'host-3', 'host-4'],
      )
      assert.equal(pushed[0]!.devices[0]!.shaping, undefined)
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

    it('keeps a node’s capture permission from its reports and shows it while it lists a physical iPhone or it is not settled', async () => {
      const u = unit()
      const link = await u.connect('mldsa65:w')
      const report = (params: unknown): void => {
        u.devices.methods().events['testDevices.discovered']!(
          params,
          link as unknown as Link,
        )
      }
      const IPHONE = {
        id: '00000000-FAKE-UDID',
        platform: 'ios',
        kind: 'device',
      }
      const ANDROID = { id: 'FAKESERIAL01', platform: 'android' }
      const capture = {
        state: 'waiting',
        app: 'MaestroDCapture',
        screenSharing: 'ready',
        checkedAt: '2026-12-07T08:00:00Z',
        promptedAt: '2026-12-07T08:00:01Z',
      }
      const shown = (): unknown => {
        const view = u.devices.view('mldsa65:w').capture
        return view == null ? undefined : JSON.parse(JSON.stringify(view))
      }
      // An older node's report: no capture.
      report({ devices: [IPHONE] })
      assert.equal(shown(), undefined)
      report({ devices: [IPHONE], capture })
      assert.deepEqual(shown(), capture)
      const accepted = {
        ...capture,
        state: 'authorized',
        accept: { by: 'vnc', result: 'accepted', at: '2026-12-07T08:00:05Z' },
      }
      report({ devices: [IPHONE, ANDROID], capture: accepted })
      assert.deepEqual(shown(), accepted)
      // Authorized without a physical iPhone listed: not shown.
      report({ devices: [ANDROID], capture: accepted })
      assert.equal(shown(), undefined)
      // Not settled: shown, iPhone or not.
      report({ devices: [ANDROID], capture: { ...capture, state: 'denied' } })
      assert.equal((shown() as { state: string }).state, 'denied')
      report({
        devices: [ANDROID],
        capture: { ...capture, state: 'unsupported' },
      })
      assert.equal(shown(), undefined)
      // Malformed: dropped, the devices kept.
      report({
        devices: [IPHONE, ANDROID],
        capture: { state: 'maybe', app: 1 },
      })
      assert.equal(shown(), undefined)
      assert.deepEqual(
        u.devices.view('mldsa65:w').discovered.map((device) => device.id),
        ['00000000-FAKE-UDID', 'FAKESERIAL01'],
      )
      // The node is removed: forgotten.
      report({ devices: [IPHONE], capture })
      assert.notEqual(shown(), undefined)
      u.registry.emit('removed', 'mldsa65:w')
      assert.equal(u.devices.view('mldsa65:w').capture, undefined)
    })

    it('keeps a reported phone’s prep and address across the link, and drops a malformed one, never the device', async () => {
      const u = unit()
      const link = await u.connect('mldsa65:w', (method, params) =>
        method === 'testDevices.seed'
          ? { seed: null }
          : { revision: (params as TestDevicesConfig).revision, appliedAt: 1 },
      )
      const address = {
        ipv4: '10.10.5.23',
        mac: 'aa:bb:cc:dd:ee:ff',
        source: 'adb',
        readAt: '2030-01-01T00:00:00Z',
      }
      u.devices.methods().events['testDevices.discovered']!(
        {
          devices: [
            {
              id: 'R5CT',
              platform: 'android',
              prep: { state: 'ready' },
              address,
            },
            {
              id: 'iphone',
              platform: 'ios',
              kind: 'device',
              prep: { state: 'preparing', step: 'webdriveragent' },
            },
            { id: 'odd', prep: { step: 'address' }, address: { ipv4: 1 } },
          ],
        },
        link as unknown as Link,
      )
      const view = asNodeDevicesView(
        JSON.parse(JSON.stringify(u.devices.view('mldsa65:w'))),
      )
      // As JSON carries it: a field the cleaner left undefined is absent.
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(
            view.discovered.map(({ id, prep, address }) => ({
              id,
              prep,
              address,
            })),
          ),
        ),
        [
          { id: 'R5CT', prep: { state: 'ready' }, address },
          {
            id: 'iphone',
            prep: { state: 'preparing', step: 'webdriveragent' },
          },
          { id: 'odd' },
        ],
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

    it('sends each node only its own secrets: its screen when mac is shared, the AI keys with AI checks', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      await u.connect('mldsa65:v')
      await u.settings.set(localOperator, 'testSecrets', {
        screens: {
          'mldsa65:w': { vncPassword: 'w-vnc', macosPassword: 'w-mac' },
          'mldsa65:v': { vncPassword: 'v-vnc', macosPassword: 'v-mac' },
        },
        ai: { jev: 'jev', anthropic: 'anthropic' },
      })
      u.devices.put(manager, 'mldsa65:w', 'w-1', {})
      assert.equal(
        u.devices.configFor('mldsa65:w', 1).secrets?.screen,
        undefined,
      )
      u.devices.put(manager, 'mldsa65:w', 'mac', { name: 'Screen' })
      assert.deepEqual(u.devices.configFor('mldsa65:w', 1).secrets, {
        screen: { vncPassword: 'w-vnc', macosPassword: 'w-mac' },
      })
      assert.equal(u.devices.configFor('mldsa65:v', 1).secrets, undefined)
      await u.settings.set(localOperator, 'testDevices', { aiChecks: true })
      assert.deepEqual(u.devices.configFor('mldsa65:v', 1).secrets, {
        ai: { jev: 'jev', anthropic: 'anthropic' },
      })
      u.devices.stop()
    })

    it('accepts {conditioner} shaping for a paired id only, and no custom calls', function () {
      const isPaired = (id: number): boolean => id === 7
      assert.deepEqual(nodeShaping({ conditioner: 7 }, isPaired), {
        conditioner: 7,
      })
      for (const [raw, message] of [
        [{ conditioner: 9 }, /Conditioner 9 is not paired/],
        [{ conditioner: '7' }, /a whole number/],
        [{ conditioner: 0 }, /a whole number/],
        [{ conditioner: 1.5 }, /a whole number/],
        [{ conditioner: 7, other: 1 }, /has no field other/],
        [{}, /a whole number/],
      ] as const)
        assert.throws(() => nodeShaping(raw, isPaired), message)
      // Both calls, one of them, and one beside a conditioner.
      for (const raw of [
        SHAPING,
        { setTrafficShape: SHAPING.setTrafficShape },
        { resetTrafficShape: SHAPING.resetTrafficShape },
        { conditioner: 7, setTrafficShape: {} },
      ])
        assert.throws(() => nodeShaping(raw, isPaired), {
          message: CUSTOM_SHAPING_GONE,
          status: 400,
        })
    })

    it('a master’s start over the database of Mason 2.19 clears them before the first push', async () => {
      const u = unit({
        before: (db) => {
          db.prepare(
            "INSERT INTO node_devices (node,device,shaping,created_at,updated_at) VALUES ('mldsa65:w','w-1',?,1,1)",
          ).run(JSON.stringify(SHAPING))
          db.prepare(
            "INSERT INTO settings (area,value,updated_at,updated_by) VALUES ('testSecrets',?,1,'local')",
          ).run(
            JSON.stringify({
              screens: {},
              ai: {},
              shaping: { ROUTER_TOKEN: 'router-value' },
            }),
          )
        },
      })
      const row = u.database.db
        .prepare("SELECT shaping FROM node_devices WHERE device='w-1'")
        .get() as { shaping: string | null }
      assert.equal(row.shaping, null)
      assert(!('shaping' in (u.settings.value('testSecrets') as object)))
      const link = await u.connect('mldsa65:w')
      assert.deepEqual(
        u.pushes(link).map(({ devices }) => devices.map(({ id }) => id)),
        [['w-1']],
      )
      assert.doesNotMatch(
        JSON.stringify(u.pushes(link)),
        /TrafficShape|router-value/,
      )
      u.devices.stop()
    })

    it('at its start clears the custom calls and shaping secrets an earlier Mason stored, keeps the rest, and says so once', async () => {
      const u = unit()
      await u.connect('mldsa65:w')
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
      })
      u.devices.replace(manager, 'mldsa65:w', {
        devices: [
          { id: 'mac', name: 'Screen' },
          {
            id: 'w-1',
            name: 'Bench A',
            description: 'Shelf',
            capabilities: { camera: true },
            leaseMaxSeconds: 1800,
          },
          { id: 'w-2', shaping: { conditioner: 7 } },
          { id: 'w-3' },
        ],
      })
      await u.settings.set(localOperator, 'testSecrets', {
        screens: { 'mldsa65:w': { vncPassword: 'v', macosPassword: 'm' } },
        ai: { jev: 'jev' },
      })
      const db = u.database.db
      // As Mason 2.19 stored them.
      const stored = u.settings.value('testSecrets') as object
      db.prepare("UPDATE settings SET value=? WHERE area='testSecrets'").run(
        JSON.stringify({
          ...stored,
          shaping: { ROUTER_TOKEN: 'router-value', SPARE: 'spare-value' },
        }),
      )
      db.prepare("UPDATE node_devices SET shaping=? WHERE device='w-1'").run(
        JSON.stringify(SHAPING),
      )
      const rows = (): Array<Record<string, unknown>> =>
        db
          .prepare(
            'SELECT node,device,name,description,capabilities,shaping,lease_max_seconds,unshare_after_lease,created_at FROM node_devices ORDER BY device',
          )
          .all()
          .map((row) => ({ ...row }))
      const before = rows()
      // Before it is cleared, a leftover is neither read nor pushed.
      assert.equal(
        u.devices.view('mldsa65:w').shared.find(({ id }) => id === 'w-1')!
          .shaping,
        undefined,
      )
      const config = u.devices.configFor('mldsa65:w', 1)
      assert(!JSON.stringify(config).includes('trafficShape'))
      assert(!JSON.stringify(config).includes('router-value'))
      const edits = u.edits.count
      u.logs.length = 0
      u.devices.retireCustomShaping()
      assert.deepEqual(
        rows(),
        before.map((row) =>
          row.device === 'w-1' ? { ...row, shaping: null } : row,
        ),
      )
      assert.deepEqual(u.settings.value('testSecrets'), stored)
      assert(!('shaping' in stored))
      assert.equal(u.edits.count, edits + 1)
      assert.equal(u.logs.length, 2, u.logs.join('\n'))
      assert.match(u.logs[0]!, /removed from mldsa65:w\/w-1;.*at the router/)
      assert.match(u.logs[1]!, /were deleted: ROUTER_TOKEN, SPARE$/)
      assert.doesNotMatch(u.logs.join('\n'), /router-value|spare-value/)
      const audit = (): number =>
        (
          db
            .prepare(
              "SELECT count(*) n FROM audit WHERE action='testDevices.shapingRetired'",
            )
            .get() as { n: number }
        ).n
      assert.equal(audit(), 1)
      // A later start finds nothing to do.
      u.devices.retireCustomShaping()
      assert.equal(audit(), 1)
      assert.equal(u.logs.length, 2)
      assert.equal(u.edits.count, edits + 1)
      // Shaping secrets alone, and custom calls alone.
      db.prepare("UPDATE settings SET value=? WHERE area='testSecrets'").run(
        JSON.stringify({ ...stored, shaping: {} }),
      )
      u.devices.retireCustomShaping()
      assert.deepEqual(u.settings.value('testSecrets'), stored)
      assert.equal(audit(), 1, 'an empty list goes without a word')
      db.prepare("UPDATE node_devices SET shaping=? WHERE device='w-3'").run(
        JSON.stringify(SHAPING),
      )
      u.devices.retireCustomShaping()
      assert.equal(audit(), 2)
      assert.equal(u.logs.length, 3)
      assert.equal(rows().at(-1)!.shaping, null)
      u.devices.stop()
    })

    it('saves {conditioner} on a device through the API rules, and refuses an id no paired conditioner has', function () {
      const u = unit()
      u.registry.add('mldsa65:w')
      u.devices.put(manager, 'mldsa65:w', 'w-1', {
        shaping: { conditioner: 7 },
      })
      assert.deepEqual(u.devices.view('mldsa65:w').shared[0]!.shaping, {
        conditioner: 7,
      })
      assert.throws(
        () =>
          u.devices.put(manager, 'mldsa65:w', 'w-2', {
            shaping: { conditioner: 8 },
          }),
        (error: Error) =>
          error instanceof NodeDevicesRefusal &&
          /Conditioner 8 is not paired/.test(error.message),
      )
      u.devices.stop()
    })

    it('pushes a conditioner device with its derived key in secrets.conditioners, only the used ones, never a root key; shaping stays names to strings', function () {
      const u = unit()
      u.registry.add('mldsa65:w')
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
      })
      u.devices.put(manager, 'mldsa65:w', 'w-1', {
        shaping: { conditioner: 7 },
      })
      u.devices.put(manager, 'mldsa65:w', 'w-2', {
        shaping: { conditioner: 7 },
      })
      u.devices.put(manager, 'mldsa65:w', 'w-3', {})
      const config = u.devices.configFor('mldsa65:w', 1)
      assert.deepEqual(
        config.devices.map((device) => device.shaping),
        [{ conditioner: 7 }, { conditioner: 7 }, undefined],
      )
      assert.deepEqual(config.secrets, {
        conditioners: {
          '7': {
            host: '10.10.7.1',
            port: 10443,
            certHash: 'cert-hash',
            keyId: 'mldsa65:w',
            key: 'node-key-7-mldsa65:w',
          },
        },
      })
      assert.doesNotMatch(JSON.stringify(config), /root/i)
      // A node with no conditioner device gets none.
      u.registry.add('mldsa65:v')
      assert.equal(u.devices.configFor('mldsa65:v', 1).secrets, undefined)
      u.devices.stop()
    })

    it('keeps pushing the credentials of a conditioner the relay reports addresses shaped on after a device’s shaping left it, until it reports them cleared', async () => {
      const u = unit()
      const link = await u.connect('mldsa65:w')
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
      })
      u.devices.put(manager, 'mldsa65:w', 'w-1', {
        shaping: { conditioner: 7 },
      })
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
        shapedOn: [7],
      })
      assert.equal(u.shapedOnChanges.count, 1)
      assert.deepEqual(u.devices.nodesShapedOn(7), ['mldsa65:w'])
      assert.deepEqual(u.devices.nodesShapedOn(8), [])
      // A manager sets w-1 to None while its lease runs shaped.
      u.devices.put(manager, 'mldsa65:w', 'w-1', {})
      await sleep(PUSH_DEBOUNCE_MS + 150)
      const kept = u.pushes(link).at(-1)!
      assert.equal(kept.devices[0]!.shaping, undefined)
      assert.equal(kept.secrets?.conditioners?.['7']?.keyId, 'mldsa65:w')
      // The same report again changes nothing.
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
        shapedOn: [7],
      })
      assert.equal(u.shapedOnChanges.count, 1)
      // The lease ended and the relay cleared it: the next push drops 7.
      const before = u.pushes(link).length
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
      })
      assert.equal(u.shapedOnChanges.count, 2)
      assert.deepEqual(u.devices.nodesShapedOn(7), [])
      await sleep(PUSH_DEBOUNCE_MS + 150)
      assert.equal(u.pushes(link).length, before + 1)
      assert.equal(u.pushes(link).at(-1)!.secrets, undefined)
      // A node without the feature is never pushed credentials for it.
      u.registry.add('mldsa65:v')
      u.devices.discovered('mldsa65:v', { devices: [], shapedOn: [7] })
      assert.equal(u.devices.configFor('mldsa65:v', 1).secrets, undefined)
      u.devices.stop()
    })

    it('pushes a device naming a removed conditioner with no shaping and its notice', async () => {
      const u = unit()
      u.registry.add('mldsa65:w')
      u.devices.discovered('mldsa65:w', {
        devices: [],
        features: ['conditionerShaping'],
      })
      u.devices.put(manager, 'mldsa65:w', 'w-1', {
        shaping: { conditioner: 7 },
      })
      paired.delete(7)
      try {
        const config = u.devices.configFor('mldsa65:w', 1)
        assert.equal(config.devices[0]!.shaping, undefined)
        assert.equal(config.secrets, undefined)
        const view = u.devices.view('mldsa65:w')
        assert.deepEqual(view.deviceNotices, {
          'w-1': 'conditioner 7 is not paired',
        })
        assert.equal(view.notice, undefined)
        const link = await u.connect('mldsa65:w')
        assert.equal(u.pushes(link).at(-1)!.devices[0]!.shaping, undefined)
        assert(
          u.logs.some((line) =>
            line.includes(
              'mldsa65:w/w-1 is pushed without shaping: conditioner 7 is not paired',
            ),
          ),
          u.logs.join('\n'),
        )
      } finally {
        paired.add(7)
        u.devices.stop()
      }
    })

    describe('conditionerShaping gate', function () {
      it('a node without conditionerShaping gets its conditioner devices with no shaping and the older-node notice, and the full form once it reports the feature', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w')
        // An older node's report: no features.
        u.devices.discovered('mldsa65:w', { devices: [] })
        u.devices.put(manager, 'mldsa65:w', 'w-1', {
          shaping: { conditioner: 7 },
        })
        u.devices.put(manager, 'mldsa65:w', 'w-2', {})
        await sleep(PUSH_DEBOUNCE_MS + 150)
        const older = u.pushes(link).at(-1)!
        assert.deepEqual(
          older.devices.map((device) => [device.id, device.shaping]),
          [
            ['w-1', undefined],
            ['w-2', undefined],
          ],
        )
        assert.equal(older.secrets?.conditioners, undefined)
        const view = u.devices.view('mldsa65:w')
        assert.equal(
          view.notice,
          'This node runs Mason 2.0.0; conditioner shaping applies after it is upgraded',
        )
        assert.equal(view.deviceNotices, undefined)
        // Saving the form on such a node is allowed.
        assert.deepEqual(view.shared[0]!.shaping, { conditioner: 7 })
        // A report without the feature changes nothing.
        const before = u.pushes(link).length
        u.devices.discovered('mldsa65:w', { devices: [] })
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, before)
        // Once it reports the feature, the master pushes the full form.
        u.devices.discovered('mldsa65:w', {
          devices: [],
          features: ['conditionerShaping'],
        })
        await sleep(PUSH_DEBOUNCE_MS + 150)
        const upgraded = u.pushes(link).at(-1)!
        assert.equal(u.pushes(link).length, before + 1)
        assert.deepEqual(upgraded.devices[0]!.shaping, { conditioner: 7 })
        assert.equal(upgraded.secrets?.conditioners?.['7']?.keyId, 'mldsa65:w')
        assert.equal(u.devices.view('mldsa65:w').notice, undefined)
        u.devices.stop()
      })

      it('after a master restart, a node whose devices name a conditioner is pushed once its first report says it has the feature, never unshaped before', async () => {
        const u = unit()
        u.registry.add('mldsa65:w')
        u.devices.put(manager, 'mldsa65:w', 'w-1', {
          shaping: { conditioner: 7 },
        })
        // Its features are unknown (the master just started): no older-node
        // notice, and no push at link up.
        assert.equal(u.devices.view('mldsa65:w').notice, undefined)
        const link = await u.connect('mldsa65:w')
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, 0)
        // A change meanwhile is held back too.
        u.devices.put(manager, 'mldsa65:w', 'w-2', {})
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, 0)
        u.devices.discovered('mldsa65:w', {
          devices: [],
          features: ['conditionerShaping'],
        })
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, 1)
        const pushed = u.pushes(link).at(-1)!
        assert.deepEqual(pushed.devices[0]!.shaping, { conditioner: 7 })
        assert.equal(pushed.secrets?.conditioners?.['7']?.keyId, 'mldsa65:w')
        u.devices.stop()
      })

      it("the master's own engine always gets the full form", function () {
        const u = unit()
        u.devices.put(manager, 'mldsa65:master', 'm-1', {
          shaping: { conditioner: 7 },
        })
        const config = u.devices.configFor('mldsa65:master', 1)
        assert.deepEqual(config.devices[0]!.shaping, { conditioner: 7 })
        assert.equal(
          config.secrets?.conditioners?.['7']?.keyId,
          'mldsa65:master',
        )
        u.devices.stop()
      })

      it('a node without conditioner devices is pushed nothing more when it reports the feature', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w')
        const before = u.pushes(link).length
        u.devices.discovered('mldsa65:w', {
          devices: [],
          features: ['conditionerShaping'],
        })
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, before)
        assert.equal(u.devices.view('mldsa65:w').notice, undefined)
        u.devices.stop()
      })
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

    describe('browsers', function () {
      const MAC_PROBE = {
        state: 'ok',
        source: 'chrome',
        browser: 'Chrome/131.0.6778.86',
        binary: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        renderer: 'ANGLE Metal Renderer',
        gpu: true,
        videoDecode: true,
        hevc: true,
        checkedAt: '2026-12-10T12:00:00Z',
      }
      const ALL = { generic: 2, gpu: 1, videoDecode: 1, hevc: 1 }
      const reporter =
        (u: Unit, link: FakeLink) =>
        (params: unknown): void => {
          u.devices.methods().events['testDevices.discovered']!(
            params,
            link as unknown as Link,
          )
        }

      it('U29: the push carries browsers only when a count is above 0; a node with none gets exactly the push it got before', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w')
        const base = u.devices.configFor('mldsa65:w', 7)
        assert.deepEqual(base, {
          revision: 7,
          devices: [],
          engine: {
            leaseMaxSeconds: 28800,
            reservationLeadSeconds: 86400,
            installAppHosts: [],
          },
        })
        reporter(u, link)({ devices: [], browsers: MAC_PROBE })
        // Every set at 0 (off): still the base push.
        u.devices.setBrowsers(manager, 'mldsa65:w', { sets: { gpu: 0 } })
        assert.deepEqual(u.devices.configFor('mldsa65:w', 7), base)
        u.devices.setBrowsers(manager, 'mldsa65:w', { sets: ALL })
        assert.deepEqual(u.devices.configFor('mldsa65:w', 7), {
          ...base,
          browsers: { generic: 2, gpu: 1, videoDecode: 1, hevc: 1 },
        })
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.deepEqual(u.pushes(link).at(-1)!.browsers, {
          generic: 2,
          gpu: 1,
          videoDecode: 1,
          hevc: 1,
        })
        // A set the probe stopped detecting is still pushed as stored: the
        // engine withdraws it by its own probe.
        reporter(
          u,
          link,
        )({
          devices: [],
          browsers: { ...MAC_PROBE, hevc: false },
        })
        assert.deepEqual(u.devices.configFor('mldsa65:w', 8).browsers, {
          generic: 2,
          gpu: 1,
          videoDecode: 1,
          hevc: 1,
        })
        u.devices.stop()
      })

      it('U30, U31: PUT stores the sets with one audit row and one push; the view shows the probe, support, total, withdrawn and pending', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w')
        // Before any report: no probe, Generic only.
        const first = u.devices.browsersView('mldsa65:w')
        assert.equal(first.probe, null)
        assert.equal(u.devices.view('mldsa65:w').browsers, 0)
        assert.deepEqual(first.supported, ['generic'])
        assert.equal(first.total, 0)
        assert.equal(first.sets.hevc, 0)
        reporter(u, link)({ devices: [], browsers: MAC_PROBE })
        const pushesBefore = u.pushes(link).length
        const audits = (): number =>
          (
            u.database.db
              .prepare(
                "SELECT count(*) n FROM audit WHERE action='testDevices.config' AND target='mldsa65:w/browsers'",
              )
              .get() as { n: number }
          ).n
        const edits = u.edits.count
        const saved = u.devices.setBrowsers(manager, 'mldsa65:w', {
          sets: ALL,
        })
        assert.equal(audits(), 1)
        assert.equal(u.edits.count, edits + 1)
        assert.deepEqual(saved.sets, ALL)
        assert.equal(saved.total, 5)
        assert.equal(saved.pending, true)
        assert.deepEqual(saved.withdrawn, [])
        assert.equal(u.devices.view('mldsa65:w').browsers, 5)
        assert.deepEqual(saved.supported, [
          'generic',
          'gpu',
          'videoDecode',
          'hevc',
        ])
        // The probe as the master keeps it: no binary path.
        assert.equal(
          (saved.probe as unknown as Record<string, unknown>).binary,
          undefined,
        )
        assert.equal(saved.probe?.browser, 'Chrome/131.0.6778.86')
        const stored = JSON.parse(
          (
            u.database.db
              .prepare(
                "SELECT settings FROM node_engines WHERE node='mldsa65:w'",
              )
              .get() as { settings: string }
          ).settings,
        ) as { browsers: unknown; seedAsked: boolean }
        assert.deepEqual(stored.browsers, ALL)
        assert.equal(stored.seedAsked, true)
        await sleep(PUSH_DEBOUNCE_MS + 150)
        assert.equal(u.pushes(link).length, pushesBefore + 1, 'one push')
        assert.equal(u.devices.browsersView('mldsa65:w').pending, false)
        // The probe stops detecting HEVC: withdrawn, its count kept.
        reporter(
          u,
          link,
        )({
          devices: [],
          browsers: { ...MAC_PROBE, videoDecode: false, hevc: false },
        })
        const withdrawn = u.devices.browsersView('mldsa65:w')
        assert.deepEqual(withdrawn.withdrawn, [
          { set: 'videoDecode', count: 1, missing: ['videoDecode'] },
          { set: 'hevc', count: 1, missing: ['videoDecode', 'hevc'] },
        ])
        assert.equal(withdrawn.total, 3)
        assert.deepEqual(withdrawn.sets, ALL)
        // The devices view counts the browsers it offers: the supported
        // sets' total, the withdrawn sets left out.
        assert.equal(u.devices.view('mldsa65:w').browsers, 3)
        // Saving the withdrawn sets unchanged passes; raising one does not.
        u.devices.setBrowsers(manager, 'mldsa65:w', {
          sets: { ...ALL, gpu: 4 },
        })
        assert.throws(
          () =>
            u.devices.setBrowsers(manager, 'mldsa65:w', {
              sets: { ...ALL, hevc: 2 },
            }),
          (error: NodeDevicesRefusal) =>
            error.status === 400 &&
            error.message ===
              'w does not detect video decode and HEVC; Re-check if that has changed',
        )
        assert.throws(
          () =>
            u.devices.setBrowsers(manager, 'mldsa65:w', {
              sets: { hevc: 17 },
            }),
          /sets\.hevc is a whole number from 0 to 16; 0 is off$/,
        )
        assert.equal(audits(), 2, 'a refused change writes nothing')
        assert.throws(
          () => u.devices.browsersView('mldsa65:none'),
          (error: NodeDevicesRefusal) => error.status === 404,
        )
        u.devices.stop()
      })

      it('U32: Re-check asks a connected node and shows checking; away or older nodes get 409; the master asks its own engine in process', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w', (method, params) =>
          method === 'testDevices.config'
            ? {
                revision: (params as TestDevicesConfig).revision,
                appliedAt: 1,
              }
            : method === 'testDevices.seed'
              ? { seed: null }
              : method === 'testDevices.browserCheck'
                ? {
                    ok: true,
                    probe: { ...MAC_PROBE, state: 'checking' },
                    supported: ['generic', 'gpu', 'videoDecode', 'hevc'],
                    counts: {},
                    offered: 0,
                  }
                : {},
        )
        const checked = await u.devices.checkBrowsers('mldsa65:w')
        assert.equal(checked.probe?.state, 'checking')
        assert.equal(checked.probe?.gpu, true)
        assert.deepEqual(
          link.requests.filter((r) => r.method === 'testDevices.browserCheck'),
          [{ method: 'testDevices.browserCheck', params: {} }],
        )
        // A node whose answer carries no probe keeps its last one as it
        // was: no check is known to run, so the view never reads checking
        // for a check that cannot end.
        const bare = await u.connect('mldsa65:b', (method) =>
          method === 'testDevices.seed' ? { seed: null } : {},
        )
        reporter(u, bare)({ devices: [], browsers: MAC_PROBE })
        const kept = await u.devices.checkBrowsers('mldsa65:b')
        assert.equal(kept.probe?.state, 'ok')
        assert.equal(kept.probe?.hevc, true)
        // The engine's answer is stored as it says: one that started no
        // probe answers its last result, which stays.
        const idle = await u.connect('mldsa65:i', (method) =>
          method === 'testDevices.seed'
            ? { seed: null }
            : method === 'testDevices.browserCheck'
              ? { ok: true, probe: { ...MAC_PROBE, state: 'noBrowser' } }
              : {},
        )
        reporter(u, idle)({ devices: [], browsers: MAC_PROBE })
        assert.equal(
          (await u.devices.checkBrowsers('mldsa65:i')).probe?.state,
          'noBrowser',
        )
        // Never probed: no probe yet, Generic configurable.
        await u.connect('mldsa65:n', (method) =>
          method === 'testDevices.seed' ? { seed: null } : {},
        )
        const fresh = await u.devices.checkBrowsers('mldsa65:n')
        assert.equal(fresh.probe, null)
        assert.deepEqual(fresh.supported, ['generic'])
        // Away: 409.
        u.registry.nodes.get('mldsa65:w')!.connected = false
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:w'),
          (error: NodeDevicesRefusal) =>
            error.status === 409 &&
            error.message ===
              'w is not connected, so its browser cannot be checked now',
        )
        u.registry.nodes.get('mldsa65:w')!.connected = true
        u.registry.links.delete('mldsa65:w')
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:w'),
          (error: NodeDevicesRefusal) => error.status === 409,
        )
        // An older node: 409 with the older-node notice.
        await u.connect('mldsa65:old', (method) => {
          if (method === 'testDevices.seed') return { seed: null }
          throw new LinkError('no such method', 'not_allowed')
        })
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:old'),
          (error: NodeDevicesRefusal) =>
            error.status === 409 &&
            error.message ===
              'This node runs Mason 2.0.0; its browser can be checked after it is upgraded',
        )
        // Any other failure is the node's error, passed on.
        await u.connect('mldsa65:err', (method) => {
          if (method === 'testDevices.seed') return { seed: null }
          if (method === 'testDevices.browserCheck')
            throw new LinkError('The engine did not check its browser')
          return { revision: 1, appliedAt: 1 }
        })
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:err'),
          (error: Error) =>
            error instanceof LinkError &&
            error.message === 'The engine did not check its browser',
        )
        // The master's own engine: in process; one without the method is older.
        assert.equal(
          u.devices.browsersView('mldsa65:master').node.role,
          'master',
        )
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:master'),
          (error: NodeDevicesRefusal) => error.status === 409,
        )
        const asked: string[] = []
        await u.devices.attachLocal({
          apply: async (config) =>
            await Promise.resolve({ revision: config.revision, appliedAt: 1 }),
          seed: async () => await Promise.resolve({ seed: null }),
          endLeases: async () => await Promise.resolve({}),
        })
        await assert.rejects(
          u.devices.checkBrowsers('mldsa65:master'),
          (error: NodeDevicesRefusal) =>
            error.status === 409 && /Mason .*upgraded/.test(error.message),
        )
        await u.devices.attachLocal({
          apply: async (config) =>
            await Promise.resolve({ revision: config.revision, appliedAt: 1 }),
          seed: async () => await Promise.resolve({ seed: null }),
          endLeases: async () => await Promise.resolve({}),
          browserCheck: async () => {
            asked.push('check')
            return await Promise.resolve({
              ok: true,
              probe: { ...MAC_PROBE, state: 'checking' },
            })
          },
        })
        const own = await u.devices.checkBrowsers('mldsa65:master')
        assert.deepEqual(asked, ['check'])
        assert.equal(own.probe?.state, 'checking')
        u.devices.stop()
      })

      it('a node that goes away while checking falls back to its last finished probe, or to none', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w', (method) =>
          method === 'testDevices.seed'
            ? { seed: null }
            : method === 'testDevices.browserCheck'
              ? { ok: true, probe: { ...MAC_PROBE, state: 'checking' } }
              : {},
        )
        const report = reporter(u, link)
        report({ devices: [], browsers: MAC_PROBE })
        report({ devices: [], browsers: { ...MAC_PROBE, state: 'checking' } })
        assert.equal(
          (await u.devices.checkBrowsers('mldsa65:w')).probe?.state,
          'checking',
        )
        u.registry.nodes.get('mldsa65:w')!.connected = false
        u.registry.emit('disconnected', 'mldsa65:w')
        const away = u.devices.browsersView('mldsa65:w')
        assert.equal(away.probe?.state, 'ok')
        assert.equal(away.probe?.hevc, true)
        // A node whose first probe was still running when it went: none.
        u.registry.nodes.get('mldsa65:w')!.connected = true
        const fresh = await u.connect('mldsa65:f', (method) =>
          method === 'testDevices.seed'
            ? { seed: null }
            : method === 'testDevices.browserCheck'
              ? {
                  ok: true,
                  probe: {
                    state: 'checking',
                    gpu: false,
                    videoDecode: false,
                    hevc: false,
                  },
                }
              : {},
        )
        void fresh
        await u.devices.checkBrowsers('mldsa65:f')
        u.registry.emit('disconnected', 'mldsa65:f')
        assert.equal(u.devices.browsersView('mldsa65:f').probe, null)
        // A finished probe is not touched by a disconnect.
        report({ devices: [], browsers: MAC_PROBE })
        u.registry.emit('disconnected', 'mldsa65:w')
        assert.equal(u.devices.browsersView('mldsa65:w').probe?.state, 'ok')
        u.devices.stop()
      })

      it('U33: a malformed probe in a report keeps the devices and drops the probe; removal forgets it', async () => {
        const u = unit()
        const link = await u.connect('mldsa65:w')
        const report = reporter(u, link)
        report({ devices: [{ id: 'a' }], browsers: MAC_PROBE })
        assert.equal(u.devices.browsersView('mldsa65:w').probe?.state, 'ok')
        report({ devices: [{ id: 'a' }], browsers: { state: 'sleeping' } })
        assert.equal(u.devices.browsersView('mldsa65:w').probe, null)
        assert.deepEqual(
          u.devices.view('mldsa65:w').discovered.map((d) => d.id),
          ['a'],
        )
        // An older node's report: none.
        report({ devices: [], browsers: MAC_PROBE })
        report({ devices: [] })
        assert.equal(u.devices.browsersView('mldsa65:w').probe, null)
        report({ devices: [], browsers: MAC_PROBE })
        u.registry.emit('removed', 'mldsa65:w')
        u.registry.nodes.delete('mldsa65:w')
        u.registry.add('mldsa65:w')
        assert.equal(u.devices.browsersView('mldsa65:w').probe, null)
        u.devices.stop()
      })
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
        await controlRequest(co.master.dir, 'nodes.remove', {
          fingerprint: fp,
        })
        const got = await co.api(
          'GET',
          `/api/v2/nodes/${encodeURIComponent(fp)}/devices`,
        )
        assert.equal(got.status, 200, got.text)
        assert.deepEqual(
          got.json.shared.map((device: { id: string }) => device.id),
          ['mock-1'],
        )
        assert.deepEqual(got.json.engine, { adbPath: '/opt/adb' })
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

    it('U30, U37: browsers on a worker: the probe reaches the master, a PUT reaches config.json, Re-check reaches the engine; 403 and 404', async () => {
      const fp = c.fingerprint('w1')
      const path1 = nodeBrowsersPath(fp)
      setFakeBrowsers(home('w1'), {
        probe: {
          state: 'ok',
          source: 'chrome',
          browser: 'Chrome/131.0.6778.86',
          binary: '/opt/chrome',
          gpu: true,
          videoDecode: true,
          hevc: false,
          checkedAt: '2026-12-10T12:00:00Z',
        },
        supported: ['generic', 'gpu', 'videoDecode'],
        counts: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 },
        offered: 0,
      })
      await c.until(
        () => c.master.master!.nodeDevices.browsersView(fp).probe ?? undefined,
        20_000,
        'the probe in a report',
      )
      const got = await c.api('GET', path1, undefined, keys.manager)
      assert.equal(got.status, 200, got.text)
      const view = asNodeBrowsersView(got.json)
      assert.deepEqual(view.supported, ['generic', 'gpu', 'videoDecode'])
      assert.equal(view.probe?.browser, 'Chrome/131.0.6778.86')
      assert.equal(got.json.probe.binary, undefined)
      const put = await c.api(
        'PUT',
        path1,
        {
          sets: { generic: 2, videoDecode: 3 },
        },
        keys.manager,
      )
      assert.equal(put.status, 200, put.text)
      assert.equal(asNodeBrowsersView(put.json).total, 5)
      await c.until(
        () =>
          existsSync(path.join(home('w1'), 'config.json')) &&
          config('w1').browsers != null
            ? true
            : undefined,
        5000,
        'the browsers push',
      )
      assert.deepEqual(config('w1').browsers, {
        generic: 2,
        gpu: 0,
        videoDecode: 3,
        hevc: 0,
      })
      const refused = await c.api(
        'PUT',
        path1,
        { sets: { hevc: 1 } },
        keys.manager,
      )
      assert.deepEqual(
        [refused.status, refused.json],
        [
          400,
          {
            error: 'w1 does not detect HEVC; Re-check if that has changed',
          },
        ],
      )
      const check = await c.api(
        'POST',
        nodeBrowsersCheckPath(fp),
        undefined,
        keys.manager,
      )
      assert.equal(check.status, 200, check.text)
      assert.equal(asNodeBrowsersView(check.json).probe?.state, 'checking')
      assert.ok(
        fakeAdminRequests(home('w1')).some(
          (r) => r.method === 'POST' && r.url === '/v1/host/browsers/check',
        ),
        "Re-check reached the worker's engine",
      )
      const tester = await c.api('PUT', path1, { sets: {} }, keys.tester)
      assert.equal(tester.status, 403)
      const testerCheck = await c.api(
        'POST',
        nodeBrowsersCheckPath(fp),
        undefined,
        keys.tester,
      )
      assert.equal(testerCheck.status, 403)
      const missing = await c.api(
        'GET',
        nodeBrowsersPath('mldsa65:none'),
        undefined,
        keys.manager,
      )
      assert.deepEqual(
        [missing.status, missing.json],
        [404, { error: 'No node has that fingerprint' }],
      )
      // `master` names the master's own engine.
      const own = await c.api(
        'GET',
        nodeBrowsersPath('master'),
        undefined,
        keys.manager,
      )
      assert.equal(own.status, 200, own.text)
      assert.equal(asNodeBrowsersView(own.json).node.role, 'master')
      // Every count back to 0: the block goes from config.json. (A set
      // left out would keep its count.)
      const off = await c.api(
        'PUT',
        path1,
        { sets: { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 } },
        keys.manager,
      )
      assert.equal(off.status, 200, off.text)
      await c.until(
        () => (config('w1').browsers == null ? true : undefined),
        5000,
        'the block removed',
      )
      setFakeBrowsers(home('w1'), undefined)
    })
  })
})

describe('A pool-owned node’s browsers', function () {
  this.timeout(30_000)
  const ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  const PROBE = {
    state: 'ok',
    source: 'chrome',
    browser: 'Chrome/158.0.7300.0',
    gpu: false,
    videoDecode: false,
    hevc: false,
    checkedAt: '2026-12-18T12:00:00Z',
  }
  /** A unit whose `mldsa65:m1` is the pool's while `owned` names it. */
  const owning = (): { u: Unit; owned: Map<string, PoolBrowsers> } => {
    const owned = new Map<string, PoolBrowsers>()
    const u = unit({ poolBrowsers: (fingerprint) => owned.get(fingerprint) })
    return { u, owned }
  }

  it('hands on each finished probe once: not a checking one, not a report that repeats it, and a throw is logged', async () => {
    const probed: string[] = []
    let fail = false
    const u = unit({
      probed: (fingerprint, probe): void => {
        if (fail) throw new Error('the database is locked')
        probed.push(`${fingerprint} ${probe.state} ${probe.checkedAt}`)
      },
    })
    const link = await u.connect('mldsa65:m1')
    const report = (browsers?: unknown): void =>
      u.devices.methods().events['testDevices.discovered']!(
        { devices: [], ...(browsers == null ? {} : { browsers }) },
        link as unknown as Link,
      )
    report({ ...PROBE, state: 'checking', checkedAt: undefined })
    assert.deepEqual(probed, [])
    report(PROBE)
    report(PROBE)
    // A check that runs beside the last result is not a new probe.
    report({ ...PROBE, state: 'checking' })
    report(PROBE)
    assert.deepEqual(probed, [`mldsa65:m1 ok ${PROBE.checkedAt}`])
    assert.equal(
      u.devices.finishedProbe('mldsa65:m1')?.checkedAt,
      PROBE.checkedAt,
    )
    // The next finished probe, whatever it found.
    const later = { ...PROBE, checkedAt: '2026-12-18T12:05:00Z' }
    report(later)
    const failed = {
      ...PROBE,
      state: 'failed',
      browser: undefined,
      error: 'Chrome crashed',
      checkedAt: '2026-12-18T12:10:00Z',
    }
    report(failed)
    assert.deepEqual(probed, [
      `mldsa65:m1 ok ${PROBE.checkedAt}`,
      `mldsa65:m1 ok ${later.checkedAt}`,
      `mldsa65:m1 failed ${failed.checkedAt}`,
    ])
    // A report with no probe forgets it: the next one is handed on again.
    report()
    assert.equal(u.devices.finishedProbe('mldsa65:m1'), undefined)
    report(failed)
    assert.equal(probed.length, 4)
    // A throw is logged, and the report is still taken.
    fail = true
    report(later)
    assert(
      u.logs.includes(
        "Recording mldsa65:m1's browser probe failed: the database is locked",
      ),
      u.logs.join('\n'),
    )
    assert.equal(u.devices.browsersView('mldsa65:m1').probe?.state, 'ok')
    u.devices.stop()
  })

  it('pushes its pool’s counts in place of its own, and its view names the pool', async () => {
    const { u, owned } = owning()
    const link = await u.connect('mldsa65:m1')
    // Its own settings, saved before a pool owned it, stay stored.
    u.devices.setBrowsers(manager, 'mldsa65:m1', { sets: { generic: 3 } })
    owned.set('mldsa65:m1', {
      pool: 'pve-browsers',
      counts: { ...ZERO, generic: 2, gpu: 1 },
    })
    u.devices.methods().events['testDevices.discovered']!(
      { devices: [], browsers: PROBE },
      link as unknown as Link,
    )
    const config = u.devices.configFor('mldsa65:m1', 3)
    assert.deepEqual(config.browsers, { ...ZERO, generic: 2, gpu: 1 })
    // The cluster's lease cap, with no cap of the pool's.
    assert.equal(config.engine.leaseMaxSeconds, 28800)
    const view = u.devices.browsersView('mldsa65:m1')
    assert.equal(view.pool, 'pve-browsers')
    assert.deepEqual(view.sets, { ...ZERO, generic: 2, gpu: 1 })
    // Its engine withdraws the GPU browser its probe does not detect.
    assert.equal(view.total, 2)
    assert.deepEqual(view.withdrawn, [
      { set: 'gpu', count: 1, missing: ['gpu'] },
    ])
    assert.equal(u.devices.view('mldsa65:m1').browsers, 2)
    // As the page reads it.
    assert.equal(
      asNodeBrowsersView(JSON.parse(JSON.stringify(view))).pool,
      'pve-browsers',
    )
    // The push itself carries them.
    u.devices.schedulePush('mldsa65:m1')
    await sleep(PUSH_DEBOUNCE_MS + 150)
    assert.deepEqual(u.pushes(link).at(-1)!.browsers, {
      ...ZERO,
      generic: 2,
      gpu: 1,
    })
    // A pool's cap lowers the cluster's, never raises it.
    owned.set('mldsa65:m1', {
      ...owned.get('mldsa65:m1')!,
      leaseMaxSeconds: 600,
    })
    assert.equal(
      u.devices.configFor('mldsa65:m1', 4).engine.leaseMaxSeconds,
      600,
    )
    owned.set('mldsa65:m1', {
      ...owned.get('mldsa65:m1')!,
      leaseMaxSeconds: 100_000,
    })
    assert.equal(
      u.devices.configFor('mldsa65:m1', 5).engine.leaseMaxSeconds,
      28800,
    )
    // No longer the pool's: its own settings come back.
    owned.delete('mldsa65:m1')
    assert.deepEqual(u.devices.configFor('mldsa65:m1', 6).browsers, {
      ...ZERO,
      generic: 3,
    })
    assert.equal('pool' in u.devices.browsersView('mldsa65:m1'), false)
    u.devices.stop()
  })

  it('caps a pool node’s leases at its pool’s cap and its reservations at a 60 s lead, under the cluster’s, and asks for its counts as a push only when it pushes', async () => {
    const asked: Array<[string, boolean]> = []
    const u = unit({
      poolBrowsers: (fingerprint, push) => {
        asked.push([fingerprint, push === true])
        return fingerprint === 'mldsa65:m1'
          ? {
              pool: 'pve-browsers',
              counts: { ...ZERO, generic: 2 },
              leaseMaxSeconds: 7200 - 480,
              reservationLeadSeconds: 60,
            }
          : undefined
      },
    })
    const link = await u.connect('mldsa65:m1')
    await sleep(PUSH_DEBOUNCE_MS + 150)
    const pushed = u.pushes(link).at(-1)!
    assert.equal(pushed.engine.leaseMaxSeconds, 6720)
    assert.equal(pushed.engine.reservationLeadSeconds, 60)
    // Its view reads the counts, not as a push.
    asked.length = 0
    u.devices.browsersView('mldsa65:m1')
    assert.deepEqual(asked, [['mldsa65:m1', false]])
    asked.length = 0
    u.devices.configFor('mldsa65:m1', 9)
    assert.deepEqual(asked, [['mldsa65:m1', true]])
    // Another node keeps the cluster's lead.
    assert.equal(
      u.devices.configFor('mldsa65:w', 1).engine.reservationLeadSeconds,
      86400,
    )
    u.devices.stop()
  })

  it('answers pushApplied true only when the node applied this push’s revision', async () => {
    let mode: 'apply' | 'stale' | 'refuse' | 'closed' | 'old' = 'apply'
    const u = unit()
    // Not linked, so not ready: nothing is pushed.
    assert.equal(await u.devices.pushApplied('mldsa65:m1'), false)
    const link = await u.connect('mldsa65:m1', (method, params) => {
      if (method !== 'testDevices.config')
        return method === 'testDevices.seed' ? { seed: null } : { ended: [] }
      const revision = (params as TestDevicesConfig).revision
      if (mode === 'refuse') throw new Error('the config did not validate')
      if (mode === 'closed') throw new LinkError('closed', 'closed')
      if (mode === 'old')
        throw new LinkError('testDevices.config is not allowed', 'not_allowed')
      return {
        revision: mode === 'stale' ? revision - 1 : revision,
        appliedAt: 1234,
        ...(mode === 'apply' ? { warning: 'computer.json was left' } : {}),
      }
    })
    await sleep(PUSH_DEBOUNCE_MS + 150)
    const before = u.pushes(link).length
    assert.equal(await u.devices.pushApplied('mldsa65:m1'), true)
    // It pushes at once, not after the debounce.
    assert.equal(u.pushes(link).length, before + 1)
    for (const answer of ['stale', 'refuse', 'closed', 'old'] as const) {
      mode = answer
      assert.equal(await u.devices.pushApplied('mldsa65:m1'), false, answer)
    }
    // A refused push is recorded as the node's applied error.
    mode = 'refuse'
    await u.devices.pushApplied('mldsa65:m1')
    assert.equal(
      u.devices.browsersView('mldsa65:m1').applied?.error,
      'the config did not validate',
    )
    // No open link.
    mode = 'apply'
    u.registry.links.delete('mldsa65:m1')
    assert.equal(await u.devices.pushApplied('mldsa65:m1'), false)
    u.devices.stop()
  })

  it('withdraws every browser once its pool is gone (zero counts), still naming the pool', async () => {
    const { u, owned } = owning()
    await u.connect('mldsa65:m1')
    owned.set('mldsa65:m1', { pool: 'gone', counts: { ...ZERO } })
    const config = u.devices.configFor('mldsa65:m1', 1)
    // No browsers block: the engine's config.json lists none.
    assert.equal(config.browsers, undefined)
    const view = u.devices.browsersView('mldsa65:m1')
    assert.deepEqual([view.pool, view.total, view.sets], ['gone', 0, ZERO])
    u.devices.stop()
  })

  it('refuses a PUT of its browsers with 409, saving nothing; another node keeps its PUT', async () => {
    const { u, owned } = owning()
    const link = await u.connect('mldsa65:m1')
    await u.connect('mldsa65:w')
    owned.set('mldsa65:m1', {
      pool: 'pve-browsers',
      counts: { ...ZERO, generic: 2 },
    })
    const pushes = u.pushes(link).length
    assert.throws(
      () =>
        u.devices.setBrowsers(manager, 'mldsa65:m1', {
          sets: { generic: 1 },
        }),
      (error: unknown) =>
        error instanceof NodeDevicesRefusal &&
        error.status === 409 &&
        error.message ===
          'm1 takes its browsers from the pve-browsers pool; change the pool',
    )
    assert.equal(
      u.database.db
        .prepare(
          "SELECT count(*) n FROM audit WHERE target='mldsa65:m1/browsers'",
        )
        .get()!.n,
      0,
    )
    await sleep(PUSH_DEBOUNCE_MS + 150)
    assert.equal(u.pushes(link).length, pushes)
    // A node no pool owns.
    const saved = u.devices.setBrowsers(manager, 'mldsa65:w', {
      sets: { generic: 1 },
    })
    assert.equal(saved.total, 1)
    assert.equal('pool' in saved, false)
    u.devices.stop()
  })
})

describe('Ending holder sessions’ leases on the nodes', () => {
  const ids = [`hs_${'a'.repeat(26)}`]
  const ANSWER = {
    ended: ['l-1'],
    holders: { [ids[0]!]: 1 },
    owed: [],
    failed: [],
  }
  const only =
    (answer: () => unknown) =>
    (method: string): unknown =>
      method === 'testDevices.endHolderLeases'
        ? answer()
        : method === 'testDevices.seed'
          ? { seed: null }
          : { revision: 1, appliedAt: 1 }

  it('asks every node side by side and waits for them no longer than it is told', async () => {
    const u = unit()
    let slowDone!: (answer: unknown) => void
    const asked: string[] = []
    const slow = new Promise((resolve) => (slowDone = resolve))
    await u.connect(
      'mldsa65:slow',
      only(async () => {
        asked.push('slow')
        return await slow
      }),
    )
    await u.connect(
      'mldsa65:quick',
      only(() => {
        asked.push('quick')
        return ANSWER
      }),
    )
    await u.connect(
      'mldsa65:odd',
      only(() => ({ nothing: true })),
    )
    u.registry.add('mldsa65:away')
    // The co-worker is the master's own engine, not a node of its own.
    u.registry.add('mldsa65:inner')
    u.registry.nodes.get('mldsa65:inner')!.host = IN_PROCESS
    const own: unknown[] = []
    assert.equal(u.devices.holderNodes().includes('mldsa65:master'), false)
    assert.equal(u.devices.holderReachable('mldsa65:master'), false)
    await u.devices.attachLocal({
      apply: async (config) =>
        await Promise.resolve({ revision: config.revision, appliedAt: 1 }),
      seed: async () => await Promise.resolve({ seed: null }),
      endLeases: async () => await Promise.resolve({}),
      endHolderLeases: async (sub, holderIds) => {
        own.push([sub, holderIds])
        // It ended one lease, and another did not end.
        return await Promise.resolve({
          ended: ['own-1'],
          holders: {},
          owed: ids,
          failed: ['own-2 (status 500)'],
        })
      },
    })
    const nodes = u.devices.holderNodes()
    assert.deepEqual(nodes, [
      'mldsa65:master',
      'mldsa65:slow',
      'mldsa65:quick',
      'mldsa65:odd',
      'mldsa65:away',
    ])
    assert.deepEqual(
      nodes.map((node) => u.devices.holderNodeName(node)),
      ['main', 'slow', 'quick', 'odd', 'away'],
    )
    assert.equal(u.devices.holderNodeName('mldsa65:gone'), 'mldsa65:gone')
    const late: string[] = []
    const calls = nodes.map((node) => ({ node, sub: 'key:1', holderIds: ids }))
    const started = Date.now()
    const results = await u.devices.endHolderLeases(calls, {
      waitMs: 60,
      late: (result) => late.push(`${result.node} ${result.state}`),
    })
    const took = Date.now() - started
    assert(took >= 55 && took < 2000, `${took} ms`)
    assert.deepEqual(asked, ['slow', 'quick'])
    assert.deepEqual(own, [['key:1', ids]])
    assert.deepEqual(
      results.map((result) => [result.state, result.ended, result.owed]),
      [
        ['ended', ['own-1'], ids],
        ['ending', [], ids],
        ['ended', ['l-1'], []],
        ['unreached', [], ids],
        ['unreached', [], ids],
      ],
    )
    assert.match(
      u.logs.join('\n'),
      /main did not end the leases of 1 holder session\(s\): own-2 \(status 500\)/,
    )
    assert.match(u.logs.join('\n'), /odd did not end the leases of 1 holder/)
    // While the slow node ends a session's leases it gets no other call for it.
    assert.deepEqual(u.devices.holderBusy('mldsa65:slow'), ids)
    const [again] = await u.devices.endHolderLeases([calls[1]!], {
      waitMs: 60,
    })
    assert.equal(again!.state, 'unreached')
    assert.deepEqual(asked, ['slow', 'quick'])
    slowDone(ANSWER)
    await sleep(5)
    assert.deepEqual(late, ['mldsa65:slow ended'])
    assert.deepEqual(u.devices.holderBusy('mldsa65:slow'), [])
    u.devices.stop()
  })

  it('sessions of one key are ended side by side, a few calls at a time, the rest in turn', async () => {
    const u = unit()
    const id = (n: number): string => `hs_${String(n).padStart(26, '0')}`
    const open: Array<{ id: string; done: () => void }> = []
    let most = 0
    await u.connect('mldsa65:w', (method: string, params: unknown): unknown => {
      if (method !== 'testDevices.endHolderLeases')
        return only(() => undefined)(method)
      const holder = (params as { holderIds: string[] }).holderIds[0]!
      return new Promise((resolve) => {
        const call = {
          id: holder,
          done: (): void => {
            open.splice(open.indexOf(call), 1)
            resolve({
              ended: [`lease-${holder}`],
              holders: { [holder]: 1 },
              owed: [],
              failed: [],
            })
          },
        }
        open.push(call)
        most = Math.max(most, open.length)
      })
    })
    const late: string[] = []
    const end = async (n: number): Promise<string> =>
      (
        await u.devices.endHolderLeases(
          [{ node: 'mldsa65:w', sub: 'key:1', holderIds: [id(n)] }],
          { waitMs: 20, late: (result) => late.push(result.holderIds[0]!) },
        )
      )[0]!.state
    const count = HOLDER_CALLS + 3
    const states = await Promise.all(
      Array.from({ length: count }, async (_, n) => await end(n)),
    )
    // Every one is on its way, though the first are slow and one is waiting.
    assert.deepEqual(new Set(states), new Set(['ending']))
    assert.equal(open.length, HOLDER_CALLS)
    assert.equal(u.devices.holderBusy('mldsa65:w').length, count)
    // One that is waiting is asked for no second time.
    assert.equal(await end(count - 1), 'unreached')
    // A slow one holds up no other: the rest go as the quick ones finish.
    while (open.length > 1) {
      open.at(-1)!.done()
      await sleep(1)
    }
    assert.equal(open[0]!.id, id(0))
    assert.equal(late.length, count - 1)
    assert.equal(most, HOLDER_CALLS)
    // One whose node goes while it waits is unreached.
    const more = Promise.all(
      Array.from({ length: HOLDER_CALLS }, async (_, n) => await end(100 + n)),
    )
    await more
    u.registry.links.delete('mldsa65:w')
    open[0]!.done()
    await sleep(1)
    assert.match(u.logs.join('\n'), /it is not connected/)
    for (const call of [...open]) call.done()
    await sleep(1)
    assert.deepEqual(u.devices.holderBusy('mldsa65:w'), [])
    u.devices.stop()
  })

  it('returns as soon as every node answered, and at once for a stopping master', async () => {
    const u = unit()
    await u.connect(
      'mldsa65:w',
      only(() => ANSWER),
    )
    const call = { node: 'mldsa65:w', sub: 'key:1', holderIds: ids }
    const started = Date.now()
    const [quick] = await u.devices.endHolderLeases([call], { waitMs: 5000 })
    assert.equal(quick!.state, 'ended')
    const [stopped] = await u.devices.endHolderLeases(
      [{ ...call, sub: 'key:2' }],
      { waitMs: 5000, signal: AbortSignal.abort() },
    )
    assert(stopped != null)
    assert(Date.now() - started < 2000)
    assert.deepEqual(await u.devices.endHolderLeases([], { waitMs: 5000 }), [])
    // A removed node is forgotten, its old version with it.
    u.registry.emit('removed', 'mldsa65:w')
    u.devices.stop()
  })
})
