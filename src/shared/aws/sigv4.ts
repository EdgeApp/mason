import { createHash, createHmac } from 'node:crypto'

/**
 * AWS Signature Version 4, shared by S3 storage, DigitalOcean Spaces, App
 * Store notarization uploads and Device Farm. Node only: nothing under
 * src/web imports it.
 */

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

export function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** URI-encodes per SigV4: RFC 3986 unreserved characters stay literal. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

export function canonicalUri(url: URL): string {
  if (url.pathname === '' || url.pathname === '/') return '/'
  // The URL may carry WHATWG percent-encoding; normalise to SigV4's, once.
  return url.pathname
    .split('/')
    .map((segment: string): string => uriEncode(decodeURIComponent(segment)))
    .join('/')
}

export function canonicalQuery(url: URL): string {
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

function amzDateOf(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

function signature(
  credentials: SigV4Credentials,
  date: string,
  stringToSign: string,
): string {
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
  return createHmac('sha256', signingKey).update(stringToSign).digest('hex')
}

/**
 * AWS Signature V4 headers for one request: `Authorization`, `x-amz-date`,
 * `x-amz-content-sha256`, and `x-amz-security-token` when the credentials
 * carry a session token. The caller sends its own headers and these.
 */
export function signV4(
  request: {
    method: string
    url: URL
    headers: Record<string, string>
    payloadHash: string
  },
  credentials: SigV4Credentials,
  now: Date,
): Record<string, string> {
  const amzDate = amzDateOf(now)
  const date = amzDate.slice(0, 8)
  const headers = new Map<string, string>()
  for (const [name, value] of Object.entries(request.headers)) {
    headers.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  }
  headers.set('host', request.url.host)
  headers.set('x-amz-date', amzDate)
  headers.set('x-amz-content-sha256', request.payloadHash)
  if (credentials.sessionToken != null) {
    headers.set('x-amz-security-token', credentials.sessionToken)
  }
  const names = [...headers.keys()].sort()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(request.url),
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
  const signed: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature(credentials, date, stringToSign)}`,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': request.payloadHash,
  }
  if (credentials.sessionToken != null) {
    signed['x-amz-security-token'] = credentials.sessionToken
  }
  return signed
}

/**
 * A URL signed with AWS Signature V4 in its query string, valid for
 * `expiresSeconds` from `now`: whoever holds it makes that one request, and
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
  const amzDate = amzDateOf(now)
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
  if (credentials.sessionToken != null) {
    url.searchParams.set('X-Amz-Security-Token', credentials.sessionToken)
  }
  url.searchParams.set('X-Amz-SignedHeaders', 'host')
  const query = canonicalQuery(url)
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(url),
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
  // The query is written as it was signed: sorted and RFC 3986-encoded.
  return `${url.origin}${canonicalUri(url)}?${query}&X-Amz-Signature=${signature(credentials, date, stringToSign)}`
}
