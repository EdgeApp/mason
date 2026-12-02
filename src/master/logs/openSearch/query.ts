import type {
  DeviceCommandQuery,
  Page,
  SshSessionQuery,
  SystemLogQuery,
} from '../store.js'
import type { SearchResult } from './client.js'

// The store's queries as OpenSearch `bool` filters, newest first, with an
// opaque `search_after` cursor.

/** A cursor this store did not make; the API answers it with 400. */
export class BadCursor extends Error {
  constructor() {
    super('The cursor is not one this log store made')
    this.name = 'BadCursor'
  }
}

/** base64url of the last hit's sort values, `[time, id]`. */
export function encodeCursor(sort: unknown[]): string {
  return Buffer.from(JSON.stringify(sort)).toString('base64url')
}

/** The sort values a cursor holds; throws BadCursor for anything else. */
export function decodeCursor(cursor: string): [number, string] {
  let value: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new BadCursor()
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new BadCursor()
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'number' ||
    !Number.isFinite(value[0]) ||
    typeof value[1] !== 'string'
  )
    throw new BadCursor()
  return [value[0], value[1]]
}

/** `q` as a wildcard value matching it anywhere: `*`, `?` and `\` escaped. */
export function containsPattern(q: string): string {
  return `*${q.replace(/[\\*?]/g, (c) => `\\${c}`)}*`
}

/** An OpenSearch search body. */
export interface SearchBody {
  size: number
  sort: Array<Record<string, { order: 'desc' }>>
  query: { bool: { filter: unknown[]; must_not?: unknown[] } }
  search_after?: [number, string]
  track_total_hits: false
}

function term(field: string, value: string | undefined): unknown[] {
  return value == null ? [] : [{ term: { [field]: value } }]
}

function range(field: string, since?: number, until?: number): unknown[] {
  if (since == null && until == null) return []
  return [
    {
      range: {
        [field]: {
          ...(since == null ? {} : { gte: since }),
          ...(until == null ? {} : { lte: until }),
          format: 'epoch_millis',
        },
      },
    },
  ]
}

function body(
  time: string,
  limit: number,
  before: string | undefined,
  filter: unknown[],
  mustNot: unknown[] = [],
): SearchBody {
  return {
    size: limit + 1,
    sort: [{ [time]: { order: 'desc' } }, { id: { order: 'desc' } }],
    query: {
      bool: { filter, ...(mustNot.length === 0 ? {} : { must_not: mustNot }) },
    },
    ...(before == null ? {} : { search_after: decodeCursor(before) }),
    track_total_hits: false,
  }
}

/** `GET /api/v2/logs/device-commands`'s query. */
export function deviceCommandSearch(query: DeviceCommandQuery): SearchBody {
  return body('at', query.limit, query.before, [
    ...term('deviceId', query.device),
    ...term('principal', query.principal),
    ...term('leaseId', query.lease),
    ...term('node', query.node),
    ...term('kind', query.kind),
    ...term('flowId', query.flow),
    ...term('result', query.result),
    ...range('at', query.since, query.until),
  ])
}

/** `GET /api/v2/logs/ssh-sessions`'s query. */
export function sshSessionSearch(query: SshSessionQuery): SearchBody {
  const ended = { exists: { field: 'end' } }
  return body(
    'start',
    query.limit,
    query.before,
    [
      ...term('principal', query.principal),
      ...term('machine', query.machine),
      ...range('start', query.since, query.until),
      ...(query.open === false ? [ended] : []),
    ],
    query.open === true ? [ended] : [],
  )
}

/** `GET /api/v2/logs/system`'s query. */
export function systemLineSearch(query: SystemLogQuery): SearchBody {
  return body('at', query.limit, query.before, [
    ...term('node', query.node),
    ...term('source', query.source),
    ...(query.q == null || query.q === ''
      ? []
      : [{ wildcard: { 'text.raw': { value: containsPattern(query.q) } } }]),
    ...range('at', query.since, query.until),
  ])
}

/** A page from `limit + 1` hits: the extra one only says there is a next page. */
export function pageOf<T>(result: SearchResult<T>, limit: number): Page<T> {
  const hits = result.hits.hits
  const records = hits.slice(0, limit).map((hit) => hit._source)
  const last = hits[limit - 1]
  return hits.length > limit && last?.sort != null
    ? { records, next: encodeCursor(last.sort) }
    : { records }
}
