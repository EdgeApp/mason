import express, {
  type ErrorRequestHandler,
  Router,
  type Request,
  type Response,
} from 'express'
import { sameSecret } from '../auth/accounts.js'
import { sessionContext } from '../auth/routes.js'
import type { Stream } from '../link/link.js'
import {
  clientAddress,
  isAccountChange,
  isCliLoginAction,
  isCliLoginAnonymous,
  isCliLoginRead,
  isLogRead,
  isRunAction,
  isRunRead,
} from '../master/forward.js'
import { CLI_VERSION_HEADER, cliVersionOf } from '../shared/cliVersion.js'
import {
  HOLDER_HEADER,
  holderHeaderRefusal,
  isHolderId,
} from '../shared/api/holders.js'
import type { HostRuntime } from './runtime.js'

/**
 * A host session's proof for a request that changes something: an `Origin`
 * on the host's own `Host`, and `proof` equal to the session's CSRF token.
 * `sameSecret` compares digests, so a proof of any length or encoding is
 * simply wrong, never an error.
 */
export function sessionRequestProven(
  req: Request,
  csrf: string,
  proof: unknown,
): boolean {
  const origin = req.get('origin')
  let sameOrigin = false
  try {
    sameOrigin = origin != null && new URL(origin).host === req.get('host')
  } catch {
    sameOrigin = false
  }
  return sameOrigin && typeof proof === 'string' && sameSecret(proof, csrf)
}

/** A released master's whole answer to a route it does not have. */
const BARE_NOT_FOUND = Buffer.from('{"error":"Not found"}')

/**
 * Reads the forwarded response: a JSON header line, then the body. With
 * `hold`, the whole answer waits for it once the master has answered: the
 * host first catches up with what the request changed. A master of Mason
 * 2.17 or earlier answers a call it lacks with `Not found` alone; `missing`,
 * when given, is the message in its place.
 */
async function relay(
  stream: Stream,
  res: Response,
  hold?: () => Promise<void>,
  missing?: string,
): Promise<void> {
  let header: Buffer | undefined = Buffer.alloc(0)
  const held: Buffer[] = []
  let meta:
    | { status: number; contentType: string | null; disposition?: string }
    | undefined
  const start = (): void => {
    res.status(meta!.status)
    if (meta!.contentType != null) res.set('Content-Type', meta!.contentType)
    if (meta!.disposition != null)
      res.set('Content-Disposition', meta!.disposition)
  }
  const waits = (): boolean =>
    hold != null || (missing != null && meta?.status === 404)
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => {
      if (header == null) {
        if (waits()) held.push(chunk)
        else res.write(chunk)
        return
      }
      header = Buffer.concat([header, chunk])
      const end = header.indexOf(10)
      if (end < 0) {
        if (header.length > 4096) {
          stream.abort('Malformed response')
          reject(new Error('Malformed response'))
        }
        return
      }
      meta = JSON.parse(header.subarray(0, end).toString()) as typeof meta
      const rest = header.subarray(end + 1)
      header = undefined
      if (waits()) {
        if (rest.length > 0) held.push(rest)
        return
      }
      start()
      if (rest.length > 0) res.write(rest)
    })
    stream.once('end', () => {
      stream.end()
      resolve()
    })
    stream.once('abort', (reason: string) => {
      reject(new Error(reason))
    })
  })
  if (meta != null && waits()) {
    if (hold != null && meta.status < 300) await hold().catch(() => undefined)
    start()
    if (
      missing != null &&
      meta.status === 404 &&
      Buffer.concat(held).equals(BARE_NOT_FOUND)
    )
      res.write(JSON.stringify({ error: missing }))
    else for (const chunk of held) res.write(chunk)
  }
  res.end()
}

/** Why the host answers 503 while its master is away. */
export const UNREACHABLE = 'The Mason master is unreachable; retry later'

/**
 * Forwards `/api/jobs`, `/api/queue` and `/api/v2/…` to the master over its
 * link (`api.forward`). An API-key request carries its bearer token and the
 * master authenticates it; a signed-in host session may only read run logs,
 * the audit log, the device workers and a pending `mason login`, and make the run actions — request, cancel,
 * restart, approve —, change its own record, or approve or deny a `mason
 * login`, with its CSRF proof, and the master is told its account and
 * permission version. A `mason login` start and poll go with no caller.
 * 503 while the master is unreachable.
 */
export function forwardRoutes(host: HostRuntime): Router {
  const router = Router()
  router.use(
    ['/api/jobs', '/api/queue', '/api/v2'],
    express.raw({ type: () => true, limit: '512kb' }),
    (req: Request, res: Response, next) => {
      void (async (): Promise<void> => {
        const link = host.options.link()
        if (link == null || link.closed || !host.online()) {
          res.status(503).json({ error: UNREACHABLE })
          return
        }
        const holder = req.get(HOLDER_HEADER)
        if (holder != null && !isHolderId(holder)) {
          res.status(400).json(holderHeaderRefusal)
          return
        }
        const authorization = req.get('authorization')
        let account: { id: number; permissionVersion: number } | undefined
        // A `mason login` start and poll go with no caller: the CLI has no key yet.
        if (
          authorization == null &&
          !isCliLoginAnonymous(req.method, req.originalUrl)
        ) {
          const context = sessionContext(req, host.accounts)
          if (context == null) {
            res.status(401).json({ error: 'Sign in or use an API key' })
            return
          }
          if (
            isRunRead(req.method, req.originalUrl) ||
            isCliLoginRead(req.method, req.originalUrl) ||
            isLogRead(req.method, req.originalUrl)
          ) {
            account = {
              id: context.account.id,
              permissionVersion: context.session.permission_version,
            }
          } else if (
            !isRunAction(req.method, req.originalUrl) &&
            !isAccountChange(req.method, req.originalUrl) &&
            !isCliLoginAction(req.method, req.originalUrl)
          ) {
            res.status(403).json({
              error:
                'A host session may only read run logs and the audit log, list the device workers, request, cancel, restart or approve runs, change its own account, or approve a mason login',
            })
            return
          }
          if (account != null) {
            // A read needs no request proof.
          } else {
            const proof =
              req.get('x-mason-csrf') ??
              ((): unknown => {
                try {
                  return (
                    JSON.parse(Buffer.from(req.body as Buffer).toString()) as {
                      csrf?: unknown
                    }
                  ).csrf
                } catch {
                  return undefined
                }
              })()
            if (!sessionRequestProven(req, context.session.csrf, proof)) {
              res.status(403).json({ error: 'Invalid request proof' })
              return
            }
            account = {
              id: context.account.id,
              permissionVersion: context.session.permission_version,
            }
          }
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const cliVersion = req.get(CLI_VERSION_HEADER)
        const client = cliVersionOf(req)
        const running = link.peer?.version
        const stream = link.openStream('api.forward', {
          method: req.method,
          path: req.originalUrl,
          ...(authorization == null ? {} : { authorization }),
          ...(req.get('content-type') == null
            ? {}
            : { contentType: req.get('content-type') }),
          ...(body.length === 0 ? {} : { body: body.toString('base64') }),
          ...(account == null ? {} : { account }),
          // Who connected, for the master's audit of secret views and changes.
          address: clientAddress(req),
          // The master's own gate judges the CLI too.
          ...(cliVersion == null ? {} : { cliVersion }),
          // What the client takes through this host is its session's.
          ...(holder == null ? {} : { holder }),
        })
        try {
          // A person's own record changed: the page that reloads after it
          // reads this host's copy, so the copy catches up first. Only a
          // link replaced mid-request (its opening sync not finished) skips
          // that; the change is saved, and the reload shows it once the
          // opening sync applies it.
          await relay(
            stream,
            res,
            isAccountChange(req.method, req.originalUrl)
              ? async (): Promise<void> => {
                  await host.catchUp()
                }
              : undefined,
            client == null || running == null
              ? undefined
              : `Not found (this master runs Mason ${running}; mason is ${client})`,
          )
        } catch (error) {
          if (!res.headersSent)
            res.status(502).json({ error: (error as Error).message })
          else res.end()
        }
      })().catch(next)
    },
  )
  // A body over the forwarding limit: send larger files to the master directly.
  router.use(['/api/jobs', '/api/queue', '/api/v2'], ((
    error,
    _req,
    res,
    next,
  ) => {
    if ((error as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({
        error:
          'The request is over the 512 KB a host forwards; send it to the master directly',
      })
      return
    }
    next(error)
  }) as ErrorRequestHandler)
  return router
}
