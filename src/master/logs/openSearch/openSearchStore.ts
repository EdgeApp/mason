import { createHash } from 'node:crypto'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
  SystemLogLine,
} from '../../../shared/api/logs.js'
import {
  LogReadError,
  type DeviceCommandQuery,
  type LogStore,
  type LogStoreStatus,
  type Page,
  type SshSessionQuery,
  type SystemLogQuery,
  type SystemLogSource,
} from '../store.js'
import type { OutboxRow } from '../types.js'
import {
  OpenSearchError,
  type BulkItem,
  type OpenSearchClient,
} from './client.js'
import {
  checkIndexPrefix,
  dayStart,
  firstKeptDay,
  indexName,
  parseIndexName,
  STREAM_INDEX,
  streamPattern,
  streamPatterns,
} from './indices.js'
import {
  deviceCommandSearch,
  pageOf,
  sshSessionSearch,
  systemLineSearch,
} from './query.js'

// The OpenSearch log store: acknowledged bulk writes into daily indices,
// filtered reads newest first with a cursor, and a prune by index day. System
// lines are read through OpenSearchSystemSource, P7's SystemLogSource.

/** OpenSearch cannot take or answer a request now; the drain keeps the rows, the API answers 503. */
export class StoreUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoreUnavailable'
  }
}

/** The message for a failed OpenSearch request. */
function unavailableText(error: unknown): string {
  if (error instanceof OpenSearchError && error.kind === 'auth')
    return `OpenSearch refused Mason's credentials: ${error.message}`
  if (error instanceof OpenSearchError && error.kind === 'refused')
    return `OpenSearch refused the request: ${error.message}`
  return `OpenSearch is unreachable: ${(error as Error).message}`
}

/** Runs an OpenSearch request, turning its failure into StoreUnavailable. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof OpenSearchError)
      throw new StoreUnavailable(unavailableText(error))
    throw error
  }
}

export interface OpenSearchStoreOptions {
  client: OpenSearchClient
  prefix: string
  /** The retention now: `logShipping.retentionDays`. */
  retentionDays: () => number
  /** The clock; `Date.now` by default. */
  now?: () => number
}

/** A row ready to index: where it goes and its source. */
interface Prepared {
  row: OutboxRow
  index: string
  /** The record's day, ms. */
  at: number
  source?: Record<string, unknown>
  /** Why the row cannot be indexed at all. */
  invalid?: string
}

/** The time a row's index day comes from: `start` for SSH sessions, else `at`. */
function recordTime(row: OutboxRow, source: Record<string, unknown>): number {
  const field = row.stream === 'ssh_session' ? source.start : source.at
  const parsed = typeof field === 'string' ? Date.parse(field) : NaN
  return Number.isNaN(parsed) ? row.at : parsed
}

/** OpenSearch's limit on a document `_id`; a longer or empty one fails the whole `_bulk` request. */
const MAX_ID_BYTES = 512

/** Why a row can never be indexed, before OpenSearch is asked (P7 D8, D10). */
function invalidRow(
  row: OutboxRow,
  record: Record<string, unknown>,
): string | undefined {
  const bytes = Buffer.byteLength(row.id, 'utf8')
  if (bytes === 0 || bytes > MAX_ID_BYTES)
    return `the id is ${bytes} bytes, not 1 to ${MAX_ID_BYTES}`
  if (row.stream === 'device_command' && record.id !== row.id)
    return "the record's id is not the row's id"
  return undefined
}

/** A refused row's `_id` in `<prefix>-rejected-*`, within OpenSearch's limit. */
function rejectedId(row: OutboxRow): string {
  const id = `${row.stream}:${row.id}`
  return Buffer.byteLength(id, 'utf8') <= MAX_ID_BYTES
    ? id
    : `${row.stream}:sha256:${createHash('sha256').update(row.id).digest('hex')}`
}

const indexed = (item: BulkItem): boolean =>
  item.status === 200 || item.status === 201
/**
 * The store failing, not the row: credentials or a permission refused, an
 * index missing or blocked, OpenSearch busy or failing. Any other 4xx item (a
 * 400 mapping or parse error) is the row's own values.
 */
const storeFailure = (item: BulkItem): boolean =>
  item.status === 401 ||
  item.status === 403 ||
  item.status === 404 ||
  item.status === 429 ||
  item.status >= 500

export class OpenSearchLogStore implements LogStore {
  readonly kind = 'opensearch' as const
  readonly client: OpenSearchClient
  readonly prefix: string
  /**
   * Rows this store refused and dropped since it was made: ones OpenSearch
   * refused for their own values and ones it could never send (P7 D8, D10).
   * Each is kept in `<prefix>-rejected-*` when OpenSearch takes the copy.
   */
  rejectedRows = 0
  private readonly retentionDays: () => number
  private readonly now: () => number

  constructor(options: OpenSearchStoreOptions) {
    this.client = options.client
    this.prefix = checkIndexPrefix(options.prefix)
    this.retentionDays = options.retentionDays
    this.now = options.now ?? Date.now
  }

  /**
   * Indexes the rows under their row ids. Resolves once OpenSearch has
   * accepted every row it can ever take; a row refused for its own values
   * (a 400 item, an id OpenSearch cannot take, a device command whose
   * record's id is not the row's) is counted and dropped, and kept in
   * `<prefix>-rejected-*` (P7 D8, D10). Rejects, leaving the rows in the
   * outbox, only when the store fails: an outage, credentials refused, a
   * failed request, or a 401, 403, 404, 429 or 5xx item.
   */
  async write(rows: OutboxRow[]): Promise<void> {
    const keptFrom = firstKeptDay(this.now(), this.retentionDays())
    const prepared: Prepared[] = []
    for (const row of rows) {
      let source: unknown
      try {
        source = JSON.parse(row.data)
      } catch {
        source = undefined
      }
      if (
        source == null ||
        typeof source !== 'object' ||
        Array.isArray(source)
      ) {
        prepared.push({
          row,
          at: row.at,
          index: '',
          invalid: 'the record is not a JSON object',
        })
        continue
      }
      const record = source as Record<string, unknown>
      const at = recordTime(row, record)
      if (dayStart(at) < keptFrom) continue
      const invalid = invalidRow(row, record)
      if (invalid != null) {
        prepared.push({ row, at, index: '', invalid })
        continue
      }
      prepared.push({
        row,
        at,
        index: indexName(this.prefix, STREAM_INDEX[row.stream], at),
        source: record,
      })
    }
    const valid = prepared.filter((p) => p.invalid == null)
    const refused: Array<{ prepared: Prepared; reason: string }> = prepared
      .filter((p) => p.invalid != null)
      .map((p) => ({ prepared: p, reason: p.invalid! }))
    if (valid.length > 0) {
      const lines: unknown[] = []
      for (const p of valid) {
        lines.push({ index: { _index: p.index, _id: p.row.id } }, p.source)
      }
      const items = await guarded(() => this.client.bulk(lines))
      if (items.length !== valid.length)
        throw new StoreUnavailable(
          `OpenSearch answered ${items.length} items for ${valid.length} rows`,
        )
      const busy = items.find(storeFailure)
      if (busy != null)
        throw new StoreUnavailable(
          `OpenSearch is unreachable: it did not index ${busy._id} (${busy.status} ${busy.error?.type ?? ''})`.trim(),
        )
      items.forEach((item, i) => {
        if (!indexed(item))
          refused.push({
            prepared: valid[i]!,
            reason:
              `${item.status} ${[item.error?.type, item.error?.reason].filter(Boolean).join(': ')}`.trim(),
          })
      })
    }
    if (refused.length > 0) await this.reject(refused)
  }

  /**
   * Counts refused rows and keeps them in `<prefix>-rejected-*` with the
   * reason. A failed request rejects, as the store failed (the retry writes
   * the batch again by id); a copy OpenSearch refuses item by item does
   * not, as the row itself can never be taken (P7 D8).
   */
  private async reject(
    refused: Array<{ prepared: Prepared; reason: string }>,
  ): Promise<void> {
    const lines: unknown[] = []
    for (const { prepared, reason } of refused) {
      const { row, at } = prepared
      lines.push(
        {
          index: {
            _index: indexName(this.prefix, 'rejected', at),
            _id: rejectedId(row),
          },
        },
        {
          stream: row.stream,
          id: row.id,
          at: new Date(at).toISOString(),
          reason,
          data: row.data,
        },
      )
    }
    const items = await guarded(() => this.client.bulk(lines))
    if (items.length !== refused.length)
      throw new StoreUnavailable(
        `OpenSearch answered ${items.length} items for ${refused.length} refused rows`,
      )
    this.rejectedRows += refused.length
  }

  async deviceCommands(
    query: DeviceCommandQuery,
  ): Promise<Page<DeviceCommandRecord>> {
    const search = deviceCommandSearch(query)
    const result = await guarded(() =>
      this.client.search<DeviceCommandRecord>(
        [streamPattern(this.prefix, 'device-commands')],
        search,
      ),
    )
    return pageOf(result, query.limit)
  }

  async sshSessions(query: SshSessionQuery): Promise<Page<SshSessionRecord>> {
    const search = sshSessionSearch(query)
    const result = await guarded(() =>
      this.client.search<SshSessionRecord>(
        [streamPattern(this.prefix, 'ssh')],
        search,
      ),
    )
    return pageOf(result, query.limit)
  }

  /** Deletes every daily index of this prefix whose day is past the retention; returns their document count. */
  async prune(now: number): Promise<number> {
    const keptFrom = firstKeptDay(now, this.retentionDays())
    const indices = await guarded(() =>
      this.client.catIndices(streamPatterns(this.prefix)),
    )
    const old = indices.filter((row) => {
      const parsed = parseIndexName(this.prefix, row.index)
      return parsed != null && parsed.day < keptFrom
    })
    if (old.length === 0) return 0
    await guarded(() => this.client.deleteIndices(old.map((row) => row.index)))
    return old.reduce((sum, row) => sum + row.docsCount, 0)
  }

  async status(): Promise<LogStoreStatus> {
    const commands = streamPattern(this.prefix, 'device-commands')
    const sessions = streamPattern(this.prefix, 'ssh')
    const [deviceCommands, sshSessions, oldest] = await guarded(() =>
      Promise.all([
        this.client.count([commands]),
        this.client.count([sessions]),
        this.client.search([commands, sessions], {
          size: 0,
          track_total_hits: false,
          aggs: {
            at: { min: { field: 'at' } },
            start: { min: { field: 'start' } },
          },
        }),
      ]),
    )
    const times = [
      oldest.aggregations?.at?.value,
      oldest.aggregations?.start?.value,
    ].filter((v): v is number => typeof v === 'number')
    return {
      store: 'opensearch',
      retentionDays: this.retentionDays(),
      ...(times.length === 0
        ? {}
        : { oldest: new Date(Math.min(...times)).toISOString() }),
      counts: { deviceCommands, sshSessions },
    }
  }

  /** The rows kept in `<prefix>-rejected-*`. */
  async rejectedCount(): Promise<number> {
    return await guarded(() =>
      this.client.count([streamPattern(this.prefix, 'rejected')]),
    )
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}

/**
 * System lines from `<prefix>-system-*`. It does not consult the mesh: a node
 * with no lines answers an empty page, so a removed or disconnected node's
 * shipped lines stay readable.
 */
export class OpenSearchSystemSource implements SystemLogSource {
  readonly kind = 'opensearch' as const

  constructor(
    private readonly client: OpenSearchClient,
    private readonly prefix: string,
  ) {
    checkIndexPrefix(prefix)
  }

  async lines(query: SystemLogQuery): Promise<Page<SystemLogLine>> {
    const search = systemLineSearch(query)
    try {
      return pageOf(
        await this.client.search<SystemLogLine>(
          [streamPattern(this.prefix, 'system')],
          search,
        ),
        query.limit,
      )
    } catch (error) {
      if (error instanceof OpenSearchError)
        throw new LogReadError(503, unavailableText(error))
      throw error
    }
  }
}
