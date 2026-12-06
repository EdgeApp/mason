/**
 * The keys and MACs of the UDM conditioner's pairing exchange and signed
 * requests: the master's half of udm-conditioner/src/mason_udm_conditioner/
 * auth.py. Both sides check themselves against
 * udm-conditioner/tests/vectors.json. udm-conditioner/docs/API.md describes
 * the scheme.
 */
import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

export const MASTER_KEY_ID = 'master'

export const HEADER_KEY = 'X-Mason-Key'
export const HEADER_TIME = 'X-Mason-Time'
export const HEADER_NONCE = 'X-Mason-Nonce'
export const HEADER_SIGNATURE = 'X-Mason-Signature'
export const HEADER_PAIRING = 'X-Mason-Pairing'

const PAIR_LABEL = 'mason-udm-pair-v1'
const ROOT_INFO = 'mason-udm-root-v1'
const PROOF_LABEL = 'mason-udm-paired-v1'
const NODE_INFO = 'mason-udm-node-v1:'
const SIGN_LABEL = 'mason-udm-v1'

/** HKDF-SHA256 (RFC 5869). */
export function hkdf(
  ikm: Buffer,
  salt: Buffer,
  info: Buffer | string,
  length = 32,
): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
}

function mac(key: Buffer, text: string): Buffer {
  return createHmac('sha256', key).update(text).digest()
}

/** `n` random bytes in base64url: the pairing and request nonces. */
export function randomNonce(n: number): string {
  return randomBytes(n).toString('base64url')
}

/** `X-Mason-Pairing`: proves the master holds the printed secret. */
export function pairingMac(
  secret: Buffer,
  masterId: string,
  masterNonce: string,
): string {
  return mac(secret, `${PAIR_LABEL}\n${masterId}\n${masterNonce}`).toString(
    'base64url',
  )
}

/** The root key both sides derive; it never crosses the wire. */
export function rootKey(
  secret: Buffer,
  masterNonce: string,
  conditionerNonce: string,
): Buffer {
  const salt = Buffer.concat([
    Buffer.from(masterNonce, 'base64url'),
    Buffer.from(conditionerNonce, 'base64url'),
  ])
  return hkdf(secret, salt, ROOT_INFO)
}

/** The pair response's proof that the conditioner derived the same root key. */
export function pairingProof(
  root: Buffer,
  masterNonce: string,
  conditionerNonce: string,
): string {
  return mac(
    root,
    `${PROOF_LABEL}\n${masterNonce}\n${conditionerNonce}`,
  ).toString('base64url')
}

/** Whether `proof` is the conditioner's proof for `root`, in constant time. */
export function proofMatches(
  proof: unknown,
  root: Buffer,
  masterNonce: string,
  conditionerNonce: string,
): boolean {
  if (typeof proof !== 'string') return false
  const want = Buffer.from(pairingProof(root, masterNonce, conditionerNonce))
  const got = Buffer.from(proof)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** A node's signing key, derived from the root key so the root never leaves the master. */
export function nodeKey(root: Buffer, keyId: string): Buffer {
  return hkdf(root, Buffer.alloc(0), NODE_INFO + keyId)
}

export function canonicalRequest(
  method: string,
  path: string,
  time: string,
  nonce: string,
  body: Buffer | string,
): string {
  const digest = createHash('sha256').update(body).digest('hex')
  return `${SIGN_LABEL}\n${method}\n${path}\n${time}\n${nonce}\n${digest}`
}

export function requestSignature(
  key: Buffer,
  method: string,
  path: string,
  time: string,
  nonce: string,
  body: Buffer | string,
): string {
  return (
    'v1=' +
    mac(key, canonicalRequest(method, path, time, nonce, body)).toString(
      'base64url',
    )
  )
}

export interface SignOptions {
  /** The root key for `master`, or the node's key from `nodeKey`. */
  key: Buffer
  keyId: string
  method: string
  /** The path with its query, exactly as sent. */
  path: string
  body?: Buffer | string
  /** Unix milliseconds; now by default. */
  time?: number
  /** A fresh 16-byte nonce by default. */
  nonce?: string
}

/** The four `X-Mason-*` headers that sign one request. */
export function signRequest(options: SignOptions): Record<string, string> {
  const time = String(options.time ?? Date.now())
  const nonce = options.nonce ?? randomNonce(16)
  return {
    [HEADER_KEY]: options.keyId,
    [HEADER_TIME]: time,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: requestSignature(
      options.key,
      options.method,
      options.path,
      time,
      nonce,
      options.body ?? '',
    ),
  }
}
