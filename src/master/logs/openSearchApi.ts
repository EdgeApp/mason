import express, { Router } from 'express'
import {
  OPENSEARCH_CHECK_PATH,
  OPENSEARCH_OPTIONS_PATH,
  OPENSEARCH_PROVISION_PATH,
  OPENSEARCH_PROVISIONED_PATH,
  OPENSEARCH_STATUS_PATH,
  type OpenSearchCheckResult,
  type OpenSearchOptions,
  type OpenSearchStatus,
} from '../../shared/api/logShipping.js'
import {
  actorOf,
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
} from '../api.js'
import { allow } from '../permissions.js'
import type { Master } from '../runtime.js'
import { ProvisionRefused } from './openSearch/provision.js'

/** A Provisioner refusal as the status apiErrors answers. */
function refusal(error: unknown): unknown {
  if (!(error instanceof ProvisionRefused)) return error
  if (error.status === 404) return new NotFound(error.message)
  if (error.status === 409) return new Conflict(error.message)
  return new Error(error.message)
}

/**
 * The OpenSearch log store's routes, master only: its status for anyone who
 * reads settings; a connection check, and Create on DigitalOcean's options,
 * create and delete, for administrators. Connecting and disconnecting are
 * `PUT /api/v2/settings/logShipping`.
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
  router.get(
    OPENSEARCH_OPTIONS_PATH,
    json(async (req, res): Promise<OpenSearchOptions> => {
      try {
        return await master.logShipping.provisioner.options(
          actorOf(res),
          req.query.account,
        )
      } catch (error) {
        throw refusal(error)
      }
    }),
  )
  router.post(OPENSEARCH_PROVISION_PATH, (req, res, next) => {
    master.logShipping.provisioner.start(actorOf(res), req.body).then(
      (status) => {
        res.status(202).json(status)
      },
      (error: unknown) => {
        next(refusal(error))
      },
    )
  })
  router.delete(OPENSEARCH_PROVISIONED_PATH, (req, res, next) => {
    master.logShipping.provisioner.delete(actorOf(res), req.body).then(
      () => {
        res.status(204).end()
      },
      (error: unknown) => {
        next(refusal(error))
      },
    )
  })
  router.use(OPENSEARCH_STATUS_PATH, apiErrors)
  return router
}
