import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, it } from 'mocha'
import ssh2, { type Client as SshClient } from 'ssh2'
import { createWebSocketStream, WebSocket } from 'ws'
import { bootstrapFile } from '../../test/fakeMachine.js'
import { RelayRig, type RigKey } from '../../test/relayRig.js'
import { certAuth } from '../../test/ssh2ProxyClient.js'
import { OnwardError } from './onward.js'
import {
  isReachPath,
  liveOthers,
  notConnected,
  OutboundReaches,
  serveReach,
} from './outbound.js'
import { certKey } from './sshCert.js'
import { refuseUpgrade } from './websocket.js'

const { Client } = ssh2

interface Rig {
  r: RelayRig
  server: Server
  url: string
  lease: RigKey
  close(): Promise<void>
}

const rigs: Rig[] = []

async function rig(): Promise<Rig> {
  const r = new RelayRig()
  r.provider.reach = 'outbound'
  const server = createServer((_req, res) => res.end('page'))
  const reach = serveReach(server, { machines: r.machines, reaches: r.reaches })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const made: Rig = {
    r,
    server,
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    lease: r.key('manager', ['testMachines.lease']),
    close: async (): Promise<void> => {
      reach.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await r.close()
    },
  }
  rigs.push(made)
  return made
}

/** The reach token the bootstrap gave a machine. */
function tokenOf(r: RelayRig, id: string): string {
  const reach = JSON.parse(
    bootstrapFile(r.provider.userData.get(id)!, '/etc/mason/reach.json'),
  ) as { token: string; id: string; origin: string; pin: string }
  assert.equal(reach.id, id)
  return reach.token
}

/** The upgrade's answer: 101 and the socket, or the status and body that refused it. */
async function upgrade(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const ws = new WebSocket(url, { headers })
  return await new Promise((resolve) => {
    ws.once('open', () => {
      resolve({ status: 101, body: '' })
      ws.terminate()
    })
    ws.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => (body += chunk.toString()))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body })
        ws.terminate()
      })
    })
    ws.once('error', () => resolve({ status: 0, body: '' }))
  })
}

/** An agent: the machine's link to the master, piped to its sshd. */
async function agent(
  rig: Rig,
  id: string,
): Promise<{ ws: WebSocket; sock: Socket; closed: Promise<unknown> }> {
  const ws = new WebSocket(`${rig.url}/api/v2/test-machines/${id}/reach`, {
    headers: { authorization: `Bearer ${tokenOf(rig.r, id)}` },
  })
  // The master speaks as soon as the link opens: the stream reads from the start.
  const stream = createWebSocketStream(ws)
  stream.on('error', () => undefined)
  const closed = once(ws, 'close')
  await once(ws, 'open')
  const sock = connect(rig.r.fake(id).port, '127.0.0.1')
  sock.on('error', () => undefined)
  stream.pipe(sock).pipe(stream)
  return { ws, sock, closed }
}

/** A machine the lease key owns, made and still creating. */
async function creating(rig: Rig): Promise<string> {
  const { id } = await rig.r.machines.create(rig.lease.actor, {
    platform: { os: 'ubuntu' },
    ttlMinutes: 60,
    purpose: 'outbound test',
  })
  await rig.r.until(() => rig.r.provider.userData.has(id), `${id} made`)
  return id
}

/** A client through the relay, with the banner it was shown. */
async function client(
  rig: Rig,
  id: string,
): Promise<{
  client?: SshClient
  error?: Error
  banner: string
}> {
  const cert = await rig.r.cert(rig.lease.actor, id)
  const ssh = new Client()
  let banner = ''
  ssh.on('banner', (message: string) => (banner += message))
  return await new Promise((resolve) => {
    ssh.once('ready', () => resolve({ client: ssh, banner }))
    ssh.once('error', (error) => resolve({ error, banner }))
    ssh.connect({
      sock: rig.r.relay.connect(id),
      username: id,
      authHandler: certAuth(id, certKey(cert.privateKey, cert.certificate)),
      hostVerifier: (): boolean => true,
      readyTimeout: 10_000,
    })
  })
}

async function exec(ssh: SshClient, command: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    ssh.exec(command, (error, stream) => {
      if (error != null) {
        reject(error)
        return
      }
      let out = ''
      stream.on('data', (chunk: Buffer) => (out += chunk.toString()))
      stream.stderr.resume()
      stream.on('close', () => resolve(out))
    })
  })
}

describe('The outbound reach', function () {
  this.timeout(60_000)
  afterEach(async () => {
    for (const made of rigs.splice(0)) await made.close()
  })

  it('names its path', () => {
    assert(isReachPath('/api/v2/test-machines/tm-abc/reach'))
    assert(!isReachPath('/api/v2/test-machines/tm-abc'))
    assert(!isReachPath('/api/v2/ssh/tm-abc'))
    // The master leaves the reach, SSH and VNC paths to their handlers; a host only SSH.
    for (const pathname of [
      '/api/v2/test-machines/tm-abc/reach',
      '/api/v2/ssh/tm-abc',
      '/api/v2/vnc/linux-local/3',
    ])
      assert(liveOthers(true)(pathname), pathname)
    assert(!liveOthers(false)('/api/v2/test-machines/tm-abc/reach'))
    assert(!liveOthers(false)('/api/v2/vnc/linux-local/3'))
    assert(liveOthers(false)('/api/v2/ssh/tm-abc'))
  })

  it('refuses a wrong token, an unknown id, an inbound machine and a destroyed machine', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    const path = (machine: string): string =>
      `${rig1.url}/api/v2/test-machines/${machine}/reach`
    const wrong = await upgrade(path(id), { authorization: 'Bearer wrong' })
    assert.deepEqual(wrong, {
      status: 401,
      body: `The reach token is not valid for ${id}\n`,
    })
    assert.equal((await upgrade(path(id), {})).status, 401)
    assert.equal(
      (
        await upgrade(path('tm-aaaaaaaaaa'), {
          authorization: `Bearer ${tokenOf(rig1.r, id)}`,
        })
      ).status,
      401,
    )
    assert.equal(
      (await upgrade(path('%E0%A4%A'), { authorization: 'Bearer x' })).status,
      404,
    )
    // An inbound machine has no reach token: its own id with any token is 401.
    rig1.r.provider.reach = 'inbound'
    const inbound = await rig1.r.machine(rig1.lease.actor)
    assert.equal(
      (
        await upgrade(path(inbound), {
          authorization: `Bearer ${tokenOf(rig1.r, id)}`,
        })
      ).status,
      401,
    )
    // The right token for a destroyed machine is 410.
    const token = tokenOf(rig1.r, id)
    await rig1.r.machines.destroy(rig1.lease.actor, id)
    await rig1.r.machines.settled(id)
    assert.deepEqual(
      await upgrade(path(id), { authorization: `Bearer ${token}` }),
      { status: 410, body: `Test machine ${id} is destroyed\n` },
    )
    // Another path is left to the server's other handlers.
    rig1.server.on('upgrade', (req, socket) => {
      if (!isReachPath(new URL(req.url ?? '/', 'http://node').pathname))
        refuseUpgrade(socket, 404, 'Not the reach')
    })
    assert.deepEqual(await upgrade(`${rig1.url}/live`, {}), {
      status: 404,
      body: 'Not the reach\n',
    })
  })

  it('takes the agent’s link: the machine leaves creating and sessions run over it', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    // No agent yet: the machine stays creating, and the reason says why.
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(rig1.r.machines.row(id)!.state, 'creating')
    assert.equal(rig1.r.reaches.connected(id), false)
    await agent(rig1, id)
    await rig1.r.until(
      () => rig1.r.machines.row(id)?.state === 'ready',
      `${id} ready`,
    )
    const { client: ssh } = await client(rig1, id)
    assert.equal(await exec(ssh!, 'echo over-the-link'), 'over-the-link\n')
    ssh!.end()
  })

  it('refuses a client with the banner while no agent is connected, and says so in the reason', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    const first = await agent(rig1, id)
    await rig1.r.until(
      () => rig1.r.machines.row(id)?.state === 'ready',
      `${id} ready`,
    )
    // A session open when the agent goes ends with the link.
    const { client: open } = await client(rig1, id)
    const ended = once(open!, 'close')
    const running = exec(open!, 'echo started; sleep 30')
    await rig1.r.until(
      () => rig1.r.fake(id).commands.includes('echo started; sleep 30'),
      'the session runs',
    )
    first.ws.close()
    await ended
    await running.catch(() => undefined)
    await rig1.r.until(() => !rig1.r.reaches.connected(id), 'link down')
    assert.equal(rig1.r.machines.row(id)!.reason, notConnected(id))
    const refused = await client(rig1, id)
    assert.equal(refused.client, undefined)
    assert.match(refused.error!.message, /authentication methods failed/)
    assert.equal(refused.banner, `machine ${id} is not connected\r\n`)
    // The agent is back: the reason clears and a client gets in.
    await agent(rig1, id)
    await rig1.r.until(() => rig1.r.reaches.connected(id), 'link up')
    assert.equal(rig1.r.machines.row(id)!.reason, null)
    const back = await client(rig1, id)
    assert.equal(back.banner, '')
    assert.equal(await exec(back.client!, 'echo back'), 'back\n')
    back.client!.end()
  })

  it('replaces the first link with a second, ending the first one’s sessions', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    const first = await agent(rig1, id)
    await rig1.r.until(
      () => rig1.r.machines.row(id)?.state === 'ready',
      `${id} ready`,
    )
    const { client: ssh } = await client(rig1, id)
    assert.equal(await exec(ssh!, 'echo one'), 'one\n')
    const ended = once(ssh!, 'close')
    await agent(rig1, id)
    await first.closed
    await ended
    const again = await client(rig1, id)
    assert.equal(await exec(again.client!, 'echo two'), 'two\n')
    again.client!.end()
  })

  it('serves ten back-to-back sessions over the one link, kept open between them', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    const link = await agent(rig1, id)
    let linkClosed = false
    void link.closed.then(() => (linkClosed = true))
    await rig1.r.until(
      () => rig1.r.machines.row(id)?.state === 'ready',
      `${id} ready`,
    )
    for (let i = 0; i < 10; i++) {
      const { client: ssh, error } = await client(rig1, id)
      assert.equal(error, undefined, `session ${i}: ${error?.message}`)
      assert.equal(await exec(ssh!, `echo ${i}`), `${i}\n`)
      const closed = once(ssh!, 'close')
      ssh!.end()
      await closed
    }
    // The master's own visits have no other link to take.
    const visit = await rig1.r.machines.run(id, 'echo up', {
      as: 'background',
      timeoutMs: 10_000,
      giveUpMs: 10_000,
    })
    assert.equal(visit !== 'gave-up' && visit.stdout, 'up\n')
    assert.equal(linkClosed, false)
    assert.equal(rig1.r.reaches.connected(id), true)
    // One onward SSH connection served them all.
    assert.equal(rig1.r.fake(id).connections, 1)
  })

  it('ends the link when the machine is destroyed', async () => {
    const rig1 = await rig()
    const id = await creating(rig1)
    const link = await agent(rig1, id)
    await rig1.r.until(
      () => rig1.r.machines.row(id)?.state === 'ready',
      `${id} ready`,
    )
    await rig1.r.machines.destroy(rig1.lease.actor, id)
    await link.closed
    await rig1.r.machines.settled(id)
    await rig1.r.until(() => !rig1.r.reaches.connected(id), 'link down')
    // A destroyed machine's reason is its own, not the link's.
    assert.notEqual(rig1.r.machines.row(id)!.reason, notConnected(id))
  })
})

describe('OutboundReaches', () => {
  it('gives a link to one onward connection, and refuses one with none', () => {
    const reaches = new OutboundReaches()
    const events: string[] = []
    reaches.on('connected', (id: string) => events.push(`up ${id}`))
    reaches.on('disconnected', (id: string) => events.push(`down ${id}`))
    assert.throws(
      () => reaches.take('tm-x'),
      (error: unknown) =>
        error instanceof OnwardError &&
        error.kind === 'unreachable' &&
        error.message === 'machine tm-x is not connected',
    )
    const stream = new PassThrough()
    reaches.register('tm-x', stream)
    assert.equal(reaches.take('tm-x'), stream)
    assert.throws(() => reaches.take('tm-x'), OnwardError)
    assert.equal(reaches.away({ id: 'tm-x', reach: 'outbound' }), undefined)
    assert.equal(
      reaches.away({ id: 'tm-y', reach: 'outbound' }),
      'machine tm-y is not connected',
    )
    assert.equal(reaches.away({ id: 'tm-y', reach: 'inbound' }), undefined)
    assert.equal(reaches.away(undefined), undefined)
    assert.deepEqual(events, ['up tm-x'])
  })

  it('ends the earlier link on a second, drops a link and closes them all', async () => {
    const reaches = new OutboundReaches()
    const events: string[] = []
    reaches.on('connected', (id: string) => events.push(`up ${id}`))
    reaches.on('disconnected', (id: string) => events.push(`down ${id}`))
    const first = new PassThrough()
    const second = new PassThrough()
    reaches.register('tm-x', first)
    reaches.register('tm-x', second)
    await once(first, 'close')
    // The replaced link's end is not the machine's: it is still connected.
    assert.equal(reaches.connected('tm-x'), true)
    reaches.drop('tm-x')
    await once(second, 'close')
    assert.equal(reaches.connected('tm-x'), false)
    reaches.drop('tm-none')
    const third = new PassThrough()
    reaches.register('tm-y', third)
    reaches.close()
    await once(third, 'close')
    assert.deepEqual(events, [
      'up tm-x',
      'up tm-x',
      'down tm-x',
      'up tm-y',
      'down tm-y',
    ])
  })
})
