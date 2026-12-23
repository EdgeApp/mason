// The hub option, request ids and retries, TLS trust roots, and the error
// code tables, against a mock daemon: an HTTP server that records each
// request and can drop a connection or answer as a gateway would.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as v8 from 'node:v8'
import * as vm from 'node:vm'

import './cloneRoot.mjs'
import {
  EXIT_CODES,
  HTTP_STATUS,
  Mason,
  codeFromStatus,
  hubURL,
  isMasonError,
} from '../dist/esm/index.js'
import { isRetryableError, isRetryableResponse } from '../dist/esm/transport.js'

/** @type {{method: string, url: string, headers: http.IncomingHttpHeaders, body: any}[]} */
let requests = []
/** What the next step-running requests do: 'drop' | 'peer' | 'expired' | 'gateway' | 'device-error'. */
let plan = []
/** What the next lease POSTs do: 'drop' (grant it, then lose the answer) | undefined (ok). */
let leasePlan = []
/** The lease granted to each request id: a repeated id gets the same one, as from the engine. */
let grants = new Map()
/** What the next lease GETs answer: 'fail' (a 500 INTERNAL) | undefined (ok). */
let lookupPlan = []
/** The leases a DELETE has ended. */
let ended = new Set()
/** What the next lease DELETEs answer: 'fail' (a 500 INTERNAL) | 'expired' | 'not-found' | 'minutes' | undefined (ok). */
let releasePlan = []
/** True to answer /v1/status as a hub. */
let asHub = false

const ok = (extra) => ({ ok: true, exitCode: 0, ...extra })
const DEVICE = { id: 'mock-1', platform: 'mock', ready: true, attached: true }

function handler(req, res) {
  let data = ''
  req.on('data', (c) => (data += c))
  req.on('end', () => {
    const body = data ? JSON.parse(data) : undefined
    const url = new URL(req.url, 'http://x')
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    })
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
    }
    if (url.pathname === '/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(
        'id: 1\nevent: step\ndata: {"type":"step","device":"mock-1","seq":1}\n\n',
      )
    }
    if (url.pathname === '/v1/status') {
      return send(
        200,
        ok({
          daemon: {
            name: 'hub',
            pid: 1,
            apiVersion: '1',
            version: 't',
            ...(asHub ? { hub: 'hub' } : {}),
          },
          devices: [],
        }),
      )
    }
    if (url.pathname === '/v1/leases' && req.method === 'POST') {
      const requestId = req.headers['x-maestro-request-id']
      const replayed = grants.has(requestId)
      const lease = grants.get(requestId) ?? `lease-${grants.size + 1}`
      grants.set(requestId, lease)
      if (leasePlan.shift() === 'drop') return req.socket.destroy()
      return send(
        200,
        ok({
          lease: {
            id: lease,
            device: 'mock-1',
            expiresAt: '2099-01-01T00:00:00Z',
            ttlSec: 600,
            holder: 'me',
          },
        }),
        replayed ? { 'X-Maestro-Replayed': 'true' } : {},
      )
    }
    if (url.pathname.startsWith('/v1/leases/') && req.method === 'GET') {
      const id = url.pathname.slice('/v1/leases/'.length)
      if (lookupPlan.shift() === 'fail')
        return send(500, {
          ok: false,
          exitCode: 4,
          error: {
            code: 'INTERNAL',
            message: 'store unavailable',
            details: { store: 'leases' },
          },
        })
      if (ended.has(id))
        return send(409, {
          ok: false,
          exitCode: 5,
          error: { code: 'LEASE_EXPIRED', message: 'gone' },
        })
      return send(
        200,
        ok({
          lease: {
            id,
            device: 'mock-1',
            state: 'active',
            expiresAt: '2099-01-01T00:00:00Z',
            ttlSec: 600,
          },
        }),
      )
    }
    if (url.pathname.startsWith('/v1/leases/') && req.method === 'DELETE') {
      const next = releasePlan.shift()
      if (next === 'fail')
        return send(500, {
          ok: false,
          exitCode: 4,
          error: { code: 'INTERNAL', message: 'store unavailable' },
        })
      if (next === 'expired')
        return send(409, {
          ok: false,
          exitCode: 5,
          error: { code: 'LEASE_EXPIRED', message: 'gone' },
        })
      if (next === 'not-found')
        return send(404, {
          ok: false,
          exitCode: 4,
          error: { code: 'LEASE_NOT_FOUND', message: 'no such lease' },
        })
      if (next === 'minutes')
        return send(200, ok({ deviceMinutes: { total: 3 } }))
      ended.add(url.pathname.slice('/v1/leases/'.length))
      return send(200, ok({}))
    }
    if (url.pathname.endsWith('/attach'))
      return send(200, ok({ device: DEVICE }))
    const next = /\/(commands|steps|flows)/.test(url.pathname)
      ? plan.shift()
      : undefined
    if (next === 'drop') return req.socket.destroy()
    if (next === 'peer')
      return send(503, {
        ok: false,
        exitCode: 3,
        error: {
          code: 'PEER_UNAVAILABLE',
          message: 'hub-a is down',
          details: { hub: 'hub-a' },
        },
      })
    if (next === 'expired')
      return send(409, {
        ok: false,
        exitCode: 5,
        error: { code: 'LEASE_EXPIRED', message: 'gone' },
      })
    if (next === 'gateway') return send(502, '<html>bad gateway</html>')
    if (next === 'device-error')
      return send(502, {
        ok: false,
        exitCode: 4,
        error: { code: 'DEVICE_ERROR', message: 'driver died' },
      })
    if (url.pathname.endsWith('/steps'))
      return send(
        200,
        ok({ device: 'mock-1', results: [], passed: 0, failed: 0, skipped: 0 }),
      )
    return send(
      200,
      ok({
        device: 'mock-1',
        step: 'x',
        type: 'x',
        index: 0,
        durationMs: 0,
        artifacts: {},
      }),
    )
  })
}

/** @type {http.Server} */
let server
let addr = ''
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-hub-'))
// On a hub, inline steps and flows are packed by the binary (pack --flow).
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'engine',
)
const bin = process.env.MASON_TEST_BIN ?? path.join(tmp, 'mason')
process.env.MASON_CLI_BIN = bin
// Never the user's own ~/.mason/daemon.
process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = path.join(
  tmp,
  'home',
)

before(async () => {
  if (!process.env.MASON_TEST_BIN)
    execFileSync('go', ['build', '-o', bin, './cmd/mason'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  addr = `127.0.0.1:${server.address().port}`
})

after(() => {
  server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
  requests = []
  plan = []
  leasePlan = []
  grants = new Map()
  lookupPlan = []
  ended = new Set()
  releasePlan = []
  asHub = false
  delete process.env.MAESTRO_D_HUB
  delete process.env.MAESTRO_D_TOKEN
  delete process.env.MAESTRO_D_CA
})

const stepRequests = () =>
  requests.filter((r) => /\/(commands|steps|flows)/.test(r.url))

describe('connect({hub})', () => {
  test('devices() takes a hub stale for one lease from the page it answered', async () => {
    asHub = true
    const md = await Mason.connect({ hub: addr, token: 'tk' })
    md.transport.leases.set('p1@hub-a', 'lease-1')
    md.transport.leases.set('p2@hub-b', 'lease-2')
    const dev = (id, more = {}) => ({ id, platform: 'mock', ...more })
    const pages = {
      'lease-1': {
        devices: [
          dev('m@hub'),
          dev('p1@hub-a', { stale: true }),
          dev('gone@hub-a', { stale: true }),
          dev('p2@hub-b', { stale: true }),
        ],
        stale: [{ hub: 'hub-a' }, { hub: 'hub-b' }],
      },
      'lease-2': {
        devices: [dev('m@hub'), dev('p1@hub-a')],
        unreachable: [{ hub: 'hub-b' }],
      },
    }
    md.transport.json = async (_path, { lease }) => pages[lease]
    assert.deepEqual(await md.devices(), [
      dev('m@hub'),
      dev('p2@hub-b', { stale: true }),
      dev('p1@hub-a'),
    ])
    pages['lease-2'] = { devices: [] }
    assert.deepEqual(
      await md.devices(),
      [dev('m@hub')],
      'both answered with nothing',
    )
    pages['lease-1'] = {
      devices: [
        dev('gone@hub-a', { stale: true }),
        dev('p1@hub-a', { stale: true }),
      ],
      stale: [{ hub: 'hub-a', listedAt: '2026-12-31T10:00:00Z' }],
    }
    pages['lease-2'] = {
      devices: [dev('p1@hub-a', { stale: true })],
      stale: [{ hub: 'hub-a', listedAt: '2026-12-31T10:08:00Z' }],
    }
    assert.deepEqual(
      await md.devices(),
      [dev('p1@hub-a', { stale: true })],
      'stale for both: the newest',
    )
    pages['lease-1'] = {
      devices: [
        dev('p1@hub-a', { stale: true, attached: true }),
        dev('p2@hub-b', { attached: true }),
      ],
      stale: [{ hub: 'hub-a' }],
    }
    pages['lease-2'] = pages['lease-1']
    assert.equal(
      await md.resolveDevice(),
      'p2@hub-b',
      'a stale attachment is not the only attached device',
    )
    md.close()
  })

  test('sends the token, no cwd, and a request id on every step-running call', async () => {
    const md = await Mason.connect({ hub: addr, token: 'tk' })
    assert.equal(md.hub, true)
    assert.equal(md.name, `http://${addr}`)
    const dev = await md.attach({ device: 'mock-1' })
    await dev.tapOn('Login')
    await dev.run([{ tapOn: 'A' }])
    await dev.runYaml('- tapOn: B\n')
    await dev.flow({ yaml: 'appId: x\n---\n- tapOn: C\n' })
    const flowFile = path.join(tmp, 'flow.yaml')
    fs.writeFileSync(flowFile, 'appId: x\n---\n- tapOn: D\n')
    await dev.flow({ file: flowFile })
    for (const r of requests) assert.equal(r.headers.authorization, 'Bearer tk')
    const steps = stepRequests()
    assert.equal(steps.length, 5)
    assert.ok(!steps[0].url.includes('cwd='), steps[0].url)
    for (const r of steps.slice(1)) assert.equal(r.body.cwd, undefined)
    // From M5 on, inline steps, YAML and flow files go as bundles: no yaml,
    // file or cwd, only the manifest.
    assert.equal(steps[4].body.file, undefined)
    assert.equal(steps[4].body.yaml, undefined)
    assert.equal(steps[4].body.bundle.root, 'flow.yaml')
    for (const r of steps.slice(1, 4)) {
      assert.equal(r.body.yaml, undefined)
      assert.equal(r.body.steps, undefined)
      assert.equal(r.body.bundle.root, '.mason-inline.yaml')
    }
    const ids = steps.map((r) => r.headers['x-maestro-request-id'])
    assert.equal(new Set(ids).size, 5)
    for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/)
    await assert.rejects(
      () => dev.flow({ file: path.join(tmp, 'missing.yaml') }),
      (err) => isMasonError(err, 'USAGE'),
    )
    md.close()
  })

  test('MAESTRO_D_HUB and MAESTRO_D_TOKEN target a hub when no option does', async () => {
    process.env.MAESTRO_D_HUB = addr
    process.env.MAESTRO_D_TOKEN = 'envtok'
    const md = await Mason.connect({ name: 'ignored-once-targeted' })
    assert.equal(md.hub, true)
    const dev = await md.attach({ device: 'mock-1' })
    await dev.tapOn('X')
    assert.equal(requests.at(-1).headers.authorization, 'Bearer envtok')
    assert.ok(!requests.at(-1).url.includes('cwd='))
    md.close()
  })

  test('hub: false reaches the named local daemon whatever MAESTRO_D_HUB says', async () => {
    process.env.MAESTRO_D_HUB = addr
    process.env.MAESTRO_D_TOKEN = 't'
    const name = `hub-false-${process.pid}`
    // Local, so a daemon that is not running is refused, never answered by the hub.
    await assert.rejects(
      Mason.connect({ name, hub: false, spawn: false }),
      (err) => {
        assert.equal(err.code, 'DAEMON_UNAVAILABLE')
        assert.match(err.message, new RegExp(`daemon "${name}" is not running`))
        return true
      },
    )
    assert.equal(requests.length, 0)
    // Without it the environment's hub answers.
    const md = await Mason.connect({ name })
    assert.equal(md.hub, true)
    md.close()
  })

  test('hub: false with hubSocket is refused', async () => {
    await assert.rejects(
      Mason.connect({ hub: false, hubSocket: true }),
      new TypeError('hub: false and hubSocket cannot be combined'),
    )
    assert.equal(requests.length, 0)
  })

  test('attach with hub: false hands url to the local attach and never dials it', async () => {
    const real = Mason.connect
    const calls = []
    Mason.connect = async (opts) => {
      calls.push(opts)
      return { attach: async (o) => o }
    }
    try {
      const page = 'http://127.0.0.1:19980/dialog.html'
      const local = await Mason.attach({
        name: 'local',
        hub: false,
        platform: 'web',
        url: page,
      })
      assert.equal(calls[0].hub, false)
      assert.equal(calls[0].url, undefined)
      assert.equal(local.url, page)
      assert.equal(local.platform, 'web')
      // A named hub: url goes to the attach too, and connect dials the hub.
      const viaHub = await Mason.attach({
        hub: addr,
        platform: 'web',
        url: page,
      })
      assert.equal(calls[1].url, undefined)
      assert.equal(viaHub.url, page)
      // With no hub option url is the daemon to dial, and the attach gets none.
      const viaURL = await Mason.attach({
        url: `http://${addr}`,
        device: 'mock-1',
      })
      assert.equal(calls[2].url, `http://${addr}`)
      assert.equal(viaURL.url, undefined)
    } finally {
      Mason.connect = real
    }
  })

  test('an explicit url wins over MAESTRO_D_HUB and keeps cwd', async () => {
    process.env.MAESTRO_D_HUB = '203.0.113.1:1'
    const md = await Mason.connect({ url: `http://${addr}` })
    assert.equal(md.hub, false)
    const dev = await md.attach({ device: 'mock-1' })
    await dev.tapOn('X')
    await dev.run(['back'])
    assert.ok(stepRequests()[0].url.includes('cwd='))
    assert.equal(stepRequests()[1].body.cwd, process.cwd())
    md.close()
  })

  test('hubURL', () => {
    assert.equal(hubURL(true), 'http://localhost:7433')
    assert.equal(hubURL('h'), 'http://h:7433')
    assert.equal(hubURL('https://h:9'), 'https://h:9')
    assert.equal(hubURL('[::1]:9'), 'http://[::1]:9')
    assert.equal(hubURL('::1'), 'http://[::1]:7433')
    assert.throws(() => hubURL('ftp://h'), TypeError)
    assert.throws(() => hubURL('h/x'), TypeError)
  })

  test('a missing ca file is USAGE', async () => {
    await assert.rejects(
      () => Mason.connect({ hub: addr, ca: path.join(tmp, 'nope.pem') }),
      (err) => isMasonError(err, 'USAGE'),
    )
  })
})

describe('retry with the same request id', () => {
  test('after a dropped connection, PEER_UNAVAILABLE and a gateway error page', async () => {
    const md = await Mason.connect({ hub: addr })
    const dev = await md.attach({ device: 'mock-1' })
    plan = ['drop', 'peer', 'gateway']
    const res = await dev.tapOn('Login')
    assert.equal(res.ok, true)
    const steps = stepRequests()
    assert.equal(steps.length, 4)
    assert.equal(
      new Set(steps.map((r) => r.headers['x-maestro-request-id'])).size,
      1,
    )
    md.close()
  })

  test("a daemon's own DEVICE_ERROR is final", async () => {
    const md = await Mason.connect({ hub: addr })
    const dev = await md.attach({ device: 'mock-1' })
    plan = ['device-error']
    await assert.rejects(
      () => dev.tapOn('X'),
      (err) => isMasonError(err, 'DEVICE_ERROR'),
    )
    assert.equal(stepRequests().length, 1)
    md.close()
  })

  test('gives up after three retries', async () => {
    const md = await Mason.connect({ hub: addr })
    const dev = await md.attach({ device: 'mock-1' })
    plan = ['peer', 'peer', 'peer', 'peer']
    await assert.rejects(
      () => dev.tapOn('X'),
      (err) => isMasonError(err, 'PEER_UNAVAILABLE') && err.exitCode === 3,
    )
    assert.equal(stepRequests().length, 4)
    md.close()
  })

  test('classification', () => {
    assert.equal(
      isRetryableError(Object.assign(new Error('x'), { code: 'ECONNRESET' })),
      true,
    )
    assert.equal(
      isRetryableError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })),
      true,
    )
    assert.equal(isRetryableError(new Error('socket hang up')), true)
    assert.equal(
      isRetryableError(
        Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      ),
      false,
    )
    assert.equal(isRetryableError(undefined), false)
    assert.equal(isRetryableResponse(504, ''), true)
    assert.equal(isRetryableResponse(503, 'busy'), false)
    assert.equal(isRetryableResponse(200, ''), false)
  })
})

describe('error codes', () => {
  // The same table as pkg/daemon TestCodes_Table.
  const TABLE = {
    COMMAND_FAILED: [1, 422],
    USAGE: [2, 400],
    DAEMON_UNAVAILABLE: [3, 503],
    DEVICE_ERROR: [4, 502],
    BUSY: [5, 409],
    DEVICE_EXTERNAL: [5, 409],
    DEVICE_IN_USE: [5, 409],
    DEVICE_NOT_FOUND: [4, 404],
    DEVICE_NOT_ATTACHED: [2, 404],
    INTERRUPTED: [130, 499],
    INTERNAL: [4, 500],
    FORBIDDEN: [2, 403],
    PEER_UNAVAILABLE: [3, 503],
    HUB_NAME_TAKEN: [5, 409],
    HUB_RUNNING: [2, 409],
    HUB_VERSION: [5, 409],
    LEASE_REQUIRED: [5, 409],
    LEASE_EXPIRED: [5, 409],
    LEASE_NOT_STARTED: [5, 409],
    CAPTURE_UNAVAILABLE: [4, 503],
    UNSUPPORTED: [2, 501],
    CAPABILITY_UNAVAILABLE: [2, 501],
    FORWARD_LIMIT: [5, 409],
    NO_FORWARD_PORT: [3, 503],
    // The client's own; the daemon has no such code.
    DOWNLOAD_STALLED: [3, 504],
    HOLDER_ENDED: [5, 410],
  }
  test('EXIT_CODES and HTTP_STATUS agree with the daemon for every code', () => {
    assert.deepEqual(Object.keys(EXIT_CODES).sort(), Object.keys(TABLE).sort())
    assert.deepEqual(Object.keys(HTTP_STATUS).sort(), Object.keys(TABLE).sort())
    for (const [code, [exit, status]] of Object.entries(TABLE)) {
      assert.equal(EXIT_CODES[code], exit, code)
      assert.equal(HTTP_STATUS[code], status, code)
    }
  })
  test('codeFromStatus', () => {
    const want = {
      422: 'COMMAND_FAILED',
      400: 'USAGE',
      401: 'USAGE',
      403: 'FORBIDDEN',
      503: 'DAEMON_UNAVAILABLE',
      502: 'DEVICE_ERROR',
      409: 'BUSY',
      404: 'DEVICE_NOT_FOUND',
      501: 'UNSUPPORTED',
      418: 'INTERNAL',
    }
    for (const [status, code] of Object.entries(want))
      assert.equal(codeFromStatus(Number(status)), code, status)
  })
})

// A self-signed certificate for 127.0.0.1, made with openssl when it is
// installed.
function selfSigned() {
  try {
    const key = path.join(tmp, 'key.pem')
    const cert = path.join(tmp, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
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
    return {
      key: fs.readFileSync(key),
      cert: fs.readFileSync(cert),
      certPath: cert,
    }
  } catch {
    return undefined
  }
}

describe('TLS', () => {
  const pair = selfSigned()
  test(
    'an https hub with a ca trust root, and without one',
    { skip: !pair && 'openssl is not installed' },
    async () => {
      const tlsServer = https.createServer(
        { key: pair.key, cert: pair.cert },
        handler,
      )
      await new Promise((resolve) => tlsServer.listen(0, '127.0.0.1', resolve))
      const hub = `https://127.0.0.1:${tlsServer.address().port}`
      try {
        const md = await Mason.connect({ hub, ca: pair.certPath })
        const dev = await md.attach({ device: 'mock-1' })
        await dev.tapOn('X')
        // The event stream trusts the same ca as every other call.
        const events = []
        for await (const ev of md.events()) {
          events.push(ev)
          break
        }
        assert.equal(events[0]?.device, 'mock-1')
        md.close()
        process.env.MAESTRO_D_CA = pair.certPath
        const viaEnv = await Mason.connect({ hub })
        viaEnv.close()
        delete process.env.MAESTRO_D_CA
        const pem = await Mason.connect({ hub, ca: pair.cert.toString() })
        pem.close()
        await assert.rejects(
          () => Mason.connect({ hub }),
          (err) =>
            isMasonError(err, 'DAEMON_UNAVAILABLE') && err.exitCode === 3,
        )
      } finally {
        tlsServer.close()
      }
    },
  )
})

describe('leases.json', () => {
  test('the format the CLI reads: record, replace by id, find, drop, prune; an unreadable file reads as empty', async () => {
    const lf = await import('../dist/esm/leasefile.js')
    const saved = process.env.MASON_DAEMON_HOME
    process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mason-leasefile-'),
    )
    try {
      assert.deepEqual(lf.loadLeases(), [])
      const future = new Date(Date.now() + 3600_000)
        .toISOString()
        .replace(/\.\d+Z$/, 'Z')
      await lf.recordLease('http://hub:7433', {
        id: 'l1',
        device: 'd1@hub',
        expiresAt: future,
        ttlSec: 600,
        holder: 'me',
      })
      await lf.recordLease('http://hub:7433', {
        id: 'l2',
        device: 'd2@hub',
        expiresAt: '',
        ttlSec: 0,
      })
      await lf.recordLease('unix:hub', {
        id: 'l3',
        device: 'd1@hub',
        expiresAt: future,
        ttlSec: 600,
      })
      // Re-recording a lease id replaces its entry.
      await lf.recordLease('http://hub:7433', {
        id: 'l1',
        device: 'd1@hub',
        expiresAt: future,
        ttlSec: 900,
      })
      assert.equal(lf.findLease('http://hub:7433', 'd1@hub').id, 'l1')
      assert.equal(lf.findLease('http://hub:7433', 'd1@hub').ttlSec, 900)
      assert.equal(
        lf.loadLeases().filter((r) => r.hub === 'http://hub:7433').length,
        2,
      )
      const file = JSON.parse(fs.readFileSync(lf.leasesPath(), 'utf8'))
      assert.deepEqual(Object.keys(file.leases.find((r) => r.id === 'l2')), [
        'hub',
        'device',
        'id',
      ])
      assert.equal(fs.statSync(lf.leasesPath()).mode & 0o777, 0o600)
      await lf.dropLease('http://hub:7433', 'l1')
      await lf.dropLease('http://hub:7433', 'nothing')
      assert.equal(lf.findLease('http://hub:7433', 'd1@hub'), undefined)
      assert.equal(lf.findLease('unix:hub', 'd1@hub').id, 'l3')
      await lf.recordLease('unix:hub', {
        id: 'old',
        device: 'd9',
        expiresAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
        ttlSec: 1,
      })
      assert.equal(
        lf.findLease('unix:hub', 'd9'),
        undefined,
        'a week-old entry is pruned',
      )
      fs.writeFileSync(lf.leasesPath(), '{')
      assert.deepEqual(lf.loadLeases(), [])
    } finally {
      process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = saved
    }
  })
})

describe('release', () => {
  test('a release the hub fails keeps the lease, here and in leases.json, so it can be released again', async () => {
    const lf = await import('../dist/esm/leasefile.js')
    const saved = process.env.MASON_DAEMON_HOME
    const home = path.join(tmp, 'release-home')
    fs.mkdirSync(home, { recursive: true })
    process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = home
    asHub = true
    try {
      const md = await Mason.connect({ url: `http://${addr}` })
      const dev = await md.lease({
        select: { platform: 'mock' },
        attach: false,
      })
      assert.equal(dev.lease.id, 'lease-1')
      assert.equal(lf.findLease(md.leaseKey, 'mock-1').id, 'lease-1')

      releasePlan = ['fail']
      await assert.rejects(
        () => dev.release(),
        (err) => isMasonError(err, 'INTERNAL'),
      )
      assert.equal(dev.lease?.id, 'lease-1', 'the handle keeps the lease')
      assert.equal(
        lf.findLease(md.leaseKey, 'mock-1')?.id,
        'lease-1',
        'leases.json keeps the lease',
      )

      // close() swallows the failure, and still keeps the lease for another try.
      releasePlan = ['fail']
      await md.close()
      assert.equal(lf.findLease(md.leaseKey, 'mock-1')?.id, 'lease-1')

      // A second try that succeeds forgets it.
      await dev.release()
      assert.equal(dev.lease, undefined)
      assert.equal(lf.findLease(md.leaseKey, 'mock-1'), undefined)
      const deletes = requests.filter(
        (r) => r.method === 'DELETE' && r.url === '/v1/leases/lease-1',
      )
      assert.equal(deletes.length, 3)

      // A hub that answers LEASE_EXPIRED has ended it already: forgotten too.
      const md2 = await Mason.connect({ url: `http://${addr}` })
      const dev2 = await md2.lease({
        select: { platform: 'mock' },
        attach: false,
      })
      releasePlan = ['expired']
      await dev2.release()
      assert.equal(dev2.lease, undefined)
      assert.equal(lf.findLease(md2.leaseKey, 'mock-1'), undefined)
      await md2.close()
    } finally {
      process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = saved
      if (saved === undefined)
        (delete process.env.MASON_DAEMON_HOME,
          delete process.env.MAESTRO_D_HOME)
    }
  })

  test('a client binary that cannot write leases.json leaves the lease usable and warns', async () => {
    const saved = {
      home: process.env.MASON_DAEMON_HOME,
      bin: process.env.MASON_CLI_BIN,
    }
    const home = path.join(tmp, 'old-client-home')
    fs.mkdirSync(home, { recursive: true })
    process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = home
    // A 3.x client has no lease-file-update command.
    const old = path.join(tmp, 'old-maestro-d')
    fs.writeFileSync(
      old,
      '#!/bin/sh\necho "unknown command \"$1\" for \"maestro-d\"" >&2\nexit 1\n',
      { mode: 0o755 },
    )
    asHub = true
    const warnings = []
    const onWarning = (w) => warnings.push(w)
    process.on('warning', onWarning)
    try {
      const lf = await import('../dist/esm/leasefile.js')
      await assert.rejects(
        () =>
          lf.recordLease(
            'h',
            { id: 'x', device: 'd' },
            undefined,
            true,
            undefined,
            old,
          ),
        /lease-file-update could not update .*unknown command/,
      )
      // An update larger than the pipe buffer is still being written when the
      // binary exits, so the write fails (EPIPE, or ENOTCONN on macOS); that
      // comes back through the promise, not as an uncaught exception.
      await assert.rejects(
        () =>
          lf.recordLease(
            'h',
            { id: 'x', device: 'd'.repeat(1 << 20) },
            undefined,
            true,
            undefined,
            old,
          ),
        /lease-file-update could not update .*unknown command/,
      )
      const md = await Mason.connect({ url: `http://${addr}` })
      process.env.MASON_CLI_BIN = old
      const dev = await md.lease({
        select: { platform: 'mock' },
        attach: false,
      })
      assert.equal(dev.lease.id, 'lease-1')
      await dev.release()
      await md.close()
      await new Promise((resolve) => setImmediate(resolve))
      const ours = warnings
        .filter((w) => w.code === 'MASON_LEASE_FILE')
        .map((w) => w.message)
      assert.equal(ours.length, 2, ours.join('\n'))
      assert.match(ours[0], /could not record lease lease-1: .*unknown command/)
      assert.match(ours[1], /could not drop lease lease-1: /)
      assert.deepEqual(lf.loadLeases(), [])
    } finally {
      process.off('warning', onWarning)
      for (const [key, value] of [
        ['MASON_DAEMON_HOME', saved.home],
        ['MAESTRO_D_HOME', saved.home],
        ['MASON_CLI_BIN', saved.bin],
      ]) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

/** Run `body` against the hub with a home of its own, so its leases.json starts empty. */
async function onHub(name, body, target = { url: `http://${addr}` }) {
  const lf = await import('../dist/esm/leasefile.js')
  const saved = process.env.MASON_DAEMON_HOME
  const home = path.join(tmp, name)
  fs.mkdirSync(home, { recursive: true })
  process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = home
  asHub = true
  const md = await Mason.connect(target)
  try {
    await body(md, (device) => lf.findLease(md.leaseKey, device)?.id)
  } finally {
    await md.close()
    process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = saved
  }
}

const leasePosts = () =>
  requests.filter((r) => r.method === 'POST' && r.url === '/v1/leases')
const leaseDeletes = () => requests.filter((r) => r.method === 'DELETE')
const leaseGets = () =>
  requests.filter((r) => r.method === 'GET' && r.url.startsWith('/v1/leases/'))
const MOCK = { select: { platform: 'mock' }, attach: false }

describe('lease({requestId})', () => {
  test('two calls with one id send the same header and get the same lease', async () => {
    await onHub('request-id-home', async (md) => {
      const a = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const b = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      assert.deepEqual(
        leasePosts().map((r) => r.headers['x-maestro-request-id']),
        ['attempt-1', 'attempt-1'],
      )
      assert.equal(a.lease.id, 'lease-1')
      assert.equal(b.lease.id, 'lease-1')
      const c = await md.lease({ ...MOCK, requestId: 'attempt-2' })
      assert.equal(c.lease.id, 'lease-2')
    })
  })

  test('a lease whose answer is lost is sent again with the same id', async () => {
    await onHub('request-id-reset-home', async (md) => {
      leasePlan = ['drop']
      const dev = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      assert.equal(dev.lease.id, 'lease-1')
      assert.deepEqual(
        leasePosts().map((r) => r.headers['x-maestro-request-id']),
        ['attempt-1', 'attempt-1'],
      )
    })
  })

  test('without one, each call sends a UUID of its own', async () => {
    await onHub('request-id-default-home', async (md) => {
      await md.lease(MOCK)
      await md.lease(MOCK)
      const ids = leasePosts().map((r) => r.headers['x-maestro-request-id'])
      assert.equal(ids.length, 2)
      assert.notEqual(ids[0], ids[1])
      for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/)
    })
  })

  test('one that is blank, or no header can carry, is a TypeError and sends nothing', async () => {
    await onHub('request-id-empty-home', async (md) => {
      requests = []
      for (const requestId of ['', ' ', '\t', 'attempt-1\n'])
        await assert.rejects(md.lease({ ...MOCK, requestId }), TypeError)
      assert.equal(requests.length, 0)
    })
  })

  test('only a repeated grant is looked up, and another client gets it too', async () => {
    await onHub('request-id-lookup-home', async (md) => {
      leasePlan = ['drop']
      await md.lease(MOCK)
      await md.lease({ ...MOCK, requestId: 'attempt-1' })
      assert.equal(leaseGets().length, 0)
      const next = await Mason.connect({ url: `http://${addr}` })
      const dev = await next.lease({ ...MOCK, requestId: 'attempt-1' })
      assert.equal(dev.lease.id, 'lease-2')
      assert.deepEqual(
        leaseGets().map((r) => r.url),
        ['/v1/leases/lease-2'],
      )
      await next.close()
    })
  })

  test('a repeated grant whose lease has ended is LEASE_EXPIRED, and the live lease stays', async () => {
    await onHub('request-id-ended-home', async (md, onFile) => {
      const first = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      await first.release()
      const live = await md.lease({ ...MOCK, requestId: 'attempt-2' })
      await assert.rejects(
        md.lease({ ...MOCK, requestId: 'attempt-1' }),
        (err) => isMasonError(err, 'LEASE_EXPIRED'),
      )
      assert.equal(onFile('mock-1'), 'lease-2')
      await live.tapOn('A')
      assert.equal(requests.at(-1).headers['x-maestro-lease'], 'lease-2')
    })
  })

  test('a failed attach releases the lease it took, and leaves a repeated grant held', async () => {
    const attach = { appFile: path.join(tmp, 'missing.apk') }
    const ask = { select: MOCK.select, attach, requestId: 'attempt-1' }
    await onHub(
      'request-id-attach-home',
      async (md) => {
        await assert.rejects(md.lease(ask))
        assert.deepEqual(
          leaseDeletes().map((r) => r.url),
          ['/v1/leases/lease-1'],
        )

        const held = await md.lease({ ...MOCK, requestId: 'attempt-2' })
        const again = { ...ask, requestId: 'attempt-2' }
        await assert.rejects(md.lease(again))
        const next = await Mason.connect({ hub: addr })
        await assert.rejects(next.lease(again))
        await next.close()
        assert.equal(leaseDeletes().length, 1)
        // The handle that has it still sends it.
        await held.tapOn('A')
        assert.equal(requests.at(-1).headers['x-maestro-lease'], 'lease-2')
      },
      { hub: addr },
    )
  })

  test('a lost answer, then a failed attach or lookup: the error names the lease left held', async () => {
    const attach = { appFile: path.join(tmp, 'missing.apk') }
    const ask = { select: MOCK.select, attach, requestId: 'attempt-1' }
    await onHub(
      'request-id-lost-home',
      async (md, onFile) => {
        leasePlan = ['drop']
        await assert.rejects(md.lease(ask), (err) => {
          assert.ok(isMasonError(err, 'USAGE'))
          assert.deepEqual(err.details, { lease: 'lease-1' })
          assert.deepEqual(err.toJSON().error.details, { lease: 'lease-1' })
          return true
        })
        assert.equal(leasePosts().length, 2)
        assert.equal(leaseDeletes().length, 0)
        assert.equal(onFile('mock-1'), undefined)
        await md.release('lease-1')
        assert.deepEqual(
          leaseDeletes().map((r) => r.url),
          ['/v1/leases/lease-1'],
        )

        leasePlan = ['drop']
        lookupPlan = ['fail']
        await assert.rejects(
          md.lease({ ...MOCK, requestId: 'attempt-2' }),
          (err) => {
            assert.ok(isMasonError(err, 'INTERNAL'))
            assert.deepEqual(err.details, { store: 'leases', lease: 'lease-2' })
            return true
          },
        )

        // An id of the client's own is released, so nothing is left to name.
        leasePlan = ['drop']
        await assert.rejects(
          md.lease({ select: MOCK.select, attach }),
          (err) => err.details === undefined,
        )
        assert.equal(leaseDeletes().at(-1).url, '/v1/leases/lease-3')
      },
      { hub: addr },
    )
  })
})

describe('release(leaseId)', () => {
  test('ends the lease, drops it from leases.json and stops sending it', async () => {
    await onHub('release-id-home', async (md, onFile) => {
      const dev = await md.lease(MOCK)
      await dev.tapOn('A')
      assert.equal(requests.at(-1).headers['x-maestro-lease'], 'lease-1')
      assert.equal(onFile('mock-1'), 'lease-1')

      assert.deepEqual(await md.release('lease-1'), {})
      assert.deepEqual(
        leaseDeletes().map((r) => r.url),
        ['/v1/leases/lease-1'],
      )
      assert.equal(onFile('mock-1'), undefined)
      await dev.tapOn('B')
      assert.equal(requests.at(-1).headers['x-maestro-lease'], undefined)
    })
  })

  test('needs no handle, encodes the id and answers the device minutes', async () => {
    await onHub('release-id-bare-home', async (md) => {
      releasePlan = ['minutes']
      assert.deepEqual(await md.release('a/b c'), {
        deviceMinutes: { total: 3 },
      })
      assert.equal(leaseDeletes()[0].url, '/v1/leases/a%2Fb%20c')
    })
  })

  test('clears every handle on the lease with one DELETE, and close() sends no other', async () => {
    await onHub('release-id-handles-home', async (md) => {
      const a = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const b = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const c = await md.attach({ device: 'mock-1' })
      const handles = [a, b, c]
      for (const dev of handles) assert.equal(dev.lease?.id, 'lease-1')
      assert.equal(c.info.attached, true)

      await md.release('lease-1')
      for (const dev of handles) {
        assert.equal(dev.lease, undefined)
        assert.equal(dev.info.attached, false)
      }
      for (const dev of handles) await dev.release()
      await md.close()
      assert.equal(leaseDeletes().length, 1)
    })
  })

  test('clears the handles left after one of them released itself', async () => {
    await onHub('release-id-sibling-home', async (md) => {
      const a = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const b = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const c = await md.attach({ device: 'mock-1' })
      await a.release()
      assert.equal(a.lease, undefined)
      // A handle's own release() leaves the other handles as they are.
      assert.equal(b.lease?.id, 'lease-1')
      assert.equal(c.lease?.id, 'lease-1')

      releasePlan = ['expired']
      await md.release('lease-1')
      assert.equal(b.lease, undefined)
      assert.equal(c.lease, undefined)
      assert.equal(c.info.attached, false)
    })
  })

  test('clears every handle after a request found the lease expired', async () => {
    await onHub('release-id-step-expired-home', async (md) => {
      const a = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const b = await md.lease({ ...MOCK, requestId: 'attempt-1' })
      const c = await md.attach({ device: 'mock-1' })
      plan = ['expired']
      await assert.rejects(a.tapOn('A'), (err) =>
        isMasonError(err, 'LEASE_EXPIRED'),
      )

      releasePlan = ['expired']
      await md.release('lease-1')
      for (const dev of [a, b, c]) assert.equal(dev.lease, undefined)
    })
  })

  test('handles are not kept past their use, and close() clears what is left', async () => {
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc')
    const collect = async () => {
      for (let i = 0; i < 5; i++) {
        gc()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    await onHub('release-id-gc-home', async (md) => {
      const refs = []
      const round = async () => {
        const dev = await md.lease(MOCK)
        for (let i = 0; i < 3; i++)
          refs.push(new WeakRef(await md.attach({ device: 'mock-1' })))
        await dev.release()
        refs.push(new WeakRef(dev))
      }
      for (let i = 0; i < 5; i++) await round()
      await collect()
      const alive = refs.filter((ref) => ref.deref()).length
      // The last round's can still be on the stack of a settled call.
      assert.ok(alive <= 4, `${alive} of ${refs.length} handles alive`)
      assert.ok(md.bound.size <= 1, `${md.bound.size} leases kept`)

      const dev = await md.lease(MOCK)
      const sibling = await md.attach({ device: 'mock-1' })
      await dev.release()
      assert.ok(sibling.lease)
      assert.ok(md.bound.size > 0)
      await md.close()
      assert.equal(md.bound.size, 0)
    })
  })

  for (const answer of ['expired', 'not-found']) {
    test(`a lease already gone (${answer}) resolves and is forgotten`, async () => {
      await onHub(`release-id-${answer}-home`, async (md, onFile) => {
        const dev = await md.lease(MOCK)
        releasePlan = [answer]
        assert.deepEqual(await md.release('lease-1'), {})
        assert.equal(dev.lease, undefined)
        assert.equal(onFile('mock-1'), undefined)
      })
    })
  }

  test('any other failure rejects and keeps the lease, so it can be released again', async () => {
    await onHub('release-id-fail-home', async (md, onFile) => {
      const dev = await md.lease(MOCK)
      releasePlan = ['fail']
      await assert.rejects(md.release('lease-1'), (err) =>
        isMasonError(err, 'INTERNAL'),
      )
      assert.equal(dev.lease?.id, 'lease-1')
      assert.equal(onFile('mock-1'), 'lease-1')
      await md.release('lease-1')
      assert.equal(dev.lease, undefined)
      assert.equal(onFile('mock-1'), undefined)
    })
  })

  test('an empty id is a TypeError and sends nothing', async () => {
    await onHub('release-id-empty-home', async (md) => {
      requests = []
      await assert.rejects(md.release(''), TypeError)
      assert.equal(requests.length, 0)
    })
  })
})
