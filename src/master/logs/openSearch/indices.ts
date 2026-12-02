import { createHash } from 'node:crypto'
import type { OutboxStream } from '../types.js'
import { OpenSearchClient, OpenSearchError } from './client.js'

// Mason's daily indices, their templates and the ISM policy that deletes them
// after the retention. Every call names the four stream patterns of its own
// prefix, never `<prefix>-*`, so two prefixes on one cluster never touch each
// other's indices.

/** The index streams: one per outbox stream, and the rows OpenSearch refused. */
export const INDEX_STREAMS = [
  'device-commands',
  'ssh',
  'system',
  'rejected',
] as const
export type IndexStream = (typeof INDEX_STREAMS)[number]

/** The index stream of each outbox stream. */
export const STREAM_INDEX: Record<OutboxStream, IndexStream> = {
  device_command: 'device-commands',
  ssh_session: 'ssh',
  system: 'system',
}

/** The words a prefix cannot hold: each stream's first word. */
const RESERVED_WORDS = ['device', 'ssh', 'system', 'rejected']

export const DEFAULT_INDEX_PREFIX = 'mason'
const DAY_MS = 86_400_000

/** Checks an index prefix; returns it, or throws with the reason. */
export function checkIndexPrefix(prefix: string): string {
  if (prefix.length > 31 || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(prefix))
    throw new Error(
      'The index prefix is hyphen-separated words of lowercase letters and digits, starting with a letter, at most 31 characters',
    )
  const word = prefix.split('-').find((w) => RESERVED_WORDS.includes(w))
  if (word != null)
    throw new Error(`The index prefix cannot contain the word ${word}`)
  return prefix
}

/** The UTC day of a time, `YYYY.MM.DD`. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replaceAll('-', '.')
}

/** Midnight UTC of the day of `ms`. */
export function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS
}

/** The first UTC day kept at `retentionDays`: older days are past it. */
export function firstKeptDay(now: number, retentionDays: number): number {
  return dayStart(now) - retentionDays * DAY_MS
}

/** `<prefix>-<stream>-YYYY.MM.DD`. */
export function indexName(
  prefix: string,
  stream: IndexStream,
  ms: number,
): string {
  return `${prefix}-${stream}-${dayOf(ms)}`
}

/** `<prefix>-<stream>-*`. */
export function streamPattern(prefix: string, stream: IndexStream): string {
  return `${prefix}-${stream}-*`
}

/** The four stream patterns of a prefix. */
export function streamPatterns(prefix: string): string[] {
  return INDEX_STREAMS.map((stream) => streamPattern(prefix, stream))
}

/** An index's stream and day (midnight UTC), when it is one of the prefix's daily indices. */
export function parseIndexName(
  prefix: string,
  name: string,
): { stream: IndexStream; day: number } | undefined {
  if (!name.startsWith(`${prefix}-`)) return undefined
  const match =
    /^(device-commands|ssh|system|rejected)-(\d{4})\.(\d{2})\.(\d{2})$/.exec(
      name.slice(prefix.length + 1),
    )
  if (match == null) return undefined
  const [, stream, y, m, d] = match
  const day = Date.UTC(Number(y), Number(m) - 1, Number(d))
  if (Number.isNaN(day) || dayOf(day) !== `${y}.${m}.${d}`) return undefined
  return { stream: stream as IndexStream, day }
}

/** The ISM policy's name. */
export function policyName(prefix: string): string {
  return `${prefix}-logs`
}

const keyword = { type: 'keyword' }
const date = { type: 'date' }
const long = { type: 'long' }
const unindexed = { type: 'object', enabled: false }

/** Each stream's mapped fields. */
const PROPERTIES: Record<IndexStream, Record<string, unknown>> = {
  'device-commands': {
    id: keyword,
    at: date,
    node: keyword,
    entryNode: keyword,
    deviceId: keyword,
    deviceModel: keyword,
    platform: keyword,
    leaseId: keyword,
    principal: keyword,
    clientLabel: keyword,
    clientAddress: keyword,
    kind: keyword,
    name: keyword,
    argsRedacted: unindexed,
    result: keyword,
    error: { type: 'text' },
    durationMs: long,
    flowId: keyword,
    costUsd: { type: 'double' },
    spoolDropped: long,
  },
  ssh: {
    id: keyword,
    node: keyword,
    principal: keyword,
    machine: keyword,
    transport: keyword,
    address: keyword,
    start: date,
    end: date,
    endReason: keyword,
    bytesIn: long,
    bytesOut: long,
    forwards: unindexed,
  },
  system: {
    id: keyword,
    at: date,
    node: keyword,
    role: keyword,
    source: keyword,
    level: keyword,
    text: {
      type: 'text',
      fields: { raw: { type: 'keyword', ignore_above: 8191 } },
    },
  },
  rejected: {
    stream: keyword,
    id: keyword,
    at: date,
    reason: keyword,
    data: { type: 'keyword', index: false, doc_values: false },
  },
}

/** A short hash of a body, kept beside it so an unchanged body is not rewritten. */
function bodyHash(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex')
    .slice(0, 16)
}

/** The four index templates, `<prefix>-<stream>`, each with its hash in `_meta.mason`. */
export function indexTemplates(
  prefix: string,
): Array<{ name: string; body: Record<string, unknown> }> {
  return INDEX_STREAMS.map((stream) => {
    const body = {
      index_patterns: [streamPattern(prefix, stream)],
      priority: 100,
      template: {
        settings: {
          number_of_shards: 1,
          auto_expand_replicas: '0-1',
          refresh_interval: '5s',
        },
        mappings: { dynamic: false, properties: PROPERTIES[stream] },
      },
    }
    return {
      name: `${prefix}-${stream}`,
      body: { ...body, _meta: { mason: bodyHash(body) } },
    }
  })
}

/** The retention policy: an index is deleted `retentionDays + 1` days after it is made. */
export function retentionPolicy(
  prefix: string,
  retentionDays: number,
): { policy: Record<string, unknown> } {
  const days = retentionDays + 1
  const policy = {
    default_state: 'hot',
    states: [
      {
        name: 'hot',
        actions: [],
        transitions: [
          { state_name: 'delete', conditions: { min_index_age: `${days}d` } },
        ],
      },
      { name: 'delete', actions: [{ delete: {} }], transitions: [] },
    ],
    ism_template: [{ index_patterns: streamPatterns(prefix), priority: 100 }],
  }
  return {
    policy: {
      description: `Mason logs: each daily index is deleted ${days} days after it is made [mason:${bodyHash(policy)}]`,
      ...policy,
    },
  }
}

/** What installing the templates and the policy did. */
export interface InstallResult {
  /** Templates written now; the rest were already as Mason makes them. */
  templatesWritten: number
  /** `ism`: the policy deletes old indices; `master`: only the master's hourly prune does. */
  retention: 'ism' | 'master'
  /** Whether the policy was written now. */
  policyWritten: boolean
  /** Why retention is the master's, when it is. */
  message?: string
}

/** The hash a stored description carries. */
function storedHash(description: unknown): string | undefined {
  return typeof description === 'string'
    ? /\[mason:([0-9a-f]+)\]$/.exec(description)?.[1]
    : undefined
}

/**
 * Installs the templates and the policy, leaving what is already as Mason
 * makes it. A changed policy is replaced at its sequence numbers and the
 * managed indices are moved onto it. A policy OpenSearch refuses, or a
 * cluster without ISM, leaves retention to the master's prune.
 */
export async function installIndices(
  client: OpenSearchClient,
  prefix: string,
  retentionDays: number,
): Promise<InstallResult> {
  checkIndexPrefix(prefix)
  let templatesWritten = 0
  for (const { name, body } of indexTemplates(prefix)) {
    const stored = await client.indexTemplate(name)
    const meta = stored?._meta as { mason?: string } | undefined
    if (meta?.mason === (body._meta as { mason: string }).mason) continue
    await client.putIndexTemplate(name, body)
    templatesWritten++
  }
  if (!(await client.ismAvailable()))
    return {
      templatesWritten,
      retention: 'master',
      policyWritten: false,
      message:
        "This cluster has no Index State Management; the master's hourly prune deletes old indices",
    }
  const name = policyName(prefix)
  const body = retentionPolicy(prefix, retentionDays)
  const stored = await client.policy(name)
  if (
    stored != null &&
    storedHash(stored.policy.description) ===
      storedHash(body.policy.description)
  )
    return { templatesWritten, retention: 'ism', policyWritten: false }
  try {
    await client.putPolicy(name, body, stored)
  } catch (error) {
    if (error instanceof OpenSearchError && error.kind === 'refused')
      return {
        templatesWritten,
        retention: 'master',
        policyWritten: false,
        message: `OpenSearch refused the retention policy (${error.message}); the master's hourly prune deletes old indices`,
      }
    throw error
  }
  // OpenSearch refuses change_policy when no index matches, so it is sent
  // only when this prefix has indices made under the earlier policy.
  if (
    stored != null &&
    (await client.catIndices(streamPatterns(prefix))).length > 0
  ) {
    try {
      await client.changePolicy(streamPatterns(prefix), name)
    } catch (error) {
      if (!(error instanceof OpenSearchError && error.kind === 'refused'))
        throw error
      return {
        templatesWritten,
        retention: 'ism',
        policyWritten: true,
        message: `OpenSearch did not move the existing indices onto the new policy (${error.message}); the master's hourly prune holds the retention for them`,
      }
    }
  }
  return { templatesWritten, retention: 'ism', policyWritten: true }
}
