import { Router, type RequestHandler } from 'express'
import type { DatabaseSync } from 'node:sqlite'
import type { PrincipalNames } from '../shared/api/testDevices.js'
import { PRINCIPALS_PATH } from '../shared/api/testDevices.js'
import {
  apiErrors,
  actorOf,
  authenticate,
  json,
  type Credentials,
} from './api.js'
import { allowRole } from './permissions.js'
import type { Actor } from './roles.js'

/** The most principals one request names. */
export const PRINCIPALS_MAX = 100

/** The principals a request asks about: `?sub=account:1,key:7`, repeated or comma-separated. */
export function askedPrincipals(query: unknown): string[] {
  const raw = Array.isArray(query) ? query : [query]
  const subs = raw
    .flatMap((entry) => (typeof entry === 'string' ? entry.split(',') : []))
    .map((sub) => sub.trim())
    .filter((sub) => sub !== '' && sub.length <= 200)
  return [...new Set(subs)].slice(0, PRINCIPALS_MAX)
}

/** An account's name as a page shows it, from an `accounts` table with `name` and `username`. */
export function accountName(db: DatabaseSync, id: number): string | undefined {
  const columns = (
    db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>
  ).map((column) => column.name)
  const row = db
    .prepare(
      `SELECT name${columns.includes('username') ? ',username' : ''} FROM accounts WHERE id=?`,
    )
    .get(id) as { name?: string | null; username?: string | null } | undefined
  if (row == null) return undefined
  return row.name || row.username || undefined
}

/**
 * The master's names for lease holders: an account by its name, a key by
 * its name (`key "<name>"`); a principal it does not know stays its raw id.
 */
export function masterPrincipalNames(
  db: DatabaseSync,
  subs: string[],
): PrincipalNames {
  const out: PrincipalNames = {}
  for (const sub of subs) {
    const account = /^account:(\d+)$/.exec(sub)
    const key = /^key:([A-Za-z0-9_-]+)$/.exec(sub)
    let name: string | undefined
    if (account != null) name = accountName(db, Number(account[1]))
    else if (key != null) {
      const row = db
        .prepare('SELECT name FROM api_keys WHERE id=?')
        .get(key[1]!) as { name: string } | undefined
      name = row == null ? undefined : `key "${row.name}"`
    }
    out[sub] = name ?? sub
  }
  return out
}

/** `GET /api/v2/principals` on a node, with `testDevices.read`. */
export function principalsRoute(
  gate: RequestHandler,
  names: (subs: string[]) => PrincipalNames,
): Router {
  const router = Router()
  router.get(
    PRINCIPALS_PATH,
    gate,
    json((req, res) => {
      const actor: Actor = actorOf(res)
      allowRole(actor, 'testDevices.read')
      res.set('Cache-Control', 'no-store')
      return names(askedPrincipals(req.query.sub))
    }),
  )
  router.use(PRINCIPALS_PATH, apiErrors)
  return router
}

/** The master's `GET /api/v2/principals`. */
export function masterPrincipalsApi(
  credentials: Credentials,
  db: DatabaseSync,
): Router {
  return principalsRoute(authenticate(credentials), (subs) =>
    masterPrincipalNames(db, subs),
  )
}
