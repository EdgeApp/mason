import express, { Router, type Request } from 'express'
import { actorOf, apiErrors, authenticate, json } from './api.js'
import {
  listPlatforms,
  noneAnswered,
  NoPlatform,
  resolve,
  type PlatformRequest,
} from './machines/catalog.js'
import type { TestMachinesSetting } from './machines/settings.js'
import { parseRange } from './machines/versions.js'
import { allow } from './permissions.js'
import type { Master } from './runtime.js'
import type {
  TestMachinePlatforms,
  TestMachinePlatformsRefusal,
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
 * `/api/v2/test-machines`: machines asked for by platform, never by
 * provider. Its own body parser reads bodies up to 8 MB (a 1 MiB init
 * script, escaped), before `masterApi`'s 1 MB one, so it is mounted first.
 * Every route checks its permission before it reads anything else.
 */
export function testMachinesApi(master: Master): Router {
  const router = Router()
  router.use(
    '/api/v2/test-machines',
    express.json({ limit: '8mb' }),
    authenticate(master),
  )
  router.get(
    '/api/v2/test-machines/platforms',
    json(async (req, res): Promise<TestMachinePlatforms | undefined> => {
      allow(actorOf(res), 'testMachines.lease')
      const request = platformRequest(req)
      const gathered = await master.machineProviders.gather()
      try {
        if (gathered.asked > 0 && gathered.answered.length === 0)
          throw new Refusal(502, {
            error: noneAnswered(gathered.failed),
            failed: gathered.failed,
          })
        const answer: TestMachinePlatforms = {
          platforms: listPlatforms(gathered),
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
  router.use('/api/v2/test-machines', apiErrors)
  return router
}
