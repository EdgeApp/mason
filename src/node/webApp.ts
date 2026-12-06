import express from 'express'
import { assetRoutes } from './assets.js'
import { contentSecurityPolicy } from './csp.js'
import { webAppRoutes } from './webRoutes.js'
import type { EngineStatus } from './engine.js'
import type { TestDevicesEngine } from './testDevices.js'

export { contentSecurityPolicy, masterContentSecurityPolicy } from './csp.js'

export interface WebAppContext {
  role: 'master' | 'host'
  testEndpoints: boolean
  /** The version the node answers in `GET /api/v2/node` and judges CLIs by; this release's unless a test names another. */
  version?: string
  /** The node's device engine, for `GET /api/v2/node`. */
  engine?: () => EngineStatus | undefined
  /** The node's device engine, for `/api/v2/test-devices`. */
  testDevices?: () => TestDevicesEngine | undefined
}

/**
 * Common headers, health check, fonts and logo, and the React app's files
 * (and its shell under `/_web`) for a node's web listener.
 */
export function nodeWebApp(context: WebAppContext): express.Express {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 'loopback')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': contentSecurityPolicy,
    })
    next()
  })
  app.get('/health', (_req, res) => {
    res.json({ status: 'ready', role: context.role })
  })
  app.use(assetRoutes())
  app.use(webAppRoutes())
  return app
}
