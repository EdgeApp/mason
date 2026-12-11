import express from 'express'
import {
  request,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http'
import { actorPermissions, can, listRefusal } from '../master/permissions.js'
import type { Actor } from '../master/roles.js'
import type { Permission } from '../shared/permissions.js'
import type { EngineStatus } from './engine.js'
import { clientAddress } from '../master/forward.js'
import {
  CLIENT_LABEL_HEADER,
  clientLabel,
  PRINCIPAL_HEADER,
  PRINCIPAL_LIFETIME_S,
  signPrincipal,
} from './principal.js'

/** Where `/api/v2/test-devices/<path>` is served; it maps to the engine's `/v1/<path>`. */
export const TEST_DEVICES_PREFIX = '/api/v2/test-devices'

/** What the proxy needs of a node's engine: `EngineSupervisor` is one. */
export interface TestDevicesEngine {
  /** The node's name, which the engine checks each principal against. */
  readonly name: string
  readonly paths: { readonly front: string }
  status(): EngineStatus
  /** The running engine's principal key; none while it is not running. */
  principalKey(): Buffer | undefined
}

export interface TestDevicesOptions {
  /** The node's engine; none when the node runs no engine. */
  engine: () => TestDevicesEngine | undefined
  /** The role's own authentication, which puts the caller in `res.locals.actor`. */
  authenticate: express.RequestHandler
  /** Milliseconds since the epoch, for the principal's times. */
  now?: () => number
}

/** Headers that belong to one connection, never passed along. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** The client's credentials and Mason's own headers, which stop at the proxy. */
const STRIPPED = new Set([
  'host',
  'authorization',
  'cookie',
  PRINCIPAL_HEADER,
  'x-mason-cli-version',
  'x-mason-csrf',
])

/** What `testDevices.read` allows with `GET` and `HEAD`: listing devices and leases, one of each, and events. */
const READS = [
  /^devices$/,
  /^devices\/[^/]+$/,
  /^devices\/[^/]+\/info$/,
  /^leases$/,
  /^leases\/[^/]+$/,
  /^events$/,
  /^status$/,
  /^hub$/,
]

/** Ending a lease or a reservation: `testDevices.lease`, or `testDevices.manage` for another principal's. */
const END_LEASE = /^leases\/[^/]+$/

/** Preparing a phone again (the Devices tab's Retry, `mason devices prepare`): `testDevices.manage`. */
const PREPARE = /^devices\/[^/]+\/prepare$/

/**
 * Why the actor may not make this request, or none when it may:
 * `testDevices.read` for a read, `testDevices.lease` (or
 * `testDevices.manage`, whose holder rule the engine applies) to end a
 * lease, `testDevices.manage` to prepare a phone again, and
 * `testDevices.lease` for everything else. A key's project and branch
 * scopes play no part.
 */
function refusal(
  actor: Actor,
  method: string,
  target: string,
): string | undefined {
  let needed: Permission
  if (
    (method === 'GET' || method === 'HEAD') &&
    READS.some((path) => path.test(target))
  )
    needed = 'testDevices.read'
  else if (method === 'POST' && PREPARE.test(target))
    needed = 'testDevices.manage'
  else {
    needed = 'testDevices.lease'
    if (
      method === 'DELETE' &&
      END_LEASE.test(target) &&
      can(actor, 'testDevices.manage')
    )
      return undefined
  }
  if (can(actor, needed)) return undefined
  return listRefusal(actor, needed) ?? `This needs the ${needed} permission`
}

/** The actor's `testDevices.*` permissions, in the shared list's order, for the engine. */
const testDevicePerms = (actor: Actor): Permission[] =>
  actorPermissions(actor).filter((name) => name.startsWith('testDevices.'))

/** Kept off the public surface: the engine refuses most of them to a remote caller too. */
const REFUSED = [
  /^shutdown$/,
  /^config(\/|$)/,
  /^hub\/link$/,
  /^viewer(\/|$)/,
  // The cluster is masond's to push, on the admin socket.
  /^hub\/cluster$/,
  // Device Farm is masond's to push, on the admin socket.
  /^cloud(\/|$)/,
  // The audit records are masond's to read, on the admin socket.
  /^audit(\/|$)/,
  // The engine's log limit is masond's to set, on the admin socket.
  /^logs\/limit$/,
]

function notFound(res: express.Response): void {
  res.status(404).json({ error: 'Not found' })
}

/**
 * The engine path a request names, decoded segment by segment as the
 * engine's router decodes it; none for an empty, `.` or `..` segment or an
 * encoded slash, which the engine would read differently from this check.
 */
function enginePath(raw: string): string | undefined {
  const pathname = raw.split('?')[0]!.replace(/^\//, '')
  if (pathname === '') return undefined
  const segments: string[] = []
  for (const segment of pathname.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return undefined
    }
    if (
      decoded === '' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/')
    )
      return undefined
    segments.push(decoded)
  }
  return segments.join('/')
}

/** The headers of a message, without hop-by-hop ones (those its `Connection` names included). */
function endToEnd(
  headers: IncomingHttpHeaders,
  drop: ReadonlySet<string> = new Set(),
): OutgoingHttpHeaders {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  )
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers))
    if (
      value != null &&
      !HOP_BY_HOP.has(name) &&
      !named.has(name) &&
      !drop.has(name)
    )
      out[name] = value
  return out
}

/** The actor's principal subject: `account:<id>` or `key:<id>`, nothing else. */
const subject = (actor: Actor | undefined): string | undefined =>
  actor != null && /^(account|key):[^\s]+$/.test(actor.label)
    ? actor.label
    : undefined

/**
 * `/api/v2/test-devices/<path>`: the node's engine's `/v1/<path>` on its
 * front socket, the query string unchanged, after the role's own
 * authentication and the `testDevices.*` gate (`refusal`). The caller goes
 * to the engine as a signed `X-Mason-Principal` carrying its
 * `testDevices.*` permissions; its credentials and Mason's own headers do
 * not.
 * Bodies stream both ways unbuffered, so events and the screen stream
 * reach the client as the engine writes them, and a client that leaves
 * ends the engine's request.
 */
export function testDevicesRoutes(options: TestDevicesOptions): express.Router {
  const now = options.now ?? Date.now
  const router = express.Router()
  router.use(TEST_DEVICES_PREFIX, options.authenticate, (req, res) => {
    const actor = res.locals.actor as Actor | undefined
    const sub = subject(actor)
    if (actor == null || sub == null) {
      res.status(403).json({ error: 'This caller cannot use test devices' })
      return
    }
    const target = enginePath(req.url)
    if (target == null || REFUSED.some((path) => path.test(target))) {
      notFound(res)
      return
    }
    const refused = refusal(actor, req.method, target)
    if (refused != null) {
      res.status(403).json({ error: refused })
      return
    }
    const engine = options.engine()
    if (engine == null) {
      res.status(503).json({ error: 'This node has no device engine' })
      return
    }
    const { state } = engine.status()
    const key = engine.principalKey()
    if (state === 'missing') {
      res.status(503).json({
        error: 'This node has no device engine: mason-engine was not found',
        engine: { state },
      })
      return
    }
    if (state !== 'running' || key == null) {
      res.status(503).json({
        error: `The device engine is ${state}`,
        engine: { state },
      })
      return
    }
    const iat = Math.floor(now() / 1000)
    const headers = endToEnd(req.headers, STRIPPED)
    // Node reads a header's bytes as Latin-1; a client sends its label as UTF-8.
    const header = req.headers[CLIENT_LABEL_HEADER]
    const raw = Array.isArray(header) ? header[0] : header
    const label = clientLabel(
      raw == null ? undefined : Buffer.from(raw, 'latin1').toString('utf8'),
    )
    const addr = clientAddress(req)
    headers[PRINCIPAL_HEADER] = signPrincipal(key, {
      sub,
      role: actor.role,
      perms: testDevicePerms(actor),
      node: engine.name,
      iat,
      exp: iat + PRINCIPAL_LIFETIME_S,
      ...(addr === '' ? {} : { addr }),
      ...(label == null ? {} : { label }),
    })
    // A body with no length is framed again for the engine: Node chunks a
    // GET or DELETE body only when told to, and would otherwise write its
    // bytes unframed onto the kept-alive connection.
    if (req.headers['transfer-encoding'] != null) {
      delete headers['content-length']
      headers['transfer-encoding'] = 'chunked'
    }
    const upstream = request({
      socketPath: engine.paths.front,
      method: req.method,
      path: '/v1' + req.url,
      headers,
    })
    upstream.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers))
      // Events and stream fragments go out as they come.
      res.flushHeaders()
      answer.pipe(res)
      answer.on('error', () => res.destroy())
    })
    upstream.on('error', () => {
      if (!res.headersSent)
        res.status(502).json({ error: 'The device engine did not answer' })
      else res.destroy()
    })
    // A client that leaves ends the engine's request.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy()
    })
    req.pipe(upstream)
  })
  return router
}
