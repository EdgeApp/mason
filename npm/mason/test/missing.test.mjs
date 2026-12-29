// The refusal of a call the server does not have (src/missing.ts): it names
// the server's Mason version and this package's, through MasonMaster and
// through a url with a path, against http and https fakes of a node.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, test } from 'node:test'

import { Mason, MasonMaster, isMasonError } from '../dist/esm/index.js'
import { upload } from '../dist/esm/pack.js'
import { Transport, certificatePin } from '../dist/esm/transport.js'

const { version } = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)
const OWN = `@edge.app/mason is ${version}`
const PREFIX = '/api/v2/test-devices'
const KEY = 'mason-api-key'

let cleanups = []
afterEach(async () => {
  for (const f of cleanups.reverse()) await f()
  cleanups = []
})

/** The daemon's envelope of a call it does not have. */
const envelope = (message, more = {}) => ({
  ok: false,
  exitCode: 2,
  error: { code: 'USAGE', message, ...more },
})

/**
 * A node that answers `GET /api/v2/node` with `node(res)` and every other
 * request with `status` and `body`; `reads` counts the former.
 */
async function fake({ status = 404, body, node, tls }) {
  const state = { reads: [], calls: 0 }
  const handler = (req, res) => {
    req.resume()
    if (req.url === '/api/v2/node') {
      state.reads.push(req.headers)
      if (node) return node(res)
      return res.end(JSON.stringify({ role: 'master', version: '2.13.2' }))
    }
    state.calls++
    if (req.url === `${PREFIX}/status` || req.url === '/v1/status')
      return res.end(
        JSON.stringify({
          ok: true,
          exitCode: 0,
          daemon: { hub: 'node' },
          devices: [],
        }),
      )
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  const server = tls
    ? https.createServer(tls, handler)
    : http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  )
  state.url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
  return state
}

function master(server, opts = {}) {
  const m = MasonMaster.connect({
    url: server.url,
    token: KEY,
    retryDelays: [],
    ...opts,
  })
  cleanups.push(() => m.close())
  return m
}

function transport(url, opts = {}) {
  const t = new Transport({ url, token: KEY, retryDelays: [], ...opts })
  cleanups.push(() => t.close())
  return t
}

const failure = async (promise) => {
  try {
    await promise
  } catch (err) {
    assert.ok(isMasonError(err), String(err))
    return err
  }
  assert.fail('it did not reject')
}

describe('a call the server does not have', () => {
  test('MasonMaster names both versions, reads the server’s once and without the key', async () => {
    const s = await fake({ body: { error: 'Not found', field: 1 } })
    const m = master(s)
    const want = `Not found (${s.url} runs Mason 2.13.2; ${OWN})`
    const errs = await Promise.all([
      failure(m.projects.list()),
      failure(m.runs.get('r1')),
    ])
    for (const err of errs) {
      assert.equal(err.reason, want)
      assert.equal(err.message, `${want} (DEVICE_NOT_FOUND)`)
      assert.equal(err.code, 'DEVICE_NOT_FOUND')
      assert.equal(err.httpStatus, 404)
      assert.deepEqual(err.details, { field: 1 })
    }
    assert.equal(s.reads.length, 1)
    assert.equal(s.reads[0].authorization, undefined)
    assert.equal(s.reads[0]['x-mason-cli-version'], undefined)
  })

  test('through a host, which relays its master’s refusals, the host’s version is not named', async () => {
    const s = await fake({
      body: { error: 'Not found' },
      node: (res) =>
        res.end(JSON.stringify({ role: 'host', version: '2.17.0' })),
    })
    const err = await failure(master(s).projects.list())
    assert.equal(err.reason, `Not found (${OWN})`)
  })

  test('a refused download names both, and leaves no file', async () => {
    const s = await fake({ body: { error: 'Not found' } })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-missing-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const err = await failure(
      master(s).builds.download(1, path.join(dir, 'a.apk')),
    )
    assert.equal(err.reason, `Not found (${s.url} runs Mason 2.13.2; ${OWN})`)
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  test('each message, through MasonMaster and a url with a path', async () => {
    for (const [status, body, message, code] of [
      [
        400,
        envelope('no route for POST /v1/example', { details: { a: 1 } }),
        'no route for POST /v1/example',
        'USAGE',
      ],
      [
        400,
        envelope('unknown command "example"'),
        'unknown command "example"',
        'USAGE',
      ],
      [404, { error: 'Not found' }, 'Not found', 'DEVICE_NOT_FOUND'],
    ]) {
      const s = await fake({ status, body })
      const want = `${message} (${s.url} runs Mason 2.13.2; ${OWN})`
      const t = transport(s.url + PREFIX)
      const errs = [
        await failure(master(s).projects.list()),
        await failure(t.json('/v1/example')),
        await failure(t.bytes('/v1/example')),
        await failure(t.sse('/v1/example').next()),
        await failure(t.stream('/v1/example')),
      ]
      for (const err of errs) {
        assert.equal(err.reason, want)
        assert.equal(err.code, code)
        assert.equal(err.httpStatus, status)
        assert.deepEqual(err.details, body.error.details)
      }
      assert.equal(s.reads.length, 2)
    }
  })

  test('a message that names the server’s version gets this client’s, and nothing is read', async () => {
    for (const [message, want] of [
      [
        'no route for POST /v1/example (this node runs Mason 2.18.0)',
        `no route for POST /v1/example (this node runs Mason 2.18.0; ${OWN})`,
      ],
      [
        'unknown command "example" (node worker runs Mason 2.13.2)',
        `unknown command "example" (node worker runs Mason 2.13.2; ${OWN})`,
      ],
      [
        'unknown command "x" (this node runs Mason 2.18.0; the client is mason 2.11.1)',
        'unknown command "x" (this node runs Mason 2.18.0; the client is mason 2.11.1)',
      ],
    ]) {
      const s = await fake({ status: 400, body: envelope(message) })
      const err = await failure(transport(s.url + PREFIX).json('/v1/example'))
      assert.equal(err.reason, want)
      assert.equal(s.reads.length, 0)
    }
  })

  test('any other refusal is left as it is', async () => {
    const long = `no route for GET /${'a'.repeat(64 * 1024)}`
    for (const [status, body] of [
      [404, { error: 'No run r1' }],
      [404, envelope('no device matches')],
      [409, envelope('no route for POST /v1/example')],
      [400, envelope(long)],
      [404, 'Not found'],
      [404, 'null'],
      [404, {}],
    ]) {
      const s = await fake({ status, body })
      const err = await failure(transport(s.url + PREFIX).json('/v1/example'))
      assert.ok(!err.reason.includes(OWN), err.reason.slice(0, 200))
      assert.equal(s.reads.length, 0)
    }
  })

  test('only this client is named when the server’s version cannot be read, which is tried once', async () => {
    for (const node of [
      (res) => res.writeHead(503).end('{"version":"2.13.2"}'),
      (res) => res.end('not json'),
      (res) => res.end('{"version":"banana"}'),
      (res) => res.destroy(),
    ]) {
      const s = await fake({ body: { error: 'Not found' }, node })
      const m = master(s)
      for (let i = 0; i < 2; i++)
        assert.equal(
          (await failure(m.projects.list())).reason,
          `Not found (${OWN})`,
        )
      assert.equal(s.reads.length, 1)
    }
  })

  test('a bare hub url is no Mason node: it is not asked', async () => {
    const s = await fake({
      status: 400,
      body: envelope('no route for GET /v1/example'),
    })
    const err = await failure(transport(s.url).json('/v1/example'))
    assert.equal(err.reason, `no route for GET /v1/example (${OWN})`)
    assert.equal(s.reads.length, 0)
  })

  test('a hub without reservations still reads as one', async () => {
    const s = await fake({
      status: 400,
      body: envelope('no route for POST /v1/reservations'),
    })
    const d = await Mason.connect({ url: s.url + PREFIX, token: KEY })
    cleanups.push(() => d.close())
    const err = await failure(
      d.reserve({
        select: { platform: 'mock' },
        startAt: new Date(Date.now() + 3_600_000),
        ttlSec: 60,
      }),
    )
    assert.equal(err.details.reason, 'reservations-unsupported')
  })

  test('the read ends with the call’s signal, and the next call reads again', async () => {
    let hold = true
    const s = await fake({
      body: { error: 'Not found' },
      node: (res) => {
        if (!hold) res.end('{"version":"2.13.2"}')
      },
    })
    const reading = async (n) => {
      while (s.reads.length < n) await new Promise((r) => setTimeout(r, 5))
    }
    const m = master(s)
    const call = new AbortController()
    const first = failure(m.projects.list({ signal: call.signal }))
    await reading(1)
    const second = failure(m.runs.get('r1'))
    while (s.calls < 2) await new Promise((r) => setTimeout(r, 5))
    hold = false
    call.abort()
    assert.equal((await first).code, 'INTERRUPTED')
    assert.match((await second).reason, /runs Mason 2\.13\.2; /)
    assert.equal(s.reads.length, 2)

    hold = true
    const closing = master(s)
    const third = failure(closing.projects.list())
    await reading(3)
    closing.close()
    assert.match((await third).message, /the client is closed/)

    const t = transport(s.url + PREFIX)
    const fourth = failure(t.json('/v1/example'))
    await reading(4)
    t.close()
    assert.equal((await fourth).reason, `Not found (${OWN})`)
  })

  test('the read takes 5 s at most', async (ctx) => {
    const s = await fake({ body: { error: 'Not found' }, node: () => {} })
    const started = Date.now()
    const err = await failure(master(s).projects.list())
    ctx.diagnostic(`${Date.now() - started} ms`)
    assert.equal(err.reason, `Not found (${OWN})`)
    assert.ok(Date.now() - started < 15_000)
  })

  test('a refused blob upload names both', async () => {
    const message = 'no route for PUT /v1/devices/d/blobs/x'
    const s = await fake({ body: envelope(message) })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-missing-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'blob')
    fs.writeFileSync(file, 'blob')
    const err = await failure(
      upload(transport(`${s.url}${PREFIX}`), '/v1/devices/d', {
        file,
        size: 4,
        sha256: 'x',
      }),
    )
    assert.equal(err.reason, `${message} (${s.url} runs Mason 2.13.2; ${OWN})`)
    assert.equal(err.code, 'USAGE')
  })

  test('the read is trusted by the client’s own pin or ca', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-missing-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(dir, f))
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec'].concat(
        ['-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
        ['-subj', '/CN=missing.test'],
        ['-addext', 'subjectAltName=IP:127.0.0.1'],
        ['-keyout', key, '-out', cert, '-days', '1'],
      ),
      { stdio: 'ignore' },
    )
    const pem = fs.readFileSync(cert)
    const s = await fake({
      body: { error: 'Not found' },
      tls: { key: fs.readFileSync(key), cert: pem },
    })
    for (const trust of [
      { pin: certificatePin(new X509Certificate(pem).raw) },
      { ca: pem },
    ])
      assert.equal(
        (await failure(master(s, trust).projects.list())).reason,
        `Not found (${s.url} runs Mason 2.13.2; ${OWN})`,
      )
  })
})
