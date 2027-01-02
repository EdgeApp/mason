import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import { Link, LinkError, type MethodTable } from '../../link/link.js'
import { memoryPair } from '../../link/wire.js'
import type { EngineClock } from '../../node/engine.js'
import { memoryLogsDb } from '../../node/logsDb.js'
import { LogOutbox } from '../../node/logOutbox.js'
import { logNodeMethods } from '../../node/logForwarder.js'
import type { SystemLogCapture } from '../../node/systemLog.js'
import {
  addFakeAuditRecords,
  fakeAuditAcks,
  fakeEngineBinary,
  fakeEngineStarts,
} from '../../test/fakeEngine.js'
import { cluster } from '../../test/cluster.js'
import {
  DRAIN_MAX_BACKOFF_MS,
  LogDrain,
  LogIngest,
  LogService,
  PRUNE_EVERY_MS,
  type LogMember,
  type LogRegistry,
} from './ingest.js'
import { logServiceHost } from './host.js'
import { LocalLogStore } from './localStore.js'
import { LogReadError, type LogStore, type SystemLogSource } from './store.js'
import type { OutboxRow } from './types.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

/** A clock whose timers fire only when the test moves it on. */
class FakeClock implements EngineClock {
  at = 0
  timers: Array<{ at: number; run: () => void }> = []
  now(): number {
    return this.at
  }
  setTimeout(run: () => void, ms: number): unknown {
    const timer = { at: this.at + ms, run }
    this.timers.push(timer)
    return timer
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer !== handle)
  }
  async advance(ms: number): Promise<void> {
    const end = this.at + ms
    for (;;) {
      await settle()
      const due = this.timers
        .filter((timer) => timer.at <= end)
        .sort((a, b) => a.at - b.at)[0]
      if (due == null) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.at = due.at
      due.run()
    }
    this.at = end
    await settle()
  }
}

/** A registry of paired nodes, by fingerprint, whose links the test makes. */
class FakeRegistry extends EventEmitter implements LogRegistry {
  nodes = new Map<string, { role: string; link?: Link }>()
  get(fingerprint: string): { role: string } | undefined {
    return this.nodes.get(fingerprint)
  }
  link(fingerprint: string): Link | undefined {
    return this.nodes.get(fingerprint)?.link
  }
  list(): Array<{ fingerprint: string }> {
    return [...this.nodes.keys()].map((fingerprint) => ({ fingerprint }))
  }
}

/** A master link to a node, and the node's end with its own methods. */
function pair(
  role: 'worker' | 'host',
  fingerprint: string,
  masterMethods: MethodTable,
  nodeMethods: MethodTable = {},
): { master: Link; node: Link } {
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: role,
    dialer: true,
    methods: masterMethods,
    peer: { fingerprint, version: 'test' },
  })
  const node = new Link(b, {
    localRole: role,
    peerRole: 'master',
    dialer: false,
    methods: nodeMethods,
  })
  return { master, node }
}

const record = (
  id: string,
  at = Date.now(),
): Record<string, unknown> & { id: string } => ({
  id,
  at: new Date(at).toISOString(),
  node: 'w1',
  deviceId: 'mock-1@w1',
  deviceModel: '',
  platform: 'mock',
  principal: 'key:7',
  kind: 'command',
  name: 'tapOn',
  argsRedacted: { text: 'Login' },
  result: 'ok',
  durationMs: 3,
})

const rowOf = (seq: number, id: string): OutboxRow => ({
  seq,
  stream: 'device_command',
  id,
  at: Date.now(),
  data: JSON.stringify(record(id)),
})

/** A row as an older node sends it: an `inputText` whose record holds its text. */
const typedRow = (seq: number, id: string): OutboxRow => ({
  ...rowOf(seq, id),
  data: JSON.stringify({
    ...record(id),
    kind: 'step',
    name: 'inputText',
    argsRedacted: { text: 'made-up words' },
    result: 'failed',
    error: 'could not type made-up words',
  }),
})

/** What `typedRow`'s record is kept as. */
const TYPED_KEPT = {
  argsRedacted: { text: { redacted: 13 } },
  error: 'could not type <redacted, 13 chars>',
}

const keptOf = (data: string): unknown => {
  const { argsRedacted, error } = JSON.parse(data) as Record<string, unknown>
  return { argsRedacted, error }
}

describe('The master’s logs: ingest, drain and service', function () {
  this.timeout(30_000)

  it('logs.deliver stores a batch once by id and acks it; a redelivery adds nothing; a node not paired is refused', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    registry.nodes.set('fp-w1', { role: 'worker' })
    registry.nodes.set('fp-h1', { role: 'host' })
    const ingest = new LogIngest({ outbox, registry })
    const methods: MethodTable = {
      requests: {
        'logs.deliver': (params, link) => ingest.deliver(params, link),
      },
    }
    const w1 = pair('worker', 'fp-w1', methods)
    const batch = [rowOf(4, 'a'), rowOf(5, 'b')]
    assert.deepEqual(await w1.node.request('logs.deliver', { rows: batch }), {
      acked: 5,
    })
    assert.equal(outbox.count(), 2)
    assert.deepEqual(await w1.node.request('logs.deliver', { rows: batch }), {
      acked: 5,
    })
    assert.equal(outbox.count(), 2)
    // A row that is not an outbox row is dropped, and acknowledged with
    // the batch, even as its highest or only row, so the node moves past
    // it (1.harness-review.5).
    assert.deepEqual(
      await w1.node.request('logs.deliver', {
        rows: [rowOf(6, 'c'), { seq: 7, stream: 'bogus', id: 'x' }, null],
      }),
      { acked: 7 },
    )
    assert.deepEqual(
      await w1.node.request('logs.deliver', {
        rows: [{ ...rowOf(8, 'd'), at: 1.5 }],
      }),
      { acked: 8 },
    )
    assert.equal(ingest.rejected, 3)
    await assert.rejects(
      w1.node.request('logs.deliver', {}),
      /logs.deliver needs rows/,
    )
    // A host delivers too; a removed node, or a role that does not match, is refused.
    const h1 = pair('host', 'fp-h1', methods)
    assert.deepEqual(
      await h1.node.request('logs.deliver', { rows: [rowOf(1, 'h')] }),
      { acked: 1 },
    )
    const gone = pair('worker', 'fp-gone', methods)
    const refusal = await gone.node
      .request('logs.deliver', { rows: [rowOf(1, 'z')] })
      .catch((error: unknown) => error)
    assert(refusal instanceof LinkError)
    assert.equal(refusal.code, 'refused')
    const posing = pair('worker', 'fp-h1', methods)
    await assert.rejects(
      posing.node.request('logs.deliver', { rows: [rowOf(2, 'y')] }),
      /paired worker or host/,
    )
    assert.equal(outbox.count(), 4)
  })

  it('a node delivers only its own records: another member’s node name, a command with no node or another node’s device or lease, the master’s spool or another node’s spool is refused (1.harness-review.4, 4.harness-review.2)', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    outbox.setMeta('engineSpoolId', 'mspool')
    const registry = new FakeRegistry()
    registry.nodes.set('fp-w1', { role: 'worker' })
    registry.nodes.set('fp-w2', { role: 'worker' })
    const lines: string[] = []
    const ingest = new LogIngest({
      outbox,
      registry,
      members: (): LogMember[] => [
        { name: 'm', fingerprint: 'fp-m' },
        { name: 'w1', fingerprint: 'fp-w1' },
        { name: 'w2', fingerprint: 'fp-w2' },
      ],
      log: (line): void => void lines.push(line),
    })
    const methods: MethodTable = {
      requests: {
        'logs.deliver': (params, link) => ingest.deliver(params, link),
      },
    }
    const of = (seq: number, id: string, node: string): OutboxRow => ({
      ...rowOf(seq, id),
      data: JSON.stringify({ ...record(id), node, deviceId: `mock-1@${node}` }),
    })
    const forged = (
      seq: number,
      id: string,
      fields: Record<string, unknown>,
    ): OutboxRow => ({
      ...rowOf(seq, id),
      data: JSON.stringify({ ...record(id), node: 'w2', ...fields }),
    })
    const w1 = pair('worker', 'fp-w1', methods)
    const w2 = pair('worker', 'fp-w2', methods)
    assert.deepEqual(
      await w1.node.request('logs.deliver', {
        rows: [of(1, 'w1spool:1', 'w1')],
      }),
      { acked: 1 },
    )
    assert.deepEqual(
      await w2.node.request('logs.deliver', {
        rows: [
          of(1, 'w2spool:1', 'w1'),
          of(2, 'w2spool:2', 'm'),
          of(3, 'mspool:5', 'w2'),
          of(4, 'w1spool:9', 'w2'),
          of(5, 'w2spool:3', 'w2'),
          // A name no member has now (its own before a rename) is its own.
          of(6, 'w2spool:4', 'w2-old'),
          { ...of(7, 'sys:1', 'w1'), stream: 'system' },
          // A command record is stored under its own id, so that must be
          // the row's, which is the one checked (2.harness-review.1).
          { ...rowOf(8, 'w2spool:5'), data: 'not json' },
          {
            ...of(9, 'w2spool:6', 'w2'),
            data: JSON.stringify(record('w1spool:2')),
          },
          { ...of(10, 'w2spool:7', 'w2'), stream: 'system', data: 'not json' },
          // Only the master records SSH sessions (2.harness-review.2).
          {
            seq: 11,
            stream: 'ssh_session',
            id: 'ssh-1',
            at: Date.now(),
            data: JSON.stringify({
              id: 'ssh-1',
              node: 'm',
              start: new Date().toISOString(),
            }),
          },
          // A command names its node, and its device and lease are that
          // node's: `<id>@<node>` (4.harness-review.2).
          forged(12, 'w2spool:8', { node: undefined, deviceId: 'pixel@m' }),
          forged(13, 'w2spool:9', { node: '', deviceId: 'pixel@m' }),
          forged(14, 'w2spool:10', { deviceId: 'pixel@m' }),
          forged(15, 'w2spool:11', { deviceId: 'pixel' }),
          forged(16, 'w2spool:12', { deviceId: 'mock-1@w2', leaseId: 'l1@w1' }),
          forged(17, 'w2spool:13', { deviceId: 'mock-1@w2', leaseId: 'l1' }),
          forged(18, 'w2spool:14', {
            node: 'w2-old',
            deviceId: 'pixel@w2-old',
            leaseId: 'l2@w2-old',
          }),
          forged(19, 'w2spool:15', { deviceId: '', leaseId: '' }),
        ],
      }),
      { acked: 19 },
    )
    assert.equal(ingest.refused, 14)
    assert.deepEqual(lines, [
      'logs.deliver: refused 14 rows from the worker fp-w2: a record of node w1',
    ])
    assert.deepEqual(
      outbox
        .batch()
        .map((row) => row.id)
        .sort(),
      [
        'w1spool:1',
        'w2spool:14',
        'w2spool:15',
        'w2spool:3',
        'w2spool:4',
        'w2spool:7',
      ],
    )
    // w1's own record 2 is still taken, and stored under its id.
    assert.deepEqual(
      await w1.node.request('logs.deliver', {
        rows: [of(2, 'w1spool:2', 'w1')],
      }),
      { acked: 2 },
    )
    assert.equal(ingest.refused, 14)
    assert.equal(outbox.meta('spoolPeer:w1spool'), 'fp-w1')
    assert.equal(outbox.meta('spoolPeer:w2spool'), 'fp-w2')
    // A spool whose node is no longer paired goes to the next that delivers it.
    registry.nodes.delete('fp-w1')
    assert.deepEqual(
      await w2.node.request('logs.deliver', {
        rows: [of(9, 'w1spool:10', 'w2')],
      }),
      { acked: 9 },
    )
    assert.equal(outbox.meta('spoolPeer:w1spool'), 'fp-w2')
    assert.equal(ingest.refused, 14)
    // Without members, no node name is checked.
    const bare = new LogIngest({ outbox, registry })
    assert.deepEqual(
      bare.deliver({ rows: [of(10, 'w2spool:6', 'm')] }, w2.master),
      { acked: 10 },
    )
    assert.equal(bare.refused, 0)
  })

  it('U11 an older node’s rows enter the outbox with typed text as its length, parsed once each, and a refused row is refused as before', () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    registry.nodes.set('fp-w1', { role: 'worker' })
    const lines: string[] = []
    const ingest = new LogIngest({
      outbox,
      registry,
      log: (line): void => void lines.push(line),
    })
    const w1 = pair('worker', 'fp-w1', {})
    const plain = {
      ...rowOf(2, 's:2'),
      // Bytes JSON.stringify would not write: kept as they came.
      data: ` ${JSON.stringify(record('s:2'))} `,
    }
    const rows = [
      typedRow(1, 's:1'),
      plain,
      { ...rowOf(3, 'sys:3'), stream: 'system' as const },
      { ...typedRow(4, 's:4'), id: 's:other' },
      { ...rowOf(5, 's:5'), data: 'not json' },
    ]
    const parse = JSON.parse
    const parsed: string[] = []
    JSON.parse = (text: string, ...rest): unknown => {
      parsed.push(text)
      return parse(text, ...rest) as unknown
    }
    try {
      assert.deepEqual(ingest.deliver({ rows }, w1.master), { acked: 5 })
    } finally {
      JSON.parse = parse
    }
    assert.deepEqual(
      parsed,
      rows.map((row) => row.data),
    )
    const held = outbox.batch()
    assert.deepEqual(
      held.map((row) => row.id),
      ['s:1', 's:2', 'sys:3'],
    )
    assert.deepEqual(keptOf(held[0]!.data), TYPED_KEPT)
    assert.equal(held[1]!.data, plain.data)
    assert.equal(held[2]!.data, rows[2]!.data)
    assert.equal(ingest.refused, 2)
    assert.deepEqual(lines, [
      'logs.deliver: refused 2 rows from the worker fp-w1: a command record whose id is not its row’s',
    ])
  })

  it('U11 rows that waited in the master’s outbox since an older version drain with typed text as its length, into either store; a failed write leaves them', async () => {
    // The local store, which removes the rows in its own transaction.
    const outbox = new LogOutbox(memoryLogsDb('master'))
    outbox.enqueue([typedRow(1, 's:1')])
    const service = new LogService(outbox, {
      registry: new FakeRegistry(),
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    service.start()
    await service.drain.settled()
    assert.equal(outbox.count(), 0)
    const page = await service.activeStore().deviceCommands({ limit: 5 })
    assert.deepEqual(
      page.records.map((r) => keptOf(JSON.stringify(r))),
      [TYPED_KEPT],
    )
    await service.stop()
    // Another store, whose first write fails.
    const other = new LogOutbox(memoryLogsDb('master'))
    other.enqueue([typedRow(1, 's:1'), rowOf(2, 's:2')])
    const before = other.batch()
    const written: OutboxRow[][] = []
    let fail = true
    const clock = new FakeClock()
    const drain = new LogDrain({
      outbox: other,
      store: (): LogStore => ({
        kind: 'opensearch',
        write: async (rows): Promise<void> => {
          if (fail) throw new Error('cluster red')
          written.push(rows)
        },
        deviceCommands: async () => ({ records: [] }),
        sshSessions: async () => ({ records: [] }),
        prune: async () => 0,
        status: async () => ({
          store: 'opensearch',
          retentionDays: 30,
          counts: { deviceCommands: 0, sshSessions: 0 },
        }),
        close: async () => undefined,
      }),
      log: (): void => undefined,
      clock,
    })
    drain.start()
    await drain.settled()
    await settle()
    assert.deepEqual(other.batch(), before)
    fail = false
    await clock.advance(1000)
    assert.equal(other.count(), 0)
    assert.equal(written.length, 1)
    assert.deepEqual(keptOf(written[0]![0]!.data), TYPED_KEPT)
    assert.deepEqual(written[0]![1], before[1])
    await drain.stop()
  })

  it('the drain writes to the store and deletes; a rejecting store leaves the rows and retries 1, 2, 4 … 60 s', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const clock = new FakeClock()
    const written: string[][] = []
    let fail = 0
    const store: LogStore = {
      kind: 'opensearch',
      write: async (rows) => {
        if (fail > 0) {
          fail--
          throw new Error('cluster red')
        }
        written.push(rows.map((row) => row.id))
      },
      deviceCommands: async () => ({ records: [] }),
      sshSessions: async () => ({ records: [] }),
      prune: async () => 0,
      status: async () => ({
        store: 'opensearch',
        retentionDays: 30,
        counts: { deviceCommands: 0, sshSessions: 0 },
      }),
      close: async () => undefined,
    }
    const lines: string[] = []
    const drain = new LogDrain({
      outbox,
      store: (): LogStore => store,
      log: (line): void => void lines.push(line),
      clock,
    })
    drain.start()
    drain.start()
    outbox.enqueue([0, 1, 2].map((n) => ({ ...rowOf(n, `r${n}`) })))
    await drain.settled()
    await settle()
    assert.deepEqual(written, [['r0', 'r1', 'r2']])
    assert.equal(outbox.count(), 0)
    assert.equal(drain.moved, 3)
    // A failing store: rows stay; tries at 1, 2, 4 … 60 s.
    fail = 8
    outbox.enqueue([{ ...rowOf(9, 'r9') }])
    await drain.settled()
    await settle()
    assert.equal(outbox.count(), 1)
    assert.deepEqual(lines, [
      'log store: cluster red; the records stay in the outbox',
    ])
    const tries: number[] = []
    for (const wait of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) {
      // New rows do not hurry a backed-off drain.
      outbox.enqueue([{ ...rowOf(100 + wait, `n${wait}`) }])
      await clock.advance(wait - 1)
      tries.push(fail)
      await clock.advance(1)
    }
    assert.deepEqual(tries, [7, 6, 5, 4, 3, 2, 1])
    assert.equal(DRAIN_MAX_BACKOFF_MS, 60_000)
    await clock.advance(60_000)
    assert.equal(outbox.count(), 0)
    assert.equal(lines.at(-1), 'log store: writing again')
    // With rows held by a turn, a row replaced meanwhile stays.
    let release!: () => void
    const held: LogStore = {
      ...store,
      write: async () => await new Promise<void>((r) => (release = r)),
    }
    const outbox2 = new LogOutbox(memoryLogsDb('master'))
    const drain2 = new LogDrain({
      outbox: outbox2,
      store: (): LogStore => held,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    outbox2.upsertSession({
      stream: 'ssh_session',
      id: 's1',
      at: 1,
      data: '{"start":1}',
    })
    drain2.start()
    await settle()
    outbox2.upsertSession({
      stream: 'ssh_session',
      id: 's1',
      at: 1,
      data: '{"end":2}',
    })
    release()
    await settle()
    assert.deepEqual(
      outbox2.batch().map((row) => row.data),
      ['{"end":2}'],
    )
    release()
    await drain2.stop()
    await drain.stop()
  })

  it('the local store and the outbox commit together: the drain moves the rows in one transaction', async () => {
    const db = memoryLogsDb('master')
    const outbox = new LogOutbox(db)
    const registry = new FakeRegistry()
    const service = new LogService(outbox, {
      registry,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    service.start()
    outbox.enqueue([{ ...rowOf(1, 'spool:1') }])
    await service.drain.settled()
    assert.equal(outbox.count(), 0)
    const page = await service.activeStore().deviceCommands({ limit: 5 })
    assert.deepEqual(
      page.records.map((r) => r.id),
      ['spool:1'],
    )
    await service.stop()
  })

  it('U1.9 a local store write that throws after the drain’s remove leaves the outbox’s totals true', async () => {
    const db = memoryLogsDb('master')
    const outbox = new LogOutbox(db)
    const service = new LogService(outbox, {
      registry: new FakeRegistry(),
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    const store = service.activeStore() as LocalLogStore
    const writeWith = store.writeWith.bind(store)
    let fail = true
    store.writeWith = (rows, then): void => {
      writeWith(rows, () => {
        then()
        if (fail) throw new Error('disk I/O error')
      })
    }
    outbox.enqueue([rowOf(1, 'spool:1'), rowOf(2, 'spool:2')])
    const table = (): { n: number; bytes: number } => {
      const row = db
        .prepare(
          'SELECT count(*) AS n, total(length(CAST(data AS BLOB))) AS bytes FROM log_outbox',
        )
        .get() as { n: number; bytes: number }
      return { n: Number(row.n), bytes: Number(row.bytes) }
    }
    const before = table()
    assert.equal(before.n, 2)
    service.start()
    await service.drain.settled()
    assert.deepEqual(table(), before)
    assert.equal(outbox.rows(), before.n)
    assert.equal(outbox.bytes(), before.bytes)
    fail = false
    store.writeWith = writeWith
    service.drain.soon()
    await service.drain.settled()
    assert.equal(outbox.rows(), 0)
    assert.equal(outbox.bytes(), 0)
    await service.stop()
  })

  it('the service swaps stores and system sources, tells nodes the shipping flag, and prunes at start and hourly', async () => {
    const now = Date.parse('2026-12-02T12:00:00.000Z')
    const db = memoryLogsDb('master')
    const outbox = new LogOutbox(db)
    const registry = new FakeRegistry()
    const clock = new FakeClock()
    const lines: string[] = []
    const service = new LogService(outbox, {
      registry,
      log: (line): void => void lines.push(line),
      now: (): number => now,
      clock,
      drainTickMs: 10 * PRUNE_EVERY_MS,
    })
    assert(service.activeStore() instanceof LocalLogStore)
    // System lines: none without a source, then the source's answer and statuses.
    await assert.rejects(
      service.systemLines({ node: 'w1', limit: 5 }),
      (error: unknown) => error instanceof LogReadError && error.status === 503,
    )
    const source: SystemLogSource = {
      kind: 'opensearch',
      lines: async (query) => {
        if (query.node === 'nowhere')
          throw new LogReadError(404, 'unknown node nowhere')
        return { records: [], next: 'n' }
      },
    }
    service.useSystemSource(source)
    assert.equal(service.systemSourceKind(), 'opensearch')
    assert.deepEqual(await service.systemLines({ node: 'w1', limit: 5 }), {
      records: [],
      next: 'n',
    })
    await assert.rejects(
      service.systemLines({ node: 'nowhere', limit: 5 }),
      /unknown node/,
    )
    // Shipping: every linked node now, and each one at its link up; the
    // master's own capture is told too.
    const own: boolean[] = []
    service.onShipping((on) => own.push(on))
    const configured: unknown[] = []
    const events: MethodTable = {
      events: {
        'logs.configure': (params): void => {
          configured.push(params)
        },
      },
    }
    const a = pair('worker', 'fp-a', service.methods(), events)
    registry.nodes.set('fp-a', { role: 'worker', link: a.master })
    registry.nodes.set('fp-b', { role: 'host' })
    service.start()
    service.start()
    registry.emit('connected', 'fp-a', a.master)
    await settle()
    assert.deepEqual(configured, [{ system: false }])
    assert.equal(service.shipsSystemLines(), false)
    service.setShipping(true)
    await settle()
    assert.deepEqual(configured, [{ system: false }, { system: true }])
    // A closed link is skipped.
    a.master.close()
    registry.emit('connected', 'fp-a', a.master)
    service.setShipping(false)
    assert.deepEqual(own, [true, false])
    // Prune: at start, then every hour, the store and outbox rows over 30 days.
    const day = 24 * 60 * 60 * 1000
    const store = service.activeStore() as LocalLogStore
    db.prepare(
      `INSERT INTO device_commands(id,at,node,device_id,device_model,platform,principal,kind,name,args,result,duration_ms)
       VALUES ('old',?,'w1','d@w1','','mock','key:1','command','tapOn','{}','ok',1)`,
    ).run(now - 31 * day)
    await clock.advance(PRUNE_EVERY_MS - 1)
    assert.equal((await store.status()).counts.deviceCommands, 1)
    await clock.advance(1)
    assert.equal((await store.status()).counts.deviceCommands, 0)
    // Outbox rows over 30 days go too.
    const idle = new LogService(new LogOutbox(memoryLogsDb('master')), {
      registry: new FakeRegistry(),
      log: (): void => undefined,
      now: (): number => now,
    })
    idle.outbox.enqueue([
      { stream: 'system', id: 'stale', at: now - 31 * day, data: '{}' },
      { stream: 'system', id: 'fresh', at: now - day, data: '{}' },
    ])
    assert.equal(await idle.prune(), 1)
    assert.equal(idle.outbox.count(), 1)
    // A prune that fails is logged, and the next hour comes anyway.
    const broken: LogStore = {
      ...store,
      kind: 'local',
      write: async () => undefined,
      deviceCommands: store.deviceCommands.bind(store),
      sshSessions: store.sshSessions.bind(store),
      status: store.status.bind(store),
      close: store.close.bind(store),
      prune: async () => {
        throw new Error('disk full')
      },
    }
    service.useStore(broken)
    assert.equal(service.activeStore(), broken)
    await clock.advance(PRUNE_EVERY_MS)
    assert.deepEqual(lines, ['log prune: disk full'])
    await service.stop()
    assert.equal(clock.timers.length, 0)
    assert.equal(registry.listenerCount('connected'), 0)
  })

  describe('over real links, with fake engines', function () {
    this.timeout(180_000)

    it('worker and master records reach the store once, across a dropped link and a worker restart; shipping system lines is off until the master asks', async () => {
      const dir = root('logs-cluster-')
      const binary = fakeEngineBinary(path.join(dir, 'bin'))
      const c = await cluster(path.join(dir, 'cluster'), {
        engine: { binary },
        workers: [{ name: 'w1' }],
      })
      try {
        const master = c.master.master!
        const home = (name: string): string =>
          path.join(dir, 'cluster', `${name}-daemon`)
        await c.until(
          () =>
            c.master.engine?.status().state === 'running' &&
            c.workers.get('w1')!.engine?.status().state === 'running',
          30_000,
          'engines',
        )
        // Each engine got its audit directory.
        for (const [name, node] of [
          ['master', c.master],
          ['w1', c.workers.get('w1')!],
        ] as const) {
          const argv = fakeEngineStarts(home(name)).at(-1)!.argv
          assert.equal(
            argv[argv.indexOf('--audit-dir') + 1],
            path.join(node.dir, 'engine', 'audit'),
            name,
          )
        }
        const stored = async (): Promise<string[]> =>
          (
            await master.logs.activeStore().deviceCommands({ limit: 1000 })
          ).records.map((r) => r.id)
        const waitStored = async (n: number, label: string): Promise<void> => {
          const deadline = Date.now() + 20_000
          while ((await stored()).length < n) {
            if (Date.now() > deadline)
              throw new Error(`${label}: ${(await stored()).length} of ${n}`)
            await new Promise((r) => setTimeout(r, 50))
          }
        }
        let seq = 0
        const add = (name: string, count: number): void =>
          addFakeAuditRecords(
            home(name),
            Array.from({ length: count }, () => {
              seq++
              return { ...record(`${name}-spool:${seq}`), seq }
            }),
          )
        add('w1', 2)
        add('master', 1)
        await waitStored(3, 'first records')
        const w1 = c.workers.get('w1')!
        await c.until(() => w1.logOutbox.count() === 0, 10_000, 'w1 outbox')
        assert(fakeAuditAcks(home('w1')).length > 0)
        // The master away: the worker keeps its records, and sends them once it is back.
        await c.drop('w1', 50, async () => {
          add('w1', 10)
          await c.until(
            () => w1.logOutbox.count() === 10,
            10_000,
            'w1 outbox holds ten',
          )
        })
        await waitStored(13, 'after the drop')
        // The worker restarted: its pump starts from its stored mark.
        await c.stopWorker('w1')
        add('w1', 5)
        await c.startWorker({ name: 'w1' })
        await waitStored(18, 'after the restart')
        const ids = await stored()
        assert.equal(new Set(ids).size, ids.length)
        assert.equal(ids.length, 18)
        // Shipping is off: no system rows reached the master.
        assert.equal(
          (master.logs.activeStore() as LocalLogStore).droppedSystem,
          0,
        )
        const restarted = c.workers.get('w1')!
        assert.equal(restarted.systemLog.enabled(), false)
        master.logs.setShipping(true)
        await c.until(
          () => restarted.systemLog.enabled(),
          10_000,
          'shipping on',
        )
        assert.equal(c.master.systemLog.enabled(), true)
        // A new line in the worker's engine log is shipped and acknowledged.
        const delivered = restarted.logForwarder!.delivered
        const daemonLog = path.join(home('w1'), 'hub', 'run', 'daemon.log')
        mkdirSync(path.dirname(daemonLog), { recursive: true })
        appendFileSync(daemonLog, '10:00:00.000000 [INFO] shipped\n')
        await c.until(
          () =>
            restarted.logForwarder!.delivered > delivered &&
            restarted.logOutbox.count() === 0,
          20_000,
          'w1 shipped its engine line',
        )
        await c.until(
          () => (master.logs.activeStore() as LocalLogStore).droppedSystem > 0,
          20_000,
          'a system line delivered',
        )
        master.logs.setShipping(false)
        await c.until(
          () => !restarted.systemLog.enabled(),
          10_000,
          'shipping off',
        )
        // The merged method tables keep every existing method.
        const tables = (
          master.registry as unknown as {
            options: { methods: (role: 'worker' | 'host') => MethodTable }
          }
        ).options
        const worker = Object.keys(tables.methods('worker').requests ?? {})
        const host = Object.keys(tables.methods('host').requests ?? {})
        for (const name of ['stage.report', 'stage.result', 'worker.sync'])
          assert(worker.includes(name), name)
        assert(host.includes('host.sync'))
        assert(worker.includes('logs.deliver') && host.includes('logs.deliver'))
      } finally {
        await c.close()
      }
    })
  })
})

describe('The master’s logs as LogShipping’s host (logServiceHost)', function () {
  this.timeout(30_000)

  it('holds the drain until resume, pauses it between turns, swaps the store and source, and keeps LogShipping’s state in log_meta', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const service = new LogService(outbox, {
      registry: new FakeRegistry(),
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    const link: SystemLogSource = {
      kind: 'link',
      lines: async () => await Promise.resolve({ records: [] }),
    }
    service.useSystemSource(link)
    const host = logServiceHost(service, { linkSource: link })
    // Held from the start: the drain moves nothing until resume().
    service.start()
    outbox.enqueue([rowOf(1, 'spool:1')])
    await service.drain.settled()
    assert.equal(outbox.count(), 1)
    assert.deepEqual(host.queue(), { rows: 1, bytes: outbox.bytes() })
    assert(host.queue().bytes > 0)
    host.resume()
    await service.drain.settled()
    assert.equal(outbox.count(), 0)
    assert.equal((await service.local.status()).counts.deviceCommands, 1)
    // Paused: a new row waits; resumed, it is moved.
    await host.pause()
    outbox.enqueue([rowOf(2, 'spool:2')])
    await service.drain.settled()
    assert.equal(outbox.count(), 1)
    host.resume()
    await service.drain.settled()
    assert.equal(outbox.count(), 0)
    // The store and the source are the service's.
    assert.equal(host.current(), service.local)
    assert.equal(host.local(), service.local)
    const other = {
      ...service.local,
      kind: 'opensearch',
    } as unknown as LogStore
    host.useStore(other)
    assert.equal(service.activeStore(), other)
    host.useStore(host.local())
    const search: SystemLogSource = {
      kind: 'opensearch',
      lines: async () => await Promise.resolve({ records: [] }),
    }
    host.useSystemSource(search)
    assert.equal(service.systemSourceKind(), 'opensearch')
    assert.equal(host.systemSource(), search)
    assert.equal(host.linkSource(), link)
    // clearLocal empties the local tables.
    await host.clearLocal()
    assert.equal((await service.local.status()).counts.deviceCommands, 0)
    // LogShipping's state, under shipping: in log_meta; undefined deletes it.
    host.meta.set('switch', '{"phase":"copy"}')
    assert.equal(host.meta.get('switch'), '{"phase":"copy"}')
    assert.equal(outbox.meta('shipping:switch'), '{"phase":"copy"}')
    host.meta.set('switch', undefined)
    assert.equal(host.meta.get('switch'), undefined)
    await service.stop()
  })

  it('configureNodes tells each linked node, and each at its link up, to ship system lines and the tail to keep', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    const service = new LogService(outbox, {
      registry,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    const link: SystemLogSource = {
      kind: 'link',
      lines: async () => await Promise.resolve({ records: [] }),
    }
    const host = logServiceHost(service, { linkSource: link })
    const configured: unknown[] = []
    const applied: unknown[] = []
    const node = logNodeMethods({
      localTail: { apply: (flags): void => void applied.push(flags) },
    })
    const events: MethodTable = {
      events: {
        'logs.configure': (params, from): void => {
          configured.push(params)
          void node.events!['logs.configure']!(params, from)
        },
      },
    }
    const a = pair('worker', 'fp-a', service.methods(), events)
    registry.nodes.set('fp-a', { role: 'worker', link: a.master })
    service.start()
    host.configureNodes({ system: true, tailMb: 8 })
    await settle()
    assert.deepEqual(configured, [{ system: true, tailMb: 8 }])
    assert.deepEqual(applied, [{ system: true, tailMb: 8 }])
    assert.equal(service.shipsSystemLines(), true)
    // A link up gets the same flags.
    registry.emit('connected', 'fp-a', a.master)
    await settle()
    assert.deepEqual(configured.at(-1), { system: true, tailMb: 8 })
    host.configureNodes({ system: false, tailMb: 8 })
    await settle()
    assert.deepEqual(applied.at(-1), { system: false, tailMb: 8 })
    await service.stop()
  })

  it('at the send queue’s bound, logs.deliver drops and acks a batch of system lines, refuses one with records, and the outbox keeps a running row count', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    registry.nodes.set('fp-w1', { role: 'worker' })
    const service = new LogService(outbox, {
      registry,
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    let full = false
    const decisions: string[] = []
    service.bound = {
      atBound: (): boolean => full,
      decide: (stream, origin): 'drop' | 'refuse' => {
        decisions.push(`${stream} ${origin}`)
        return stream === 'system' ? 'drop' : 'refuse'
      },
    }
    const w1 = pair('worker', 'fp-w1', service.methods())
    const system = (seq: number): OutboxRow => ({
      seq,
      stream: 'system',
      id: `w1:masond:${seq}`,
      at: Date.now(),
      data: JSON.stringify({ id: `w1:masond:${seq}`, node: 'w1', text: 'x' }),
    })
    await w1.node.request('logs.deliver', { rows: [rowOf(1, 'spool:1')] })
    assert.equal(outbox.rows(), 1)
    full = true
    assert.deepEqual(
      await w1.node.request('logs.deliver', { rows: [system(2), system(3)] }),
      { acked: 3 },
    )
    assert.deepEqual(decisions, ['system node', 'system node'])
    assert.equal(outbox.rows(), 1)
    await assert.rejects(
      w1.node.request('logs.deliver', {
        rows: [system(4), rowOf(5, 'spool:5')],
      }),
      /log send queue is at its bound/,
    )
    assert.equal(outbox.rows(), 1)
    full = false
    await w1.node.request('logs.deliver', { rows: [rowOf(5, 'spool:5')] })
    assert.equal(outbox.rows(), 2)
    assert.equal(outbox.rows(), outbox.count())
    outbox.remove([1])
    assert.equal(outbox.rows(), outbox.count())
  })

  it('a node’s logs.configure without tailMb stops its tail when shipping is off, and leaves it alone when on', () => {
    const applied: unknown[] = []
    const enabled: boolean[] = []
    const methods = logNodeMethods({
      capture: {
        setEnabled: (on: boolean): void => void enabled.push(on),
      } as unknown as SystemLogCapture,
      localTail: { apply: (flags): void => void applied.push(flags) },
    })
    const configure = methods.events!['logs.configure']!
    void configure({ system: false }, undefined as unknown as Link)
    void configure({ system: true }, undefined as unknown as Link)
    void configure({ system: true, tailMb: 6 }, undefined as unknown as Link)
    assert.deepEqual(enabled, [false, true, true])
    assert.deepEqual(applied, [
      { system: false, tailMb: 0 },
      { system: true, tailMb: 6 },
    ])
  })

  it('clear stops between batches once cancelled, and keeps what it has not reached', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const service = new LogService(outbox, {
      registry: new FakeRegistry(),
      log: (): void => undefined,
      clock: new FakeClock(),
    })
    service.start()
    outbox.enqueue([1, 2, 3, 4, 5, 6].map((n) => rowOf(n, `spool:${n}`)))
    await service.drain.settled()
    assert.equal((await service.local.status()).counts.deviceCommands, 6)
    let batches = 0
    await service.local.clear(() => batches++ >= 1, 2)
    // One batch of two ran; the cancel stopped the rest.
    assert.equal((await service.local.status()).counts.deviceCommands, 4)
    await service.local.clear(undefined, 2)
    assert.equal((await service.local.status()).counts.deviceCommands, 0)
    await service.stop()
  })

  it('at the bound, a system batch’s forged rows are still counted and logged as refused', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    registry.nodes.set('fp-w1', { role: 'worker' })
    const lines: string[] = []
    const service = new LogService(outbox, {
      registry,
      log: (line): void => void lines.push(line),
      members: (): LogMember[] => [
        { name: 'm', fingerprint: 'fp-m' },
        { name: 'w1', fingerprint: 'fp-w1' },
      ],
      clock: new FakeClock(),
    })
    service.bound = {
      atBound: (): boolean => true,
      decide: (): 'drop' => 'drop',
    }
    const w1 = pair('worker', 'fp-w1', service.methods())
    const line = (seq: number, node: string): OutboxRow => ({
      seq,
      stream: 'system',
      id: `${node}:masond:${seq}`,
      at: Date.now(),
      data: JSON.stringify({ id: `${node}:masond:${seq}`, node, text: 'x' }),
    })
    assert.deepEqual(
      await w1.node.request('logs.deliver', {
        rows: [line(1, 'w1'), line(2, 'm')],
      }),
      { acked: 2 },
    )
    assert.equal(service.ingest.refused, 1)
    assert(
      lines.some((l) => /refused 1 row/.test(l)),
      lines.join('\n'),
    )
    assert.equal(outbox.rows(), 0)
  })

  it('logs.configure skips the master’s own co-worker link', async () => {
    const outbox = new LogOutbox(memoryLogsDb('master'))
    const registry = new FakeRegistry()
    const service = new LogService(outbox, {
      registry,
      log: (): void => undefined,
      self: (): string => 'fp-self',
      clock: new FakeClock(),
    })
    const got: string[] = []
    const events = (name: string): MethodTable => ({
      events: { 'logs.configure': (): void => void got.push(name) },
    })
    const self = pair('worker', 'fp-self', service.methods(), events('self'))
    const other = pair('worker', 'fp-w1', service.methods(), events('w1'))
    registry.nodes.set('fp-self', { role: 'worker', link: self.master })
    registry.nodes.set('fp-w1', { role: 'worker', link: other.master })
    service.setShipping(true, 4)
    await settle()
    assert.deepEqual(got, ['w1'])
  })
})
