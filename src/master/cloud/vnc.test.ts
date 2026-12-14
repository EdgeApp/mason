import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, it } from 'mocha'
import { createWebSocketStream, WebSocket } from 'ws'
import type { MasterKey, MasterKeys } from '../keys.js'
import type { Actor } from '../roles.js'
import { PoolMachineMissing, type Pools } from './pools.js'
import { isVncPath, serveVnc } from './vnc.js'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

/** Keys `manager` and `tester`; anything else is unknown. */
const keys: Pick<MasterKeys, 'authenticate' | 'actor'> = {
  authenticate: (token) =>
    token === 'manager' || token === 'tester'
      ? ({ id: token } as unknown as MasterKey)
      : undefined,
  actor: (key): Actor => ({
    role: (key as unknown as { id: 'manager' | 'tester' }).id,
    label: `key:${(key as unknown as { id: string }).id}`,
  }),
}

/** A server whose upgrades go to `serveVnc`, the pools' consoles echoing what they are sent. */
async function rig(): Promise<{ url: string; opened: string[] }> {
  const echo = createTcpServer((socket) => socket.pipe(socket))
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
  const echoPort = (echo.address() as { port: number }).port
  const opened: string[] = []
  const pools: Pick<Pools, 'vnc'> = {
    vnc: async (pool, machine) => {
      if (pool !== 'linux-local')
        throw new PoolMachineMissing(`No pool named ${pool}`)
      if (machine === 'gone')
        throw new Error('mason-x has no VNC server running')
      if (machine !== '3' && machine !== 'mason-x')
        throw new PoolMachineMissing(
          `No machine ${machine} in the linux-local pool`,
        )
      return {
        name: 'mason-x',
        password: 'secret',
        stream: (): Duplex => {
          opened.push(machine)
          return connect({ host: '127.0.0.1', port: echoPort })
        },
      }
    },
  }
  const server: Server = createServer((_req, res) => res.end('page'))
  const vnc = serveVnc(server, { keys, pools })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(async () => {
    vnc.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    echo.close()
  })
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    opened,
  }
}

async function upgrade(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; stream?: Duplex }> {
  const ws = new WebSocket(url, { headers })
  return await new Promise((resolve) => {
    ws.once('open', () =>
      resolve({ status: 101, body: '', stream: createWebSocketStream(ws) }),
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

describe('Screen sharing', function () {
  this.timeout(20_000)

  it('U4.15 names its path', () => {
    assert(isVncPath('/api/v2/vnc/linux-local/3'))
    assert(!isVncPath('/api/v2/vnc/linux-local'))
    assert(!isVncPath('/api/v2/ssh/tm-abc'))
  })

  it('U4.16 needs a manager’s API key and a machine of that pool with a console, then carries bytes both ways', async () => {
    const { url, opened } = await rig()
    const at = `${url}/api/v2/vnc/linux-local/3`
    const none = await upgrade(at, {})
    assert.equal(none.status, 401)
    assert.match(none.body, /Screen sharing needs an API key/)
    // A browser session's cookie is not enough.
    const cookie = await upgrade(at, { cookie: 'mason_session=abc' })
    assert.equal(cookie.status, 401)
    assert.equal(
      (await upgrade(at, { authorization: 'Bearer nobody' })).status,
      401,
    )
    const tester = await upgrade(at, { authorization: 'Bearer tester' })
    assert.equal(tester.status, 403)
    const other = await upgrade(`${url}/api/v2/vnc/linux-local/9`, {
      authorization: 'Bearer manager',
    })
    assert.deepEqual(
      [other.status, other.body.trim()],
      [404, 'No machine 9 in the linux-local pool'],
    )
    assert.equal(
      (
        await upgrade(`${url}/api/v2/vnc/mac-local/3`, {
          authorization: 'Bearer manager',
        })
      ).status,
      404,
    )
    const gone = await upgrade(`${url}/api/v2/vnc/linux-local/gone`, {
      authorization: 'Bearer manager',
    })
    assert.deepEqual(
      [gone.status, gone.body.trim()],
      [409, 'mason-x has no VNC server running'],
    )
    assert.equal(
      (
        await upgrade(`${url}/api/v2/vnc/linux-local/%E0%A4%A`, {
          authorization: 'Bearer manager',
        })
      ).status,
      404,
    )
    assert.deepEqual(opened, [])
    const ok = await upgrade(`${url}/api/v2/vnc/linux-local/mason-x`, {
      authorization: 'Bearer manager',
    })
    assert.equal(ok.status, 101)
    const stream = ok.stream!
    const echoed = new Promise<string>((resolve) =>
      stream.once('data', (chunk: Buffer) => resolve(chunk.toString())),
    )
    stream.write('RFB 003.008\n')
    assert.equal(await echoed, 'RFB 003.008\n')
    assert.deepEqual(opened, ['mason-x'])
    stream.destroy()
  })
})
