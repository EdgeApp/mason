import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { describe, it } from 'mocha'
import { serveHostSsh } from '../../host/sshForward.js'
import { serveVnc } from '../cloud/vnc.js'
import { serveLive } from '../live.js'
import { serveForwardSession } from './forwardSession.js'
import { serveReach } from './outbound.js'
import { requestPath } from './requestPath.js'
import { serveSsh } from './websocket.js'

const UNREADABLE = ['//', 'http://', '//[']

describe('requestPath', () => {
  it('is the path of a target, and none for one that is no address', () => {
    assert.equal(requestPath({ url: '/live?since=1' }), '/live')
    assert.equal(requestPath({}), '/')
    for (const url of UNREADABLE) assert.equal(requestPath({ url }), '', url)
  })

  // Each listener on its own, then /live after it, which answers a path that
  // is nobody's. A listener that throws would end the process.
  const listeners: Record<string, (server: Server) => { close(): void }> = {
    'the SSH relay': (server) => serveSsh(server, {} as never),
    'the VNC relay': (server) => serveVnc(server, {} as never),
    'the forward session': (server) => serveForwardSession(server, {} as never),
    'the outbound reach': (server) => serveReach(server, {} as never),
    'the host’s SSH forward': (server) =>
      serveHostSsh(server, { host: {} } as never),
    '/live alone': () => ({ close: () => undefined }),
  }
  for (const [name, serve] of Object.entries(listeners))
    it(`${name} survives an upgrade whose target is no address, answered 404`, async () => {
      const server = createServer()
      const first = serve(server)
      const live = serveLive(server, () => 401)
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        for (const url of UNREADABLE) {
          const socket = net.connect((server.address() as AddressInfo).port)
          socket.write(
            `GET ${url} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
          )
          try {
            const signal = AbortSignal.timeout(2000)
            const [data] = (await once(socket, 'data', { signal })) as [Buffer]
            assert.match(data.toString(), /^HTTP\/1\.1 404 /, url)
          } finally {
            socket.destroy()
          }
        }
      } finally {
        first.close()
        live.close()
        server.close()
      }
    })
})
