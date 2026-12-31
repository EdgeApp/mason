import express, { Router, type Request } from 'express'
import { cookie } from '../../auth/routes.js'
import {
  PUSH_PATH,
  PUSH_SUBSCRIPTION_PATH,
  type PushKey,
} from '../../shared/api/push.js'
import { apiErrors, authenticate, json, Unauthorized } from '../api.js'
import { MASTER_SESSION_COOKIE, sessionActor } from '../auth.js'
import { allow } from '../permissions.js'
import { Forbidden } from '../roles.js'
import type { Master } from '../runtime.js'
import { EndpointGone, type Subscriber } from './subscriptions.js'

/**
 * The master's push key, and this browser's pop-ups on and off. They belong
 * to a browser signed in to the master itself, so an API key and a request
 * the host forwards are refused. No answer holds an endpoint or its keys.
 */
export function pushApi(
  master: Pick<Master, 'auth' | 'database' | 'forwarder' | 'keys' | 'push'>,
): Router {
  const router = Router()
  const direct: express.RequestHandler = (req, _res, next) => {
    next(
      master.forwarder.forwarded(req) || req.get('authorization') != null
        ? new Forbidden(
            'Pop-ups are for a browser signed in on the master itself',
          )
        : undefined,
    )
  }
  router.use(
    PUSH_PATH,
    direct,
    express.json({ limit: '8kb' }),
    authenticate(master),
  )
  /** The session's person, who may read the budget the notices are about. */
  const subscriber = (req: Request): Subscriber => {
    const session = master.auth.session(cookie(req, MASTER_SESSION_COOKIE))
    if (session == null) throw new Unauthorized()
    const actor = sessionActor(session)
    allow(actor, 'settings.read')
    return { actor, accountId: session.accountId, session: session.id }
  }
  router.get(
    PUSH_PATH,
    json((req): PushKey => {
      subscriber(req)
      return { publicKey: master.push.key().publicKey }
    }),
  )
  router.put(
    PUSH_SUBSCRIPTION_PATH,
    json((req) => {
      master.push.put(subscriber(req), req.body)
    }),
  )
  router.delete(
    PUSH_SUBSCRIPTION_PATH,
    json((req) => {
      master.push.remove(subscriber(req), req.body)
    }),
  )
  router.use(PUSH_PATH, ((error, _req, res, next) => {
    if (error instanceof EndpointGone)
      res.status(410).json({ error: error.message })
    else next(error)
  }) as express.ErrorRequestHandler)
  // The parser's own message quotes the body, which may hold an endpoint.
  router.use(PUSH_PATH, ((error, _req, _res, next) => {
    next(
      (error as { type?: string }).type === 'entity.parse.failed'
        ? new Error('The body is not JSON')
        : error,
    )
  }) as express.ErrorRequestHandler)
  router.use(PUSH_PATH, apiErrors)
  return router
}
