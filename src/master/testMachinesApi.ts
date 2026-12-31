import express, { Router, type Request } from 'express'
import { actorOf, apiErrors, authenticate, Conflict, json } from './api.js'
import {
  cpuClassFrom,
  listPlatforms,
  noneAnswered,
  NoPlatform,
  regionOf,
  resolve,
  type PlatformRequest,
} from './machines/catalog.js'
import type { TestMachinesSetting } from './machines/settings.js'
import { spendReport, spendSpan } from './machines/spendReport.js'
import { parseRange } from './machines/versions.js'
import { allow, can } from './permissions.js'
import { requesterName } from './requesters.js'
import { NO_TESTER_POOL } from './machines/providers.js'
import { HolderGone } from './holders.js'
import { MachineRefusal } from './machines/machines.js'
import { BackupFailed } from './backup.js'
import { sshCertHoursOf } from './hostSettings.js'
import { Forbidden } from './roles.js'
import { UNBACKED_CA } from './relay/sshCa.js'
import type { Master } from './runtime.js'
import {
  POOLS_FULL,
  POOLS_FULL_RETRY_SECONDS,
  TEST_MACHINE_SPEND_BY,
} from '../shared/api/testMachines.js'
import { HOLDER_HEADER } from '../shared/api/holders.js'
import type {
  TestMachine,
  TestMachineCpuClass,
  TestMachineLogs,
  TestMachinePlatforms,
  TestMachinePlatformsRefusal,
  TestMachineSpend,
  TestMachineSshCertificate,
} from '../shared/api/index.js'

/** An answer with a status the error mapping has no class for. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: TestMachinePlatformsRefusal,
  ) {
    super(body.error)
  }
}

const OS = /^[a-z][a-z0-9-]{0,39}$/

/** A query field given once, as text, or undefined. */
function field(req: Request, name: string): string | undefined {
  const value = req.query[name]
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} is given once`)
  return value
}

function positive(req: Request, name: string): number | undefined {
  const text = field(req, name)
  if (text == null) return undefined
  const value = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} is a positive whole number`)
  return value
}

function flag(req: Request, name: string): boolean | undefined {
  const text = field(req, name)
  if (text == null) return undefined
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0') return false
  throw new Error(`${name} is true or false`)
}

/** `<os>@<range>` and the minimums and flags, from the platforms route's query. */
export function platformRequest(req: Request): PlatformRequest | undefined {
  const text = field(req, 'request')
  const minimums = {
    minCores: positive(req, 'minCores'),
    minMemoryGb: positive(req, 'minMemoryGb'),
    minDiskGb: positive(req, 'minDiskGb'),
  }
  const flags = {
    lts: flag(req, 'lts'),
    publicIp: flag(req, 'publicIp'),
    addressPair: flag(req, 'addressPair'),
    snapshot: flag(req, 'snapshot'),
  }
  const arch = field(req, 'arch')
  if (text == null) return undefined
  const at = text.indexOf('@')
  const os = at === -1 ? text : text.slice(0, at)
  const version = at === -1 ? '*' : text.slice(at + 1)
  if (!OS.test(os)) throw new Error(`${os} is not a platform name`)
  parseRange(version)
  if (arch != null && !OS.test(arch))
    throw new Error(`${arch} is not an architecture`)
  const out: PlatformRequest = { os, version }
  if (arch != null) out.arch = arch
  for (const [name, value] of Object.entries({ ...minimums, ...flags }))
    if (value != null) (out as unknown as Record<string, unknown>)[name] = value
  return out
}

/**
 * The platforms route's `?region=`, read once for both the listing and a
 * request's resolution: a slug, else 400 `region is a region slug, as sfo3`.
 */
export function regionQuery(req: Request): string | undefined {
  const text = field(req, 'region')
  return text == null ? undefined : regionOf(text)
}

/**
 * The platforms route's `?cpuClass=`, read once for both the listing and a
 * request's resolution: a class, else 400 listing them.
 */
export function cpuClassQuery(req: Request): TestMachineCpuClass | undefined {
  const text = field(req, 'cpuClass')
  return text == null ? undefined : cpuClassFrom(text)
}

/**
 * `/api/v2/test-machines`: machines asked for by platform, never by
 * provider. Create's own body parser reads bodies up to 8 MB (a 1 MiB
 * init script, escaped), before `masterApi`'s 1 MB one, so the router is
 * mounted first. Every route checks its permission before it reads the
 * body or looks the id up.
 */
export function testMachinesApi(master: Master): Router {
  const router = Router()
  router.use('/api/v2/test-machines', authenticate(master))
  // The literal paths come before `/:id`, which would read them as ids.
  router.get(
    '/api/v2/test-machines/platforms',
    json(async (req, res): Promise<TestMachinePlatforms | undefined> => {
      allow(actorOf(res), 'testMachines.lease')
      const request = platformRequest(req)
      const region = regionQuery(req)
      const cpuClass = cpuClassQuery(req)
      if (request != null && region != null) request.region = region
      if (request != null && cpuClass != null) request.cpuClass = cpuClass
      if (request != null && !master.machineProviders.any())
        throw new Conflict(NO_TESTER_POOL)
      const gathered = await master.machineProviders.gather()
      try {
        if (gathered.asked > 0 && gathered.answered.length === 0)
          throw new Refusal(502, {
            error: noneAnswered(gathered.failed),
            failed: gathered.failed,
          })
        const answer: TestMachinePlatforms = {
          platforms: listPlatforms(gathered, region, cpuClass),
          skipped: gathered.answered.reduce(
            (sum, entry) => sum + entry.catalog.skipped,
            0,
          ),
          failed: gathered.failed,
        }
        if (request != null) {
          const setting = master.settings.value('testMachines') as
            | TestMachinesSetting
            | undefined
          try {
            answer.resolution = resolve(
              request,
              gathered,
              setting?.regions ?? [],
            ).answer
          } catch (error) {
            if (!(error instanceof NoPlatform)) throw error
            throw new Refusal(422, {
              error: error.message,
              failed: gathered.failed,
            })
          }
        }
        return answer
      } catch (error) {
        if (!(error instanceof Refusal)) throw error
        res.status(error.status).json(error.body)
        return undefined
      }
    }),
  )
  router.get(
    '/api/v2/test-machines/spend',
    json(async (req, res): Promise<TestMachineSpend> => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      const text = field(req, 'by') ?? 'key'
      const by = TEST_MACHINE_SPEND_BY.find((choice) => choice === text)
      if (by == null) throw new Error('by is key, label or project')
      const limit = positive(req, 'limit')
      const { month, start, end } = spendSpan(
        field(req, 'month'),
        master.database.now(),
      )
      const all = can(actor, 'testMachines.manage')
      const { rows, unread } = await master.cloudSpend.report(start, end)
      return spendReport(rows, by, {
        month,
        limit,
        unread,
        // Nobody else sees the pools' charges, or anyone's but their own.
        ...(all ? {} : { owner: actor.label }),
        ...(all && by === 'project'
          ? { shares: master.pools.projectShares(start, end) }
          : {}),
        nameOf: (owner) => requesterName(master.database.db, owner),
      })
    }),
  )
  router.post(
    '/api/v2/test-machines',
    // The permission is checked before the body is read.
    (_req, res, next) => {
      allow(actorOf(res), 'testMachines.lease')
      next()
    },
    express.json({ limit: '8mb' }),
    json(async (req, res): Promise<TestMachine | undefined> => {
      try {
        // `holderHeaderGate` has refused a malformed one.
        const machine = await master.testMachines.create(
          actorOf(res),
          req.body as unknown,
          req.get(HOLDER_HEADER),
        )
        res.status(201)
        return machine
      } catch (error) {
        if (error instanceof HolderGone) {
          res.status(410).json({ error: error.message, code: error.code })
          return undefined
        }
        if (!(error instanceof MachineRefusal)) throw error
        // Mason keeps no queue: a full pool's client asks again.
        if (error.code === POOLS_FULL)
          res.set('Retry-After', String(POOLS_FULL_RETRY_SECONDS))
        res.status(error.status).json({
          error: error.message,
          ...(error.code == null ? {} : { code: error.code }),
          ...(error.failed == null ? {} : { failed: error.failed }),
        })
        return undefined
      }
    }),
  )
  router.get(
    '/api/v2/test-machines',
    json((req, res): TestMachine[] => {
      const actor = actorOf(res)
      const all = field(req, 'all')
      if (all != null && all !== '1' && all !== 'true' && all !== '0')
        throw new Error('all is 1 or absent')
      const every = all === '1' || all === 'true'
      allow(actor, every ? 'testMachines.manage' : 'testMachines.lease')
      const live = field(req, 'live')
      if (live != null && live !== '1') throw new Error('live is 1 or absent')
      return master.testMachines.list(actor, every, live === '1')
    }),
  )
  router.get(
    '/api/v2/test-machines/:id',
    json((req, res): TestMachine => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      return master.testMachines.get(actor, String(req.params.id))
    }),
  )
  router.get(
    '/api/v2/test-machines/:id/logs',
    json((req, res): TestMachineLogs => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      const text = field(req, 'after') ?? '0'
      if (!/^[0-9]{1,15}$/.test(text))
        throw new Error('after is a chunk number, 0 or more')
      return master.testMachines.logs(
        actor,
        String(req.params.id),
        Number(text),
      )
    }),
  )
  router.delete(
    '/api/v2/test-machines/:id',
    json(async (req, res): Promise<TestMachine> => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      const id = String(req.params.id)
      master.testMachines.access(actor, id)
      const machine = await master.testMachines.destroy(actor, id)
      res.status(202)
      return machine
    }),
  )
  router.post(
    '/api/v2/test-machines/:id/keep',
    json((req, res): TestMachine => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      return master.testMachines.keep(actor, String(req.params.id))
    }),
  )
  router.post(
    '/api/v2/test-machines/:id/ssh-certificate',
    // The permission is checked before the body is read or the id looked up.
    (_req, res, next) => {
      const actor = actorOf(res)
      allow(actor, 'testMachines.lease')
      if (actor.keyId == null)
        throw new Forbidden('SSH certificates are for API keys')
      next()
    },
    express.json({ limit: '64kb' }),
    json(async (req, res): Promise<TestMachineSshCertificate | undefined> => {
      const actor = actorOf(res)
      const id = String(req.params.id)
      const row = master.testMachines.access(actor, id)
      if (row.state !== 'ready' && row.state !== 'init-failed')
        throw new Conflict(
          `Test machine ${id} is ${row.state}; SSH certificates are for ready machines`,
        )
      const publicKey = (req.body as { publicKey?: unknown } | undefined)
        ?.publicKey
      if (
        typeof publicKey !== 'string' ||
        publicKey.length > 1000 ||
        !/^ssh-ed25519 [A-Za-z0-9+/=]+( [^\r\n]*)?\s*$/.test(publicKey)
      )
        throw new Error('publicKey is an ssh-ed25519 public key line')
      let issued
      try {
        issued = await master.sshCa.issue({
          actor,
          machine: id,
          publicKey: publicKey.trim(),
          hours: sshCertHoursOf(master.settings.value('cluster')),
        })
      } catch (error) {
        if (!(error instanceof BackupFailed)) throw error
        res.status(502).json({
          error: `The SSH CA could not be backed up, so it was not made: ${error.message}`,
        })
        return undefined
      }
      master.relay.certificateIssued(issued)
      const ca = master.sshCa.stored()!
      const warning = master.sshCa.notice()
      return {
        certificate: issued.certificate,
        serial: issued.serial,
        validAfter: issued.validAfter,
        validBefore: issued.validBefore,
        user: id,
        relayHostKey: ca.hostPublicKey,
        ...(warning == null ? {} : { warning: UNBACKED_CA }),
      }
    }),
  )
  router.use('/api/v2/test-machines', apiErrors)
  return router
}
