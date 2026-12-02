import express, { Router } from 'express'
import {
  OPENSEARCH_CHECK_PATH,
  OPENSEARCH_STATUS_PATH,
  type OpenSearchCheckResult,
  type OpenSearchStatus,
} from '../../shared/api/logShipping.js'
import { actorOf, apiErrors, authenticate, json } from '../api.js'
import { allow } from '../permissions.js'
import type { Master } from '../runtime.js'

/**
 * The OpenSearch log store's routes, master only: its status for anyone who
 * reads settings, and a connection check for administrators. Connecting and
 * disconnecting are `PUT /api/v2/settings/logShipping`.
 */
export function openSearchApi(master: Master): Router {
  const router = Router()
  router.use(
    OPENSEARCH_STATUS_PATH,
    express.json({ limit: '64kb' }),
    authenticate(master),
  )
  router.get(
    OPENSEARCH_STATUS_PATH,
    json((_req, res): OpenSearchStatus => {
      allow(actorOf(res), 'settings.read')
      return master.logShipping.status()
    }),
  )
  router.post(
    OPENSEARCH_CHECK_PATH,
    json(
      async (req, res): Promise<OpenSearchCheckResult> =>
        await master.logShipping.check(actorOf(res), req.body),
    ),
  )
  router.use(OPENSEARCH_STATUS_PATH, apiErrors)
  return router
}
