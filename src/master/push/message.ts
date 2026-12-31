/**
 * What a push message is on the wire: its text encrypted for one browser
 * (RFC 8291, one `aes128gcm` record of RFC 8188), and the header that says
 * which master sent it (RFC 8292). Nothing here connects anywhere.
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createSign,
  hkdfSync,
  randomBytes,
  type ECDH,
} from 'node:crypto'
import type { PushSubscriptionRequest } from '../../shared/api/push.js'
import type { PushKeyPair } from './subscriptions.js'

const RECORD_SIZE = 4096
/** The salt, the record size, the key's length and the key. */
const HEADER_BYTES = 16 + 4 + 1 + 65
/** The most bytes of text: a body of 4096, less its header, the delimiter and GCM's tag. */
export const TEXT_MAX = RECORD_SIZE - HEADER_BYTES - 1 - 16

const newPair = (): ECDH => {
  const pair = createECDH('prime256v1')
  pair.generateKeys()
  return pair
}

/**
 * Encrypts `text` for the browser that has `keys`. The salt and the
 * sender's key pair are new for each message; only a test gives them.
 */
export function encryptMessage(
  text: string,
  keys: PushSubscriptionRequest['keys'],
  salt: Buffer = randomBytes(16),
  sender: ECDH = newPair(),
): Buffer {
  const plain = Buffer.from(text)
  if (plain.length > TEXT_MAX)
    throw new Error(`A push message is at most ${TEXT_MAX} bytes`)
  const receiver = Buffer.from(keys.p256dh, 'base64url')
  const own = sender.getPublicKey()
  // Refuses a point that is not on the curve.
  const shared = sender.computeSecret(receiver)
  const derive = (
    key: Buffer,
    withSalt: Buffer,
    info: Buffer | string,
    length: number,
  ): Buffer => Buffer.from(hkdfSync('sha256', key, withSalt, info, length))
  const input = derive(
    shared,
    Buffer.from(keys.auth, 'base64url'),
    Buffer.concat([Buffer.from('WebPush: info\0'), receiver, own]),
    32,
  )
  const cipher = createCipheriv(
    'aes-128-gcm',
    derive(input, salt, 'Content-Encoding: aes128gcm\0', 16),
    derive(input, salt, 'Content-Encoding: nonce\0', 12),
  )
  const sizes = Buffer.alloc(5)
  sizes.writeUInt32BE(RECORD_SIZE)
  sizes.writeUInt8(own.length, 4)
  return Buffer.concat([
    salt,
    sizes,
    own,
    cipher.update(plain),
    // The delimiter of the last record.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ])
}

/** How long a token holds; a push service takes at most 24 hours. */
export const TOKEN_MS = 12 * 60 * 60 * 1000
/** Whom a push service may contact. It names no master and no person. */
const CONTACT = 'https://github.com/EdgeApp/mason'

/** The `Authorization` header for one push service, by its origin: a token signed with the master's key. */
export function authorization(
  origin: string,
  key: PushKeyPair,
  now: number,
): string {
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({
    aud: origin,
    exp: Math.floor((now + TOKEN_MS) / 1000),
    sub: CONTACT,
  })}`
  const point = Buffer.from(key.publicKey, 'base64url')
  const signature = createSign('sha256')
    .update(body)
    .sign({
      key: createPrivateKey({
        format: 'jwk',
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: point.subarray(1, 33).toString('base64url'),
          y: point.subarray(33).toString('base64url'),
          d: key.privateKey,
        },
      }),
      dsaEncoding: 'ieee-p1363',
    })
  return `vapid t=${body}.${signature.toString('base64url')}, k=${key.publicKey}`
}
