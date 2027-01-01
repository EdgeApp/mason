import assert from 'node:assert/strict'
import type { LookupAddress } from 'node:dns'
import { once } from 'node:events'
import type { RequestListener } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import { after, before, beforeEach, describe, it } from 'mocha'
import { createCertificate } from '../../node/certificate.js'
import {
  AddressRefused,
  asEndpoint,
  ENDPOINT_MAX,
  isPublicAddress,
  NoAnswer,
  NotConnected,
  postMessage,
  publicLookup,
  PUSH_TIMEOUTS,
  type PushOptions,
  type Resolve,
} from './endpoints.js'

describe('Push service addresses', () => {
  const refused = (value: unknown, why: RegExp): void => {
    assert.throws(
      () => asEndpoint(value),
      (error: Error) => {
        assert.match(error.message, why)
        // The path is what gives the right to send: no error repeats it.
        assert(!error.message.includes('secret-path'), error.message)
        return true
      },
      String(value).slice(0, 80),
    )
  }

  it('U13 takes every browser’s own push service, as the browser gave the address', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc:DEF_-',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://web.push.apple.com/QGw-x',
      'https://a.b.push.apple.com/x',
      'https://wns2-by3p.notify.windows.com/w/?token=BQY%2f%3d',
    ])
      assert.equal(asEndpoint(endpoint), endpoint)
    const longest = 'https://fcm.googleapis.com/'.padEnd(ENDPOINT_MAX, 'a')
    assert.equal(asEndpoint(longest), longest)
    refused(longest + 'a', /at most 2048 characters/)
  })

  it('U13 refuses another scheme, a port, a user, a fragment and an address spelled another way', () => {
    for (const value of [
      'http://fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com:443/secret-path',
      'https://user@fcm.googleapis.com/secret-path',
      'https://user:pass@fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com@evil.example/secret-path',
      'https://fcm.googleapis.com\\@evil.example/secret-path',
      'https://fcm.googleapis.com/secret-path#part',
      'https://fcm.googleapis.com/secret-path#',
      'https://FCM.googleapis.com/secret-path',
      ' https://fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com/secret-path\n',
      'https://fcm.googleapis.com/secret path',
      'https:fcm.googleapis.com/secret-path',
      'https://fcm.googleapis.com',
      'secret-path',
      '',
    ])
      refused(value, /^A push address is a plain https:\/\/ address$/)
    refused('https://fcm.googleapis.com:8443/secret-path', /names no port/)
    refused('https://web.push.apple.com:8443/secret-path', /names no port/)
    for (const value of [undefined, null, 5, {}, ['https://x']])
      refused(value, /is text of at most/)
  })

  it('U13 refuses every other host, naming the host alone', () => {
    for (const host of [
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.5',
      '[::1]',
      'localhost',
      'fcm.googleapis.com.evil.example',
      'evilfcm.googleapis.com',
      'x.fcm.googleapis.com',
      'fcm.googleapis.com.',
      'evilpush.apple.com',
      'push.apple.com',
      '.push.apple.com',
      'a..push.apple.com',
      'web.push.apple.com.',
      'push.apple.com.evil.example',
      'notify.windows.com',
      'evilnotify.windows.com',
    ])
      assert.throws(
        () => asEndpoint(`https://${host}/secret-path`),
        {
          message: `Mason does not know this browser's push service (${host})`,
        },
        host,
      )
    // Another way to write 127.0.0.1 is not even spelled as its own address.
    refused('https://2130706433/secret-path', /plain https/)
  })

  it('U13 takes a test’s own service by its whole origin, and nothing else with it', () => {
    const options = { services: ['https://127.0.0.1:4433'] }
    const endpoint = 'https://127.0.0.1:4433/send/1'
    assert.equal(asEndpoint(endpoint, options), endpoint)
    for (const other of [
      'https://127.0.0.1/send/1',
      'https://127.0.0.1:4434/send/1',
      'http://127.0.0.1:4433/send/1',
      'https://u@127.0.0.1:4433/send/1',
    ])
      assert.throws(() => asEndpoint(other, options))
    assert.throws(() => asEndpoint(endpoint), /does not know/)
  })
})

describe('Which addresses a push connection may go to', () => {
  /** What a socket is handed for a name. */
  const lookUp = async (
    resolve: Resolve,
    all = true,
  ): Promise<string | LookupAddress[]> =>
    await new Promise((done, fail) =>
      publicLookup(resolve)('push.test', { all }, (error, address) =>
        error == null ? done(address) : fail(error),
      ),
    )
  const answers = (...addresses: string[]): LookupAddress[] =>
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }))

  it('U15 takes public addresses only, up to each special range’s edges', () => {
    for (const address of [
      '1.1.1.1',
      '9.255.255.255',
      '11.0.0.0',
      '100.63.255.255',
      '100.128.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.0.1.0',
      '198.17.255.255',
      '198.20.0.0',
      '223.255.255.255',
      '2001:200::1',
      '2606:4700::1111',
      '2a00:1450:4001::5f',
    ])
      assert.equal(isPublicAddress(address), true, address)
    for (const address of [
      '0.0.0.0',
      '10.0.0.5',
      '10.255.255.255',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '192.31.196.1',
      '192.52.193.1',
      '192.88.99.2',
      '192.168.1.1',
      '192.175.48.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.251',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:1.1.1.1',
      '64:ff9b::101:101',
      '64:ff9b:1::1',
      '100::1',
      '100:0:0:1::1',
      '2001::1',
      '2001:1::1',
      '2001:2::1',
      '2001:3::1',
      '2001:4:112::1',
      '2001:10::1',
      '2001:20::1',
      '2001:30::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '2620:4f:8000::1',
      '3fff::1',
      '5f00::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%lo0',
      '2606:4700::1111%lo0',
      'ff02::1',
      'push.test',
      '',
    ])
      assert.equal(isPublicAddress(address), false, address)
  })

  it('U15 hands the socket the very addresses it checked, and refuses a mix, none, and a lookup that fails', async () => {
    let asked = 0
    const good = answers('1.1.1.1', '2606:4700::1111')
    const resolve: Resolve = async () => {
      asked++
      return good
    }
    assert.deepEqual(await lookUp(resolve), good)
    assert.equal(asked, 1)
    assert.equal(await lookUp(resolve, false), '1.1.1.1')
    for (const bad of [
      answers('1.1.1.1', '10.0.0.5'),
      answers('::1', '1.1.1.1'),
      [],
    ])
      await assert.rejects(
        lookUp(async () => bad),
        AddressRefused,
      )
    await assert.rejects(
      lookUp(async () => {
        throw new Error('ENOTFOUND')
      }),
      /ENOTFOUND/,
    )
  })

  it('U15 looks names up with the system’s resolver when no other is given', async () => {
    // Resolved on this computer alone, and never public.
    await assert.rejects(
      new Promise((done, fail) =>
        publicLookup()('localhost', { all: true }, (error, address) =>
          error == null ? done(address) : fail(error),
        ),
      ),
      { message: 'localhost has an address that is not public' },
    )
  })
})

describe('Posting to a push service', () => {
  const { cert, key } = createCertificate(['127.0.0.1', 'push.test'])
  let answer: RequestListener
  let connections = 0
  let requests: string[] = []
  const server = createHttpsServer({ cert, key }, (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    req.resume()
    answer(req, res)
  })
  server.on('connection', () => connections++)
  let port = 0
  let origin = ''
  before(async () => {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    port = (server.address() as AddressInfo).port
    origin = `https://127.0.0.1:${port}`
  })
  after(() => {
    server.closeAllConnections()
    server.close()
  })
  beforeEach(() => {
    connections = 0
    requests = []
    answer = (_req, res): void => void res.writeHead(201).end()
  })
  const post = async (
    more: PushOptions = {},
    to = `${origin}/send/secret-path`,
    signal?: AbortSignal,
  ): Promise<{ status: number; retryAfter?: string }> =>
    await postMessage(
      to,
      { headers: { ttl: '60' }, body: Buffer.from('text') },
      { services: [origin], ca: cert, ...more },
      signal,
    )

  it('U15 gives a service 12 seconds to connect, 17 to answer, and 3 when the master stops', () => {
    assert.deepEqual(PUSH_TIMEOUTS, {
      connect: 12_000,
      answer: 17_000,
      stop: 3_000,
    })
  })

  it('U15 answers the status and Retry-After, and reads little of a body that never ends', async () => {
    assert.deepEqual(await post(), { status: 201 })
    let written = 0
    answer = (_req, res): void => {
      res.writeHead(503, { 'retry-after': '120' })
      const more = setInterval(() => {
        written++
        res.write('x'.repeat(512))
      }, 5)
      res.on('close', () => clearInterval(more))
    }
    assert.deepEqual(await post(), { status: 503, retryAfter: '120' })
    assert(written < 50, `${written} writes`)
    assert.deepEqual(requests, Array(2).fill('POST /send/secret-path'))
  })

  it('U15 checks the address again before it connects', async () => {
    await assert.rejects(post({ services: [] }), /does not know/)
    assert.equal(connections, 0)
  })

  it('U15 a name that is public at one lookup and private at the next opens no private connection', async () => {
    const service = `https://push.test:${port}`
    let asked = 0
    const resolve: Resolve = async () => [
      { address: asked++ === 0 ? '1.1.1.1' : '127.0.0.1', family: 4 },
    ]
    // The first lookup as a socket makes it, with nothing connected.
    await new Promise<void>((done, fail) =>
      publicLookup(resolve)('push.test', { all: true }, (error) =>
        error == null ? done() : fail(error),
      ),
    )
    await assert.rejects(
      post({ services: [service], resolve }, `${service}/send/secret-path`),
      (error: Error) => {
        assert(error instanceof AddressRefused)
        assert.equal(
          error.message,
          'push.test has an address that is not public',
        )
        return true
      },
    )
    assert.equal(asked, 2)
    assert.equal(connections, 0)
  })

  it('U15 follows no redirect', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      requests = []
      answer = (_req, res): void =>
        void res.writeHead(status, { location: `${origin}/elsewhere` }).end()
      assert.deepEqual(await post(), { status })
      assert.deepEqual(requests, ['POST /send/secret-path'])
    }
  })

  it('U15 ends a request with no answer at its time limit, and says that it may have arrived', async () => {
    answer = (): void => undefined
    const from = Date.now()
    await assert.rejects(post({ timeouts: { answer: 300 } }), (error) => {
      assert(error instanceof NoAnswer)
      assert.equal(error.message, 'TimeoutError')
      return true
    })
    const took = Date.now() - from
    assert(took >= 290 && took < 3_000, `${took} ms`)
    assert.equal(requests.length, 1)
    // A connection cut after the request is the same.
    answer = (req): void => void req.socket.destroy()
    await assert.rejects(post(), NoAnswer)
  })

  it('U15 says that nothing arrived when it never connected: no listener, no TLS in time, another certificate, a stop', async () => {
    const mute = createServer((socket) => socket.on('error', () => undefined))
    mute.listen(0, '127.0.0.1')
    await once(mute, 'listening')
    const silent = `https://127.0.0.1:${(mute.address() as AddressInfo).port}`
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 100)
    try {
      for (const [name, attempt] of Object.entries({
        listener: () =>
          post({ services: ['https://127.0.0.1:1'] }, 'https://127.0.0.1:1/x'),
        tls: () =>
          post(
            { services: [silent], timeouts: { connect: 200 } },
            `${silent}/secret-path`,
          ),
        certificate: () => post({ ca: undefined }),
        stop: () =>
          post({ services: [silent] }, `${silent}/secret-path`, stop.signal),
      }))
        await assert.rejects(attempt(), (error: Error) => {
          assert(error instanceof NotConnected, name)
          assert(!error.message.includes('secret-path'), name)
          return true
        })
    } finally {
      mute.close()
    }
    assert.deepEqual(requests, [])
  })
})
