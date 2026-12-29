import { STATUS_CODES, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { createWebSocketStream, WebSocketServer, type WebSocket } from 'ws'
import { streamDuplex, type Stream } from '../../link/link.js'
import type { MasterKeys } from '../keys.js'
import type { TestMachines } from '../machines/machines.js'
import { allow } from '../permissions.js'
import { Forbidden, type Actor } from '../roles.js'
import type { SshRelay } from './relay.js'
import { requestPath } from './requestPath.js'

/** The SSH WebSocket's path: `/api/v2/ssh/<machine id>`. */
export const SSH_PATH = /^\/api\/v2\/ssh\/([^/]+)$/

/** How often the socket pings; a client that misses two is closed. */
const PING_MS = 25_000

/** Whether an upgrade path is the SSH WebSocket's. */
export const isSshPath = (pathname: string): boolean => SSH_PATH.test(pathname)

/** Refuses an upgrade with a status and a one-line text body, then closes the socket. */
export function refuseUpgrade(
  socket: Duplex,
  status: number,
  message: string,
): void {
  socket.on('error', () => undefined)
  const body = `${message.replace(/[\r\n]+/g, ' ')}\n`
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  )
}

/** The token of an `Authorization: Bearer` header. */
export const bearer = (header: string | undefined): string | undefined =>
  header == null ? undefined : /^Bearer (\S+)$/.exec(header)?.[1]

/** Who an SSH upgrade is from, or the status and sentence that refuse it. */
export function sshCaller(
  keys: Pick<MasterKeys, 'authenticate' | 'actor'>,
  machines: Pick<TestMachines, 'access'>,
  authorization: string | undefined,
  machine: string,
): { actor: Actor } | { status: number; message: string } {
  // SSH is for keys: a browser session's cookie is not enough.
  const token = bearer(authorization)
  const key = token == null ? undefined : keys.authenticate(token)
  if (key == null)
    return {
      status: 401,
      message: 'SSH needs an API key: Authorization: Bearer <key>',
    }
  let actor: Actor
  try {
    actor = keys.actor(key)
    allow(actor, 'testMachines.lease')
  } catch (error) {
    if (!(error instanceof Forbidden)) throw error
    return { status: 403, message: error.message }
  }
  try {
    machines.access(actor, machine)
  } catch {
    return { status: 404, message: `No test machine ${machine}` }
  }
  return { actor }
}

export interface SshWebSocketOptions {
  keys: Pick<MasterKeys, 'authenticate' | 'actor'>
  machines: Pick<TestMachines, 'access'>
  relay: Pick<SshRelay, 'accept'>
  pingMs?: number
}

/**
 * The SSH WebSockets one listener holds: binary frames only (a text frame
 * closes the socket with 1003), a ping every interval, and a socket that
 * missed two pings dropped. The master's and the host's upgrades share it.
 */
export function sshSockets(pingMs = PING_MS): {
  upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    carry: (ws: WebSocket) => void,
  ): void
  close(): void
} {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const sockets = new Map<WebSocket, { missed: number }>()
  const timer = setInterval(() => {
    for (const [ws, entry] of sockets) {
      if (entry.missed >= 2) ws.terminate()
      else {
        entry.missed++
        ws.ping()
      }
    }
  }, pingMs)
  timer.unref()
  return {
    upgrade: (req, socket, head, carry): void => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const entry = { missed: 0 }
        sockets.set(ws, entry)
        ws.on('pong', () => {
          entry.missed = 0
        })
        ws.on('message', (_data, binary) => {
          if (!binary) ws.close(1003)
        })
        ws.on('close', () => sockets.delete(ws))
        ws.on('error', () => undefined)
        carry(ws)
      })
    },
    close: (): void => {
      clearInterval(timer)
      for (const ws of sockets.keys()) ws.terminate()
      wss.close()
    },
  }
}

/**
 * The master's `/api/v2/ssh/:id` upgrade: a key holding
 * `testMachines.lease` with access to the machine (403, then 404, before
 * the upgrade), then binary frames carrying the client's SSH stream into
 * the relay. Other paths are left to the server's other upgrade handlers.
 */
export function serveSsh(
  server: {
    on(event: 'upgrade', listener: UpgradeListener): unknown
    off(event: 'upgrade', listener: UpgradeListener): unknown
  },
  options: SshWebSocketOptions,
): { close(): void } {
  const sockets = sshSockets(options.pingMs)
  const upgrade: UpgradeListener = (req, socket, head) => {
    const pathname = requestPath(req)
    const match = SSH_PATH.exec(pathname)
    if (match == null) return
    let machine: string
    try {
      machine = decodeURIComponent(match[1]!)
    } catch {
      refuseUpgrade(socket, 404, 'No test machine has that name')
      return
    }
    const caller = sshCaller(
      options.keys,
      options.machines,
      req.headers.authorization,
      machine,
    )
    if ('status' in caller) {
      refuseUpgrade(socket, caller.status, caller.message)
      return
    }
    sockets.upgrade(req, socket, head, (ws) => {
      const stream = createWebSocketStream(ws)
      // The stream only ends its reading side when the socket closes, so
      // the relay would never see the client go: close it with the socket.
      ws.once('close', () => stream.destroy())
      options.relay.accept(stream, {
        transport: 'websocket',
        address: req.socket.remoteAddress ?? '',
        machine,
      })
    })
  }
  server.on('upgrade', upgrade)
  return {
    close: (): void => {
      server.off('upgrade', upgrade)
      sockets.close()
    },
  }
}

/** What a host's `ssh.forward` stream names: the machine, the client's bearer and its address. */
export interface ForwardedSsh {
  machine: string
  authorization: string
  address: string
}

/**
 * A host's `ssh.forward` stream: the SSH WebSocket a client opened on the
 * host, carried over the host's link. The master checks the bearer and the
 * machine as its own upgrade does, and aborts the stream with the status
 * and sentence it would have answered (`404 No test machine <id>`), which
 * the host closes the client's socket with. Otherwise the stream goes to
 * the relay as the `host` transport; the host saw only ciphertext.
 */
export function acceptForwardedSsh(
  options: Omit<SshWebSocketOptions, 'pingMs'>,
  params: unknown,
  stream: Stream,
): void {
  const { machine, authorization, address } = (params ?? {}) as Partial<
    Record<keyof ForwardedSsh, unknown>
  >
  if (typeof machine !== 'string' || machine === '') {
    stream.abort('404 No test machine has that name')
    return
  }
  const caller = sshCaller(
    options.keys,
    options.machines,
    typeof authorization === 'string' ? authorization : undefined,
    machine,
  )
  if ('status' in caller) {
    stream.abort(`${caller.status} ${caller.message}`)
    return
  }
  options.relay.accept(streamDuplex(stream), {
    transport: 'host',
    address: typeof address === 'string' ? address.slice(0, 100) : '',
    machine,
  })
}

export type UpgradeListener = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void
