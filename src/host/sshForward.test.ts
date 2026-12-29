import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, it } from 'mocha'
import ssh2, { type Client as SshClient } from 'ssh2'
import { createWebSocketStream, WebSocket } from 'ws'
import {
  Link,
  STREAM_WINDOW,
  streamDuplex,
  type MethodTable,
  type Stream,
} from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { HostLinks } from '../master/hosts.js'
import { serveLive, type LiveViewer } from '../master/live.js'
import { certKey } from '../master/relay/sshCert.js'
import { liveOthers } from '../master/relay/outbound.js'
import { acceptForwardedSsh } from '../master/relay/websocket.js'
import { RelayRig } from '../test/relayRig.js'
import { certAuth, run } from '../test/ssh2ProxyClient.js'
import { BEARER } from './live.js'
import { closeFor, serveHostSsh, type HostSshOptions } from './sshForward.js'

const { Client } = ssh2

const UNREACHABLE = 'The Mason master is unreachable; retry later'
const WAITING = 'This Mason host is waiting for its master.'
/** A key-shaped bearer the master does not know. */
const stranger = `Bearer mason_v1_${'1'.repeat(32)}.${'k'.repeat(43)}`

interface Rig {
  server: Server
  url: string
  /** The host's link to the master; set to undefined, the host has none. */
  hostLink: Link | undefined
  masterLink: Link
  online: boolean
  close(): Promise<void>
}

const rigs: Rig[] = []
const relays: RelayRig[] = []

/** A host's SSH listener, linked over memory wires to a master serving `methods`. */
async function hostRig(
  methods: MethodTable,
  options: Omit<HostSshOptions, 'host'> = {},
  peer: { role: 'host' | 'worker' } = { role: 'host' },
): Promise<Rig> {
  const [a, b] = memoryPair()
  const masterLink = new Link(a, {
    localRole: 'master',
    peerRole: peer.role,
    dialer: true,
    heartbeatMs: 0,
    peer: { fingerprint: 'host-fp', version: 'test' },
    methods,
  })
  const server = createServer((_req, res) => res.end('page'))
  const made: Rig = {
    server,
    url: '',
    hostLink: new Link(b, {
      localRole: peer.role,
      peerRole: 'master',
      dialer: false,
      heartbeatMs: 0,
      methods: {},
    }),
    masterLink,
    online: true,
    close: async (): Promise<void> => {
      ssh.close()
      masterLink.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  const ssh = serveHostSsh(server, {
    ...options,
    host: {
      options: { link: () => made.hostLink },
      online: () => made.online,
    } as unknown as NonNullable<HostSshOptions['host']>,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  made.url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`
  rigs.push(made)
  return made
}

/** The master's host stream table, over a relay in process. */
function masterTable(
  r: RelayRig,
  registry: (fingerprint: string) => unknown = (fingerprint) => ({
    role: 'host',
    fingerprint,
  }),
  relays = true,
): MethodTable {
  return new HostLinks({
    registry: { get: registry },
    ...(relays
      ? {
          ssh: (params: unknown, stream: Stream): void => {
            acceptForwardedSsh(
              { keys: r.keys, machines: r.machines, relay: r.relay },
              params,
              stream,
            )
          },
        }
      : {}),
  } as unknown as ConstructorParameters<typeof HostLinks>[0]).methods()
}

function relayRig(): RelayRig {
  const r = new RelayRig()
  relays.push(r)
  return r
}

/** The upgrade's answer: 101 and the socket, or the status, type and body that refused it. */
async function upgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number
  type?: string
  body: string
  ws?: WebSocket
  stream?: Duplex
}> {
  const ws = new WebSocket(url, { headers })
  return await new Promise((resolve) => {
    ws.once('open', () =>
      resolve({ status: 101, body: '', ws, stream: createWebSocketStream(ws) }),
    )
    ws.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => (body += chunk.toString()))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          type: res.headers['content-type'],
          body,
        })
        ws.terminate()
      })
    })
    ws.once('error', () => resolve({ status: 0, body: '' }))
  })
}

/** How a socket closed: its code and reason. */
async function closing(
  ws: WebSocket,
): Promise<{ code: number; reason: string }> {
  return await new Promise((resolve) =>
    ws.once('close', (code, reason) =>
      resolve({ code, reason: reason.toString() }),
    ),
  )
}

/** A raw upgrade request: everything the server sent before it closed the socket. */
async function rawUpgrade(port: number, pathname: string): Promise<string> {
  const socket = connect(port, '127.0.0.1')
  let text = ''
  socket.on('data', (chunk: Buffer) => (text += chunk.toString()))
  socket.write(
    `GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`,
  )
  // The server closes the socket after the body: none is left open.
  let leftOpen = false
  socket.on('error', () => undefined)
  const closed = once(socket, 'close')
  const timer = setTimeout(() => {
    leftOpen = true
    socket.destroy()
  }, 5000)
  await closed
  clearTimeout(timer)
  assert.equal(leftOpen, false, `${pathname} was left open`)
  return text
}

/** More than the link's window and every socket buffer between: a write that must wait. */
const POUR = STREAM_WINDOW * 32

describe('The host’s SSH WebSocket over ssh.forward', function () {
  this.timeout(60_000)

  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.close()
    for (const r of relays.splice(0)) await r.close()
  })

  it('carries an SSH session from the host’s socket to the relay, as the host transport', async () => {
    const r = relayRig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const { certificate, privateKey } = await r.cert(lease.actor, id)
    const { url } = await hostRig(masterTable(r))
    const opened = await upgrade(`${url}/api/v2/ssh/${id}`, {
      authorization: `Bearer ${lease.token}`,
    })
    assert.equal(opened.status, 101)
    const client = new Client()
    const ready = new Promise<SshClient>((resolve, reject) => {
      client.once('ready', () => resolve(client))
      client.once('error', reject)
    })
    client.connect({
      sock: opened.stream!,
      username: id,
      authHandler: certAuth(id, certKey(privateKey, certificate)),
    })
    await ready
    assert.equal(
      (await run(client, 'echo through-the-host')).stdout,
      'through-the-host\n',
    )
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
    assert.equal(r.records.starts[0]!.transport, 'host')
    assert.equal(r.records.starts[0]!.address, '127.0.0.1')
    assert.equal(r.records.starts[0]!.principal, `key:${lease.id}`)
  })

  it('refuses before the upgrade: 401 without a key, 404 for a bad id, 503 with the master unreachable or too many connections', async () => {
    const rig = await hostRig(
      { streams: { 'ssh.forward': (): void => {} } },
      {
        maxStreams: 1,
      },
    )
    const at = `${rig.url}/api/v2/ssh/tm-aaaaaaaaaa`
    const needsKey = {
      status: 401,
      type: 'text/plain; charset=utf-8',
      body: 'SSH needs an API key: Authorization: Bearer <key>\n',
    }
    assert.deepEqual(await upgrade(at), needsKey)
    assert.deepEqual(
      await upgrade(at, { cookie: '__Host-mason-session=abc' }),
      needsKey,
    )
    assert.deepEqual(
      await upgrade(at, { authorization: 'Bearer nope' }),
      needsKey,
    )
    assert.equal(
      (
        await upgrade(`${rig.url}/api/v2/ssh/%E0%A4%A`, {
          authorization: stranger,
        })
      ).status,
      404,
    )
    const unreachable = {
      status: 503,
      type: 'text/plain; charset=utf-8',
      body: `${UNREACHABLE}\n`,
    }
    rig.online = false
    assert.deepEqual(
      await upgrade(at, { authorization: stranger }),
      unreachable,
    )
    rig.online = true
    const link = rig.hostLink
    rig.hostLink = undefined
    assert.deepEqual(
      await upgrade(at, { authorization: stranger }),
      unreachable,
    )
    rig.hostLink = link
    // One connection is the cap here; the second waits for it to end.
    const first = await upgrade(at, { authorization: stranger })
    assert.equal(first.status, 101)
    const second = await upgrade(at, { authorization: stranger })
    assert.equal(second.status, 503)
    assert.match(second.body, /too many SSH connections/)
    const ended = closing(first.ws!)
    first.ws!.close()
    await ended
    await new Promise((resolve) => setTimeout(resolve, 50))
    const third = await upgrade(at, { authorization: stranger })
    assert.equal(third.status, 101)
    third.ws!.terminate()
    // A link that is closed is a master that is unreachable.
    rig.hostLink!.close()
    assert.deepEqual(
      await upgrade(at, { authorization: stranger }),
      unreachable,
    )
  })

  it('closes the socket with the master’s refusal: its status and sentence', async () => {
    const r = relayRig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const other = r.key('manager', ['testMachines.lease'])
    const developer = r.key('developer')
    const { url } = await hostRig(masterTable(r))
    for (const [token, target, reason] of [
      [other.token, id, `404 No test machine ${id}`],
      [lease.token, 'tm-zzzzzzzzzz', '404 No test machine tm-zzzzzzzzzz'],
      [
        stranger.slice(7),
        id,
        '401 SSH needs an API key: Authorization: Bearer <key>',
      ],
    ] as const) {
      const opened = await upgrade(`${url}/api/v2/ssh/${target}`, {
        authorization: `Bearer ${token}`,
      })
      assert.equal(opened.status, 101)
      assert.deepEqual(await closing(opened.ws!), { code: 1008, reason })
    }
    const forbidden = await upgrade(`${url}/api/v2/ssh/${id}`, {
      authorization: `Bearer ${developer.token}`,
    })
    const closed = await closing(forbidden.ws!)
    assert.equal(closed.code, 1008)
    assert.match(closed.reason, /^403 /)
    assert.doesNotMatch(closed.reason, /No test machine/)
    assert.equal(r.records.starts.length, 0)
  })

  it('the master takes ssh.forward only from a host’s link, and only when it relays SSH', async () => {
    const r = relayRig()
    const lease = r.key('manager', ['testMachines.lease'])
    const at = (url: string): string => `${url}/api/v2/ssh/tm-aaaaaaaaaa`
    const headers = { authorization: `Bearer ${lease.token}` }
    // A worker's link, and a registry that knows the fingerprint as no host.
    for (const rig of [
      await hostRig(masterTable(r), {}, { role: 'worker' }),
      await hostRig(masterTable(r, () => ({ role: 'worker' }))),
      await hostRig(masterTable(r, () => undefined)),
    ]) {
      const opened = await upgrade(at(rig.url), headers)
      assert.deepEqual(await closing(opened.ws!), {
        code: 1011,
        reason: 'Only a host asks for this',
      })
    }
    const old = await hostRig(masterTable(r, undefined, false))
    const opened = await upgrade(at(old.url), headers)
    assert.deepEqual(await closing(opened.ws!), {
      code: 1011,
      reason: 'The master does not relay SSH',
    })
    // A machine id that is not a string is no machine.
    const [a, b] = memoryPair()
    new Link(a, {
      localRole: 'master',
      peerRole: 'host',
      dialer: true,
      heartbeatMs: 0,
      peer: { fingerprint: 'host-fp', version: 'test' },
      methods: masterTable(r),
    })
    const stream = new Link(b, {
      localRole: 'host',
      peerRole: 'master',
      dialer: false,
      heartbeatMs: 0,
      methods: {},
    }).openStream('ssh.forward', { machine: 7 })
    await assert.rejects(
      stream.collect(),
      /^Error: 404 No test machine has that name$/,
    )
    assert.equal(r.records.starts.length, 0)
  })

  it('carries 20 MB each way byte-identical, paced by the stream’s credit', async () => {
    let served: Duplex | undefined
    let paced: { written: boolean } | undefined
    const { url } = await hostRig({
      streams: {
        'ssh.forward': (stream, params): void => {
          const duplex = streamDuplex(stream)
          duplex.on('error', () => undefined)
          if ((params as { machine: string }).machine === 'tm-pour') {
            const state = { written: false }
            paced = state
            duplex.write(Buffer.alloc(POUR, 3), () => (state.written = true))
            served = duplex
            return
          }
          duplex.pipe(duplex)
        },
      },
    })
    const opened = await upgrade(`${url}/api/v2/ssh/tm-echo`, {
      authorization: stranger,
    })
    const size = 20 * 1024 * 1024
    const payload = randomBytes(size)
    const back = createHash('sha256')
    let length = 0
    const stream = opened.stream!
    stream.on('data', (chunk: Buffer) => {
      back.update(chunk)
      length += chunk.length
    })
    for (let at = 0; at < size; at += 250_000)
      if (!stream.write(payload.subarray(at, at + 250_000)))
        await once(stream, 'drain')
    const deadline = Date.now() + 30_000
    while (length < size && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(length, size)
    assert.equal(
      back.digest('hex'),
      createHash('sha256').update(payload).digest('hex'),
    )
    opened.ws!.close()

    // A client that reads nothing holds the master's writer: the socket
    // stops reading, the host stops granting, and the write waits.
    const slow = await upgrade(`${url}/api/v2/ssh/tm-pour`, {
      authorization: stranger,
    })
    slow.stream!.pause()
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.notEqual(served, undefined)
    assert.equal(paced!.written, false)
    let taken = 0
    slow.stream!.on('data', (chunk: Buffer) => (taken += chunk.length))
    slow.stream!.resume()
    const end = Date.now() + 10_000
    while (taken < POUR && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(taken, POUR)
    assert.equal(paced!.written, true)
    slow.ws!.terminate()
  })

  it('either side closing closes the other, and a dropped link closes the socket as the 503 says', async () => {
    const held: Array<{ stream: Stream; aborted?: string; ended?: boolean }> =
      []
    const rig = await hostRig({
      streams: {
        'ssh.forward': (stream): void => {
          const entry: (typeof held)[number] = { stream }
          held.push(entry)
          stream.once('abort', (reason: string) => (entry.aborted = reason))
          stream.once('end', () => (entry.ended = true))
        },
      },
    })
    const at = `${rig.url}/api/v2/ssh/tm-aaaaaaaaaa`
    const until = async (check: () => boolean): Promise<void> => {
      const end = Date.now() + 5000
      while (!check()) {
        if (Date.now() > end) throw new Error('timed out')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    // The client closes: the master's stream ends.
    const first = await upgrade(at, { authorization: stranger })
    await until(() => held.length === 1)
    first.ws!.close()
    await until(() => held[0]!.ended === true || held[0]!.aborted != null)
    // The client drops: the master's stream is aborted.
    const second = await upgrade(at, { authorization: stranger })
    await until(() => held.length === 2)
    second.ws!.terminate()
    await until(() => held[1]!.aborted != null)
    // The master ends: the client's socket closes.
    const third = await upgrade(at, { authorization: stranger })
    await until(() => held.length === 3)
    const thirdClosed = closing(third.ws!)
    held[2]!.stream.end()
    assert.equal((await thirdClosed).code, 1005)
    // The master aborts: the client's socket closes with why.
    const fourth = await upgrade(at, { authorization: stranger })
    await until(() => held.length === 4)
    const fourthClosed = closing(fourth.ws!)
    held[3]!.stream.abort('The machine went away')
    assert.deepEqual(await fourthClosed, {
      code: 1011,
      reason: 'The machine went away',
    })
    // The link drops mid-session: 1012 with the 503's sentence.
    const fifth = await upgrade(at, { authorization: stranger })
    await until(() => held.length === 5)
    const fifthClosed = closing(fifth.ws!)
    rig.masterLink.close()
    assert.deepEqual(await fifthClosed, { code: 1012, reason: UNREACHABLE })
  })

  it('beside /live, leaves /live to it; a host with no runtime answers every upgrade and closes the socket', async () => {
    // With a runtime: /live upgrades beside the SSH path.
    const rig = await hostRig({})
    const live = serveLive(
      rig.server,
      (): LiveViewer => ({
        open: (): ReturnType<LiveViewer['open']> => ({
          receive: (): void => {},
          end: (): void => {},
        }),
        valid: (): boolean => true,
      }),
      { others: liveOthers(false) },
    )
    const port = Number(new URL(rig.url).port)
    try {
      assert.equal((await upgrade(`${rig.url}/live`)).status, 101)
      assert.equal(
        (await upgrade(`${rig.url}/api/v2/ssh/tm-aaaaaaaaaa`)).status,
        401,
      )
      assert.match(await rawUpgrade(port, '/other'), /^HTTP\/1\.1 404 /)
      // A host has no outbound reach: its path is refused, not left open.
      assert.match(
        await rawUpgrade(port, '/api/v2/test-machines/tm-aaaaaaaaaa/reach'),
        /^HTTP\/1\.1 404 /,
      )
    } finally {
      live.close()
    }

    // Without a runtime there is no /live: this handler answers everything.
    const server = createServer((_req, res) => res.end('page'))
    const waiting = serveHostSsh(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const bare = (server.address() as { port: number }).port
    try {
      const own = await rawUpgrade(bare, '/api/v2/ssh/tm-aaaaaaaaaa')
      assert.match(own, /^HTTP\/1\.1 503 Service Unavailable\r\n/)
      assert.match(own, /\r\nContent-Type: text\/plain; charset=utf-8\r\n/)
      assert.match(own, new RegExp(`\r\n\r\n${WAITING.replace('.', '\\.')}\n$`))
      for (const pathname of ['/live', '/other']) {
        const text = await rawUpgrade(bare, pathname)
        assert.match(text, /^HTTP\/1\.1 404 Not Found\r\n/)
        assert.match(text, /\r\nContent-Type: text\/plain; charset=utf-8\r\n/)
        assert.match(text, /\r\n\r\nNot found\n$/)
      }
    } finally {
      waiting.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('U1.7 takes its bearer pattern from live.ts: one definition in src/host', () => {
    const dir = new URL('../../src/host/', import.meta.url)
    const defined = readdirSync(dir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .filter((name) =>
        /^(export )?const BEARER\b/m.test(
          readFileSync(new URL(name, dir), 'utf8'),
        ),
      )
    assert.deepEqual(defined, ['live.ts'])
    assert.match(
      readFileSync(new URL('sshForward.ts', dir), 'utf8'),
      /^import \{ BEARER \} from '\.\/live\.js'$/m,
    )
    assert.ok(BEARER.test(`Bearer ${'a'.repeat(64)}`))
    assert.ok(!BEARER.test('Bearer nope'))
  })

  it('closes with the master’s reason, cut to what a close frame holds', () => {
    assert.deepEqual(closeFor('Link closed'), {
      code: 1012,
      reason: UNREACHABLE,
    })
    assert.deepEqual(closeFor('404 No test machine tm-a'), {
      code: 1008,
      reason: '404 No test machine tm-a',
    })
    const long = closeFor(`500 ${'é'.repeat(100)}`)
    assert.equal(long.code, 1008)
    assert(Buffer.byteLength(long.reason) <= 123)
    assert.match(long.reason, /^500 é+$/)
  })
})
