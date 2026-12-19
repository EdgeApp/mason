import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import {
  EngineSupervisor,
  type EngineClock,
  type EngineEvent,
} from '../node/engine.js'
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
import {
  BrowserPools,
  READY_REFRESH_MS,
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
import type { BrowserSet } from '../shared/api/testDevices.js'

/** Timers that run only when the test moves the clock. */
class FakeClock implements EngineClock {
  time = 0
  private timers: Array<{ at: number; run: () => void; id: number }> = []
  private next = 1
  now(): number {
    return this.time
  }
  setTimeout(run: () => void, ms: number): unknown {
    const id = this.next++
    this.timers.push({ at: this.time + ms, run, id })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  /** The waits pending, soonest first, relative to now. */
  pending(): number[] {
    return this.timers
      .map((timer) => timer.at - this.time)
      .sort((a, b) => a - b)
  }
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due == null) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.time = due.at
      due.run()
    }
    this.time = end
  }
}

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
  throwOn?: 'demand' | 'prune' | 'nodes'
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
    },
    registry: {
      get: (fingerprint: string) =>
        HUBS[fingerprint] == null
          ? undefined
          : ({ meshName: HUBS[fingerprint] } as never),
    },
    nodeDevices: {
      schedulePush: (fingerprint: string): void => {
        stub.pushes.push(fingerprint)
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
      },
      registry: { get: (): undefined => undefined },
      nodeDevices: { schedulePush: (): void => {} },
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
    // The 30 s timer runs while a pool machine is ready; its tick reads
    // nothing before the engine runs.
    assert.deepEqual(r.clock.pending(), [READY_REFRESH_MS])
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
    assert.deepEqual(r.clock.pending(), [READY_REFRESH_MS])
    const w = waiter('generic')
    r.bp.addWaiter(w)
    assert.deepEqual(r.clock.pending(), [WAITING_REFRESH_MS, READY_REFRESH_MS])
    r.clock.advance(WAITING_REFRESH_MS)
    await r.refreshed(2)
    assert.deepEqual(r.clock.pending(), [WAITING_REFRESH_MS, 25_000])
    r.bp.dropWaiter(w)
    r.bp.dropWaiter(w)
    assert.deepEqual(r.clock.pending(), [25_000])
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
    assert.equal(r.bp.waiters().length, 1, 'only the one added before stop')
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
