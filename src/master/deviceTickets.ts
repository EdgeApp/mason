import { sign, verify, type KeyObject } from 'node:crypto'
import express, { Router } from 'express'
import { cookie } from '../auth/routes.js'
import { LinkError, type Link, type MethodTable } from '../link/link.js'
import type { Identity } from '../node/identity.js'
import type { Permission } from '../shared/permissions.js'
import { masterSignIn, safeReturn } from '../shared/routes.js'
import { authenticate, type Credentials } from './api.js'
import { MASTER_SESSION_COOKIE, sessionActor } from './auth.js'
import type { MasterDatabase } from './database.js'
import type { NodeRegistry } from './nodes.js'
import { actorPermissions, can } from './permissions.js'
import { asRole, type Actor, type Role } from './roles.js'
import type { WorkerAuth } from './workerAuth.js'

/** A device ticket's format tag, before its payload and signature. */
const TICKET_TAG = 'mdt1'
/** What a ticket's signature covers before its payload: never a claims token's prefix. */
const TICKET_PREFIX = 'mason-device-ticket-v1\n'
/** How long a ticket may be used, in seconds. */
export const TICKET_LIFETIME_S = 300

/** The link method a host asks its master for a ticket with. */
export const HOST_DEVICE_TICKET = 'host.deviceTicket'

/**
 * What a device ticket says: who (`account:<id>`), their role and
 * `testDevices.*` permissions when it was minted, the worker it is for (its
 * fingerprint), and when it was minted and expires (seconds).
 */
export interface DeviceTicketClaims {
  sub: string
  role: Role
  perms: Permission[]
  node: string
  iat: number
  exp: number
}

/** `mdt1.<base64url JSON>.<base64url ML-DSA-65 signature>`, signed with the master's identity key. */
export function signDeviceTicket(
  claims: DeviceTicketClaims,
  key: KeyObject,
): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = sign(null, Buffer.from(TICKET_PREFIX + payload), key)
  return `${TICKET_TAG}.${payload}.${signature.toString('base64url')}`
}

/** A ticket that does not pass, with the check it failed. */
export class InvalidTicket extends Error {}

/**
 * Checks a device ticket: its form, its signature by the master's key, its
 * expiry, and that it names this node by its fingerprint. Answers its
 * claims, or throws `InvalidTicket` naming the check that failed.
 */
export function verifyDeviceTicket(
  token: unknown,
  key: KeyObject,
  expected: { node: string; now: number },
): DeviceTicketClaims {
  if (typeof token !== 'string' || token.length > 16 * 1024)
    throw new InvalidTicket('No device ticket')
  const parts = token.split('.')
  if (
    parts.length !== 3 ||
    parts[0] !== TICKET_TAG ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1]!) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[2]!)
  )
    throw new InvalidTicket('The device ticket is malformed')
  const [, payload, signature] = parts as [string, string, string]
  let valid = false
  try {
    valid = verify(
      null,
      Buffer.from(TICKET_PREFIX + payload),
      key,
      Buffer.from(signature, 'base64url'),
    )
  } catch {
    valid = false
  }
  if (!valid)
    throw new InvalidTicket('The device ticket’s signature does not verify')
  let claims: DeviceTicketClaims
  try {
    claims = JSON.parse(
      Buffer.from(payload, 'base64url').toString(),
    ) as DeviceTicketClaims
  } catch {
    throw new InvalidTicket('The device ticket is malformed')
  }
  if (
    claims == null ||
    typeof claims.sub !== 'string' ||
    !/^account:[1-9]\d{0,15}$/.test(claims.sub) ||
    typeof claims.node !== 'string' ||
    !Array.isArray(claims.perms) ||
    typeof claims.exp !== 'number'
  )
    throw new InvalidTicket('The device ticket is malformed')
  if (claims.exp * 1000 <= expected.now)
    throw new InvalidTicket('The device ticket has expired')
  if (claims.node !== expected.node)
    throw new InvalidTicket('The device ticket is for another node')
  return claims
}

/** A refused ticket request: its HTTP status and sentence. */
export class TicketRefused extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 503,
    message: string,
  ) {
    super(message)
  }
}

/** What the master mints tickets with: its database, nodes, workers' addresses and key. */
export interface TicketIssuer {
  readonly database: MasterDatabase
  readonly registry: Pick<NodeRegistry, 'get'>
  readonly workerAuth: Pick<WorkerAuth, 'web'>
  readonly identity: Pick<Identity, 'privateKey'>
}

/** Where a ticket sends the browser on the worker: a path there, or `/` when none is named. */
function ticketNext(next: unknown): string {
  if (next == null || next === '') return '/'
  if (typeof next !== 'string' || safeReturn(next) !== next)
    throw new TicketRefused(400, 'next must be a path')
  return next
}

/**
 * Mints a ticket for a person to open the connected worker whose
 * fingerprint is `node`, and the address that opens it: the worker's
 * reported web listener's `/ticket`, going on to `next`. A node is never
 * named by its name, which is not unique.
 */
export function mintDeviceTicket(
  issuer: TicketIssuer,
  actor: Actor,
  node: unknown,
  next: unknown,
): { ticket: string; url: string } {
  if (actor.accountId == null || actor.keyId != null)
    throw new TicketRefused(
      401,
      'Device tickets are for signed-in people; API keys call /api/v2/test-devices directly',
    )
  if (!can(actor, 'testDevices.read'))
    throw new TicketRefused(403, 'This needs the testDevices.read permission')
  const path = ticketNext(next)
  const record =
    typeof node === 'string' && node !== ''
      ? issuer.registry.get(node)
      : undefined
  if (record == null || record.role !== 'worker' || !record.connected)
    throw new TicketRefused(404, 'No connected worker has that fingerprint')
  const web = issuer.workerAuth.web(record.fingerprint)
  if (web == null)
    throw new TicketRefused(409, 'The worker has not reported its address')
  const iat = Math.floor(issuer.database.now() / 1000)
  const ticket = signDeviceTicket(
    {
      sub: `account:${actor.accountId}`,
      role: actor.role,
      perms: actorPermissions(actor).filter((name) =>
        name.startsWith('testDevices.'),
      ),
      node: record.fingerprint,
      iat,
      exp: iat + TICKET_LIFETIME_S,
    },
    issuer.identity.privateKey,
  )
  return {
    ticket,
    url: `${web.url}/ticket?t=${ticket}&next=${encodeURIComponent(path)}`,
  }
}

/** An enabled account's actor, from its current role; refused when it is unknown, disabled or removed. */
function accountActor(database: MasterDatabase, account: unknown): Actor {
  const id = Number(account)
  const row = Number.isSafeInteger(id)
    ? (database.db
        .prepare('SELECT role,disabled,removed_at FROM accounts WHERE id=?')
        .get(id) as
        | { role: string; disabled: number; removed_at: number | null }
        | undefined)
    : undefined
  if (row == null || Number(row.disabled) !== 0 || row.removed_at != null)
    throw new TicketRefused(403, 'This account cannot open a worker')
  return { role: asRole(row.role), accountId: id, label: `account:${id}` }
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

/**
 * The page that re-opens a path from the master's own origin: a browser
 * arriving from another site brings no SameSite=Strict session cookie, so
 * the same request is made again, same-origin, with it. No script.
 */
function hopPage(res: express.Response, path: string): void {
  const target = escapeHtml(path)
  res
    .status(200)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>Mason</title></head><body><a href="${target}">Continue</a></body></html>`,
    )
}

function refused(res: express.Response, error: unknown): void {
  if (!(error instanceof TicketRefused)) throw error
  res.status(error.status).json({ error: error.message })
}

/**
 * The master's ticket routes, outside the engine's `/api/v2/test-devices`:
 * `POST /api/v2/device-tickets {node, next?}` for a signed-in person
 * (`{ticket, url}`), and `GET /device-ticket?node=&next=`, the browser's
 * form, which goes on to the worker, or to sign-in and back. A browser
 * arriving from another site without the session gets a page that re-opens
 * the same path from the master's own origin.
 */
export function deviceTicketRoutes(issuer: TicketIssuer & Credentials): Router {
  const router = Router()
  router.post(
    '/api/v2/device-tickets',
    express.json({ limit: '16kb' }),
    authenticate(issuer),
    (req, res) => {
      const body = (req.body ?? {}) as { node?: unknown; next?: unknown }
      try {
        res
          .set('Cache-Control', 'no-store')
          .json(
            mintDeviceTicket(
              issuer,
              res.locals.actor as Actor,
              body.node,
              body.next,
            ),
          )
      } catch (error) {
        refused(res, error)
      }
    },
  )
  router.get('/device-ticket', (req, res) => {
    res.set('Cache-Control', 'no-store')
    const session = issuer.auth?.session(cookie(req, MASTER_SESSION_COOKIE))
    if (session == null) {
      if (req.get('sec-fetch-site') === 'cross-site') {
        hopPage(res, req.originalUrl)
        return
      }
      res.redirect(302, masterSignIn(req.originalUrl))
      return
    }
    try {
      const { url } = mintDeviceTicket(
        issuer,
        sessionActor(session),
        req.query.node,
        req.query.next,
      )
      res.redirect(302, url)
    } catch (error) {
      refused(res, error)
    }
  })
  return router
}

/**
 * `host.deviceTicket({account, node, next})`: the host has no master key,
 * so it asks for a ticket for its signed-in person. The master re-checks
 * the account (known, enabled, its current role) and mints as for its own
 * sessions. A refusal is `refused` with `{status, error}` as JSON.
 */
export function deviceTicketMethods(issuer: TicketIssuer): MethodTable {
  return {
    requests: {
      [HOST_DEVICE_TICKET]: (
        params,
        link: Link,
      ): { ticket: string; url: string } => {
        const fingerprint = link.peer?.fingerprint
        const node =
          fingerprint == null ? undefined : issuer.registry.get(fingerprint)
        if (node?.role !== 'host' || link.peerRole !== 'host')
          throw new LinkError('Only a host asks for this', 'not_allowed')
        const {
          account,
          node: worker,
          next,
        } = (params ?? {}) as Record<string, unknown>
        try {
          return mintDeviceTicket(
            issuer,
            accountActor(issuer.database, account),
            worker,
            next,
          )
        } catch (error) {
          if (!(error instanceof TicketRefused)) throw error
          throw new LinkError(
            JSON.stringify({ status: error.status, error: error.message }),
            'refused',
          )
        }
      },
    },
  }
}
