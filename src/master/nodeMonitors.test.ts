import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { totalmem } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { Link, type MethodTable } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { prepareDataDir } from '../node/dataDir.js'
import { loadIdentity } from '../node/identity.js'
import {
  NODE_MONITOR,
  NodeMonitor,
  readerFor,
  type CpuCounters,
  type NodeMonitorSettings,
  type Usage,
} from '../node/nodeMonitor.js'
import { asNodeViews, type NodeView } from '../shared/api/admin.js'
import { NODE_CARDS_PATH } from '../shared/api/nodes.js'
import type { LoadPoint } from '../shared/api/testMachines.js'
import { cluster, type WorkerSpec } from '../test/cluster.js'
import { FakeClock } from '../test/fakeClock.js'
import { proofLog } from '../test/proofLog.js'
import { NodeMonitors } from './nodeMonitors.js'
import { NodeRegistry } from './nodes.js'

const scratch = (): string =>
  mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'node-monitors-'),
  )

const NODE = 'mldsa65:node'
const FIGURES = {
  cpuPercent: 12.5,
  cpuPeakPercent: 100,
  load: [1.9, 2.8, 2.4],
  memoryUsedBytes: 5,
  memoryTotalBytes: 8,
  diskUsedBytes: 0,
  diskTotalBytes: 9,
  receivedKbps: 1.5,
  sentKbps: 0,
}

/** A master's end of a link from `NODE`, as far as the readings look at it. */
const linkOf = (fingerprint?: string): Link =>
  ({
    ...(fingerprint != null && { peer: { fingerprint, version: '1' } }),
  }) as unknown as Link

/** The readings over a registry of the test's, with `NODE` linked. */
class Bench {
  now = 1_000_000_000
  link = linkOf(NODE)
  readonly events = new EventEmitter()
  readonly monitors = new NodeMonitors({
    registry: Object.assign(this.events, {
      link: (fingerprint: string): Link | undefined =>
        fingerprint === NODE ? this.link : undefined,
    }) as unknown as NodeRegistry,
    now: (): number => this.now,
  })
  send(params: unknown, link = this.link): void {
    void this.monitors.methods().events![NODE_MONITOR]!(params, link)
  }
}

describe('The master’s readings of its nodes', () => {
  it('U5 answers a node’s reading, dated by the master’s clock', () => {
    const bench = new Bench()
    assert.equal(bench.monitors.view(NODE), undefined)
    bench.send({ ...FIGURES, ageMs: 7000, hostname: 'x', at: 5 })
    // The unknown fields are left out.
    assert.deepEqual(bench.monitors.view(NODE), {
      ...FIGURES,
      at: bench.now - 7000,
    })
    // A first reading has no averages.
    const { cpuPercent, receivedKbps, sentKbps, ...first } = FIGURES
    bench.send({ ...first, ageMs: 0 })
    assert.deepEqual(bench.monitors.view(NODE), { ...first, at: bench.now })
    assert(cpuPercent + receivedKbps + sentKbps > 0)
  })

  it('U5 drops an event with any wrong field whole, and keeps the reading before', () => {
    const bench = new Bench()
    const good = { ...FIGURES, ageMs: 0 }
    bench.send(good)
    const kept = bench.monitors.view(NODE)
    const names = Object.keys(good).filter((name) => name !== 'load')
    const wrong: unknown[] = [
      ...names.flatMap((name) =>
        [NaN, Infinity, -1, '5', null].map((value) => ({
          ...good,
          [name]: value,
        })),
      ),
      { ...good, cpuPercent: 101 },
      { ...good, cpuPeakPercent: 100.1 },
      ...[[1, 2], [1, 2, 3, 4], [1, 2, NaN], [1, -2, 3], '1 2 3'].map(
        (load) => ({ ...good, load }),
      ),
      // Each required field missing.
      ...[
        ...['ageMs', 'load', 'cpuPeakPercent', 'memoryUsedBytes'],
        ...['memoryTotalBytes', 'diskUsedBytes', 'diskTotalBytes'],
      ].map((name) => ({ ...good, [name]: undefined })),
      ...[undefined, null, 'text', 5, []],
    ]
    bench.now += 1000
    for (const params of wrong) {
      bench.send(params)
      assert.equal(bench.monitors.view(NODE), kept, JSON.stringify(params))
    }
  })

  it('U5 takes a reading only from the node’s current link', () => {
    const bench = new Bench()
    bench.send({ ...FIGURES, ageMs: 0 })
    const kept = bench.monitors.view(NODE)
    const replaced = bench.link
    bench.link = linkOf(NODE)
    for (const link of [replaced, linkOf(), linkOf('mldsa65:other')])
      bench.send({ ...FIGURES, ageMs: 5 }, link)
    assert.equal(bench.monitors.view(NODE), kept)
    assert.equal(bench.monitors.view('mldsa65:other'), undefined)
  })

  it('U5 forgets a reading after 5 minutes, when the link closes, and when the node is removed', () => {
    const bench = new Bench()
    bench.send({ ...FIGURES, ageMs: 60_000 })
    bench.now += 240_000
    assert(bench.monitors.view(NODE) != null)
    bench.now += 1
    assert.equal(bench.monitors.view(NODE), undefined)
    for (const event of ['disconnected', 'removed']) {
      bench.send({ ...FIGURES, ageMs: 0 })
      bench.events.emit(event, 'mldsa65:other')
      assert(bench.monitors.view(NODE) != null)
      bench.events.emit(event, NODE)
      assert.equal(bench.monitors.view(NODE), undefined, event)
    }
  })

  it('U2 keeps an hour of a node’s accepted readings through a dropped link, until it is removed', () => {
    const bench = new Bench()
    assert.deepEqual(bench.monitors.history(NODE), [])
    bench.send({ ...FIGURES, ageMs: 0 })
    bench.now += 120_000
    // Refused: a wrong field, and another link.
    bench.send({ ...FIGURES, ageMs: 0, cpuPercent: 101 })
    bench.send({ ...FIGURES, ageMs: 0 }, linkOf(NODE))
    assert.deepEqual(bench.monitors.history(NODE), [[120, 12.5, 62.5, 1.5, 0]])
    bench.send({ ...FIGURES, ageMs: 0, cpuPercent: 50 })
    const hour = [
      [120, 12.5, 62.5, 1.5, 0],
      [0, 50, 62.5, 1.5, 0],
    ]
    assert.deepEqual(bench.monitors.history(NODE), hour)
    bench.events.emit('disconnected', NODE)
    assert.equal(bench.monitors.view(NODE), undefined)
    assert.deepEqual(bench.monitors.history(NODE), hour)
    // Sent again on the next link: the same reading, not another.
    bench.now += 10_000
    bench.send({ ...FIGURES, ageMs: 10_000, cpuPercent: 50 })
    assert.deepEqual(
      bench.monitors.history(NODE).map(([age]) => age),
      [130, 10],
    )
    bench.events.emit('removed', 'mldsa65:other')
    assert.equal(bench.monitors.history(NODE).length, 2)
    bench.events.emit('removed', NODE)
    assert.deepEqual(bench.monitors.history(NODE), [])
  })

  it('U3 keeps the master’s own reading and hour, checked as a node’s, apart from its nodes’', () => {
    const { monitors, ...bench } = new Bench()
    assert.equal(monitors.own(), undefined)
    assert.deepEqual(monitors.ownHistory(), [])
    monitors.setOwn({ ...FIGURES, ageMs: 0 })
    monitors.setOwn({ ...FIGURES, ageMs: 0, cpuPercent: 101 })
    monitors.setOwn({ ...FIGURES, ageMs: 0, load: [1] })
    assert.deepEqual(monitors.own(), { ...FIGURES, at: bench.now })
    assert.deepEqual(monitors.ownHistory(), [[0, 12.5, 62.5, 1.5, 0]])
    assert.equal(monitors.view(NODE), undefined)
    assert.deepEqual(monitors.history(NODE), [])
  })

  /** A registry, and a node's monitor that links to it in process. */
  const linked = async (
    methods: (monitors: () => NodeMonitors) => MethodTable,
  ): Promise<{
    registry: NodeRegistry
    monitors: NodeMonitors
    monitor: NodeMonitor
    /** Links the node anew, until the master has configured it: the master's end. */
    link: () => Promise<Link>
    /** Has the node read and send again. */
    read: () => Promise<void>
  }> => {
    const registry: NodeRegistry = new NodeRegistry(
      new DatabaseSync(':memory:'),
      loadIdentity(prepareDataDir(path.join(scratch(), 'master'))),
      {
        methods: (): MethodTable => methods((): NodeMonitors => monitors),
        log: (): void => undefined,
      },
    )
    const monitors: NodeMonitors = new NodeMonitors({ registry, now: Date.now })
    let current: Link | undefined
    const clock = new FakeClock()
    const monitor = new NodeMonitor({
      clock,
      link: (): Link | undefined => current,
      log: (): void => undefined,
      reader: {
        cpu: async (): Promise<CpuCounters> => ({ cores: 1, busySeconds: 1 }),
        usage: async (): Promise<Usage> => ({
          load: [1, 2, 3],
          memoryUsedBytes: 1,
          memoryTotalBytes: 2,
          diskUsedBytes: 1,
          diskTotalBytes: 2,
          cards: new Map(),
        }),
      },
    })
    const link = async (): Promise<Link> => {
      const [masterWire, nodeWire] = memoryPair()
      current = new Link(nodeWire, {
        localRole: 'worker',
        peerRole: 'master',
        dialer: false,
        methods: {
          requests: {
            'node.configure': (_params, opened): null => {
              monitor.configured(opened)
              return null
            },
          },
        },
      })
      await registry.attachLocal(masterWire, NODE, 'w1')
      return registry.link(NODE)!
    }
    const read = async (): Promise<void> => {
      for (let n = 0; n < 4; n++) {
        clock.advance(30_000)
        for (let turn = 0; turn < 5; turn++)
          await new Promise((resolve) => setImmediate(resolve))
      }
    }
    monitor.start()
    await link()
    await read()
    return { registry, monitors, monitor, link, read }
  }

  it('U5 drops a node’s reading as a new link replaces its link, and has it back once the master configured the new one', async () => {
    const node = await linked((monitors) => monitors().methods())
    const before = node.monitors.view(NODE)
    assert.deepEqual(before?.load, [1, 2, 3])
    const seen: unknown[] = []
    // After the readings' own listener: what is left as the old link closes.
    node.registry.on('disconnected', () => seen.push(node.monitors.view(NODE)))
    await node.link()
    assert.deepEqual(seen, [undefined])
    assert.deepEqual(node.monitors.view(NODE)?.load, [1, 2, 3])
    // Removed: gone, and what it sends before its link closes is not kept.
    node.registry.remove(NODE)
    await node.read()
    assert.equal(node.monitors.view(NODE), undefined)
    await node.monitor.stop()
    node.registry.stop()
  })

  it('E2 keeps the link of a node whose master does not know the event', async () => {
    const node = await linked(() => ({}))
    const link = await node.link()
    const refused: unknown[] = []
    link.on('refused', (method) => refused.push(method))
    await node.read()
    assert.deepEqual(refused, [NODE_MONITOR])
    assert.equal(link.closed, false)
    assert(node.registry.get(NODE)!.connected)
    await node.monitor.stop()
    node.registry.stop()
  })
})

describe('Nodes that say how busy they are', function () {
  this.timeout(180_000)

  it('E2 answers every worker’s and host’s figures, which go with the link and come back', async () => {
    // One reading each, a moment after the start, and no other is due: one
    // that comes back on a new link is the same.
    const monitor = { lookMs: 200, readMs: 3_600_000 }
    /** How often each of these two read this computer. */
    const reads = { 'worker-1': 0, 'host-1': 0 }
    const counted = (name: keyof typeof reads): NodeMonitorSettings => {
      const reader = readerFor(process.platform)!
      return {
        ...monitor,
        reader: {
          cpu: reader.cpu,
          usage: async (signal): Promise<Usage> => {
            reads[name]++
            return await reader.usage(signal)
          },
        },
      }
    }
    const spec: WorkerSpec = { name: 'worker-1', monitor: counted('worker-1') }
    const c = await cluster(scratch(), {
      coWorker: true,
      master: { monitor },
      workers: [
        spec,
        // As one of an earlier Mason, which sends none.
        { name: 'worker-old', monitor: { platform: 'win32' } },
      ],
    })
    try {
      await c.startHost('host-1', { monitor: counted('host-1') })
      const own = c.master.identity.fingerprint
      await c.master.master!.registry.assign(own, { name: 'master-worker' })
      const read = async (note: string): Promise<Map<string, NodeView>> => {
        const reply = await c.api('GET', '/api/v2/nodes')
        assert.equal(reply.status, 200, reply.text)
        const nodes = asNodeViews(reply.json)
        proofLog(
          `curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/nodes" | jq -c '.[] | {name, connected, monitor}'  # ${note}`,
          nodes
            .map(({ name, connected, monitor: figures }) =>
              JSON.stringify({ name, connected, monitor: figures ?? null }),
            )
            .join('\n'),
        )
        return new Map(nodes.map((node) => [node.name, node]))
      }
      const shows = async (name: string): Promise<unknown> =>
        await c.until(
          () => c.master.master!.nodeMonitors.view(fingerprintOf(name)),
          20_000,
          `${name}'s figures`,
        )
      const fingerprintOf = (name: string): string =>
        name === 'master-worker' ? own : c.fingerprint(name)
      const all = ['worker-1', 'host-1', 'master-worker']
      for (const name of all) await shows(name)
      const first = await read('all linked')
      const { blocks, bsize } = await statfs('/')
      for (const name of all) {
        const figures = first.get(name)!.monitor!
        assert.equal(figures.memoryTotalBytes, totalmem(), name)
        assert(figures.memoryUsedBytes > 0, name)
        assert(figures.memoryUsedBytes < figures.memoryTotalBytes, name)
        assert.equal(figures.diskTotalBytes, blocks * bsize, name)
        assert.equal(figures.load.length, 3, name)
        assert(figures.cpuPercent! <= 100, name)
        assert(figures.receivedKbps! >= 0 && figures.sentKbps! >= 0, name)
        assert(Math.abs(Date.now() - figures.at) < 60_000, name)
      }
      const older = (nodes: Map<string, NodeView>): void => {
        assert.equal(nodes.get('worker-old')!.connected, true)
        assert.equal(nodes.get('worker-old')!.monitor, undefined)
      }
      older(first)
      // A master with a worker has its own figures beside its worker's card.
      assert.deepEqual(
        { ...c.master.master!.nodeMonitors.own(), at: 0 },
        { ...first.get('master-worker')!.monitor, at: 0 },
      )
      assert.equal(c.master.master!.nodeMonitors.ownHistory().length, 1)
      assert.equal(c.master.master!.nodeMonitors.history(own).length, 1)

      const fingerprint = c.fingerprint('worker-1')
      await c.stopWorker('worker-1')
      await c.until(
        () => c.master.master!.registry.link(fingerprint) == null,
        10_000,
        'the worker to go',
      )
      const stopped = await read('worker-1 stopped')
      assert.equal(stopped.get('worker-1')!.connected, false)
      assert.equal(stopped.get('worker-1')!.monitor, undefined)
      for (const name of ['host-1', 'master-worker'])
        assert.deepEqual(stopped.get(name)!.monitor, first.get(name)!.monitor)
      await c.startWorker(spec)
      await shows('worker-1')
      const back = await read('worker-1 started again')
      assert.equal(back.get('worker-1')!.monitor!.memoryTotalBytes, totalmem())

      /** A reading but for when it was taken, which each link's delay moves a little. */
      const figuresOf = (node: NodeView): unknown => ({
        ...node.monitor,
        at: 0,
      })
      const taken = { ...reads }
      for (let n = 1; n <= 5; n++) {
        const restarted = Date.now()
        await c.restartMaster()
        for (const name of all) await shows(name)
        const again = await read(`the master restarted, ${n} of 5`)
        // The worker and the host were not: theirs is the reading they had,
        // and they took no other.
        for (const name of ['worker-1', 'host-1'])
          assert.deepEqual(
            figuresOf(again.get(name)!),
            figuresOf(back.get(name)!),
            name,
          )
        assert.deepEqual(reads, taken)
        // Its own worker was, and has read again.
        assert(again.get('master-worker')!.monitor!.at > restarted)
        older(again)
      }
    } finally {
      await c.close()
    }
  })

  it('E1 an hour of every machine’s load grows by a point a reading, stays through a dropped link and begins again with the master', async () => {
    let now = Date.now()
    /** The figures only these readings have: a size no other number of the master's is. */
    const TOTAL = 987_654_321_013
    /** What this computer's CPU has done; each node reads it the same. */
    const settings = (): NodeMonitorSettings => ({
      lookMs: 100,
      readMs: 100,
      reader: {
        cpu: async (): Promise<CpuCounters> => ({ cores: 4, busySeconds: 9 }),
        usage: async (): Promise<Usage> => ({
          load: [1, 2, 3],
          memoryUsedBytes: TOTAL / 4,
          memoryTotalBytes: TOTAL,
          diskUsedBytes: 1,
          diskTotalBytes: 2,
          cards: new Map([['eth0', { receivedBytes: 7, sentBytes: 7 }]]),
        }),
      },
    })
    const spec: WorkerSpec = { name: 'granite', monitor: settings() }
    const c = await cluster(scratch(), {
      master: { monitor: settings() },
      masterOptions: { now: (): number => now },
      workers: [spec],
    })
    try {
      await c.startHost('builds', { monitor: settings() })
      const names = ['granite', 'builds']
      const monitors = (): NodeMonitors => c.master.master!.nodeMonitors
      /** Every machine's hour: the nodes' by the API, the master's own by its call. */
      const read = async (note: string): Promise<Map<string, LoadPoint[]>> => {
        const reply = await c.api('GET', NODE_CARDS_PATH)
        assert.equal(reply.status, 200, reply.text)
        const nodes = asNodeViews(reply.json)
        proofLog(
          `curl -sS -H "Authorization: Bearer $KEY" "$MASON${NODE_CARDS_PATH}" | jq -c '.[] | {name, connected, history}'  # ${note}`,
          nodes
            .map(({ name, connected, history }) =>
              JSON.stringify({ name, connected, history }),
            )
            .join('\n'),
        )
        const own = monitors().ownHistory()
        proofLog(
          `master.nodeMonitors.ownHistory()  # in the test's process: the master has no worker; ${note}`,
          JSON.stringify(own),
        )
        return new Map([
          ...nodes.map(({ name, history }): [string, LoadPoint[]] => [
            name,
            history!,
          ]),
          ['master', own],
        ])
      }
      /** Moves the master's clock on, until each of these has read again. */
      const step = async (linked: string[]): Promise<void> => {
        now += 120_000
        const fresh = (points: LoadPoint[]): boolean => points.at(-1)?.[0] === 0
        for (const name of linked)
          await c.until(
            () => fresh(monitors().history(c.fingerprint(name))),
            10_000,
            `${name}'s next reading`,
          )
        await c.until(
          () => fresh(monitors().ownHistory()),
          10_000,
          'the master’s next reading',
        )
      }
      const ages = (points: LoadPoint[] | undefined): number[] =>
        points!.map(([age]) => age)

      await step(names)
      await step(names)
      const before = await read('all linked')
      await step(names)
      const grown = await read('2 minutes later')
      for (const name of [...names, 'master']) {
        assert.equal(grown.get(name)!.length, before.get(name)!.length + 1)
        assert.deepEqual(ages(grown.get(name)).slice(-3), [240, 120, 0], name)
        assert.deepEqual(grown.get(name)!.at(-1)!.slice(1), [0, 25, 0, 0], name)
      }

      const fingerprint = c.fingerprint('granite')
      await c.stopWorker('granite')
      await c.until(
        () => c.master.master!.registry.link(fingerprint) == null,
        10_000,
        'the worker to go',
      )
      await step(['builds'])
      await step(['builds'])
      const stopped = await read('granite stopped, 4 minutes later')
      assert.equal(monitors().view(fingerprint), undefined)
      assert.deepEqual(
        ages(stopped.get('granite')),
        ages(grown.get('granite')).map((age) => age + 240),
      )
      await c.startWorker(spec)
      await step(names)
      const back = await read('granite started again, 2 minutes later')
      assert.deepEqual(
        ages(back.get('granite')).slice(0, grown.get('granite')!.length),
        ages(grown.get('granite')).map((age) => age + 360),
      )
      assert.equal(back.get('granite')!.at(-1)![0], 0)
      assert(back.get('builds')!.length > back.get('granite')!.length)

      // Nothing of a reading is in any table.
      const { db } = c.master.master!.database
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map(({ name }) => String(name))
      assert(tables.includes('nodes'))
      for (const table of tables)
        assert.equal(
          JSON.stringify(
            db.prepare(`SELECT * FROM "${table}"`).all(),
            (_key, value: unknown) =>
              typeof value === 'bigint' || value instanceof Uint8Array
                ? String(value)
                : value,
          ).includes(String(TOTAL)),
          false,
          table,
        )

      await c.restartMaster()
      for (const name of names)
        await c.until(
          () => monitors().history(c.fingerprint(name)).length > 0,
          20_000,
          `${name} after the restart`,
        )
      await c.until(
        () => monitors().ownHistory().length > 0,
        10_000,
        'the master after the restart',
      )
      const again = await read('the master restarted')
      for (const name of [...names, 'master'])
        assert.deepEqual(ages(again.get(name)), [0], name)
    } finally {
      await c.close()
    }
  })
})
