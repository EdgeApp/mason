import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, it } from 'mocha'
import ssh2, { type Client as SshClient } from 'ssh2'
import { createWebSocketStream, WebSocket } from 'ws'
import { RelayRig } from '../../test/relayRig.js'
import { certAuth, run } from '../../test/ssh2ProxyClient.js'
import { sshKeyPair } from './onward.js'
import { certKey } from './sshCert.js'
import { isSshPath, serveSsh } from './websocket.js'

const { Client } = ssh2

interface Rig {
  r: RelayRig
  server: Server
  url: string
  close(): Promise<void>
}

const rigs: Rig[] = []

async function rig(pingMs?: number): Promise<Rig> {
  const r = new RelayRig()
  const server = createServer((_req, res) => res.end('page'))
  const ssh = serveSsh(server, {
    keys: r.keys,
    machines: r.machines,
    relay: r.relay,
    ...(pingMs == null ? {} : { pingMs }),
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const made: Rig = {
    r,
    server,
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: async (): Promise<void> => {
      ssh.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await r.close()
    },
  }
  rigs.push(made)
  return made
}

/** The upgrade's answer: 101 and the socket, or the status and body that refused it. */
async function upgrade(
  url: string,
  headers: Record<string, string>,
): Promise<{
  status: number
  body: string
  ws?: WebSocket
  stream?: Duplex
}> {
  const ws = new WebSocket(url, { headers })
  return await new Promise((resolve) => {
    // The relay speaks first: the stream reads from the moment it opens.
    ws.once('open', () =>
      resolve({ status: 101, body: '', ws, stream: createWebSocketStream(ws) }),
    )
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

describe('The SSH WebSocket', function () {
  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.close()
  })

  this.timeout(30_000)

  it('refuses before the upgrade: 401 without a key, 403 without testMachines.lease, 404 without access or for an unknown id', async () => {
    const { r, url } = await rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const developer = r.key('developer')
    const other = r.key('manager', ['testMachines.lease'])
    const at = `${url}/api/v2/ssh/${id}`
    assert.deepEqual(await upgrade(at, {}), {
      status: 401,
      body: 'SSH needs an API key: Authorization: Bearer <key>\n',
    })
    // A browser session's cookie is not a key.
    assert.equal(
      (await upgrade(at, { cookie: '__Host-mason-master=abc' })).status,
      401,
    )
    assert.equal(
      (await upgrade(at, { authorization: 'Bearer mason_v1_nope.nope' }))
        .status,
      401,
    )
    const refused = await upgrade(at, {
      authorization: `Bearer ${developer.token}`,
    })
    assert.equal(refused.status, 403)
    assert.doesNotMatch(refused.body, /No test machine/)
    for (const target of [id, 'tm-aaaaaaaaaa']) {
      const hidden = await upgrade(`${url}/api/v2/ssh/${target}`, {
        authorization: `Bearer ${other.token}`,
      })
      assert.deepEqual(hidden, {
        status: 404,
        body: `No test machine ${target}\n`,
      })
    }
    assert.equal(
      (
        await upgrade(`${url}/api/v2/ssh/%E0%A4%A`, {
          authorization: `Bearer ${lease.token}`,
        })
      ).status,
      404,
    )
    // Another path is not this handler's: the page server answers it.
    assert.equal(isSshPath('/api/v2/ssh/tm-x'), true)
    assert.equal(isSshPath('/api/v2/ssh/tm-x/more'), false)
  })

  it('carries an SSH session over binary frames, and closes on a text frame', async () => {
    const { r, url } = await rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const pair = sshKeyPair()
    const issued = await r.ca.issue({
      actor: lease.actor,
      machine: id,
      publicKey: pair.public,
      hours: 24,
    })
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
      authHandler: certAuth(id, certKey(pair.private, issued.certificate)),
    })
    await ready
    assert.equal((await run(client, 'echo over-ws')).stdout, 'over-ws\n')
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
    assert.equal(r.records.starts[0]!.transport, 'websocket')
    assert.equal(r.records.starts[0]!.address, '127.0.0.1')

    const text = await upgrade(`${url}/api/v2/ssh/${id}`, {
      authorization: `Bearer ${lease.token}`,
    })
    const closed = new Promise<number>((resolve) =>
      text.ws!.once('close', (code) => resolve(code)),
    )
    text.ws!.send('not binary')
    assert.equal(await closed, 1003)
  })

  it('ends the session when the client’s socket closes without an SSH disconnect, as a client process that exits does', async () => {
    const { r, url } = await rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const pair = sshKeyPair()
    const issued = await r.ca.issue({
      actor: lease.actor,
      machine: id,
      publicKey: pair.public,
      hours: 24,
    })
    const opened = await upgrade(`${url}/api/v2/ssh/${id}`, {
      authorization: `Bearer ${lease.token}`,
    })
    const client = new Client()
    client.on('error', () => undefined)
    await new Promise<void>((resolve, reject) => {
      client.once('ready', () => resolve())
      client.once('error', reject)
      client.connect({
        sock: opened.stream!,
        username: id,
        authHandler: certAuth(id, certKey(pair.private, issued.certificate)),
      })
    })
    assert.equal((await run(client, 'echo bye')).stdout, 'bye\n')
    // The socket goes away under the SSH session: no disconnect message.
    opened.ws!.terminate()
    await r.until(() => r.records.ends.length === 1, 'the session end', 5000)
    assert(r.records.ends[0]!.bytesOut > 0)
  })

  it('pings every interval and drops a client that misses two', async () => {
    const { r, url } = await rig(30)
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    await r.ca.ensure()
    const answering = await upgrade(`${url}/api/v2/ssh/${id}`, {
      authorization: `Bearer ${lease.token}`,
    })
    let pings = 0
    answering.ws!.on('ping', () => pings++)
    await r.until(() => pings >= 3, 'three pings')
    const silent = new WebSocket(`${url}/api/v2/ssh/${id}`, {
      headers: { authorization: `Bearer ${lease.token}` },
      autoPong: false,
    })
    const code = await new Promise<number>((resolve) =>
      silent.once('close', (closeCode) => resolve(closeCode)),
    )
    assert.equal(code, 1006)
    answering.ws!.terminate()
  })
})
