import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { describe, it } from 'mocha'
import { closerOf } from './serve.js'

/** A listener whose upgrade handler keeps the socket, as a link does. */
async function upgradedPeer(): Promise<{
  server: Server
  close: () => Promise<void>
  client: Socket
  held: () => Socket
}> {
  const server = createServer((_req, res) => {
    res.end()
  })
  const close = closerOf(server)
  let held: Socket | undefined
  const upgraded = new Promise<void>((resolve) => {
    server.on('upgrade', (_req, socket) => {
      held = socket as Socket
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n',
      )
      resolve()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address != null && typeof address !== 'string')
  const client = connect(address.port, '127.0.0.1')
  client.on('error', () => undefined)
  // Flowing, so the client reads the server's end and closes.
  client.resume()
  client.write(
    'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n',
  )
  await upgraded
  return { server, close, client, held: () => held! }
}

const within = async (promise: Promise<void>, ms: number): Promise<boolean> =>
  await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ])

describe("A node's listener close", () => {
  it('ends an upgraded socket a peer still holds, which closeAllConnections leaves open', async () => {
    // Without it, the close waits for the peer.
    const plain = await upgradedPeer()
    plain.server.closeAllConnections()
    const waiting = new Promise<void>((resolve) => {
      plain.server.close(() => resolve())
    })
    assert.equal(await within(waiting, 300), false)
    plain.held().destroy()
    plain.client.destroy()
    await waiting
    // With it, the close ends the socket and returns at once.
    const peer = await upgradedPeer()
    const ended = new Promise<void>((resolve) =>
      peer.client.once('close', resolve),
    )
    assert.equal(await within(peer.close(), 2000), true)
    await ended
  })
})
