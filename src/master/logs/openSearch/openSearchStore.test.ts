import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'mocha'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../../shared/api/logs.js'
import { FakeOpenSearch } from '../../../test/fakeOpenSearch.js'
import {
  LogReadError,
  type LogStore,
  type LogStoreStatus,
  type Page,
  type SystemLogSource,
} from '../store.js'
import type { OutboxRow } from '../types.js'
import { OpenSearchClient } from './client.js'
import { installIndices } from './indices.js'
import {
  OpenSearchLogStore,
  OpenSearchSystemSource,
  StoreUnavailable,
} from './openSearchStore.js'
import { BadCursor } from './query.js'
// The type-only interface files, loaded so coverage counts them (their
// imports elsewhere are erased).
import '../types.js'
import '../../../shared/api/logs.js'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 2, 12)

function command(
  i: number,
  at: number,
  extra: Partial<DeviceCommandRecord> = {},
): DeviceCommandRecord {
  return {
    id: `r:dc:${i}`,
    at: new Date(at).toISOString(),
    node: i % 2 === 0 ? 'w1' : 'w2',
    entryNode: 'm',
    deviceId: `mock-${i % 3}@w1`,
    deviceModel: 'Pixel 8',
    platform: 'android',
    leaseId: `lease-${i % 4}`,
    principal: `key:k${i % 5}`,
    clientLabel: 'test',
    clientAddress: '127.0.0.1',
    kind: 'step',
    name: 'inputText',
    argsRedacted: {
      text: `typed-${i}`,
      env: { API_HOST: 'h', API_TOKEN: { redacted: 12 } },
    },
    result: i % 7 === 0 ? 'failed' : 'ok',
    ...(i % 7 === 0 ? { error: 'element not found' } : {}),
    durationMs: i,
    flowId: `flow-${i % 2}`,
    costUsd: 0.01,
    spoolDropped: 0,
    ...extra,
  }
}

let seq = 0
function row(
  stream: OutboxRow['stream'],
  record: { id: string },
  at: number,
): OutboxRow {
  return {
    seq: ++seq,
    stream,
    id: record.id,
    at,
    data: JSON.stringify(record),
  }
}

function line(
  id: string,
  at: number,
  node: string,
  extra: Partial<SystemLogLine> = {},
): SystemLogLine {
  return {
    id,
    at: new Date(at).toISOString(),
    node,
    role: 'worker',
    source: 'engine',
    level: 'info',
    text: `line ${id}`,
    ...extra,
  }
}

function session(id: string, start: number, end?: number): SshSessionRecord {
  return {
    id,
    node: 'm',
    principal: 'key:k1',
    machine: 'machine-1',
    transport: 'websocket',
    address: '127.0.0.1',
    start: new Date(start).toISOString(),
    ...(end == null
      ? {}
      : { end: new Date(end).toISOString(), endReason: 'client' }),
    bytesIn: 1,
    bytesOut: 2,
    forwards: [{ host: '127.0.0.1', port: 22, bytes: 3 }],
  }
}

describe('OpenSearchLogStore', () => {
  let fake: FakeOpenSearch
  let client: OpenSearchClient
  let store: OpenSearchLogStore
  let source: OpenSearchSystemSource
  let retention = 30

  before(async () => {
    fake = new FakeOpenSearch()
    await fake.start()
    client = new OpenSearchClient({
      url: fake.url,
      username: fake.username,
      password: fake.password,
      caCertificate: fake.ca,
    })
    store = new OpenSearchLogStore({
      client,
      prefix: 'mason',
      retentionDays: (): number => retention,
      now: (): number => NOW,
    })
    source = new OpenSearchSystemSource(client, 'mason')
  })
  after(async () => {
    await store.close()
    await fake.close()
  })
  beforeEach(async () => {
    fake.indices.clear()
    fake.templates.clear()
    fake.policies.clear()
    fake.requests.length = 0
    fake.itemStatus = undefined
    fake.failNext = []
    fake.down = false
    retention = 30
    await installIndices(client, 'mason', 30)
    fake.requests.length = 0
  })

  it('OSS1 the interface files take every field P7 lists, a LogStore with no system member and a source of each kind', async () => {
    const full: DeviceCommandRecord = command(1, NOW)
    const fields: Array<keyof DeviceCommandRecord> = [
      'id',
      'at',
      'node',
      'entryNode',
      'deviceId',
      'deviceModel',
      'platform',
      'leaseId',
      'principal',
      'clientLabel',
      'clientAddress',
      'kind',
      'name',
      'argsRedacted',
      'result',
      'error',
      'durationMs',
      'flowId',
      'costUsd',
      'spoolDropped',
    ]
    const withError = command(7, NOW)
    for (const field of fields)
      assert(field in withError || field in full, field)
    const asStore: LogStore = store
    assert.equal(asStore.kind, 'opensearch')
    assert(!('system' in store))
    const link: SystemLogSource = {
      kind: 'link',
      lines: async (): Promise<Page<SystemLogLine>> => {
        throw new LogReadError(404, 'no node named x')
      },
    }
    const sources: SystemLogSource[] = [link, source]
    assert.deepEqual(
      sources.map((s) => s.kind),
      ['link', 'opensearch'],
    )
    await assert.rejects(
      link.lines({ node: 'x', limit: 1 }),
      (e: unknown) =>
        e instanceof LogReadError &&
        e.status === 404 &&
        e.name === 'LogReadError',
    )
    const status: LogStoreStatus = {
      store: 'local',
      retentionDays: 30,
      counts: { deviceCommands: 0, sshSessions: 0 },
    }
    assert.equal(status.store, 'local')
  })

  it('OSS2 one _bulk with _index and _id per row; all 201 resolves', async () => {
    const rows = [
      row('device_command', command(1, NOW - 1000), NOW - 1000),
      row('device_command', command(2, NOW - DAY), NOW - DAY),
      row('system', line('w1:engine:a:0', NOW, 'w1'), NOW),
    ]
    await store.write(rows)
    const bulks = fake.requests.filter((r) => r.path === '/_bulk')
    assert.equal(bulks.length, 1)
    const lines = bulks[0]!.body
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.deepEqual(lines[0], {
      index: { _index: 'mason-device-commands-2026.12.02', _id: 'r:dc:1' },
    })
    assert.deepEqual(lines[1], command(1, NOW - 1000))
    assert.deepEqual(lines[2], {
      index: { _index: 'mason-device-commands-2026.12.01', _id: 'r:dc:2' },
    })
    assert.deepEqual(lines[4], {
      index: { _index: 'mason-system-2026.12.02', _id: 'w1:engine:a:0' },
    })
    assert.deepEqual(fake.indexNames(), [
      'mason-device-commands-2026.12.01',
      'mason-device-commands-2026.12.02',
      'mason-system-2026.12.02',
    ])
    await store.write([])
    assert.equal(fake.requests.filter((r) => r.path === '/_bulk').length, 1)
  })

  it('OSS3 one 401, 403, 404, 429 or 5xx item, or a 400 that is not the document’s own, rejects the whole write; a network failure rejects; a retry replaces by id', async () => {
    const rows = [1, 2, 3].map((i) =>
      row('device_command', command(i, NOW), NOW),
    )
    const failures: Array<number | { status: number; type: string }> = [
      401,
      403,
      404,
      429,
      503,
      { status: 400, type: 'validation_exception' },
      { status: 400, type: 'index_closed_exception' },
      { status: 400, type: 'some_new_exception' },
    ]
    for (const status of failures) {
      fake.itemStatus = (
        _index,
        id,
      ): number | { status: number; type: string } | undefined =>
        id === 'r:dc:2' ? status : undefined
      await assert.rejects(
        store.write(rows),
        (e: unknown) =>
          e instanceof StoreUnavailable &&
          /did not index r:dc:2/.test(e.message),
      )
    }
    fake.itemStatus = undefined
    fake.down = true
    await assert.rejects(
      store.write(rows),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /OpenSearch is unreachable/.test(e.message),
    )
    fake.down = false
    fake.failNext = [{ status: 401 }]
    await assert.rejects(
      store.write(rows),
      /OpenSearch refused Mason's credentials/,
    )
    await store.write(rows)
    await store.write(rows)
    assert.equal(fake.docs('mason-device-commands-*').length, 3)
  })

  it('OSS4 a 400 item is counted and dropped, kept in -rejected- with its reason, and the rest resolve (D8); a failed -rejected- request or a copy item the store fails on rejects', async () => {
    const bad = {
      ...command(2, NOW),
      durationMs: 'slow',
    } as unknown as DeviceCommandRecord
    const rows = [
      row('device_command', command(1, NOW), NOW),
      row('device_command', bad, NOW),
      {
        seq: 99,
        stream: 'system' as const,
        id: 'w1:masond:1:1',
        at: NOW,
        data: 'not json',
      },
    ]
    await store.write(rows)
    assert.equal(fake.docs('mason-device-commands-*').length, 1)
    const rejected = fake.docs('mason-rejected-*')
    assert.equal(rejected.length, 2)
    const kept = rejected.find((d) => d.id === 'r:dc:2')!
    assert.equal(kept.stream, 'device_command')
    assert.equal(kept.at, new Date(NOW).toISOString())
    assert.match(
      kept.reason as string,
      /^400 mapper_parsing_exception: failed to parse field \[durationMs\] of type \[long\]/,
    )
    assert.equal(kept.data, JSON.stringify(bad))
    assert.equal(
      rejected.find((d) => d.id === 'w1:masond:1:1')!.reason,
      'the record is not a JSON object',
    )
    assert.deepEqual(
      fake.indices
        .get('mason-rejected-2026.12.02')!
        .has('device_command:r:dc:2'),
      true,
    )
    assert.equal(store.rejectedRows, 2)
    assert.equal(await store.rejectedCount(), 2)
    // The copy refused for its own values: the row can never be taken, so
    // the write still resolves and counts it, with no copy kept.
    fake.itemStatus = (index): number | undefined =>
      index.startsWith('mason-rejected-') || index.startsWith('mason-device')
        ? 400
        : undefined
    await store.write([row('device_command', command(3, NOW), NOW)])
    assert.equal(store.rejectedRows, 3)
    assert.equal(fake.docs('mason-rejected-*').length, 2)
    // A copy item the store fails on rejects and counts nothing.
    fake.itemStatus = (index): number | undefined =>
      index.startsWith('mason-rejected-')
        ? 500
        : index.startsWith('mason-device')
          ? 400
          : undefined
    await assert.rejects(
      store.write([row('device_command', command(5, NOW), NOW)]),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /did not index device_command:r:dc:5 in mason-rejected-\* \(500 /.test(
          e.message,
        ),
    )
    assert.equal(store.rejectedRows, 3)
    // The -rejected- request itself failing is the store failing: it rejects
    // and counts nothing; the retry writes the batch again and keeps the copy.
    fake.itemStatus = (index): number | undefined => {
      if (!index.startsWith('mason-device')) return undefined
      fake.failNext = [{ status: 503 }]
      return 400
    }
    const four = row('device_command', command(4, NOW), NOW)
    await assert.rejects(
      store.write([four]),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /OpenSearch is unreachable/.test(e.message),
    )
    assert.equal(store.rejectedRows, 3)
    fake.itemStatus = (index): number | undefined =>
      index.startsWith('mason-device') ? 400 : undefined
    await store.write([four])
    assert.equal(store.rejectedRows, 4)
    assert(
      fake.indices
        .get('mason-rejected-2026.12.02')!
        .has('device_command:r:dc:4'),
    )
    fake.itemStatus = undefined
  })

  it('OSS4b a command is stored under its row id; one whose record id differs, or an id OpenSearch cannot take, is counted and dropped, never sent (D8, D10)', async () => {
    const long = `w1:engine:${'x'.repeat(600)}:1`
    const rows: OutboxRow[] = [
      row('device_command', command(1, NOW), NOW),
      { ...row('device_command', command(2, NOW), NOW), id: 'r:dc:other' },
      {
        ...row('device_command', command(3, NOW), NOW),
        data: JSON.stringify({ ...command(3, NOW), id: undefined }),
      },
      row('system', line(long, NOW, 'w1'), NOW),
      { ...row('system', line('w1:engine:a:1', NOW, 'w1'), NOW), id: '' },
      row('system', line('w1:engine:a:2', NOW, 'w1'), NOW),
    ]
    const before = store.rejectedRows
    await store.write(rows)
    const bulks = fake.requests
      .filter((r) => r.path === '/_bulk')
      .map((r) =>
        r.body
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>),
      )
    assert.equal(bulks.length, 2)
    assert.deepEqual(
      bulks[0]!.filter((_, i) => i % 2 === 0),
      [
        {
          index: { _index: 'mason-device-commands-2026.12.02', _id: 'r:dc:1' },
        },
        { index: { _index: 'mason-system-2026.12.02', _id: 'w1:engine:a:2' } },
      ],
    )
    assert.deepEqual(
      fake.docs('mason-device-commands-*').map((d) => d.id),
      ['r:dc:1'],
    )
    assert.equal(store.rejectedRows - before, 4)
    const kept = fake.indices.get('mason-rejected-2026.12.02')!
    assert.equal(
      kept.get('device_command:r:dc:other')!.reason,
      "the record's id is not the row's id",
    )
    assert.equal(
      kept.get('device_command:r:dc:3')!.reason,
      "the record's id is not the row's id",
    )
    assert.equal(kept.get('system:')!.reason, 'the id is 0 bytes, not 1 to 512')
    const longCopy = [...kept.entries()].find(([, d]) => d.id === long)!
    assert.match(longCopy[0], /^system:sha256:[0-9a-f]{64}$/)
    assert.equal(longCopy[1].reason, 'the id is 612 bytes, not 1 to 512')
    // The same rows again: the copies replace themselves by id.
    await store.write(rows)
    assert.equal(kept.size, 4)
  })

  it('OSS4c a new day’s index the cluster cannot create (a 400 validation_exception on every item and on the copy) rejects the write and counts nothing (D8)', async () => {
    const shardLimit = {
      status: 400,
      type: 'validation_exception',
    }
    fake.itemStatus = (
      index,
    ): number | { status: number; type: string } | undefined =>
      index.endsWith('-2026.12.02') ? shardLimit : undefined
    const rows = [
      row('device_command', command(1, NOW), NOW),
      row('system', line('w1:engine:a:0', NOW, 'w1'), NOW),
      {
        seq: 99,
        stream: 'system' as const,
        id: 'w1:masond:1:1',
        at: NOW,
        data: 'not json',
      },
    ]
    const before = store.rejectedRows
    await assert.rejects(
      store.write(rows),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /^OpenSearch cannot take writes: it did not index r:dc:1 \(400 validation_exception/.test(
          e.message,
        ),
    )
    // Only the copy's own index failing: the row that cannot be sent stays
    // queued too.
    await assert.rejects(
      store.write([rows[2]!]),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /did not index system:w1:masond:1:1 in mason-rejected-\*/.test(
          e.message,
        ),
    )
    assert.equal(store.rejectedRows, before)
    assert.equal(fake.docs('mason-*').length, 0)
    // Once the cluster can create the index, the retry writes them.
    fake.itemStatus = undefined
    await store.write(rows)
    assert.equal(fake.docs('mason-device-commands-*').length, 1)
    assert.equal(fake.docs('mason-system-*').length, 1)
    assert.equal(store.rejectedRows, before + 1)
  })

  it('OSS5 a record older than the retention is skipped; at 90 days it is kept', async () => {
    const old = NOW - 31 * DAY
    const edge = NOW - 30 * DAY
    await store.write([
      row('device_command', command(1, old), old),
      row('device_command', command(2, edge), edge),
    ])
    assert.deepEqual(
      fake.docs('mason-device-commands-*').map((d) => d.id),
      ['r:dc:2'],
    )
    retention = 90
    await store.write([row('device_command', command(1, old), old)])
    assert.equal(fake.docs('mason-device-commands-*').length, 2)
    fake.requests.length = 0
    retention = 30
    await store.write([row('device_command', command(9, old), old)])
    assert.equal(fake.requests.length, 0)
  })

  it('OSS6 system rows are indexed: one day, the same offset in two files, both kept and both read back', async () => {
    const a = line('w1:engine:file-a:120', NOW - 2000, 'w1')
    const b = line('w1:engine:file-b:120', NOW - 1000, 'w1')
    await store.write([
      row('system', a, NOW - 2000),
      row('system', b, NOW - 1000),
    ])
    assert.equal(fake.indices.get('mason-system-2026.12.02')!.size, 2)
    const page = await source.lines({ node: 'w1', limit: 10 })
    assert.deepEqual(page.records, [b, a])
  })

  it("OSS7 a session's end goes to its start's index and replaces it", async () => {
    const start = Date.UTC(2026, 11, 1, 23, 50)
    const end = Date.UTC(2026, 11, 2, 0, 10)
    await store.write([row('ssh_session', session('s1', start), start)])
    await store.write([row('ssh_session', session('s1', start, end), end)])
    assert.deepEqual(fake.indexNames(), ['mason-ssh-2026.12.01'])
    assert.deepEqual(fake.docs('mason-ssh-*'), [session('s1', start, end)])
    const bad = {
      seq: 1,
      stream: 'ssh_session' as const,
      id: 's2',
      at: start,
      data: JSON.stringify({ ...session('s2', start), start: 'never' }),
    }
    await store.write([bad])
    assert.equal(fake.docs('mason-rejected-*').length, 1)
  })

  describe('reads', () => {
    beforeEach(async () => {
      const rows: OutboxRow[] = []
      for (let i = 0; i < 250; i++) {
        const at = NOW - i * 60_000
        rows.push(
          row(
            'device_command',
            command(
              i,
              at,
              i < 250
                ? { deviceId: i % 2 === 0 ? 'paged@w1' : 'other@w2' }
                : {},
            ),
            at,
          ),
        )
      }
      await store.write(rows)
      await store.write([
        row('ssh_session', session('open', NOW - 1000), NOW - 1000),
        row(
          'ssh_session',
          session('closed', NOW - 5000, NOW - 2000),
          NOW - 5000,
        ),
      ])
    })

    it('OSS8 each filter, since and until narrow the device commands', async () => {
      const all = (await store.deviceCommands({ limit: 1000 })).records
      assert.equal(all.length, 250)
      assert.deepEqual(
        all.slice(0, 2).map((r) => r.id),
        ['r:dc:0', 'r:dc:1'],
      )
      const check = async (
        query: Record<string, unknown>,
        keep: (r: DeviceCommandRecord) => boolean,
      ): Promise<void> => {
        const got = (
          await store.deviceCommands({ limit: 1000, ...query })
        ).records.map((r) => r.id)
        assert.deepEqual(
          got,
          all.filter(keep).map((r) => r.id),
          JSON.stringify(query),
        )
        assert(got.length > 0 && got.length < 250, JSON.stringify(query))
      }
      await check({ device: 'paged@w1' }, (r) => r.deviceId === 'paged@w1')
      await check({ principal: 'key:k1' }, (r) => r.principal === 'key:k1')
      await check({ lease: 'lease-2' }, (r) => r.leaseId === 'lease-2')
      await check({ node: 'w2' }, (r) => r.node === 'w2')
      await check({ flow: 'flow-1' }, (r) => r.flowId === 'flow-1')
      await check({ result: 'failed' }, (r) => r.result === 'failed')
      await check(
        { since: NOW - 2 * 3_600_000 },
        (r) => Date.parse(r.at) >= NOW - 2 * 3_600_000,
      )
      await check(
        { until: NOW - 3_600_000 },
        (r) => Date.parse(r.at) <= NOW - 3_600_000,
      )
      assert.deepEqual(
        (await store.deviceCommands({ kind: 'flow', limit: 10 })).records,
        [],
      )
    })

    it('OSS9 limit 100 pages the 250 records with no gap or repeat, next only when there is more', async () => {
      const ids: string[] = []
      let before: string | undefined
      let pages = 0
      do {
        const page = await store.deviceCommands({
          limit: 100,
          ...(before == null ? {} : { before }),
        })
        pages++
        ids.push(...page.records.map((r) => r.id))
        before = page.next
      } while (before != null)
      assert.equal(pages, 3)
      assert.equal(ids.length, 250)
      assert.equal(new Set(ids).size, 250)
      assert.deepEqual(
        ids,
        Array.from({ length: 250 }, (_, i) => `r:dc:${i}`),
      )
      const exact = await store.deviceCommands({
        device: 'paged@w1',
        limit: 125,
      })
      assert.equal(exact.records.length, 125)
      assert.equal(exact.next, undefined)
      await assert.rejects(
        store.deviceCommands({ before: 'garbage!', limit: 10 }),
        BadCursor,
      )
    })

    it('OSS10 SSH sessions: open=true, the cursor, and the records as written', async () => {
      assert.deepEqual(
        (await store.sshSessions({ open: true, limit: 10 })).records.map(
          (r) => r.id,
        ),
        ['open'],
      )
      const first = await store.sshSessions({ limit: 1 })
      assert.deepEqual(first.records, [session('open', NOW - 1000)])
      const second = await store.sshSessions({ limit: 1, before: first.next! })
      assert.deepEqual(second.records, [
        session('closed', NOW - 5000, NOW - 2000),
      ])
      assert.equal(second.next, undefined)
      assert.deepEqual(
        (await store.sshSessions({ machine: 'none', limit: 1 })).records,
        [],
      )
    })

    it('OSS11 status gives counts, the oldest record and the retention', async () => {
      assert.deepEqual(await store.status(), {
        store: 'opensearch',
        retentionDays: 30,
        oldest: new Date(NOW - 249 * 60_000).toISOString(),
        counts: { deviceCommands: 250, sshSessions: 2 },
      })
    })
  })

  it('OSS12 an empty cluster answers empty pages and an empty status; unreachable is StoreUnavailable', async () => {
    assert.deepEqual(await store.deviceCommands({ limit: 10 }), {
      records: [],
    })
    assert.deepEqual(await store.sshSessions({ limit: 10 }), { records: [] })
    assert.deepEqual(await store.status(), {
      store: 'opensearch',
      retentionDays: 30,
      counts: { deviceCommands: 0, sshSessions: 0 },
    })
    fake.down = true
    await assert.rejects(
      store.deviceCommands({ limit: 10 }),
      (e: unknown) =>
        e instanceof StoreUnavailable &&
        /^OpenSearch is unreachable: POST \/mason-device-commands-\*\/_search/.test(
          e.message,
        ),
    )
    await assert.rejects(store.sshSessions({ limit: 10 }), StoreUnavailable)
    await assert.rejects(store.status(), StoreUnavailable)
    await assert.rejects(store.prune(NOW), StoreUnavailable)
    fake.down = false
    fake.failNext = [{ status: 400 }]
    await assert.rejects(
      store.deviceCommands({ limit: 10 }),
      /OpenSearch refused the request/,
    )
  })

  it('OSS13 prune deletes days past the retention, keeps foreign indices and returns the count', async () => {
    const write = async (prefix: string, days: number[]): Promise<void> => {
      const other = new OpenSearchLogStore({
        client,
        prefix,
        retentionDays: (): number => 400,
        now: (): number => NOW,
      })
      for (const d of days) {
        const at = NOW - d * DAY
        await other.write([
          row('device_command', command(d, at), at),
          row('device_command', command(d + 1000, at), at),
          row('system', line(`w1:engine:f:${d}`, at, 'w1'), at),
        ])
      }
    }
    await write('mason', [0, 30, 31, 45, 60, 61])
    await write('mason-b', [0, 31, 61])
    fake.indices.set(
      'mason-device-commands-latest',
      new Map([['x', { id: 'x' }]]),
    )
    fake.indices.set('mason-logs-2025.01.01', new Map([['x', { id: 'x' }]]))
    retention = 90
    assert.equal(await store.prune(NOW), 0)
    retention = 30
    // Days 31, 45, 60, 61: two device commands and one system line each.
    assert.equal(await store.prune(NOW), 12)
    const left = fake.indexNames()
    assert(left.includes('mason-device-commands-2026.11.02'))
    assert(!left.includes('mason-device-commands-2026.11.01'))
    for (const d of ['2026.12.02', '2026.11.01', '2026.10.02'])
      assert(left.includes(`mason-b-device-commands-${d}`), d)
    assert(left.includes('mason-device-commands-latest'))
    assert(left.includes('mason-logs-2025.01.01'))
    assert.equal(await store.prune(NOW), 0)
    retention = 90
    await write('mason', [60, 61])
    assert.equal(await store.prune(NOW), 0)
  })

  describe('OpenSearchSystemSource', () => {
    beforeEach(async () => {
      const rows: OutboxRow[] = []
      for (let j = 0; j < 30; j++) {
        const at = NOW - j * 1000
        const node = j % 2 === 0 ? 'w1' : 'w2'
        rows.push(
          row(
            'system',
            line(
              `${node}:${j % 3 === 0 ? 'masond' : 'engine'}:f:${j}`,
              at,
              node,
              {
                source: j % 3 === 0 ? 'masond' : 'engine',
                text:
                  j === 4
                    ? 'restart [a*b?] done'
                    : j === 6
                      ? 'restart [axxb!] done'
                      : `request ${j} done`,
              },
            ),
            at,
          ),
        )
      }
      rows.push(row('device_command', command(1, NOW), NOW))
      await store.write(rows)
    })

    it('OSY1 has kind opensearch and filters by node, source, q, since and until on the system indices only, newest first', async () => {
      assert.equal(source.kind, 'opensearch')
      const w1 = (await source.lines({ node: 'w1', limit: 100 })).records
      assert.equal(w1.length, 15)
      assert(w1.every((l) => l.node === 'w1'))
      assert.deepEqual(
        w1.map((l) => Date.parse(l.at)),
        [...w1.map((l) => Date.parse(l.at))].sort((a, b) => b - a),
      )
      const masond = (
        await source.lines({ node: 'w1', source: 'masond', limit: 100 })
      ).records
      assert.deepEqual(
        masond.map((l) => l.id),
        [
          'w1:masond:f:0',
          'w1:masond:f:6',
          'w1:masond:f:12',
          'w1:masond:f:18',
          'w1:masond:f:24',
        ],
      )
      assert.deepEqual(
        (
          await source.lines({ node: 'w1', q: '[a*b?]', limit: 100 })
        ).records.map((l) => l.id),
        ['w1:engine:f:4'],
      )
      assert.deepEqual(
        (
          await source.lines({ node: 'w1', q: 'restart', limit: 100 })
        ).records.map((l) => l.id),
        ['w1:engine:f:4', 'w1:masond:f:6'],
      )
      assert.deepEqual(
        (
          await source.lines({
            node: 'w1',
            since: NOW - 4000,
            until: NOW - 2000,
            limit: 100,
          })
        ).records.map((l) => l.id),
        ['w1:engine:f:2', 'w1:engine:f:4'],
      )
      assert(
        fake.requests
          .filter((r) => r.path.includes('_search'))
          .every((r) => r.path.startsWith('/mason-system-*/_search')),
      )
    })

    it('OSY2 pages with the cursor; a node with no lines, never seen included, is an empty page', async () => {
      const first = await source.lines({ node: 'w2', limit: 10 })
      const second = await source.lines({
        node: 'w2',
        limit: 10,
        before: first.next!,
      })
      assert.equal(first.records.length, 10)
      assert.equal(second.records.length, 5)
      assert.equal(second.next, undefined)
      assert.equal(
        new Set([...first.records, ...second.records].map((l) => l.id)).size,
        15,
      )
      assert.deepEqual(await source.lines({ node: 'never-seen', limit: 10 }), {
        records: [],
      })
    })

    it('OSY3 unreachable, 429 and 5xx throw LogReadError 503; a bad cursor is BadCursor', async () => {
      fake.down = true
      await assert.rejects(
        source.lines({ node: 'w1', limit: 10 }),
        (e: unknown) =>
          e instanceof LogReadError &&
          e.status === 503 &&
          /^OpenSearch is unreachable: /.test(e.message),
      )
      fake.down = false
      for (const status of [429, 500, 503]) {
        fake.failNext = [{ status }]
        await assert.rejects(
          source.lines({ node: 'w1', limit: 10 }),
          (e: unknown) =>
            e instanceof LogReadError &&
            e.status === 503 &&
            /^OpenSearch is unreachable: /.test(e.message),
        )
      }
      fake.failNext = [{ status: 403 }]
      await assert.rejects(
        source.lines({ node: 'w1', limit: 10 }),
        (e: unknown) => e instanceof LogReadError && e.status === 503,
      )
      await assert.rejects(
        source.lines({ node: 'w1', limit: 10, before: '%%' }),
        BadCursor,
      )
      const broken = new OpenSearchSystemSource(
        {
          search: async () => {
            throw new TypeError('boom')
          },
        } as unknown as OpenSearchClient,
        'mason',
      )
      await assert.rejects(broken.lines({ node: 'w1', limit: 1 }), TypeError)
      assert.throws(
        () => new OpenSearchSystemSource(client, 'mason-ssh'),
        /cannot contain the word ssh/,
      )
    })
  })

  it('OSS14 reads that are not OpenSearch errors pass through; a short bulk answer rejects', async () => {
    const odd = new OpenSearchLogStore({
      client: {
        bulk: async () => [],
        search: async () => {
          throw new TypeError('boom')
        },
      } as unknown as OpenSearchClient,
      prefix: 'mason',
      retentionDays: (): number => 30,
    })
    await assert.rejects(odd.deviceCommands({ limit: 1 }), TypeError)
    await assert.rejects(
      odd.write([row('device_command', command(1, Date.now()), Date.now())]),
      /answered 0 items for 1 rows/,
    )
  })
})
