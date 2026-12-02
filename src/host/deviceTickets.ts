import express, { Router } from 'express'
import { sessionContext } from '../auth/routes.js'
import { HOST_DEVICE_TICKET } from '../master/deviceTickets.js'
import { sessionRequestProven } from './forward.js'
import type { HostRuntime } from './runtime.js'

/** The host's answer while it cannot ask its master for a ticket. */
export const MASTER_AWAY =
  'The host cannot open a worker while its master is unreachable'

/** A refused ticket request on the host: its status and the master's sentence. */
interface Refusal {
  status: number
  error: string
}

/**
 * A ticket for the host's signed-in person, from the master over the link:
 * the host has no master key. The master re-checks the account and mints;
 * a refusal keeps the master's status and sentence, and a master the host
 * cannot reach is 503.
 */
async function ask(
  host: HostRuntime,
  account: number,
  node: unknown,
  next: unknown,
): Promise<{ ticket: string; url: string } | Refusal> {
  const link = host.options.link()
  if (link == null || link.closed) return { status: 503, error: MASTER_AWAY }
  try {
    return (await link.request(HOST_DEVICE_TICKET, {
      account,
      node,
      ...(next == null ? {} : { next }),
    })) as { ticket: string; url: string }
  } catch (error) {
    const detail = error as Error & { code?: string }
    if (detail.code === 'closed' || detail.code === 'timeout')
      return { status: 503, error: MASTER_AWAY }
    try {
      const refusal = JSON.parse(detail.message) as Partial<Refusal>
      if (
        typeof refusal.status === 'number' &&
        typeof refusal.error === 'string'
      )
        return { status: refusal.status, error: refusal.error }
    } catch {
      // A plain message: the link's own, or a master's failure.
    }
    return {
      status: detail.code === 'not_allowed' ? 403 : 502,
      error: detail.message,
    }
  }
}

const isRefusal = (
  answer: { ticket: string; url: string } | Refusal,
): answer is Refusal => 'status' in answer

/**
 * The host's ticket routes, before `forwardRoutes`: the master's same two,
 * for the host's own session. `POST /api/v2/device-tickets {node, next?}`
 * needs the session's CSRF proof; `GET /device-ticket?node=&next=` goes on
 * to the worker, or, signed out, to the host's sign-in and back (its
 * session cookie is SameSite=Lax, so no hop is needed).
 */
export function hostDeviceTicketRoutes(host: HostRuntime): Router {
  const router = Router()
  router.post(
    '/api/v2/device-tickets',
    express.json({ limit: '16kb' }),
    (req, res) => {
      void (async (): Promise<void> => {
        res.set('Cache-Control', 'no-store')
        const context = sessionContext(req, host.accounts)
        if (context == null) {
          res.status(401).json({
            error:
              req.get('authorization') == null
                ? 'Sign in to open a worker'
                : 'Device tickets are for signed-in people; API keys call /api/v2/test-devices directly',
          })
          return
        }
        if (
          !sessionRequestProven(
            req,
            context.session.csrf,
            req.get('x-mason-csrf'),
          )
        ) {
          res.status(403).json({ error: 'Invalid request proof' })
          return
        }
        const body = (req.body ?? {}) as { node?: unknown; next?: unknown }
        const answer = await ask(host, context.account.id, body.node, body.next)
        if (isRefusal(answer))
          res.status(answer.status).json({ error: answer.error })
        else res.json(answer)
      })()
    },
  )
  router.get('/device-ticket', (req, res) => {
    void (async (): Promise<void> => {
      res.set('Cache-Control', 'no-store')
      const context = sessionContext(req, host.accounts)
      if (context == null) {
        res.redirect(
          302,
          '/auth/login?return=' + encodeURIComponent(req.originalUrl),
        )
        return
      }
      const answer = await ask(
        host,
        context.account.id,
        req.query.node,
        req.query.next,
      )
      if (isRefusal(answer))
        res.status(answer.status).json({ error: answer.error })
      else res.redirect(302, answer.url)
    })()
  })
  return router
}
