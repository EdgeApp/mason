import { createWebSocketStream, type WebSocket } from 'ws'
import { streamDuplex, type Link, type Stream } from '../link/link.js'
import {
  refuseUpgrade,
  SSH_PATH,
  sshSockets,
  type ForwardedSsh,
  type UpgradeListener,
} from '../master/relay/websocket.js'
import { UNREACHABLE } from './forward.js'
import type { HostRuntime } from './runtime.js'
import { WAITING } from './web.js'

/** SSH connections one link carries at once. */
export const MAX_SSH_STREAMS = 256
/** A bearer header with a key's token (`mason_v1_<id>.<secret>`, or an imported builder token): the only credential the host passes on. */
const BEARER =
  /^Bearer (mason_v1_[a-f0-9]{32}\.[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/
/** The sentence a missing or malformed key is refused with, as the master says it. */
const NEEDS_KEY = 'SSH needs an API key: Authorization: Bearer <key>'
/** The longest close reason a WebSocket carries, in bytes. */
const MAX_REASON = 123

/** SSH streams open on each link. */
const open = new WeakMap<Link, number>()

/**
 * The close code and reason for a stream the master aborted: its refusal
 * (`404 No test machine <id>`) as policy, the link dropping as a restart
 * with the 503's sentence, anything else as an error.
 */
export function closeFor(reason: string): { code: number; reason: string } {
  if (reason === 'Link closed') return { code: 1012, reason: UNREACHABLE }
  const code = /^[1-5]\d\d /.test(reason) ? 1008 : 1011
  let text = reason
  while (Buffer.byteLength(text) > MAX_REASON) text = text.slice(0, -1)
  return { code, reason: text }
}

export interface HostSshOptions {
  /** The host's runtime; without one every upgrade is answered here, none carried. */
  host?: Pick<HostRuntime, 'options' | 'online'>
  pingMs?: number
  maxStreams?: number
}

/**
 * The host's `/api/v2/ssh/:id`: the same upgrade the master answers,
 * carried to it over the host's link as an `ssh.forward` stream with the
 * client's bearer and address, so the master authenticates it and the
 * host sees only ciphertext. Before the upgrade the host answers, with a
 * one-line `text/plain` body, 401 without a key and 503 while the master
 * is unreachable; once upgraded, a refusal from the master closes the
 * socket with its status and sentence. Each direction is paced by the
 * stream's credit and the socket's buffer, and either side closing closes
 * the other.
 *
 * A host with no runtime has no `/live` beside this: it answers every
 * upgrade, 503 on its own path and 404 on any other, so none is left
 * hanging.
 */
export function serveHostSsh(
  server: {
    on(event: 'upgrade', listener: UpgradeListener): unknown
    off(event: 'upgrade', listener: UpgradeListener): unknown
  },
  options: HostSshOptions = {},
): { close(): void } {
  const sockets = sshSockets(options.pingMs)
  const max = options.maxStreams ?? MAX_SSH_STREAMS
  const upgrade: UpgradeListener = (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://node').pathname
    const match = SSH_PATH.exec(pathname)
    const host = options.host
    if (host == null) {
      if (match == null) refuseUpgrade(socket, 404, 'Not found')
      else refuseUpgrade(socket, 503, WAITING)
      return
    }
    if (match == null) return
    let machine: string
    try {
      machine = decodeURIComponent(match[1]!)
    } catch {
      refuseUpgrade(socket, 404, 'Not found')
      return
    }
    const authorization = req.headers.authorization
    if (authorization == null || !BEARER.test(authorization)) {
      refuseUpgrade(socket, 401, NEEDS_KEY)
      return
    }
    const link = host.options.link()
    if (link == null || link.closed || !host.online()) {
      refuseUpgrade(socket, 503, UNREACHABLE)
      return
    }
    if ((open.get(link) ?? 0) >= max) {
      refuseUpgrade(
        socket,
        503,
        'This host carries too many SSH connections; retry later',
      )
      return
    }
    const params: ForwardedSsh = {
      machine,
      authorization,
      address: req.socket.remoteAddress ?? '',
    }
    sockets.upgrade(req, socket, head, (ws) => {
      carry(ws, link, params)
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

/** Pipes one client socket and its `ssh.forward` stream both ways until either closes. */
function carry(ws: WebSocket, link: Link, params: ForwardedSsh): void {
  let stream: Stream
  try {
    stream = link.openStream('ssh.forward', params)
  } catch {
    ws.close(1012, UNREACHABLE)
    return
  }
  open.set(link, (open.get(link) ?? 0) + 1)
  let counted = true
  const uncount = (): void => {
    if (!counted) return
    counted = false
    open.set(link, (open.get(link) ?? 1) - 1)
  }
  const master = streamDuplex(stream)
  const client = createWebSocketStream(ws)
  master.on('error', () => undefined)
  client.on('error', () => undefined)
  client.pipe(master)
  master.pipe(client)
  stream.once('abort', (reason: string) => {
    uncount()
    const close = closeFor(reason)
    ws.close(close.code, close.reason)
  })
  stream.once('end', uncount)
  ws.once('close', () => {
    uncount()
    master.destroy()
  })
}
