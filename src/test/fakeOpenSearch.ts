import { createPrivateKey } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import {
  createMeshCa,
  extension,
  ipBytes,
  newEcKey,
  oid,
  randomSerial,
  sequence,
  signCertificate,
  tlv,
  wholeSecond,
} from '../node/x509.js'

// An OpenSearch 2.x cluster for tests: HTTPS with a test CA, basic auth, and
// in memory the index templates, ISM policies, daily indices and the subset of
// the query DSL Mason sends (bool filters of term, range, exists and wildcard,
// sort with search_after, min aggregations). It records every request.

type Doc = Record<string, unknown>

export interface FakeOpenSearchOptions {
  username?: string
  password?: string
  /** `GET /`'s version; 2.19.0 by default. */
  version?: string
  /** `GET /`'s distribution; undefined answers as Elasticsearch does (no distribution). */
  distribution?: string | null
  /** Whether the ISM plugin answers; true by default. */
  ism?: boolean
}

/** One request the fake received. */
export interface FakeOpenSearchRequest {
  method: string
  path: string
  authorization: string
  body: string
}

interface StoredPolicy {
  seqNo: number
  primaryTerm: number
  policy: Doc
}

/** A test CA and a certificate for 127.0.0.1 and localhost it issued. */
export function fakeOpenSearchCertificates(): {
  ca: string
  cert: string
  key: string
} {
  const now = Date.now()
  const ca = createMeshCa('Fake OpenSearch test CA', now - 60_000, 1)
  const { privateKey, publicKey } = newEcKey()
  const cert = signCertificate(createPrivateKey(ca.privateKey), {
    serial: randomSerial(),
    issuer: 'Fake OpenSearch test CA',
    subject: 'fake-opensearch',
    notBefore: wholeSecond(now - 60_000),
    notAfter: wholeSecond(now + 86_400_000),
    publicKey,
    extensions: [
      extension('2.5.29.19', true, sequence()),
      extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'))),
      extension(
        '2.5.29.17',
        false,
        sequence(
          tlv(0x87, ipBytes('127.0.0.1')),
          tlv(0x82, Buffer.from('localhost', 'ascii')),
        ),
      ),
    ],
  })
  return {
    ca: ca.certificate,
    cert,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

/** A comma list of index patterns as one regular expression. */
function patternRegex(patterns: string): RegExp {
  const parts = patterns
    .split(',')
    .filter((p) => p !== '')
    .map((p) =>
      p
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\-]/g, '\\$&'))
        .join('.*'),
    )
  return new RegExp(`^(?:${parts.join('|')})$`)
}

/** A wildcard query value (`*`, `?`, `\` escapes) as a regular expression. */
function wildcardRegex(value: string): RegExp {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!
    if (c === '\\' && i + 1 < value.length) {
      out += value[++i]!.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
    } else if (c === '*') out += '[\\s\\S]*'
    else if (c === '?') out += '[\\s\\S]'
    else out += c.replace(/[.+^${}()|[\]\\-]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

const DATE_FIELDS = new Set(['at', 'start', 'end'])

/** A field's value as the fake indexes it: dates as ms. */
function fieldValue(doc: Doc, field: string): unknown {
  if (field === 'text.raw') {
    const text = doc.text
    return typeof text === 'string' && text.length <= 8191 ? text : undefined
  }
  const value = doc[field]
  if (DATE_FIELDS.has(field) && typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? undefined : ms
  }
  return value
}

function matches(doc: Doc, clause: Doc): boolean {
  const [type, spec] = Object.entries(clause)[0] as [string, Doc]
  const [field, value] = Object.entries(spec)[0] ?? ['', undefined]
  switch (type) {
    case 'term':
      return fieldValue(doc, field) === value
    case 'exists':
      return fieldValue(doc, spec.field as string) != null
    case 'wildcard': {
      const v = fieldValue(doc, field)
      return (
        typeof v === 'string' &&
        wildcardRegex((value as { value: string }).value).test(v)
      )
    }
    case 'range': {
      const v = fieldValue(doc, field) as number | undefined
      const r = value as { gte?: number; lte?: number }
      if (typeof v !== 'number') return false
      return (r.gte == null || v >= r.gte) && (r.lte == null || v <= r.lte)
    }
    case 'match_all':
      return true
    default:
      throw new Error(`the fake does not know ${type} queries`)
  }
}

function query(doc: Doc, q: Doc | undefined): boolean {
  if (q == null || q.match_all != null) return true
  const bool = q.bool as { filter?: Doc[]; must_not?: Doc[] } | undefined
  if (bool == null) return matches(doc, q)
  return (
    (bool.filter ?? []).every((c) => matches(doc, c)) &&
    !(bool.must_not ?? []).some((c) => matches(doc, c))
  )
}

/** Mapping types by field, for the write checks OpenSearch makes. */
function mappingError(
  properties: Record<string, { type?: string }>,
  doc: Doc,
  id: string,
): string | undefined {
  for (const [field, mapping] of Object.entries(properties)) {
    const value = doc[field]
    if (value == null) continue
    const bad =
      mapping.type === 'long' || mapping.type === 'double'
        ? typeof value !== 'number' &&
          !(
            typeof value === 'string' &&
            value.trim() !== '' &&
            !Number.isNaN(Number(value))
          )
        : mapping.type === 'date'
          ? typeof value !== 'number' &&
            !(typeof value === 'string' && !Number.isNaN(Date.parse(value)))
          : false
    if (bad)
      return `failed to parse field [${field}] of type [${mapping.type}] in document with id '${id}'`
  }
  return undefined
}

export class FakeOpenSearch {
  url = ''
  readonly ca: string
  readonly username: string
  readonly password: string
  version: string
  distribution: string | null | undefined
  ism: boolean
  readonly requests: FakeOpenSearchRequest[] = []
  readonly indices = new Map<string, Map<string, Doc>>()
  readonly templates = new Map<string, Doc>()
  readonly policies = new Map<string, StoredPolicy>()
  readonly changePolicies: Array<{ indices: string; policyId: string }> = []
  /** Answers the next requests with these statuses, one each, before anything else. */
  failNext: Array<{ status: number; type?: string }> = []
  /**
   * A status for a bulk item, by index, id and document, with its error type
   * when given; undefined indexes it.
   */
  itemStatus:
    | ((
        index: string,
        id: string,
        doc: Doc,
      ) => number | { status: number; type: string } | undefined)
    | undefined
  /** A policy write refused with this reason, as for an overlapping `ism_template`. */
  refusePolicy: string | undefined
  /** Holds every answer this long. */
  delayMs = 0
  /** Closes every connection without an answer. */
  down = false
  private server: Server | undefined
  private readonly sockets = new Set<Socket>()
  private readonly certificates = fakeOpenSearchCertificates()
  private seqNo = 0

  constructor(options: FakeOpenSearchOptions = {}) {
    this.ca = this.certificates.ca
    this.username = options.username ?? 'admin'
    this.password = options.password ?? 'fake-opensearch-password'
    this.version = options.version ?? '2.19.0'
    this.distribution =
      'distribution' in options ? options.distribution : 'opensearch'
    this.ism = options.ism ?? true
  }

  async start(): Promise<void> {
    const server = createServer(
      { cert: this.certificates.cert, key: this.certificates.key },
      (req, res): void => {
        this.handle(req, res).catch((error: Error): void => {
          if (!res.headersSent)
            this.send(res, 500, {
              error: { type: 'fake_error', reason: error.message },
            })
          else res.destroy()
        })
      },
    )
    server.on('secureConnection', (socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      if (this.down) socket.destroy()
    })
    await new Promise<void>((resolve, reject): void => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', (): void => resolve())
    })
    this.server = server
    this.url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server == null) return
    this.server = undefined
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** The documents of every index matching the patterns. */
  docs(patterns: string): Doc[] {
    const re = patternRegex(patterns)
    return [...this.indices.entries()]
      .filter(([name]) => re.test(name))
      .flatMap(([, docs]) => [...docs.values()])
  }

  /** The names of the indices, sorted. */
  indexNames(): string[] {
    return [...this.indices.keys()].sort()
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  private error(
    res: ServerResponse,
    status: number,
    type: string,
    reason: string,
  ): void {
    this.send(res, status, { error: { type, reason }, status })
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url ?? '/', 'https://fake')
    const method = req.method ?? 'GET'
    this.requests.push({
      method,
      path: url.pathname + url.search,
      authorization: req.headers.authorization ?? '',
      body: text,
    })
    if (this.down) {
      res.destroy()
      return
    }
    if (this.delayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    const expected =
      'Basic ' +
      Buffer.from(`${this.username}:${this.password}`).toString('base64')
    if (req.headers.authorization !== expected) {
      this.error(res, 401, 'security_exception', 'Unauthorized')
      return
    }
    const failure = this.failNext.shift()
    if (failure != null) {
      this.error(
        res,
        failure.status,
        failure.type ?? 'fake_failure',
        'failed on purpose',
      )
      return
    }
    const body =
      text === '' || url.pathname === '/_bulk'
        ? undefined
        : (JSON.parse(text) as Doc)
    const path = decodeURIComponent(url.pathname)
    const route = `${method} ${path}`
    let m: RegExpExecArray | null
    if (route === 'GET /') {
      this.send(res, 200, {
        name: 'fake',
        cluster_name: 'fake-cluster',
        version: {
          ...(this.distribution == null
            ? {}
            : { distribution: this.distribution }),
          number: this.version,
        },
      })
    } else if (route === 'GET /_cluster/health') {
      this.send(res, 200, {
        cluster_name: 'fake-cluster',
        status: 'green',
        number_of_nodes: 1,
      })
    } else if (route === 'GET /_plugins/_ism/policies') {
      if (!this.ism)
        this.error(
          res,
          400,
          'illegal_argument_exception',
          `no handler found for uri [${path}] and method [GET]`,
        )
      else
        this.send(res, 200, {
          policies: [...this.policies.entries()].map(([id, p]) => ({
            _id: id,
            policy: p.policy,
          })),
          total_policies: this.policies.size,
        })
    } else if (
      (m = /^(GET|PUT|DELETE) \/_plugins\/_ism\/policies\/([^/]+)$/.exec(route))
    ) {
      this.policy(res, m[1]!, m[2]!, url, body)
    } else if (
      (m = /^POST \/_plugins\/_ism\/change_policy\/([^/]+)$/.exec(route))
    ) {
      this.changePolicies.push({
        indices: m[1]!,
        policyId: String(body?.policy_id),
      })
      const count = [...this.indices.keys()].filter((n) =>
        patternRegex(m![1]!).test(n),
      ).length
      if (count === 0) {
        this.error(
          res,
          400,
          'action_request_validation_exception',
          'Validation Failed: 1: no documents to get;',
        )
        return
      }
      this.send(res, 200, {
        updated_indices: count,
        failures: false,
        failed_indices: [],
      })
    } else if (
      (m = /^(GET|PUT|DELETE) \/_index_template\/([^/]+)$/.exec(route))
    ) {
      const name = m[2]!
      if (m[1] === 'PUT') {
        this.templates.set(name, body!)
        this.send(res, 200, { acknowledged: true })
      } else if (!this.templates.has(name)) {
        this.error(
          res,
          404,
          'resource_not_found_exception',
          `index template matching [${name}] not found`,
        )
      } else if (m[1] === 'DELETE') {
        this.templates.delete(name)
        this.send(res, 200, { acknowledged: true })
      } else {
        this.send(res, 200, {
          index_templates: [{ name, index_template: this.templates.get(name) }],
        })
      }
    } else if (route === 'POST /_bulk') {
      this.bulk(res, text)
    } else if ((m = /^POST \/([^_/][^/]*)\/_search$/.exec(route))) {
      this.search(res, m[1]!, body ?? {})
    } else if ((m = /^POST \/([^_/][^/]*)\/_count$/.exec(route))) {
      const query_ = (body?.query as Doc | undefined) ?? undefined
      this.send(res, 200, {
        count: this.docs(m[1]!).filter((doc) => query(doc, query_)).length,
      })
    } else if ((m = /^POST \/([^_/][^/]*)\/_refresh$/.exec(route))) {
      this.send(res, 200, { _shards: { total: 1, successful: 1, failed: 0 } })
    } else if ((m = /^GET \/_cat\/indices\/([^/]+)$/.exec(route))) {
      const re = patternRegex(m[1]!)
      this.send(
        res,
        200,
        this.indexNames()
          .filter((n) => re.test(n))
          .map((n) => ({
            index: n,
            'docs.count': String(this.indices.get(n)!.size),
          })),
      )
    } else if ((m = /^DELETE \/([^_/][^/]*)$/.exec(route))) {
      // As OpenSearch: one missing concrete name fails the whole request,
      // unless ignore_unavailable=true.
      const missing = m[1]!
        .split(',')
        .find((name) => !name.includes('*') && !this.indices.has(name))
      if (
        missing != null &&
        url.searchParams.get('ignore_unavailable') !== 'true'
      ) {
        this.error(
          res,
          404,
          'index_not_found_exception',
          `no such index [${missing}]`,
        )
        return
      }
      const re = patternRegex(m[1]!)
      for (const name of this.indexNames())
        if (re.test(name)) this.indices.delete(name)
      this.send(res, 200, { acknowledged: true })
    } else {
      this.error(
        res,
        400,
        'illegal_argument_exception',
        `no handler found for uri [${path}] and method [${method}]`,
      )
    }
  }

  private policy(
    res: ServerResponse,
    method: string,
    id: string,
    url: URL,
    body: Doc | undefined,
  ): void {
    const stored = this.policies.get(id)
    if (method === 'GET' || method === 'DELETE') {
      if (stored == null) {
        this.error(res, 404, 'status_exception', 'Policy not found')
        return
      }
      if (method === 'DELETE') {
        this.policies.delete(id)
        this.send(res, 200, { result: 'deleted' })
        return
      }
      this.send(res, 200, {
        _id: id,
        _version: 1,
        _seq_no: stored.seqNo,
        _primary_term: stored.primaryTerm,
        policy: { policy_id: id, ...stored.policy },
      })
      return
    }
    if (this.refusePolicy != null) {
      this.error(res, 400, 'illegal_argument_exception', this.refusePolicy)
      return
    }
    const ifSeqNo = url.searchParams.get('if_seq_no')
    if (
      stored != null &&
      (ifSeqNo == null || Number(ifSeqNo) !== stored.seqNo)
    ) {
      this.error(
        res,
        409,
        'version_conflict_engine_exception',
        `[${id}]: version conflict`,
      )
      return
    }
    const next = {
      seqNo: ++this.seqNo,
      primaryTerm: 1,
      policy: (body?.policy as Doc) ?? {},
    }
    this.policies.set(id, next)
    this.send(res, stored == null ? 201 : 200, {
      _id: id,
      _seq_no: next.seqNo,
      _primary_term: 1,
    })
  }

  private bulk(res: ServerResponse, text: string): void {
    const lines = text.split('\n').filter((line) => line !== '')
    const items: Doc[] = []
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const action = (
        JSON.parse(lines[i]!) as { index: { _index: string; _id: string } }
      ).index
      const doc = JSON.parse(lines[i + 1]!) as Doc
      const forced = this.itemStatus?.(action._index, action._id, doc)
      const template = [...this.templates.values()].find((t) =>
        ((t.index_patterns as string[]) ?? []).some((p) =>
          patternRegex(p).test(action._index),
        ),
      )
      const properties =
        ((template?.template as Doc | undefined)?.mappings as Doc | undefined)
          ?.properties ?? {}
      const reason = mappingError(
        properties as Record<string, { type?: string }>,
        doc,
        action._id,
      )
      const status =
        (typeof forced === 'object' ? forced.status : forced) ??
        (reason == null ? undefined : 400)
      if (status != null) {
        items.push({
          index: {
            _index: action._index,
            _id: action._id,
            status,
            error: {
              type:
                typeof forced === 'object'
                  ? forced.type
                  : status === 400
                    ? 'mapper_parsing_exception'
                    : status === 429
                      ? 'es_rejected_execution_exception'
                      : 'fake_failure',
              reason: reason ?? `failed on purpose with ${status}`,
            },
          },
        })
        continue
      }
      let index = this.indices.get(action._index)
      if (index == null) this.indices.set(action._index, (index = new Map()))
      const created = !index.has(action._id)
      index.set(action._id, doc)
      items.push({
        index: {
          _index: action._index,
          _id: action._id,
          status: created ? 201 : 200,
          result: created ? 'created' : 'updated',
        },
      })
    }
    this.send(res, 200, {
      took: 1,
      errors: items.some(
        (item) => (item.index as { status: number }).status >= 300,
      ),
      items,
    })
  }

  private search(res: ServerResponse, patterns: string, body: Doc): void {
    const hits = [...this.indices.entries()]
      .filter(([name]) => patternRegex(patterns).test(name))
      .flatMap(([name, docs]) =>
        [...docs.entries()].map(([id, doc]) => ({ name, id, doc })),
      )
      .filter(({ doc }) => query(doc, body.query as Doc | undefined))
    const sort = ((body.sort as Doc[] | undefined) ?? []).map(
      (s) => Object.keys(s)[0]!,
    )
    const key = (doc: Doc): unknown[] =>
      sort.map((field) => fieldValue(doc, field))
    const compare = (a: unknown[], b: unknown[]): number => {
      for (let i = 0; i < a.length; i++) {
        const x = a[i] as number | string
        const y = b[i] as number | string
        if (x === y) continue
        return x < y ? 1 : -1
      }
      return 0
    }
    hits.sort((a, b) => compare(key(a.doc), key(b.doc)))
    const after = body.search_after as unknown[] | undefined
    const from =
      after == null
        ? hits
        : hits.filter((hit) => compare(key(hit.doc), after) > 0)
    const size = (body.size as number | undefined) ?? 10
    const aggregations: Record<string, { value: number | null }> = {}
    for (const [name, agg] of Object.entries(
      (body.aggs as Record<string, { min: { field: string } }>) ?? {},
    )) {
      const values = hits
        .map(({ doc }) => fieldValue(doc, agg.min.field))
        .filter((v): v is number => typeof v === 'number')
      aggregations[name] = {
        value: values.length === 0 ? null : Math.min(...values),
      }
    }
    this.send(res, 200, {
      took: 1,
      hits: {
        hits: from.slice(0, size).map((hit) => ({
          _index: hit.name,
          _id: hit.id,
          _source: hit.doc,
          ...(sort.length === 0 ? {} : { sort: key(hit.doc) }),
        })),
      },
      ...(body.aggs == null ? {} : { aggregations }),
    })
  }
}
