import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { sessionRequestProven } from '../host/forward.js'
import type { Link } from '../link/link.js'
import { readPrivate, writePrivate } from '../node/dataDir.js'
import { InvalidTicket, verifyDeviceTicket } from '../master/deviceTickets.js'
import {
  actorPermissions,
  allowRole,
  covers,
  permissionsOf,
} from '../master/permissions.js'
import { asRole, Forbidden, type Actor } from '../master/roles.js'
import { assetRoutes } from '../node/assets.js'
import { engineInfo, type EngineStatus } from '../node/engine.js'
import { nodeInfoRoutes, releaseInfo } from '../node/nodeInfo.js'
import {
  testDevicesRoutes,
  type TestDevicesEngine,
} from '../node/testDevices.js'
import { sendShell, webAppRoutes } from '../node/webRoutes.js'
import {
  WORKER_MASTER_PATH,
  WORKER_RUNS_PATH,
  type SessionInfo,
  type WorkerMaster,
  type WorkerNodeInfo,
  type WorkerRuns,
} from '../shared/api/index.js'
import {
  cliVersionGate,
  missingRoute,
  oldestCliVersion,
} from '../shared/cliVersion.js'
import { isPermission, type Permission } from '../shared/permissions.js'
import { requestCookie, safeReturn } from '../shared/routes.js'
import { version } from '../version.js'
import {
  AuthRefused,
  WAITING_FOR_MASTER,
  type AuthReplica,
} from './authReplica.js'
import type { Journal } from './journal.js'

export interface WorkerWebContext {
  /** The version the worker answers in `GET /api/v2/node` and judges CLIs by; this release's unless a test names another. */
  version?: string
  /** The worker's device engine, for `GET /api/v2/node`. */
  engine?: () => EngineStatus | undefined
  /** The worker's device engine, for `/api/v2/test-devices`. */
  testDevices?: () => TestDevicesEngine | undefined
  /** The worker's current link to its master. */
  link: () => Link | undefined
  /** The worker's copy of its master's keys, which decides every credential. */
  replica?: AuthReplica
  /** The master's identity public key, which signs device tickets; none before pairing. */
  masterKey?: () => KeyObject | undefined
  /** This worker's own identity fingerprint, which a ticket must name. */
  fingerprint?: string
  /** The key worker session cookies are signed with (`<data>/worker-session.key`); a fresh one when absent. */
  sessionKey?: Buffer
  /** Milliseconds since the epoch, for tickets and sessions; tests move it. */
  now?: () => number
  /** The worker's journal, whose stage runs its page lists; none lists none. */
  journal?: Journal
  /** The web app's bundle directory; the built one by default. */
  webDir?: string
}

/** The worker's `GET /api/v2/node`. */
export function workerNodeInfo(context: WorkerWebContext): WorkerNodeInfo {
  const running = context.version ?? version
  return {
    role: 'worker',
    version: running,
    // From the replica's freshness, as authentication decides: without a
    // replica, every credential waits for the master.
    state:
      context.replica?.nodeState(context.link() != null) ?? 'waitingForMaster',
    ...releaseInfo(),
    cli: { oldest: oldestCliVersion(running) },
    ...engineInfo(context.engine?.()),
  }
}

/**
 * The worker's own session cookie, set from a device ticket:
 * `mason_worker_<16 hex>`, from a digest of the worker's fingerprint.
 * Cookies are not scoped by port, so two workers a browser reaches at one
 * host name each keep their own; `mason_worker` without a fingerprint.
 */
export function workerSessionCookie(fingerprint: string | undefined): string {
  return fingerprint == null
    ? 'mason_worker'
    : `mason_worker_${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`
}

/** How long a worker session lasts: eight hours. */
export const WORKER_SESSION_MS = 8 * 3_600_000

/** What a worker session cookie carries, signed with the worker's own key. */
export interface WorkerSessionClaims {
  /** `account:<id>`. */
  sub: string
  /** The ticket's `testDevices.*` permissions. */
  perms: Permission[]
  /** The proof every request but `GET` and `HEAD` sends in `x-mason-csrf`, from the worker's own origin. */
  csrf: string
  /** Milliseconds since the epoch. */
  exp: number
}

/**
 * Worker session cookies: `<base64url JSON>.<base64url HMAC-SHA256>`,
 * with a key only this worker holds. Nothing is kept per session: the
 * cookie carries its claims, and each request re-reads the account.
 */
export class WorkerSessions {
  constructor(private readonly key: Buffer) {}

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.key).update(payload).digest()
  }

  /** The cookie value for a session. */
  seal(claims: WorkerSessionClaims): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
    return `${payload}.${this.mac(payload).toString('base64url')}`
  }

  /** A cookie's claims when its signature holds and it has not expired; none otherwise. */
  open(
    value: string | undefined,
    now: number,
  ): WorkerSessionClaims | undefined {
    if (value == null || value.length > 8192) return undefined
    const [payload, signature, extra] = value.split('.')
    if (payload == null || signature == null || extra != null) return undefined
    const sent = Buffer.from(signature, 'base64url')
    const expected = this.mac(payload)
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected))
      return undefined
    let claims: WorkerSessionClaims
    try {
      claims = JSON.parse(
        Buffer.from(payload, 'base64url').toString(),
      ) as WorkerSessionClaims
    } catch {
      return undefined
    }
    if (
      typeof claims?.sub !== 'string' ||
      typeof claims.csrf !== 'string' ||
      !Array.isArray(claims.perms) ||
      typeof claims.exp !== 'number' ||
      claims.exp <= now
    )
      return undefined
    return claims
  }
}

/**
 * The worker's own session key, `<data>/worker-session.key` (0600): made
 * once, so sessions outlive a restart; no other node ever sees it.
 */
export function workerSessionKey(dir: string): Buffer {
  const file = path.join(dir, 'worker-session.key')
  if (existsSync(file)) {
    const key = Buffer.from(readPrivate(file).trim(), 'base64url')
    if (key.length === 32) return key
  }
  const key = randomBytes(32)
  writePrivate(file, key.toString('base64url') + '\n')
  return key
}

/** Why an account may not act on this worker now, or none when it may. */
function accountRefusal(
  replica: AuthReplica,
  sub: string,
): { id: number; role: Actor['role'] } | AuthRefused {
  const id = Number(/^account:([1-9]\d{0,15})$/.exec(sub)?.[1])
  const account = Number.isSafeInteger(id) ? replica.account(id) : undefined
  if (account == null || account.disabled || account.removed)
    return new AuthRefused(401, 'This account cannot use this worker')
  try {
    return { id, role: asRole(account.role) }
  } catch {
    return new AuthRefused(401, 'This account cannot use this worker')
  }
}

/**
 * The actor of a worker session: its account's current role from the
 * replica, and the ticket's permissions cut to that role's. A list is set
 * only when the ticket's are narrower than the role's (the role was raised
 * since), so a person's refusal names the permission, not a key's list.
 */
function sessionActor(
  claims: WorkerSessionClaims,
  account: { id: number; role: Actor['role'] },
): Actor {
  const role = permissionsOf(account.role).filter((name) =>
    name.startsWith('testDevices.'),
  )
  const ticket = claims.perms.filter(isPermission)
  const narrower = role.some((name) => !ticket.includes(name))
  return {
    role: account.role,
    accountId: account.id,
    label: `account:${account.id}`,
    ...(narrower
      ? {
          permissions: permissionsOf(account.role).filter(
            (name) => !name.startsWith('testDevices.') || ticket.includes(name),
          ),
        }
      : {}),
  }
}

/**
 * Where a browser without credentials signs in: the host's origin when the
 * master has set one, else the master's; none when neither is set.
 */
function signInOrigin(replica: AuthReplica | undefined): string | undefined {
  for (const area of ['host', 'master'] as const) {
    const origin = replica?.setting(area)?.origin
    if (typeof origin === 'string' && /^https?:\/\//.test(origin))
      return origin.replace(/\/+$/, '')
  }
  return undefined
}

/** The master's web origin, as the replica holds it: the `master` setting's, else the `host` setting's. */
function masterOrigin(replica: AuthReplica | undefined): string | undefined {
  for (const area of ['master', 'host'] as const) {
    const origin = replica?.setting(area)?.origin
    if (typeof origin === 'string' && /^https?:\/\//.test(origin))
      return origin.replace(/\/+$/, '')
  }
  return undefined
}

/** `GET /api/v2/worker/master`: the master, its address and whether the link is up. */
export function workerMaster(context: WorkerWebContext): WorkerMaster {
  const address = masterOrigin(context.replica)
  let name: string | undefined
  try {
    name = address == null ? undefined : new URL(address).hostname
  } catch {
    name = undefined
  }
  const lastSeen = context.replica?.contactAt()
  return {
    ...(name == null ? {} : { name }),
    ...(address == null ? {} : { address }),
    connected: context.link() != null,
    ...(lastSeen == null ? {} : { lastSeen }),
    state: workerNodeInfo(context).state,
  }
}

/**
 * `GET /api/v2/worker/runs`: the stage runs this worker runs and the ones
 * it reported, under the master's rule for runs: `runs.read`, and a scoped
 * key sees only the projects and branches its scopes cover.
 */
export function workerRuns(
  actor: Actor,
  journal: Journal | undefined,
): WorkerRuns {
  allowRole(actor, 'runs.read')
  const visible = (run: { project: string; branch: string }): boolean =>
    covers(actor, { project: run.project, branch: run.branch })
  return {
    current: (journal?.currentStages() ?? []).filter(visible),
    recent: (journal?.recentStages() ?? []).filter(visible),
  }
}

/** A browser's page request: one that accepts HTML. */
const wantsPage = (req: express.Request): boolean =>
  /\btext\/html\b/.test(req.get('accept') ?? '')

/**
 * The worker's authentication, from its replica of the master's keys and
 * accounts: a Bearer key, or the worker session cookie a device ticket
 * set (its account re-read on every request, and on any request but `GET`
 * and `HEAD` the host's proof: an `Origin` on the worker's own `Host`, and
 * `x-mason-csrf`). Either is 503 while the replica may not
 * be used (before its first sync, or past the offline grace). Without
 * either, a browser's page request goes to sign in on the host (or the
 * master) and comes back with a ticket; anything else is 401.
 */
export function workerAuthentication(
  context: WorkerWebContext,
  sessions: WorkerSessions,
): express.RequestHandler {
  const now = context.now ?? Date.now
  const linked = (): boolean => context.link() != null
  const name = workerSessionCookie(context.fingerprint)
  return (req, res, next) => {
    const replica = context.replica
    const header = req.get('authorization')
    const cookie = requestCookie(req.headers.cookie, name)
    const claims =
      header == null && cookie != null
        ? sessions.open(cookie, now())
        : undefined
    // A cookie that does not open (expired, or signed with a key since
    // recreated) is no credential to a page request, which signs in
    // again; anything else is refused below. Another worker's on the same
    // host name has another name, and is no cookie here.
    if (
      header == null &&
      (cookie == null || (claims == null && wantsPage(req)))
    ) {
      if (!wantsPage(req)) {
        res.status(401).json({ error: 'An API key is required' })
        return
      }
      const origin = signInOrigin(replica)
      if (origin == null || context.fingerprint == null) {
        res
          .status(401)
          .json({ error: 'Sign in on the master: no address is set' })
        return
      }
      res.redirect(
        302,
        `${origin}/device-ticket?node=${encodeURIComponent(context.fingerprint)}&next=${encodeURIComponent(req.originalUrl)}`,
      )
      return
    }
    const bearer =
      header == null ? undefined : /^Bearer (\S+)$/.exec(header)?.[1]
    if (header != null && bearer == null) {
      res.status(401).json({ error: 'An API key is required' })
      return
    }
    try {
      if (replica == null) throw new AuthRefused(503, WAITING_FOR_MASTER)
      replica.assertFresh(linked())
      if (bearer != null) {
        res.locals.actor = replica.authenticate(bearer)
        next()
        return
      }
      if (claims == null)
        throw new AuthRefused(
          401,
          'The worker session has expired; open the worker again',
        )
      const account = accountRefusal(replica, claims.sub)
      if (account instanceof AuthRefused) throw account
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        !sessionRequestProven(req, claims.csrf, req.get('x-mason-csrf'))
      )
        throw new AuthRefused(403, 'Invalid request proof')
      res.locals.actor = sessionActor(claims, account)
      res.locals.workerSession = claims
    } catch (error) {
      if (!(error instanceof AuthRefused)) {
        next(error)
        return
      }
      res.status(error.status).json({ error: error.message })
      return
    }
    next()
  }
}

/**
 * `GET /ticket?t=&next=`: a device ticket the master signed for this
 * worker (by its fingerprint), for an account the replica knows and
 * allows, becomes an eight-hour worker session cookie, and the browser
 * goes on to `next`, a path on this worker. SameSite=Lax, so the cookie
 * goes with that redirect, which continues a navigation another site
 * started.
 */
function ticketRoute(
  context: WorkerWebContext,
  sessions: WorkerSessions,
): express.RequestHandler {
  const now = context.now ?? Date.now
  const name = workerSessionCookie(context.fingerprint)
  return (req, res) => {
    const raw = req.query.next
    const path = raw == null || raw === '' ? '/' : raw
    if (typeof path !== 'string' || safeReturn(path) !== path) {
      res.status(400).json({ error: 'next must be a path on this worker' })
      return
    }
    try {
      const replica = context.replica
      if (replica == null) throw new AuthRefused(503, WAITING_FOR_MASTER)
      replica.assertFresh(context.link() != null)
      const key = context.masterKey?.()
      if (key == null || context.fingerprint == null)
        throw new AuthRefused(503, WAITING_FOR_MASTER)
      let claims
      try {
        claims = verifyDeviceTicket(req.query.t, key, {
          node: context.fingerprint,
          now: now(),
        })
      } catch (error) {
        if (error instanceof InvalidTicket)
          throw new AuthRefused(401, error.message)
        throw error
      }
      const account = accountRefusal(replica, claims.sub)
      if (account instanceof AuthRefused) throw account
      res.cookie(
        name,
        sessions.seal({
          sub: claims.sub,
          perms: claims.perms.filter(isPermission),
          csrf: randomBytes(24).toString('base64url'),
          exp: now() + WORKER_SESSION_MS,
        }),
        {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          path: '/',
          maxAge: WORKER_SESSION_MS,
        },
      )
      res.redirect(302, path)
    } catch (error) {
      if (!(error instanceof AuthRefused)) throw error
      res.status(error.status).json({ error: error.message })
    }
  }
}

/** Answers a refusal from the master's rules as JSON, and anything else to express. */
function refused(
  res: express.Response,
  next: express.NextFunction,
  error: unknown,
): void {
  if (error instanceof Forbidden) {
    res.status(403).json({ error: error.message })
    return
  }
  next(error)
}

/**
 * A worker's own HTTPS listener (`masond worker --port`, 9320 by default).
 * Anonymous: `GET /api/v2/node` and `GET /ticket`, where a device ticket
 * becomes a worker session. Everything else needs a key from the worker's
 * replica of its master's, or that session: the worker's page (`/`, the
 * shell under `/_web` and the app's assets), the device engine's
 * `/api/v2/test-devices`, `GET /api/v2/worker/master` and
 * `/api/v2/worker/runs` for the page, and `GET /api/v2/session` for a
 * session. A browser without either is sent to sign in and comes back.
 * Any other page is the shell with 404, and any other path 404 JSON.
 * Without a replica (a test's), every credential is 503: the worker waits
 * for its master.
 */
export function workerApp(context: WorkerWebContext): express.Express {
  const sessions = new WorkerSessions(context.sessionKey ?? randomBytes(32))
  const app = express()
  app.disable('x-powered-by')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    next()
  })
  app.use(nodeInfoRoutes(() => workerNodeInfo(context)))
  app.use(cliVersionGate('worker', context.version ?? version))
  app.get('/ticket', ticketRoute(context, sessions))
  app.use(workerAuthentication(context, sessions))
  app.get('/api/v2/session', (_req, res) => {
    const claims = res.locals.workerSession as WorkerSessionClaims | undefined
    if (claims == null) {
      res.status(401).json({ error: 'This is for a worker session' })
      return
    }
    const actor = res.locals.actor as Actor
    const session: SessionInfo & { sub: string } = {
      accountId: actor.accountId!,
      name:
        context.replica?.account(actor.accountId!)?.name ??
        `account:${actor.accountId!}`,
      role: actor.role,
      permissions: actorPermissions(actor).filter((name) =>
        claims.perms.includes(name),
      ),
      csrf: claims.csrf,
      emails: [],
      sub: claims.sub,
    }
    res.json(session)
  })
  app.get(WORKER_MASTER_PATH, (_req, res, next) => {
    try {
      allowRole(res.locals.actor as Actor, 'testDevices.read')
      res.json(workerMaster(context))
    } catch (error) {
      refused(res, next, error)
    }
  })
  app.get(WORKER_RUNS_PATH, (_req, res, next) => {
    try {
      res.json(workerRuns(res.locals.actor as Actor, context.journal))
    } catch (error) {
      refused(res, next, error)
    }
  })
  app.use(assetRoutes())
  app.use(webAppRoutes(context.webDir == null ? {} : { dir: context.webDir }))
  app.get('/', (_req, res) => {
    sendShell(res, context.webDir == null ? {} : { dir: context.webDir })
  })
  app.use(
    testDevicesRoutes({
      engine: () => context.testDevices?.(),
      authenticate: (_req, _res, next) => {
        next()
      },
    }),
  )
  app.get('/{*path}', (req, res, next) => {
    if (!wantsPage(req)) {
      next()
      return
    }
    sendShell(res, {
      status: 404,
      ...(context.webDir == null ? {} : { dir: context.webDir }),
    })
  })
  app.use(missingRoute({ role: 'worker', version: context.version ?? version }))
  return app
}
