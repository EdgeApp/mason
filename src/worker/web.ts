import { createHash } from 'node:crypto'
import express from 'express'
import { asNumber, asObject, asOptional, asString, asValue } from 'cleaners'
import { LinkError, type Link } from '../link/link.js'
import { engineInfo, type EngineStatus } from '../node/engine.js'
import { nodeInfoRoutes, releaseInfo } from '../node/nodeInfo.js'
import {
  testDevicesRoutes,
  type TestDevicesEngine,
} from '../node/testDevices.js'
import type { Actor } from '../master/roles.js'
import {
  TEST_DEVICES_AUTHENTICATE,
  type TestDevicesAuthAnswer,
} from '../master/testDevicesAuth.js'
import type { WorkerNodeInfo } from '../shared/api/index.js'
import { cliVersionGate, oldestCliVersion } from '../shared/cliVersion.js'
import { roles } from '../shared/permissions.js'
import { version } from '../version.js'

/** How long a worker trusts the master's answer about a key. */
export const KEY_CACHE_MS = 60_000

/** The most keys the master vouched for that a worker remembers at once. */
const KEY_CACHE_LIMIT = 1000

/**
 * The most refusals a worker remembers at once: apart from the keys the
 * master vouched for, so a stream of made-up tokens cannot push those out.
 */
const REFUSAL_CACHE_LIMIT = 100

/** How long a worker waits for its master to answer about a key. */
const KEY_CHECK_TIMEOUT_MS = 15_000

export const MASTER_AWAY =
  'This worker cannot check keys while its master is unreachable'

export const MASTER_SLOW =
  'This worker’s master did not answer its key check in time'

export const MASTER_FAILED =
  'This worker’s master could not check the key; it may run an older Mason than this worker'

/** No answer about a key: the 503's text says why. */
export interface KeyCheckUnavailable {
  unavailable: string
}

const asAnswer = (raw: unknown): TestDevicesAuthAnswer => {
  const answer = raw as { actor?: unknown } | null
  if (answer?.actor != null)
    return asObject({
      actor: asObject({
        role: asValue(...roles),
        keyId: asString,
        label: asString,
        creator: asOptional(asNumber),
      }),
    })(raw)
  return asObject({ error: asString, status: asValue(401, 403) })(raw)
}

export interface WorkerKeyOptions {
  /** The worker's current link to its master; none while it is away. */
  link: () => Link | undefined
  now?: () => number
}

interface Kept {
  answer: TestDevicesAuthAnswer
  at: number
}

/**
 * A worker's API keys, online only: each Bearer token is checked with the
 * master (`testDevices.authenticate`), and its answer kept for 60 s by the
 * token's SHA-256, never the token itself. Concurrent checks of one token
 * share one question. The keys the master vouched for and its refusals are
 * kept apart, each bounded, oldest first out. With no answer kept and none
 * to be had, the request is 503 and says why: the master is away, slow, or
 * answered with an error. P4 replaces this with the replicated key table.
 */
export class WorkerKeys {
  private readonly vouched = new Map<string, Kept>()
  private readonly refused = new Map<string, Kept>()
  private readonly asking = new Map<
    string,
    Promise<TestDevicesAuthAnswer | KeyCheckUnavailable>
  >()
  private readonly now: () => number
  constructor(private readonly options: WorkerKeyOptions) {
    this.now = options.now ?? Date.now
  }

  /** The digests of the tokens whose answers are kept (tests). */
  digests(): string[] {
    return [...this.vouched.keys(), ...this.refused.keys()]
  }

  /** The master's answer for `token`: kept, or asked for; or why there is none. */
  async check(
    token: string,
  ): Promise<TestDevicesAuthAnswer | KeyCheckUnavailable> {
    const digest = createHash('sha256').update(token).digest('hex')
    const now = this.now()
    for (const cache of [this.vouched, this.refused]) {
      const kept = cache.get(digest)
      if (kept == null) continue
      if (now - kept.at < KEY_CACHE_MS) return kept.answer
      cache.delete(digest)
    }
    const pending = this.asking.get(digest)
    if (pending != null) return await pending
    const asked = this.ask(token, digest, now).finally(() =>
      this.asking.delete(digest),
    )
    this.asking.set(digest, asked)
    return await asked
  }

  private async ask(
    token: string,
    digest: string,
    now: number,
  ): Promise<TestDevicesAuthAnswer | KeyCheckUnavailable> {
    const link = this.options.link()
    if (link == null) return { unavailable: MASTER_AWAY }
    let raw: unknown
    try {
      raw = await link.request(
        TEST_DEVICES_AUTHENTICATE,
        { token },
        KEY_CHECK_TIMEOUT_MS,
      )
    } catch (error) {
      const code = error instanceof LinkError ? error.code : undefined
      if (code === 'closed') return { unavailable: MASTER_AWAY }
      if (code === 'timeout') return { unavailable: MASTER_SLOW }
      return { unavailable: MASTER_FAILED }
    }
    let answer: TestDevicesAuthAnswer
    try {
      answer = asAnswer(raw)
    } catch {
      return { unavailable: MASTER_FAILED }
    }
    const [cache, limit] =
      'actor' in answer
        ? [this.vouched, KEY_CACHE_LIMIT]
        : [this.refused, REFUSAL_CACHE_LIMIT]
    cache.set(digest, { answer, at: now })
    while (cache.size > limit) cache.delete(cache.keys().next().value!)
    return answer
  }

  /** Express authentication: a Bearer key only, which puts the key's actor in `res.locals.actor`. */
  authenticate(): express.RequestHandler {
    return (req, res, next) => {
      const match = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')
      if (match == null) {
        res.status(401).json({ error: 'An API key is required' })
        return
      }
      this.check(match[1]!).then(
        (answer) => {
          if ('unavailable' in answer) {
            res.status(503).json({ error: answer.unavailable })
            return
          }
          if ('error' in answer) {
            res.status(answer.status).json({ error: answer.error })
            return
          }
          const actor: Actor = {
            role: answer.actor.role,
            keyId: answer.actor.keyId,
            label: answer.actor.label,
            ...(answer.actor.creator == null
              ? {}
              : { creator: answer.actor.creator }),
          }
          res.locals.actor = actor
          next()
        },
        (error: unknown) => next(error),
      )
    }
  }
}

export interface WorkerWebContext {
  /** The version the worker answers in `GET /api/v2/node` and judges CLIs by; this release's unless a test names another. */
  version?: string
  /** The worker's device engine, for `GET /api/v2/node`. */
  engine?: () => EngineStatus | undefined
  /** The worker's device engine, for `/api/v2/test-devices`. */
  testDevices?: () => TestDevicesEngine | undefined
  /** The worker's current link to its master. */
  link: () => Link | undefined
  /** The key check; one is made from `link` when not given. */
  keys?: WorkerKeys
}

/** The worker's `GET /api/v2/node`. */
export function workerNodeInfo(context: WorkerWebContext): WorkerNodeInfo {
  const running = context.version ?? version
  return {
    role: 'worker',
    version: running,
    state: context.link() == null ? 'waitingForMaster' : 'ok',
    ...releaseInfo(),
    cli: { oldest: oldestCliVersion(running) },
    ...engineInfo(context.engine?.()),
  }
}

/**
 * A worker's own HTTPS listener (`masond worker --port`, 9320 by default):
 * `GET /api/v2/node`, anonymous, and the device engine's
 * `/api/v2/test-devices` for API keys its master vouches for. No web page
 * and no sign-in; every other path is 404.
 */
export function workerApp(context: WorkerWebContext): express.Express {
  const keys = context.keys ?? new WorkerKeys({ link: context.link })
  const app = express()
  app.disable('x-powered-by')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    next()
  })
  app.use(nodeInfoRoutes(() => workerNodeInfo(context)))
  app.use(cliVersionGate('worker', context.version ?? version))
  app.use(
    testDevicesRoutes({
      engine: () => context.testDevices?.(),
      authenticate: keys.authenticate(),
    }),
  )
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' })
  })
  return app
}
