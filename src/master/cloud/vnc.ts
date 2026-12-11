import { Router, type Request } from 'express'
import type { Duplex } from 'node:stream'
import { createWebSocketStream } from 'ws'
import {
  actorOf,
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
} from '../api.js'
import type { MasterKeys } from '../keys.js'
import { allow } from '../permissions.js'
import {
  refuseUpgrade,
  sshSockets,
  type UpgradeListener,
} from '../relay/websocket.js'
import { Forbidden, type Actor } from '../roles.js'
import type { Master } from '../runtime.js'
import { PoolMachineMissing, type Pools } from './pools.js'

/** The VNC WebSocket's path, and its password's: `/api/v2/vnc/<pool>/<machine>`. */
export const VNC_PATH = /^\/api\/v2\/vnc\/([^/]+)\/([^/]+)$/

/** Whether an upgrade path is the VNC WebSocket's. */
export const isVncPath = (pathname: string): boolean => VNC_PATH.test(pathname)

/** What `GET /api/v2/vnc/<pool>/<machine>` answers: the console's password. */
export interface VncView {
  pool: string
  machine: string
  /** The VM's name on its host. */
  name: string
  password: string
}

type VncTarget = Awaited<ReturnType<Pools['vnc']>>

/** The sentence that refuses screen sharing without an API key. */
const NEEDS_KEY = 'Screen sharing needs an API key: Authorization: Bearer <key>'

/** The token of an `Authorization: Bearer` header. */
const bearer = (header: string | undefined): string | undefined =>
  header == null ? undefined : /^Bearer (\S+)$/.exec(header)?.[1]

/**
 * Who a VNC upgrade is from, and the console it reaches, or the status
 * and sentence that refuse it: an API key (a browser session's cookie is
 * not enough), held by a manager (`nodes.change`), for a machine of that
 * pool with a console.
 */
export async function vncCaller(
  keys: Pick<MasterKeys, 'authenticate' | 'actor'>,
  pools: Pick<Pools, 'vnc'>,
  authorization: string | undefined,
  pool: string,
  machine: string,
): Promise<
  { actor: Actor; target: VncTarget } | { status: number; message: string }
> {
  const token = bearer(authorization)
  const key = token == null ? undefined : keys.authenticate(token)
  if (key == null)
    return {
      status: 401,
      message: NEEDS_KEY,
    }
  let actor: Actor
  try {
    actor = keys.actor(key)
    allow(actor, 'nodes.change')
  } catch (error) {
    if (!(error instanceof Forbidden)) throw error
    return { status: 403, message: error.message }
  }
  try {
    return { actor, target: await pools.vnc(pool, machine) }
  } catch (error) {
    return {
      status: error instanceof PoolMachineMissing ? 404 : 409,
      message: (error as Error).message,
    }
  }
}

/**
 * The master's `/api/v2/vnc/<pool>/<machine>` upgrade: binary frames
 * carrying a VNC client's bytes to the machine's VNC server, through its
 * host's `vmhost.tunnel`. Neither the client nor the master needs the
 * host's or the VM's address. Other paths are left to the server's other
 * upgrade handlers.
 */
export function serveVnc(
  server: {
    on(event: 'upgrade', listener: UpgradeListener): unknown
    off(event: 'upgrade', listener: UpgradeListener): unknown
  },
  options: {
    keys: Pick<MasterKeys, 'authenticate' | 'actor'>
    pools: Pick<Pools, 'vnc'>
    pingMs?: number
  },
): { close(): void } {
  const sockets = sshSockets(options.pingMs)
  const upgrade: UpgradeListener = (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://node').pathname
    const match = VNC_PATH.exec(pathname)
    if (match == null) return
    let pool: string
    let machine: string
    try {
      pool = decodeURIComponent(match[1]!)
      machine = decodeURIComponent(match[2]!)
    } catch {
      refuseUpgrade(socket, 404, 'Not found')
      return
    }
    void vncCaller(
      options.keys,
      options.pools,
      req.headers.authorization,
      pool,
      machine,
    ).then(
      (caller) => {
        if ('status' in caller) {
          refuseUpgrade(socket, caller.status, caller.message)
          return
        }
        sockets.upgrade(req, socket, head, (ws) => {
          const near = createWebSocketStream(ws)
          let far: Duplex
          try {
            far = caller.target.stream()
          } catch (error) {
            ws.close(1011, (error as Error).message.slice(0, 120))
            return
          }
          const end = (): void => {
            near.destroy()
            far.destroy()
          }
          ws.once('close', end)
          near.on('error', end)
          far.on('error', end)
          far.on('close', () => ws.close())
          near.pipe(far).pipe(near)
        })
      },
      () => refuseUpgrade(socket, 500, 'Screen sharing failed'),
    )
  }
  server.on('upgrade', upgrade)
  return {
    close: (): void => {
      server.off('upgrade', upgrade)
      sockets.close()
    },
  }
}

/**
 * `GET /api/v2/vnc/<pool>/<machine>`: a pool machine's VNC password, for
 * the client that then opens the WebSocket on the same path. Managers' API
 * keys only (`nodes.change`): like the upgrade, a browser session's cookie
 * is refused.
 */
export function vncApi(master: Master): Router {
  const router = Router()
  router.use('/api/v2/vnc', (req, res, next) => {
    if (req.get('authorization') == null) {
      res.status(401).json({ error: NEEDS_KEY })
      return
    }
    next()
  })
  router.use('/api/v2/vnc', authenticate(master))
  router.get(
    '/api/v2/vnc/:pool/:machine',
    json(async (req: Request, res): Promise<VncView> => {
      allow(actorOf(res), 'nodes.change')
      const pool = String(req.params.pool)
      const machine = String(req.params.machine)
      try {
        const target = await master.pools.vnc(pool, machine)
        return { pool, machine, name: target.name, password: target.password }
      } catch (error) {
        if (error instanceof PoolMachineMissing)
          throw new NotFound(error.message)
        throw new Conflict((error as Error).message)
      }
    }),
  )
  router.use('/api/v2/vnc', apiErrors)
  return router
}
