import { sha256Hex, signV4 } from './sigv4.js'

/**
 * One AWS Device Farm API call (awsJson1.1), signed with the shared SigV4
 * signer. Device Farm exists only in us-west-2, so every call goes there
 * whatever region an account stores. Node only: nothing under src/web
 * imports it.
 */

/** Device Farm's only region. */
export const DEVICE_FARM_REGION = 'us-west-2'
/** Device Farm's API endpoint. */
export const DEVICE_FARM_ENDPOINT = `https://devicefarm.${DEVICE_FARM_REGION}.amazonaws.com/`
/** The `x-amz-target` prefix of every Device Farm operation. */
export const DEVICE_FARM_TARGET = 'DeviceFarm_20150623.'

/** The key a call is signed with. */
export interface DeviceFarmCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

export interface DeviceFarmCallOptions {
  /** Another endpoint: a fake in tests, `MAESTRO_D_DEVICEFARM_ENDPOINT`. */
  endpoint?: string
  fetch?: typeof fetch
  now?: () => Date
  signal?: AbortSignal
}

/** The class of a Device Farm refusal the caller acts on. */
export type DeviceFarmErrorKind = 'auth' | 'not-found' | 'throttled' | 'other'

const AUTH_CODES = new Set([
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'InvalidClientTokenId',
  'IncompleteSignatureException',
  'MissingAuthenticationTokenException',
  'ExpiredTokenException',
  'AccessDeniedException',
])
const THROTTLE_CODES = new Set([
  'ThrottlingException',
  'TooManyRequestsException',
  'RequestLimitExceeded',
])

/** A call Device Farm answered with an error; its message names no key. */
export class DeviceFarmError extends Error {
  constructor(
    readonly kind: DeviceFarmErrorKind,
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'DeviceFarmError'
  }
}

/** `text` with the credentials' key id, secret and token taken out. */
export function redactKey(
  text: string,
  credentials: DeviceFarmCredentials,
): string {
  let out = text
  for (const secret of [
    credentials.secretAccessKey,
    credentials.sessionToken,
    credentials.accessKeyId,
  ])
    if (secret != null && secret !== '')
      out = out.split(secret).join('[redacted]')
  return out
}

/** The error code of an awsJson answer: its header, else its body's `__type`. */
function errorCode(
  header: string | null,
  body: Record<string, unknown>,
): string {
  const raw =
    header ??
    (typeof body.__type === 'string' ? body.__type : undefined) ??
    (typeof body.code === 'string' ? body.code : '')
  // `Code:http://…` in the header, `com.amazonaws…#Code` in a body.
  return raw.split(':')[0]!.split('#').pop()!
}

function kindOf(code: string, status: number): DeviceFarmErrorKind {
  if (AUTH_CODES.has(code) || status === 401 || status === 403) return 'auth'
  if (code === 'NotFoundException' || status === 404) return 'not-found'
  if (THROTTLE_CODES.has(code) || status === 429) return 'throttled'
  return 'other'
}

/**
 * Calls Device Farm's `target` operation with `body` and answers its JSON.
 * A non-2xx answer throws `DeviceFarmError`; a network failure or a timeout
 * throws as `fetch` does.
 */
export async function deviceFarmCall<T = Record<string, unknown>>(
  credentials: DeviceFarmCredentials,
  target: string,
  body: Record<string, unknown>,
  options: DeviceFarmCallOptions = {},
): Promise<T> {
  const url = new URL(options.endpoint ?? DEVICE_FARM_ENDPOINT)
  const payload = JSON.stringify(body)
  const headers = {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-target': `${DEVICE_FARM_TARGET}${target}`,
  }
  const signed = signV4(
    { method: 'POST', url, headers, payloadHash: sha256Hex(payload) },
    {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken == null
        ? {}
        : { sessionToken: credentials.sessionToken }),
      region: DEVICE_FARM_REGION,
      service: 'devicefarm',
    },
    (options.now ?? ((): Date => new Date()))(),
  )
  const response = await (options.fetch ?? fetch)(url, {
    method: 'POST',
    headers: { ...headers, ...signed },
    body: payload,
    ...(options.signal == null ? {} : { signal: options.signal }),
  })
  const text = await response.text()
  let answer: Record<string, unknown> = {}
  try {
    const parsed: unknown = text === '' ? {} : JSON.parse(text)
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed))
      answer = parsed as Record<string, unknown>
  } catch {
    // A proxy's error page; the status says enough.
  }
  if (response.ok) return answer as T
  const code =
    errorCode(response.headers.get('x-amzn-errortype'), answer) ||
    `HTTP ${response.status}`
  const detail =
    typeof answer.message === 'string'
      ? answer.message
      : typeof answer.Message === 'string'
        ? answer.Message
        : ''
  throw new DeviceFarmError(
    kindOf(code, response.status),
    code,
    response.status,
    redactKey(
      `Device Farm ${target}: ${code}${detail === '' ? '' : `: ${detail}`}`,
      credentials,
    ),
  )
}
