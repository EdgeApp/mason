// restartDevice() and device.restart() against a mock Mason node: one POST,
// then GETs of the same path until the restart has ended.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'

import { Mason, isMasonError } from '../dist/esm/index.js'

process.env.MASON_DAEMON_HOME = process.env.MAESTRO_D_HOME = mkdtempSync(
  join(tmpdir(), 'mason-home-'),
)

const began = { lastAt: '2026-12-06T10:00:00Z', by: 'person' }
const running = (...seen) => ({ ...began, running: true, seen })
const ended = (outcome, seen, extra) => ({
  ...began,
  running: false,
  outcome,
  seen,
  ...extra,
})
const ALL = ['sent', 'left', 'returned', 'prepared']

/** What GET …/restart answers for each phone, in turn; null drops the connection. */
const script = {
  works: [running('sent'), running('sent', 'left'), ended('ok', ALL)],
  fails: [
    ended('failed', ['sent'], {
      reason: 'it took the command and did not restart',
    }),
  ],
  locked: [
    ended('unsure', ['sent', 'left', 'returned'], {
      reason: 'waits for its first unlock',
      needsHand: {
        reason: 'passcode',
        message: 'enter the passcode on the phone',
        since: '2026-12-06T10:01:30Z',
      },
    }),
  ],
  silent: [null, null, null, null, ended('ok', ALL)],
  gone: ['DEVICE_NOT_FOUND'],
  endless: [running('sent')],
  leased: [ended('ok', ALL)],
}

/** @type {{method: string, url: string, body: any, lease: any, at: number}[]} */
const requests = []
const sent = (id) => requests.filter((r) => r.url.includes(`/devices/${id}`))
let server
/** @type {Mason} */
let md

before(async () => {
  const asked = {}
  server = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      const body = data ? JSON.parse(data) : undefined
      const answer = (status, payload) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'X-Maestro-Api-Version': '1',
        })
        res.end(JSON.stringify({ ok: status === 200, exitCode: 0, ...payload }))
      }
      const fail = (status, code, message) =>
        answer(status, { error: { code, message } })
      if (req.url.startsWith('/v1/status'))
        return answer(200, {
          daemon: { name: 'mock', pid: 1, apiVersion: '1', version: 'test' },
          devices: [],
        })
      requests.push({
        method: req.method,
        url: req.url,
        body,
        lease: req.headers['x-maestro-lease'],
        at: Date.now(),
      })
      const id = req.url.match(/^\/v1\/devices\/([^/]+)/)?.[1]
      if (req.method === 'POST' && req.url.endsWith('/attach'))
        return answer(200, {
          device: { id, platform: 'android', ready: true, attached: true },
        })
      if (!req.url.endsWith('/restart')) return fail(400, 'USAGE', 'no route')
      if (req.method === 'POST') {
        if (id === 'pin' && !body.allowPasscode)
          return fail(400, 'USAGE', 'device pin has a passcode')
        return answer(200, {
          device: {
            id,
            platform: 'android',
            ready: false,
            state: 'restarting',
            prep: {
              state: 'preparing',
              step: 'restart',
              recovery: { restart: { count: 0, ...began } },
            },
          },
        })
      }
      const n = asked[id] ?? 0
      asked[id] = n + 1
      const next = script[id][Math.min(n, script[id].length - 1)]
      if (next === null) return req.socket.destroy()
      if (typeof next === 'string') return fail(404, next, 'no such restart')
      answer(200, { restart: next })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  md = await Mason.connect({ url: `127.0.0.1:${server.address().port}` })
})

after(() => {
  md?.close()
  server?.close()
})

async function failsWith(promise, code) {
  try {
    await promise
  } catch (err) {
    assert.ok(isMasonError(err, code), `expected ${code}, got ${err}`)
    return err
  }
  assert.fail(`expected ${code}`)
}

describe('restartDevice()', { concurrency: true }, () => {
  test('sends one POST, then asks every 2 s until the phone is ready', async () => {
    const r = await md.restartDevice('works')
    assert.equal(r.outcome, 'ok')
    assert.deepEqual(r.seen, ALL)
    const seen = sent('works')
    assert.deepEqual(
      seen.map((q) => `${q.method} ${q.url}`),
      [
        'POST /v1/devices/works/restart',
        ...Array(3).fill('GET /v1/devices/works/restart'),
      ],
    )
    assert.deepEqual(seen[0].body, { allowPasscode: false })
    for (let i = 1; i < seen.length; i++)
      assert.ok(seen[i].at - seen[i - 1].at >= 1_900, 'asked too soon')
  })

  test('rejects when it failed', async () => {
    const err = await failsWith(md.restartDevice('fails'), 'COMMAND_FAILED')
    assert.equal(
      err.message,
      'the restart of fails failed: it took the command and did not restart (COMMAND_FAILED)',
    )
    assert.equal(err.details.restart.outcome, 'failed')
  })

  test('rejects with what a person must do when it ended unsure', async () => {
    const err = await failsWith(md.restartDevice('locked'), 'COMMAND_FAILED')
    assert.equal(
      err.message,
      'the restart of locked ended unsure: waits for its first unlock; enter the passcode on the phone (COMMAND_FAILED)',
    )
    assert.equal(err.details.restart.needsHand.reason, 'passcode')
  })

  test('goes on when the engine is out of reach for a moment', async () => {
    assert.equal((await md.restartDevice('silent')).outcome, 'ok')
    assert.equal(sent('silent').filter((q) => q.method === 'POST').length, 1)
  })

  test('any other refusal ends the wait', async () => {
    await failsWith(md.restartDevice('gone'), 'DEVICE_NOT_FOUND')
  })

  test('an abort ends the wait', async () => {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 300)
    await failsWith(
      md.restartDevice('endless', { signal: stop.signal }),
      'INTERRUPTED',
    )
  })

  test('a passcode needs allowPasscode, and wait: false asks nothing more', async () => {
    await failsWith(md.restartDevice('pin'), 'USAGE')
    const r = await md.restartDevice('pin', {
      allowPasscode: true,
      wait: false,
    })
    assert.deepEqual(r, { ...began, running: true, seen: [] })
    assert.deepEqual(
      sent('pin').map((q) => [q.method, q.body.allowPasscode]),
      [
        ['POST', false],
        ['POST', true],
      ],
    )
  })

  test('needs an id', async () => {
    await assert.rejects(md.restartDevice(''), TypeError)
  })

  test('device.restart() leaves the handle detached', async () => {
    const dev = await md.attach({ device: 'leased' })
    assert.equal(dev.info.attached, true)
    assert.equal((await dev.restart()).outcome, 'ok')
    assert.equal(dev.info.attached, false)
  })
})
