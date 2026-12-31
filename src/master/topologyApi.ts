import { Router } from 'express'
import type { Topology, TopologyLoad } from '../shared/api/index.js'
import { TOPOLOGY_PATH } from '../shared/api/index.js'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import type { Master } from './runtime.js'
import { topology, topologyLoad } from './topology.js'

/** `GET /api/v2/topology` and its `/load`, with `nodes.read`; `version` is the Mason the master runs. */
export function topologyApi(master: Master, version: string): Router {
  const router = Router()
  router.use(TOPOLOGY_PATH, authenticate(master))
  router.get(
    TOPOLOGY_PATH,
    json((_req, res): Topology => topology(master, actorOf(res), version)),
  )
  router.get(
    `${TOPOLOGY_PATH}/load`,
    json(
      (req, res): TopologyLoad => topologyLoad(master, actorOf(res), req.query),
    ),
  )
  router.use(TOPOLOGY_PATH, apiErrors)
  return router
}
