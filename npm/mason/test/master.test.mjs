// MasonMaster against an https fake of the master's routes with a
// self-signed key: what each method sends, the errors it answers, what is
// sent again, downloads, and how aborts and close() settle calls.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import * as dns from 'node:dns'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, afterEach, describe, test } from 'node:test'

import { MasonMaster, isMasonError } from '../dist/esm/index.js'
import {
  Transport,
  certificatePin,
  isRefused,
  isRetryableError,
} from '../dist/esm/transport.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-master-'))
delete process.env.MASON_HOLDER
const KEY = 'master-api-key'
/** Bigger than the sockets' buffers, so a held body keeps its connection. */
const CHUNK = Buffer.alloc(64 * 1024, 7)

/**
 * A self-signed P-256 certificate for 127.0.0.1, with its pin. Each has a
 * subject of its own, by which OpenSSL looks a trust root up.
 */
function selfSigned(name) {
  const key = path.join(tmp, `${name}-key.pem`)
  const cert = path.join(tmp, `${name}-cert.pem`)
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-subj',
      `/CN=${name}.test`,
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
    ],
    { stdio: 'ignore' },
  )
  const pem = fs.readFileSync(cert)
  return {
    key: fs.readFileSync(key),
    cert: pem,
    certPath: cert,
    pin: certificatePin(new X509Certificate(pem).raw),
  }
}
const pair = selfSigned('master')
const other = selfSigned('other')

/** A call that never settles fails its tests instead of hanging the run. */
const LIMIT = { timeout: 60_000 }

/** Errors nobody handled: none may come, whatever a test aborts. */
const stray = []
const onStray = (err) => stray.push(err)
process.on('unhandledRejection', onStray)
process.on('uncaughtException', onStray)

/** What each test opened, closed after it. */
let cleanups = []
afterEach(async () => {
  for (const f of cleanups.reverse()) await f()
  cleanups = []
  await wait(5)
  assert.deepEqual(stray.splice(0), [])
})
after(() => {
  process.off('unhandledRejection', onStray)
  process.off('uncaughtException', onStray)
  fs.rmSync(tmp, { recursive: true, force: true })
})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what, done, ms = 5000) {
  for (const end = Date.now() + ms; !done(); await wait(5))
    if (Date.now() > end) assert.fail(`waited ${ms}ms: ${what}`)
}

/** Start a server on 127.0.0.1, tracking its open sockets and their peak. */
async function listen(server, scheme) {
  const sockets = new Set()
  const state = { sockets, peak: 0 }
  server.on('connection', (socket) => {
    sockets.add(socket)
    state.peak = Math.max(state.peak, sockets.size)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('tlsClientError', () => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const stop = () => {
    for (const s of sockets) s.destroy()
    return new Promise((resolve) => server.close(() => resolve()))
  }
  cleanups.push(stop)
  return Object.assign(state, {
    server,
    stop,
    port: server.address().port,
    url: `${scheme}://127.0.0.1:${server.address().port}`,
  })
}

/**
 * A fake: `answer(req, res, record)` answers each request, whose method,
 * url, headers and parsed body are in `seen`.
 */
async function fake(answer, { tls = pair, plain = false } = {}) {
  const seen = []
  const handler = (req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: text === '' ? undefined : JSON.parse(text),
      }
      seen.push(record)
      answer(req, res, record)
    })
  }
  const server = plain
    ? http.createServer(handler)
    : https.createServer({ key: tls.key, cert: tls.cert }, handler)
  return Object.assign(await listen(server, plain ? 'http' : 'https'), { seen })
}

/** A server that accepts connections and never answers a TLS handshake. */
const silent = () =>
  listen(
    net.createServer((socket) => socket.resume()),
    'https',
  )

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

/**
 * A client of a fake, pinned unless told otherwise, closed after the test.
 * It has no holder session unless asked, so `seen` holds its calls alone.
 */
function connect(server, opts = {}) {
  const trust = 'ca' in opts || 'pin' in opts ? {} : { pin: pair.pin }
  const master = MasonMaster.connect({
    url: server.url,
    token: KEY,
    retryDelays: [],
    holderSession: false,
    ...trust,
    ...opts,
  })
  cleanups.push(() => master.close())
  return master
}

/** The same with a shorter request limit, which `connect` does not offer. */
function connectLimited(server, limit, opts = {}) {
  const { retryDelays = [], signal, ...trust } = opts
  const given = Object.keys(trust).length > 0 ? trust : { pin: pair.pin }
  const master = new MasonMaster(
    new Transport({
      url: server.url,
      token: KEY,
      retryDelays,
      bounded: true,
      ...given,
    }),
    { ca: trust.ca, retryDelays, signal },
    limit,
  )
  cleanups.push(() => master.close())
  return master
}

const rejectsWith = (promise, code, check = () => {}) =>
  assert.rejects(promise, (err) => {
    assert.ok(isMasonError(err, code), `${code}, got ${err}`)
    check(err)
    return true
  })

/** Watch a promise: `outcome` is 'ok', an error's code, or undefined while pending. */
function watch(promise) {
  const w = { outcome: undefined, value: undefined, error: undefined }
  w.settled = promise.then(
    (value) => Object.assign(w, { outcome: 'ok', value }),
    (error) => Object.assign(w, { outcome: error.code ?? error.name, error }),
  )
  return w
}
const outcomes = (list) => list.map((w) => w.outcome)
const times = (n, value) => Array(n).fill(value)

/**
 * All an error holds, as text: its own properties, hidden ones included, its
 * causes and whatever they hold, with bytes read as text.
 */
function shown(err) {
  const seen = new Set()
  const read = (value) => {
    if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
    if (Object(value) !== value) return String(value)
    if (seen.has(value)) return ''
    seen.add(value)
    return Object.getOwnPropertyNames(value)
      .map((name) => `${name}: ${read(value[name])}`)
      .join('\n')
  }
  return read(err)
}

/** An answer sent as these bytes, whatever they are, which ends the connection. */
const raw = (text) => (req) => req.socket.end(text)

/**
 * Run `body` with every name resolving to `addresses`, all of them tried
 * (Node 18 tries one unless told to). Answers the number of lookups.
 */
async function withAddresses(addresses, body) {
  const { lookup } = dns.default
  const tryAll = net.getDefaultAutoSelectFamily()
  let lookups = 0
  dns.default.lookup = (_name, opts, cb) => {
    lookups++
    const found = addresses.map((address) => ({
      address,
      family: net.isIP(address),
    }))
    if (opts.all) cb(null, found)
    else cb(null, found.at(-1).address, found.at(-1).family)
  }
  net.setDefaultAutoSelectFamily(true)
  try {
    await body()
  } finally {
    dns.default.lookup = lookup
    net.setDefaultAutoSelectFamily(tryAll)
  }
  return lookups
}

const partFiles = (dir) =>
  fs.readdirSync(dir).filter((name) => name.includes('.part-'))
const folder = () => fs.mkdtempSync(path.join(tmp, 'dl-'))

describe('requests', () => {
  const RUN = { id: 'r1', status: 'queued', params: {}, stages: [] }
  const CASES = [
    {
      name: 'runs.request',
      call: (m) =>
        m.runs.request(
          {
            project: 'phones',
            workflow: 'build',
            params: { seat: '1' },
            appId: 'com.example.phones',
          },
          { requestId: 'req-1' },
        ),
      method: 'POST',
      url: '/api/v2/runs',
      body: {
        project: 'phones',
        workflow: 'build',
        params: { seat: '1' },
        appId: 'com.example.phones',
      },
      answer: { ...RUN, appId: 'com.example.phones' },
    },
    {
      name: 'runs.get',
      call: (m) => m.runs.get('a/b c'),
      url: '/api/v2/runs/a%2Fb%20c',
      answer: RUN,
    },
    {
      name: 'runs.list',
      call: (m) => m.runs.list(),
      url: '/api/v2/runs',
      answer: [RUN],
    },
    {
      name: 'runs.list with a query',
      call: (m) =>
        m.runs.list({ project: 'phones', branch: 'feature/a&b', limit: 5 }),
      url: '/api/v2/runs?project=phones&branch=feature%2Fa%26b&limit=5',
      answer: [],
    },
    {
      name: 'builds.list, latest',
      call: (m) =>
        m.builds.list({ project: 'phones', variant: 'e2e', latest: true }),
      url: '/api/v2/builds?project=phones&variant=e2e&latest=1',
      answer: [{ id: 41 }],
    },
    {
      name: 'builds.list, the default variant',
      call: (m) =>
        m.builds.list({ variant: '', latest: false, run: undefined }),
      url: '/api/v2/builds?variant=',
      answer: [],
    },
    {
      name: 'projects.list',
      call: (m) => m.projects.list(),
      url: '/api/v2/projects',
      answer: [{ slug: 'phones' }],
    },
    {
      name: 'secrets.list',
      call: (m) => m.secrets.list('phones?'),
      url: '/api/v2/projects/phones%3F/secrets',
      answer: [{ id: 14 }],
    },
    {
      name: 'secrets.get',
      call: (m) => m.secrets.get('phones', 14),
      url: '/api/v2/projects/phones/secrets/14',
      answer: { value: 'v' },
    },
    {
      name: 'testMachines.create',
      call: (m) => m.testMachines.create({ ttlMinutes: 5, purpose: 'e2e' }),
      method: 'POST',
      url: '/api/v2/test-machines',
      body: { ttlMinutes: 5, purpose: 'e2e' },
      status: 201,
      answer: { id: 'tm-1' },
    },
    {
      name: 'testMachines.get',
      call: (m) => m.testMachines.get('tm-1'),
      url: '/api/v2/test-machines/tm-1',
      answer: { id: 'tm-1' },
    },
    {
      name: 'testMachines.list',
      call: (m) => m.testMachines.list(),
      url: '/api/v2/test-machines',
      answer: [],
    },
    {
      name: 'testMachines.delete',
      call: (m) => m.testMachines.delete('tm-1'),
      method: 'DELETE',
      url: '/api/v2/test-machines/tm-1',
      status: 202,
      answer: { id: 'tm-1', state: 'destroying' },
    },
    {
      name: 'testMachines.keep',
      call: (m) => m.testMachines.keep('tm/1'),
      method: 'POST',
      url: '/api/v2/test-machines/tm%2F1/keep',
      answer: { id: 'tm/1', state: 'ready' },
    },
    {
      name: 'testMachines.logs',
      call: (m) => m.testMachines.logs('tm-1'),
      url: '/api/v2/test-machines/tm-1/logs',
      answer: { state: 'ready', chunks: [], done: true },
    },
    {
      name: 'testMachines.snapshot',
      call: (m) => m.testMachines.snapshot('tm-1', { name: 's', mode: 'stop' }),
      method: 'POST',
      url: '/api/v2/test-machines/tm-1/snapshots',
      body: { name: 's', mode: 'stop' },
      status: 202,
      answer: { id: 'ts-1' },
    },
    {
      name: 'addresses.list',
      call: (m) => m.addresses.list(),
      url: '/api/v2/addresses',
      answer: { pairs: [{ name: 'a.test' }] },
      want: [{ name: 'a.test' }],
    },
    {
      name: 'addresses.list, available',
      call: (m) => m.addresses.list({ available: true }),
      url: '/api/v2/addresses?available=1',
      answer: { pairs: [] },
      want: [],
    },
    {
      name: 'snapshots.get',
      call: (m) => m.snapshots.get('ts 1'),
      url: '/api/v2/snapshots/ts%201',
      answer: { id: 'ts-1' },
    },
  ]
  for (const c of CASES)
    test(c.name, async () => {
      const s = await fake((_req, res) => json(res, c.status ?? 200, c.answer))
      assert.deepEqual(await c.call(connect(s)), c.want ?? c.answer)
      assert.equal(s.seen.length, 1)
      const [r] = s.seen
      assert.equal(r.method, c.method ?? 'GET')
      assert.equal(r.url, c.url)
      assert.deepEqual(r.body, c.body)
      assert.equal(r.headers.authorization, `Bearer ${KEY}`)
      assert.equal(
        r.headers['x-maestro-request-id'],
        c.name === 'runs.request' ? 'req-1' : undefined,
      )
    })

  test('a bad path segment, requestId or stall limit is a TypeError and sends nothing', async () => {
    const s = await fake((_req, res) => json(res, 200, {}))
    const m = connect(s)
    for (const call of [
      () => m.runs.get(''),
      () => m.runs.get(undefined),
      () => m.runs.get('.'),
      () => m.secrets.get('..', 1),
      () => m.secrets.list(''),
      () => m.secrets.get('phones', ''),
      () => m.testMachines.delete(''),
      () => m.testMachines.keep(''),
      () => m.testMachines.logs(''),
      () => m.testMachines.snapshot(''),
      () => m.snapshots.get(''),
      () => m.builds.download('', path.join(tmp, 'x')),
      () => m.builds.download(1, path.join(tmp, 'x'), { stallMs: 0 }),
      () => m.runs.request({ project: 'p' }, { requestId: '' }),
      () => m.runs.request({ project: 'p' }, { requestId: ' ' }),
      () => m.runs.request({ project: 'p' }, { requestId: '\t' }),
      () => m.runs.request({ project: 'p' }, { requestId: 'mine\n' }),
    ])
      await assert.rejects(call(), TypeError)
    assert.deepEqual(s.seen, [])
  })

  test('testMachines.logs is read to done in pages, by the last seq', async () => {
    const log = Array.from({ length: 2500 }, (_, i) => ({
      seq: i + 1,
      at: 0,
      data: `${i + 1}\n`,
    }))
    const s = await fake((req, res) => {
      const from = Number(
        new URL(req.url, 'https://x').searchParams.get('after') ?? 0,
      )
      const chunks = log.filter((c) => c.seq > from).slice(0, 1000)
      json(res, 200, { state: 'ready', chunks, done: chunks.length < 1000 })
    })
    const m = connect(s)
    const got = []
    for (let after = 0, done = false; !done; ) {
      const page = await m.testMachines.logs('tm-1', { after })
      got.push(...page.chunks)
      after = page.chunks.at(-1)?.seq ?? after
      done = page.done
    }
    assert.deepEqual(got, log)
    assert.deepEqual(
      s.seen.map((r) => r.url.split('?')[1]),
      ['after=0', 'after=1000', 'after=2000'],
    )
  })
})

describe('test machines and the holder session', () => {
  /** A master that destroys a session's machines when it ends. */
  async function masterWithMachines() {
    const machines = new Map()
    const s = await fake((req, res) => {
      const holder = req.headers['x-mason-holder']
      const [, session] = /^\/api\/v2\/holders\/([^/]+)/.exec(req.url) ?? []
      if (session !== undefined) {
        if (req.method === 'DELETE')
          for (const m of machines.values())
            if (m.holder === session) m.state = 'destroying'
        return json(res, 200, { holder: { id: session, intervalSec: 60 } })
      }
      if (req.method === 'POST') {
        const id = `tm-${machines.size + 1}`
        machines.set(id, { id, state: 'creating', holder })
        return json(res, 200, machines.get(id))
      }
      json(res, 200, machines.get(req.url.split('/').pop()))
    })
    return { s, machines }
  }
  const body = { ttlMinutes: 5, purpose: 'test' }

  test('a machine is destroyed when the last close() ends its session', async () => {
    const { s, machines } = await masterWithMachines()
    const a = connect(s, { holderSession: undefined })
    const b = connect(s, { holderSession: undefined })
    const { id, holder } = await a.testMachines.create(body)
    assert.match(holder, /^hs_[0-9a-z]{26}$/)
    assert.equal(s.seen[0].url, `/api/v2/holders/${holder}/heartbeat`)
    await a.close()
    assert.equal((await b.testMachines.get(id)).state, 'creating')
    await b.close()
    assert.equal(machines.get(id).state, 'destroying')
  })

  test('one made with holderSession: false outlives close()', async () => {
    const { s } = await masterWithMachines()
    const a = connect(s)
    const { id, holder } = await a.testMachines.create(body)
    assert.equal(holder, undefined)
    await a.close()
    assert.equal((await connect(s).testMachines.get(id)).state, 'creating')
    assert.ok(s.seen.every((r) => !r.url.includes('/holders/')))
  })
})

describe('connect', () => {
  test('answers a client at once, and nothing is sent', async () => {
    const s = await fake((_req, res) => json(res, 200, []))
    const m = connect(s)
    assert.ok(m instanceof MasonMaster)
    assert.equal(m.then, undefined)
    await wait(50)
    assert.equal(s.peak, 0)
  })

  test('a wrong pin is refused before any request', async () => {
    const s = await fake((_req, res) => json(res, 200, []))
    await rejectsWith(
      connect(s, { pin: other.pin }).projects.list(),
      'DAEMON_UNAVAILABLE',
      (err) => assert.match(err.message, /does not match the pin/),
    )
    assert.deepEqual(s.seen, [])
  })

  test('bad options throw USAGE', () => {
    const good = { url: 'https://mason.example.com', token: KEY }
    for (const bad of [
      { pin: pair.pin, ca: pair.cert },
      { pin: pair.pin, url: 'http://mason.example.com' },
      { pin: 'sha256//short' },
      { url: 'https://mason.example.com/api/v2' },
      { url: 'https://mason.example.com/?a=1' },
      { url: 'https://user:hidden@mason.example.com' },
      { url: 'ftp://mason.example.com' },
      { url: 'mason.example.com' },
      { url: undefined },
      { token: undefined },
      { token: '' },
      { token: 'hidden\n' },
      { ca: path.join(tmp, 'missing.pem') },
    ])
      assert.throws(
        () => MasonMaster.connect({ ...good, ...bad }),
        (err) => isMasonError(err, 'USAGE') && !err.message.includes('hidden'),
        JSON.stringify(bad),
      )
    MasonMaster.connect({ ...good, url: `${good.url}/` }).close()
  })

  test('a ca as text, a Buffer or a path reaches the master, and none does not', async () => {
    const s = await fake((_req, res) => json(res, 200, []))
    for (const ca of [pair.cert.toString(), pair.cert, pair.certPath])
      assert.deepEqual(await connect(s, { ca }).projects.list(), [])
    await rejectsWith(
      connect(s, { ca: undefined }).projects.list(),
      'DAEMON_UNAVAILABLE',
    )
    assert.equal(s.seen.length, 3)
  })
})

describe('errors', () => {
  const answering = async (status, body, headers) => {
    const s = await fake((_req, res) => json(res, status, body, headers))
    return connect(s)
  }

  test("the master's string envelope: the code follows the status, the message and status stay", async () => {
    for (const [status, code] of [
      [400, 'USAGE'],
      [401, 'USAGE'],
      [403, 'FORBIDDEN'],
      [404, 'DEVICE_NOT_FOUND'],
      [409, 'BUSY'],
      [502, 'DAEMON_UNAVAILABLE'],
      [503, 'DAEMON_UNAVAILABLE'],
      [504, 'DAEMON_UNAVAILABLE'],
    ]) {
      const m = await answering(status, { error: `No such thing (${status})` })
      await rejectsWith(m.runs.get('r1'), code, (err) => {
        assert.equal(err.reason, `No such thing (${status})`)
        assert.equal(err.httpStatus, status)
      })
    }
  })

  test("the other fields of the master's envelope are the details", async () => {
    const failed = [{ provider: 'p1', kind: 'timeout', reason: 'slow' }]
    for (const [status, fields] of [
      [422, { failed }],
      [502, { failed: [] }],
      [429, { retryAt: '2026-12-18T10:00:00Z' }],
    ]) {
      const m = await answering(status, { error: 'No platform', ...fields })
      await rejectsWith(
        m.testMachines.create({ ttlMinutes: 5, purpose: 'x' }),
        undefined,
        (err) => {
          assert.equal(err.reason, 'No platform')
          assert.deepEqual(err.details, fields)
          assert.deepEqual(err.toJSON().error.details, fields)
        },
      )
    }
    const bare = await answering(404, { error: 'No such run' })
    await rejectsWith(bare.runs.get('r1'), 'DEVICE_NOT_FOUND', (err) =>
      assert.equal(err.details, undefined),
    )
  })

  test('no answer names the master, not a daemon, and says why', async () => {
    const gone = await fake(() => {})
    await gone.stop()
    const url = `https://localhost:${gone.port}`
    const t = folder()
    for (const call of [
      (m) => m.projects.list(),
      (m) => m.builds.download(41, path.join(t, 'app.apk')),
    ])
      await withAddresses(['127.0.0.2', '127.0.0.1'], () =>
        rejectsWith(call(connect({ url })), 'DAEMON_UNAVAILABLE', (err) => {
          assert.ok(err.reason.startsWith(`${url}: connect `), err.reason)
          assert.match(err.reason, /ECONNREFUSED 127\.0\.0\.1/)
        }),
      )
  })

  test('a coded envelope keeps its code, message and details', async () => {
    const m = await answering(409, {
      ok: false,
      error: { code: 'DEVICE_IN_USE', message: 'held', details: { by: 'x' } },
    })
    await rejectsWith(m.projects.list(), 'DEVICE_IN_USE', (err) => {
      assert.equal(err.reason, 'held')
      assert.deepEqual(err.details, { by: 'x' })
      assert.equal(err.httpStatus, 409)
    })
    const unknown = await answering(418, { error: { code: 'TEAPOT' } })
    await rejectsWith(unknown.projects.list(), 'TEAPOT', (err) => {
      assert.equal(err.reason, 'HTTP 418')
      assert.equal(err.httpStatus, 418)
      assert.equal(err.exitCode, 4)
    })
  })

  test("a known code beside the master's message is the error's; another is only a detail", async () => {
    const ended = await answering(410, { error: 'over', code: 'HOLDER_ENDED' })
    await rejectsWith(ended.projects.list(), 'HOLDER_ENDED', (err) => {
      assert.equal(err.reason, 'over')
      assert.equal(err.exitCode, 5)
      assert.equal(err.httpStatus, 410)
    })
    const full = await answering(503, { error: 'full', code: 'pools-full' })
    await rejectsWith(full.projects.list(), 'DAEMON_UNAVAILABLE', (err) =>
      assert.deepEqual(err.details, { code: 'pools-full' }),
    )
  })

  test("a body that is no envelope gives the status and the body's start", async () => {
    const page = await answering(502, `<html>${'x'.repeat(500)}</html>`)
    await rejectsWith(page.projects.list(), 'DAEMON_UNAVAILABLE', (err) => {
      assert.equal(err.reason, `HTTP 502: <html>${'x'.repeat(194)}…`)
      assert.equal(err.httpStatus, 502)
    })
    const none = await answering(500, '')
    await rejectsWith(none.projects.list(), 'INTERNAL')
    const moved = await answering(302, 'null')
    await rejectsWith(moved.projects.list(), 'INTERNAL', (err) =>
      assert.equal(err.httpStatus, 302),
    )
    const coded = await answering(503, '', {
      'X-Maestro-Error-Code': 'PEER_UNAVAILABLE',
    })
    await rejectsWith(coded.projects.list(), 'PEER_UNAVAILABLE')
  })

  test('a 2xx body that is not JSON is INTERNAL and is not quoted', async () => {
    const m = await answering(200, 'hunter2 is the value')
    await rejectsWith(m.secrets.get('phones', 14), 'INTERNAL', (err) => {
      assert.match(err.message, /GET \/api\/v2\/projects\/phones\/secrets\/14/)
      assert.ok(!shown(err).includes('hunter2'))
    })
  })

  test("an answer that cannot be parsed is DAEMON_UNAVAILABLE without the answer's bytes", async () => {
    const secret = '{"value":"hunter2"}'
    for (const answer of [
      `HTTP/1.1 200 OK\r\nbad header line\r\n\r\n${secret}`,
      `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n13\r\n${secret}\r\nZZ\r\n`,
      `HTTP/1.1 200 OK\r\nX-Long: ${'x'.repeat(100_000)}\r\n\r\n${secret}`,
      secret,
    ]) {
      const m = connect(await fake(raw(answer)))
      await rejectsWith(
        m.secrets.get('phones', 14),
        'DAEMON_UNAVAILABLE',
        (err) => {
          assert.match(err.reason, /^https:\/\/127\.0\.0\.1:\d+: Parse Error/)
          assert.equal(err.cause, undefined)
          assert.doesNotMatch(shown(err), /hunter2|bad header line|xxxx/)
        },
      )
    }
    const reset = connect(await fake((req) => req.socket.destroy()))
    await rejectsWith(
      reset.secrets.get('phones', 14),
      'DAEMON_UNAVAILABLE',
      (err) => assert.equal(err.cause.code, 'ECONNRESET'),
    )
  })

  test('a body below 400 is no refusal and is not quoted', async () => {
    for (const body of [
      'Found. Redirecting to https://files.test/x?sig=sssh',
      { error: 'sssh', value: 'sssh' },
    ]) {
      const m = await answering(302, body)
      await rejectsWith(m.secrets.get('phones', 14), 'INTERNAL', (err) => {
        assert.equal(err.httpStatus, 302)
        assert.doesNotMatch(shown(err), /sssh/)
      })
    }
  })
})

describe('what is sent again', () => {
  /** A fake whose first answers are the given faults, then 200. */
  const faulty = (...faults) =>
    fake((req, res) => {
      const fault = faults.shift()
      if (fault === undefined) return json(res, 200, { id: 'done' })
      if (fault === 'reset') return req.socket.destroy()
      if (fault === 'hang') return
      json(res, fault, { error: 'down' })
    })

  test('a read after a reset and after a gateway 502 or 504', async () => {
    const s = await faulty('reset', 502, 504)
    const m = connect(s, { retryDelays: [1, 1, 1] })
    assert.deepEqual(await m.runs.get('r1'), { id: 'done' })
    assert.equal(s.seen.length, 4)
  })

  test('a read stops after its delays', async () => {
    const s = await faulty('reset', 'reset', 'reset', 'reset')
    const m = connect(s, { retryDelays: [1, 1] })
    await rejectsWith(m.runs.get('r1'), 'DAEMON_UNAVAILABLE')
    assert.equal(s.seen.length, 3)
  })

  test('runs.request after a refused connection, with its one id', async () => {
    const first = await fake(() => {})
    const { port } = first
    await first.stop()
    const m = connect(first, { retryDelays: [20, 400] })
    const asked = m.runs.request({ project: 'p' }, { requestId: 'mine' })
    await wait(100)
    const seen = []
    const late = https.createServer(
      { key: pair.key, cert: pair.cert },
      (req, res) => {
        seen.push(req.headers['x-maestro-request-id'])
        req.resume()
        json(res, 202, { id: 'r1' })
      },
    )
    await new Promise((resolve) => late.listen(port, '127.0.0.1', resolve))
    cleanups.push(() => {
      late.closeAllConnections()
      return new Promise((resolve) => late.close(resolve))
    })
    assert.deepEqual(await asked, { id: 'r1' })
    assert.deepEqual(seen, ['mine'])
  })

  test('runs.request when one of several addresses refused the connection', async () => {
    const gone = await fake(() => {})
    await gone.stop()
    const url = `https://localhost:${gone.port}`
    for (const call of [
      (m) => m.runs.request({ project: 'p' }),
      (m) => m.runs.list(),
    ]) {
      const lookups = await withAddresses(['2001:db8::1', '127.0.0.1'], () =>
        rejectsWith(
          call(connect({ url }, { retryDelays: [1, 1] })),
          'DAEMON_UNAVAILABLE',
        ),
      )
      assert.equal(lookups, 3)
    }
  })

  test('several addresses count as refused only when none got past connecting', () => {
    const failed = (code, syscall = 'connect') =>
      Object.assign(new Error(`${syscall} ${code}`), { code, syscall })
    const all = (...errors) =>
      Object.assign(new AggregateError(errors), { code: errors[0].code })
    const refused = failed('ECONNREFUSED')
    const unreachable = failed('EHOSTUNREACH')
    assert.ok(isRefused(refused))
    assert.ok(isRefused(all(unreachable, refused)))
    assert.ok(isRefused(all(refused, failed('ETIMEDOUT'))))
    assert.ok(!isRefused(all(unreachable, failed('ENETUNREACH'))))
    assert.ok(!isRefused(all(refused, failed('ECONNRESET', 'read'))))
    assert.ok(!isRefused(failed('ECONNRESET', 'read')))
    assert.ok(!isRefused(undefined))
    assert.ok(isRetryableError(all(unreachable, refused)))
    assert.ok(!isRetryableError(all(unreachable, failed('ENETUNREACH'))))
  })

  test('runs.request never after a reset, an answer or a timeout', async () => {
    for (const fault of ['reset', 502, 503, 504, 'hang']) {
      const s = await faulty(fault)
      const m = connectLimited(s, 200, { retryDelays: [1, 1, 1] })
      await rejectsWith(m.runs.request({ project: 'p' }), 'DAEMON_UNAVAILABLE')
      await wait(30)
      assert.equal(s.seen.length, 1, String(fault))
    }
  })

  test('runs.request stops after its delays', async () => {
    const gone = await fake(() => {})
    await gone.stop()
    await rejectsWith(
      connect(gone, { retryDelays: [1, 1] }).runs.request({ project: 'p' }),
      'DAEMON_UNAVAILABLE',
      (err) => assert.equal(err.cause.code, 'ECONNREFUSED'),
    )
  })

  test('runs.request without an id sends a fresh UUID each time', async () => {
    const s = await faulty()
    const m = connect(s)
    await m.runs.request({ project: 'p' })
    await m.runs.request({ project: 'p' })
    const ids = s.seen.map((r) => r.headers['x-maestro-request-id'])
    assert.equal(new Set(ids).size, 2)
    for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/)
  })

  test('the test-machine writes never', async () => {
    for (const write of [
      (m) => m.testMachines.create({ ttlMinutes: 5, purpose: 'x' }),
      (m) => m.testMachines.delete('tm-1'),
      (m) => m.testMachines.keep('tm-1'),
      (m) => m.testMachines.snapshot('tm-1'),
    ])
      for (const fault of ['reset', 502]) {
        const s = await faulty(fault)
        const m = connect(s, { retryDelays: [1, 1, 1] })
        await rejectsWith(write(m), 'DAEMON_UNAVAILABLE')
        await wait(20)
        assert.equal(s.seen.length, 1)
      }
  })

  test('a write after the server closed an idle pooled socket succeeds', async () => {
    const s = await faulty()
    const m = connect(s)
    await m.runs.list()
    const [idle] = s.sockets
    // The client has not read the close when the write starts.
    idle.destroy()
    assert.deepEqual(
      await m.testMachines.create({ ttlMinutes: 5, purpose: 'x' }),
      { id: 'done' },
    )
    assert.equal(s.seen.length, 2)
  })
})

describe('builds.download', LIMIT, () => {
  const FILE = Buffer.concat([CHUNK, Buffer.from('the end')])
  const SIGNED = '/space/app.apk?X-Amz-Signature=sssh'

  /** A master redirecting to `location`, trusted through ca with the storage. */
  const redirecting = (location, status = 302) =>
    fake((_req, res) => {
      res.writeHead(
        status,
        location === undefined ? {} : { Location: location },
      )
      res.end('moved')
    })
  const ca = `${pair.cert}${other.cert}`

  /** The target path with an earlier file in it, and a check that a failure kept it. */
  function target() {
    const dir = folder()
    const file = path.join(dir, 'app.apk')
    fs.writeFileSync(file, 'earlier')
    return {
      dir,
      file,
      kept() {
        assert.equal(fs.readFileSync(file, 'utf8'), 'earlier')
        assert.deepEqual(partFiles(dir), [])
      },
    }
  }

  test('a 200 is the file, written whole in place of what was there', async () => {
    const s = await fake((_req, res) => res.end(FILE))
    const t = target()
    const got = await connect(s).builds.download(41, t.file)
    assert.deepEqual(got, { path: t.file, bytes: FILE.length })
    const digest = (b) => createHash('sha256').update(b).digest('hex')
    assert.equal(digest(fs.readFileSync(t.file)), digest(FILE))
    assert.equal(fs.statSync(t.file).mode & 0o777, 0o600)
    assert.deepEqual(partFiles(t.dir), [])
    assert.equal(s.seen[0].url, '/api/v2/builds/41/download')
    assert.equal(s.seen[0].headers.authorization, `Bearer ${KEY}`)
  })

  test("one redirect is followed, without the key or the client's headers", async () => {
    const space = await fake((_req, res) => res.end(FILE), { tls: other })
    for (const status of [301, 302, 303, 307, 308]) {
      const s = await redirecting(space.url + SIGNED, status)
      const t = target()
      const got = await connect(s, { ca }).builds.download(41, t.file)
      assert.equal(got.bytes, FILE.length)
      assert.ok(fs.readFileSync(t.file).equals(FILE))
      const r = space.seen.at(-1)
      assert.equal(r.url, SIGNED)
      assert.equal(r.headers.authorization, undefined)
      assert.deepEqual(
        Object.keys(r.headers).filter((h) => h.startsWith('x-maestro-')),
        [],
      )
    }
  })

  test('a relative Location is followed', async () => {
    const s = await fake((req, res) => {
      if (req.url === '/files/41?sig=1') return res.end(FILE)
      res.writeHead(302, { Location: '/files/41?sig=1' })
      res.end()
    })
    const t = target()
    const m = connect(s, { ca: pair.cert })
    assert.equal((await m.builds.download(41, t.file)).bytes, FILE.length)
    assert.equal(s.seen[1].headers.authorization, undefined)
  })

  test('a second redirect, or another refusal by the storage, names its host and status only', async () => {
    let answer
    const space = await fake(
      (_req, res) => {
        res.writeHead(answer, { Location: `/again?X-Amz-Signature=sssh` })
        res.end('<Error>storage words</Error>')
      },
      { tls: other },
    )
    const s = await redirecting(space.url + SIGNED)
    for (const [status, code] of [
      [302, 'INTERNAL'],
      [403, 'INTERNAL'],
      [206, 'INTERNAL'],
      [500, 'DAEMON_UNAVAILABLE'],
      [503, 'DAEMON_UNAVAILABLE'],
    ]) {
      answer = status
      const before = space.seen.length
      const t = target()
      await rejectsWith(
        connect(s, { ca }).builds.download(41, t.file),
        code,
        (err) => {
          assert.ok(err.message.includes(new URL(space.url).host))
          assert.ok(err.message.includes(String(status)))
          assert.doesNotMatch(shown(err), /sssh|space\/app|storage words/)
        },
      )
      assert.equal(space.seen.length, before + 1)
      t.kept()
    }
  })

  test("the storage's gateway error is retried, and an answer passed over is closed", async () => {
    let n = 0
    const space = await fake(
      (_req, res) => {
        if (n++ > 0) return res.end(FILE)
        res.writeHead(502)
        res.write('still writing')
      },
      { tls: other },
    )
    const s = await redirecting(space.url + SIGNED)
    const t = target()
    await connect(s, { ca, retryDelays: [1] }).builds.download(41, t.file)
    assert.equal(space.seen.length, 2)
    await until('the sockets close', () => space.sockets.size === 0)
  })

  test('a dropped link is retried on the way to the headers', async () => {
    let n = 0
    const s = await fake((req, res) =>
      n++ === 0 ? req.socket.destroy() : res.end(FILE),
    )
    const t = target()
    await connect(s, { retryDelays: [1] }).builds.download(41, t.file)
    assert.equal(s.seen.length, 2)
  })

  test('from https to http is refused, and an http master may redirect', async () => {
    const plain = await fake((_req, res) => res.end(FILE), { plain: true })
    const s = await redirecting(plain.url + SIGNED)
    const t = target()
    await rejectsWith(
      connect(s).builds.download(41, t.file),
      'INTERNAL',
      (err) => assert.doesNotMatch(shown(err), /sssh|space\/app/),
    )
    assert.deepEqual(plain.seen, [])
    t.kept()
    const open = await fake(
      (_req, res) => {
        res.writeHead(302, { Location: plain.url + SIGNED })
        res.end()
      },
      { plain: true },
    )
    await connect(open, { ca: undefined }).builds.download(41, t.file)
    assert.equal(plain.seen.length, 1)
  })

  test('a missing, unparsable or other Location is INTERNAL without it or a cause', async () => {
    for (const location of [
      undefined,
      'https://[sssh/x?sig=sssh',
      'ftp://files.test/x?sig=sssh',
    ]) {
      const t = target()
      const s = await redirecting(location)
      await rejectsWith(
        connect(s).builds.download(41, t.file),
        'INTERNAL',
        (err) => {
          assert.equal(err.cause, undefined)
          assert.doesNotMatch(shown(err), /sssh|files\.test/)
        },
      )
      t.kept()
    }
  })

  test('a pinned master trusts a redirect host by the system roots alone', async () => {
    const space = await fake((_req, res) => res.end(FILE), { tls: other })
    const s = await redirecting(space.url + SIGNED)
    const t = target()
    await rejectsWith(
      connect(s).builds.download(41, t.file),
      'DAEMON_UNAVAILABLE',
      (err) => {
        assert.equal(err.cause, undefined)
        assert.doesNotMatch(shown(err), /sssh/)
      },
    )
    assert.deepEqual(space.seen, [])
    t.kept()
  })

  test("the master's refusal keeps its message and status", async () => {
    const s = await fake((_req, res) =>
      json(res, 404, { error: 'No such build' }),
    )
    const t = target()
    await rejectsWith(
      connect(s).builds.download(41, t.file),
      'DEVICE_NOT_FOUND',
      (err) => {
        assert.equal(err.reason, 'No such build')
        assert.equal(err.httpStatus, 404)
      },
    )
    t.kept()
    const cut = await fake((req, res) => {
      res.writeHead(404, { 'Content-Length': 100 })
      res.write('{"error":"No su', () =>
        setTimeout(() => req.socket.destroy(), 20),
      )
    })
    await rejectsWith(
      connect(cut).builds.download(41, t.file),
      'DEVICE_NOT_FOUND',
      (err) => {
        assert.equal(err.reason, 'HTTP 404: {"error":"No su')
        assert.equal(err.httpStatus, 404)
      },
    )
    t.kept()
    const page = await fake((_req, res) => {
      res.writeHead(500)
      res.end('z'.repeat(1024 * 1024))
    })
    await rejectsWith(connect(page).builds.download(41, t.file), 'INTERNAL')
  })

  test('an answer that cannot be parsed, at any step, leaves its bytes and the signed URL out', async () => {
    const bad = 'bad header line'
    const from = (answer) => fake(raw(answer))
    const storage = await fake(raw(`HTTP/1.1 200 OK\r\n${bad}\r\n\r\nsssh`), {
      tls: other,
    })
    for (const [s, code] of [
      [
        await from(
          `HTTP/1.1 302 Found\r\nLocation: https://files.test${SIGNED}\r\n${bad}\r\n\r\n`,
        ),
        'DAEMON_UNAVAILABLE',
      ],
      [
        await from(
          'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nsssh\r\nZZ\r\n',
        ),
        'DAEMON_UNAVAILABLE',
      ],
      [
        await from('HTTP/1.1 206 OK\r\nContent-Length: 4\r\n\r\nsssh'),
        'INTERNAL',
      ],
      [await redirecting(storage.url + SIGNED), 'DAEMON_UNAVAILABLE'],
    ]) {
      const t = target()
      await rejectsWith(
        connect(s, { ca }).builds.download(41, t.file),
        code,
        (err) => {
          assert.equal(err.cause, undefined)
          assert.doesNotMatch(shown(err), /sssh|space\/app|bad header line/)
        },
      )
      t.kept()
    }
    assert.equal(storage.seen.length, 1)
  })

  test("a refusal's slow or silent body keeps the master's status", async () => {
    const text = JSON.stringify({ error: 'No such build' })
    const slow = await fake((_req, res) => {
      res.writeHead(404)
      let at = 0
      const timer = setInterval(() => {
        res.write(text.slice(at, (at += 5)))
        if (at >= text.length) {
          clearInterval(timer)
          res.end()
        }
      }, 60)
    })
    const t = target()
    await rejectsWith(
      connect(slow).builds.download(41, t.file, { stallMs: 250 }),
      'DEVICE_NOT_FOUND',
      (err) => {
        assert.equal(err.reason, 'No such build')
        assert.equal(err.httpStatus, 404)
      },
    )
    t.kept()

    const silent = await fake((_req, res) => {
      res.writeHead(404)
      res.write('{"error":"No su')
    })
    const started = Date.now()
    await rejectsWith(
      connect(silent).builds.download(41, t.file, { stallMs: 150 }),
      'DEVICE_NOT_FOUND',
      (err) => {
        assert.equal(err.reason, 'HTTP 404: {"error":"No su')
        assert.equal(err.httpStatus, 404)
      },
    )
    assert.ok(Date.now() - started < 5000)
    t.kept()
    await until('its socket closes', () => silent.sockets.size === 0)

    // The caller's abort and close() still take its place.
    for (const [end, code] of [
      [(_m, c) => c.abort(), 'INTERRUPTED'],
      [(m) => m.close(), 'DAEMON_UNAVAILABLE'],
    ]) {
      const m = connect(silent)
      const c = new AbortController()
      const before = silent.seen.length
      const w = watch(m.builds.download(41, t.file, { signal: c.signal }))
      await until('the refusal starts', () => silent.seen.length > before)
      await wait(50)
      end(m, c)
      await w.settled
      assert.equal(w.outcome, code)
      t.kept()
    }
  })

  test('DOWNLOAD_STALLED: a silent body, and a hop whose headers never come', async () => {
    const half = (_req, res) => {
      res.writeHead(200, { 'Content-Length': FILE.length })
      res.write(CHUNK)
    }
    const never = () => {}
    for (const answer of [half, never]) {
      const s = await fake(answer)
      const space = await fake(answer, { tls: other })
      const r = await redirecting(space.url + SIGNED)
      for (const m of [connect(s), connect(r, { ca })]) {
        const t = target()
        await rejectsWith(
          m.builds.download(41, t.file, { stallMs: 150 }),
          'DOWNLOAD_STALLED',
          (err) => {
            assert.equal(err.httpStatus, 504)
            assert.doesNotMatch(shown(err), /sssh/)
          },
        )
        t.kept()
      }
      await until(
        'both sockets close',
        () => s.sockets.size + space.sockets.size === 0,
      )
    }
  })

  test("only stallMs bounds a download, not the requests' limit", async () => {
    let finish = true
    const s = await fake((_req, res) => {
      res.writeHead(200, { 'Content-Length': FILE.length })
      res.write(CHUNK)
      if (finish) setTimeout(() => res.end('the end'), 400)
    })
    const m = connectLimited(s, 100)
    const t = target()
    const got = await m.builds.download(41, t.file, { stallMs: 5000 })
    assert.equal(got.bytes, FILE.length)
    finish = false
    await rejectsWith(
      m.builds.download(41, t.file, { stallMs: 400 }),
      'DOWNLOAD_STALLED',
    )
  })

  test('each chunk starts the stall limit again, and a huge limit is one', async () => {
    const s = await fake((_req, res) => {
      let n = 0
      const t = setInterval(() => {
        res.write('x')
        if (++n === 8) {
          clearInterval(t)
          res.end()
        }
      }, 60)
    })
    const m = connect(s)
    const t = target()
    assert.equal(
      (await m.builds.download(41, t.file, { stallMs: 300 })).bytes,
      8,
    )
    await m.builds.download(41, t.file, { stallMs: Infinity })
  })

  test('a body that breaks off is DAEMON_UNAVAILABLE', async () => {
    const cut = (req, res) => {
      res.writeHead(200, { 'Content-Length': FILE.length })
      res.write(CHUNK, () => setTimeout(() => req.socket.destroy(), 20))
    }
    const s = await fake(cut)
    const space = await fake(cut, { tls: other })
    const r = await redirecting(space.url + SIGNED)
    for (const m of [connect(s, { retryDelays: [1] }), connect(r, { ca })]) {
      const t = target()
      await rejectsWith(
        m.builds.download(41, t.file),
        'DAEMON_UNAVAILABLE',
        (err) => {
          assert.match(err.message, /cut off/)
          assert.doesNotMatch(shown(err), /sssh/)
        },
      )
      t.kept()
    }
    assert.equal(s.seen.length, 1)
  })

  test('a local failure is INTERNAL with the errno', async (ctx) => {
    const s = await fake((_req, res) => res.end(FILE))
    const m = connect(s)
    const dir = folder()
    const fails = (file, errno) =>
      rejectsWith(m.builds.download(41, file), 'INTERNAL', (err) => {
        assert.match(err.message, new RegExp(errno))
        assert.ok(err.message.includes(file))
        assert.equal(err.cause.code, errno)
      })
    await fails(path.join(dir, 'missing', 'app.apk'), 'ENOENT')
    assert.deepEqual(s.seen, [])
    const taken = path.join(dir, 'taken')
    fs.mkdirSync(path.join(taken, 'inside'), { recursive: true })
    await fails(taken, 'EISDIR')
    assert.deepEqual(partFiles(dir), [])

    // The disk fills after the first part of the file.
    const handle = await fs.promises.open(path.join(dir, 'probe'), 'w')
    const proto = Object.getPrototypeOf(handle)
    await handle.close()
    const real = proto.write
    let writes = 0
    ctx.mock.method(proto, 'write', function (chunk, offset) {
      if (writes++ === 0) return real.call(this, chunk, offset, 10)
      return Promise.reject(
        Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }),
      )
    })
    const t = target()
    await fails(t.file, 'ENOSPC')
    assert.equal(writes, 2)
    t.kept()
    await until('the socket closes', () => s.sockets.size === 0)
  })

  test('downloads leave the pool free and no connection behind', async () => {
    const bodies = []
    const answer = (_req, res) => {
      res.writeHead(200)
      res.write(CHUNK)
      bodies.push(res)
    }
    const space = await fake(answer, { tls: other })
    let redirect = false
    const s = await fake((req, res) => {
      if (!req.url.endsWith('/download')) return json(res, 200, [])
      if (!redirect) return answer(req, res)
      res.writeHead(302, { Location: space.url + SIGNED })
      res.end()
    })
    const m = connect(s, { ca })
    const dir = folder()
    const start = (n) =>
      Array.from({ length: n }, (_, i) =>
        m.builds.download(i + 1, path.join(dir, `${i}.apk`)),
      )
    const arriving = start(8)
    await until('8 bodies', () => bodies.length === 8)
    assert.deepEqual(await m.projects.list(), [])
    for (const b of bodies.splice(0)) b.end()
    await Promise.all(arriving)
    redirect = true
    const redirected = start(9)
    await until('9 bodies', () => bodies.length === 9)
    assert.deepEqual(await m.projects.list(), [])
    for (const b of bodies) b.end()
    await Promise.all(redirected)
    assert.deepEqual(await m.projects.list(), [])
    await until('the storage sockets close', () => space.sockets.size === 0)
  })

  test('close() while a body arrives, from the master or the storage', async () => {
    const half = (_req, res) => {
      res.writeHead(200, { 'Content-Length': FILE.length })
      res.write(CHUNK)
    }
    const s = await fake(half)
    const space = await fake(half, { tls: other })
    const r = await redirecting(space.url + SIGNED)
    for (const [m, from] of [
      [connect(s), s],
      [connect(r, { ca }), space],
    ]) {
      const t = target()
      const w = watch(m.builds.download(41, t.file))
      await until('the body starts', () => from.seen.length === 1)
      await wait(50)
      m.close()
      await w.settled
      assert.equal(w.outcome, 'DAEMON_UNAVAILABLE')
      assert.match(w.error.message, /client is closed/)
      t.kept()
      await until('its socket closes', () => from.sockets.size === 0)
      await rejectsWith(m.projects.list(), 'DAEMON_UNAVAILABLE')
      await rejectsWith(m.builds.download(41, t.file), 'DAEMON_UNAVAILABLE')
      assert.equal(from.seen.length, 1)
    }
  })

  test('INTERRUPTED on abort during the body', async () => {
    const s = await fake((_req, res) => {
      res.writeHead(200)
      res.write(CHUNK)
    })
    const t = target()
    const c = new AbortController()
    const w = watch(
      connect(s).builds.download(41, t.file, { signal: c.signal }),
    )
    await until('the body starts', () => s.seen.length === 1)
    await wait(50)
    c.abort()
    await w.settled
    assert.equal(w.outcome, 'INTERRUPTED')
    t.kept()
    await until('its socket closes', () => s.sockets.size === 0)
  })
})

describe('aborts and close()', LIMIT, () => {
  const body = { ttlMinutes: 5, purpose: 'x' }

  test("INTERRUPTED: a call's signal, the client's, and one already aborted", async () => {
    const s = await fake(() => {})
    const call = new AbortController()
    const client = new AbortController()
    const m = connect(s, { signal: client.signal })
    const one = watch(m.runs.get('1', { signal: call.signal }))
    const two = watch(m.runs.get('2'))
    await until('both arrive', () => s.seen.length === 2)
    call.abort()
    await one.settled
    assert.deepEqual(outcomes([one, two]), ['INTERRUPTED', undefined])
    client.abort()
    await two.settled
    assert.equal(two.outcome, 'INTERRUPTED')
    await rejectsWith(m.runs.get('3'), 'INTERRUPTED')
    const aborted = { signal: AbortSignal.abort() }
    const fresh = connect(s)
    const dir = folder()
    await rejectsWith(fresh.runs.get('4', aborted), 'INTERRUPTED')
    await rejectsWith(fresh.testMachines.create(body, aborted), 'INTERRUPTED')
    await rejectsWith(
      fresh.builds.download(1, path.join(dir, 'x'), aborted),
      'INTERRUPTED',
    )
    assert.deepEqual(fs.readdirSync(dir), [])
    assert.equal(s.seen.length, 2)
  })

  test("a retry's wait ends with the abort and with close()", async () => {
    const s = await fake((_req, res) => json(res, 502, { error: 'down' }))
    const c = new AbortController()
    const m = connect(s, { retryDelays: [60_000] })
    const dir = folder()
    const aborted = watch(m.runs.get('1', { signal: c.signal }))
    const closed = watch(m.runs.get('2'))
    const download = watch(m.builds.download(1, path.join(dir, 'x')))
    await until('all were answered', () => s.seen.length === 3)
    await wait(30)
    c.abort()
    await aborted.settled
    assert.equal(aborted.outcome, 'INTERRUPTED')
    m.close()
    await Promise.all([closed.settled, download.settled])
    assert.equal(closed.outcome, 'DAEMON_UNAVAILABLE')
    assert.equal(download.outcome, 'DAEMON_UNAVAILABLE')
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  test('a finished call leaves no listener on the signals', async () => {
    const s = await fake((_req, res) => json(res, 200, []))
    const listeners = new Set()
    const signal = new AbortController().signal
    const { addEventListener, removeEventListener } = signal
    signal.addEventListener = function (type, f, o) {
      listeners.add(f)
      return addEventListener.call(this, type, f, o)
    }
    signal.removeEventListener = function (type, f, o) {
      listeners.delete(f)
      return removeEventListener.call(this, type, f, o)
    }
    const m = connect(s, { signal })
    const pending = m.projects.list()
    assert.equal(listeners.size, 1)
    await pending
    assert.equal(listeners.size, 0)
  })

  test('a read whose signal aborts after it was answered leaves its socket in the pool', async () => {
    const s = await fake((_req, res) => json(res, 200, []))
    const m = connect(s)
    const c = new AbortController()
    await m.runs.list({}, { signal: c.signal })
    c.abort()
    await wait(20)
    await m.runs.list()
    assert.equal(s.peak, 1)
    assert.equal(s.sockets.size, 1)
  })

  test('a pinned master that never answers the handshake: stall, abort', async () => {
    const s = await silent()
    const m = connect(s)
    const file = path.join(folder(), 'x')
    await rejectsWith(
      m.builds.download(1, file, { stallMs: 100 }),
      'DOWNLOAD_STALLED',
    )
    await until('the stalled socket closes', () => s.sockets.size === 0)
    for (const start of [
      (signal) => m.builds.download(1, file, { signal }),
      (signal) => m.testMachines.create(body, { signal }),
    ]) {
      const c = new AbortController()
      const w = watch(start(c.signal))
      await until('it connects', () => s.sockets.size === 1)
      c.abort()
      await w.settled
      assert.equal(w.outcome, 'INTERRUPTED')
      await until('its socket closes', () => s.sockets.size === 0)
    }
    const c = new AbortController()
    const read = watch(m.projects.list({ signal: c.signal }))
    await until('it connects', () => s.sockets.size === 1)
    c.abort()
    await read.settled
    assert.equal(read.outcome, 'INTERRUPTED')
    m.close()
    await until('the socket closes', () => s.sockets.size === 0)
  })

  test("close() during a read's, a write's and a download's handshake", async () => {
    const s = await silent()
    const m = connect(s)
    const calls = [
      m.projects.list(),
      m.testMachines.create(body),
      m.builds.download(1, path.join(folder(), 'x')),
    ].map(watch)
    await until('all connect', () => s.sockets.size === 3)
    m.close()
    await Promise.all(calls.map((w) => w.settled))
    assert.deepEqual(outcomes(calls), times(3, 'DAEMON_UNAVAILABLE'))
    await until('the sockets close', () => s.sockets.size === 0)
  })

  test('aborted polls of a silent pinned master hold a bounded number of sockets', async () => {
    const s = await silent()
    const m = connectLimited(s, 1000)
    const poll = async () => {
      for (let i = 0; i < 40; i++) {
        const c = new AbortController()
        const w = watch(m.projects.list({ signal: c.signal }))
        await wait(40)
        c.abort()
        await w.settled
        assert.equal(w.outcome, 'INTERRUPTED')
      }
    }
    await poll()
    const peak = s.peak
    await poll()
    assert.ok(s.peak <= peak + 4, `the peak went from ${peak} to ${s.peak}`)
    await wait(1500)
    assert.equal(s.sockets.size, 0)
  })

  test("a read's connection carries the 120 s limit", async () => {
    const s = await silent()
    const m = connect(s)
    const { agent } = m.transport
    const real = agent.createConnection
    let timeout
    agent.createConnection = function (options, cb) {
      timeout = options.timeout
      return real.call(this, options, cb)
    }
    const w = watch(m.projects.list())
    await until('it connects', () => s.sockets.size === 1)
    assert.equal(timeout, 120_000)
    m.close()
    await w.settled
  })
})

describe('a full pool', LIMIT, () => {
  /** A fake that holds every `/runs/hold…` and answers the rest. */
  async function pool(opts = {}, limit) {
    const held = []
    const s = await fake((req, res) => {
      if (req.url.includes('hold')) held.push(res)
      else json(res, 200, {})
    })
    const m =
      limit === undefined ? connect(s, opts) : connectLimited(s, limit, opts)
    const start = (name, n, signal = () => undefined) =>
      Array.from({ length: n }, (_, i) =>
        watch(m.runs.get(`${name}${i}`, { signal: signal(i) })),
      )
    return {
      s,
      m,
      held,
      hold: async (n, signal) => {
        const before = held.length
        const calls = start('hold', n, signal)
        await until(`${n} are held`, () => held.length === before + n)
        return calls
      },
      queue: async (n, signal) => {
        const calls = start('queued', n, signal)
        await wait(50)
        return calls
      },
      reached: () => s.seen.filter((r) => r.url.includes('queued')).length,
    }
  }
  const settled = (list) => Promise.all(list.map((w) => w.settled))

  for (const [trust, opts] of [
    ['pinned', {}],
    ['trusted through ca', { ca: pair.cert }],
  ]) {
    test(`${trust}: a held read is aborted, 2 queued are answered`, async () => {
      const p = await pool(opts)
      const c = new AbortController()
      const held = await p.hold(8, (i) => (i === 0 ? c.signal : undefined))
      const queued = await p.queue(2)
      c.abort()
      await settled([held[0], ...queued])
      assert.equal(held[0].outcome, 'INTERRUPTED')
      assert.deepEqual(outcomes(queued), ['ok', 'ok'])
    })

    test(`${trust}: a queued read is aborted at once, with the 8 still held`, async () => {
      const p = await pool(opts)
      const c = new AbortController()
      const held = await p.hold(8)
      const [queued] = await p.queue(1, () => c.signal)
      c.abort()
      await wait(0)
      assert.equal(queued.outcome, 'INTERRUPTED')
      assert.deepEqual(outcomes(held), times(8, undefined))
      assert.equal(p.reached(), 0)
    })

    test(`${trust}: close() with 8 held, 3 queued and a write`, async () => {
      const p = await pool(opts)
      const held = await p.hold(8)
      const queued = await p.queue(3)
      const write = watch(p.m.testMachines.delete('hold'))
      await until('the write arrives', () => p.held.length === 9)
      p.m.close()
      const all = [...held, ...queued, write]
      await settled(all)
      assert.deepEqual(outcomes(all), times(12, 'DAEMON_UNAVAILABLE'))
      await wait(1000)
      assert.equal(p.reached(), 0)
      assert.equal(p.s.sockets.size, 0)
    })
  }

  test("an answered read's late abort does not cost the queued read its socket", async () => {
    const p = await pool()
    const c = new AbortController()
    let first
    p.s.server.once('request', (req) => (first = req.socket))
    await p.m.runs.get('first', { signal: c.signal })
    c.abort()
    await p.hold(8)
    const queued = await p.queue(1)
    first.destroy()
    await settled(queued)
    assert.equal(queued[0].outcome, 'ok')
  })

  test('all 8 held are aborted: 4 queued are answered, or interrupted by the same client signal', async () => {
    const p = await pool()
    const c = new AbortController()
    const held = await p.hold(8, () => c.signal)
    const queued = await p.queue(4)
    c.abort()
    await settled([...held, ...queued])
    assert.deepEqual(outcomes(held), times(8, 'INTERRUPTED'))
    assert.deepEqual(outcomes(queued), times(4, 'ok'))

    const client = new AbortController()
    const q = await pool({ signal: client.signal })
    const all = [...(await q.hold(8)), ...(await q.queue(4))]
    client.abort()
    await settled(all)
    assert.deepEqual(outcomes(all), times(12, 'INTERRUPTED'))
  })

  test('the first queued read is aborted together with a held one', async () => {
    const p = await pool()
    const c = new AbortController()
    const first = (i) => (i === 0 ? c.signal : undefined)
    await p.hold(8, first)
    const queued = await p.queue(4, first)
    c.abort()
    await settled(queued)
    assert.deepEqual(outcomes(queued), ['INTERRUPTED', 'ok', 'ok', 'ok'])
  })

  test('the server goes away: 4 queued fail within the limit', async () => {
    const p = await pool({}, 1000)
    await p.hold(8)
    const queued = await p.queue(4)
    const started = Date.now()
    await p.s.stop()
    await settled(queued)
    assert.deepEqual(outcomes(queued), times(4, 'DAEMON_UNAVAILABLE'))
    assert.ok(Date.now() - started < 1500)
  })

  test('close() 2 ms after all 8 held are aborted: 4 queued reject, no socket stays', async () => {
    const p = await pool()
    const c = new AbortController()
    const held = await p.hold(8, () => c.signal)
    const queued = await p.queue(4)
    c.abort()
    await wait(2)
    p.m.close()
    await settled([...held, ...queued])
    assert.deepEqual(outcomes(queued), times(4, 'DAEMON_UNAVAILABLE'))
    await wait(500)
    assert.equal(p.s.sockets.size, 0)
  })
})
