/**
 * AWS Signature V4: request headers and presigned URLs. Shared by the
 * host's S3 storage, the master's Spaces client, the Apple notary upload,
 * Device Farm and the test fakes.
 */
import { createHash, createHmac } from 'node:crypto'

/** The key a request is signed with, and the scope it is signed for. */
export interface SigV4Credentials {
  accessKeyId: string
  secretAccessKey: string
  /** A temporary credential's session token, signed with the request. */
  sessionToken?: string
  region: string
  service: string
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** URI-encodes per SigV4: RFC 3986 unreserved characters stay literal. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function canonicalUri(pathname: string): string {
  if (pathname === '' || pathname === '/') return '/'
  // The URL may carry WHATWG percent-encoding; normalise to SigV4's, once.
  return pathname
    .split('/')
    .map((segment: string): string => uriEncode(decodeURIComponent(segment)))
    .join('/')
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams]
    .map(([name, value]): [string, string] => [
      uriEncode(name),
      uriEncode(value),
    ])
    .sort(([a, x], [b, y]): number =>
      a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
    )
    .map(([name, value]): string => `${name}=${value}`)
    .join('&')
}

/**
 * AWS Signature V4 headers for one request, with `x-amz-security-token`
 * when the credentials carry a session token.
 */
export function signV4(
  request: {
    method: string
    url: URL
    /**
     * The path as sent, when it is not `url`'s: S3 takes an object key's
     * `.` and `..` segments as they are, which a URL resolves away.
     */
    path?: string
    headers: Record<string, string>
    payloadHash: string
  },
  credentials: SigV4Credentials,
  now: Date,
): Record<string, string> {
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const date = amzDate.slice(0, 8)
  const headers = new Map<string, string>()
  for (const [name, value] of Object.entries(request.headers)) {
    headers.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }
  headers.set('host', request.url.host)
  headers.set('x-amz-date', amzDate)
  headers.set('x-amz-content-sha256', request.payloadHash)
  if (credentials.sessionToken != null)
    headers.set('x-amz-security-token', credentials.sessionToken)
  const names = [...headers.keys()].sort()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(request.path ?? request.url.pathname),
    canonicalQuery(request.url),
    names
      .map((name: string): string => `${name}:${headers.get(name)}\n`)
      .join(''),
    signedHeaders,
    request.payloadHash,
  ].join('\n')
  const scope = `${date}/${credentials.region}/${credentials.service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const signingKey = hmac(
    hmac(
      hmac(
        hmac(`AWS4${credentials.secretAccessKey}`, date),
        credentials.region,
      ),
      credentials.service,
    ),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey)
    .update(stringToSign)
    .digest('hex')
  return {
    Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': request.payloadHash,
    ...(credentials.sessionToken == null
      ? {}
      : { 'x-amz-security-token': credentials.sessionToken }),
  }
}

/**
 * A GET URL signed with AWS Signature V4 in its query string, valid for
 * `expiresSeconds` from `now`: whoever holds it reads that one object, and
 * the query's other parameters (`response-content-disposition`, say) are
 * signed with it. A session token goes in the query as
 * `X-Amz-Security-Token`, signed too.
 */
export function presignV4(
  request: { method: string; url: URL },
  credentials: SigV4Credentials,
  now: Date,
  expiresSeconds: number,
): string {
  if (
    !Number.isSafeInteger(expiresSeconds) ||
    expiresSeconds < 1 ||
    expiresSeconds > 604800
  )
    throw new Error('A signed URL lasts 1 second to 7 days')
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const date = amzDate.slice(0, 8)
  const scope = `${date}/${credentials.region}/${credentials.service}/aws4_request`
  const url = new URL(request.url.href)
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  url.searchParams.set(
    'X-Amz-Credential',
    `${credentials.accessKeyId}/${scope}`,
  )
  url.searchParams.set('X-Amz-Date', amzDate)
  url.searchParams.set('X-Amz-Expires', String(expiresSeconds))
  url.searchParams.set('X-Amz-SignedHeaders', 'host')
  if (credentials.sessionToken != null)
    url.searchParams.set('X-Amz-Security-Token', credentials.sessionToken)
  const query = canonicalQuery(url)
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(url.pathname),
    query,
    `host:${url.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const signingKey = hmac(
    hmac(
      hmac(
        hmac(`AWS4${credentials.secretAccessKey}`, date),
        credentials.region,
      ),
      credentials.service,
    ),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey)
    .update(stringToSign)
    .digest('hex')
  // The query is written as it was signed: sorted and RFC 3986-encoded.
  return `${url.origin}${canonicalUri(url.pathname)}?${query}&X-Amz-Signature=${signature}`
}
