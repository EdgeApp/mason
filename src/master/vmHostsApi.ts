import express, { Router } from 'express'
import {
  actorOf,
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
} from './api.js'
import type { TartInstallResult, VmHostView } from '../shared/api/vmHosts.js'
import { VM_HOSTS_PATH } from '../shared/api/vmHosts.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'

/**
 * `/api/v2/cloud/vm-hosts`: the nodes that host VMs, with what each has
 * free (`nodes.read`), and `POST …/:fingerprint/tart`, which installs Tart
 * there, Homebrew first (`nodes.change`). Both are managers'.
 */
export function vmHostsApi(master: Master): Router {
  const router = Router()
  router.use(
    VM_HOSTS_PATH,
    express.json({ limit: '64kb' }),
    authenticate(master),
  )
  router.get(
    VM_HOSTS_PATH,
    json(async (_req, res): Promise<VmHostView[]> => {
      allow(actorOf(res), 'nodes.read')
      return await master.vmHosts.list()
    }),
  )
  router.post(
    `${VM_HOSTS_PATH}/:fingerprint/tart`,
    json(async (req, res): Promise<TartInstallResult> => {
      allow(actorOf(res), 'nodes.change')
      const fingerprint = String(req.params.fingerprint)
      const host = master.vmHosts.get(fingerprint)
      if (host == null) throw new NotFound(`No VM host ${fingerprint}`)
      if (master.vmHosts.facts(fingerprint)?.backend !== 'tart')
        throw new Conflict(`${fingerprint} is not a Mac`)
      if (master.registry.link(fingerprint) == null)
        throw new Conflict(`${fingerprint} is offline`)
      return await host.installTart()
    }),
  )
  router.use(VM_HOSTS_PATH, apiErrors)
  return router
}
