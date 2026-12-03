import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
} from 'express'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import { AddressRefusal } from './addresses/pairs.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'
import type {
  AddressCandidates,
  AddressPairs,
  AddressRemoved,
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
 * `/api/v2/addresses`: the pool of DNS/IP address pairs. Listing needs
 * `testMachines.lease`; candidates, import and removal need
 * `testMachines.manage`. Every route checks its permission before it reads
 * the body or asks DigitalOcean.
 */
export function addressesApi(master: Master): Router {
  const router = Router()
  router.use('/api/v2/addresses', authenticate(master))
  router.get(
    '/api/v2/addresses/candidates',
    json(async (req, res): Promise<AddressCandidates> => {
      allow(actorOf(res), 'testMachines.manage')
      return await master.addressPairs.candidates(field(req, 'account'))
    }),
  )
  router.get(
    '/api/v2/addresses',
    json((req, res): AddressPairs => {
      allow(actorOf(res), 'testMachines.lease')
      const available = field(req, 'available')
      if (available != null && !['1', 'true', '0', 'false'].includes(available))
        throw new Error('available is 1 or absent')
      return master.addressPairs.list(available === '1' || available === 'true')
    }),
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
  router.use('/api/v2/addresses', refusals)
  return router
}
