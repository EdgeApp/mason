import { Agent, fetch } from 'undici'

// A small OpenSearch REST client: basic auth on every request, an optional CA
// certificate trusted for the cluster's TLS, timeouts, and errors sorted into
// the kinds the store and the settings act on.

/** Where the cluster is and how Mason signs in. */
export interface OpenSearchConnection {
  /** `https://<host>[:<port>]`, no user info and no path beyond `/`. */
  url: string
  username: string
  password: string
  /** A PEM CA certificate the cluster's certificate chains to, for a private CA. */
  caCertificate?: string
}

export interface OpenSearchClientOptions {
  /** Accept `http://` URLs: only on a master started with `--test-endpoints`. */
  allowHttp?: boolean
  /** Every request but `_bulk`; 15 s. */
  timeoutMs?: number
  /** `_bulk`; 30 s. */
  bulkTimeoutMs?: number
}

/**
 * `unreachable`: network, TLS or timeout; `auth`: 401 or 403; `busy`: 429;
 * `unavailable`: 5xx; `refused`: any other 4xx, or a cluster Mason cannot use.
 */
export type OpenSearchErrorKind =
  | 'unreachable'
  | 'auth'
  | 'busy'
  | 'unavailable'
  | 'refused'

/** A failed OpenSearch request. Its message never holds the password. */
export class OpenSearchError extends Error {
  constructor(
    readonly kind: OpenSearchErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'OpenSearchError'
  }
}

/** Whether a failure is OpenSearch being down or overloaded, not a refusal. */
export function isOutage(error: unknown): boolean {
  return (
    error instanceof OpenSearchError &&
    (error.kind === 'unreachable' ||
      error.kind === 'busy' ||
      error.kind === 'unavailable')
  )
}

/** One item of a `_bulk` answer. */
export interface BulkItem {
  _index: string
  _id: string
  status: number
  error?: { type?: string; reason?: string }
}

/** A `_search` answer, as far as Mason reads it. */
export interface SearchResult<T> {
  hits: {
    hits: Array<{ _index: string; _id: string; _source: T; sort?: unknown[] }>
  }
  aggregations?: Record<string, { value: number | null }>
}

/** `GET /`'s answer: the distribution and version. */
export interface OpenSearchInfo {
  distribution: string
  version: string
}

/** `GET /_cluster/health`'s answer. */
export interface OpenSearchHealth {
  status: 'green' | 'yellow' | 'red'
  clusterName: string
  nodes: number
}

/** An ISM policy as stored: its body and the concurrency values for a replace. */
export interface StoredPolicy {
  seqNo: number
  primaryTerm: number
  policy: { description?: string } & Record<string, unknown>
}

/** Checks a connection URL; returns it parsed. */
export function checkOpenSearchUrl(url: string, allowHttp = false): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new OpenSearchError('refused', 'The OpenSearch URL is not a URL')
  }
  if (
    parsed.protocol !== 'https:' &&
    !(allowHttp && parsed.protocol === 'http:')
  )
    throw new OpenSearchError(
      'refused',
      'The OpenSearch URL must start with https://',
    )
  if (parsed.username !== '' || parsed.password !== '')
    throw new OpenSearchError(
      'refused',
      'The OpenSearch URL cannot hold a username or password; set them as fields',
    )
  if (
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  )
    throw new OpenSearchError(
      'refused',
      'The OpenSearch URL cannot have a path, query or fragment',
    )
  return parsed
}

/** The text of a failed fetch: its cause's message when it has one. */
function failureText(error: unknown, timeoutMs: number): string {
  const e = error as Error & { cause?: { message?: string; code?: string } }
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError')
    return `no answer within ${timeoutMs / 1000} s`
  const cause = e?.cause?.message ?? e?.cause?.code
  return cause != null && cause !== '' ? cause : String(e?.message ?? error)
}

/** OpenSearch's reason for an error answer, from its JSON body or text. */
function reasonOf(text: string): string {
  try {
    const body = JSON.parse(text) as {
      error?: string | { type?: string; reason?: string }
      message?: string
    }
    if (typeof body.error === 'string') return body.error
    if (body.error != null)
      return [body.error.type, body.error.reason].filter(Boolean).join(': ')
    if (typeof body.message === 'string') return body.message
  } catch {
    // Not JSON: the text itself.
  }
  return text.slice(0, 300)
}

/** The kind of an HTTP error status. */
function kindOf(status: number): OpenSearchErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'busy'
  if (status >= 500) return 'unavailable'
  return 'refused'
}

interface RequestOptions {
  body?: unknown
  ndjson?: string
  timeoutMs?: number
  /** Statuses answered as values rather than thrown, besides 2xx. */
  allow?: number[]
}

export class OpenSearchClient {
  readonly base: string
  private readonly authorization: string
  private readonly agent: Agent
  private readonly timeoutMs: number
  private readonly bulkTimeoutMs: number

  constructor(
    connection: OpenSearchConnection,
    options: OpenSearchClientOptions = {},
  ) {
    const url = checkOpenSearchUrl(connection.url, options.allowHttp ?? false)
    this.base = url.origin
    this.authorization =
      'Basic ' +
      Buffer.from(`${connection.username}:${connection.password}`).toString(
        'base64',
      )
    this.agent = new Agent(
      connection.caCertificate == null || connection.caCertificate === ''
        ? {}
        : { connect: { ca: connection.caCertificate } },
    )
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.bulkTimeoutMs = options.bulkTimeoutMs ?? 30_000
  }

  /** One request; 2xx (and `allow`ed statuses) answer the parsed body. */
  async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<{ status: number; body: T }> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const where = `${method} ${path.split('?')[0]}`
    let status: number
    let text: string
    try {
      const response = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: this.authorization,
          Accept: 'application/json',
          ...(options.ndjson != null
            ? { 'Content-Type': 'application/x-ndjson' }
            : options.body != null
              ? { 'Content-Type': 'application/json' }
              : {}),
        },
        ...(options.ndjson != null
          ? { body: options.ndjson }
          : options.body != null
            ? { body: JSON.stringify(options.body) }
            : {}),
        dispatcher: this.agent,
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      text = await response.text()
    } catch (error) {
      throw new OpenSearchError(
        'unreachable',
        `${where}: ${failureText(error, timeoutMs)}`,
      )
    }
    if ((status >= 200 && status < 300) || options.allow?.includes(status)) {
      let body: T
      try {
        body = (text === '' ? {} : JSON.parse(text)) as T
      } catch {
        throw new OpenSearchError(
          'refused',
          `${where}: the answer is not JSON`,
          status,
        )
      }
      return { status, body }
    }
    throw new OpenSearchError(
      kindOf(status),
      `${where}: ${status} ${reasonOf(text)}`.trim(),
      status,
    )
  }

  /** `GET /`: refuses anything but OpenSearch 2.0 or later. */
  async info(): Promise<OpenSearchInfo> {
    const { body } = await this.request<{
      version?: { distribution?: string; number?: string }
    }>('GET', '/')
    const distribution = body.version?.distribution ?? 'elasticsearch'
    const version = body.version?.number ?? 'unknown'
    const major = Number(/^(\d+)\./.exec(version)?.[1] ?? 0)
    if (distribution !== 'opensearch' || major < 2)
      throw new OpenSearchError(
        'refused',
        `Mason needs OpenSearch 2.0 or later; this cluster is ${distribution} ${version}`,
      )
    return { distribution, version }
  }

  /** `GET /_cluster/health`. */
  async health(): Promise<OpenSearchHealth> {
    const { body } = await this.request<{
      status: OpenSearchHealth['status']
      cluster_name: string
      number_of_nodes: number
    }>('GET', '/_cluster/health')
    return {
      status: body.status,
      clusterName: body.cluster_name,
      nodes: body.number_of_nodes,
    }
  }

  /** Whether the Index State Management plugin answers. */
  async ismAvailable(): Promise<boolean> {
    try {
      await this.request('GET', '/_plugins/_ism/policies')
      return true
    } catch (error) {
      if (error instanceof OpenSearchError && error.kind === 'refused')
        return false
      throw error
    }
  }

  /** `POST /_bulk` with NDJSON lines; the items in request order. */
  async bulk(lines: unknown[]): Promise<BulkItem[]> {
    const ndjson = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
    const { body } = await this.request<{
      items?: Array<Record<string, BulkItem>>
    }>('POST', '/_bulk', { ndjson, timeoutMs: this.bulkTimeoutMs })
    return (body.items ?? []).map((item) => Object.values(item)[0]!)
  }

  /** `_search` over index patterns; missing indices answer no hits. */
  async search<T>(indices: string[], body: unknown): Promise<SearchResult<T>> {
    const { body: result } = await this.request<SearchResult<T>>(
      'POST',
      `/${indices.join(',')}/_search?ignore_unavailable=true&allow_no_indices=true`,
      { body },
    )
    return result
  }

  /** `_count` over index patterns. */
  async count(indices: string[], query?: unknown): Promise<number> {
    const { body } = await this.request<{ count: number }>(
      'POST',
      `/${indices.join(',')}/_count?ignore_unavailable=true&allow_no_indices=true`,
      query == null ? {} : { body: { query } },
    )
    return body.count
  }

  /** Makes recent writes searchable at once. */
  async refresh(indices: string[]): Promise<void> {
    await this.request(
      'POST',
      `/${indices.join(',')}/_refresh?ignore_unavailable=true&allow_no_indices=true`,
    )
  }

  /** An index template's body, or undefined when there is none. */
  async indexTemplate(
    name: string,
  ): Promise<Record<string, unknown> | undefined> {
    const { status, body } = await this.request<{
      index_templates?: Array<{
        name: string
        index_template: Record<string, unknown>
      }>
    }>('GET', `/_index_template/${encodeURIComponent(name)}`, { allow: [404] })
    if (status === 404) return undefined
    return body.index_templates?.find((t) => t.name === name)?.index_template
  }

  async putIndexTemplate(name: string, body: unknown): Promise<void> {
    await this.request('PUT', `/_index_template/${encodeURIComponent(name)}`, {
      body,
    })
  }

  async deleteIndexTemplate(name: string): Promise<void> {
    await this.request(
      'DELETE',
      `/_index_template/${encodeURIComponent(name)}`,
      {
        allow: [404],
      },
    )
  }

  /** An ISM policy, or undefined when there is none. */
  async policy(name: string): Promise<StoredPolicy | undefined> {
    const { status, body } = await this.request<{
      _seq_no: number
      _primary_term: number
      policy: StoredPolicy['policy']
    }>('GET', `/_plugins/_ism/policies/${encodeURIComponent(name)}`, {
      allow: [404],
    })
    if (status === 404) return undefined
    return {
      seqNo: body._seq_no,
      primaryTerm: body._primary_term,
      policy: body.policy,
    }
  }

  /** Creates a policy, or replaces the one at `replace`'s sequence numbers. */
  async putPolicy(
    name: string,
    body: unknown,
    replace?: { seqNo: number; primaryTerm: number },
  ): Promise<void> {
    const query =
      replace == null
        ? ''
        : `?if_seq_no=${replace.seqNo}&if_primary_term=${replace.primaryTerm}`
    await this.request(
      'PUT',
      `/_plugins/_ism/policies/${encodeURIComponent(name)}${query}`,
      { body },
    )
  }

  async deletePolicy(name: string): Promise<void> {
    await this.request(
      'DELETE',
      `/_plugins/_ism/policies/${encodeURIComponent(name)}`,
      { allow: [404] },
    )
  }

  /** Moves the managed indices of `indices` onto the policy; returns how many moved. */
  async changePolicy(indices: string[], policyId: string): Promise<number> {
    const { body } = await this.request<{ updated_indices?: number }>(
      'POST',
      `/_plugins/_ism/change_policy/${indices.join(',')}`,
      { body: { policy_id: policyId }, allow: [404] },
    )
    return body.updated_indices ?? 0
  }

  /** The indices matching the patterns, with their document counts. */
  async catIndices(
    patterns: string[],
  ): Promise<Array<{ index: string; docsCount: number }>> {
    const { status, body } = await this.request<
      Array<{ index: string; 'docs.count'?: string | null }>
    >(
      'GET',
      `/_cat/indices/${patterns.join(',')}?format=json&h=index,docs.count&expand_wildcards=open`,
      { allow: [404] },
    )
    if (status === 404 || !Array.isArray(body)) return []
    return body.map((row) => ({
      index: row.index,
      docsCount: Number(row['docs.count'] ?? 0) || 0,
    }))
  }

  /**
   * Deletes the named indices, fifty to a request. One already gone (ISM
   * deleted it meanwhile) is skipped, not a failure of the whole request.
   */
  async deleteIndices(names: string[]): Promise<void> {
    for (let i = 0; i < names.length; i += 50) {
      await this.request(
        'DELETE',
        `/${names.slice(i, i + 50).join(',')}?ignore_unavailable=true`,
        { allow: [404] },
      )
    }
  }

  async close(): Promise<void> {
    await this.agent.close()
  }

  /** Closes the connections at once, failing the requests still under way. */
  async destroy(): Promise<void> {
    await this.agent.destroy()
  }
}
