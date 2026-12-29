// The client against a Mason target (U7.1–U7.10): a url with a path is the
// prefix of every call, in hub mode, with a bearer API key and an SPKI pin.
// A real daemon with the mock driver listens on TCP; an https fake with a
// self-signed key serves it under /api/v2/test-devices only, as a Mason
// node does, answers status as a hub, and serves the leases itself.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import './cloneRoot.mjs'
import { Mason, isMasonError } from '../dist/esm/index.js'
import { Transport, certificatePin } from '../dist/esm/transport.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..', 'engine')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-target-'))
const bin = process.env.MASON_TEST_BIN ?? path.join(tmp, 'mason')
process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = path.join(
  tmp,
  'home',
)
process.env.MASON_CLI_BIN = bin
for (const k of [
  'MASON_DEVICE',
  'MASON_HOLDER',
  'MASON_DAEMON',
  'MAESTRO_D_HUB',
  'MAESTRO_D_TOKEN',
  'MAESTRO_D_CA',
])
  delete process.env[k]

const PREFIX = '/api/v2/test-devices'
const KEY = 'mason-api-key'

const work = path.join(tmp, 'work')
fs.mkdirSync(work, { recursive: true })

/**
 * A self-signed certificate for 127.0.0.1, made with openssl, with an EC
 * P-256 key (as a Mason node's) or an RSA one, and its pin as openssl
 * computes it (the SHA-256 of the DER SubjectPublicKeyInfo, as curl's
 * --pinnedpubkey and `masond status` do).
 */
function selfSigned(name, keyType = 'ec') {
  const key = path.join(tmp, `${name}-key.pem`)
  const cert = path.join(tmp, `${name}-cert.pem`)
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      ...(keyType === 'ec'
        ? ['ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1']
        : ['rsa:2048']),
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
  const digest = execFileSync(
    'sh',
    [
      '-c',
      'openssl x509 -in "$1" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64',
      'sh',
      cert,
    ],
    { encoding: 'utf8' },
  ).trim()
  return {
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
    certPath: cert,
    pin: `sha256//${digest}`,
  }
}

/** @type {Mason} */ let daemon
let daemonPort = 0
/** @type {https.Server} */ let fake
let fakeURL = ''
let pair
let otherPin = ''
let rsa
/** @type {{method: string, url: string, headers: http.IncomingHttpHeaders, body?: any}[]} */
let seen = []
/** Answers for the next requests, in order, matched by a path test. */
let faults = []
let leaseSeq = 0
/** @type {Map<string, any>} */
const leases = new Map()

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Forward a request to the daemon at /v1/<rest>, returning its answer. */
function forward(req, res, rest, body) {
  const headers = { ...req.headers, authorization: 'Bearer daemon-token' }
  delete headers.host
  if (body !== undefined) headers['content-length'] = String(body.length)
  const up = http.request(
    {
      host: '127.0.0.1',
      port: daemonPort,
      method: req.method,
      path: `/v1/${rest}`,
      headers,
    },
    (ur) => {
      res.writeHead(ur.statusCode, ur.headers)
      ur.pipe(res)
    },
  )
  res.on('close', () => up.destroy())
  up.on('error', () => res.destroy())
  if (body !== undefined) up.end(body)
  else req.pipe(up)
}

/** POST a body to the daemon and resolve with its parsed answer. */
function daemonPost(rest, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body))
    const up = http.request(
      {
        host: '127.0.0.1',
        port: daemonPort,
        method: 'POST',
        path: `/v1/${rest}`,
        headers: {
          authorization: 'Bearer daemon-token',
          'content-type': 'application/json',
          'content-length': String(data.length),
        },
      },
      (ur) => {
        const chunks = []
        ur.on('data', (c) => chunks.push(c))
        ur.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
      },
    )
    up.on('error', reject)
    up.end(data)
  })
}

function handler(req, res) {
  const url = new URL(req.url, 'https://x')
  // A master without holder sessions, so each connection here has none
  // (holder.test.mjs has the sessions).
  if (url.pathname.startsWith('/api/v2/holders/'))
    return json(res, 404, { error: 'Not found' })
  const record = { method: req.method, url: req.url, headers: req.headers }
  seen.push(record)
  if (!url.pathname.startsWith(PREFIX + '/'))
    return json(res, 404, {
      ok: false,
      exitCode: 4,
      error: { code: 'NOT_FOUND', message: `no route ${url.pathname}` },
    })
  if (req.headers.authorization !== `Bearer ${KEY}`)
    return json(res, 401, {
      ok: false,
      exitCode: 4,
      error: { code: 'UNAUTHORIZED', message: 'API key required' },
    })
  const rest = url.pathname.slice(PREFIX.length + 1) + url.search
  const fault = faults.findIndex((f) => f.match.test(url.pathname))
  if (fault >= 0) {
    const [f] = faults.splice(fault, 1)
    req.resume()
    return f.act(req, res)
  }
  if (rest === 'events' || rest.startsWith('events?')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    return res.end(
      'id: 1\nevent: step\ndata: {"type":"step","device":"mock-1","seq":1}\n\n',
    )
  }
  if (url.pathname === `${PREFIX}/status`) {
    return json(res, 200, {
      ok: true,
      exitCode: 0,
      daemon: {
        name: 'node',
        pid: 1,
        apiVersion: '1',
        version: 't',
        hub: 'node',
      },
      devices: [],
    })
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', async () => {
    const raw = Buffer.concat(chunks)
    if (raw.length > 0 && /json/.test(req.headers['content-type'] ?? ''))
      record.body = JSON.parse(raw)
    if (url.pathname === `${PREFIX}/leases` && req.method === 'GET')
      return json(res, 200, {
        ok: true,
        exitCode: 0,
        leases: [...leases.values()],
      })
    if (url.pathname === `${PREFIX}/leases` && req.method === 'POST') {
      const lease = {
        id: `lease-${++leaseSeq}`,
        device: record.body.device,
        expiresAt: '2099-01-01T00:00:00Z',
        ttlSec: 600,
        holder: 'key:1',
      }
      leases.set(lease.id, lease)
      const attached = await daemonPost(
        `devices/${encodeURIComponent(lease.device)}/attach`,
        { platform: 'mock', ...(record.body.attach ?? {}) },
      )
      return json(res, 200, {
        ok: true,
        exitCode: 0,
        lease,
        device: attached.device,
      })
    }
    if (url.pathname.startsWith(`${PREFIX}/leases/`) && req.method === 'GET') {
      const lease = leases.get(
        decodeURIComponent(url.pathname.split('/').pop()),
      )
      if (!lease)
        return json(res, 409, {
          ok: false,
          exitCode: 5,
          error: { code: 'LEASE_EXPIRED', message: 'gone' },
        })
      return json(res, 200, { ok: true, exitCode: 0, lease })
    }
    if (
      url.pathname.startsWith(`${PREFIX}/leases/`) &&
      req.method === 'DELETE'
    ) {
      leases.delete(decodeURIComponent(url.pathname.split('/').pop()))
      return json(res, 200, { ok: true, exitCode: 0 })
    }
    forward(req, res, rest, raw.length > 0 ? raw : Buffer.alloc(0))
  })
}

/** Every request reached the prefix; none went to /v1/. */
function allUnderPrefix() {
  assert.ok(seen.length > 0)
  for (const r of seen) {
    assert.ok(r.url.startsWith(PREFIX + '/'), r.url)
    assert.ok(!r.url.startsWith('/v1/'), r.url)
  }
}

before(async () => {
  if (!process.env.MASON_TEST_BIN)
    execFileSync('go', ['build', '-o', bin, './cmd/mason'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  daemon = await Mason.connect({
    name: 'jstarget',
    http: '127.0.0.1:0',
    token: 'daemon-token',
    idleTimeout: 120,
  })
  daemonPort = Number(daemon.info.httpAddr.split(':').pop())
  pair = selfSigned('target')
  rsa = selfSigned('rsa', 'rsa')
  otherPin = rsa.pin
  fake = https.createServer({ key: pair.key, cert: pair.cert }, handler)
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve))
  fakeURL = `https://127.0.0.1:${fake.address().port}${PREFIX}`
})

// tmp is this run's own mkdtemp directory: the OS clears it, so nothing
// here deletes it.
after(async () => {
  fake?.close()
  fake?.closeAllConnections?.()
  await daemon?.shutdown()
})

beforeEach(() => {
  seen = []
  faults = []
  delete process.env.MAESTRO_D_TOKEN
})

describe('a url with a path', () => {
  test('U7.1 every call goes to the prefix, none to /v1/', async () => {
    const m = await Mason.connect({ url: fakeURL, token: KEY, pin: pair.pin })
    try {
      assert.equal(m.hub, true)
      assert.equal(m.name, fakeURL)
      assert.equal(m.leaseKey, fakeURL)
      await m.status()
      assert.ok(Array.isArray(await m.devices()))
      assert.deepEqual(await m.leases(), [])
      const dev = await m.lease({ device: 'mock-1' })
      assert.equal((await m.leases()).length, 1)
      await dev.tapOn('Login')
      // A file upload (putFile) and a bytes read.
      fs.writeFileSync(path.join(work, 'x.js'), 'output.fromFile = "yes"')
      await dev.runScript('x.js', { cwd: work })
      const png = await dev.screenshot()
      assert.ok(png.length > 0)
      const events = []
      for await (const ev of dev.events()) {
        events.push(ev)
        break
      }
      assert.equal(events[0]?.device, 'mock-1')
      await dev.release()
      assert.deepEqual(await m.leases(), [])
      const paths = seen.map((r) => `${r.method} ${r.url.split('?')[0]}`)
      for (const want of [
        `GET ${PREFIX}/status`,
        `GET ${PREFIX}/devices`,
        `GET ${PREFIX}/leases`,
        `POST ${PREFIX}/leases`,
        `POST ${PREFIX}/devices/mock-1/commands/tapOn`,
        `GET ${PREFIX}/devices/mock-1/screenshot`,
        `GET ${PREFIX}/events`,
        `DELETE ${PREFIX}/leases/lease-${leaseSeq}`,
      ])
        assert.ok(paths.includes(want), `${want} in ${paths.join(', ')}`)
      assert.ok(
        seen.some(
          (r) =>
            r.method === 'PUT' &&
            r.url.startsWith(`${PREFIX}/devices/mock-1/blobs/`),
        ),
        'putFile went to the prefix',
      )
      allUnderPrefix()
    } finally {
      await m.close()
    }
  })

  test('U7.2 a trailing slash is dropped; no path or / sends /v1/', async () => {
    const t = new Transport({ url: fakeURL + '//', pin: pair.pin })
    assert.equal(t.prefix, PREFIX)
    assert.equal(t.describe, fakeURL)
    assert.equal(t.wirePath('/v1/devices/x/info'), `${PREFIX}/devices/x/info`)
    assert.equal(t.wirePath('/v1/leases'), `${PREFIX}/leases`)
    assert.equal(t.wirePath('/v1?x=1'), `${PREFIX}?x=1`)
    assert.equal(t.wirePath('/v10/x'), '/v10/x')
    t.close()
    for (const url of [
      'http://127.0.0.1:1',
      'http://127.0.0.1:1/',
      '127.0.0.1:1',
    ]) {
      const plain = new Transport({ url })
      assert.equal(plain.prefix, '')
      assert.equal(plain.describe, 'http://127.0.0.1:1')
      assert.equal(plain.wirePath('/v1/devices'), '/v1/devices')
      plain.close()
    }
    // A plain daemon url keeps /v1/, cwd and no outputs header.
    const plain = await Mason.connect({
      url: `http://127.0.0.1:${daemonPort}/`,
      token: 'daemon-token',
    })
    assert.equal(plain.hub, false)
    await plain.status()
    plain.close()
  })

  test('U7.3 hub mode: no cwd, outputs named and fetched back', async () => {
    const m = await Mason.connect({ url: fakeURL, token: KEY, pin: pair.pin })
    try {
      const dev = await m.attach({ device: 'mock-1', platform: 'mock' })
      const r = await dev.takeScreenshot('shots/name', { cwd: work })
      assert.match(r.outputs[0], /^outputs\/[0-9a-f]{8}\/name\.png$/)
      assert.ok(fs.existsSync(path.join(work, 'shots', 'name.png')))
      const posts = seen.filter((x) => x.method === 'POST')
      assert.ok(posts.length > 0)
      for (const p of posts) {
        assert.equal(p.headers['x-maestro-client-outputs'], '1', p.url)
        assert.ok(!p.url.includes('cwd='), p.url)
        assert.equal(p.body?.cwd, undefined, p.url)
      }
      assert.ok(
        seen.some((x) => x.method === 'GET' && x.url.includes('/artifacts/')),
        'the output was fetched back',
      )
      allUnderPrefix()
      await dev.detach()
    } finally {
      m.close()
    }
  })

  test('U7.4 the bearer on every request, $MAESTRO_D_TOKEN without token', async () => {
    process.env.MAESTRO_D_TOKEN = KEY
    const m = await Mason.connect({ url: fakeURL, pin: pair.pin })
    try {
      await m.devices()
      const dev = await m.attach({ device: 'mock-1', platform: 'mock' })
      await dev.tapOn('X')
      for (const r of seen)
        assert.equal(r.headers.authorization, `Bearer ${KEY}`)
      await dev.detach()
    } finally {
      m.close()
    }
    seen = []
    await assert.rejects(
      Mason.connect({ url: fakeURL, token: 'wrong', pin: pair.pin }),
      (err) => isMasonError(err, 'UNAUTHORIZED'),
    )
  })
})

describe('pin', () => {
  test('U7.5 a matching pin connects the pool, the event stream and a screen stream', async () => {
    // The pin is of the SubjectPublicKeyInfo, for an EC key as for RSA.
    for (const p of [pair, rsa])
      assert.equal(certificatePin(new X509Certificate(p.cert).raw), p.pin)
    const rsaFake = https.createServer(
      { key: rsa.key, cert: rsa.cert },
      handler,
    )
    await new Promise((resolve) => rsaFake.listen(0, '127.0.0.1', resolve))
    try {
      const viaRSA = await Mason.connect({
        url: `https://127.0.0.1:${rsaFake.address().port}${PREFIX}`,
        token: KEY,
        pin: rsa.pin,
      })
      await viaRSA.devices()
      viaRSA.close()
    } finally {
      rsaFake.close()
      rsaFake.closeAllConnections()
    }
    seen = []
    const m = await Mason.connect({ url: fakeURL, token: KEY, pin: pair.pin })
    try {
      const dev = await m.attach({ device: 'mock-1', platform: 'mock' })
      for await (const ev of m.events()) {
        assert.equal(ev.device, 'mock-1')
        break
      }
      const ac = new AbortController()
      const s = await dev.stream({ signal: ac.signal })
      const reader = s.body.getReader()
      const first = await reader.read()
      assert.ok(first.value && first.value.length > 0)
      ac.abort()
      await reader.cancel().catch(() => undefined)
      assert.ok(
        seen.some((r) => r.url.startsWith(`${PREFIX}/devices/mock-1/stream`)),
      )
      await dev.detach()
    } finally {
      m.close()
    }
  })

  test('U7.5 the event streams share one agent, a socket each, and close() ends them', async () => {
    const held = []
    for (let i = 0; i < 2; i++)
      faults.push({
        match: /\/events$/,
        act: (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            'id: 1\nevent: step\ndata: {"type":"step","device":"mock-1","seq":1}\n\n',
          )
          held.push(res)
        },
      })
    const t = new Transport({
      url: fakeURL,
      token: KEY,
      pin: pair.pin,
      retryDelays: [],
    })
    const a = t.sse('/v1/events')[Symbol.asyncIterator]()
    const b = t.sse('/v1/events')[Symbol.asyncIterator]()
    // Both open at once.
    assert.equal((await a.next()).done, false)
    assert.equal((await b.next()).done, false)
    assert.equal(held.length, 2)
    assert.notEqual(held[0].socket, held[1].socket)
    t.close()
    for (const it of [a, b])
      assert.equal(
        await it.next().then(
          (r) => r.done,
          () => true,
        ),
        true,
      )
  })

  test('U7.5 a wrong pin is refused before any request, on every kind of socket', async () => {
    const wrong = { url: fakeURL, token: KEY, pin: otherPin }
    const refused = (err) =>
      isMasonError(err, 'DAEMON_UNAVAILABLE') &&
      /certificate does not match the pin/.test(err.message)
    await assert.rejects(Mason.connect(wrong), refused)
    const t = new Transport({ ...wrong, retryDelays: [] })
    await assert.rejects(t.json('/v1/devices'), refused)
    await assert.rejects(async () => {
      for await (const _ of t.sse('/v1/events')) break
    }, refused)
    await assert.rejects(t.stream('/v1/devices/mock-1/stream'), refused)
    t.close()
    assert.deepEqual(seen, [], 'the fake saw no request')
  })

  test('U7.5 a pinned request times out when the TLS handshake stalls', async () => {
    // A server that accepts TCP and never answers the ClientHello. It reads
    // (and drops) what arrives, so it sees the client close the socket.
    const sockets = []
    const stall = net.createServer((s) => {
      s.resume()
      sockets.push(s)
    })
    await new Promise((resolve) => stall.listen(0, '127.0.0.1', resolve))
    const url = `https://127.0.0.1:${stall.address().port}/api/v2/test-devices`
    const t = new Transport({
      url,
      token: KEY,
      pin: pair.pin,
      retryDelays: [],
    })
    try {
      const started = Date.now()
      await assert.rejects(
        t.json('/v1/status', { timeout: 300 }),
        (err) =>
          isMasonError(err, 'DAEMON_UNAVAILABLE') &&
          /TLS handshake within 300ms/.test(err.message),
      )
      assert.ok(Date.now() - started < 5000)
      // The stalled socket was closed.
      await new Promise((resolve) =>
        sockets.every((s) => s.destroyed || s.readableEnded)
          ? resolve()
          : sockets[0].once('close', resolve),
      )
    } finally {
      t.close()
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => stall.close(resolve))
    }
  })

  test('U7.5 a pin with ca, on http://, or malformed is USAGE', () => {
    assert.throws(
      () => new Transport({ url: fakeURL, pin: pair.pin, ca: pair.cert }),
      (err) => isMasonError(err, 'USAGE'),
    )
    assert.throws(
      () =>
        new Transport({
          url: 'http://127.0.0.1:1/api/v2/test-devices',
          pin: pair.pin,
        }),
      (err) => isMasonError(err, 'USAGE'),
    )
    assert.throws(
      () => new Transport({ url: fakeURL, pin: 'sha256//short' }),
      (err) => isMasonError(err, 'USAGE'),
    )
  })

  test('without a pin or ca, the self-signed target is refused', async () => {
    await assert.rejects(Mason.connect({ url: fakeURL, token: KEY }), (err) =>
      isMasonError(err, 'DAEMON_UNAVAILABLE'),
    )
    const viaCA = await Mason.connect({
      url: fakeURL,
      token: KEY,
      ca: pair.certPath,
    })
    await viaCA.devices()
    viaCA.close()
  })
})

describe('leases and retries', () => {
  test('U7.6 leases() on a target and on a plain daemon url', async () => {
    const m = await Mason.connect({ url: fakeURL, token: KEY, pin: pair.pin })
    const dev = await m.lease({ device: 'mock-1', attach: false })
    const listed = await m.leases()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].device, 'mock-1')
    await dev.release()
    await m.close()
    // A plain daemon is no hub: its answer to /v1/leases is passed on.
    const plain = await Mason.connect({
      url: `http://127.0.0.1:${daemonPort}`,
      token: 'daemon-token',
    })
    await assert.rejects(plain.leases(), (err) => isMasonError(err))
    plain.close()
    const leasesServer = http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers })
      json(res, 200, {
        ok: true,
        exitCode: 0,
        leases: [{ id: 'l1', device: 'd1', expiresAt: '2099-01-01T00:00:00Z' }],
      })
    })
    await new Promise((resolve) => leasesServer.listen(0, '127.0.0.1', resolve))
    seen = []
    const t = await Mason.connect({
      url: `127.0.0.1:${leasesServer.address().port}`,
    })
    assert.deepEqual(
      (await t.leases()).map((l) => l.id),
      ['l1'],
    )
    assert.equal(seen.at(-1).url, '/v1/leases')
    t.close()
    leasesServer.close()
  })

  test('U7.7 retries, the lease header and LEASE_EXPIRED with the prefix', async () => {
    const m = await Mason.connect({ url: fakeURL, token: KEY, pin: pair.pin })
    try {
      const dev = await m.lease({ device: 'mock-1' })
      const leaseId = `lease-${leaseSeq}`
      // A dropped link: the step is sent again with the same request id.
      faults.push({
        match: /\/commands\/tapOn$/,
        act: (req) => req.socket.destroy(),
      })
      await dev.tapOn('A')
      const taps = seen.filter((r) => r.url.includes('/commands/tapOn'))
      assert.equal(taps.length, 2)
      assert.equal(
        taps[0].headers['x-maestro-request-id'],
        taps[1].headers['x-maestro-request-id'],
      )
      for (const r of taps) {
        assert.equal(r.headers['x-maestro-lease'], leaseId)
        assert.ok(r.url.startsWith(`${PREFIX}/devices/mock-1/`), r.url)
      }
      // The hub ended the lease: the client forgets it.
      faults.push({
        match: /\/commands\/tapOn$/,
        act: (_req, res) =>
          json(res, 409, {
            ok: false,
            exitCode: 5,
            error: { code: 'LEASE_EXPIRED', message: 'gone' },
          }),
      })
      await assert.rejects(dev.tapOn('B'), (err) =>
        isMasonError(err, 'LEASE_EXPIRED'),
      )
      seen = []
      await m.devices()
      assert.equal(seen.at(-1).headers['x-maestro-lease'], undefined)
      leases.delete(leaseId)
      await daemonPost('devices/mock-1/detach', {})
    } finally {
      await m.close()
    }
  })
})

describe('attach and the hub option', () => {
  test('U7.9 Mason.attach with a target url, pinned, no pin in the body', async () => {
    await assert.rejects(
      Mason.attach({
        url: fakeURL,
        token: KEY,
        pin: otherPin,
        device: 'mock-1',
      }),
      (err) => isMasonError(err, 'DAEMON_UNAVAILABLE'),
    )
    assert.deepEqual(seen, [])
    for (const hub of [undefined, true]) {
      seen = []
      const dev = await Mason.attach({
        url: fakeURL,
        token: KEY,
        pin: pair.pin,
        device: 'mock-1',
        platform: 'mock',
        ...(hub ? { hub } : {}),
      })
      const att = seen.find((r) => r.url.endsWith('/devices/mock-1/attach'))
      assert.ok(att, 'the attach reached the fake')
      assert.equal(att.body.pin, undefined)
      assert.equal(att.body.url, undefined)
      allUnderPrefix()
      await dev.detach()
    }
  })

  test('U7.9 attach({hub: true, url}) with a page url still hands it to the attach', async () => {
    const pageSeen = []
    const plainHub = http.createServer((req, res) => {
      let data = ''
      req.on('data', (c) => (data += c))
      req.on('end', () => {
        pageSeen.push({
          url: req.url,
          body: data ? JSON.parse(data) : undefined,
        })
        if (req.url === '/v1/status')
          return json(res, 200, {
            ok: true,
            exitCode: 0,
            daemon: {
              name: 'hub',
              pid: 1,
              apiVersion: '1',
              version: 't',
              hub: 'hub',
            },
            devices: [],
          })
        return json(res, 200, {
          ok: true,
          exitCode: 0,
          device: { id: 'web-1', platform: 'web', ready: true, attached: true },
        })
      })
    })
    await new Promise((resolve) => plainHub.listen(0, '127.0.0.1', resolve))
    try {
      const dev = await Mason.attach({
        hub: `127.0.0.1:${plainHub.address().port}`,
        url: 'https://app.example/login',
        device: 'web-1',
      })
      const att = pageSeen.find((r) => r.url.endsWith('/attach'))
      assert.equal(att.body.url, 'https://app.example/login')
      assert.ok(dev)
    } finally {
      plainHub.close()
    }
  })

  test('U7.10 hub: true and hub: false beside a target url change nothing; a hub string with a path is a TypeError', async () => {
    for (const hub of [true, false]) {
      seen = []
      const m = await Mason.connect({
        url: fakeURL,
        hub,
        token: KEY,
        pin: pair.pin,
      })
      assert.equal(m.hub, true)
      assert.equal(m.name, fakeURL)
      await m.devices()
      allUnderPrefix()
      m.close()
    }
    await assert.rejects(
      Mason.connect({
        hub: 'https://127.0.0.1:1/api/v2/test-devices',
        token: KEY,
      }),
      TypeError,
    )
  })
})

// MasonMaster's transport settles calls on an abort and ends for good on
// close(). Every other transport keeps to what Node does.
describe('a full pool on a transport of a Mason client', () => {
  /** A pinned server that holds each request for a `/hold…` and answers the rest. */
  async function holding(run) {
    const held = []
    const server = https.createServer(
      { key: pair.key, cert: pair.cert },
      (req, res) => {
        if (/\/hold\d/.test(req.url)) held.push(res)
        else json(res, 200, { ok: true, exitCode: 0 })
      },
    )
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      await run(`https://127.0.0.1:${server.address().port}`, held)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const reads = (transport, name, n, opts) =>
    Array.from({ length: n }, (_, i) => transport.raw(`/v1/${name}${i}`, opts))

  /** Abort 8 held reads with 4 queued, then close 2 ms later. */
  async function abortThenClose(transport, held, close) {
    const c = new AbortController()
    const aborted = reads(transport, 'hold', 8, { signal: c.signal })
    const failures = Promise.allSettled(aborted)
    while (held.length < 8) await wait(5)
    const queued = reads(transport, 'queued', 4)
    await wait(30)
    c.abort()
    await wait(2)
    await close()
    for (const res of await Promise.all(queued)) assert.equal(res.status, 200)
    for (const f of await failures)
      assert.ok(isMasonError(f.reason, 'INTERRUPTED'))
    assert.equal((await transport.raw('/v1/after')).status, 200)
    transport.close()
  }

  test('queued reads are answered after an abort and a close()', async () => {
    await holding(async (url, held) => {
      const t = new Transport({ url, token: KEY, pin: pair.pin })
      await abortThenClose(t, held, () => t.close())
    })
  })

  test('and the same through Mason.connect and Mason.close()', async () => {
    await holding(async (url, held) => {
      const m = await Mason.connect({
        url: url + PREFIX,
        token: KEY,
        pin: pair.pin,
      })
      await abortThenClose(m.transport, held, () => m.close())
    })
  })

  test("a queued request's timeout does not count the wait for a socket", async () => {
    await holding(async (url, held) => {
      const t = new Transport({ url, token: KEY, pin: pair.pin })
      const holds = reads(t, 'hold', 8)
      while (held.length < 8) await wait(5)
      let settled = false
      const queued = t
        .raw('/v1/status', { timeout: 500 })
        .finally(() => (settled = true))
      await wait(1000)
      assert.equal(settled, false)
      for (const res of held) json(res, 200, {})
      assert.equal((await queued).status, 200)
      await Promise.all(holds)
      t.close()
    })
  })
})
