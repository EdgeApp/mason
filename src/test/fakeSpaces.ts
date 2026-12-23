import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { Dispatcher } from 'undici'
import { signV4 } from '../shared/aws/sigv4.js'
import { createCertificate, publicKeyPin } from '../node/certificate.js'
import { pinnedAgent } from '../node/pinnedFetch.js'

/** A Spaces access key: its secret and the buckets it may use. */
export interface FakeSpacesKey {
  name: string
  secret: string
  /** Bucket names it may read and write, or every bucket. */
  grants: string[] | 'all'
}

const authPattern =
  /^AWS4-HMAC-SHA256 Credential=([^/,]+)\/(\d{8})\/([^/,]+)\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/

/** An unfinished multipart upload: its object key and parts by number. */
export interface FakeUpload {
  key: string
  parts: Map<number, Buffer>
}

/**
 * DigitalOcean Spaces in one region, path-style on 127.0.0.1: several
 * buckets, access keys limited to some of them, and names another account
 * already holds. Every request's Signature V4 is checked. Listings page by
 * `pageSize`, and a bucket keeps unfinished multipart uploads, which keep
 * `DeleteBucket` answering `BucketNotEmpty` until they are aborted.
 *
 * Spaces keys are account-wide: a second region of the same account is a
 * second `FakeSpaces` built with the first's `keys`, which accepts every key
 * the account holds but still refuses a request signed for another region
 * and answers `NoSuchBucket` for a bucket it does not hold.
 */
export class FakeSpaces {
  endpoint = ''
  readonly buckets = new Map<string, Map<string, Buffer>>()
  /** Each bucket's unfinished multipart uploads, by upload id. */
  readonly uploads = new Map<string, Map<string, FakeUpload>>()
  /** Bucket names another account owns: a create says so, and any other bucket call is 403. */
  readonly taken = new Set<string>()
  /** Requests a new key is refused before it works, as DigitalOcean's are for a few seconds. */
  newKeyRefusals = 0
  /** How many objects or uploads a listing answers before it pages. */
  pageSize = 1000
  /**
   * Faults: an operation name (`DeleteBucket`, `AbortMultipartUpload`,
   * `ListObjectsV2`, …) and how many more times it answers 500
   * `InternalError`, or `{ count, status, code }` to answer another status
   * and S3 code (a 503, a 4xx).
   */
  readonly failNext = new Map<
    string,
    number | { count: number; status?: number; code?: string }
  >()
  /**
   * Dropped answers: an operation name and how many more of its requests
   * have their socket destroyed with no answer, which `fetch` reports as
   * `fetch failed`. With `after: false` the request is dropped before it
   * takes effect; with `after: true` it takes effect (a bucket is made) and
   * only its answer is lost.
   */
  readonly dropNext = new Map<string, { count: number; after: boolean }>()
  /**
   * Cut answers: an operation name and how many more of its requests answer
   * 500 (or `{ count, status }`'s status) with a body that stops after 3 of
   * its 500 bytes, which `fetch` reports as `terminated` when the body is
   * read. The request takes no effect.
   */
  readonly cutNext = new Map<
    string,
    number | { count: number; status: number }
  >()
  /**
   * The calls a test reads the order of: `DeleteBucket <name>` here, and
   * `DeleteKey <key name>` from `FakeCloud`.
   */
  readonly calls: string[] = []
  /** Each bucket's CORS, as the `PutBucketCors` body that set it. */
  readonly cors = new Map<string, string>()
  /**
   * The CORS calls, in order, each with the name of the key that made it:
   * `PutBucketCors <bucket> <key name>`, `DeleteBucketCors …`, `GetBucketCors …`.
   */
  readonly corsCalls: string[] = []
  private readonly refusals = new Map<string, number>()
  private server: Server | undefined
  private nextUpload = 1

  constructor(
    readonly region = 'sfo3',
    readonly keys = new Map<string, FakeSpacesKey>(),
  ) {}

  /**
   * The endpoint and fetch of several regions' fakes as one: `endpoint(region)`
   * is that region's fake, and `fetch` sends each URL to the fake whose
   * endpoint it starts with.
   */
  static route(fakes: FakeSpaces[]): {
    endpoint: (region: string) => string
    fetch: typeof fetch
  } {
    return {
      endpoint: (region): string => {
        const fake = fakes.find((entry) => entry.region === region)
        if (fake == null) throw new Error(`No fake Spaces in ${region}`)
        return fake.endpoint
      },
      fetch: ((url: string | URL | Request, init?: RequestInit) => {
        const href = url instanceof Request ? url.url : String(url)
        const fake = fakes.find((entry) =>
          href.startsWith(`${entry.endpoint}/`),
        )
        if (fake == null) throw new Error(`No fake Spaces serves ${href}`)
        return fake.fetch(url, init)
      }) as typeof fetch,
    }
  }

  /** Makes a key, as `POST /v2/spaces/keys` does; returns its id. */
  addKey(key: FakeSpacesKey): string {
    const id = 'DO' + randomBytes(9).toString('hex').toUpperCase()
    this.keys.set(id, key)
    if (this.newKeyRefusals > 0) this.refusals.set(id, this.newKeyRefusals)
    return id
  }

  /** A fetch that trusts this server's certificate, for clients under test. */
  fetch: typeof fetch = fetch
  /** A dispatcher that trusts it, for a client's verbatim-path requests. */
  dispatcher: Dispatcher | undefined

  async start(): Promise<void> {
    const certificate = createCertificate(['127.0.0.1'])
    const agent = pinnedAgent(publicKeyPin(certificate.cert))
    this.dispatcher = agent
    this.fetch = ((url: string | URL, init?: RequestInit) =>
      fetch(url, {
        ...init,
        // @ts-expect-error undici's dispatcher option
        dispatcher: agent,
      })) as typeof fetch
    const server = createServer(
      { cert: certificate.cert, key: certificate.key },
      (req, res): void => {
        void this.handle(req, res).catch((): void => {
          if (!res.headersSent) this.error(res, 500, 'InternalError')
        })
      },
    )
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', (): void => resolve()),
    )
    this.server = server
    this.endpoint = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server == null) return
    this.server = undefined
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close((): void => resolve()))
  }

  private error(res: ServerResponse, status: number, code: string): void {
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code></Error>`
    res.writeHead(status, { 'content-type': 'application/xml' })
    res.end(body)
  }

  private xml(res: ServerResponse, body: string): void {
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`)
  }

  private empty(res: ServerResponse, status: number): void {
    res.writeHead(status)
    res.end()
  }

  /** The S3 operation a request is, by method, path and query. */
  private static operation(method: string, object: string, url: URL): string {
    const query = url.searchParams
    if (object === '') {
      if (query.has('cors')) {
        if (method === 'PUT') return 'PutBucketCors'
        if (method === 'GET') return 'GetBucketCors'
        if (method === 'DELETE') return 'DeleteBucketCors'
      }
      if (method === 'PUT') return 'CreateBucket'
      if (method === 'HEAD') return 'HeadBucket'
      if (method === 'DELETE') return 'DeleteBucket'
      if (method === 'GET')
        return query.has('uploads') ? 'ListMultipartUploads' : 'ListObjectsV2'
      if (method === 'POST' && query.has('delete')) return 'DeleteObjects'
      return 'Bucket'
    }
    if (method === 'POST' && query.has('uploads'))
      return 'CreateMultipartUpload'
    if (method === 'PUT' && query.has('uploadId')) return 'UploadPart'
    if (method === 'DELETE' && query.has('uploadId'))
      return 'AbortMultipartUpload'
    if (method === 'PUT') return 'PutObject'
    if (method === 'GET') return 'GetObject'
    if (method === 'HEAD') return 'HeadObject'
    if (method === 'DELETE') return 'DeleteObject'
    return 'Object'
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? ''
    const target = req.url ?? '/'
    // The path as sent: S3 takes `.` and `..` key segments as they are.
    const sentPath = target.split('?')[0]!
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const authorization = String(req.headers.authorization ?? '')
    const match = authPattern.exec(authorization)
    const amzDate = String(req.headers['x-amz-date'] ?? '')
    const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '')
    const key = match == null ? undefined : this.keys.get(match[1]!)
    if (match == null || key == null) {
      this.error(res, 403, 'InvalidAccessKeyId')
      return
    }
    const refusals = this.refusals.get(match[1]!) ?? 0
    if (refusals > 0) {
      this.refusals.set(match[1]!, refusals - 1)
      this.error(res, 403, 'InvalidAccessKeyId')
      return
    }
    const when = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate)
    if (when == null || match[3] !== this.region) {
      this.error(res, 403, 'AuthorizationHeaderMalformed')
      return
    }
    const [, y, mo, d, h, mi, s] = when.map(Number) as number[]
    // Headers the client signed besides the three signV4 always signs.
    const signed = Object.fromEntries(
      match[4]!
        .split(';')
        .filter(
          (name) =>
            !['host', 'x-amz-date', 'x-amz-content-sha256'].includes(name),
        )
        .map((name) => [name, String(req.headers[name] ?? '')]),
    )
    const expected = signV4(
      {
        method,
        url: new URL(target, `http://${String(req.headers.host)}`),
        path: sentPath,
        headers: signed,
        payloadHash,
      },
      {
        accessKeyId: match[1]!,
        secretAccessKey: key.secret,
        region: this.region,
        service: 's3',
      },
      new Date(Date.UTC(y!, mo! - 1, d, h, mi, s)),
    ).Authorization!
    if (
      Buffer.byteLength(expected) !== Buffer.byteLength(authorization) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(authorization))
    ) {
      this.error(res, 403, 'SignatureDoesNotMatch')
      return
    }
    if (createHash('sha256').update(body).digest('hex') !== payloadHash) {
      this.error(res, 400, 'XAmzContentSHA256Mismatch')
      return
    }
    const url = new URL(target, 'http://fake')
    const [bucket, ...rest] = sentPath.slice(1).split('/')
    const object = rest.map(decodeURIComponent).join('/')
    const operation = FakeSpaces.operation(method, object, url)
    if (operation === 'DeleteBucket') this.calls.push(`DeleteBucket ${bucket}`)
    const drop = this.dropNext.get(operation)
    if (drop != null && drop.count > 0) {
      this.dropNext.set(operation, { ...drop, count: drop.count - 1 })
      if (!drop.after) {
        req.socket.destroy()
        return
      }
      // The request takes effect; whatever it answers never leaves.
      res.writeHead = ((): ServerResponse => {
        req.socket.destroy()
        return res
      }) as ServerResponse['writeHead']
      res.end = ((): ServerResponse => {
        req.socket.destroy()
        return res
      }) as ServerResponse['end']
    }
    const cut = this.cutNext.get(operation) ?? 0
    const cuts = typeof cut === 'number' ? cut : cut.count
    if (cuts > 0) {
      this.cutNext.set(
        operation,
        typeof cut === 'number' ? cuts - 1 : { ...cut, count: cuts - 1 },
      )
      res.writeHead(typeof cut === 'number' ? 500 : cut.status, {
        'content-length': '500',
      })
      res.write('<Er', () => req.socket.destroy())
      return
    }
    const fault = this.failNext.get(operation) ?? 0
    const failures = typeof fault === 'number' ? fault : fault.count
    if (failures > 0) {
      if (typeof fault === 'number') this.failNext.set(operation, fault - 1)
      else this.failNext.set(operation, { ...fault, count: failures - 1 })
      return typeof fault === 'number'
        ? this.error(res, 500, 'InternalError')
        : this.error(
            res,
            fault.status ?? 500,
            fault.code ??
              (fault.status == null ? 'InternalError' : String(fault.status)),
          )
    }
    const allowed = key.grants === 'all' || key.grants.includes(bucket!)
    const objects = this.buckets.get(bucket!)
    const uploads = this.uploads.get(bucket!) ?? new Map<string, FakeUpload>()
    if (
      ['PutBucketCors', 'GetBucketCors', 'DeleteBucketCors'].includes(operation)
    )
      return this.bucketCors(req, res, operation, bucket!, key, body)
    if (object === '') {
      if (method === 'PUT') {
        if (this.taken.has(bucket!))
          return this.error(res, 409, 'BucketAlreadyExists')
        if (key.grants !== 'all') return this.error(res, 403, 'AccessDenied')
        if (objects != null)
          return this.error(res, 409, 'BucketAlreadyOwnedByYou')
        this.buckets.set(bucket!, new Map())
        return this.empty(res, 200)
      }
      // Another account's bucket refuses every key of this account.
      if (!allowed || (this.taken.has(bucket!) && objects == null))
        return method === 'HEAD'
          ? this.empty(res, 403)
          : this.error(res, 403, 'AccessDenied')
      if (objects == null)
        return method === 'HEAD'
          ? this.empty(res, 404)
          : this.error(res, 404, 'NoSuchBucket')
      if (method === 'HEAD') return this.empty(res, 200)
      if (method === 'DELETE') {
        if (objects.size > 0 || uploads.size > 0)
          return this.error(res, 409, 'BucketNotEmpty')
        this.buckets.delete(bucket!)
        this.uploads.delete(bucket!)
        this.cors.delete(bucket!)
        return this.empty(res, 204)
      }
      if (operation === 'ListMultipartUploads')
        return this.listUploads(res, url, uploads)
      if (operation === 'DeleteObjects')
        return this.deleteObjects(req, res, body, objects)
      if (method === 'GET') return this.listObjects(res, url, objects)
      return this.error(res, 405, 'MethodNotAllowed')
    }
    if (!allowed) return this.error(res, 403, 'AccessDenied')
    if (objects == null) return this.error(res, 404, 'NoSuchBucket')
    const uploadId = url.searchParams.get('uploadId')
    switch (operation) {
      case 'CreateMultipartUpload': {
        const id = `upload-${this.nextUpload++}`
        uploads.set(id, { key: object, parts: new Map() })
        this.uploads.set(bucket!, uploads)
        return this.xml(
          res,
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escape(object)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        )
      }
      case 'UploadPart': {
        const upload = uploads.get(uploadId!)
        const part = Number(url.searchParams.get('partNumber'))
        if (upload == null || upload.key !== object)
          return this.error(res, 404, 'NoSuchUpload')
        if (!Number.isInteger(part) || part < 1 || part > 10000)
          return this.error(res, 400, 'InvalidArgument')
        upload.parts.set(part, body)
        return this.empty(res, 200)
      }
      case 'AbortMultipartUpload': {
        const upload = uploads.get(uploadId!)
        if (upload == null || upload.key !== object)
          return this.error(res, 404, 'NoSuchUpload')
        uploads.delete(uploadId!)
        return this.empty(res, 204)
      }
      case 'PutObject':
        objects.set(object, body)
        return this.empty(res, 200)
      case 'GetObject': {
        const found = objects.get(object)
        if (found == null) return this.error(res, 404, 'NoSuchKey')
        res.writeHead(200, { 'content-length': found.length })
        res.end(found)
        return
      }
      case 'HeadObject':
        return this.empty(res, objects.has(object) ? 200 : 404)
      case 'DeleteObject':
        objects.delete(object)
        return this.empty(res, 204)
      default:
        return this.error(res, 405, 'MethodNotAllowed')
    }
  }

  /**
   * A bucket's CORS: only a full-access key may read or change it, as on
   * DigitalOcean; a `PutBucketCors` needs its body's Content-MD5 and at
   * least one rule with an origin and a method. A bucket with none answers
   * `NoSuchCORSConfiguration`.
   */
  private bucketCors(
    req: IncomingMessage,
    res: ServerResponse,
    operation: string,
    bucket: string,
    key: FakeSpacesKey,
    body: Buffer,
  ): void {
    this.corsCalls.push(`${operation} ${bucket} ${key.name}`)
    if (key.grants !== 'all') return this.error(res, 403, 'AccessDenied')
    if (!this.buckets.has(bucket)) return this.error(res, 404, 'NoSuchBucket')
    if (operation === 'GetBucketCors') {
      const found = this.cors.get(bucket)
      if (found == null) return this.error(res, 404, 'NoSuchCORSConfiguration')
      return this.xml(res, found.replace(/^<\?xml[^>]*\?>/, ''))
    }
    if (operation === 'DeleteBucketCors') {
      this.cors.delete(bucket)
      return this.empty(res, 204)
    }
    if (req.headers['content-md5'] == null)
      return this.error(res, 400, 'MissingContentMD5')
    if (
      req.headers['content-md5'] !==
      createHash('md5').update(body).digest('base64')
    )
      return this.error(res, 400, 'InvalidDigest')
    const text = body.toString()
    if (
      !/<CORSConfiguration[^>]*><CORSRule>.*<AllowedOrigin>[^<]+<\/AllowedOrigin>.*<AllowedMethod>(GET|HEAD|PUT|POST|DELETE)<\/AllowedMethod>.*<\/CORSRule><\/CORSConfiguration>$/s.test(
        text,
      )
    )
      return this.error(res, 400, 'MalformedXML')
    this.cors.set(bucket, text)
    return this.empty(res, 200)
  }

  /**
   * A bucket's CORS rule as the fake holds it, read back from its XML, or
   * undefined when it has none.
   */
  corsRule(bucket: string):
    | {
        origins: string[]
        methods: string[]
        headers: string[]
        maxAgeSeconds: number
      }
    | undefined {
    const xml = this.cors.get(bucket)
    if (xml == null) return undefined
    const all = (name: string): string[] =>
      [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map(
        ([, value]) => unescape(value!),
      )
    return {
      origins: all('AllowedOrigin'),
      methods: all('AllowedMethod'),
      headers: all('AllowedHeader'),
      maxAgeSeconds: Number(all('MaxAgeSeconds')[0]),
    }
  }

  /**
   * DeleteObjects: the keys in the body, at most 1000, with the body's
   * Content-MD5 required as S3 requires it. Quiet: only failures answer.
   */
  private deleteObjects(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    objects: Map<string, Buffer>,
  ): void {
    const md5 = createHash('md5').update(body).digest('base64')
    if (req.headers['content-md5'] == null)
      return this.error(res, 400, 'MissingContentMD5')
    if (req.headers['content-md5'] !== md5)
      return this.error(res, 400, 'InvalidDigest')
    const keys = [
      ...body.toString().matchAll(/<Object><Key>([^<]*)<\/Key><\/Object>/g),
    ].map(([, key]) => unescape(key!))
    // A character XML 1.0 forbids makes the whole body malformed, as on S3.
    if (
      keys.length === 0 ||
      keys.length > 1000 ||
      NOT_XML.test(body.toString())
    )
      return this.error(res, 400, 'MalformedXML')
    for (const key of keys) objects.delete(key)
    this.xml(res, '<DeleteResult></DeleteResult>')
  }

  /** ListObjectsV2: names in order, `pageSize` at a time, each with its `<Size>`. */
  private listObjects(
    res: ServerResponse,
    url: URL,
    objects: Map<string, Buffer>,
  ): void {
    const after = url.searchParams.get('continuation-token')
    const key = listedKey(url)
    const names = [...objects.keys()]
      .sort()
      .filter((name) => after == null || name > after)
    const page = names.slice(0, this.pageSize)
    const more = names.length > page.length
    const listed = page
      .map(
        (name) =>
          `<Contents><Key>${key(name)}</Key><Size>${objects.get(name)!.length}</Size></Contents>`,
      )
      .join('')
    this.xml(
      res,
      `<ListBucketResult><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${listed}${more ? `<NextContinuationToken>${escape(page[page.length - 1]!)}</NextContinuationToken>` : ''}</ListBucketResult>`,
    )
  }

  /** ListMultipartUploads: by key, then upload id, `pageSize` at a time. */
  private listUploads(
    res: ServerResponse,
    url: URL,
    uploads: Map<string, FakeUpload>,
  ): void {
    const keyMarker = url.searchParams.get('key-marker')
    const key = listedKey(url)
    const idMarker = url.searchParams.get('upload-id-marker') ?? ''
    const all = [...uploads.entries()]
      .map(([id, upload]) => ({ id, key: upload.key }))
      .sort((a, b) =>
        a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1,
      )
      .filter(
        (entry) =>
          keyMarker == null ||
          entry.key > keyMarker ||
          (entry.key === keyMarker && entry.id > idMarker),
      )
    const page = all.slice(0, this.pageSize)
    const more = all.length > page.length
    const last = page[page.length - 1]
    const listed = page
      .map(
        (entry) =>
          `<Upload><Key>${key(entry.key)}</Key><UploadId>${entry.id}</UploadId></Upload>`,
      )
      .join('')
    this.xml(
      res,
      `<ListMultipartUploadsResult><IsTruncated>${more}</IsTruncated>${more && last != null ? `<NextKeyMarker>${key(last.key)}</NextKeyMarker><NextUploadIdMarker>${last.id}</NextUploadIdMarker>` : ''}${listed}</ListMultipartUploadsResult>`,
    )
  }
}

/** The text of an XML element, its entities resolved. */
function unescape(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, entity: string) =>
    entity.startsWith('#')
      ? String.fromCharCode(Number(entity.slice(1)))
      : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity]!,
  )
}

/** The characters XML 1.0 forbids, even as character references. */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/

/**
 * How a listing writes a key: escaped, or with `encoding-type=url` encoded
 * as S3 does, a space as `+`.
 */
function listedKey(url: URL): (key: string) => string {
  return url.searchParams.get('encoding-type') === 'url'
    ? (key): string => encodeURIComponent(key).replace(/%20/g, '+')
    : escape
}

/** Escapes text for an XML element. */
function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
