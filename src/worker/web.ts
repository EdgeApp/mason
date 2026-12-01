import express from 'express'
import type { Link } from '../link/link.js'
import { engineInfo, type EngineStatus } from '../node/engine.js'
import { nodeInfoRoutes, releaseInfo } from '../node/nodeInfo.js'
import {
  testDevicesRoutes,
  type TestDevicesEngine,
} from '../node/testDevices.js'
import type { WorkerNodeInfo } from '../shared/api/index.js'
import { cliVersionGate, oldestCliVersion } from '../shared/cliVersion.js'
import { version } from '../version.js'
import {
  AuthRefused,
  WAITING_FOR_MASTER,
  type AuthReplica,
} from './authReplica.js'

/**
 * Express authentication from the worker's key replica: a Bearer key only,
 * which puts the key's actor in `res.locals.actor`. No credential is 401;
 * a replica the worker may not use now (before its first sync, or past the
 * offline grace) is 503 for every credential; then the key is decided as
 * the host decides it.
 */
export function replicaAuthentication(
  replica: AuthReplica,
  linked: () => boolean,
): express.RequestHandler {
  return (req, res, next) => {
    const match = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')
    if (match == null) {
      res.status(401).json({ error: 'An API key is required' })
      return
    }
    try {
      replica.assertFresh(linked())
      res.locals.actor = replica.authenticate(match[1]!)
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
 * A worker's own HTTPS listener (`masond worker --port`, 9320 by default):
 * `GET /api/v2/node`, anonymous, and the device engine's
 * `/api/v2/test-devices` for API keys in the worker's replica of its
 * master's. No web page and no sign-in; every other path is 404. Without
 * a replica (a test's), every credential is 503: the worker waits for its
 * master.
 */
export function workerApp(context: WorkerWebContext): express.Express {
  const authenticate: express.RequestHandler =
    context.replica == null
      ? (_req, res): void => {
          res.status(503).json({ error: WAITING_FOR_MASTER })
        }
      : replicaAuthentication(context.replica, () => context.link() != null)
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
  app.use(
    testDevicesRoutes({
      engine: () => context.testDevices?.(),
      authenticate,
    }),
  )
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' })
  })
  return app
}
