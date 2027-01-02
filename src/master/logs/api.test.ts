import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express, { type RequestHandler } from 'express'
import { after, before, describe, it } from 'mocha'
import { memoryLogsDb } from '../../node/logsDb.js'
import { LogOutbox } from '../../node/logOutbox.js'
import type { Permission, Role } from '../../shared/permissions.js'
import type { Actor } from '../roles.js'
import {
  asDeviceCommandQuery,
  asLogTime,
  asSshSessionQuery,
  asSystemLogQuery,
  DEFAULT_LIMIT,
  logsApi,
} from './api.js'
import { FakeOpenSearch } from '../../test/fakeOpenSearch.js'
import { LogService, type LogRegistry } from './ingest.js'
import { OpenSearchClient } from './openSearch/client.js'
import { OpenSearchLogStore } from './openSearch/openSearchStore.js'
import { SshSessionRecorder } from './sshSessions.js'
import {
  LogReadError,
  type SystemLogQuery,
  type SystemLogSource,
} from './store.js'
import type {
  DeviceCommandRecord,
  OutboxRow,
  SshSessionRecord,
  SystemLogLine,
} from './types.js'

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
const MINUTE = 60_000

/** No paired nodes: these tests never start the service. */
const registry: LogRegistry = {
  get: () => undefined,
  link: () => undefined,
  list: () => [],
  on: () => undefined,
  off: () => undefined,
}

/** The 250 commands of the cursor test: two devices, two principals, every kind and result. */
const commands = (): DeviceCommandRecord[] =>
  Array.from({ length: 250 }, (_, i): DeviceCommandRecord => {
    const kind = (['command', 'step', 'flow', 'install', 'lease'] as const)[
      i % 5
    ]!
    return {
      id: `spool:${String(i + 1).padStart(3, '0')}`,
      // Two records share each time, so the cursor's id tie-break counts.
      at: new Date(NOW - Math.floor(i / 2) * MINUTE).toISOString(),
      node: i % 3 === 0 ? 'w2' : 'w1',
      ...(i % 3 === 0 ? { entryNode: 'h' } : {}),
      deviceId: i % 2 === 0 ? 'w1-1@w1' : 'w1-2@w1',
      deviceModel: 'Pixel',
      platform: 'android',
      ...(i < 100 ? { leaseId: 'L1@w1' } : {}),
      principal: i % 4 === 0 ? 'key:9' : 'key:7',
      clientLabel: 'api-test',
      clientAddress: '192.0.2.10',
      kind,
      name:
        kind === 'lease' ? 'lease.acquire' : i === 0 ? 'inputText' : 'tapOn',
      argsRedacted:
        i === 0
          ? {
              text: { redacted: 5 },
              env: { API_HOST: 'h', API_TOKEN: { redacted: 6 } },
            }
          : { text: 'Login' },
      result: i % 50 === 7 ? 'refused' : 'ok',
      durationMs: i,
      ...(i < 3 ? { flowId: 'flow-1' } : {}),
    }
  })

const sessions = (): SshSessionRecord[] => [
  {
    id: 's1',
    node: 'm',
    principal: 'key:7',
    machine: 'mac-1',
    transport: 'websocket',
    address: '192.0.2.20',
    start: new Date(NOW - 10 * MINUTE).toISOString(),
    end: new Date(NOW - 9 * MINUTE).toISOString(),
    endReason: 'client',
    bytesIn: 10,
    bytesOut: 20,
    forwards: [{ host: '127.0.0.1', port: 5432, bytes: 5 }],
  },
  {
    id: 's2',
    node: 'm',
    principal: 'stage:r1/test',
    machine: 'mac-2',
    transport: 'stage',
    start: new Date(NOW - 5 * MINUTE).toISOString(),
    bytesIn: 0,
    bytesOut: 0,
    forwards: [],
  },
]

const rowsOf = (
  stream: 'device_command' | 'ssh_session',
  records: Array<DeviceCommandRecord | SshSessionRecord>,
): OutboxRow[] =>
  records.map((record, i) => ({
    seq: i + 1,
    stream,
    id: record.id,
    at: Date.parse('at' in record ? record.at : record.start),
    data: JSON.stringify(record),
  }))

const line = (n: number): SystemLogLine => ({
  id: `w1:masond:r${n}`,
  at: new Date(NOW - n * 1000).toISOString(),
  node: 'w1',
  role: 'worker',
  source: 'masond',
  text: `line ${n}`,
})

/** A fake system-log source: what it was asked, and its own answers. */
class FakeSource implements SystemLogSource {
  readonly asked: SystemLogQuery[] = []
  constructor(readonly kind: 'link' | 'opensearch') {}
  async lines(query: SystemLogQuery): Promise<{
    records: SystemLogLine[]
    next?: string
  }> {
    this.asked.push(query)
    if (query.node === 'nowhere')
      throw new LogReadError(404, `unknown node ${query.node}`)
    if (query.node === 'away')
      throw new LogReadError(503, `node ${query.node} is not connected`)
    if (query.node === 'broken') throw new Error('source broke')
    return { records: [line(1), line(2)], next: `${this.kind}-next` }
  }
}

interface Reply {
  status: number
  // Answers are read field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any
}

describe('/api/v2/logs: audit.read, the queries, the cursor and the system-log seam', function () {
  let server: Server
  let base: string
  let service: LogService

  /** The caller as headers: a role and, for a listed key, its permission list. */
  const as = (
    role: Role,
    permissions?: Permission[],
  ): Record<string, string> => ({
    'x-role': role,
    ...(permissions == null ? {} : { 'x-permissions': permissions.join(',') }),
  })
  const manager = as('manager')

  const get = async (
    route: string,
    headers: Record<string, string> = manager,
    method = 'GET',
  ): Promise<Reply> => {
    const response = await fetch(`${base}/api/v2/logs${route}`, {
      method,
      headers,
    })
    const text = await response.text()
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    return { status: response.status, json }
  }

  before(async () => {
    service = new LogService(new LogOutbox(memoryLogsDb('master')), {
      registry,
      log: (): void => undefined,
      now: (): number => NOW,
    })
    await service.activeStore().write(rowsOf('device_command', commands()))
    await service.activeStore().write(rowsOf('ssh_session', sessions()))
    service.outbox.enqueue([
      { stream: 'system', id: 'pending', at: NOW, data: '{}' },
    ])
    const authenticate: RequestHandler = (req, res, next) => {
      const role = req.get('x-role') as Role | undefined
      if (role == null) {
        res.status(401).json({ error: 'An API key is required' })
        return
      }
      const listed = req.get('x-permissions')
      const actor: Actor = {
        role,
        keyId: 't',
        label: 'key:t',
        scopes: { projects: [], branches: [] },
        ...(listed == null
          ? {}
          : { permissions: listed.split(',') as Permission[] }),
      }
      res.locals.actor = actor
      next()
    }
    const app = express()
    app.use(logsApi({ logs: service, authenticate, now: (): number => NOW }))
    app.use((_req, res) => {
      res.status(404).json({ error: 'not here' })
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(async () => {
    await new Promise((resolve) => server?.close(resolve))
  })

  it('reads a time as ISO 8601 or a span back from now, and nothing else', () => {
    assert.equal(asLogTime('30m', NOW), NOW - 30 * MINUTE)
    assert.equal(asLogTime('2h', NOW), NOW - 120 * MINUTE)
    assert.equal(asLogTime('7d', NOW), NOW - 7 * 24 * 60 * MINUTE)
    assert.equal(
      asLogTime('2026-12-01T10:00:00Z'),
      Date.parse('2026-12-01T10:00:00Z'),
    )
    assert.equal(
      asLogTime('2026-12-01T10:00:00.250+02:00'),
      Date.parse('2026-12-01T08:00:00.250Z'),
    )
    assert.equal(asLogTime('2026-12-01'), Date.parse('2026-12-01'))
    assert.ok(asLogTime('5m') <= Date.now())
    for (const bad of ['', '5', '5s', '-5m', 'yesterday', '2026-13-45', '1e3'])
      assert.throws(() => asLogTime(bad, NOW), /not a time/, bad)
  })

  it('parses each route’s query strictly: known fields, once, as text, in range', () => {
    assert.deepEqual(asDeviceCommandQuery({}, NOW), { limit: DEFAULT_LIMIT })
    assert.deepEqual(
      asDeviceCommandQuery(
        {
          device: 'w1-1@w1',
          principal: 'key:7',
          lease: 'L1@w1',
          node: 'w1',
          kind: 'step',
          flow: 'f',
          result: 'ok',
          since: '30m',
          until: '2026-12-02T11:59:00Z',
          before: 'abc',
          limit: '1000',
        },
        NOW,
      ),
      {
        device: 'w1-1@w1',
        principal: 'key:7',
        lease: 'L1@w1',
        node: 'w1',
        kind: 'step',
        flow: 'f',
        result: 'ok',
        since: NOW - 30 * MINUTE,
        until: NOW - MINUTE,
        before: 'abc',
        limit: 1000,
      },
    )
    assert.deepEqual(
      asSshSessionQuery({ open: 'true', machine: 'mac-1', limit: '1' }, NOW),
      { machine: 'mac-1', open: true, limit: 1 },
    )
    assert.deepEqual(asSshSessionQuery({ open: 'false' }, NOW), { limit: 100 })
    assert.deepEqual(
      asSystemLogQuery({ node: 'w1', source: 'engine', q: 'listening' }, NOW),
      { node: 'w1', source: 'engine', q: 'listening', limit: 100 },
    )
    const refused: Array<[() => unknown, RegExp]> = [
      [
        (): unknown => asDeviceCommandQuery({ nope: '1' }),
        /Unknown query field nope/,
      ],
      [
        (): unknown => asDeviceCommandQuery({ kind: 'reboot' }),
        /Invalid kind: one of/,
      ],
      [
        (): unknown => asDeviceCommandQuery({ result: 'fine' }),
        /Invalid result/,
      ],
      [
        (): unknown => asDeviceCommandQuery({ device: ['a', 'b'] }),
        /Give device once/,
      ],
      [(): unknown => asDeviceCommandQuery({ device: '' }), /Invalid device/],
      [
        (): unknown => asDeviceCommandQuery({ device: 'a\nb' }),
        /Invalid device/,
      ],
      [
        (): unknown => asDeviceCommandQuery({ node: 'n'.repeat(65) }),
        /Invalid node/,
      ],
      [(): unknown => asDeviceCommandQuery({ since: 'soon' }), /Invalid since/],
      [
        (): unknown => asDeviceCommandQuery({ limit: '0' }),
        /Invalid limit: 1 to 1000/,
      ],
      [(): unknown => asDeviceCommandQuery({ limit: '1001' }), /Invalid limit/],
      [(): unknown => asDeviceCommandQuery({ limit: '-1' }), /Invalid limit/],
      [(): unknown => asDeviceCommandQuery({ limit: '1.5' }), /Invalid limit/],
      [(): unknown => asSshSessionQuery({ open: 'yes' }), /Invalid open/],
      [
        (): unknown => asSshSessionQuery({ device: 'x' }),
        /Unknown query field/,
      ],
      [(): unknown => asSystemLogQuery({}), /node is required/],
      [
        (): unknown => asSystemLogQuery({ node: 'w1', source: 'x' }),
        /Invalid source/,
      ],
      [
        (): unknown => asSystemLogQuery({ node: 'w1', kind: 'x' }),
        /Unknown query/,
      ],
    ]
    for (const [parse, message] of refused) assert.throws(parse, message)
  })

  it('each route needs testDevices.read and audit.read: a tester, a developer and a listed manager without it are 403', async () => {
    const routes = [
      '/device-commands',
      '/ssh-sessions',
      '/system?node=w1',
      '/status',
    ]
    service.useSystemSource(new FakeSource('link'))
    for (const route of routes) {
      for (const [who, status] of [
        [as('tester'), 403],
        [as('developer'), 403],
        [as('manager', ['testDevices.read', 'testDevices.lease']), 403],
        [as('manager', ['audit.read']), 403],
        [as('manager', ['testDevices.read', 'audit.read']), 200],
        [as('manager'), 200],
        [as('admin'), 200],
        [{}, 401],
      ] as const) {
        const reply = await get(route, who)
        assert.equal(reply.status, status, `${route} ${JSON.stringify(who)}`)
        if (status === 403)
          assert.match(reply.json.error, /(audit|testDevices)\.read|role/)
      }
    }
    // A write is no route of these.
    assert.equal((await get('/status', manager, 'POST')).status, 404)
  })

  it('device-commands: each filter narrows, newest first, and the cursor pages through 250 with no gap or repeat', async () => {
    const all = commands()
    const ids = async (query: string): Promise<string[]> => {
      const reply = await get(`/device-commands?limit=1000&${query}`)
      assert.equal(reply.status, 200, JSON.stringify(reply.json))
      return (reply.json.records as DeviceCommandRecord[]).map((r) => r.id)
    }
    const expect = (keep: (r: DeviceCommandRecord) => boolean): string[] =>
      all
        .filter(keep)
        .sort((a, b) =>
          a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1,
        )
        .map((r) => r.id)
    const filters: Array<[string, (r: DeviceCommandRecord) => boolean]> = [
      ['device=w1-2%40w1', (r): boolean => r.deviceId === 'w1-2@w1'],
      ['principal=key%3A9', (r): boolean => r.principal === 'key:9'],
      ['lease=L1%40w1', (r): boolean => r.leaseId === 'L1@w1'],
      ['node=w2', (r): boolean => r.node === 'w2'],
      ['kind=flow', (r): boolean => r.kind === 'flow'],
      ['kind=lease', (r): boolean => r.kind === 'lease'],
      ['flow=flow-1', (r): boolean => r.flowId === 'flow-1'],
      ['result=refused', (r): boolean => r.result === 'refused'],
      ['since=10m', (r): boolean => Date.parse(r.at) >= NOW - 10 * MINUTE],
      [
        'until=2026-12-02T11%3A00%3A00Z',
        (r): boolean => Date.parse(r.at) <= NOW - 60 * MINUTE,
      ],
      [
        'device=w1-1%40w1&kind=step&since=2h',
        (r): boolean =>
          r.deviceId === 'w1-1@w1' &&
          r.kind === 'step' &&
          Date.parse(r.at) >= NOW - 120 * MINUTE,
      ],
    ]
    for (const [query, keep] of filters) {
      const want = expect(keep)
      assert(want.length > 0 && want.length < all.length, query)
      assert.deepEqual(await ids(query), want, query)
    }
    assert.deepEqual(await ids('device=w9-1%40w9'), [])
    // The whole record comes back, the lengths of the typed text and the secret as stored.
    const flow = (await get('/device-commands?flow=flow-1')).json
      .records as DeviceCommandRecord[]
    assert.deepEqual(
      flow.find((r) => r.id === all[0]!.id),
      all[0],
    )
    // Pages of 100: every id once, in order, the last page without next.
    const seen: string[] = []
    let next: string | undefined
    let pages = 0
    do {
      const reply = await get(
        `/device-commands?limit=100${next == null ? '' : `&before=${encodeURIComponent(next)}`}`,
      )
      assert.equal(reply.status, 200)
      seen.push(...reply.json.records.map((r: DeviceCommandRecord) => r.id))
      next = reply.json.next
      pages++
    } while (next != null)
    assert.equal(pages, 3)
    assert.deepEqual(
      seen,
      expect(() => true),
    )
    assert.equal(new Set(seen).size, 250)
    // The default page is 100.
    const page = await get('/device-commands')
    assert.equal(page.json.records.length, DEFAULT_LIMIT)
    assert.equal(typeof page.json.next, 'string')
    // A malformed or foreign cursor, an unknown field or a bad value: 400.
    for (const bad of [
      'before=not-a-cursor',
      `before=${Buffer.from('x:y').toString('base64url')}`,
      'kind=reboot',
      'limit=0',
      'since=tomorrow',
      'colour=red',
    ]) {
      const reply = await get(`/device-commands?${bad}`)
      assert.equal(reply.status, 400, bad)
      assert.equal(typeof reply.json.error, 'string')
    }
  })

  it('ssh-sessions: principal, machine, open and time filters, and the cursor', async () => {
    const ids = async (query: string): Promise<string[]> =>
      (await get(`/ssh-sessions?${query}`)).json.records.map(
        (r: SshSessionRecord) => r.id,
      )
    assert.deepEqual(await ids(''), ['s2', 's1'])
    assert.deepEqual(await ids('open=true'), ['s2'])
    assert.deepEqual(await ids('principal=key%3A7'), ['s1'])
    assert.deepEqual(await ids('machine=mac-2'), ['s2'])
    assert.deepEqual(await ids('since=6m'), ['s2'])
    assert.deepEqual(await ids('until=6m'), ['s1'])
    // U2.6: since bounds the start, not the end (s1 ended after this time).
    assert.deepEqual(
      await ids(
        `since=${encodeURIComponent(new Date(NOW - 9.5 * MINUTE).toISOString())}`,
      ),
      ['s2'],
    )
    const first = await get('/ssh-sessions?limit=1')
    assert.deepEqual(first.json.records, [sessions()[1]])
    const second = await get(
      `/ssh-sessions?limit=1&before=${encodeURIComponent(first.json.next)}`,
    )
    assert.deepEqual(second.json, { records: [sessions()[0]] })
    assert.equal((await get('/ssh-sessions?open=1')).status, 400)
  })

  it('system reads only through LogService.systemLines: a swapped source serves the route unchanged, with its own statuses', async () => {
    const link = new FakeSource('link')
    const search = new FakeSource('opensearch')
    service.useSystemSource(link)
    const first = await get(
      '/system?node=w1&source=engine&q=listening&since=2026-12-02T11%3A00%3A00Z&limit=5',
    )
    assert.equal(first.status, 200)
    assert.deepEqual(first.json, {
      records: [line(1), line(2)],
      next: 'link-next',
    })
    assert.deepEqual(link.asked.at(-1), {
      node: 'w1',
      source: 'engine',
      q: 'listening',
      since: NOW - 60 * MINUTE,
      limit: 5,
    })
    // The route asks the service, which asks the active source.
    const asked: SystemLogQuery[] = []
    const systemLines = service.systemLines.bind(service)
    service.systemLines = async (
      query,
    ): ReturnType<LogService['systemLines']> => {
      asked.push(query)
      return await systemLines(query)
    }
    try {
      service.useSystemSource(search)
      const swapped = await get('/system?node=w1&before=cursor&limit=2')
      assert.deepEqual(swapped.json, {
        records: [line(1), line(2)],
        next: 'opensearch-next',
      })
      assert.deepEqual(asked, [{ node: 'w1', before: 'cursor', limit: 2 }])
      assert.deepEqual(search.asked.at(-1), asked[0])
      for (const [node, status, message] of [
        ['nowhere', 404, 'unknown node nowhere'],
        ['away', 503, 'node away is not connected'],
        ['broken', 400, 'source broke'],
      ] as const) {
        const reply = await get(`/system?node=${node}`)
        assert.equal(reply.status, status, node)
        assert.deepEqual(reply.json, { error: message })
      }
      assert.equal(
        (await get('/status')).json.systemSource,
        'opensearch',
        'status names the active source',
      )
      // Back to the link source.
      service.useSystemSource(link)
      const back = await get('/system?node=w1')
      assert.equal(back.json.next, 'link-next')
      assert.equal((await get('/status')).json.systemSource, 'link')
    } finally {
      service.systemLines = systemLines
    }
    // The query is checked before any source is asked.
    const count = link.asked.length
    assert.equal((await get('/system')).status, 400)
    assert.equal((await get('/system?node=w1&limit=5000')).status, 400)
    assert.equal(link.asked.length, count)
  })

  it('status: the local store, 30 days, the oldest record, the counts, the master’s outbox and the source', async () => {
    service.useSystemSource(new FakeSource('link'))
    const status = await get('/status')
    assert.equal(status.status, 200)
    assert.deepEqual(status.json, {
      store: 'local',
      retentionDays: 30,
      oldest: new Date(NOW - 124 * MINUTE).toISOString(),
      counts: { deviceCommands: 250, sshSessions: 2 },
      outbox: { master: 1 },
      systemSource: 'link',
    })
    assert.equal((await get('/status?x=1')).status, 400)
    // With no source set the status still names the link source.
    const idle = new LogService(new LogOutbox(memoryLogsDb('master')), {
      registry,
      log: (): void => undefined,
    })
    const app = express()
    app.use(
      logsApi({
        logs: idle,
        authenticate: (_req, res, next) => {
          res.locals.actor = { role: 'admin', label: 'local operator' }
          next()
        },
      }),
    )
    const other = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => other.once('listening', resolve))
    try {
      const port = (other.address() as AddressInfo).port
      const reply = await fetch(`http://127.0.0.1:${port}/api/v2/logs/status`)
      const json = (await reply.json()) as Record<string, unknown>
      assert.equal(json.systemSource, 'link')
      assert.deepEqual(json.counts, { deviceCommands: 0, sshSessions: 0 })
      assert.equal(json.oldest, undefined)
      const lines = await fetch(
        `http://127.0.0.1:${port}/api/v2/logs/system?node=w1&since=1d`,
      )
      assert.equal(lines.status, 503)
      assert.deepEqual(await lines.json(), {
        error: 'No system-log source is active',
      })
    } finally {
      await new Promise((resolve) => other.close(resolve))
    }
  })
})

describe('/api/v2/logs/ssh-sessions with OpenSearch in use', function () {
  this.timeout(30_000)

  it('U2.5 a recorded session drains into mason-ssh-<day> under its id, and the route reads it back', async () => {
    const fake = new FakeOpenSearch()
    await fake.start()
    const service = new LogService(new LogOutbox(memoryLogsDb('master')), {
      registry,
      log: (): void => undefined,
      now: (): number => NOW,
      drainTickMs: 10,
    })
    const store = new OpenSearchLogStore({
      client: new OpenSearchClient({
        url: fake.url,
        username: fake.username,
        password: fake.password,
        caCertificate: fake.ca,
      }),
      prefix: 'mason',
      retentionDays: (): number => 30,
      now: (): number => NOW,
    })
    service.useStore(store)
    const app = express()
    app.use(
      logsApi({
        logs: service,
        authenticate: (_req, res, next) => {
          res.locals.actor = {
            role: 'manager',
            keyId: 't',
            label: 'key:t',
            scopes: { projects: [], branches: [] },
          } satisfies Actor
          next()
        },
        now: (): number => NOW,
      }),
    )
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    try {
      const recorder = new SshSessionRecorder({
        outbox: service.outbox,
        node: (): string => 'm',
      })
      const session = {
        id: 'ssh-0123456789ab',
        principal: 'key:7',
        machine: 'tm-abcdef2345',
        transport: 'websocket' as const,
        address: '192.0.2.20',
        start: NOW - 2 * MINUTE,
        bytesIn: 0,
        bytesOut: 0,
        forwards: [],
      }
      recorder.sessionStart(session)
      recorder.sessionEnd({
        ...session,
        end: NOW - MINUTE,
        bytesIn: 10,
        bytesOut: 20,
        forwards: [{ host: '127.0.0.1', port: 22, bytes: 5 }],
      })
      service.drain.start()
      const end = Date.now() + 10_000
      while (service.outbox.rows() > 0) {
        if (Date.now() > end) throw new Error('Timed out: the drain')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await service.drain.stop()
      assert.deepEqual(fake.indexNames(), ['mason-ssh-2026.12.02'])
      const docs = fake.docs('mason-ssh-*')
      assert.deepEqual(
        docs.map((doc) => doc.id),
        ['ssh-0123456789ab'],
      )
      const port = (server.address() as AddressInfo).port
      const response = await fetch(
        `http://127.0.0.1:${port}/api/v2/logs/ssh-sessions?machine=tm-abcdef2345`,
      )
      assert.equal(response.status, 200)
      const read = (await response.json()) as { records: SshSessionRecord[] }
      assert.deepEqual(read.records, [
        {
          id: 'ssh-0123456789ab',
          node: 'm',
          principal: 'key:7',
          machine: 'tm-abcdef2345',
          transport: 'websocket',
          address: '192.0.2.20',
          start: new Date(NOW - 2 * MINUTE).toISOString(),
          end: new Date(NOW - MINUTE).toISOString(),
          bytesIn: 10,
          bytesOut: 20,
          forwards: [{ host: '127.0.0.1', port: 22, bytes: 5 }],
        },
      ])
    } finally {
      await new Promise((resolve) => server.close(resolve))
      await store.close()
      await fake.close()
    }
  })
})
