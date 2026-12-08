import express, { Router, type ErrorRequestHandler } from 'express'
import { TEST_STORAGE_PATH } from '../shared/api/testStorage.js'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import { LABEL } from './machines/bootstrap.js'
import type { Master } from './runtime.js'
import { TestStorageUnavailable, TestStorageUpstream } from './testStorage.js'

/**
 * `/api/v2/test-storage`: private test Spaces, each with a key scoped to
 * it. `POST` makes one and answers its key's secret once; `GET` lists the
 * caller's (every one for `testStorage.admin`), `?deleted=1` adding those
 * deleted in the last 30 days and `?label=<l>` keeping those labelled `l`; `GET …/:name` reads one; `PUT …/:name/cors`
 * changes or clears its CORS; `DELETE …/:name` revokes its key, then
 * empties and deletes it in the background (202).
 */
export function testStorageApi(master: Master): Router {
  const router = Router()
  router.use(
    TEST_STORAGE_PATH,
    express.json({ limit: '64kb' }),
    authenticate(master),
  )
  router.post(TEST_STORAGE_PATH, (req, res, next) => {
    master.testStorage.create(actorOf(res), req.body).then((created) => {
      res.status(201).json(created)
    }, next)
  })
  router.get(
    TEST_STORAGE_PATH,
    json((req, res) => {
      const label = req.query.label
      if (label != null && (typeof label !== 'string' || !LABEL.test(label)))
        throw new Error(
          'label is one label: 1 to 60 letters, digits, colons, hyphens or underscores',
        )
      return {
        spaces: master.testStorage.list(actorOf(res), {
          deleted: req.query.deleted === '1' || req.query.deleted === 'true',
          ...(label == null ? {} : { label }),
        }),
      }
    }),
  )
  router.get(
    `${TEST_STORAGE_PATH}/:name`,
    json((req, res) =>
      master.testStorage.get(actorOf(res), String(req.params.name)),
    ),
  )
  router.put(`${TEST_STORAGE_PATH}/:name/cors`, (req, res, next) => {
    master.testStorage
      .setCors(actorOf(res), String(req.params.name), req.body)
      .then((space) => {
        res.json(space)
      }, next)
  })
  router.delete(`${TEST_STORAGE_PATH}/:name`, (req, res, next) => {
    try {
      res
        .status(202)
        .json(master.testStorage.delete(actorOf(res), String(req.params.name)))
    } catch (error) {
      next(error)
    }
  })
  const upstream: ErrorRequestHandler = (error, req, res, next) => {
    if (error instanceof TestStorageUpstream)
      res.status(502).json({ error: error.message })
    else if (error instanceof TestStorageUnavailable)
      res.status(503).json({ error: error.message })
    else apiErrors(error, req, res, next)
  }
  router.use(TEST_STORAGE_PATH, upstream)
  return router
}
