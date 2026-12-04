import {
  Router,
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
} from 'express'
import { LOGS_PATH } from '../../shared/api/logs.js'
import { actorOf, apiErrors, json } from '../api.js'
import { allow } from '../permissions.js'
import type { Actor } from '../roles.js'
import type { LogService } from './ingest.js'
import { LogReadError, type SystemLogQuery } from './store.js'
import { StoreUnavailable } from './openSearch/openSearchStore.js'
import { BadCursor } from './openSearch/query.js'
import type {
  DeviceCommandQuery,
  DeviceCommandRecord,
  LogStoreStatus,
  SshSessionQuery,
} from './types.js'

/** A page's size when the query names none. */
export const DEFAULT_LIMIT = 100

const KINDS: ReadonlyArray<DeviceCommandRecord['kind']> = [
  'command',
  'step',
  'flow',
  'install',
  'lease',
]
const RESULTS: ReadonlyArray<DeviceCommandRecord['result']> = [
  'ok',
  'failed',
  'unsure',
  'refused',
]
const SOURCES = ['masond', 'engine'] as const

const UNITS: Record<string, number> = {
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000,
}

/**
 * A `since` or `until`: an ISO 8601 time, or a span back from now (`30m`,
 * `2h`, `7d`); ms since the epoch.
 */
export function asLogTime(raw: string, now: number = Date.now()): number {
  const relative = /^(\d{1,6})([mhd])$/.exec(raw)
  if (relative != null) return now - Number(relative[1]) * UNITS[relative[2]!]!
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(raw))
    throw new Error('not a time')
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) throw new Error('not a time')
  return ms
}

/**
 * Strict query parsing: only the named fields, each given once as text;
 * an unknown or malformed one is refused with what was wrong.
 */
function fields(
  query: Request['query'],
  allowed: readonly string[],
  now: number,
): {
  text(name: string, max?: number): string | undefined
  oneOf<T extends string>(name: string, values: readonly T[]): T | undefined
  time(name: string): number | undefined
  limit(): number
} {
  for (const name of Object.keys(query))
    if (!allowed.includes(name))
      throw new Error(`Unknown query field ${name.slice(0, 40)}`)
  const raw = (name: string): string | undefined => {
    const value = query[name]
    if (value == null) return undefined
    if (typeof value !== 'string') throw new Error(`Give ${name} once, as text`)
    return value
  }
  return {
    text: (name, max = 300): string | undefined => {
      const value = raw(name)
      if (value == null) return undefined
      if (value === '' || value.length > max || /[\0-\x1f]/.test(value))
        throw new Error(`Invalid ${name}`)
      return value
    },
    oneOf: <T extends string>(
      name: string,
      values: readonly T[],
    ): T | undefined => {
      const value = raw(name)
      if (value == null) return undefined
      if (!(values as readonly string[]).includes(value))
        throw new Error(`Invalid ${name}: one of ${values.join(', ')}`)
      return value as T
    },
    time: (name): number | undefined => {
      const value = raw(name)
      if (value == null) return undefined
      try {
        return asLogTime(value, now)
      } catch {
        throw new Error(
          `Invalid ${name}: an ISO 8601 time or a span such as 30m, 2h or 7d`,
        )
      }
    },
    limit: (): number => {
      const value = raw('limit')
      if (value == null) return DEFAULT_LIMIT
      const limit = /^\d{1,4}$/.test(value) ? Number(value) : NaN
      if (!(limit >= 1 && limit <= 1000))
        throw new Error('Invalid limit: 1 to 1000')
      return limit
    },
  }
}

const optional = <K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> =>
  value == null ? {} : ({ [key]: value } as Record<K, V>)

/** `GET /api/v2/logs/device-commands`'s query. */
export function asDeviceCommandQuery(
  query: Request['query'],
  now: number = Date.now(),
): DeviceCommandQuery {
  const f = fields(
    query,
    [
      'device',
      'principal',
      'lease',
      'node',
      'kind',
      'flow',
      'result',
      'since',
      'until',
      'before',
      'limit',
    ],
    now,
  )
  return {
    ...optional('device', f.text('device')),
    ...optional('principal', f.text('principal')),
    ...optional('lease', f.text('lease')),
    ...optional('node', f.text('node', 64)),
    ...optional('kind', f.oneOf('kind', KINDS)),
    ...optional('flow', f.text('flow')),
    ...optional('result', f.oneOf('result', RESULTS)),
    ...optional('since', f.time('since')),
    ...optional('until', f.time('until')),
    ...optional('before', f.text('before', 1024)),
    limit: f.limit(),
  }
}

/** `GET /api/v2/logs/ssh-sessions`'s query. */
export function asSshSessionQuery(
  query: Request['query'],
  now: number = Date.now(),
): SshSessionQuery {
  const f = fields(
    query,
    ['principal', 'machine', 'open', 'since', 'until', 'before', 'limit'],
    now,
  )
  const open = f.oneOf('open', ['true', 'false'] as const)
  return {
    ...optional('principal', f.text('principal')),
    ...optional('machine', f.text('machine')),
    ...(open === 'true' ? { open: true } : {}),
    ...optional('since', f.time('since')),
    ...optional('until', f.time('until')),
    ...optional('before', f.text('before', 1024)),
    limit: f.limit(),
  }
}

/** `GET /api/v2/logs/system`'s query: `node` is required. */
export function asSystemLogQuery(
  query: Request['query'],
  now: number = Date.now(),
): SystemLogQuery {
  const f = fields(
    query,
    ['node', 'source', 'q', 'since', 'until', 'before', 'limit'],
    now,
  )
  const node = f.text('node', 64)
  if (node == null) throw new Error('node is required: a mesh name')
  return {
    node,
    ...optional('source', f.oneOf('source', SOURCES)),
    ...optional('q', f.text('q', 1000)),
    ...optional('since', f.time('since')),
    ...optional('until', f.time('until')),
    ...optional('before', f.text('before', 1024)),
    limit: f.limit(),
  }
}

/** Every log route needs both: the device list, and the audit log itself. */
function allowLogs(actor: Actor): void {
  allow(actor, 'testDevices.read')
  allow(actor, 'audit.read')
}

/** `GET /api/v2/logs/status`'s answer. */
export type LogsStatus = LogStoreStatus & {
  outbox: { master: number }
  systemSource: 'link' | 'opensearch'
}

/**
 * `/api/v2/logs`, on the master: device commands and SSH sessions from the
 * active store, system lines from the active system-log source (only
 * through `LogService.systemLines`), and the store's status. Every route
 * needs `testDevices.read` and `audit.read`; a host forwards them.
 */
export function logsApi(master: {
  logs: LogService
  authenticate: RequestHandler
  now?: () => number
}): Router {
  const router = Router()
  const now = (): number => (master.now ?? Date.now)()
  router.use(LOGS_PATH, master.authenticate)
  router.get(
    `${LOGS_PATH}/device-commands`,
    json(async (req, res) => {
      allowLogs(actorOf(res))
      return await master.logs
        .activeStore()
        .deviceCommands(asDeviceCommandQuery(req.query, now()))
    }),
  )
  router.get(
    `${LOGS_PATH}/ssh-sessions`,
    json(async (req, res) => {
      allowLogs(actorOf(res))
      return await master.logs
        .activeStore()
        .sshSessions(asSshSessionQuery(req.query, now()))
    }),
  )
  router.get(
    `${LOGS_PATH}/system`,
    json(async (req, res) => {
      allowLogs(actorOf(res))
      return await master.logs.systemLines(asSystemLogQuery(req.query, now()))
    }),
  )
  router.get(
    `${LOGS_PATH}/status`,
    json(async (req, res): Promise<LogsStatus> => {
      allowLogs(actorOf(res))
      fields(req.query, [], now())
      return {
        ...(await master.logs.activeStore().status()),
        outbox: { master: master.logs.outbox.count() },
        systemSource: master.logs.systemSourceKind() ?? 'link',
      }
    }),
  )
  router.use(LOGS_PATH, ((error, req, res, next) => {
    if (error instanceof LogReadError) {
      res.status(error.status).json({ error: error.message })
      return
    }
    // P8's OpenSearch store: unreachable is 503, a cursor it did not make 400.
    if (error instanceof StoreUnavailable || error instanceof BadCursor) {
      res
        .status(error instanceof BadCursor ? 400 : 503)
        .json({ error: error.message })
      return
    }
    apiErrors(error, req, res, next)
  }) as ErrorRequestHandler)
  return router
}
