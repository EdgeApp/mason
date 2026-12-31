import { createHash, randomBytes } from 'node:crypto'
import { getGlobalDispatcher, type Dispatcher } from 'undici'
import type { TestSpaceCors } from '../../shared/api/testStorage.js'
import { signV4, uriEncode } from '../../shared/aws/sigv4.js'

/**
 * DigitalOcean Spaces for a host's builds. A Space is an S3 bucket; the host
 * stores objects in it through the `storage` settings area and streams them
 * to testers itself, so the bucket stays private.
 */

export interface SpaceLocation {
  /** The region endpoint, `https://<region>.digitaloceanspaces.com`. */
  endpoint: string
  bucket: string
  region: string
}

const bucketName = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

/**
 * Whether a value is a Space name DigitalOcean accepts: 3 to 63 lowercase
 * letters, digits and dashes, with a letter or digit at each end.
 */
export function isSpaceName(value: unknown): value is string {
  return typeof value === 'string' && bucketName.test(value)
}

const spacesHost =
  /^(?:([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\.)?([a-z0-9]+)\.digitaloceanspaces\.com$/

/**
 * A Space from its URL: `https://<bucket>.<region>.digitaloceanspaces.com`,
 * or the region endpoint with the bucket as its path or given apart.
 */
export function parseSpaceUrl(url: unknown, bucket?: unknown): SpaceLocation {
  if (typeof url !== 'string') throw new Error('The Space URL is required')
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    throw new Error(`${url} is not a URL`)
  }
  const match = spacesHost.exec(parsed.hostname)
  if (parsed.protocol !== 'https:' || match == null)
    throw new Error(
      'A Space URL is https://<name>.<region>.digitaloceanspaces.com',
    )
  const region = match[2]!
  const path = parsed.pathname.replace(/^\/+|\/+$/g, '')
  const name =
    match[1] ??
    (path !== '' ? path : typeof bucket === 'string' ? bucket.trim() : '')
  if (!bucketName.test(name))
    throw new Error(
      'Name the Space: its URL or the bucket field holds no Space name',
    )
  return {
    endpoint: `https://${region}.digitaloceanspaces.com`,
    bucket: name,
    region,
  }
}

export interface SpaceCredentials {
  accessKeyId: string
  secretAccessKey: string
}

/** An S3 error: its HTTP status and S3 code. */
export class SpaceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Its body was cut off, so `code` is only the status: the same request may be asked again. */
    readonly cutOff = false,
  ) {
    super(message)
  }
}

/**
 * The S3 code of a refusal, from its body. A body cut off part way leaves
 * the status as the code: the status had arrived, and still says whether
 * the request was refused.
 */
async function refusalOf(
  response: Response,
): Promise<{ code: string; shown: string; cutOff: boolean }> {
  const status = String(response.status)
  try {
    const text = await response.text()
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? status
    return { code, shown: code, cutOff: false }
  } catch {
    return {
      code: status,
      shown: `${status} (its answer was cut off)`,
      cutOff: true,
    }
  }
}

/** A `destroy` that stopped between batches because its caller is stopping. */
export class SpaceInterrupted extends Error {}

/** The most keys one `DeleteObjects` request may name. */
const DELETE_BATCH = 1000

/** The bucket requests the master makes itself, signed with Signature V4. */
export class SpaceClient {
  constructor(
    private readonly location: Pick<SpaceLocation, 'endpoint' | 'region'>,
    private readonly credentials: SpaceCredentials,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
    /** Sends the requests whose path must stay as it is (`verbatim`); the global one by default. */
    private readonly dispatcher?: Dispatcher,
  ) {}

  /**
   * Sends one signed request. A `verbatim` path goes out as it is, through
   * the dispatcher rather than `fetch`, whose URL would resolve an object
   * key's `.` and `..` segments to another key.
   */
  private async send(
    method: string,
    path: string,
    body?: Buffer,
    query = '',
    extra: Record<string, string> = {},
    verbatim = false,
  ): Promise<Response> {
    const url = new URL(`${this.location.endpoint}/${path}${query}`)
    const payload = body ?? Buffer.alloc(0)
    const payloadHash = createHash('sha256').update(payload).digest('hex')
    const signed = signV4(
      {
        method,
        url,
        ...(verbatim ? { path: `/${path}` } : {}),
        headers: extra,
        payloadHash,
      },
      {
        accessKeyId: this.credentials.accessKeyId,
        secretAccessKey: this.credentials.secretAccessKey,
        region: this.location.region,
        service: 's3',
      },
      this.now(),
    )
    if (verbatim) {
      if (body != null) throw new Error('A verbatim request carries no body')
      const answer = await (this.dispatcher ?? getGlobalDispatcher()).request({
        origin: url.origin,
        path: `/${path}${query}`,
        method: method as Dispatcher.HttpMethod,
        headers: { ...extra, ...signed },
        signal: AbortSignal.timeout(30_000),
      })
      const text = await answer.body.text()
      return new Response(
        [101, 204, 205, 304].includes(answer.statusCode) || method === 'HEAD'
          ? null
          : text,
        { status: answer.statusCode },
      )
    }
    return await this.fetcher(url, {
      method,
      headers: { ...extra, ...signed },
      ...(method === 'GET' || method === 'HEAD' || method === 'DELETE'
        ? {}
        : { body: new Uint8Array(payload) }),
      signal: AbortSignal.timeout(30_000),
    })
  }

  private async fail(response: Response, what: string): Promise<never> {
    const { code, shown, cutOff } = await refusalOf(response)
    throw new SpaceError(
      response.status,
      code,
      `${what}: ${shown}${response.status === 403 ? ' (the key cannot use this Space)' : ''}`,
      cutOff,
    )
  }

  /** Whether the bucket exists for these credentials. */
  async exists(bucket: string): Promise<boolean> {
    const response = await this.send('HEAD', bucket)
    if (response.ok) return true
    if (response.status === 404) return false
    throw new SpaceError(
      response.status,
      response.status === 403 ? 'AccessDenied' : String(response.status),
      `Space ${bucket}: ${response.status === 403 ? 'AccessDenied (the key cannot use this Space)' : response.status}`,
    )
  }

  /**
   * Makes a private bucket. One this account already owns is fine, unless
   * `adopt` is false: then it is `BucketAlreadyOwnedByYou`, for a caller
   * that must never take over a bucket it did not make.
   */
  async create(bucket: string, adopt = true): Promise<void> {
    const response = await this.send('PUT', bucket)
    if (response.ok) return
    const { code, shown, cutOff } = await refusalOf(response)
    if (code === 'BucketAlreadyOwnedByYou' && adopt) return
    throw new SpaceError(
      response.status,
      code,
      code === 'BucketAlreadyExists'
        ? `The Space name ${bucket} is taken by another account; choose another`
        : code === 'BucketAlreadyOwnedByYou'
          ? `A Space named ${bucket} already exists in this account`
          : `Could not make Space ${bucket}: ${shown}`,
      cutOff,
    )
  }

  async put(bucket: string, key: string, body: Buffer): Promise<void> {
    const response = await this.send('PUT', objectPath(bucket, key), body)
    if (!response.ok) await this.fail(response, `Writing ${key}`)
  }
  async get(bucket: string, key: string): Promise<Buffer> {
    const response = await this.send('GET', objectPath(bucket, key))
    if (!response.ok) await this.fail(response, `Reading ${key}`)
    return Buffer.from(await response.arrayBuffer())
  }
  async delete(bucket: string, key: string): Promise<void> {
    await this.deleteAt(bucket, key, false)
  }
  /**
   * Deletes one object. A `verbatim` path goes out as it is, so a key with a
   * `.` or `..` segment names itself, never an object or bucket a URL would
   * resolve it to.
   */
  private async deleteAt(
    bucket: string,
    key: string,
    verbatim: boolean,
  ): Promise<void> {
    const response = await this.send(
      'DELETE',
      objectPath(bucket, key),
      undefined,
      '',
      {},
      verbatim,
    )
    if (!response.ok && response.status !== 404)
      await this.fail(response, `Deleting ${key}`)
  }
  /** Every object in the bucket, with its size in bytes. */
  async keys(bucket: string): Promise<Array<{ key: string; size: number }>> {
    const out: Array<{ key: string; size: number }> = []
    let token: string | undefined
    do {
      const page = await this.page(bucket, token)
      out.push(...page.keys)
      token = page.next
    } while (token != null)
    return out
  }
  /** One `ListObjectsV2` page of the bucket, and the token of the next, if any. */
  private async page(
    bucket: string,
    token: string | undefined,
  ): Promise<{ keys: Array<{ key: string; size: number }>; next?: string }> {
    const response = await this.send(
      'GET',
      bucket,
      undefined,
      `?list-type=2&encoding-type=url${token == null ? '' : `&continuation-token=${encodeURIComponent(token)}`}`,
    )
    if (!response.ok) await this.fail(response, `Listing Space ${bucket}`)
    const text = await response.text()
    const keys: Array<{ key: string; size: number }> = []
    for (const [, entry] of text.matchAll(/<Contents>(.*?)<\/Contents>/gs)) {
      const key = urlElement(entry!, 'Key')
      if (key == null) continue
      keys.push({ key, size: Number(element(entry!, 'Size') ?? 0) })
    }
    const next = element(text, 'NextContinuationToken')
    return next == null || next === '' ? { keys } : { keys, next }
  }
  /**
   * Deletes up to 1000 objects in one `DeleteObjects` request. The keys
   * travel in its body, so a key with a `.` or `..` segment is deleted as it
   * is, never at the path a URL would resolve it to. A key holding a
   * character XML 1.0 forbids even as a reference (most C0 controls), which
   * would make the whole body `MalformedXML`, is deleted on its own at its
   * percent-encoded path instead, sent verbatim so its `.` and `..` segments
   * stay inside this bucket. Any key the answer names as failed throws.
   */
  async deleteObjects(bucket: string, keys: string[]): Promise<void> {
    if (keys.length > DELETE_BATCH)
      throw new Error(`DeleteObjects takes at most ${DELETE_BATCH} keys`)
    for (const key of keys)
      if (NOT_XML.test(key)) await this.deleteAt(bucket, key, true)
    const batch = keys.filter((key) => !NOT_XML.test(key))
    if (batch.length === 0) return
    const body = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${batch
        .map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`)
        .join('')}</Delete>`,
    )
    const response = await this.send('POST', bucket, body, '?delete', {
      'content-md5': createHash('md5').update(body).digest('base64'),
      'content-type': 'application/xml',
    })
    if (!response.ok)
      await this.fail(response, `Deleting the objects of Space ${bucket}`)
    const text = await response.text()
    const failed = /<Error>(.*?)<\/Error>/s.exec(text)?.[1]
    if (failed != null) {
      const code = element(failed, 'Code') ?? 'InternalError'
      throw new SpaceError(
        500,
        code,
        `Deleting ${element(failed, 'Key') ?? 'an object'}: ${code}`,
      )
    }
  }
  /**
   * How many objects the bucket holds, and their bytes, summed a listing
   * page at a time, so a Space of millions of objects holds one page in
   * memory.
   */
  async usage(bucket: string): Promise<{ objects: number; bytes: number }> {
    let objects = 0
    let bytes = 0
    let token: string | undefined
    do {
      const page = await this.page(bucket, token)
      objects += page.keys.length
      for (const entry of page.keys) bytes += entry.size
      token = page.next
    } while (token != null)
    return { objects, bytes }
  }
  /** The bucket's unfinished multipart uploads. */
  async uploads(bucket: string): Promise<Array<{ key: string; id: string }>> {
    const out: Array<{ key: string; id: string }> = []
    let marker: { key: string; id: string } | undefined
    for (;;) {
      const response = await this.send(
        'GET',
        bucket,
        undefined,
        `?uploads&encoding-type=url${marker == null ? '' : `&key-marker=${encodeURIComponent(marker.key)}&upload-id-marker=${encodeURIComponent(marker.id)}`}`,
      )
      if (!response.ok)
        await this.fail(response, `Listing the uploads of Space ${bucket}`)
      const text = await response.text()
      for (const [, entry] of text.matchAll(/<Upload>(.*?)<\/Upload>/gs)) {
        const key = urlElement(entry!, 'Key')
        const id = element(entry!, 'UploadId')
        if (key != null && id != null) out.push({ key, id })
      }
      if (element(text, 'IsTruncated') !== 'true') return out
      const key = urlElement(text, 'NextKeyMarker')
      const id = element(text, 'NextUploadIdMarker')
      if (key == null || id == null) return out
      marker = { key, id }
    }
  }
  /**
   * Stops an unfinished multipart upload and drops its parts. There is no
   * batch form to carry the key in a body, so a key with a `.` or `..`
   * segment is sent at its path verbatim.
   */
  async abort(bucket: string, key: string, id: string): Promise<void> {
    const response = await this.send(
      'DELETE',
      objectPath(bucket, key),
      undefined,
      `?uploadId=${encodeURIComponent(id)}`,
      {},
      key.split('/').some((segment) => segment === '.' || segment === '..'),
    )
    if (!response.ok && response.status !== 404)
      await this.fail(response, `Stopping the upload of ${key}`)
  }
  /**
   * Empties and deletes a bucket; a bucket already gone is fine. Unfinished
   * multipart uploads are aborted first, since DigitalOcean refuses to delete
   * a bucket while one remains (`BucketNotEmpty`), then the objects go a
   * listing page (up to 1000) per `DeleteObjects`, then the bucket.
   * `stopped` is asked before each abort and each page: once it answers
   * true, `destroy` throws `SpaceInterrupted` and leaves the rest.
   */
  async destroy(
    bucket: string,
    stopped: () => boolean = () => false,
  ): Promise<void> {
    const halt = (): void => {
      if (stopped())
        throw new SpaceInterrupted(`Emptying Space ${bucket} was stopped`)
    }
    if (!(await this.exists(bucket))) return
    for (const upload of await this.uploads(bucket)) {
      halt()
      await this.abort(bucket, upload.key, upload.id)
    }
    let token: string | undefined
    do {
      halt()
      const page = await this.page(bucket, token)
      await this.deleteObjects(
        bucket,
        page.keys.map((entry) => entry.key),
      )
      token = page.next
    } while (token != null)
    const response = await this.send('DELETE', bucket)
    if (!response.ok && response.status !== 404)
      await this.fail(response, `Deleting Space ${bucket}`)
  }

  /**
   * Replaces the bucket's CORS with one rule (`PutBucketCors`): its body
   * carries a `Content-MD5`, as S3 requires. DigitalOcean takes it only
   * from a full-access key.
   */
  async putCors(bucket: string, cors: TestSpaceCors): Promise<void> {
    const body = Buffer.from(corsXml(cors))
    const response = await this.send('PUT', bucket, body, '?cors', {
      'content-md5': createHash('md5').update(body).digest('base64'),
      'content-type': 'application/xml',
    })
    if (!response.ok)
      await this.fail(response, `Setting the CORS of Space ${bucket}`)
  }

  /** Removes the bucket's CORS (`DeleteBucketCors`); none there is fine. */
  async deleteCors(bucket: string): Promise<void> {
    const response = await this.send('DELETE', bucket, undefined, '?cors')
    if (!response.ok && response.status !== 404)
      await this.fail(response, `Clearing the CORS of Space ${bucket}`)
  }

  /**
   * Puts, reads and deletes a check object: the key can use the Space as
   * storage. A caller that tries again passes every try the same `key`
   * (`checkKey`), so the one that passes deletes what a failed one left.
   */
  async check(bucket: string, key = checkKey()): Promise<void> {
    if (!(await this.exists(bucket)))
      throw new SpaceError(404, 'NoSuchBucket', `Space ${bucket}: NoSuchBucket`)
    const body = Buffer.from(`Mason storage check ${key}`)
    await this.put(bucket, key, body)
    try {
      if (!(await this.get(bucket, key)).equals(body))
        throw new SpaceError(
          500,
          'Mismatch',
          'The Space returned other bytes than were written',
        )
    } finally {
      await this.delete(bucket, key)
    }
  }
}

/** A new check object's key, for `SpaceClient.check`. */
export function checkKey(): string {
  return `mason-check/${randomBytes(8).toString('hex')}`
}

/**
 * A `CORSConfiguration` of one rule: its origins, methods and headers, and
 * its `MaxAgeSeconds`, the defaults (`*`, 3000) filled in.
 */
export function corsXml(cors: TestSpaceCors): string {
  const each = (name: string, values: string[]): string =>
    values.map((value) => `<${name}>${escapeXml(value)}</${name}>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule>${each(
    'AllowedOrigin',
    cors.origins,
  )}${each('AllowedMethod', cors.methods)}${each(
    'AllowedHeader',
    cors.allowedHeaders ?? ['*'],
  )}<MaxAgeSeconds>${cors.maxAgeSeconds ?? 3000}</MaxAgeSeconds></CORSRule></CORSConfiguration>`
}

/** An object's path, its key encoded segment by segment as SigV4 signs it. */
function objectPath(bucket: string, key: string): string {
  return `${bucket}/${key.split('/').map(uriEncode).join('/')}`
}

/**
 * The characters XML 1.0 forbids, even as character references: a key
 * holding one cannot travel in a `DeleteObjects` body.
 */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/

/** Escapes text for an XML element. */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\t]/g, (c) => `&#${c.charCodeAt(0)};`)
}

/**
 * A key element of a listing asked with `encoding-type=url`, decoded: S3
 * writes a space as `+` and a `+` as `%2B`; DigitalOcean writes both
 * percent-encoded.
 */
function urlElement(xml: string, name: string): string | undefined {
  const raw = element(xml, name)
  return raw == null ? undefined : decodeURIComponent(raw.replace(/\+/g, ' '))
}

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** The text of the first `<name>` element in an S3 XML answer, unescaped. */
function element(xml: string, name: string): string | undefined {
  const raw = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]
  return raw?.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (
      _,
      named: string | undefined,
      dec: string | undefined,
      hex: string | undefined,
    ) =>
      named != null
        ? entities[named]!
        : String.fromCodePoint(dec != null ? Number(dec) : parseInt(hex!, 16)),
  )
}
