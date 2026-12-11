import express, { Router } from 'express'
import {
  actorOf,
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
} from './api.js'
import type {
  ProxmoxStepResult,
  TartInstallResult,
  VmHostView,
} from '../shared/api/vmHosts.js'
import { VM_HOSTS_PATH } from '../shared/api/vmHosts.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'
import type { RemoteVmHost } from './vmhosts.js'

/** A Proxmox name: a storage, a bridge or a distribution. */
const PROXMOX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * `/api/v2/cloud/vm-hosts`: the nodes that host VMs, with what each has
 * free (`nodes.read`); `POST …/:fingerprint/tart`, which installs Tart
 * there, Homebrew first; and on a Proxmox node `POST …/proxmox` (Set up
 * Proxmox) and `POST …/templates` (Add template), all `nodes.change`.
 * All are managers'.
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
  /** An online Proxmox node's VM host, else the reason it is not. */
  const proxmoxHost = (fingerprint: string): RemoteVmHost => {
    const host = master.vmHosts.get(fingerprint)
    if (host == null) throw new NotFound(`No VM host ${fingerprint}`)
    if (master.vmHosts.facts(fingerprint)?.backend !== 'proxmox')
      throw new Conflict(`${fingerprint} is not a Proxmox node`)
    if (master.registry.link(fingerprint) == null)
      throw new Conflict(`${fingerprint} is offline`)
    return host
  }
  const name = (body: unknown, field: string): string => {
    const value = (body as Record<string, unknown> | undefined)?.[field]
    if (typeof value !== 'string' || !PROXMOX_NAME.test(value))
      // A plain error is a 400.
      throw new Error(`${field} is a Proxmox name`)
    return value
  }
  router.post(
    `${VM_HOSTS_PATH}/:fingerprint/proxmox`,
    json(async (req, res): Promise<ProxmoxStepResult> => {
      allow(actorOf(res), 'nodes.change')
      const host = proxmoxHost(String(req.params.fingerprint))
      return await host.proxmoxSetup(
        name(req.body, 'storage'),
        name(req.body, 'bridge'),
      )
    }),
  )
  router.post(
    `${VM_HOSTS_PATH}/:fingerprint/templates`,
    json(async (req, res): Promise<ProxmoxStepResult> => {
      allow(actorOf(res), 'nodes.change')
      const host = proxmoxHost(String(req.params.fingerprint))
      return await host.proxmoxTemplate(name(req.body, 'distro'))
    }),
  )
  router.use(VM_HOSTS_PATH, apiErrors)
  return router
}
