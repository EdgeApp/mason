import express from 'express'
import {
  request,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http'
import { actorPermissions, can, listRefusal } from '../master/permissions.js'
import type { Actor } from '../master/roles.js'
import type { Permission } from '../shared/permissions.js'
import {
  HOLDER_HEADER,
  holderEndedMessage,
  holderHeaderRefusal,
  isHolderId,
} from '../shared/api/holders.js'
import {
  BROWSER_SET_FEATURES,
  BROWSER_SETS,
  type BrowserSet,
  type LeaseWait,
} from '../shared/api/testDevices.js'
import { CLI_VERSION_HEADER, cliVersionOf } from '../shared/cliVersion.js'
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

/** The forward session's path under the prefix, an upgrade the proxy refuses. */
export const FORWARD_SESSION_TARGET = 'forwards/session'

/** What the proxy needs of a node's engine: `EngineSupervisor` is one. */
export interface TestDevicesEngine {
  /** The node's name, which the engine checks each principal against. */
  readonly name: string
  readonly paths: { readonly front: string }
  status(): EngineStatus
  /** The running engine's principal key; none while it is not running. */
  principalKey(): Buffer | undefined
}

/**
 * One forwarded request's answer, buffered: the engine's, or the proxy's
 * own 503 while the engine is not running.
 */
export interface TryAnswer {
  status: number
  headers: OutgoingHttpHeaders
  body: Buffer
}

/**
 * Forwards a lease body once under a request id, signing a fresh
 * principal; undefined when the forward could not connect or was cut off.
 */
export type LeaseForward = (
  body: Buffer,
  requestId: string,
  /** The caller as it stands now, for a try made while the lease waits. */
  actor?: Actor,
) => Promise<TryAnswer | undefined>

/** A browser lease the hook answers (`POST leases` with a browser selector). */
export interface LeaseRequest {
  actor: Actor
  /** The least capable set whose features cover the selector's. */
  set: BrowserSet
  /** The client's `X-Maestro-Request-Id`, if it sent one. */
  requestId?: string
  /** The body, `select.waitSec` removed. */
  body: Record<string, unknown>
  /** The bytes each try forwards: the body as sent when it had no `waitSec`. */
  bytes: Buffer
  /** `select.waitSec`, checked; undefined when the client gave none. */
  waitSec?: number
  /** One try on the node's engine, as this request's caller. */
  forward: LeaseForward
  res: ServerResponse
}

/** The master's browser lease waits (`BrowserPools.hook()`). */
export interface LeaseHook {
  /** Answers a browser lease: at once, or once it is granted or gives up. */
  lease(request: LeaseRequest): Promise<void>
  /** The actor's own live wait under a request id; undefined when there is none. */
  wait(actor: Actor, requestId: string): LeaseWait | undefined
}

export interface TestDevicesOptions {
  /** The node's engine; none when the node runs no engine. */
  engine: () => TestDevicesEngine | undefined
  /** The role's own authentication, which puts the caller in `res.locals.actor`. */
  authenticate: express.RequestHandler
  /** Milliseconds since the epoch, for the principal's times. */
  now?: () => number
  /**
   * The master's browser lease waits: `POST leases` is buffered, its
   * `select.waitSec` checked and stripped, and a browser selector goes to
   * the hook; `GET leases/waits/<request id>` reads a wait. The host's and
   * the worker's proxies pass none and stream every request.
   */
  leases?: LeaseHook
  /**
   * Whether the caller's holder session has ended: a lease asked for under
   * one is 410 `HOLDER_ENDED`. The master's, which holds the sessions. The
   * host's and the worker's proxies pass none: a node's engine refuses the
   * sessions its master told it of.
   */
  holderEnded?: (actor: Actor, holderId: string) => boolean
}

/** The longest lease body the hook buffers; a longer one streams through. */
export const LEASE_BODY_LIMIT = 1024 * 1024

/** The longest `select.waitSec`. */
export const MAX_WAIT_SEC = 1800

/** How long one buffered forward (a browser lease's try) may sit idle before it counts as cut off. */
export const forwardTimeout = { ms: 120_000 }

/** Selector fields that name something other than a browser of a set. */
const NOT_BROWSER = [
  'name',
  'osVersion',
  'osVersionMin',
  'osVersionMax',
  'hub',
  'location',
  'provider',
  'boot',
]

/** Whether a selector field is set, as the engine reads it: `false` and `''` are absent. */
const isSet = (value: unknown): boolean =>
  value != null && value !== false && value !== ''

/**
 * The browser set a selector asks for, or none when it is no browser
 * selector: `features` non-empty or `platform: web` (and no other
 * platform), `kind` absent or `browser`, and nothing that names a device,
 * a hub, a location, a provider or a boot. A field counts only when it is
 * set, as the engine reads it (`false` and `''` are absent). The set is
 * the least capable one whose features cover every feature asked; none
 * covers an unknown feature.
 */
export function browserSelectorSet(select: unknown): BrowserSet | undefined {
  if (select == null || typeof select !== 'object' || Array.isArray(select))
    return undefined
  const fields = select as Record<string, unknown>
  const features = fields.features
  const asked =
    Array.isArray(features) && features.length > 0 ? features : undefined
  if (asked == null && fields.platform !== 'web') return undefined
  if (isSet(fields.platform) && fields.platform !== 'web') return undefined
  if (isSet(fields.kind) && fields.kind !== 'browser') return undefined
  if (NOT_BROWSER.some((name) => isSet(fields[name]))) return undefined
  if (asked != null && !asked.every((feature) => typeof feature === 'string'))
    return undefined
  return BROWSER_SETS.find((set) =>
    (asked ?? []).every((feature) =>
      (BROWSER_SET_FEATURES[set] as string[]).includes(feature as string),
    ),
  )
}

/** An engine-style failure answer: the envelope and its `X-Maestro-Error-Code`. */
export function failure(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): TryAnswer {
  return {
    status,
    headers: {
      'content-type': 'application/json',
      'x-maestro-error-code': code,
    },
    body: Buffer.from(
      JSON.stringify({
        ok: false,
        error: { code, message, ...(details == null ? {} : { details }) },
      }),
    ),
  }
}

/** A lease asked for under a holder session that has ended, as the engine refuses one. */
const holderEndedRefusal = (holderId: string): TryAnswer =>
  failure(410, 'HOLDER_ENDED', holderEndedMessage(holderId), { holderId })

/** Writes a buffered answer, with extra headers; nothing once the response is gone. */
export function sendAnswer(
  res: ServerResponse,
  answer: TryAnswer,
  extra: OutgoingHttpHeaders = {},
): void {
  if (res.headersSent || res.destroyed) return
  res.writeHead(answer.status, { ...answer.headers, ...extra })
  res.end(answer.body)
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

/**
 * The client's credentials and Mason's own headers, which stop at the
 * proxy. The CLI's version goes on once it has been read (`engineHeaders`).
 */
const STRIPPED = new Set([
  'host',
  'authorization',
  'cookie',
  PRINCIPAL_HEADER,
  HOLDER_HEADER.toLowerCase(),
  CLI_VERSION_HEADER.toLowerCase(),
  'x-mason-csrf',
])

/** What `testDevices.read` allows with `GET` and `HEAD`: listing devices and leases, one of each, a phone's last restart, and events. */
const READS = [
  /^devices$/,
  /^devices\/[^/]+$/,
  /^devices\/[^/]+\/info$/,
  /^devices\/[^/]+\/restart$/,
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

/** Restarting a phone: `testDevices.lease` for its lease's holder, or `testDevices.manage` while nobody holds it. */
const RESTART = /^devices\/[^/]+\/restart$/

/**
 * Why the actor may not make this request, or none when it may:
 * `testDevices.read` for a read, `testDevices.lease` (or
 * `testDevices.manage`, whose holder rule the engine applies) to end a
 * lease or restart a phone, `testDevices.manage` to prepare a phone again, and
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
      ((method === 'DELETE' && END_LEASE.test(target)) ||
        (method === 'POST' && RESTART.test(target))) &&
      can(actor, 'testDevices.manage')
    )
      return undefined
  }
  if (can(actor, needed)) return undefined
  return listRefusal(actor, needed) ?? `This needs the ${needed} permission`
}

/** The actor's `testDevices.*` permissions, in the shared list's order, for the engine. */
export const testDevicePerms = (actor: Actor): Permission[] =>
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
  // The holder sessions that ended are masond's to name, on the admin socket.
  /^holders(\/|$)/,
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

/**
 * The headers of a client's request that go to the engine. The CLI's
 * version is among them when it reads as one, so the node that lacks a
 * call can name it.
 */
function engineHeaders(req: express.Request): OutgoingHttpHeaders {
  const cli = cliVersionOf(req)
  return {
    ...endToEnd(req.headers, STRIPPED),
    ...(cli == null ? {} : { [CLI_VERSION_HEADER.toLowerCase()]: cli }),
  }
}

/** The actor's principal subject: `account:<id>` or `key:<id>`, nothing else. */
export const subject = (actor: Actor | undefined): string | undefined =>
  actor != null && /^(account|key):[^\s]+$/.test(actor.label)
    ? actor.label
    : undefined

/** Who a request goes to the engine as: the principal's fields but its times. */
export interface Caller {
  sub: string
  role: Actor['role']
  perms: Permission[]
  addr?: string
  label?: string
  /** The holder session named in `X-Mason-Holder`. */
  holderId?: string
}

/**
 * The holder session a request names in `X-Mason-Holder`, or none; a value
 * that is no holder id is `malformed`, never ignored, so a broken
 * `MASON_HOLDER` cannot take leases its key's other holders can use.
 */
export function holderOf(req: { headers: IncomingHttpHeaders }): {
  id?: string
  malformed: boolean
} {
  const header = req.headers[HOLDER_HEADER.toLowerCase()]
  if (header == null) return { malformed: false }
  const id = String(header)
  return isHolderId(id) ? { id, malformed: false } : { malformed: true }
}

/** The caller of a request sent from `addr`, for each principal signed for it. */
export function callerOf(
  req: { headers: IncomingHttpHeaders },
  addr: string,
  actor: Actor,
  sub: string,
  holderId: string | undefined,
): Caller {
  // Node reads a header's bytes as Latin-1; a client sends its label as UTF-8.
  const header = req.headers[CLIENT_LABEL_HEADER]
  const raw = Array.isArray(header) ? header[0] : header
  const label = clientLabel(
    raw == null ? undefined : Buffer.from(raw, 'latin1').toString('utf8'),
  )
  return {
    sub,
    role: actor.role,
    perms: testDevicePerms(actor),
    ...(addr === '' ? {} : { addr }),
    ...(label == null ? {} : { label }),
    ...(holderId == null ? {} : { holderId }),
  }
}

/** A fresh `X-Mason-Principal` for one request to the engine. */
export function principalFor(
  key: Buffer,
  engine: TestDevicesEngine,
  caller: Caller,
  now: () => number,
): string {
  const iat = Math.floor(now() / 1000)
  return signPrincipal(key, {
    sub: caller.sub,
    role: caller.role,
    perms: caller.perms,
    node: engine.name,
    iat,
    exp: iat + PRINCIPAL_LIFETIME_S,
    ...(caller.addr == null ? {} : { addr: caller.addr }),
    ...(caller.label == null ? {} : { label: caller.label }),
    ...(caller.holderId == null ? {} : { hid: caller.holderId }),
  })
}

/** Why the engine cannot take a request now (none, missing, not running), as the proxy answers it. */
function engineRefusal(
  engine: TestDevicesEngine | undefined,
): { status: number; body: Record<string, unknown> } | undefined {
  if (engine == null)
    return { status: 503, body: { error: 'This node has no device engine' } }
  const { state } = engine.status()
  if (state === 'missing')
    return {
      status: 503,
      body: {
        error: 'This node has no device engine: mason-engine was not found',
        engine: { state },
      },
    }
  if (state !== 'running' || engine.principalKey() == null)
    return {
      status: 503,
      body: { error: `The device engine is ${state}`, engine: { state } },
    }
  return undefined
}

/**
 * Forwards one buffered request to the engine's front socket as the
 * caller, under a freshly signed principal, and buffers its answer. While
 * the engine is not running the answer is the proxy's own 503. Undefined
 * when the forward could not connect, was cut off, sat idle longer than
 * `timeoutMs` (the forward timeout by default; 0 is no limit) or was
 * aborted through `signal` (which ends the engine's request).
 */
export async function forwardOnce(
  engine: TestDevicesEngine | undefined,
  caller: Caller,
  headers: OutgoingHttpHeaders,
  body: Buffer,
  options: {
    path: string
    now: () => number
    timeoutMs?: number
    signal?: AbortSignal
  },
): Promise<TryAnswer | undefined> {
  const refused = engineRefusal(engine)
  const key = engine?.principalKey()
  if (refused != null || engine == null || key == null)
    return {
      status: refused?.status ?? 503,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: Buffer.from(JSON.stringify(refused?.body ?? {})),
    }
  const out: OutgoingHttpHeaders = { ...headers }
  delete out['transfer-encoding']
  out['content-length'] = String(body.length)
  out[PRINCIPAL_HEADER] = principalFor(key, engine, caller, options.now)
  const { signal } = options
  if (signal?.aborted === true) return undefined
  return await new Promise((settle) => {
    const left = (): void => {
      upstream.destroy(new Error('the client left'))
    }
    const resolve = (answer: TryAnswer | undefined): void => {
      signal?.removeEventListener('abort', left)
      settle(answer)
    }
    const upstream = request({
      socketPath: engine.paths.front,
      method: 'POST',
      path: options.path,
      headers: out,
      timeout: options.timeoutMs ?? forwardTimeout.ms,
    })
    upstream.on('response', (answer) => {
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => chunks.push(chunk))
      answer.on('end', () => {
        // A connection cut before the whole body came is no answer.
        if (!answer.complete) return resolve(undefined)
        resolve({
          status: answer.statusCode ?? 502,
          headers: endToEnd(answer.headers),
          body: Buffer.concat(chunks),
        })
      })
      answer.on('error', () => resolve(undefined))
      answer.on('aborted', () => resolve(undefined))
    })
    upstream.on('timeout', () => upstream.destroy(new Error('timed out')))
    upstream.on('error', () => resolve(undefined))
    signal?.addEventListener('abort', left, { once: true })
    upstream.end(body)
  })
}

/**
 * Streams a request to the engine's front socket and its answer back,
 * unbuffered, under a signed principal, with no time limit; `prefix` is
 * body already read, and `body` the whole body, already read (the
 * request is not piped then).
 */
function stream(
  req: express.Request,
  res: express.Response,
  to: {
    engine: TestDevicesEngine
    key: Buffer
    caller: Caller
    now: () => number
    prefix?: Buffer[]
    body?: Buffer
  },
): void {
  const headers = engineHeaders(req)
  headers[PRINCIPAL_HEADER] = principalFor(to.key, to.engine, to.caller, to.now)
  // A body with no length is framed again for the engine: Node chunks a
  // GET or DELETE body only when told to, and would otherwise write its
  // bytes unframed onto the kept-alive connection.
  if (to.body != null) {
    delete headers['transfer-encoding']
    headers['content-length'] = String(to.body.length)
  } else if (req.headers['transfer-encoding'] != null) {
    delete headers['content-length']
    headers['transfer-encoding'] = 'chunked'
  }
  const upstream = request({
    socketPath: to.engine.paths.front,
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
  if (to.body != null) {
    upstream.end(to.body)
    return
  }
  for (const chunk of to.prefix ?? []) upstream.write(chunk)
  req.pipe(upstream)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)

/**
 * A buffered `POST leases` on the master: `select.waitSec` is checked and
 * removed, a browser selector goes to the hook, and anything else (a body
 * that is not JSON, has no selector, or names a device) is streamed to the
 * engine once, as any other request is (no time limit, and a client that
 * leaves ends it), byte for byte unless `waitSec` was removed.
 */
async function leaseBody(
  req: express.Request,
  res: express.Response,
  context: {
    actor: Actor
    caller: Caller
    hook: LeaseHook
    bytes: Buffer
    engine: () => TestDevicesEngine | undefined
    now: () => number
    /** The refusal of the caller's holder session, once it has ended. */
    ended: () => TryAnswer | undefined
  },
): Promise<void> {
  const path = '/v1' + req.url
  const headers = engineHeaders(req)
  // The first try is the client's own request: as a streamed one, it has
  // no time limit (an `attach` lease can take minutes), and a client that
  // leaves during it ends the engine's request. A waiter's later tries
  // run on whoever is listening, under the forward timeout, and keep a
  // grant for a retry under the id.
  const client = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) client.abort()
  })
  let first = true
  const once = async (
    body: Buffer,
    sent: OutgoingHttpHeaders,
    actor?: Actor,
  ): Promise<TryAnswer | undefined> => {
    const signal = first ? client.signal : undefined
    first = false
    // A session can end while its lease waits.
    const ended = context.ended()
    if (ended != null) return ended
    return await forwardOnce(
      context.engine(),
      actor == null
        ? context.caller
        : {
            ...context.caller,
            role: actor.role,
            perms: testDevicePerms(actor),
          },
      sent,
      body,
      {
        path,
        now: context.now,
        ...(signal == null ? {} : { signal, timeoutMs: 0 }),
      },
    )
  }
  const forwardAsIs = (body: Buffer): void => {
    // The client left while its body was read: nothing goes to the engine.
    if (res.socket?.destroyed === true) return
    const engine = context.engine()
    const refused = engineRefusal(engine)
    const key = engine?.principalKey()
    if (refused != null || engine == null || key == null) {
      res.status(refused?.status ?? 503).json(refused?.body)
      return
    }
    stream(req, res, {
      engine,
      key,
      caller: context.caller,
      now: context.now,
      body,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(context.bytes.toString('utf8'))
  } catch {
    parsed = undefined
  }
  if (!isRecord(parsed) || !isRecord(parsed.select)) {
    forwardAsIs(context.bytes)
    return
  }
  let body = parsed
  let bytes = context.bytes
  let waitSec: number | undefined
  if ('waitSec' in parsed.select) {
    const value = parsed.select.waitSec
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_WAIT_SEC
    ) {
      sendAnswer(res, failure(400, 'USAGE', WAIT_SEC_USAGE))
      return
    }
    waitSec = value
    const select = { ...parsed.select }
    delete select.waitSec
    body = { ...parsed, select }
    bytes = Buffer.from(JSON.stringify(body))
  }
  const set = body.device == null ? browserSelectorSet(body.select) : undefined
  if (set == null) {
    forwardAsIs(bytes)
    return
  }
  const header = req.headers['x-maestro-request-id']
  const sent = Array.isArray(header) ? header[0] : header
  delete headers['x-maestro-request-id']
  await context.hook.lease({
    actor: context.actor,
    set,
    ...(sent == null || sent === '' ? {} : { requestId: sent }),
    body,
    bytes,
    ...(waitSec == null ? {} : { waitSec }),
    forward: async (tried, requestId, actor) =>
      await once(
        tried,
        { ...headers, 'x-maestro-request-id': requestId },
        actor,
      ),
    res,
  })
}

/** `select.waitSec` must be a whole number of seconds from 0 to 1800. */
const WAIT_SEC_USAGE = `select.waitSec is a whole number of seconds from 0 to ${MAX_WAIT_SEC}`

/** `GET leases/waits/<request id>`, the master's read of a wait. */
const WAITS = /^leases\/waits\/[^/]+$/

/**
 * `/api/v2/test-devices/<path>`: the node's engine's `/v1/<path>` on its
 * front socket, the query string unchanged, after the role's own
 * authentication and the `testDevices.*` gate (`refusal`). The caller goes
 * to the engine as a signed `X-Mason-Principal` carrying its
 * `testDevices.*` permissions and the holder session it names in
 * `X-Mason-Holder` (a malformed one is 400 `USAGE`); its credentials and
 * Mason's own headers do not.
 * Bodies stream both ways unbuffered, so events and the screen stream
 * reach the client as the engine writes them, and a client that leaves
 * ends the engine's request. With a lease hook (the master's), `POST
 * leases` is buffered instead (`leaseBody`), and `GET leases/waits/<id>`
 * reads the hook's wait. With `holderEnded` (the master's), a lease under
 * a session that has ended is 410 `HOLDER_ENDED`.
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
    if (target === FORWARD_SESSION_TARGET) {
      // The forward session is a WebSocket upgrade (forwardSession.ts);
      // the proxy carries none.
      res.status(426).json({
        error: 'The forward session is a WebSocket upgrade',
      })
      return
    }
    const refused = refusal(actor, req.method, target)
    if (refused != null) {
      res.status(403).json({ error: refused })
      return
    }
    const holder = holderOf(req)
    if (holder.malformed) {
      sendAnswer(res, failure(400, 'USAGE', holderHeaderRefusal.error))
      return
    }
    const hook = options.leases
    if (hook != null && req.method === 'GET' && WAITS.test(target)) {
      const requestId = target.slice('leases/waits/'.length)
      const wait = hook.wait(actor, requestId)
      if (wait == null)
        sendAnswer(
          res,
          failure(
            404,
            'NOT_FOUND',
            `No browser lease of yours waits under request id ${requestId}`,
          ),
        )
      else res.status(200).json({ ok: true, wait })
      return
    }
    const engine = options.engine()
    const blocked = engineRefusal(engine)
    const key = engine?.principalKey()
    if (blocked != null || engine == null || key == null) {
      res.status(blocked?.status ?? 503).json(blocked?.body)
      return
    }
    const caller = callerOf(req, clientAddress(req), actor, sub, holder.id)
    const ended = (): TryAnswer | undefined =>
      holder.id != null && options.holderEnded?.(actor, holder.id) === true
        ? holderEndedRefusal(holder.id)
        : undefined
    if (req.method === 'POST' && target === 'leases') {
      const gone = ended()
      if (gone != null) {
        sendAnswer(res, gone)
        return
      }
    }
    if (hook == null || req.method !== 'POST' || target !== 'leases') {
      stream(req, res, { engine, key, caller, now })
      return
    }
    // A lease body is read whole, up to 1 MB; a longer one streams through.
    const chunks: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      size += chunk.length
      if (size <= LEASE_BODY_LIMIT) return
      req.off('data', onData)
      req.off('end', onEnd)
      req.pause()
      stream(req, res, { engine, key, caller, now, prefix: chunks })
    }
    const onEnd = (): void => {
      leaseBody(req, res, {
        actor,
        caller,
        hook,
        bytes: Buffer.concat(chunks),
        engine: options.engine,
        now,
        ended,
      }).catch(() => {
        if (!res.headersSent)
          res.status(500).json({ error: 'The lease could not be placed' })
      })
    }
    req.on('data', onData)
    req.on('end', onEnd)
  })
  return router
}
