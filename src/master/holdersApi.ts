import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
} from 'express'
import {
  HOLDER_HEADER,
  holderHeaderRefusal,
  isHolderId,
  type HolderAnswer,
  type HolderEndAnswer,
  type HolderList,
} from '../shared/api/holders.js'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import { HolderGone } from './holders.js'
import { allow, can } from './permissions.js'
import type { Actor } from './roles.js'
import type { Master } from './runtime.js'

/** Refuses a request whose `X-Mason-Holder` is malformed, so a broken one never drops its scope. */
export const holderHeaderGate: RequestHandler = (req, res, next) => {
  const header = req.get(HOLDER_HEADER)
  if (header == null || isHolderId(header)) next()
  else res.status(400).json(holderHeaderRefusal)
}

/** A malformed session id in the path. */
class BadHolderId extends Error {}

function idOf(req: Request): string {
  const id = req.params.id
  if (!isHolderId(id))
    throw new BadHolderId(
      'A holder session id is hs_ and 26 lowercase letters or digits',
    )
  return id
}

function field(req: Request, name: string): string | undefined {
  const value = req.query[name]
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} is given once`)
  return value
}

function flag(req: Request, name: string): boolean {
  const text = field(req, name)
  if (text == null || text === '0' || text === 'false') return false
  if (text === '1' || text === 'true') return true
  throw new Error(`${name} is 1 or absent`)
}

/** Holder sessions are for whoever may lease a device or a machine. */
function allowHolder(actor: Actor): void {
  if (!can(actor, 'testMachines.lease')) allow(actor, 'testDevices.lease')
}

const holderErrors: ErrorRequestHandler = (error, req, res, next) => {
  if (error instanceof HolderGone)
    res.status(410).json({ error: error.message, code: error.code })
  else if (error instanceof BadHolderId)
    res.status(400).json({ error: error.message, code: 'USAGE' })
  else apiErrors(error, req, res, next)
}

/** `/api/v2/holders`: a client's holder sessions, their beats and their end. */
export function holdersApi(master: Master): Router {
  const router = Router()
  router.use(
    '/api/v2/holders',
    authenticate(master),
    // The permission is checked before the body is read.
    (_req, res, next) => {
      allowHolder(actorOf(res))
      next()
    },
    express.json({ limit: '16kb' }),
  )
  router.post(
    '/api/v2/holders/:id/heartbeat',
    json(
      (req, res): HolderAnswer => ({
        holder: master.holders.heartbeat(actorOf(res), idOf(req), req.body),
      }),
    ),
  )
  router.get(
    '/api/v2/holders',
    json((req, res): HolderList => {
      const actor = actorOf(res)
      const all = flag(req, 'all')
      if (all) allow(actor, 'testDevices.manage')
      const limit = field(req, 'limit')
      const cursor = field(req, 'cursor')
      return master.holders.list(actor, {
        all,
        ended: flag(req, 'ended'),
        ...(limit == null ? {} : { limit: Number(limit) }),
        ...(cursor == null ? {} : { cursor }),
      })
    }),
  )
  router.get(
    '/api/v2/holders/:id',
    json((req, res): HolderAnswer => {
      const actor = actorOf(res)
      return {
        holder: master.holders.get(
          actor,
          idOf(req),
          can(actor, 'testDevices.manage'),
        ),
      }
    }),
  )
  router.delete(
    '/api/v2/holders/:id',
    json(
      async (req, res): Promise<HolderEndAnswer> =>
        await master.holders.end(actorOf(res), idOf(req)),
    ),
  )
  router.use('/api/v2/holders', holderErrors)
  return router
}
