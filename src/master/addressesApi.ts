import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
} from 'express'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import { AddressRefusal } from './addresses/pairs.js'
import { PAIR_LABEL } from './addresses/settings.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'
import type {
  AddressCandidates,
  AddressClaim,
  AddressPair,
  AddressPairs,
  AddressReleased,
  AddressRemoved,
  AddressSpend,
} from '../shared/api/index.js'

/** A query field given once, as text, or undefined. */
function field(req: Request, name: string): string | undefined {
  const value = req.query[name]
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} is given once`)
  return value
}

/** An `AddressRefusal` answers its own status; anything else as every API error. */
const refusals: ErrorRequestHandler = (error, req, res, next) => {
  if (error instanceof AddressRefusal) {
    res.status(error.status).json({ error: error.message })
    return
  }
  apiErrors(error, req, res, next)
}

/**
 * `/api/v2/addresses`: the pool of DNS/IP address pairs. Listing and spend
 * need `testMachines.lease`; candidates, import, labels and removal need
 * `testMachines.manage`. `/api/v2/test-machines/:id/address` claims and
 * releases a machine's pair (`testMachines.lease`, on a machine the caller
 * may reach). Every route checks its permission before it reads the body,
 * looks the machine up or asks DigitalOcean.
 */
export function addressesApi(master: Master): Router {
  const router = Router()
  router.use('/api/v2/addresses', authenticate(master))
  // testMachinesApi, mounted first, has authenticated these already.
  const signedIn = authenticate(master)
  router.use('/api/v2/test-machines/:id/address', (req, res, next) => {
    if (res.locals.actor != null) next()
    else signedIn(req, res, next)
  })
  // The routes answer once the start pass has settled the pool.
  const reconciled: express.RequestHandler = (_req, _res, next) => {
    master.addressPairs.ready().then(() => next(), next)
  }
  router.use('/api/v2/addresses', reconciled)
  router.use('/api/v2/test-machines/:id/address', reconciled)
  router.get(
    '/api/v2/addresses/candidates',
    json(async (req, res): Promise<AddressCandidates> => {
      allow(actorOf(res), 'testMachines.manage')
      return await master.addressPairs.candidates(field(req, 'account'))
    }),
  )
  router.get(
    '/api/v2/addresses/spend',
    json((req, res): AddressSpend => {
      allow(actorOf(res), 'testMachines.lease')
      return master.addressPairs.spend(field(req, 'month'))
    }),
  )
  router.get(
    '/api/v2/addresses',
    json((req, res): AddressPairs => {
      allow(actorOf(res), 'testMachines.lease')
      const available = field(req, 'available')
      if (available != null && !['1', 'true', '0', 'false'].includes(available))
        throw new Error('available is 1 or absent')
      const label = field(req, 'label')
      if (label != null && !PAIR_LABEL.test(label))
        throw new Error('label is an address pair label')
      return master.addressPairs.list(
        available === '1' || available === 'true',
        label,
      )
    }),
  )
  router.put(
    '/api/v2/addresses/:name/labels',
    // The permission is checked before the body is read.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.manage')
      next()
    },
    express.json({ limit: '64kb' }),
    json(
      (req, res): AddressPair =>
        master.addressPairs.setLabels(
          actorOf(res),
          String(req.params.name),
          req.body as unknown,
        ),
    ),
  )
  router.post(
    '/api/v2/addresses',
    // The permission is checked before the body is read.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.manage')
      next()
    },
    express.json({ limit: '64kb' }),
    json(async (req, res): Promise<AddressPairs> => {
      const answer = await master.addressPairs.import(
        actorOf(res),
        req.body as unknown,
      )
      res.status(201)
      return answer
    }),
  )
  router.delete(
    '/api/v2/addresses/:name',
    json((req, res): AddressRemoved => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.manage')
      return master.addressPairs.remove(actor, String(req.params.name))
    }),
  )
  router.post(
    '/api/v2/test-machines/:id/address',
    // The permission is checked before the body is read or the id looked up.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.lease')
      next()
    },
    express.json({ limit: '64kb' }),
    json(async (req, res): Promise<AddressClaim> => {
      const actor = actorOf(res)
      const id = String(req.params.id)
      master.testMachines.access(actor, id)
      const body = (req.body ?? {}) as { name?: unknown }
      if (
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).some((key) => key !== 'name') ||
        (body.name != null &&
          (typeof body.name !== 'string' ||
            body.name === '' ||
            body.name.length > 253))
      )
        throw new Error('A claim is {name?}, name an address pair')
      return await master.addressPairs.claim(
        actor,
        id,
        (body.name ?? undefined) as string | undefined,
      )
    }),
  )
  router.delete(
    '/api/v2/test-machines/:id/address',
    json(async (req, res): Promise<AddressReleased> => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      const id = String(req.params.id)
      master.testMachines.access(actor, id)
      return await master.addressPairs.release(actor, id)
    }),
  )
  router.use('/api/v2/addresses', refusals)
  router.use('/api/v2/test-machines', refusals)
  return router
}
