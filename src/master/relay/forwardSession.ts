import {
  request,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http'
import type { Permission } from '../../shared/permissions.js'
import { holderHeaderRefusal } from '../../shared/api/holders.js'
import type { MasterDatabase } from '../database.js'
import type { MasterKeys } from '../keys.js'
import { actorPermissions, allow } from '../permissions.js'
import { Forbidden, type Actor } from '../roles.js'
import {
  callerOf,
  holderOf,
  principalFor,
  subject,
  testDevicePerms,
  TEST_DEVICES_PREFIX,
  FORWARD_SESSION_TARGET,
  type TestDevicesEngine,
} from '../../node/testDevices.js'
import { PRINCIPAL_HEADER } from '../../node/principal.js'
import { requestPath } from './requestPath.js'
import { bearer, refuseUpgrade, type UpgradeListener } from './websocket.js'

/** The forward broker's session: `/api/v2/test-devices/forwards/session`. */
export const FORWARD_SESSION_PATH = `${TEST_DEVICES_PREFIX}/${FORWARD_SESSION_TARGET}`

/** The engine's end of the session, on its front socket. */
export const ENGINE_SESSION_PATH = '/v1/forwards/session'

/** Whether an upgrade path is the forward session's. */
export const isForwardSessionPath = (pathname: string): boolean =>
  pathname === FORWARD_SESSION_PATH

/** The sentence that refuses a session without an API key. */
const NEEDS_KEY =
  'A forward session needs an API key: Authorization: Bearer <key>'

/** The sentence for an engine that gave no whole answer, or none in time. */
const NO_ANSWER = 'The device engine did not answer'

/** How long the engine may take to answer the upgrade. */
const ANSWER_MS = 15_000

/** How often an open session's key is checked, which is what finds an expired one. */
const CHECK_MS = 25_000

/** The most a client may send before its upgrade is answered. */
const MAX_EARLY = 64 * 1024

/** The client headers the engine's WebSocket handshake reads. */
const HANDSHAKE = [
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
]

export interface ForwardSessionOptions {
  keys: Pick<MasterKeys, 'authenticate' | 'actor' | 'current'>
  /** The master's engine; none when it runs none. */
  engine: () => TestDevicesEngine | undefined
  /** The master's change feed: a changed key or account is checked at once. */
  changes?: MasterDatabase['listeners']
  /** How long the engine may take to answer; tests shorten it. */
  answerMs?: number
  /** How often each open session's key is checked; tests shorten it. */
  checkMs?: number
  /** Milliseconds since the epoch, for the principal's times. */
  now?: () => number
}

/** The upgrade's answer from the engine, as raw HTTP: status line and headers. */
function rawHead(answer: IncomingMessage): string {
  const lines = [
    `HTTP/1.1 ${answer.statusCode ?? 502} ${answer.statusMessage ?? ''}`,
  ]
  for (let i = 0; i + 1 < answer.rawHeaders.length; i += 2)
    lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`)
  return lines.join('\r\n') + '\r\n\r\n'
}

/** The handshake headers of the client's upgrade. */
function handshake(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of HANDSHAKE) {
    const value = headers[name]
    if (typeof value === 'string') out[name] = value
  }
  return out
}

/** A session under way: who opened it, with which permissions, and its end. */
interface OpenSession {
  actor: Actor
  perms: readonly Permission[]
  end(): void
}

/**
 * The master's `/api/v2/test-devices/forwards/session` upgrade: a forward
 * broker's one WebSocket, which carries every forward of its leases. An
 * API key (a browser session's cookie is not enough) holding
 * `testDevices.lease`; then the upgrade goes to the engine's
 * `/v1/forwards/session` on its front socket with the caller signed as
 * `X-Mason-Principal`, and from the engine's answer on, the two sockets
 * are piped byte for byte: the WebSocket's framing and the multiplexing
 * over it are the engine's, never parsed here. The engine keeps the caller
 * it was given for the session's whole life, so the session ends once the
 * key is revoked, expires or loses a permission it was opened with (its
 * own, or its owner's role), as an SSH relay session does. It ends too once
 * the key gains a test-device permission, which the engine would not see: the
 * broker reconnects with it. The broker pins this
 * listener's certificate by its SPKI, as the CLI does. Other paths are
 * left to the server's other upgrade handlers.
 */
export function serveForwardSession(
  server: {
    on(event: 'upgrade', listener: UpgradeListener): unknown
    off(event: 'upgrade', listener: UpgradeListener): unknown
  },
  options: ForwardSessionOptions,
): { close(): void } {
  const now = options.now ?? Date.now
  const open = new Set<OpenSession>()
  /**
   * Ends a session whose key no longer allows what it was opened with, or
   * allows more test-device work: the broker opens the next at once.
   */
  const check = (session: OpenSession): void => {
    const actor = options.keys.current(session.actor)
    const perms = actor == null ? [] : actorPermissions(actor)
    const gained =
      actor != null &&
      testDevicePerms(actor).some((name) => !session.perms.includes(name))
    if (gained || !session.perms.every((name) => perms.includes(name)))
      session.end()
  }
  const checkAll = (): void => {
    for (const session of [...open]) check(session)
  }
  const changed = (entity: string): void => {
    if (entity === 'key' || entity === 'account') checkAll()
  }
  options.changes?.add(changed)
  const checks = setInterval(checkAll, options.checkMs ?? CHECK_MS)
  checks.unref()
  const pending = new Set<ClientRequest>()
  const upgrade: UpgradeListener = (req, socket, head) => {
    if (!isForwardSessionPath(requestPath(req))) return
    const token = bearer(req.headers.authorization)
    const key = token == null ? undefined : options.keys.authenticate(token)
    if (key == null) {
      refuseUpgrade(socket, 401, NEEDS_KEY)
      return
    }
    let actor: Actor
    try {
      actor = options.keys.actor(key)
      allow(actor, 'testDevices.lease')
    } catch (error) {
      if (!(error instanceof Forbidden)) throw error
      refuseUpgrade(socket, 403, error.message)
      return
    }
    const sub = subject(actor)
    const engine = options.engine()
    const engineKey = engine?.principalKey()
    if (sub == null) {
      refuseUpgrade(socket, 403, 'This caller cannot use test devices')
      return
    }
    if (
      engine == null ||
      engineKey == null ||
      engine.status().state !== 'running'
    ) {
      refuseUpgrade(socket, 503, 'The device engine is not running')
      return
    }
    const holder = holderOf(req)
    if (holder.malformed) {
      refuseUpgrade(socket, 400, holderHeaderRefusal.error)
      return
    }
    const caller = callerOf(
      req,
      (req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''),
      actor,
      sub,
      holder.id,
    )
    const upstream = request({
      socketPath: engine.paths.front,
      method: 'GET',
      path: ENGINE_SESSION_PATH,
      headers: {
        ...handshake(req.headers),
        host: 'mason-engine',
        [PRINCIPAL_HEADER]: principalFor(engineKey, engine, caller, now),
      },
    })
    // Until it is answered the upgrade ends with the client, at the
    // deadline, or with close(). The socket is read meanwhile: an unread
    // socket never reports that its client has gone.
    const early: Buffer[] = []
    let earlySize = 0
    const keep = (chunk: Buffer): void => {
      early.push(chunk)
      earlySize += chunk.length
      if (earlySize > MAX_EARLY) giveUp()
    }
    const giveUp = (): void => {
      upstream.destroy()
    }
    const timer = setTimeout(giveUp, options.answerMs ?? ANSWER_MS)
    timer.unref()
    let answered = false
    /** Ends the wait; false when it had ended. */
    const answer = (): boolean => {
      if (answered) return false
      answered = true
      clearTimeout(timer)
      pending.delete(upstream)
      socket.off('data', keep)
      socket.off('end', giveUp)
      socket.off('close', giveUp)
      return true
    }
    const refuse = (status: number, message: string): void => {
      if (!answer()) return
      // What the client still sends is discarded, so its end is seen.
      socket.resume()
      refuseUpgrade(socket, status, message)
    }
    pending.add(upstream)
    socket.on('error', giveUp)
    socket.on('data', keep)
    socket.on('end', giveUp)
    socket.on('close', giveUp)
    upstream.on('upgrade', (reply, engineSocket, engineHead) => {
      if (!answer()) {
        engineSocket.destroy()
        return
      }
      const end = (): void => {
        open.delete(session)
        socket.destroy()
        engineSocket.destroy()
      }
      const session: OpenSession = { actor, perms: caller.perms, end }
      open.add(session)
      socket.on('close', end)
      engineSocket.on('close', end)
      engineSocket.on('error', end)
      socket.write(rawHead(reply))
      if (engineHead.length > 0) socket.write(engineHead)
      for (const chunk of [head, ...early])
        if (chunk.length > 0) engineSocket.write(chunk)
      socket.pipe(engineSocket)
      engineSocket.pipe(socket)
      // The key may have changed while the engine answered.
      check(session)
    })
    upstream.on('response', (reply) => {
      // The engine refused the upgrade: its status and sentence go back.
      let body = ''
      reply.setEncoding('utf8')
      reply.on('data', (chunk: string) => (body += chunk))
      reply.on('error', () => undefined)
      reply.on('close', () => refuse(502, NO_ANSWER))
      reply.on('end', () => {
        let message = body.trim()
        try {
          const parsed = JSON.parse(body) as {
            error?: { message?: string } | string
          }
          const error = parsed.error
          message =
            typeof error === 'string' ? error : (error?.message ?? message)
        } catch {
          // Not JSON: the text as it is.
        }
        refuse(reply.statusCode ?? 502, message)
      })
    })
    upstream.on('error', () => refuse(502, NO_ANSWER))
    upstream.end()
  }
  server.on('upgrade', upgrade)
  return {
    close: (): void => {
      server.off('upgrade', upgrade)
      for (const upstream of pending) upstream.destroy()
      options.changes?.delete(changed)
      clearInterval(checks)
      for (const session of [...open]) session.end()
    },
  }
}
