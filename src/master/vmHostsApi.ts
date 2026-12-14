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
  ProxmoxWanRequest,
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
 * Proxmox), `POST …/templates` (Add template) and `PUT` and `DELETE
 * …/wan/:ip` (its public addresses), all `nodes.change`. All are
 * managers'. A refusal the node makes is its 200 answer with `ok: false`;
 * only what the master refuses before asking it is an HTTP error.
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
  /**
   * An address with an open lease keeps its MAC: the lease is written in the
   * create's transaction, before the node sees the VM.
   */
  const notLeased = (fingerprint: string, name: string, ip: string): void => {
    const holder = master.hostAddresses.leasedTo(fingerprint, ip)
    if (holder != null)
      throw new Conflict(`${ip} of ${name} is leased to ${holder}`)
  }
  /** A set-up Proxmox node's VM host, with its name, for an address change. */
  const wanHost = (
    fingerprint: string,
  ): { host: RemoteVmHost; name: string } => {
    const host = proxmoxHost(fingerprint)
    const named = master.vmHosts.named(fingerprint)!
    if (named.facts.backend !== 'proxmox' || !named.facts.setUp)
      throw new Conflict(
        `${named.name} is not set up for Mason yet: run Set up Proxmox first`,
      )
    return { host, name: named.name }
  }
  router.put(
    `${VM_HOSTS_PATH}/:fingerprint/wan/:ip`,
    json(async (req, res): Promise<ProxmoxStepResult> => {
      allow(actorOf(res), 'nodes.change')
      const fingerprint = String(req.params.fingerprint)
      const { host, name: node } = wanHost(fingerprint)
      const ip = String(req.params.ip)
      const mac = (req.body as Partial<ProxmoxWanRequest> | undefined)?.mac
      if (typeof mac !== 'string' || mac === '' || mac.length > 100)
        // A plain error is a 400.
        throw new Error('mac is the virtual MAC of the address')
      const facts = master.vmHosts.facts(fingerprint)
      const listed =
        facts?.backend === 'proxmox'
          ? facts.wan?.addresses.find((entry) => entry.ip === ip)
          : undefined
      if (listed != null && listed.mac !== mac.toLowerCase())
        notLeased(fingerprint, node, ip)
      // The node sees only its own addresses: one address, and one MAC,
      // belongs to one VM host.
      for (const other of master.vmHosts.hosts()) {
        if (other.fingerprint === fingerprint) continue
        const facts = master.vmHosts.facts(other.fingerprint)
        const addresses =
          facts?.backend === 'proxmox' ? (facts.wan?.addresses ?? []) : []
        if (addresses.some((entry) => entry.ip === ip))
          throw new Conflict(`${ip} is a public address of ${other.name}`)
        const same = addresses.find((entry) => entry.mac === mac.toLowerCase())
        if (same != null)
          throw new Conflict(
            `${mac} is the virtual MAC of ${same.ip} on ${other.name}`,
          )
      }
      return await host.setWan(ip, mac)
    }),
  )
  router.delete(
    `${VM_HOSTS_PATH}/:fingerprint/wan/:ip`,
    json(async (req, res): Promise<ProxmoxStepResult> => {
      allow(actorOf(res), 'nodes.change')
      const fingerprint = String(req.params.fingerprint)
      const { host, name: node } = wanHost(fingerprint)
      const ip = String(req.params.ip)
      notLeased(fingerprint, node, ip)
      return await host.setWan(ip, null)
    }),
  )
  router.use(VM_HOSTS_PATH, apiErrors)
  return router
}
