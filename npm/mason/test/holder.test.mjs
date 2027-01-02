// Holder sessions against an https fake of a master with a self-signed key:
// its holders API, a hub under /api/v2/test-devices and its test machines.
// What a connection beats, sends and ends, and what a killed process leaves.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import * as fs from 'node:fs'
import * as https from 'node:https'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import './cloneRoot.mjs'
import { testClientBin } from './clientBin.mjs'
import { Mason, MasonMaster, isMasonError } from '../dist/esm/index.js'
import { startBeats } from '../dist/esm/beats.js'
import { loadLeases, leasesPath } from '../dist/esm/leasefile.js'
import { RETRY_DELAYS, certificatePin } from '../dist/esm/transport.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mason-holder-'))
process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = path.join(
  tmp,
  'home',
)
for (const k of ['MASON_HOLDER', 'MAESTRO_D_HUB', 'MAESTRO_D_TOKEN'])
  delete process.env[k]

const KEY = 'agents-key'
const ID = /^hs_[0-9a-z]{26}$/
const GIVEN = 'hs_abcdefghijklmnopqrstuvwxyz'
/** The real timer: some tests run the client's on a mocked clock. */
const { setTimeout: realSetTimeout } = globalThis
const wait = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
async function until(what, done, ms = 10_000) {
  for (const end = Date.now() + ms; !done(); await wait(5))
    if (Date.now() > end) assert.fail(`waited ${ms}ms: ${what}`)
}

/** Every request, in order: method, path, holder header and arrival time. */
let seen = []
/** The fake's sessions: id → { startedAt, lastSeenAt, ended }. */
let sessions = new Map()
let leases = new Map()
/** Request id → the lease its first call got: the ids are the key's, as the hub keeps them. */
let granted = new Map()
/** The leases refused under an ended session, by request id: a repeated id gets the same refusal. */
let refusals = new Map()
let intervalSec = 60
/** The intervals the next beats' answers name, before `intervalSec`. */
let intervals = []
/** Takes over a lease's answer: called with what gives the usual one. */
let holdLease
/** Whether the end of a lease fails. */
let refuseRelease = false
/** A status to refuse every beat with, or a function that takes over a beat's answer. */
let refuse
let clock = 1000
let server
let origin = ''
let target = ''
let pin = ''

const beats = () => seen.filter((r) => r.url.endsWith('/heartbeat'))
const ends = () =>
  seen.filter(
    (r) => r.method === 'DELETE' && r.url.startsWith('/api/v2/holders/'),
  )
const leasesAndMachines = () =>
  seen.filter(
    (r) => r.method === 'POST' && /\/(leases|test-machines)$/.test(r.url),
  )
const others = () => seen.filter((r) => !r.url.startsWith('/api/v2/holders/'))

function answer(req, res, body) {
  const json = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  const ok = (extra) => json(200, { ok: true, exitCode: 0, ...extra })
  const holder = req.headers['x-mason-holder']
  const { pathname } = new URL(req.url, 'https://x')
  const session = /^\/api\/v2\/holders\/([^/]+)(\/heartbeat)?$/.exec(pathname)
  if (session) {
    const [, id, beat] = session
    const now = ++clock
    let row = sessions.get(id)
    if (beat) {
      if (typeof refuse === 'function') return refuse(req, res)
      if (refuse) return json(refuse, { error: `refused ${refuse}` })
      if (row?.ended) return json(410, { error: 'ended', code: 'HOLDER_ENDED' })
      row ??= { startedAt: now }
      row.lastSeenAt = now
      sessions.set(id, row)
    } else if (row) row.ended = true
    const named = (beat && intervals.shift()) || intervalSec
    return json(200, {
      holder: { id, ...row, intervalSec: named, missedLimit: 2 },
    })
  }
  if (pathname.startsWith('/api/v2/test-machines/'))
    return json(200, { id: 'tm-1' })
  if (pathname === '/api/v2/test-machines' && sessions.get(holder)?.ended)
    return json(410, {
      error: `holder session ${holder} has ended`,
      code: 'HOLDER_ENDED',
    })
  if (pathname === '/api/v2/test-machines')
    return json(200, req.method === 'POST' ? { id: 'tm-1', holder } : [])
  const rest = pathname.replace('/api/v2/test-devices', '')
  if (rest === '/status')
    return ok({
      daemon: { name: 'node', pid: 1, apiVersion: '1', version: 't', hub: 'n' },
      devices: [],
    })
  const device = {
    id: 'mock-1',
    platform: 'mock',
    ready: true,
    attached: true,
  }
  if (rest === '/leases' && req.method === 'POST' && holdLease) {
    const held = holdLease
    holdLease = undefined
    return held(() => answer(req, res, body))
  }
  const requestId = req.headers['x-maestro-request-id']
  if (rest === '/leases' && req.method === 'POST' && granted.has(requestId)) {
    res.setHeader('X-Maestro-Replayed', 'true')
    return ok({ lease: granted.get(requestId), device })
  }
  if (rest === '/leases' && req.method === 'POST') {
    // The engine answers a repeated id with its refusal too, whoever repeats it.
    if (sessions.get(holder)?.ended && !refusals.has(requestId))
      refusals.set(requestId, {
        ok: false,
        error: {
          code: 'HOLDER_ENDED',
          message: `holder session ${holder} has ended`,
          details: { holderId: holder },
        },
      })
    if (refusals.has(requestId)) return json(410, refusals.get(requestId))
    const lease = {
      id: `lease-${leases.size + 1}`,
      device: 'mock-1',
      state: 'active',
      expiresAt: '2099-01-01T00:00:00Z',
      ttlSec: 600,
      ...(holder ? { holderId: holder } : {}),
    }
    leases.set(lease.id, lease)
    if (requestId) granted.set(requestId, lease)
    return ok({ lease, device })
  }
  if (rest === '/leases') return ok({ leases: [...leases.values()] })
  const one = /^\/leases\/([^/]+)(\/renew)?$/.exec(rest)
  if (one) {
    const lease = leases.get(one[1])
    if (!lease)
      return json(409, {
        ok: false,
        exitCode: 5,
        error: { code: 'LEASE_EXPIRED', message: 'gone' },
      })
    if (req.method === 'DELETE' && refuseRelease)
      return json(500, {
        ok: false,
        exitCode: 4,
        error: { code: 'INTERNAL', message: 'not now' },
      })
    if (req.method === 'DELETE') leases.delete(one[1])
    if (one[2])
      Object.assign(lease, {
        expiresAt: '2099-02-02T00:00:00Z',
        ttlSec: body?.ttlSec ?? lease.ttlSec,
        ...(lease.absent ? { device: '' } : {}),
      })
    return ok({ lease })
  }
  if (rest === '/devices') return ok({ devices: [device] })
  if (rest === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    return res.end('data: {"seq":1}\n\n')
  }
  if (rest === '/devices/mock-1') return ok({ device })
  return json(404, {
    ok: false,
    exitCode: 4,
    error: { code: 'DEVICE_NOT_FOUND', message: rest },
  })
}

before(async () => {
  process.env.MASON_CLI_BIN = testClientBin(tmp)
  const key = path.join(tmp, 'key.pem')
  const cert = path.join(tmp, 'cert.pem')
  execFileSync(
    'openssl',
    // prettier-ignore
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert, '-days', '1',
    ],
    { stdio: 'ignore' },
  )
  const pem = fs.readFileSync(cert)
  pin = certificatePin(new X509Certificate(pem).raw)
  server = https.createServer(
    { key: fs.readFileSync(key), cert: pem },
    (req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        seen.push({
          method: req.method,
          url: req.url,
          holder: req.headers['x-mason-holder'],
          authorization: req.headers.authorization,
          machine: req.headers['x-maestro-client-machine'],
          at: Date.now(),
        })
        answer(req, res, text ? JSON.parse(text) : undefined)
      })
    },
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `https://127.0.0.1:${server.address().port}`
  target = `${origin}/api/v2/test-devices`
})
after(() => {
  server.closeAllConnections()
  server.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Connections a test opened, closed after it so that no session is shared between tests. */
let open = []
const reset = () => {
  seen = []
  sessions = new Map()
  leases = new Map()
  granted = new Map()
  refusals = new Map()
  intervalSec = 60
  intervals = []
  refuse = undefined
  holdLease = undefined
  refuseRelease = false
}
beforeEach(() => {
  reset()
  fs.rmSync(leasesPath(), { force: true })
})
afterEach(async () => {
  delete process.env.MASON_HOLDER
  await Promise.all(open.map((c) => c.close()))
  open = []
})

async function connect(opts = {}) {
  const m = await Mason.connect({ url: target, token: KEY, pin, ...opts })
  open.push(m)
  return m
}
function connectMaster(opts = {}) {
  const m = MasonMaster.connect({ url: origin, token: KEY, pin, ...opts })
  open.push(m)
  return m
}
const machine = { ttlMinutes: 5, purpose: 'test' }
const lease = (m) => m.lease({ device: 'mock-1', attach: false })
/** A connection whose session has begun. */
async function begun(opts) {
  const m = await connect(opts)
  await lease(m)
  return m
}

describe('a holder session', () => {
  test('begins at the first lease, and names itself on every request from then on', async () => {
    const m = await connect()
    const id = m.holderSession
    assert.match(id, ID)
    await m.devices()
    assert.equal(beats().length, 0)
    for (const r of seen) assert.equal(r.holder, undefined, r.url)
    seen = []
    const dev = await m.lease({ device: 'mock-1' })
    assert.equal(dev.lease.holderId, id)
    const [beat] = beats()
    assert.equal(beat.url, `/api/v2/holders/${id}/heartbeat`)
    assert.equal(beat.authorization, `Bearer ${KEY}`)
    seen = seen.slice(seen.indexOf(beat))
    assert.equal(leasesAndMachines().length, 1, 'begun before the lease')
    const master = connectMaster()
    assert.equal((await master.testMachines.create(machine)).holder, id)
    for await (const _ of m.events()) break
    assert.ok(others().length >= 3)
    for (const r of others()) assert.equal(r.holder, id, r.url)
    assert.equal(beats().length, 1, 'one session for both')
    assert.equal(m.holderSession, id)
  })

  test('begins at the first test machine', async () => {
    const { holder } = await connectMaster().testMachines.create(machine)
    assert.match(holder, ID)
    assert.deepEqual(
      seen.map((r) => r.url),
      [`/api/v2/holders/${holder}/heartbeat`, '/api/v2/test-machines'],
    )
  })

  test('a client that only reads beats nothing and ends nothing', async () => {
    const m = await connect()
    const master = connectMaster()
    await m.devices()
    await m.leases()
    await master.testMachines.list()
    await m.close()
    await master.close()
    assert.equal(beats().length + ends().length, 0)
  })

  test('connections share one first beat; the last close ends it, once', async () => {
    const [a, b] = await Promise.all([connect(), connect()])
    const master = connectMaster()
    assert.equal(a.holderSession, b.holderSession)
    await Promise.all([lease(a), lease(b)])
    assert.equal(beats().length, 1)
    await a.close()
    await a.close()
    await b.close()
    assert.equal(ends().length, 0, 'the master client still holds it')
    await master.close()
    assert.deepEqual(
      ends().map((r) => r.url),
      [`/api/v2/holders/${a.holderSession}`],
    )
    const c = await connect()
    assert.notEqual(c.holderSession, a.holderSession)
  })

  test('another key has a session of its own', async () => {
    const a = await connect()
    const b = await connect({ token: 'other-key' })
    assert.notEqual(a.holderSession, b.holderSession)
  })

  test('MasonMaster sends nothing before its first call, and nothing to end then', async () => {
    const master = connectMaster()
    await master.close()
    assert.deepEqual(seen, [])
  })

  test('beats at the interval each answer names, with the key and this computer', async () => {
    intervals = [1, 1]
    intervalSec = 3
    const m = await begun()
    await until('the second beat', () => beats().length >= 2)
    await until('the third beat', () => beats().length >= 3)
    await until('the fourth beat', () => beats().length >= 4)
    // Counted from the first beat, which arrived before the others were timed:
    // any later one may have been slow to arrive.
    const [first, second, , fourth] = beats()
    assert.ok(second.at - first.at >= 950, `${second.at - first.at} ms`)
    assert.ok(fourth.at - first.at >= 4950, `${fourth.at - first.at} ms`)
    for (const r of beats()) {
      assert.equal(r.url, `/api/v2/holders/${m.holderSession}/heartbeat`)
      assert.equal(r.authorization, `Bearer ${KEY}`)
      assert.equal(r.machine, first.machine)
    }
  })

  test('a refused beat is tried again at the next interval, one whose link drops at once', async () => {
    intervalSec = 2
    // By a beat's number, whenever the test looks: the second is refused, the
    // third and its retry dropped, every other one taken.
    refuse = (req, res) => {
      const count = beats().length
      if (count === 2) return res.writeHead(500).end()
      if (count === 3 || count === 4) return req.socket.destroy()
      const again = refuse
      refuse = undefined
      answer(req, res)
      refuse = again
    }
    const m = await begun()
    await until('a refused beat', () => beats().length >= 2)
    await until('two dropped beats', () => beats().length >= 4)
    // Two intervals from the first beat, whenever the refused one arrived.
    const [first, , dropped, retried] = beats()
    assert.ok(dropped.at - first.at >= 3950, `${dropped.at - first.at} ms`)
    assert.ok(retried.at - dropped.at < 1900, `${retried.at - dropped.at} ms`)
    await until('the next beat', () => beats().length >= 6)
    // The beat that was taken left a retry's delay after the last dropped one.
    const next = beats()[5]
    assert.ok(
      next.at - retried.at >= RETRY_DELAYS[1] + 1950,
      `counted from the beat that was taken: ${next.at - retried.at} ms`,
    )
    await m.status()
  })

  for (const status of [403, 404])
    test(`a ${status} first beat goes on without a session, a header or a beat`, async () => {
      const m = await connect()
      assert.match(m.holderSession, ID)
      refuse = status
      const dev = await lease(m)
      assert.equal(dev.lease.holderId, undefined)
      assert.equal(m.holderSession, undefined)
      const master = connectMaster()
      await master.testMachines.create(machine)
      for (const r of others()) assert.equal(r.holder, undefined)
      assert.equal(beats().length, 1)
      await master.close()
      await m.close()
      assert.equal(ends().length, 0)
    })

  test('another refusal rejects the lease, and the next one beats again', async () => {
    const m = await connect()
    refuse = 500
    await assert.rejects(lease(m), (err) => err.httpStatus === 500)
    assert.equal(leases.size, 0)
    refuse = undefined
    assert.equal((await lease(m)).lease.holderId, m.holderSession)
  })

  test("a machine repeats a first beat that failed, and an abort ends only that call's wait", async () => {
    const master = connectMaster()
    refuse = 500
    await assert.rejects(
      master.testMachines.create(machine),
      (err) => err.httpStatus === 500,
    )
    let release
    refuse = (_req, res) => {
      release = () => {
        res.writeHead(200)
        res.end('not JSON: beaten every 60 s')
      }
    }
    const create = (signal) => master.testMachines.create(machine, { signal })
    const abort = new AbortController()
    const aborted = create(abort.signal)
    const kept = create(new AbortController().signal)
    await until('the beat', () => release !== undefined)
    abort.abort()
    await assert.rejects(aborted, (err) => isMasonError(err, 'INTERRUPTED'))
    release()
    assert.equal((await kept).id, 'tm-1')
    await assert.rejects(create(AbortSignal.abort()), (err) =>
      isMasonError(err, 'INTERRUPTED'),
    )
  })

  test('close() ends the wait for a first beat, and has no session to end', async () => {
    refuse = () => {}
    const master = connectMaster()
    const call = master.testMachines.create(machine)
    call.catch(() => {})
    await until('the beat', () => beats().length === 1)
    await master.close()
    await assert.rejects(call, (err) => isMasonError(err, 'DAEMON_UNAVAILABLE'))
    assert.equal(ends().length, 0)
  })

  test('410: the beats stop, every later call is HOLDER_ENDED, and a new connection starts afresh', async () => {
    intervalSec = 1
    const m = await begun()
    const master = connectMaster()
    const id = m.holderSession
    sessions.get(id).ended = true
    const ended = (err) =>
      isMasonError(err, 'HOLDER_ENDED') && err.details.holderId === id
    const refused = beats().length + 1
    await until('the refused beat', () => beats().length === refused)
    await wait(100)
    const before = seen.length
    await assert.rejects(m.status(), ended)
    await assert.rejects(master.testMachines.list(), ended)
    await wait(1500)
    assert.equal(seen.length, before, 'nothing was sent')
    const next = await begun()
    assert.notEqual(next.holderSession, id)
    await m.close()
    await master.close()
    assert.equal(ends().length, 0)
    await next.status()
  })

  for (const [what, ask] of [
    ['lease', (m) => m.lease({ device: 'mock-1', attach: false })],
    ['test machine', (_m, master) => master.testMachines.create(machine)],
  ])
    test(`a ${what} refused HOLDER_ENDED ends the session here, and the next connection starts afresh beside the old`, async () => {
      const m = await begun()
      const master = connectMaster()
      const id = m.holderSession
      sessions.get(id).ended = true
      const ended = (err) =>
        isMasonError(err, 'HOLDER_ENDED') &&
        err.exitCode === 5 &&
        err.httpStatus === 410
      await assert.rejects(ask(m, master), ended)
      const next = await connect()
      assert.notEqual(next.holderSession, id)
      const dev = await next.lease({ device: 'mock-1', attach: false })
      assert.equal(dev.lease.holderId, next.holderSession)
      const before = seen.length
      await assert.rejects(m.status(), ended)
      await assert.rejects(master.testMachines.list(), ended)
      assert.equal(seen.length, before, 'nothing was sent')
      assert.deepEqual(
        beats().map((r) => r.url.includes(id)),
        [true, false],
      )
      await m.close()
      await master.close()
      assert.equal(ends().length, 0, 'the new session is left alone')
      await next.close()
      assert.equal(ends().length, 1)
    })

  test('a request id refused under an ended session and repeated under a live one ends neither the live one nor its beats', async () => {
    intervalSec = 1
    const ask = { device: 'mock-1', attach: false, requestId: 'again' }
    const m = await begun()
    const old = m.holderSession
    sessions.get(old).ended = true
    const refused = (err) =>
      isMasonError(err, 'HOLDER_ENDED') && err.details.holderId === old
    await assert.rejects(m.lease(ask), refused)
    const next = await begun()
    const id = next.holderSession
    assert.notEqual(id, old)
    await assert.rejects(next.lease(ask), refused)
    const dev = await next.lease({ device: 'mock-1', attach: false })
    assert.equal(dev.lease.holderId, id)
    const before = beats().length
    await until('the next beats', () => beats().length >= before + 2)
    assert(beats().at(-1).url.includes(id))
    await m.close()
    await next.close()
    assert.deepEqual(
      ends().map((r) => r.url.includes(id)),
      [true],
    )
  })

  test('a claimed reservation outlives the session: it is renewed, released by hand, and released by close()', async () => {
    const reserved = (id) =>
      leases.set(id, {
        ...leases.get(id),
        id,
        device: 'mock-1',
        state: 'active',
        expiresAt: '2099-01-01T00:00:00Z',
        ttlSec: 600,
      })
    for (const id of ['r-1', 'r-2', 'r-3']) reserved(id)
    const m = await begun()
    const master = connectMaster()
    const id = m.holderSession
    const claimed = []
    for (const lease of ['r-1', 'r-2', 'r-3'])
      claimed.push(await m.claim(lease, { attach: false }))
    sessions.get(id).ended = true
    const ended = (err) => isMasonError(err, 'HOLDER_ENDED')
    await assert.rejects(lease(m), ended)
    seen = []
    assert.equal((await claimed[0].renew({ ttlSec: 700 })).ttlSec, 700)
    assert.equal((await m.renew('r-2', { ttlSec: 800 })).ttlSec, 800)
    await claimed[0].release()
    await m.release('r-2')
    await master.testMachines.delete('tm-1')
    await master.testMachines.keep('tm-1')
    assert.deepEqual(
      [...leases.keys()].filter((l) => l.startsWith('r-')),
      ['r-3'],
    )
    // Whatever takes something, uses it or reads is refused here.
    const before = seen.length
    await assert.rejects(lease(m), ended)
    await assert.rejects(m.reserve({ device: 'mock-1', startAt: '1h' }), ended)
    await assert.rejects(m.claim('r-3', { attach: false }), ended)
    await assert.rejects(m.devices(), ended)
    await assert.rejects(master.testMachines.create(machine), ended)
    assert.equal(seen.length, before, 'nothing was sent')
    await m.close()
    await master.close()
    assert.deepEqual([...leases.keys()], [], 'close() released the rest')
    assert.equal(ends().length, 0)
    for (const r of seen) assert.equal(r.holder, id, r.url)
    assert.equal(beats().length, 0)
  })

  test('close() stays quiet when a claimed reservation cannot be released after the session ended', async () => {
    leases.set('r-1', {
      id: 'r-1',
      device: 'mock-1',
      state: 'active',
      expiresAt: '2099-01-01T00:00:00Z',
      ttlSec: 600,
    })
    const m = await begun()
    await m.claim('r-1', { attach: false })
    sessions.get(m.holderSession).ended = true
    await assert.rejects(lease(m), (err) => isMasonError(err, 'HOLDER_ENDED'))
    refuseRelease = true
    seen = []
    await m.close()
    assert.ok(seen.some((r) => r.method === 'DELETE' && r.url.endsWith('/r-1')))
    assert.ok(leases.has('r-1'))
  })

  test('a late refusal of an ended session leaves the one that took its place', async () => {
    const m = await begun()
    sessions.get(m.holderSession).ended = true
    let answerLate
    holdLease = (go) => (answerLate = go)
    const late = m.lease({ device: 'mock-1', attach: false })
    late.catch(() => {})
    await until('the held lease', () => answerLate !== undefined)
    await assert.rejects(m.lease({ device: 'mock-1', attach: false }))
    const next = await connect()
    answerLate()
    await assert.rejects(late, (err) => isMasonError(err, 'HOLDER_ENDED'))
    await next.status()
    assert.equal((await connect()).holderSession, next.holderSession)
  })

  test('a session refused elsewhere is beaten no more', async () => {
    intervalSec = 1
    const m = await begun()
    sessions.get(m.holderSession).ended = true
    await assert.rejects(lease(m))
    const last = beats().length
    await wait(1500)
    // One may have been on the wire.
    assert.ok(beats().length <= last + 1)
  })

  test("sends no beat, and so no key, to a server whose key is not the pin's", async () => {
    let ended = false
    const target = {
      secure: true,
      host: '127.0.0.1',
      port: server.address().port,
      path: '/api/v2/holders/x/heartbeat',
      headers: { Authorization: `Bearer ${KEY}` },
    }
    const beat = (extra) =>
      startBeats(
        {
          target: { ...target, ...extra },
          intervalMs: 1000,
          limitMs: 1000,
          retryDelays: [],
        },
        () => (ended = true),
      )
    // Neither another pin nor, with none, a certificate no root signed.
    const stops = [beat({ pin: `sha256//${'A'.repeat(43)}=` }), beat({})]
    await wait(2500)
    assert.deepEqual(seen, [])
    refuse = 410
    stops.push(beat({ pin }))
    await until('the matching pin’s beat', () => ended)
    assert.equal(beats().length, 1)
    const { port } = server.address()
    const ca = fs.readFileSync(path.join(tmp, 'cert.pem'), 'utf8')
    refuse = undefined
    stops.push(beat({ ca: [ca], port }))
    await until('the trusted root’s beat', () => beats().length === 2)
    for (const stop of stops) stop()
  })
})

describe('holderSession and $MASON_HOLDER', () => {
  test('$MASON_HOLDER is sent, and neither beaten nor ended', async () => {
    process.env.MASON_HOLDER = GIVEN
    const m = await connect()
    const master = connectMaster()
    await master.testMachines.list()
    assert.equal(m.holderSession, GIVEN)
    for (const r of seen) assert.equal(r.holder, GIVEN)
    await m.close()
    await master.close()
    assert.equal(beats().length + ends().length, 0)
  })

  test('a lease under a $MASON_HOLDER the master has ended rejects HOLDER_ENDED', async () => {
    process.env.MASON_HOLDER = GIVEN
    sessions.set(GIVEN, { startedAt: 1, lastSeenAt: 2, ended: true })
    const m = await connect()
    await assert.rejects(
      m.lease({ device: 'mock-1', attach: false }),
      (err) =>
        isMasonError(err, 'HOLDER_ENDED') &&
        err.exitCode === 5 &&
        err.httpStatus === 410 &&
        err.details.holderId === GIVEN,
    )
    // The variable still names it, so every connection stays under it.
    await m.status()
    assert.equal((await connect()).holderSession, GIVEN)
    for (const r of seen) assert.equal(r.holder, GIVEN)
    await m.close()
  })

  test('a named session refused HOLDER_ENDED is not replaced: the next connection that names it is refused', async () => {
    const m = await connect({ holderSession: GIVEN })
    sessions.get(GIVEN).ended = true
    const ended = (err) => isMasonError(err, 'HOLDER_ENDED')
    await assert.rejects(m.lease({ device: 'mock-1', attach: false }), ended)
    await assert.rejects(m.status(), /connect with another id/)
    await assert.rejects(connect({ holderSession: GIVEN }), ended)
  })

  test('false has no session, $MASON_HOLDER set or not', async () => {
    process.env.MASON_HOLDER = GIVEN
    const m = await connect({ holderSession: false })
    await connectMaster({ holderSession: false }).testMachines.list()
    assert.equal(m.holderSession, undefined)
    for (const r of seen) assert.equal(r.holder, undefined)
    assert.equal(beats().length, 0)
  })

  test('a named session is begun and ended, or joined and left to the process that began it', async () => {
    const m = await connect({ holderSession: GIVEN })
    assert.equal(m.holderSession, GIVEN)
    await m.close()
    assert.equal(ends().length, 1)
    reset()
    sessions.set(GIVEN, { startedAt: 1, lastSeenAt: 2 })
    const joined = await connect({ holderSession: GIVEN })
    assert.equal(joined.holderSession, GIVEN)
    await joined.close()
    assert.equal(beats().length, 1)
    assert.equal(ends().length, 0)
    // An answer that does not tell leaves the session too.
    refuse = (_req, res) => res.end('{}')
    await (await connect({ holderSession: GIVEN })).close()
    assert.equal(ends().length, 0)
  })

  test('a named session the master refuses rejects connect', async () => {
    for (const [status, code] of [
      [403, 'FORBIDDEN'],
      [404, 'UNSUPPORTED'],
      [410, 'HOLDER_ENDED'],
    ]) {
      refuse = status
      await assert.rejects(connect({ holderSession: GIVEN }), (err) =>
        isMasonError(err, code),
      )
    }
    assert.equal(others().length, 0)
  })

  test('a malformed id, and a named session without a master, are USAGE', async () => {
    const usage = (err) => isMasonError(err, 'USAGE')
    for (const bad of ['', 'hs_short', GIVEN.toUpperCase()]) {
      await assert.rejects(connect({ holderSession: bad }), usage)
      assert.throws(() => connectMaster({ holderSession: bad }), usage)
    }
    await assert.rejects(
      Mason.connect({ hub: '127.0.0.1:1', holderSession: GIVEN }),
      usage,
    )
    process.env.MASON_HOLDER = 'hs_broken'
    await assert.rejects(connect(), usage)
    assert.throws(() => connectMaster(), usage)
    assert.deepEqual(seen, [])
  })

  test('attach passes it on, and never to the driver', async () => {
    await assert.rejects(
      Mason.attach({
        url: target,
        token: KEY,
        pin,
        device: 'mock-1',
        holderSession: false,
      }),
      (err) => isMasonError(err, 'DEVICE_NOT_FOUND'),
    )
    assert.equal(beats().length, 0)
  })
})

describe('leases under a session', () => {
  const record = (id, holderId) => ({
    hub: target,
    device: 'mock-1',
    id,
    expiresAt: '2099-01-01T00:00:00Z',
    ttlSec: 600,
    ...(holderId ? { holderId } : {}),
  })
  const write = (...records) => {
    fs.mkdirSync(path.dirname(leasesPath()), { recursive: true })
    fs.writeFileSync(leasesPath(), JSON.stringify({ leases: records }))
  }

  test("another session's leases on file are not sent", async () => {
    const m = await connect()
    write(
      record('mine', m.holderSession),
      record('theirs', GIVEN),
      record('open'),
    )
    await m.devices()
    assert.equal(
      seen.filter((r) => r.url.endsWith('/test-devices/devices')).length,
      2,
      'one listing for each lease it may use',
    )
  })

  test("a request id another session's lease was granted to is FORBIDDEN, and leaves that lease alone", async () => {
    const ask = { device: 'mock-1', attach: false, requestId: 'attempt-1' }
    const open = await (await connect({ holderSession: false })).lease(ask)
    const m = await connect()
    assert.equal((await m.lease(ask)).lease.id, open.lease.id, 'taken by none')
    ask.requestId = 'attempt-2'
    const mine = await m.lease(ask)
    assert.equal((await m.lease(ask)).lease.id, mine.lease.id)
    const others = [
      await connect({ holderSession: GIVEN }),
      await connect({ holderSession: false }),
    ]
    for (const other of others) {
      const before = seen.length
      await assert.rejects(
        other.lease(ask),
        (err) =>
          isMasonError(err, 'FORBIDDEN') &&
          err.details.holderId === m.holderSession &&
          err.details.lease === mine.lease.id,
      )
      assert.ok(
        seen
          .slice(before)
          .every(
            (r) => r.method === 'GET' || /\/(leases|heartbeat)$/.test(r.url),
          ),
        'neither attached nor released',
      )
      await other.close()
    }
    assert.ok(leases.has(mine.lease.id))
  })

  test('renew(id) updates the handle and the record, and leaves an unknown lease off the file', async () => {
    const m = await connect()
    const dev = await m.lease({ device: 'mock-1' })
    const { id } = dev.lease
    const renewed = await m.renew(id, { ttlSec: 900 })
    assert.equal(renewed.ttlSec, 900)
    assert.equal(renewed.expiresAt, '2099-02-02T00:00:00Z')
    assert.deepEqual(dev.lease, renewed)
    assert.equal(
      loadLeases().find((r) => r.id === id).expiresAt,
      renewed.expiresAt,
    )
    // An absent emulator's renewal names no device: the handle's is kept.
    leases.get(id).absent = true
    assert.equal((await m.renew(id)).device, 'mock-1')
    leases.set('elsewhere', { id: 'elsewhere', device: 'mock-2', ttlSec: 5 })
    assert.equal((await m.renew('elsewhere')).id, 'elsewhere')
    assert.equal(
      loadLeases().some((r) => r.id === 'elsewhere'),
      false,
    )
    await assert.rejects(m.renew(''), TypeError)
  })

  test('renew(id) of a lease that has ended forgets it', async () => {
    const m = await connect()
    const dev = await m.lease({ device: 'mock-1' })
    const { id } = dev.lease
    leases.clear()
    await assert.rejects(m.renew(id), (err) =>
      isMasonError(err, 'LEASE_EXPIRED'),
    )
    assert.equal(dev.lease, undefined)
    assert.deepEqual(loadLeases(), [])
  })
})

describe('E6 a process of its own', () => {
  /** A child that connects both clients, leases, makes a machine, prints its session, then runs `then`. */
  async function agent(t, then) {
    const lib = JSON.stringify(
      new URL('../dist/esm/index.js', `file://${here}/`).href,
    )
    const opts = (url) => JSON.stringify({ url, token: KEY, pin })
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import fs from 'node:fs'
         import { execFileSync } from 'node:child_process'
         import { Mason, MasonMaster } from ${lib}
         const m = await Mason.connect(${opts(target)})
         const master = MasonMaster.connect(${opts(origin)})
         await m.lease({ device: 'mock-1' })
         await master.testMachines.create({ ttlMinutes: 5, purpose: 'x' })
         fs.writeSync(1, m.holderSession + '\\n')
         ${then}`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    t.after(() => child.kill('SIGKILL'))
    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => resolve(code ?? signal)),
    )
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    await until('the session', () => out.includes('\n'), 30_000)
    return { child, exited, id: out.trim() }
  }

  test('one session for both clients beats every second until kill -9 stops it', async (t) => {
    intervalSec = 1
    const { child, exited, id } = await agent(t, 'setInterval(() => {}, 1000)')
    for (const r of leasesAndMachines()) assert.equal(r.holder, id, r.url)
    await until('three beats', () => beats().length >= 3)
    child.kill('SIGKILL')
    assert.equal(await exited, 'SIGKILL')
    await wait(200) // a beat already on the wire
    const last = beats().length
    await wait(5000)
    assert.equal(beats().length, last)
    assert.equal(new Set(beats().map((r) => r.url)).size, 1)
    assert.equal(ends().length, 0)
    t.diagnostic(`${id}: ${last} beats, then none for 5 s after kill -9`)
  })

  test("beats go on while the script's own thread is blocked", async (t) => {
    intervalSec = 1
    const { exited, id } = await agent(
      t,
      `execFileSync('sleep', ['5'])
       await m.status()
       await master.close(); await m.close()`,
    )
    // The script writes its session and blocks at once.
    const from = Date.now()
    await wait(4500)
    const during = beats().filter((r) => r.at > from)
    assert.ok(during.length >= 3, `${during.length} beats in 4.5 s`)
    assert.equal(ends().length, 0)
    assert.equal(await exited, 0)
    assert.equal(ends().length, 1)
    t.diagnostic(`${id}: ${during.length} beats while the script was blocked`)
  })

  test('a process that may start no thread is told so, and leases nothing', async (t) => {
    const flag = ['--permission', '--experimental-permission'].find((f) =>
      process.allowedNodeEnvironmentFlags.has(f),
    )
    if (!flag) return t.skip('this Node has no permission model')
    const lib = new URL('../dist/esm/index.js', import.meta.url)
    const child = spawn(
      process.execPath,
      [
        flag,
        '--allow-fs-read=*',
        '--allow-fs-write=*',
        ...['--allow-net'].filter((f) =>
          process.allowedNodeEnvironmentFlags.has(f),
        ),
        '--input-type=module',
        '-e',
        `import { Mason } from ${JSON.stringify(lib.href)}
         const m = await Mason.connect(${JSON.stringify({ url: target, token: KEY, pin })})
         await m.lease({ device: 'mock-1' }).catch((err) => console.log(err.code, err.message))
         await m.close()`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    await new Promise((resolve) => child.once('close', resolve))
    assert.match(out, /^UNSUPPORTED .*holderSession: false/)
    assert.equal(leases.size, 0)
    assert.equal(ends().length, 1, 'the session it began is ended')
  })

  test('a clean close() sends one DELETE; a script that never closes still exits', async (t) => {
    const closed = await agent(t, 'await master.close(); await m.close()')
    assert.equal(await closed.exited, 0)
    assert.deepEqual(
      ends().map((r) => r.url),
      [`/api/v2/holders/${closed.id}`],
    )
    seen = []
    const left = await agent(t, '')
    assert.equal(await left.exited, 0)
    assert.equal(ends().length, 0)
  })
})
