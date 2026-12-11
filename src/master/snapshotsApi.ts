import express, { Router, type RequestHandler } from 'express'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import { MachineRefusal } from './machines/machines.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'
import type { TestMachine, TestSnapshot } from '../shared/api/index.js'

/** A query field given once, as text, or undefined. */
function field(value: unknown, name: string): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} is given once`)
  return value
}

/**
 * Snapshots of test machines: `POST /api/v2/test-machines/:id/snapshots`,
 * `POST /api/v2/test-machines/:id/restore`, `/api/v2/snapshots` and
 * `POST /api/v2/snapshots/:id/regions` (a copy to another region).
 * Snapshots are the Mason instance's, so every route needs
 * `testMachines.lease` alone, checked before a body is read or an id
 * looked up; taking one, and restoring a machine from one of its own, also
 * needs the machine (its owner, or a `testMachines.manage` holder).
 * Mounted beside `testMachinesApi`, before `masterApi`.
 */
export function snapshotsApi(master: Master): Router {
  const router = Router()
  const signIn = authenticate(master)
  // The test-machine router signs a request in first when it runs first.
  const signedIn: RequestHandler = (req, res, next) => {
    if (res.locals.actor != null) next()
    else signIn(req, res, next)
  }
  router.use('/api/v2/snapshots', signedIn)
  router.post(
    '/api/v2/test-machines/:id/snapshots',
    signedIn,
    // The permission is checked before the body is read or the id looked up.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.lease')
      next()
    },
    express.json({ limit: '64kb' }),
    json(async (req, res): Promise<TestSnapshot | undefined> => {
      try {
        const snapshot = await master.testSnapshots.take(
          actorOf(res),
          String(req.params.id),
          req.body as unknown,
        )
        res.status(202)
        return snapshot
      } catch (error) {
        // A live snapshot of a VM host's machine, which is copied stopped.
        if (!(error instanceof MachineRefusal)) throw error
        res.status(error.status).json({ error: error.message })
        return undefined
      }
    }),
  )
  router.post(
    '/api/v2/test-machines/:id/restore',
    signedIn,
    // The permission is checked before the body is read or the id looked up.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.lease')
      next()
    },
    express.json({ limit: '64kb' }),
    json((req, res): TestMachine | undefined => {
      try {
        const machine = master.testSnapshots.restore(
          actorOf(res),
          String(req.params.id),
          req.body as unknown,
        )
        res.status(202)
        return machine
      } catch (error) {
        if (!(error instanceof MachineRefusal)) throw error
        res.status(error.status).json({ error: error.message })
        return undefined
      }
    }),
  )
  router.get(
    '/api/v2/snapshots',
    json((req, res): TestSnapshot[] => {
      allow(actorOf(res), 'testMachines.lease')
      const deleted = field(req.query.deleted, 'deleted')
      const machine = field(req.query.machine, 'machine')
      return master.testSnapshots.list({
        ...(machine == null ? {} : { machine }),
        deleted: deleted === '1' || deleted === 'true',
      })
    }),
  )
  router.get(
    '/api/v2/snapshots/:id',
    json((req, res): TestSnapshot => {
      allow(actorOf(res), 'testMachines.lease')
      return master.testSnapshots.get(String(req.params.id))
    }),
  )
  router.post(
    '/api/v2/snapshots/:id/regions',
    // The permission is checked before the body is read or the id looked up.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.lease')
      next()
    },
    express.json({ limit: '64kb' }),
    json(async (req, res): Promise<TestSnapshot | undefined> => {
      try {
        const snapshot = await master.testSnapshots.transfer(
          actorOf(res),
          String(req.params.id),
          req.body as unknown,
        )
        res.status(202)
        return snapshot
      } catch (error) {
        if (!(error instanceof MachineRefusal)) throw error
        res.status(error.status).json({ error: error.message })
        return undefined
      }
    }),
  )
  router.delete(
    '/api/v2/snapshots/:id',
    json((req, res): TestSnapshot => {
      allow(actorOf(res), 'testMachines.lease')
      const snapshot = master.testSnapshots.delete(
        actorOf(res),
        String(req.params.id),
      )
      res.status(202)
      return snapshot
    }),
  )
  router.use(['/api/v2/snapshots', '/api/v2/test-machines'], apiErrors)
  return router
}
