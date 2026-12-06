/**
 * HTTPS to a UDM conditioner, pinned to its certificate hash: pairing by key,
 * then signed requests.
 */
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { connect } from 'node:tls'
import { Agent, fetch } from 'undici'
import { parseConditionerKey } from './pairingKey.js'
import {
  HEADER_PAIRING,
  pairingMac,
  proofMatches,
  randomNonce,
  rootKey,
  signRequest,
} from './sign.js'

const TIMEOUT_MS = 15_000
/** How long a TCP and TLS connect may take before it is abandoned. */
export const CONNECT_TIMEOUT_MS = 10_000
const agents = new Map<string, Agent>()

/** A status other than 2xx from the conditioner, with its `error`. */
export class ConditionerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ConditionerError'
  }
}

/** base64url SHA-256 of a DER certificate: what a pairing key's certHash names. */
export function derHash(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('base64url')
}

/**
 * An agent that trusts only the server whose certificate hashes to
 * `certHash`. The certificate is self-signed, so the chain is not checked:
 * the TLS socket is opened here and the peer's certificate compared with the
 * pin before any request byte is written. A connect that has not finished
 * within `connectTimeoutMs` (a gateway that drops packets) is destroyed.
 */
export function conditionerAgent(
  certHash: string,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
): Agent {
  const cached = `${certHash} ${connectTimeoutMs}`
  let agent = agents.get(cached)
  if (agent != null) return agent
  agent = new Agent({
    connect: (options, callback): void => {
      let settled = false
      const done = (error: Error | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error == null) callback(null, socket)
        else {
          socket.destroy()
          callback(error, null)
        }
      }
      const socket = connect({
        host: options.hostname,
        port: Number(options.port || 443),
        ...(isIP(options.hostname) === 0
          ? { servername: options.hostname }
          : {}),
        rejectUnauthorized: false,
        ALPNProtocols: ['http/1.1'],
      })
      socket.once('secureConnect', () => {
        const raw = socket.getPeerCertificate(false)?.raw
        done(
          raw != null && derHash(raw) === certHash
            ? null
            : new Error(
                "The conditioner's certificate does not match the pairing key",
              ),
        )
      })
      socket.once('error', (error) => done(error))
      // Called only after this returns: `done` runs on the socket's events.
      const timer = setTimeout(() => {
        done(
          new Error(
            `Timed out connecting to the conditioner at ${options.hostname}:${options.port}`,
          ),
        )
      }, connectTimeoutMs)
    },
  })
  agents.set(cached, agent)
  return agent
}

/** `https://<address><path>` for a `host:port` address. */
export function conditionerUrl(address: string, path: string): string {
  const url = new URL(`https://${address}`)
  if (url.pathname !== '/' || url.search !== '' || url.username !== '')
    throw new Error(
      `Expected a conditioner address like host:port, got ${address}`,
    )
  return `https://${url.host}${path}`
}

export interface ConditionerResponse {
  status: number
  body: unknown
}

async function send(
  address: string,
  certHash: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: string | undefined,
): Promise<ConditionerResponse> {
  const response = await fetch(conditionerUrl(address, path), {
    method,
    headers:
      body == null
        ? headers
        : { 'Content-Type': 'application/json', ...headers },
    body,
    dispatcher: conditionerAgent(certHash),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await response.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {}
  return { status: response.status, body: parsed }
}

function errorOf(response: ConditionerResponse): string {
  const body = response.body as { error?: unknown } | null
  return typeof body?.error === 'string'
    ? body.error
    : `HTTP ${response.status}`
}

export interface PairOptions {
  /** `host:port` of the conditioner. */
  address: string
  /** The `masonudm1:` key it printed. */
  key: string
  /** The master's identity fingerprint. */
  masterId: string
  /** 32 random bytes in base64url; fresh by default. */
  masterNonce?: string
}

export interface PairedConditioner {
  certHash: string
  rootKey: Buffer
  version: string
  interfaces: unknown[]
}

/**
 * Pairs with the conditioner that printed `key`: sends `POST /v1/pair` with
 * the pairing MAC and derives the root key, which is returned only once the
 * conditioner's proof shows it derived the same one.
 */
export async function pairConditioner(
  options: PairOptions,
): Promise<PairedConditioner> {
  const { certHash, secret } = parseConditionerKey(options.key)
  const masterNonce = options.masterNonce ?? randomNonce(32)
  const secretBytes = Buffer.from(secret, 'base64url')
  const response = await send(
    options.address,
    certHash,
    'POST',
    '/v1/pair',
    {
      [HEADER_PAIRING]: pairingMac(secretBytes, options.masterId, masterNonce),
    },
    JSON.stringify({ masterId: options.masterId, masterNonce }),
  )
  if (response.status !== 200)
    throw new ConditionerError(
      response.status,
      `The conditioner refused to pair: ${errorOf(response)}`,
    )
  const body = response.body as {
    conditionerNonce?: unknown
    proof?: unknown
    version?: unknown
    interfaces?: unknown
  }
  if (
    typeof body?.conditionerNonce !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(body.conditionerNonce)
  )
    throw new ConditionerError(200, 'The conditioner sent no conditionerNonce')
  const root = rootKey(secretBytes, masterNonce, body.conditionerNonce)
  if (!proofMatches(body.proof, root, masterNonce, body.conditionerNonce))
    throw new ConditionerError(
      200,
      "The conditioner's pairing proof does not match; it did not derive the same key",
    )
  return {
    certHash,
    rootKey: root,
    version: typeof body.version === 'string' ? body.version : '',
    interfaces: Array.isArray(body.interfaces) ? body.interfaces : [],
  }
}

export interface RequestOptions {
  address: string
  certHash: string
  method: string
  /** The path with its query. */
  path: string
  /** JSON text, or a value to send as JSON. */
  body?: unknown
  /** Signs with this key (the root key, or a node key) when given. */
  key?: Buffer
  /** `master` or the node's identity fingerprint; `master` by default. */
  keyId?: string
  /** Extra headers, applied after the signature's. */
  headers?: Record<string, string>
}

export interface SentResponse extends ConditionerResponse {
  /** The headers sent, so a caller can replay them. */
  sent: Record<string, string>
}

/** One request to a paired conditioner, signed when `key` is given. */
export async function conditionerRequest(
  options: RequestOptions,
): Promise<SentResponse> {
  const body =
    options.body == null
      ? undefined
      : typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body)
  const sent = {
    ...(options.key == null
      ? {}
      : signRequest({
          key: options.key,
          keyId: options.keyId ?? 'master',
          method: options.method,
          path: options.path,
          body: body ?? '',
        })),
    ...options.headers,
  }
  const response = await send(
    options.address,
    options.certHash,
    options.method,
    options.path,
    sent,
    body,
  )
  return { ...response, sent }
}

/** `conditionerRequest` that throws ConditionerError unless it gets a 2xx. */
export async function conditionerCall(
  options: RequestOptions,
): Promise<unknown> {
  const response = await conditionerRequest(options)
  if (response.status < 200 || response.status > 299)
    throw new ConditionerError(
      response.status,
      `${options.method} ${options.path}: ${errorOf(response)}`,
    )
  return response.body
}
