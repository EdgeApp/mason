import type { BrowserCounts } from '../shared/api/testDevices.js'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import { EngineSupervisor, type EngineEvent } from '../node/engine.js'
import {
  fakeAdminRequests,
  fakeClosedEventStreams,
  fakeEngineBinary,
  holdFakeAdminLeases,
  scriptEngineEvents,
  setFakeAdminListing,
  setFakeAdminListingBody,
  setFakeAdminUnreachable,
  type FakeAdminRequest,
} from '../test/fakeEngine.js'
import { until } from '../test/deviceFarmMaster.js'
import { FakeClock } from '../test/fakeClock.js'
import {
  failure,
  type LeaseForward,
  type LeaseRequest,
  type TryAnswer,
} from '../node/testDevices.js'
import {
  BrowserPools,
  DRAIN_SETTLE_MS,
  LIFE_TICK_MS,
  READY_REFRESH_MS,
  REPLAY_MS,
  STALE_VIEW_MS,
  tryKind,
  WAITING_REFRESH_MS,
  type BrowserPoolsEngine,
  type BrowserPoolsOptions,
  type Waiter,
} from './browserPools.js'
import type {
  BrowserDemand,
  BrowserDemandAnswer,
  PoolSetting,
} from './cloud/pools.js'
import { END_OF_LIFE_MS } from './nodeBrowsers.js'
import type { BrowserSet } from '../shared/api/testDevices.js'
import type { Actor } from './roles.js'

const sleep = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
/** The browser pool `web`, two generic browsers per machine. */
const WEB = {
  name: 'web',
  type: 'browsers',
  provider: 'proxmox',
  account: 'host:pve',
  region: '',
  size: '2x2',
  image: '105',
  labels: [],
  maxNodes: 2,
  slots: 1,
  ttlMinutes: 10,
  maxHoursPerNode: 4,
  browsers: { ...ALL_ZERO, generic: 2 },
} as unknown as PoolSetting

/** The pool machines' nodes and their mesh names. */
const HUBS: Record<string, string> = {
  'fp-web-1': 'web-1',
  'fp-web-2': 'web-2',
}

interface Stub {
  list: PoolSetting[]
  ready: string[]
  live: Array<{ fingerprint: string; pool: string }>
  demands: BrowserDemand[]
  listedSeen: Array<[string, boolean]>
  answer: Partial<Record<BrowserSet, BrowserDemandAnswer>>
  pushes: string[]
  prunes: number
  keeps: number
  /** Counts a node keeps that are not its pool's now. */
  counts: Record<string, BrowserCounts>
  /** The probe records' reasons, by `<pool>/<set>`. */
  ruled: Record<string, string>
  throwOn?: 'demand' | 'prune' | 'nodes' | 'ruled'
  /** Each pool machine's node's pool. */
  owner: Record<string, string>
  /** Each pool machine's end of life, by the master's clock. */
  ends: Record<string, number>
  /** The nodes with an open link. */
  links: Set<string>
  /** How each drain push answers: applied, not, or a throw. */
  applied: boolean | 'throw'
  /** The drain pushes, in order. */
  drainPushes: string[]
  /** Runs as a drain push applies. */
  onApplied?: () => void
  /** Runs as a push is scheduled. */
  onPush?: (fingerprint: string) => void
}

interface Rig {
  bp: BrowserPools
  /** The engine as attached: counting its reads and the events it delivers. */
  counted: BrowserPoolsEngine
  engine: EngineSupervisor
  home: string
  clock: FakeClock
  stub: Stub
  lines: string[]
  /** Mesh events delivered to the browser pools. */
  delivered: EngineEvent[]
  /** Admin reads answered, by path. */
  done: Record<string, number>
  /** The most refreshes (devices reads) in flight at once. */
  maxInFlight: number
  /** The admin requests the fake engine got, by path and query. */
  reads(url: string): FakeAdminRequest[]
  /** Waits for the nth refresh to land, and for the view to take it. */
  refreshed(n: number): Promise<void>
  close(): Promise<void>
}

let rigs: Rig[] = []

/** Browser pools over a stub of the pools and a fake engine, attached as serve.ts attaches it. */
async function rig(
  options: {
    pools?: PoolSetting[]
    ready?: string[]
    start?: boolean
    attach?: boolean
  } = {},
): Promise<Rig> {
  const dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'browser-pools-'),
  )
  const home = path.join(dir, 'engine-home')
  mkdirSync(home, { recursive: true })
  const lines: string[] = []
  const engine = new EngineSupervisor(
    path.join(dir, 'node'),
    {
      binary: fakeEngineBinary(path.join(dir, 'bin')),
      home,
      name: 'master-node',
    },
    (line) => lines.push(line),
  )
  const stub: Stub = {
    list: options.pools ?? [WEB],
    ready: options.ready ?? [],
    live: Object.keys(HUBS).map((fingerprint) => ({
      fingerprint,
      pool: 'web',
    })),
    demands: [],
    listedSeen: [],
    answer: {},
    pushes: [],
    prunes: 0,
    keeps: 0,
    counts: {},
    ruled: {},
    owner: Object.fromEntries(Object.keys(HUBS).map((fp) => [fp, 'web'])),
    ends: {},
    links: new Set(Object.keys(HUBS)),
    applied: true,
    drainPushes: [],
  }
  const clock = new FakeClock()
  const delivered: EngineEvent[] = []
  const done: Record<string, number> = {}
  let inFlight = 0
  const r: Rig = {
    bp: undefined as unknown as BrowserPools,
    counted: undefined as unknown as BrowserPoolsEngine,
    engine,
    home,
    clock,
    stub,
    lines,
    delivered,
    done,
    maxInFlight: 0,
    reads: (url) =>
      fakeAdminRequests(home).filter((entry) => entry.url === url),
    refreshed: async (n) => {
      await until(
        () => (done['/v1/leases'] ?? 0) >= n && (done['/v1/devices'] ?? 0) >= n,
        10_000,
        `refresh ${n}`,
      )
      await sleep(5)
    },
    close: async () => {
      r.bp.stop()
      await engine.stop()
    },
  }
  // The engine, counting what it answers and what is in flight.
  r.counted = {
    status: (): { state: string } => engine.status(),
    admin: async (
      method,
      requestPath,
      adminOptions,
    ): Promise<{ status: number; body: string }> => {
      const route = requestPath.split('?')[0] ?? requestPath
      if (route === '/v1/devices') {
        inFlight++
        r.maxInFlight = Math.max(r.maxInFlight, inFlight)
      }
      try {
        return await engine.admin(method, requestPath, adminOptions)
      } finally {
        if (route === '/v1/devices') inFlight--
        done[route] = (done[route] ?? 0) + 1
      }
    },
    meshEvents: (onEvent, onOpen): (() => void) =>
      engine.meshEvents((event) => {
        delivered.push(event)
        onEvent(event)
      }, onOpen),
  }
  const options_: BrowserPoolsOptions = {
    pools: {
      pools: () => stub.list,
      browserNodes: () => {
        if (stub.throwOn === 'nodes') throw new Error('the rows are gone')
        return stub.ready
      },
      liveBrowserNodes: () => stub.live,
      browserDemand: (demand, listed) => {
        if (stub.throwOn === 'demand') throw new Error('the pools are gone')
        stub.demands.push(structuredClone(demand))
        for (const fingerprint of Object.keys(HUBS))
          stub.listedSeen.push([fingerprint, listed(fingerprint)])
        return stub.answer
      },
      pruneProbes: () => {
        if (stub.throwOn === 'prune') throw new Error('the state index is gone')
        stub.prunes++
      },
      ruledOut: (pool, set) => {
        if (stub.throwOn === 'ruled') throw new Error('the records are gone')
        return stub.ruled[`${pool.name}/${set}`]
      },
      ownerOf: (fingerprint) => stub.owner[fingerprint],
      pool: (name) => stub.list.find((pool) => pool.name === name),
      endOf: (fingerprint) => stub.ends[fingerprint],
      keepMade: () => {
        stub.keeps++
      },
      countsFor: (fingerprint) =>
        stub.counts[fingerprint] ??
        stub.list.find((pool) => pool.name === stub.owner[fingerprint])
          ?.browsers,
      keepsBrowsers: () => stub.list.length > 0 && stub.ready.length > 0,
    },
    registry: {
      get: (fingerprint: string) =>
        HUBS[fingerprint] == null
          ? undefined
          : ({ meshName: HUBS[fingerprint] } as never),
      link: (fingerprint: string) =>
        stub.links.has(fingerprint) ? ({} as never) : undefined,
    },
    nodeDevices: {
      schedulePush: (fingerprint: string): void => {
        stub.pushes.push(fingerprint)
        stub.onPush?.(fingerprint)
      },
      pushApplied: async (fingerprint: string): Promise<boolean> => {
        stub.drainPushes.push(fingerprint)
        await Promise.resolve()
        if (stub.applied === 'throw') throw new Error('the link broke')
        if (stub.applied) stub.onApplied?.()
        return stub.applied
      },
    },
    now: () => 1_000_000 + clock.now(),
    log: (line) => lines.push(line),
    clock,
  }
  r.bp = new BrowserPools(options_)
  rigs.push(r)
  if (options.attach !== false) r.bp.attach(r.counted)
  if (options.start !== false) {
    engine.start()
    await until(() => engine.status().state === 'running')
  }
  return r
}

/** A waiter for a set; paid when it may start a paid machine. */
const waiter = (set: BrowserSet, paid = true, id: string = set): Waiter => ({
  id,
  actor: { role: 'admin', label: 'paul' } as never,
  paid,
  set,
  requestId: `req-${id}`,
  deadline: Number.MAX_SAFE_INTEGER,
  body: { select: { platform: 'web' } },
  responses: new Set(),
  n: 1,
  unknown: false,
})

/** A browser device as the engine lists it. */
const browser = (
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  platform: 'web',
  kind: 'browser',
  ready: true,
  state: 'ready',
  ...extra,
})

describe('Browser pools: the mesh view', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const r of rigs) await r.close()
    rigs = []
  })

  it('counts each pool machine’s offered, leased and free browsers per set; a peer’s, a withdrawn one and a phone are not offered, and a reservation is leased', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-2@web-1'),
        browser('browser-gpu-1@web-1', { features: ['gpu'] }),
        // Withdrawn while its lease runs.
        browser('browser-hevc-1@web-1', { ready: false, state: 'withdrawn' }),
        // A peer that is no pool machine.
        browser('browser-generic-1@peer'),
        { id: 'mock-1@web-1', platform: 'mock', ready: true },
        // Named by its hub field, its set by its features.
        browser('chrome-1', { hub: 'web-2', features: ['gpu', 'videoDecode'] }),
        // Neither a hub nor a set: skipped.
        browser('chrome-2'),
        browser('chrome-3@web-2', { features: ['x'] }),
        browser('chrome-4@web-2'),
        // Not a device at all.
        null,
      ],
      leases: [
        { id: 'l1', device: 'browser-generic-1@web-1', state: 'active' },
        {
          id: 'r1',
          device: 'browser-gpu-1@web-1',
          state: 'reserved',
          startsAt: '2099-01-01T00:00:00Z',
        },
        { id: 'l3', device: 'browser-hevc-1@web-1' },
        { id: 'l4', device: 'browser-generic-1@peer' },
        { id: 'l5' },
      ],
    })
    r.engine.start()
    await r.refreshed(1)
    const view = r.bp.view()
    assert.equal(view.unreadable, false)
    assert.equal(view.at, 1_000_000)
    assert.deepEqual([...view.nodes.keys()].sort(), ['fp-web-1', 'fp-web-2'])
    const one = view.nodes.get('fp-web-1')!
    assert.equal(one.pool, 'web')
    assert.equal(one.hub, 'web-1')
    assert.deepEqual(one.offered, { ...ALL_ZERO, generic: 2, gpu: 1 })
    assert.deepEqual(one.leased, { ...ALL_ZERO, generic: 1, gpu: 1, hevc: 1 })
    assert.deepEqual(one.free, { ...ALL_ZERO, generic: 1 })
    assert.deepEqual(
      one.browsers.map((entry) => [entry.id, entry.set, entry.offered]),
      [
        ['browser-generic-1@web-1', 'generic', true],
        ['browser-generic-2@web-1', 'generic', true],
        ['browser-gpu-1@web-1', 'gpu', true],
        ['browser-hevc-1@web-1', 'hevc', false],
      ],
    )
    const two = view.nodes.get('fp-web-2')!
    assert.deepEqual(two.free, { ...ALL_ZERO, videoDecode: 1 })
    assert.equal(two.browsers[0]?.id, 'chrome-1@web-2')
    assert(r.bp.listed('fp-web-1'))
    assert(!r.bp.listed('fp-other'))
    // The devices read is filtered to browsers and takes the router's
    // cache; the leases read asks every peer now.
    const devices = r.reads('/v1/devices?platform=web')
    const leases = r.reads('/v1/leases')
    assert.equal(devices.length, 1)
    assert.equal(devices[0]?.cacheControl, undefined)
    assert.equal(leases.length, 1)
    assert.equal(leases[0]?.cacheControl, 'no-cache')
    assert.deepEqual(r.reads('/v1/devices'), [])
  })

  it('records the union of both reads’ unreachable hubs, and a later good read replaces it', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-1')],
      leases: [],
    })
    setFakeAdminUnreachable(r.home, {
      devices: ['web-2', 'peer'],
      leases: ['web-2', 'lost'],
    })
    r.engine.start()
    await r.refreshed(1)
    assert.deepEqual([...r.bp.view().unreachable].sort(), [
      'lost',
      'peer',
      'web-2',
    ])
    setFakeAdminUnreachable(r.home, { leases: ['peer'] })
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(2)
    assert.deepEqual([...r.bp.view().unreachable], ['peer'])
    setFakeAdminUnreachable(r.home, undefined)
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(3)
    assert.deepEqual([...r.bp.view().unreachable], [])
  })

  it('counts a hub listed stale as unreachable, and none of its stale browsers', async () => {
    const r = await rig({ start: false })
    const listed = (peer: object): string =>
      JSON.stringify({
        ok: true,
        devices: [
          browser('browser-generic-1@web-1'),
          { ...browser('browser-generic-1@web-2'), ...peer },
        ],
        leases: [],
        ...('stale' in peer
          ? {
              stale: [
                {
                  hub: 'web-2',
                  error: 'no answer within 3s',
                  listedAt: '2026-12-23T10:00:00Z',
                },
              ],
            }
          : {}),
      })
    setFakeAdminListingBody(r.home, listed({ stale: true }))
    r.engine.start()
    await r.refreshed(1)
    assert.equal(r.bp.view().unreadable, false)
    assert.deepEqual([...r.bp.view().unreachable], ['web-2'])
    assert.deepEqual([...r.bp.view().nodes.keys()], ['fp-web-1'])
    // Its machine is kept, as one that did not answer.
    assert.equal(r.bp.holds('fp-web-2'), true)
    assert.equal(r.bp.holds('fp-web-1'), false)
    // It answers again.
    setFakeAdminListingBody(r.home, listed({}))
    await reread(r)
    assert.deepEqual([...r.bp.view().unreachable], [])
    assert.equal(r.bp.view().nodes.get('fp-web-2')?.free.generic, 1)
    assert.equal(r.bp.holds('fp-web-2'), false)
  })

  it('marks the view unreadable on a failed read, keeping the last good one, until the next good read', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-1')],
      leases: [],
    })
    r.engine.start()
    await r.refreshed(1)
    assert.equal(r.bp.view().unreadable, false)
    // A listing that is not JSON.
    setFakeAdminListingBody(r.home, '<html>')
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(2)
    assert.equal(r.bp.view().unreadable, true)
    assert(r.bp.listed('fp-web-1'), 'the last good read’s nodes stay')
    assert.equal(r.bp.view().at, 1_000_000)
    assert.equal(
      r.lines.filter((line) =>
        line.startsWith("Browser pools: the mesh's browsers could not be read"),
      ).length,
      1,
    )
    // A second failure is not logged again.
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(3)
    assert.equal(
      r.lines.filter((line) =>
        line.startsWith("Browser pools: the mesh's browsers could not be read"),
      ).length,
      1,
    )
    setFakeAdminListingBody(r.home, undefined)
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-1')],
      leases: [],
    })
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(4)
    assert.equal(r.bp.view().unreadable, false)
    assert.equal(r.bp.view().at, 1_003_000)
  })

  it('reads a listing with no array, or a failed status, as unreadable', async () => {
    const r = await rig({ start: false })
    let mode: 'noArray' | 'good' | 'failed' = 'noArray'
    const engine: BrowserPoolsEngine = {
      status: () => ({ state: 'running' }),
      admin: async (_method, requestPath) =>
        requestPath.startsWith('/v1/devices')
          ? {
              status: 200,
              body:
                mode === 'noArray' ? '{"ok":true}' : '{"ok":true,"devices":[]}',
            }
          : {
              status: mode === 'failed' ? 500 : 200,
              body: '{"ok":true,"leases":[]}',
            },
      meshEvents: () => () => {},
    }
    const bp = new BrowserPools({
      pools: {
        pools: (): PoolSetting[] => [WEB],
        browserNodes: (): string[] => [],
        liveBrowserNodes: (): [] => [],
        browserDemand: (): Record<string, never> => ({}),
        pruneProbes: (): void => {},
        ruledOut: (): undefined => undefined,
        ownerOf: (): undefined => undefined,
        pool: (): undefined => undefined,
        endOf: (): undefined => undefined,
        keepMade: (): void => {},
        countsFor: (): undefined => undefined,
        keepsBrowsers: (): boolean => false,
      },
      registry: {
        get: (): undefined => undefined,
        link: (): undefined => undefined,
      },
      nodeDevices: {
        schedulePush: (): void => {},
        pushApplied: async (): Promise<boolean> => await Promise.resolve(true),
      },
      now: (): number => 0,
      log: (line): number => r.lines.push(line),
      clock: r.clock,
    })
    bp.attach(engine)
    bp.requestRefresh()
    await until(() => bp.view().unreadable, 2000, 'unreadable')
    assert(
      r.lines.includes(
        "Browser pools: the mesh's browsers could not be read: the answer has no devices",
      ),
      r.lines.join('\n'),
    )
    r.lines.length = 0
    // A good read, then a failed status.
    mode = 'good'
    r.clock.advance(1000)
    bp.requestRefresh()
    await until(() => !bp.view().unreadable, 2000, 'the good read')
    mode = 'failed'
    r.clock.advance(1000)
    bp.requestRefresh()
    await until(() => r.lines.length > 0, 2000, 'the failure')
    assert.deepEqual(r.lines, [
      "Browser pools: the mesh's browsers could not be read: the engine answered 500",
    ])
    bp.stop()
  })
})

describe('Browser pools: bounded reads', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const r of rigs) await r.close()
    rigs = []
  })

  const meshReads = (r: Rig): number =>
    r.reads('/v1/events').length +
    r.reads('/v1/devices?platform=web').length +
    r.reads('/v1/leases').length

  it('with no browser pool, 100 mesh events make no admin read and no event stream opens', async () => {
    const r = await rig({ pools: [] })
    scriptEngineEvents(
      r.home,
      Array.from({ length: 100 }, (_, index) => ({
        type: 'lease.granted',
        device: `browser-generic-${(index % 2) + 1}@web-1`,
      })),
    )
    r.bp.cloudChanged()
    await sleep(400)
    r.clock.advance(61_000)
    await sleep(100)
    assert.equal(meshReads(r), 0)
    assert.deepEqual(r.clock.pending(), [])
    // Device Farm's own follower is not ours: nothing here reads events.
    assert.deepEqual(r.delivered, [])
  })

  it('the first browser pool’s save opens the stream, which asks for one refresh; removing the last closes it', async () => {
    const r = await rig({ pools: [] })
    await sleep(200)
    assert.equal(meshReads(r), 0)
    r.stub.list = [WEB]
    r.bp.cloudChanged()
    await r.refreshed(1)
    assert.equal(r.reads('/v1/events').length, 1)
    assert.equal(r.reads('/v1/devices?platform=web').length, 1)
    assert.equal(r.stub.prunes, 1)
    // Another save with the pool stored opens no second stream.
    r.bp.cloudChanged()
    await sleep(200)
    assert.equal(r.reads('/v1/events').length, 1)
    // The pool removed (or set to all zeros, which stores no browsers).
    r.stub.list = [{ ...WEB, browsers: undefined } as PoolSetting]
    r.bp.cloudChanged()
    await until(
      () =>
        fakeClosedEventStreams(r.home).some(
          (entry) => entry.url === '/v1/events',
        ),
      5000,
      'the stream’s close',
    )
    // Events on a pool machine read nothing now.
    r.clock.advance(1000)
    scriptEngineEvents(r.home, [
      { type: 'lease.granted', device: 'browser-generic-1@web-1' },
    ])
    await sleep(300)
    assert.equal(r.reads('/v1/devices?platform=web').length, 1)
  })

  it('keeps the stream for a browser machine whose pool offers browsers no more, pairing at the save or ready, until the last one goes', async () => {
    const r = await rig({ ready: ['fp-web-1'] })
    await r.refreshed(1)
    r.stub.counts['fp-web-1'] = { ...ALL_ZERO, generic: 2 }
    r.stub.list = [{ ...WEB, browsers: undefined } as PoolSetting]
    r.bp.cloudChanged()
    assert.equal(r.stub.keeps, 1)
    await sleep(200)
    const closed = (): number =>
      fakeClosedEventStreams(r.home).filter(
        (entry) => entry.url === '/v1/events',
      ).length
    assert.equal(closed(), 0)
    assert.equal(r.bp.poolBrowsers('fp-web-1')?.counts.generic, 2)
    // It retires: the next look of the ready timer closes the stream.
    r.stub.ready = []
    r.clock.advance(READY_REFRESH_MS)
    await until(() => closed() === 1, 5000, 'the stream’s close')
    // One that was pairing at the save turns ready: it opens again.
    r.stub.ready = ['fp-web-2']
    r.bp.paired()
    await until(
      () => r.reads('/v1/events').length === 2,
      5000,
      'the stream again',
    )
    // Gone when the life check is the first to look: it closes then too.
    r.clock.advance(READY_REFRESH_MS)
    r.stub.ready = []
    r.clock.advance(LIFE_TICK_MS - READY_REFRESH_MS)
    await until(() => closed() === 2, 5000, 'the stream’s second close')
  })

  it('a master started with a browser pool stored opens the stream at attach, with no save, and makes one refresh', async () => {
    const r = await rig()
    await r.refreshed(1)
    await sleep(300)
    assert.equal(r.reads('/v1/events').length, 1)
    assert.equal(r.reads('/v1/devices?platform=web').length, 1)
    assert.equal(r.reads('/v1/leases').length, 1)
    assert.deepEqual(r.clock.pending(), [])
    // A second attach changes nothing.
    r.bp.attach(r.counted)
    await sleep(100)
    assert.equal(r.reads('/v1/events').length, 1)
  })

  it('attached before its engine runs, it reads nothing until the engine is running, then refreshes once; never attached, it reads nothing and leaves no timer', async () => {
    const r = await rig({ start: false, ready: ['fp-web-1'] })
    // The 30 s timer runs while a pool machine is ready, beside the 60 s
    // life check; its tick reads nothing before the engine runs.
    assert.deepEqual(r.clock.pending(), [READY_REFRESH_MS, LIFE_TICK_MS])
    r.bp.requestRefresh()
    r.clock.advance(READY_REFRESH_MS)
    await sleep(300)
    assert.deepEqual(fakeAdminRequests(r.home), [])
    r.engine.start()
    await r.refreshed(1)
    await sleep(300)
    assert.equal(r.reads('/v1/devices?platform=web').length, 1)
    // Never attached.
    const lone = await rig({ attach: false, ready: ['fp-web-1'] })
    lone.bp.cloudChanged()
    lone.bp.paired()
    lone.bp.requestRefresh()
    lone.bp.addWaiter(waiter('generic'))
    lone.clock.advance(61_000)
    await sleep(300)
    assert.equal(meshReads(lone), 0)
    assert.deepEqual(lone.clock.pending(), [])
  })

  it('100 phone lease events and 100 browser events on a hub that is no pool machine make no refresh', async () => {
    const r = await rig()
    await r.refreshed(1)
    r.clock.advance(1000)
    scriptEngineEvents(r.home, [
      ...Array.from({ length: 100 }, () => ({
        type: 'lease.granted',
        device: 'emulator-5554@web-1',
      })),
      ...Array.from({ length: 100 }, () => ({
        type: 'device.ready',
        device: 'browser-generic-1@peer',
      })),
      // No device, no hub, and a boot: dropped too.
      { type: 'lease.granted' },
      { type: 'lease.granted', device: 'browser-generic-1' },
      { type: 'step.started', device: 'browser-generic-1@web-1' },
    ])
    await until(() => r.delivered.length === 203, 10_000, 'the events')
    r.clock.advance(1000)
    await sleep(100)
    assert.equal(r.reads('/v1/devices?platform=web').length, 1)
  })

  it('a burst of 100 browser events on a pool machine makes one refresh and at most one trailing one, never two at once', async () => {
    const r = await rig()
    await r.refreshed(1)
    r.clock.advance(1000)
    scriptEngineEvents(
      r.home,
      Array.from({ length: 100 }, (_, index) => ({
        type: index % 2 === 0 ? 'lease.granted' : 'device.withdrawn',
        device: 'browser-generic-1@web-1',
      })),
    )
    await until(() => r.delivered.length === 100, 10_000, 'the burst')
    await r.refreshed(2)
    // The trailing refresh waits for the 300 ms since the last start.
    r.clock.advance(300)
    await sleep(200)
    r.clock.advance(300)
    await sleep(200)
    const refreshes = r.reads('/v1/devices?platform=web').length
    assert(refreshes >= 2 && refreshes <= 3, String(refreshes))
    assert.equal(r.maxInFlight, 1)
  })

  it('refreshes every 5 s while a lease waits and every 30 s while a pool machine is ready, and stops each timer when it no longer holds', async () => {
    const r = await rig({ ready: ['fp-web-1'] })
    await r.refreshed(1)
    // The 60 s life check runs while a pool machine is ready, too.
    assert.deepEqual(r.clock.pending(), [READY_REFRESH_MS, LIFE_TICK_MS])
    const w = waiter('generic')
    r.bp.addWaiter(w)
    assert.deepEqual(r.clock.pending(), [
      WAITING_REFRESH_MS,
      READY_REFRESH_MS,
      LIFE_TICK_MS,
    ])
    r.clock.advance(WAITING_REFRESH_MS)
    await r.refreshed(2)
    assert.deepEqual(r.clock.pending(), [WAITING_REFRESH_MS, 25_000, 55_000])
    r.bp.dropWaiter(w)
    r.bp.dropWaiter(w)
    assert.deepEqual(r.clock.pending(), [25_000, 55_000])
    // The last ready machine retires: the next tick reads, then stops.
    r.stub.ready = []
    r.clock.advance(25_000)
    await r.refreshed(3)
    assert.deepEqual(r.clock.pending(), [])
  })

  it('stop() leaves no timer, closes the stream, and reads nothing as the clock passes 60 s', async () => {
    const r = await rig({ ready: ['fp-web-1'] })
    await r.refreshed(1)
    r.bp.addWaiter(waiter('gpu'))
    r.clock.advance(100)
    r.bp.requestRefresh()
    assert(r.clock.pending().length > 0)
    r.bp.stop()
    assert.deepEqual(r.clock.pending(), [])
    await until(
      () =>
        fakeClosedEventStreams(r.home).some(
          (entry) => entry.url === '/v1/events',
        ),
      5000,
      'the stream’s close',
    )
    const before = meshReads(r)
    r.clock.advance(61_000)
    r.bp.requestRefresh()
    r.bp.paired()
    r.bp.cloudChanged()
    r.bp.addWaiter(waiter('generic'))
    scriptEngineEvents(r.home, [
      { type: 'lease.granted', device: 'browser-generic-1@web-1' },
    ])
    await sleep(300)
    assert.equal(meshReads(r), before)
    assert.equal(
      r.bp.waiters().length,
      0,
      'the one added before stop was answered, and none is added after',
    )
    assert.deepEqual(r.stub.pushes, [])
  })

  it('stop() returns at once while the engine holds a leases read open, and ignores its answer', async () => {
    const r = await rig({ start: false })
    holdFakeAdminLeases(r.home, true)
    r.engine.start()
    await until(() => r.reads('/v1/leases').length === 1, 10_000, 'the read')
    const started = Date.now()
    r.bp.stop()
    assert(Date.now() - started < 1000)
    const stopped = Date.now()
    await r.engine.stop()
    assert(Date.now() - stopped < 15_000)
    await sleep(50)
    assert.equal(r.bp.view().at, undefined)
    assert(
      !r.lines.some((line) => line.startsWith('Browser pools:')),
      r.lines.join('\n'),
    )
  })
})

describe('Browser pools: waiters and demand', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const r of rigs) await r.close()
    rigs = []
  })

  it('asks the pools for nothing with no waiter; with waiters it counts each set, paid ones apart, leaves out the free browsers, and gives each waiter its set’s answer', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-2@web-1'),
        browser('browser-gpu-1@web-1', { features: ['gpu'] }),
      ],
      leases: [{ id: 'l1', device: 'browser-generic-1@web-1' }],
    })
    r.engine.start()
    await r.refreshed(1)
    r.bp.want()
    assert.equal(r.stub.demands.length, 0)
    r.stub.answer = {
      gpu: { pool: 'web', reason: 'Starting 1 web machine' },
      generic: { pool: 'web', reason: 'Waiting for a web machine to start' },
    }
    const gpu1 = waiter('gpu', true, 'gpu-1')
    const gpu2 = waiter('gpu', false, 'gpu-2')
    const generic = waiter('generic', false, 'generic-1')
    const hevc = waiter('hevc', true, 'hevc-1')
    r.bp.addWaiter(gpu1)
    r.bp.addWaiter(gpu2)
    r.bp.addWaiter(generic)
    r.bp.addWaiter(hevc)
    assert.deepEqual(
      r.bp.waiters().map((entry) => entry.id),
      ['gpu-1', 'gpu-2', 'generic-1', 'hevc-1'],
    )
    // The free gpu browser takes one gpu waiter, and the free generic one
    // the generic waiter.
    assert.deepEqual(r.stub.demands.at(-1), {
      hevc: { waiting: 1, paidWaiting: 1 },
      gpu: { waiting: 1, paidWaiting: 1 },
      generic: { waiting: 0, paidWaiting: 0 },
    })
    assert.deepEqual(r.stub.listedSeen.slice(-2), [
      ['fp-web-1', true],
      ['fp-web-2', false],
    ])
    assert.equal(gpu1.reason, 'Starting 1 web machine')
    assert.equal(gpu2.pool, 'web')
    assert.equal(generic.reason, 'Waiting for a web machine to start')
    assert.equal(hevc.reason, undefined)
    // An unreadable view counts no free browser.
    setFakeAdminListingBody(r.home, '<html>')
    r.clock.advance(1000)
    r.bp.requestRefresh()
    await r.refreshed(2)
    assert.deepEqual(r.stub.demands.at(-1)!.generic, {
      waiting: 1,
      paidWaiting: 0,
    })
    // A demand that throws is logged, and the waiters stay.
    r.stub.throwOn = 'demand'
    r.bp.want()
    assert(
      r.lines.includes('Browser pools: the demand failed: the pools are gone'),
    )
    assert.equal(r.bp.waiters().length, 4)
  })

  it('a cloud change prunes the probe records and pushes every ready machine; a failure is logged and never thrown', async () => {
    const r = await rig({ ready: ['fp-web-1', 'fp-web-2'] })
    await r.refreshed(1)
    r.bp.cloudChanged()
    assert.deepEqual(r.stub.pushes, ['fp-web-1', 'fp-web-2'])
    assert.equal(r.stub.prunes, 1)
    r.stub.throwOn = 'prune'
    r.bp.cloudChanged()
    assert(
      r.lines.includes(
        'Browser pools: the cloud change failed: the state index is gone',
      ),
    )
    assert.deepEqual(r.stub.pushes, ['fp-web-1', 'fp-web-2'])
    // The ready machines unreadable: the re-push and the timers say so,
    // and the stream is still followed.
    r.stub.throwOn = 'nodes'
    r.bp.cloudChanged()
    r.bp.paired()
    assert(
      r.lines.includes(
        'Browser pools: the cloud change failed: the rows are gone',
      ),
    )
    assert(
      r.lines.includes('Browser pools: the timer failed: the rows are gone'),
    )
  })

  it('a pool machine’s pairing reads its browsers, under the name it has now', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-3')],
      leases: [],
    })
    r.engine.start()
    await r.refreshed(1)
    assert(!r.bp.listed('fp-web-3'))
    HUBS['fp-web-3'] = 'web-3'
    r.stub.live.push({ fingerprint: 'fp-web-3', pool: 'web' })
    try {
      r.clock.advance(1000)
      r.bp.paired()
      await r.refreshed(2)
      assert(r.bp.listed('fp-web-3'))
    } finally {
      delete HUBS['fp-web-3']
    }
  })
})

/** A response a wait answers: what it got, and a client that leaves. */
class FakeResponse extends EventEmitter {
  headersSent = false
  destroyed = false
  writableFinished = false
  status?: number
  headers: Record<string, unknown> = {}
  text?: string
  writeHead(status: number, headers: Record<string, unknown>): this {
    this.status = status
    this.headers = { ...headers }
    this.headersSent = true
    return this
  }
  end(body: Buffer | string): this {
    this.text = String(body)
    this.writableFinished = true
    this.emit('close')
    return this
  }
  /** The client leaves before its answer. */
  leave(): void {
    this.destroyed = true
    this.emit('close')
  }
  json(): {
    ok?: boolean
    lease?: { device: string }
    error?: { code: string; message: string; details?: unknown }
  } {
    return JSON.parse(this.text ?? 'null') as never
  }
}

const ADMIN = { role: 'admin', label: 'account:1' } as const
const LEASE_ONLY = {
  role: 'admin',
  label: 'key:2',
  permissions: ['testDevices.lease', 'testDevices.read'],
} as const

/** A grant of a browser, as the engine answers it. */
const grant = (device: string): TryAnswer => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(
    JSON.stringify({ ok: true, lease: { id: `lease-${device}`, device } }),
  ),
})
const miss = (): TryAnswer =>
  failure(404, 'DEVICE_NOT_FOUND', 'no free device matches the selector')
const unknownAt = (hub: string): TryAnswer =>
  failure(
    503,
    'PEER_UNAVAILABLE',
    `lease outcome at hub ${hub} is unknown; retry with the same request id`,
    { hub },
  )

/** Every try forwarded, by request id, in order. */
let tried: string[] = []
/** The actor each try was forwarded as, when the hook gave one. */
let triedAs: Array<{ label: string; permissions?: unknown } | undefined> = []

/**
 * A browser lease through the hook. Its tries answer from `answers` in
 * order, the last repeating; a function is called for each.
 */
function lease(
  r: Rig,
  options: {
    answers: Array<
      TryAnswer | undefined | (() => Promise<TryAnswer | undefined>)
    >
    set?: BrowserSet
    requestId?: string
    waitSec?: number
    actor?: { role: string; label: string; permissions?: readonly string[] }
  },
): { res: FakeResponse; done: Promise<void> } {
  const res = new FakeResponse()
  const queue = [...options.answers]
  const forward: LeaseForward = async (_body, requestId, actor) => {
    tried.push(requestId)
    triedAs.push(actor)
    const next = queue.length > 1 ? queue.shift() : queue[0]
    return typeof next === 'function' ? await next() : next
  }
  const request: LeaseRequest = {
    actor: (options.actor ?? ADMIN) as never,
    set: options.set ?? 'generic',
    ...(options.requestId == null ? {} : { requestId: options.requestId }),
    body: { select: { platform: 'web' } },
    bytes: Buffer.from('{"select":{"platform":"web"}}'),
    ...(options.waitSec == null ? {} : { waitSec: options.waitSec }),
    forward,
    res: res as unknown as ServerResponse,
  }
  return { res, done: r.bp.hook().lease(request) }
}

/** Two generic browsers on web-1, `leased` of them leased. */
const webListing = (
  leased: number[],
): { devices: unknown[]; leases: unknown[] } => ({
  devices: [
    browser('browser-generic-1@web-1'),
    browser('browser-generic-2@web-1'),
  ],
  leases: leased.map((n) => ({
    id: `l${n}`,
    device: `browser-generic-${n}@web-1`,
  })),
})

/** Re-reads the view after the listing changed. */
async function reread(r: Rig): Promise<void> {
  const n = (r.done['/v1/leases'] ?? 0) + 1
  r.clock.advance(1000)
  r.bp.requestRefresh()
  await r.refreshed(n)
}

const DO_WEB = {
  ...WEB,
  name: 'do-web',
  provider: 'digitalocean',
  account: 'acct',
} as unknown as PoolSetting
const HEVC_WEB = {
  ...WEB,
  name: 'hevc-web',
  browsers: { ...ALL_ZERO, hevc: 1 },
} as unknown as PoolSetting
const GPU_WEB = {
  ...WEB,
  name: 'gpu-web',
  browsers: { ...ALL_ZERO, gpu: 1 },
} as unknown as PoolSetting

describe('Browser pools: the lease hook', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const r of rigs) await r.close()
    rigs = []
    tried = []
    triedAs = []
  })

  it('sorts a try’s answer: a grant, a definite miss, an unknown outcome, or any other final answer', () => {
    assert.equal(tryKind(grant('b@h')), 'grant')
    assert.equal(tryKind(miss()), 'miss')
    assert.equal(tryKind(failure(409, 'DEVICE_IN_USE', 'in use')), 'miss')
    assert.equal(tryKind(unknownAt('h')), 'unknown')
    assert.equal(
      tryKind(failure(503, 'DAEMON_UNAVAILABLE', 'no daemon')),
      'unknown',
    )
    assert.equal(tryKind(undefined), 'unknown')
    // The proxy's own 503 while the engine restarts, and a bare 502.
    const bare = (status: number, body: string): TryAnswer => ({
      status,
      headers: {},
      body: Buffer.from(body),
    })
    assert.equal(
      tryKind(bare(503, '{"error":"The device engine is stopped"}')),
      'unknown',
    )
    assert.equal(tryKind(bare(502, '<html>')), 'unknown')
    for (const code of ['USAGE', 'BUSY', 'FORBIDDEN', 'INTERNAL'])
      assert.equal(tryKind(failure(400, code, code)), 'final', code)
    assert.equal(tryKind(bare(500, '{"ok":false,"error":"x"}')), 'unknown')
    assert.equal(tryKind(bare(400, 'not json')), 'final')
  })

  it('answers at once a grant, a final answer, a miss with no matching pool or waitSec 0, and an unknown outcome that cannot wait; the first try is <id>.1, or mason-wait-<uuid>.1', async () => {
    const r = await rig()
    await r.refreshed(1)
    // No pool offers gpu: the engine's miss.
    const gpu = lease(r, { set: 'gpu', requestId: 'g', answers: [miss()] })
    await gpu.done
    assert.equal(gpu.res.status, 404)
    assert.equal(gpu.res.json().error?.code, 'DEVICE_NOT_FOUND')
    const zero = lease(r, { requestId: 'z', waitSec: 0, answers: [miss()] })
    await zero.done
    assert.equal(zero.res.status, 404)
    const unknown = lease(r, {
      requestId: 'u',
      waitSec: 0,
      answers: [unknownAt('web-1')],
    })
    await unknown.done
    assert.equal(unknown.res.status, 503)
    assert.equal(unknown.res.json().error?.code, 'PEER_UNAVAILABLE')
    const granted = lease(r, { answers: [grant('browser-generic-1@web-1')] })
    await granted.done
    assert.equal(granted.res.status, 200)
    const usage = lease(r, {
      requestId: 'x',
      answers: [failure(400, 'USAGE', 'ttlSec is over every cap')],
    })
    await usage.done
    assert.equal(usage.res.status, 400)
    // A forward that never connected, with nothing to wait on, is the proxy's 502.
    const cut = lease(r, { set: 'gpu', requestId: 'c', answers: [undefined] })
    await cut.done
    assert.equal(cut.res.status, 502)
    assert.equal(tried.length, 6)
    assert.deepEqual(
      [tried[0], tried[1], tried[2], tried[4], tried[5]],
      ['g.1', 'z.1', 'u.1', 'x.1', 'c.1'],
    )
    assert.match(tried[3]!, /^mason-wait-[0-9a-f-]{36}\.1$/)
    assert.equal(r.bp.waiters().length, 0)
  })

  it('a miss waits, and refreshes that free browsers grant the waiters in FIFO order, k forwards for k free browsers; each id advances only after a miss, and a grant marks its browser leased with no read', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    r.stub.answer = {
      generic: { pool: 'web', reason: 'Starting 1 web machine' },
    }
    const ids = ['a', 'b', 'c', 'd']
    const leases = ids.map((id, index) =>
      lease(r, {
        requestId: id,
        answers: [miss(), grant(`browser-generic-${(index % 2) + 1}@web-1`)],
      }),
    )
    for (const entry of leases) await entry.done
    assert.deepEqual(
      r.bp.waiters().map((waiter) => waiter.requestId),
      ids,
    )
    assert.equal(r.bp.waiters()[0]!.reason, 'Starting 1 web machine')
    assert.deepEqual(tried, ['a.1', 'b.1', 'c.1', 'd.1'])
    // Both browsers come free: two forwards, to a and b.
    setFakeAdminListing(r.home, webListing([]))
    await reread(r)
    await until(() => leases[1]!.res.status != null, 5000, 'b’s grant')
    assert.deepEqual(tried.slice(4), ['a.2', 'b.2'])
    assert.equal(leases[0]!.res.status, 200)
    assert.equal(leases[0]!.res.json().lease?.device, 'browser-generic-1@web-1')
    assert.equal(leases[2]!.res.status, undefined)
    // The grants marked both browsers leased, with no read.
    const reads = r.done['/v1/leases']
    const node = r.bp.view().nodes.get('fp-web-1')!
    assert.equal(node.free.generic, 0)
    assert.equal(node.leased.generic, 2)
    assert.equal(r.done['/v1/leases'], reads)
    // One comes free: c alone is tried.
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => leases[2]!.res.status != null, 5000, 'c’s grant')
    await sleep(20)
    assert.deepEqual(tried.slice(6), ['c.2'])
    assert.deepEqual(
      r.bp.waiters().map((waiter) => waiter.requestId),
      ['d'],
    )
  })

  it('joins a live wait under the same actor and id, replays its grant for 10 minutes, and drops a wait whose client left', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const first = lease(r, {
      requestId: 'j',
      answers: [miss(), grant('browser-generic-1@web-1')],
    })
    await first.done
    const second = lease(r, { requestId: 'j', answers: [miss()] })
    await second.done
    // Another actor's lease under the same id is its own.
    const other = lease(r, {
      requestId: 'j',
      actor: LEASE_ONLY,
      answers: [miss()],
    })
    await other.done
    assert.equal(r.bp.waiters().length, 2)
    assert.deepEqual(tried, ['j.1', 'j.1'])
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => second.res.status != null, 5000, 'the grant')
    assert.equal(first.res.status, 200)
    assert.equal(second.res.text, first.res.text)
    // The same actor and id again: the grant, replayed, with no try.
    const count = tried.length
    const replayed = lease(r, { requestId: 'j', answers: [miss()] })
    await replayed.done
    assert.equal(replayed.res.status, 200)
    assert.equal(replayed.res.headers['X-Maestro-Replayed'], 'true')
    assert.equal(replayed.res.text, first.res.text)
    assert.equal(tried.length, count)
    // After 10 minutes, the same id starts anew.
    r.clock.advance(REPLAY_MS + 1)
    const fresh = lease(r, {
      requestId: 'j',
      waitSec: 0,
      answers: [miss()],
    })
    await fresh.done
    assert.equal(fresh.res.status, 404)
    assert.equal(tried.at(-1), 'j.1')
    // The other actor's client leaves: its wait is dropped.
    other.res.leave()
    assert.equal(r.bp.waiters().length, 0)
    // A joined wait stays while one of its clients is left.
    const a = lease(r, { requestId: 'k', answers: [miss()] })
    await a.done
    const b = lease(r, { requestId: 'k', answers: [miss()] })
    await b.done
    a.res.leave()
    assert.equal(r.bp.waiters().length, 1)
    b.res.leave()
    assert.equal(r.bp.waiters().length, 0)
  })

  it('a client that leaves during the first try leaves no wait', async () => {
    const r = await rig()
    await r.refreshed(1)
    let release: (answer: TryAnswer) => void = () => {}
    const held = new Promise<TryAnswer>((resolve) => (release = resolve))
    const entry = lease(r, {
      requestId: 'l',
      answers: [async (): Promise<TryAnswer> => await held],
    })
    entry.res.leave()
    release(miss())
    await entry.done
    assert.equal(r.bp.waiters().length, 0)
    assert.equal(entry.res.status, undefined)
  })

  it('a join that arrives during the first try joins the wait it becomes', async () => {
    const r = await rig()
    await r.refreshed(1)
    let release: (answer: TryAnswer) => void = () => {}
    const held = new Promise<TryAnswer>((resolve) => (release = resolve))
    const first = lease(r, {
      requestId: 'h',
      answers: [async (): Promise<TryAnswer> => await held],
    })
    const second = lease(r, { requestId: 'h', answers: [miss()] })
    await second.done
    assert.equal(r.bp.waiters().length, 1)
    release(miss())
    await first.done
    assert.equal(r.bp.waiters().length, 1)
    assert.equal(r.bp.waiters()[0]!.responses.size, 2)
  })

  it('a wait whose client leaves during a try stays joinable until the try returns, and a retry under its id gets that try’s grant', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    let release: (answer: TryAnswer) => void = () => {}
    const held = new Promise<TryAnswer>((resolve) => (release = resolve))
    const first = lease(r, {
      requestId: 'g',
      answers: [miss(), async (): Promise<TryAnswer> => await held],
    })
    await first.done
    assert.deepEqual(tried, ['g.1'])
    // A browser comes free: the pass tries g.2, and the client leaves.
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 2, 5000, 'the try')
    first.res.leave()
    assert.equal(r.bp.waiters().length, 1, 'kept while its try runs')
    // The client's retry under the same id joins it, with no try of its own.
    const retry = lease(r, { requestId: 'g', answers: [miss()] })
    await retry.done
    assert.deepEqual(tried, ['g.1', 'g.2'])
    release(grant('browser-generic-1@web-1'))
    await until(() => retry.res.status != null, 5000, 'the grant')
    assert.equal(retry.res.status, 200)
    assert.equal(r.bp.waiters().length, 0)
    // A try that returns with nobody listening drops the wait.
    let again: (answer: TryAnswer) => void = () => {}
    const later = new Promise<TryAnswer>((resolve) => (again = resolve))
    const lone = lease(r, {
      requestId: 'm',
      answers: [miss(), async (): Promise<TryAnswer> => await later],
    })
    await lone.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.at(-1) === 'm.2', 5000, 'the try')
    lone.res.leave()
    again(miss())
    await until(() => r.bp.waiters().length === 0, 5000, 'dropped')
    // A retry after the drop starts at the dropped wait's next id, m.3.
    const back = lease(r, { requestId: 'm', waitSec: 0, answers: [miss()] })
    await back.done
    assert.equal(tried.at(-1), 'm.3')
    // Only once: the next lease under the id starts at .1.
    const fresh = lease(r, { requestId: 'm', waitSec: 0, answers: [miss()] })
    await fresh.done
    assert.equal(tried.at(-1), 'm.1')
  })

  it('a wait whose set no pool offers any more gets one more try and that try’s answer, as a new lease does', async () => {
    const r = await rig()
    await r.refreshed(1)
    const removed = lease(r, { requestId: 'p', answers: [miss()] })
    await removed.done
    const granted = lease(r, {
      requestId: 'q',
      answers: [miss(), grant('browser-generic-2@web-1')],
    })
    await granted.done
    assert.equal(r.bp.waiters().length, 2)
    assert.deepEqual(tried, ['p.1', 'q.1'])
    // The pool is removed: each waiter is tried once more, at once.
    r.stub.list = []
    r.bp.want()
    await until(() => r.bp.waiters().length === 0, 5000, 'both answered')
    assert.deepEqual(tried.slice(2).sort(), ['p.2', 'q.2'])
    assert.equal(removed.res.status, 404)
    assert.equal(JSON.parse(removed.res.text!).error.code, 'DEVICE_NOT_FOUND')
    assert.equal(granted.res.status, 200)
  })

  it('a wait or a lease that ends on an unknown outcome keeps its try, so a retry under its id resumes it', async () => {
    const r = await rig()
    await r.refreshed(1)
    // A resumed first try (m.2, after a dropped wait) that comes back
    // unknown and cannot wait keeps its try: the next retry resumes m.2
    // again, not m.1.
    const dropped = lease(r, { requestId: 'm', answers: [miss()] })
    await dropped.done
    dropped.res.leave()
    await until(() => r.bp.waiters().length === 0, 5000, 'dropped')
    const lost = lease(r, {
      requestId: 'm',
      waitSec: 0,
      answers: [unknownAt('h1')],
    })
    await lost.done
    assert.equal(lost.res.status, 503)
    const again = lease(r, { requestId: 'm', waitSec: 0, answers: [miss()] })
    await again.done
    assert.deepEqual(tried, ['m.1', 'm.2', 'm.2'])
    // The pool is removed while the waiter's try comes back unknown: that
    // answer goes back, and the keyed retry resumes k.2, which granted.
    tried = []
    const removed = lease(r, {
      requestId: 'k',
      answers: [miss(), unknownAt('h1')],
    })
    await removed.done
    r.stub.list = []
    r.bp.want()
    await until(() => r.bp.waiters().length === 0, 5000, 'the last try')
    assert.equal(removed.res.status, 503)
    assert.equal(removed.res.json().error?.code, 'PEER_UNAVAILABLE')
    const retry = lease(r, {
      requestId: 'k',
      answers: [grant('browser-generic-1@web-1')],
    })
    await retry.done
    assert.equal(retry.res.status, 200)
    assert.deepEqual(tried, ['k.1', 'k.2', 'k.2'])
  })

  it('a probe 404 found during a try that comes back unknown ends the wait only after one more try under its id, which may grant', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const reason = "The web pool's machines found no browser"
    const held = (): {
      answer: () => Promise<TryAnswer>
      release: (answer: TryAnswer) => void
    } => {
      let release: (answer: TryAnswer) => void = () => {}
      const promise = new Promise<TryAnswer>((resolve) => (release = resolve))
      return { answer: async () => await promise, release: (a) => release(a) }
    }
    // The extra try grants: the client gets the grant, not the 404.
    const first = held()
    const granted = lease(r, {
      requestId: 'g',
      answers: [miss(), first.answer, grant('browser-generic-1@web-1')],
    })
    await granted.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 2, 5000, 'the try')
    r.stub.ruled['web/generic'] = reason
    r.bp.want()
    first.release(unknownAt('h1'))
    await until(() => granted.res.status != null, 5000, 'the grant')
    assert.equal(granted.res.status, 200)
    assert.deepEqual(tried, ['g.1', 'g.2', 'g.2'])
    // The extra try is unknown again: the 404 goes back, and a retry
    // under the id resumes u.2.
    delete r.stub.ruled['web/generic']
    tried = []
    const second = held()
    const ruled = lease(r, {
      requestId: 'u',
      answers: [miss(), second.answer, unknownAt('h1')],
    })
    await ruled.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 2, 5000, 'the try')
    r.stub.ruled['web/generic'] = reason
    r.bp.want()
    second.release(unknownAt('h1'))
    await until(() => ruled.res.status != null, 5000, 'the 404')
    assert.equal(ruled.res.status, 404)
    assert.equal(ruled.res.json().error?.message, reason)
    const retry = lease(r, {
      requestId: 'u',
      answers: [grant('browser-generic-1@web-1')],
    })
    await retry.done
    assert.equal(retry.res.status, 200)
    assert.deepEqual(tried, ['u.1', 'u.2', 'u.2', 'u.2'])
    // A waiter whose last try was unknown, and none in flight, when the
    // probe lands gets the same one more try.
    delete r.stub.ruled['web/generic']
    tried = []
    const idle = lease(r, {
      requestId: 'w',
      answers: [unknownAt('h1'), grant('browser-generic-1@web-1')],
    })
    await idle.done
    assert.equal(r.bp.waiters().length, 1)
    r.stub.ruled['web/generic'] = reason
    r.bp.want()
    await until(() => idle.res.status != null, 5000, 'the grant')
    assert.equal(idle.res.status, 200)
    assert.deepEqual(tried, ['w.1', 'w.1'])
  })

  it('the last tries of a set no pool offers any more go one at a time, in arrival order', async () => {
    const r = await rig()
    await r.refreshed(1)
    let inFlight = 0
    let most = 0
    const slow = async (): Promise<TryAnswer> => {
      inFlight++
      most = Math.max(most, inFlight)
      await sleep(20)
      inFlight--
      return miss()
    }
    const entries = []
    for (const id of ['s1', 's2', 's3', 's4']) {
      const entry = lease(r, { requestId: id, answers: [miss(), slow] })
      await entry.done
      entries.push(entry)
    }
    r.stub.list = []
    r.bp.want()
    r.bp.want()
    await until(() => r.bp.waiters().length === 0, 5000, 'all answered')
    assert.equal(most, 1)
    assert.deepEqual(tried.slice(4), ['s1.2', 's2.2', 's3.2', 's4.2'])
    for (const entry of entries) assert.equal(entry.res.status, 404)
  })

  it('a probe or an actor check that ends a wait while its try is in flight waits for that try, and a grant it returns goes to the client', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const held = (): {
      answer: () => Promise<TryAnswer>
      release: (answer: TryAnswer) => void
    } => {
      let release: (answer: TryAnswer) => void = () => {}
      const promise = new Promise<TryAnswer>((resolve) => (release = resolve))
      return { answer: async () => await promise, release: (a) => release(a) }
    }
    const reason = "The web pool's machines found no browser"
    // The probe rules out the pool while the try runs, which grants.
    const first = held()
    const granted = lease(r, {
      requestId: 'v',
      answers: [miss(), first.answer],
    })
    await granted.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 2, 5000, 'the try')
    r.stub.ruled['web/generic'] = reason
    r.bp.want()
    assert.equal(granted.res.status, undefined, 'kept while its try runs')
    first.release(grant('browser-generic-1@web-1'))
    await until(() => granted.res.status != null, 5000, 'the grant')
    assert.equal(granted.res.status, 200)
    assert.equal(r.bp.waiters().length, 0)
    // A try that misses then ends with the probe's 404.
    delete r.stub.ruled['web/generic']
    const second = held()
    const ruled = lease(r, { requestId: 'u', answers: [miss(), second.answer] })
    await ruled.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 4, 5000, 'the try')
    r.stub.ruled['web/generic'] = reason
    r.bp.want()
    assert.equal(ruled.res.status, undefined)
    second.release(miss())
    await until(() => ruled.res.status != null, 5000, 'the 404')
    assert.equal(ruled.res.status, 404)
    assert.equal(ruled.res.json().error?.message, reason)
    // The actor loses leasing while the try runs, which grants.
    delete r.stub.ruled['web/generic']
    let revoked = false
    ;(r.bp as unknown as { options: BrowserPoolsOptions }).options.actorNow = (
      actor,
    ): Actor | undefined => (revoked ? undefined : (actor as Actor))
    const third = held()
    const late = lease(r, { requestId: 'x', answers: [miss(), third.answer] })
    await late.done
    // The view still shows browser 1 free (the last try missed).
    r.bp.requestPass()
    await until(() => tried.length === 6, 5000, 'the try')
    revoked = true
    r.bp.want()
    assert.equal(late.res.status, undefined)
    third.release(grant('browser-generic-1@web-1'))
    await until(() => late.res.status != null, 5000, 'the grant')
    assert.equal(late.res.status, 200)
    // One whose try misses ends 403 once it returns.
    revoked = false
    const fourth = held()
    const refused = lease(r, {
      requestId: 'y',
      answers: [miss(), fourth.answer],
    })
    await refused.done
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => tried.length === 8, 5000, 'the try')
    revoked = true
    r.bp.want()
    assert.equal(refused.res.status, undefined)
    fourth.release(miss())
    await until(() => refused.res.status != null, 5000, 'the 403')
    assert.equal(refused.res.status, 403)
    assert.equal(r.bp.waiters().length, 0)
  })

  it('reads a waiting lease’s actor again before each try and on each demand count: its current permissions go with the try, and one that may no longer lease ends 403', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const permissions: Record<string, string[] | null> = {}
    const reads: string[] = []
    ;(r.bp as unknown as { options: BrowserPoolsOptions }).options.actorNow = (
      actor,
    ): Actor | undefined => {
      reads.push(actor.label)
      const now = permissions[actor.label]
      if (now === null) return undefined
      return now == null ? actor : { ...actor, permissions: now as never }
    }
    const kept = lease(r, {
      requestId: 'a1',
      answers: [miss(), grant('browser-generic-1@web-1')],
    })
    await kept.done
    const ended = lease(r, {
      requestId: 'a2',
      actor: LEASE_ONLY,
      answers: [miss()],
    })
    await ended.done
    assert.equal(r.bp.waiters().length, 2)
    assert.equal(r.bp.waiters()[0]!.paid, true)
    // The admin's key is cut to leasing alone: no paid machine for it now.
    permissions['account:1'] = ['testDevices.lease', 'testDevices.read']
    reads.length = 0
    r.bp.want()
    assert.deepEqual(reads.sort(), ['account:1', 'key:2'], 'one read each')
    assert.equal(r.bp.waiters()[0]!.paid, false)
    // The other key is revoked: its wait ends 403 at the next count.
    permissions['key:2'] = null
    r.bp.want()
    assert.equal(ended.res.status, 403)
    assert.equal(ended.res.json().error?.code, 'FORBIDDEN')
    assert.equal(r.bp.waiters().length, 1)
    // A free browser: the try goes as the admin's actor as it is now.
    setFakeAdminListing(r.home, webListing([2]))
    await reread(r)
    await until(() => kept.res.status != null, 5000, 'the grant')
    assert.equal(kept.res.status, 200)
    assert.deepEqual(triedAs.at(-1)?.permissions, [
      'testDevices.lease',
      'testDevices.read',
    ])
    // One that loses leasing before a try ends 403 with no try.
    const late = lease(r, { requestId: 'a3', answers: [miss()] })
    await late.done
    const count = tried.length
    permissions['account:1'] = ['testDevices.read']
    setFakeAdminListing(r.home, webListing([]))
    await reread(r)
    await until(() => late.res.status != null, 5000, 'the refusal')
    assert.equal(late.res.status, 403)
    assert.equal(tried.length, count)
  })

  it('at its deadline a wait answers 503 BUSY with its last reason and details; 50 waiters with no free browser make no forward on a tick', async () => {
    const r = await rig({ start: false, pools: [WEB, HEVC_WEB] })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const reasons: Array<[BrowserSet, string, string]> = [
      ['generic', 'web', 'Waiting for a web machine to start'],
      ['gpu', 'hevc-web', 'The hevc-web pool is at its 2-machine limit'],
      [
        'hevc',
        'hevc-web',
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      ],
    ]
    r.stub.answer = Object.fromEntries(
      reasons.map(([set, pool, reason]) => [set, { pool, reason }]),
    )
    const waits = []
    for (const [set] of reasons) {
      const entry = lease(r, {
        set,
        requestId: `t-${set}`,
        waitSec: 60,
        answers: [miss()],
      })
      await entry.done
      waits.push(entry)
    }
    for (let index = 0; index < 47; index++) {
      const entry = lease(r, {
        requestId: `many-${index}`,
        actor: { role: 'admin', label: `key:${index}` },
        waitSec: 600,
        answers: [miss()],
      })
      await entry.done
    }
    assert.equal(r.bp.waiters().length, 50)
    const before = tried.length
    r.clock.advance(WAITING_REFRESH_MS)
    await sleep(50)
    assert.equal(tried.length, before, 'no forward on a tick')
    r.clock.advance(60_000 - WAITING_REFRESH_MS)
    for (const [index, entry] of waits.entries()) {
      const [set, pool, reason] = reasons[index]!
      assert.equal(entry.res.status, 503)
      assert.equal(entry.res.headers['x-maestro-error-code'], 'BUSY')
      assert.deepEqual(entry.res.json().error, {
        code: 'BUSY',
        message: reason,
        details: { pool, set, waitedSec: 60 },
      })
    }
    assert.equal(r.bp.waiters().length, 47)
  })

  it('an unknown outcome waits and keeps its id; it is tried on each tick with no free browser while a missed one is not, and at the deadline once more: a grant answers, a second unknown is BUSY naming the hub', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, webListing([1, 2]))
    r.engine.start()
    await r.refreshed(1)
    const missed = lease(r, { requestId: 'm', answers: [miss()] })
    await missed.done
    const lost = lease(r, {
      requestId: 'u',
      waitSec: 10,
      answers: [unknownAt('web-1')],
    })
    await lost.done
    let late = false
    const found = lease(r, {
      requestId: 'v',
      waitSec: 10,
      answers: [
        unknownAt('web-1'),
        async (): Promise<TryAnswer> =>
          late ? grant('browser-generic-2@web-1') : unknownAt('web-1'),
      ],
    })
    await found.done
    assert.deepEqual(tried, ['m.1', 'u.1', 'v.1'])
    r.clock.advance(WAITING_REFRESH_MS)
    await until(() => tried.length === 5, 5000, 'the tick’s tries')
    assert.deepEqual(tried.slice(3).sort(), ['u.1', 'v.1'])
    late = true
    r.clock.advance(10_000 - WAITING_REFRESH_MS)
    await until(
      () => lost.res.status != null && found.res.status != null,
      5000,
      'the deadlines',
    )
    assert(tried.slice(5).every((id) => id === 'u.1' || id === 'v.1'))
    assert(!tried.includes('m.2'))
    assert.equal(found.res.status, 200)
    assert.equal(lost.res.status, 503)
    assert.deepEqual(lost.res.json().error, {
      code: 'BUSY',
      message: "The lease's outcome at hub web-1 is unknown",
      details: { set: 'generic', waitedSec: 10, hub: 'web-1' },
    })
    assert.equal(missed.res.status, undefined)
  })

  it('a deadline that passes during a try is met after it', async () => {
    const r = await rig()
    await r.refreshed(1)
    // A stale view: a tick tries the head waiter.
    r.clock.advance(STALE_VIEW_MS + 1)
    let release: (answer: TryAnswer) => void = () => {}
    const held = new Promise<TryAnswer>((resolve) => (release = resolve))
    const entry = lease(r, {
      requestId: 'd',
      waitSec: 6,
      answers: [miss(), async (): Promise<TryAnswer> => await held],
    })
    await entry.done
    r.clock.advance(WAITING_REFRESH_MS)
    await until(() => tried.length === 2, 5000, 'the held try')
    r.clock.advance(2000)
    assert.equal(entry.res.status, undefined)
    release(unknownAt('web-2'))
    await until(() => entry.res.status != null, 5000, 'the deadline')
    assert.deepEqual(tried, ['d.1', 'd.2', 'd.2'])
    assert.equal(
      entry.res.json().error?.message,
      "The lease's outcome at hub web-2 is unknown",
    )
  })

  it('every matching pool ruled out by its probe is 404 with its reason, at once or when the probe lands; one left open keeps the wait', async () => {
    const r = await rig({ pools: [WEB, GPU_WEB] })
    await r.refreshed(1)
    const reason =
      "The gpu-web pool's machines offer no browsers: its GPU browsers need GPU, which its machines lack"
    r.stub.ruled['gpu-web/gpu'] = reason
    const now = lease(r, { set: 'gpu', requestId: 'n', answers: [miss()] })
    await now.done
    assert.equal(now.res.status, 404)
    assert.deepEqual(now.res.json().error, {
      code: 'DEVICE_NOT_FOUND',
      message: reason,
      details: { pool: 'gpu-web', set: 'gpu' },
    })
    // A generic wait on both pools; the first probe rules out one, then both.
    const early = lease(r, { requestId: 'e', answers: [miss()] })
    await early.done
    r.stub.ruled['gpu-web/generic'] = 'gpu-web offers no generic'
    r.bp.want()
    assert.equal(early.res.status, undefined)
    r.stub.ruled['web/generic'] = "The web pool's machines found no browser"
    r.bp.want()
    assert.equal(early.res.status, 404)
    assert.equal(
      early.res.json().error?.message,
      "The web pool's machines found no browser",
    )
    assert.equal(r.bp.waiters().length, 0)
    // A record that cannot be read is logged, and nothing fails.
    const kept = lease(r, { requestId: 'k', answers: [miss()] })
    delete r.stub.ruled['web/generic']
    await kept.done
    r.stub.throwOn = 'ruled'
    r.bp.want()
    assert(
      r.lines.includes(
        'Browser pools: the probe check failed: the records are gone',
      ),
    )
    assert.equal(r.bp.waiters().length, 1)
  })

  it('starting a paid machine needs testDevices.cloud: 403 on paid pools alone, a wait with it, on a VM-host pool, or on a running paid machine', async () => {
    const r = await rig({ pools: [DO_WEB] })
    await r.refreshed(1)
    const refused = lease(r, {
      requestId: 'p',
      actor: LEASE_ONLY,
      answers: [miss()],
    })
    await refused.done
    assert.equal(refused.res.status, 403)
    assert.deepEqual(refused.res.json().error, {
      code: 'FORBIDDEN',
      message:
        'Starting a do-web machine needs the testDevices.cloud permission',
      details: { pool: 'do-web', set: 'generic' },
    })
    const admin = lease(r, { requestId: 'q', answers: [miss()] })
    await admin.done
    assert.equal(r.bp.waiters().length, 1)
    assert.equal(r.bp.waiters()[0]!.paid, true)
    // A running do-web machine offers generic, all leased: a wait.
    r.stub.live = [{ fingerprint: 'fp-web-1', pool: 'do-web' }]
    setFakeAdminListing(r.home, webListing([1, 2]))
    await reread(r)
    const running = lease(r, {
      requestId: 'r',
      actor: LEASE_ONLY,
      answers: [miss()],
    })
    await running.done
    assert.equal(r.bp.waiters().length, 2)
    assert.equal(r.bp.waiters()[1]!.paid, false)
    // A VM-host pool matching too: a wait.
    r.stub.list = [DO_WEB, WEB]
    r.stub.live = []
    await reread(r)
    const vmHost = lease(r, {
      requestId: 's',
      actor: LEASE_ONLY,
      answers: [miss()],
    })
    await vmHost.done
    assert.equal(r.bp.waiters().length, 3)
  })

  it('reads the actor’s own wait: its set, reason, pool, time waited and deadline; none for another actor or id', async () => {
    const r = await rig()
    await r.refreshed(1)
    r.stub.answer = {
      generic: { pool: 'web', reason: 'Waiting for a web machine to start' },
    }
    const entry = lease(r, { requestId: 'w', waitSec: 600, answers: [miss()] })
    await entry.done
    r.clock.advance(3_500)
    assert.deepEqual(r.bp.hook().wait(ADMIN as never, 'w'), {
      set: 'generic',
      reason: 'Waiting for a web machine to start',
      pool: 'web',
      waitedSec: 3,
      deadline: new Date(1_000_000 + 600_000).toISOString(),
    })
    assert.equal(r.bp.hook().wait(LEASE_ONLY as never, 'w'), undefined)
    assert.equal(r.bp.hook().wait(ADMIN as never, 'x'), undefined)
    // Before the pools answer, it waits for a free browser of its set.
    r.stub.answer = {}
    const gpu = lease(r, {
      set: 'gpu',
      requestId: 'g',
      answers: [miss()],
    })
    await gpu.done
    assert.equal(gpu.res.status, 404)
    r.stub.list = [WEB, GPU_WEB]
    const gpuWait = lease(r, { set: 'gpu', requestId: 'g2', answers: [miss()] })
    await gpuWait.done
    assert.equal(
      r.bp.hook().wait(ADMIN as never, 'g2')?.reason,
      'Waiting for a free GPU browser',
    )
  })

  it('with a stale or unreadable view a tick tries each set’s head waiter once; a pass asked for during a pass runs once after it, never beside it', async () => {
    const r = await rig({ pools: [WEB, GPU_WEB] })
    await r.refreshed(1)
    for (const [set, id] of [
      ['generic', 'g1'],
      ['generic', 'g2'],
      ['gpu', 'p1'],
      ['gpu', 'p2'],
    ] as const) {
      const entry = lease(r, { set, requestId: id, answers: [miss()] })
      await entry.done
    }
    setFakeAdminListingBody(r.home, '<html>')
    await reread(r)
    assert(r.bp.view().unreadable)
    tried = []
    r.clock.advance(WAITING_REFRESH_MS)
    await until(() => tried.length === 2, 5000, 'the head tries')
    await sleep(50)
    assert.deepEqual(tried, ['p1.2', 'g1.2'])
    // A held try: passes asked for meanwhile fold into one after it.
    tried = []
    let inFlight = 0
    let most = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    for (const waiter of r.bp.waiters())
      waiter.forward = async (_body, requestId): Promise<TryAnswer> => {
        tried.push(requestId)
        inFlight++
        most = Math.max(most, inFlight)
        await gate
        inFlight--
        return miss()
      }
    r.bp.requestPass(true)
    r.bp.requestPass(true)
    r.bp.requestPass(false)
    r.bp.requestPass(true)
    assert.equal(tried.length, 1)
    release()
    await until(() => tried.length === 4, 5000, 'the pass after')
    await sleep(50)
    assert.equal(tried.length, 4)
    assert.equal(most, 1)
  })

  it('past 20 waits of one actor, or 200 in all, a lease is 503 BUSY', async () => {
    const r = await rig()
    await r.refreshed(1)
    for (let index = 0; index < 20; index++)
      await lease(r, { requestId: `a${index}`, answers: [miss()] }).done
    const over = lease(r, { requestId: 'a20', answers: [miss()] })
    await over.done
    assert.equal(over.res.status, 503)
    assert.deepEqual(over.res.json().error, {
      code: 'BUSY',
      message: 'Too many browser leases are waiting (20); try again later',
      details: { set: 'generic' },
    })
    // An unknown first try past the cap goes back as is, so the client's
    // retry under its id resumes the try a hub may have granted.
    const unknown = lease(r, {
      requestId: 'a21',
      answers: [unknownAt('web-2')],
    })
    await unknown.done
    assert.equal(unknown.res.status, 503)
    assert.equal(unknown.res.json().error?.code, 'PEER_UNAVAILABLE')
    const cut = lease(r, { requestId: 'a22', answers: [undefined] })
    await cut.done
    assert.equal(cut.res.status, 502)
    assert.equal(r.bp.waiters().length, 20)
    for (let index = 0; index < 180; index++)
      await lease(r, {
        requestId: `b${index}`,
        actor: { role: 'admin', label: `key:${index % 10}` },
        answers: [miss()],
      }).done
    assert.equal(r.bp.waiters().length, 200)
    const full = lease(r, {
      requestId: 'c',
      actor: { role: 'admin', label: 'key:new' },
      answers: [miss()],
    })
    await full.done
    assert.equal(full.res.status, 503)
    assert.equal(
      full.res.json().error?.message,
      'Too many browser leases are waiting (200); try again later',
    )
    const fullUnknown = lease(r, {
      requestId: 'c2',
      actor: { role: 'admin', label: 'key:new' },
      answers: [unknownAt('web-1')],
    })
    await fullUnknown.done
    assert.equal(fullUnknown.res.json().error?.code, 'PEER_UNAVAILABLE')
  })

  it('stop() answers every open wait 503 BUSY, and a lease after it, with no forward', async () => {
    const r = await rig()
    await r.refreshed(1)
    const a = lease(r, { requestId: 'a', answers: [miss()] })
    await a.done
    const b = lease(r, { set: 'generic', requestId: 'b', answers: [miss()] })
    await b.done
    const count = tried.length
    r.bp.stop()
    for (const entry of [a, b]) {
      assert.equal(entry.res.status, 503)
      assert.deepEqual(entry.res.json().error, {
        code: 'BUSY',
        message: 'The master is shutting down',
        details: { set: 'generic' },
      })
    }
    const after = lease(r, { requestId: 'c', answers: [miss()] })
    await after.done
    assert.equal(after.res.status, 503)
    r.clock.advance(60_000)
    assert.equal(tried.length, count)
  })
})

describe('Browser pools: busy, drain and end of life', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const r of rigs) await r.close()
    rigs = []
  })
  const HOUR = 3_600_000
  /** The master's time in a rig. */
  const nowOf = (r: Rig): number => 1_000_000 + r.clock.now()

  it('holds a node with a leased browser or a reservation entry, and not a free one, a build node, or any on a master with no engine', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-1@web-2'),
      ],
      leases: [
        {
          id: 'r1',
          device: 'browser-generic-1@web-1',
          state: 'reserved',
          startsAt: '2099-01-01T00:00:00Z',
        },
      ],
    })
    r.engine.start()
    await r.refreshed(1)
    assert.equal(r.bp.holds('fp-web-1'), true)
    assert.equal(r.bp.holds('fp-web-2'), false)
    // A build machine's node is no pool machine's.
    assert.equal(r.bp.holds('fp-build'), false)
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-1@web-2'),
      ],
      leases: [
        { id: 'l1', device: 'browser-generic-1@web-2', state: 'active' },
      ],
    })
    await reread(r)
    assert.equal(r.bp.holds('fp-web-1'), false)
    assert.equal(r.bp.holds('fp-web-2'), true)
    // With no engine nothing is read, and an unknown holds nothing.
    const lone = await rig({ attach: false, start: false })
    assert.equal(lone.bp.holds('fp-web-1'), false)
  })

  it('holds a pool machine while the view is unread, unreadable or stale, and a node either read names unreachable, with no read beyond the refresh’s two', async () => {
    const r = await rig({ start: false })
    // Attached, never read: an unknown.
    assert.equal(r.bp.holds('fp-web-1'), true)
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-1@web-2'),
      ],
      leases: [],
    })
    setFakeAdminUnreachable(r.home, { devices: ['web-2'] })
    r.engine.start()
    await r.refreshed(1)
    assert.equal(r.bp.holds('fp-web-1'), false)
    assert.equal(r.bp.holds('fp-web-2'), true)
    setFakeAdminUnreachable(r.home, { leases: ['web-1'] })
    await reread(r)
    assert.equal(r.bp.holds('fp-web-1'), true)
    assert.equal(r.bp.holds('fp-web-2'), false)
    const reads = fakeAdminRequests(r.home).length
    for (let i = 0; i < 5; i++) r.bp.holds('fp-web-1')
    await sleep(50)
    assert.equal(fakeAdminRequests(r.home).length, reads)
    assert.equal(r.done['/v1/devices'], 2)
    assert.equal(r.done['/v1/leases'], 2)
    setFakeAdminUnreachable(r.home, undefined)
    await reread(r)
    assert.equal(r.bp.holds('fp-web-1'), false)
    // Older than 2 minutes: stale.
    r.clock.advance(STALE_VIEW_MS + 1)
    assert.equal(r.bp.holds('fp-web-1'), true)
    await reread(r)
    assert.equal(r.bp.holds('fp-web-1'), false)
    // A read that fails: unreadable.
    setFakeAdminListingBody(r.home, 'not json')
    await reread(r)
    assert.equal(r.bp.view().unreadable, true)
    assert.equal(r.bp.holds('fp-web-1'), true)
  })

  it('stops counting an unknown once a node’s link has been closed longer than its pool’s ttlMinutes, and counts it again once a link is found', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, { devices: [], leases: [] })
    setFakeAdminUnreachable(r.home, { devices: ['web-2'] })
    r.engine.start()
    await r.refreshed(1)
    r.stub.links.delete('fp-web-2')
    // Its link is found closed at the next refresh.
    await reread(r)
    assert.equal(r.bp.holds('fp-web-2'), true)
    // WEB's ttlMinutes is 10: still held at 10 minutes, though stale.
    r.clock.advance(10 * 60_000)
    assert.equal(r.bp.holds('fp-web-2'), true)
    r.clock.advance(1)
    assert.equal(r.bp.holds('fp-web-2'), false)
    // A leased browser still holds it.
    // Its link back: the unknown counts again.
    r.stub.links.add('fp-web-2')
    assert.equal(r.bp.holds('fp-web-2'), true)
    // A machine that is gone is forgotten at the next refresh.
    r.stub.links.delete('fp-web-2')
    r.stub.live = r.stub.live.filter((m) => m.fingerprint !== 'fp-web-2')
    await reread(r)
    r.stub.live.push({ fingerprint: 'fp-web-2', pool: 'web' })
    assert.equal(r.bp.holds('fp-web-2'), true)
  })

  it('drains: the push applies, the leases are read fresh only after the config cache’s 2 s, and with none its browsers are withdrawn', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-1')],
      leases: [
        // Another machine's lease does not hold this one.
        { id: 'l9', device: 'browser-generic-1@web-2', state: 'active' },
      ],
    })
    r.engine.start()
    await r.refreshed(1)
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, {
      ...ALL_ZERO,
      generic: 2,
    })
    const before = r.reads('/v1/leases').length
    const drained = r.bp.drain('fp-web-1')
    await sleep(50)
    assert.deepEqual(r.stub.drainPushes, ['fp-web-1'])
    // Draining: its push offers nothing.
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, ALL_ZERO)
    r.clock.advance(DRAIN_SETTLE_MS - 1)
    await sleep(50)
    assert.equal(r.reads('/v1/leases').length, before)
    r.clock.advance(1)
    assert.equal(await drained, 'withdrawn')
    const read = r.reads('/v1/leases').slice(before)
    assert.equal(read.length, 1)
    assert.equal(read[0]!.cacheControl, 'no-cache')
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, ALL_ZERO)
    assert.deepEqual(r.stub.pushes, [])
  })

  it('drains that settle together share one fresh leases read, each counting its own hub; one asking during a read waits for the next', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-1@web-2'),
      ],
      leases: [
        { id: 'l2', device: 'browser-generic-1@web-2', state: 'active' },
      ],
    })
    r.engine.start()
    await r.refreshed(1)
    const before = r.reads('/v1/leases').length
    const one = r.bp.drain('fp-web-1')
    const two = r.bp.drain('fp-web-2')
    await sleep(50)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.deepEqual(await Promise.all([one, two]), ['withdrawn', 'leased'])
    const read = r.reads('/v1/leases').slice(before)
    assert.equal(read.length, 1)
    assert.equal(read[0]!.cacheControl, 'no-cache')
    // A drain that asks while a read is under way gets a read of its own,
    // started after that one answered (no refresh reads beside them).
    r.bp.requestRefresh = (): void => undefined
    const engineAdmin = r.counted.admin
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const fresh: string[] = []
    r.counted.admin = async (
      method,
      requestPath,
      options,
    ): Promise<{ status: number; body: string }> => {
      const noCache = options?.headers?.['Cache-Control'] === 'no-cache'
      if (requestPath === '/v1/leases' && noCache) {
        fresh.push(fresh.length === 0 ? 'held' : 'next')
        if (fresh.length === 1) await held
      }
      return await engineAdmin(method, requestPath, options)
    }
    const early = r.bp.drain('fp-web-1')
    await sleep(50)
    r.clock.advance(DRAIN_SETTLE_MS)
    await until(() => fresh.length === 1, 5000, 'the first read')
    const late = r.bp.drain('fp-web-1')
    await sleep(50)
    r.clock.advance(DRAIN_SETTLE_MS)
    await sleep(50)
    assert.deepEqual(fresh, ['held'], 'not beside the read under way')
    release()
    assert.equal(await early, 'withdrawn')
    assert.equal(await late, 'withdrawn')
    assert.deepEqual(fresh, ['held', 'next'])
    r.counted.admin = engineAdmin
  })

  it('cancels a drain when a lease is granted inside the config cache’s window, and pushes the counts back', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [browser('browser-generic-1@web-1')],
      leases: [],
    })
    r.engine.start()
    await r.refreshed(1)
    // The engine still grants on its cached counts for up to a second
    // after the drain's push applies.
    r.stub.onApplied = (): void =>
      setFakeAdminListing(r.home, {
        devices: [browser('browser-generic-1@web-1')],
        leases: [
          { id: 'l1', device: 'browser-generic-1@web-1', state: 'active' },
        ],
      })
    const drained = r.bp.drain('fp-web-1')
    await sleep(50)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'leased')
    assert.deepEqual(r.stub.pushes, ['fp-web-1'])
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, {
      ...ALL_ZERO,
      generic: 2,
    })
  })

  it('answers noLink at once with no push, unapplied for a push that did not apply or threw, and unread for a read that cannot vouch', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, { devices: [], leases: [] })
    // No link: no engine there holds a lease, and it stays draining.
    r.stub.links.delete('fp-web-1')
    assert.equal(await r.bp.drain('fp-web-1'), 'noLink')
    assert.deepEqual(r.stub.drainPushes, [])
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, ALL_ZERO)
    r.stub.links.add('fp-web-1')
    // A push not applied, or one that threw: unmarked and pushed back.
    for (const applied of [false, 'throw'] as const) {
      r.stub.applied = applied
      assert.equal(await r.bp.drain('fp-web-1'), 'unapplied')
      assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, {
        ...ALL_ZERO,
        generic: 2,
      })
    }
    assert.deepEqual(r.stub.pushes, ['fp-web-1', 'fp-web-1'])
    r.stub.applied = true
    // The engine not running: its leases cannot be read.
    let drained = r.bp.drain('fp-web-1')
    await sleep(20)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'unread')
    r.engine.start()
    await until(() => r.engine.status().state === 'running')
    // Its hub unreachable on the leases read.
    setFakeAdminUnreachable(r.home, { leases: ['web-1'] })
    drained = r.bp.drain('fp-web-1')
    await sleep(20)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'unread')
    // A read that fails.
    setFakeAdminUnreachable(r.home, undefined)
    setFakeAdminListing(r.home, undefined)
    setFakeAdminListingBody(r.home, undefined)
    const engineAdmin = r.counted.admin
    r.counted.admin = async (): Promise<{ status: number; body: string }> =>
      await Promise.resolve({ status: 500, body: '{}' })
    drained = r.bp.drain('fp-web-1')
    await sleep(20)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'unread')
    r.counted.admin = engineAdmin
    // A node with no mesh name.
    r.stub.owner['fp-other'] = 'web'
    r.stub.links.add('fp-other')
    drained = r.bp.drain('fp-other')
    await sleep(20)
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'unread')
    // Stopped: nothing drains.
    r.bp.stop()
    assert.equal(await r.bp.drain('fp-web-1'), 'unapplied')
  })

  it('drains on a master with no engine as having no lease, and stops a drain the master stops during', async () => {
    const lone = await rig({ attach: false, start: false })
    const drained = lone.bp.drain('fp-web-1')
    await sleep(20)
    lone.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await drained, 'withdrawn')
    const r = await rig({ start: false })
    const stopped = r.bp.drain('fp-web-1')
    await sleep(20)
    r.bp.stop()
    r.clock.advance(DRAIN_SETTLE_MS)
    assert.equal(await stopped, 'unapplied')
  })

  it('answers each pool machine’s counts, its lease cap max(60, remaining − 480) and a 60 s reservation lead; none within 10 minutes of its end or once its pool is gone', async () => {
    const r = await rig({ attach: false, start: false })
    assert.equal(r.bp.poolBrowsers('fp-build'), undefined)
    // No end known (its pool is gone, say): no cap, the lead still.
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1'), {
      pool: 'web',
      counts: { ...ALL_ZERO, generic: 2 },
      reservationLeadSeconds: 60,
    })
    r.stub.ends['fp-web-1'] = nowOf(r) + 3 * HOUR + 500
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1'), {
      pool: 'web',
      counts: { ...ALL_ZERO, generic: 2 },
      leaseMaxSeconds: 3 * 3600 - 480,
      reservationLeadSeconds: 60,
    })
    // At the 10-minute mark it still offers; inside it, nothing.
    r.stub.ends['fp-web-1'] = nowOf(r) + END_OF_LIFE_MS
    assert.equal(r.bp.poolBrowsers('fp-web-1')!.counts.generic, 2)
    assert.equal(r.bp.poolBrowsers('fp-web-1')!.leaseMaxSeconds, 120)
    r.stub.ends['fp-web-1'] = nowOf(r) + END_OF_LIFE_MS - 1
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, ALL_ZERO)
    assert.equal(r.bp.poolBrowsers('fp-web-1')!.leaseMaxSeconds, 119)
    // The floor, under 9 minutes, and past the end.
    r.stub.ends['fp-web-1'] = nowOf(r) + 5 * 60_000
    assert.equal(r.bp.poolBrowsers('fp-web-1')!.leaseMaxSeconds, 60)
    r.stub.ends['fp-web-1'] = nowOf(r) - 1
    assert.equal(r.bp.poolBrowsers('fp-web-1')!.leaseMaxSeconds, 60)
    // Its pool gone: nothing offered.
    r.stub.list = []
    assert.deepEqual(r.bp.poolBrowsers('fp-web-1')!.counts, ALL_ZERO)
  })

  it('re-pushes at the first 60 s tick 4 minutes after the last push and as it crosses the 10-minute mark, so a reservation placed until the next push applies ends by the machine’s end', async () => {
    const r = await rig({ ready: ['fp-web-1'], start: false })
    // The machine's end, 2 hours and 30 s from the timers' start: its
    // 10-minute mark falls between two 5-minute re-pushes.
    const end = nowOf(r) + 2 * HOUR + 30_000
    r.stub.ends['fp-web-1'] = end
    const built: Array<{ at: number; cap: number; offered: number }> = []
    const build = (): void => {
      const pushed = r.bp.poolBrowsers('fp-web-1', true)!
      built.push({
        at: nowOf(r),
        cap: pushed.leaseMaxSeconds!,
        offered: pushed.counts.generic,
      })
    }
    // NodeDevices builds each push after its 200 ms debounce.
    r.stub.onPush = (): unknown => r.clock.setTimeout(build, 200)
    // The push at its pairing, 1 s in: the first tick is 59 s after it.
    r.clock.advance(1000)
    build()
    r.clock.advance(2 * HOUR + 60_000)
    const at = built.map((push) => push.at - built[0]!.at)
    // The first re-push is at the first tick 4 minutes or more after the
    // push: 299 s after it, plus the debounce.
    assert.equal(at[1], 299_200)
    for (let k = 1; k < built.length; k++) {
      const gap = built[k]!.at - built[k - 1]!.at
      assert(gap <= 300_200, `push ${k} came ${gap} ms after the last`)
    }
    // The 10-minute mark: a tick pushes the counts to 0 though the last
    // push was under 4 minutes before it.
    const crossing = built.findIndex((push) => push.offered === 0)
    assert(crossing > 0)
    assert(built[crossing]!.at - built[crossing - 1]!.at < 240_000)
    assert(end - built[crossing]!.at < END_OF_LIFE_MS)
    assert(end - built[crossing]!.at >= END_OF_LIFE_MS - LIFE_TICK_MS - 200)
    for (const push of built)
      assert.equal(
        push.cap,
        Math.max(60, Math.floor((end - push.at) / 1000) - 480),
      )
    // A reservation placed under a cap, at any instant until the next
    // push applies (2 minutes after it is built), starts within the 60 s
    // lead and ends by the machine's end, while browsers are offered.
    for (let k = 0; k + 1 < built.length; k++) {
      if (built[k]!.offered === 0) continue
      for (let t = built[k]!.at; t <= built[k + 1]!.at + 120_000; t += 1000)
        assert(
          t + 60_000 + built[k]!.cap * 1000 <= end,
          `a reservation at ${t} under push ${k} ends after the machine`,
        )
    }
    // Every push near the end offers nothing.
    for (const push of built)
      if (end - push.at < END_OF_LIFE_MS) assert.equal(push.offered, 0)
  })

  it('forgets the pushes and drains of machines gone, and skips a ready node whose end is unknown', async () => {
    const r = await rig({ ready: ['fp-web-1', 'fp-web-2'], start: false })
    r.stub.ends['fp-web-1'] = nowOf(r) + 3 * HOUR
    // fp-web-2's pool is gone: no end, no push from the tick.
    r.stub.links.delete('fp-web-2')
    assert.equal(await r.bp.drain('fp-web-2'), 'noLink')
    r.clock.advance(LIFE_TICK_MS)
    assert.deepEqual(r.stub.pushes, ['fp-web-1'])
    // Both gone: forgotten, and the timers stop.
    r.stub.ready = []
    r.stub.live = []
    r.clock.advance(LIFE_TICK_MS)
    assert.deepEqual(r.bp.poolBrowsers('fp-web-2')!.counts, {
      ...ALL_ZERO,
      generic: 2,
    })
    assert.deepEqual(r.clock.pending(), [])
    // A life check that throws is logged, and the timer goes on.
    const t = await rig({ ready: ['fp-web-1'], start: false })
    Object.defineProperty(t.stub.ends, 'fp-web-1', {
      get: () => {
        throw new Error('the rows are gone')
      },
    })
    t.clock.advance(LIFE_TICK_MS)
    assert(
      t.lines.includes(
        'Browser pools: the life check failed: the rows are gone',
      ),
      t.lines.join('\n'),
    )
    assert(t.clock.pending().includes(LIFE_TICK_MS))
  })

  it('lists a listed machine’s offered and leased counts, and none for one the view does not list', async () => {
    const r = await rig({ start: false })
    setFakeAdminListing(r.home, {
      devices: [
        browser('browser-generic-1@web-1'),
        browser('browser-generic-2@web-1'),
      ],
      leases: [
        { id: 'l1', device: 'browser-generic-1@web-1', state: 'active' },
      ],
    })
    r.engine.start()
    await r.refreshed(1)
    assert.deepEqual(r.bp.machineBrowsers('fp-web-1'), {
      offered: { ...ALL_ZERO, generic: 2 },
      leased: { ...ALL_ZERO, generic: 1 },
    })
    assert.equal(r.bp.machineBrowsers('fp-web-2'), undefined)
  })
})
