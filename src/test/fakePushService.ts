import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
  type ECDH,
} from 'node:crypto'
import { once } from 'node:events'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { createCertificate } from '../node/certificate.js'
import type { PushSubscriptionRequest } from '../shared/api/push.js'

/** A subscribed browser: what it gives the master, and what it keeps. */
export interface FakeBrowser extends PushSubscriptionRequest {
  /** The private half of `keys.p256dh`, which never leaves a real browser. */
  readonly private: ECDH
}

/** What a browser's service worker reads from a push. */
export interface FakePushMessage {
  title: string
  body: string
  path: string
  tag: string
}

/** A browser's own side of RFC 8291: the text of a push's body. */
export function decryptPush(body: Buffer, browser: FakeBrowser): string {
  const salt = body.subarray(0, 16)
  const sender = body.subarray(21, 21 + body.readUInt8(20))
  const record = body.subarray(21 + sender.length)
  if (record.length > body.readUInt32BE(16)) throw new Error('Two records')
  const derive = (
    key: Uint8Array,
    withSalt: Uint8Array,
    info: Uint8Array | string,
    length: number,
  ): Buffer => Buffer.from(hkdfSync('sha256', key, withSalt, info, length))
  const input = derive(
    browser.private.computeSecret(sender),
    Buffer.from(browser.keys.auth, 'base64url'),
    Buffer.concat([
      Buffer.from('WebPush: info\0'),
      browser.private.getPublicKey(),
      sender,
    ]),
    32,
  )
  const decipher = createDecipheriv(
    'aes-128-gcm',
    derive(input, salt, 'Content-Encoding: aes128gcm\0', 16),
    derive(input, salt, 'Content-Encoding: nonce\0', 12),
  )
  decipher.setAuthTag(record.subarray(-16))
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, -16)),
    decipher.final(),
  ])
  const end = padded.findLastIndex((byte) => byte !== 0)
  if (padded[end] !== 2) throw new Error('No delimiter of a last record')
  return padded.subarray(0, end).toString()
}

/** Checks a push's `Authorization` as a push service does, and answers the token's claims. */
export function checkPushToken(
  header: string | undefined,
  origin: string,
  now: number,
): { aud: string; exp: number; sub: string; key: string } {
  const [, token, key] =
    /^vapid t=([^,]+), k=([\w-]+)$/.exec(header ?? '') ?? []
  if (token == null || key == null) throw new Error('No vapid token')
  const point = Buffer.from(key, 'base64url')
  const [head, claims, signature] = token.split('.')
  const good = verify(
    'sha256',
    Buffer.from(`${head}.${claims}`),
    {
      key: createPublicKey({
        format: 'jwk',
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: point.subarray(1, 33).toString('base64url'),
          y: point.subarray(33).toString('base64url'),
        },
      }),
      dsaEncoding: 'ieee-p1363',
    },
    Buffer.from(signature!, 'base64url'),
  )
  if (!good) throw new Error('The token’s signature does not match its key')
  const { aud, exp, sub } = JSON.parse(
    Buffer.from(claims!, 'base64url').toString(),
  ) as { aud: string; exp: number; sub: string }
  if (aud !== origin) throw new Error(`The token is for ${aud}`)
  if (exp * 1000 <= now || exp * 1000 > now + 24 * 60 * 60 * 1000)
    throw new Error('The token’s time is not within a day')
  return { aud, exp, sub, key }
}

/** An answer to a push: a status with its headers, or none at all while the request is held. */
export type FakePushAnswer =
  | number
  | { status: number; headers?: Record<string, string> }
  | 'hold'
  | ((res: ServerResponse) => void)

/** A push the service took a request for, decrypted by its browser. */
export interface FakePush {
  browser: FakeBrowser
  message: FakePushMessage
  headers: IncomingHttpHeaders
}

/**
 * A push service over HTTPS on loopback that plays its browsers too: each
 * `subscribe()` is one more browser, with its own keys and endpoint. It
 * records every request, so a test can say that none was made, and answers
 * each push as `answer` says, 201 unless a test sets it.
 */
export class FakePushService {
  readonly certificate = createCertificate(['127.0.0.1'])
  readonly requests: Array<{ method: string; path: string }> = []
  /** Every good push, whatever it was answered. */
  readonly pushes: FakePush[] = []
  /** Why a request was no good push, which is answered 400. */
  readonly problems: string[] = []
  /** TCP connections made to it. */
  connections = 0
  /** The time the tokens are checked at. */
  now = (): number => Date.now()
  answer: (browser: FakeBrowser) => FakePushAnswer = () => 201
  private readonly browsers = new Map<string, FakeBrowser>()
  private server: Server | undefined
  /** `https://127.0.0.1:<port>`; a placeholder until `start()`. */
  origin = 'https://127.0.0.1:1'

  async start(): Promise<void> {
    const server = createServer(
      { cert: this.certificate.cert, key: this.certificate.key },
      (req, res) => {
        const url = req.url ?? ''
        this.requests.push({ method: req.method ?? '', path: url })
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const browser = this.browsers.get(url)
          try {
            if (req.method !== 'POST' || browser == null)
              throw new Error(`${req.method} is for no browser here`)
            if (req.headers['content-encoding'] !== 'aes128gcm')
              throw new Error('Not aes128gcm')
            checkPushToken(req.headers.authorization, this.origin, this.now())
            this.pushes.push({
              browser,
              message: JSON.parse(
                decryptPush(Buffer.concat(chunks), browser),
              ) as FakePushMessage,
              headers: req.headers,
            })
          } catch (error) {
            this.problems.push((error as Error).message)
            res.writeHead(400).end()
            return
          }
          const answer = this.answer(browser)
          if (answer === 'hold') return
          if (typeof answer === 'function') answer(res)
          else if (typeof answer === 'number') res.writeHead(answer).end()
          else res.writeHead(answer.status, answer.headers).end()
        })
      },
    )
    server.on('connection', () => this.connections++)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    this.server = server
    this.origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  /** A browser subscribes: its endpoint here and its keys. */
  subscribe(): FakeBrowser {
    const pair = createECDH('prime256v1')
    const path = `/send/${randomBytes(24).toString('base64url')}`
    const browser = {
      endpoint: this.origin + path,
      keys: {
        p256dh: pair.generateKeys('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    }
    // Out of sight of `JSON.stringify`, as in a browser.
    const made = Object.defineProperty(browser, 'private', {
      value: pair,
      enumerable: false,
    }) as typeof browser & { private: ECDH }
    this.browsers.set(path, made)
    return made
  }

  /** The texts one browser got, in order. */
  texts(browser: FakeBrowser): string[] {
    return this.pushes
      .filter((push) => push.browser === browser)
      .map((push) => push.message.body)
  }

  /** Cuts every connection, held requests included. */
  dropHeld(): void {
    this.server?.closeAllConnections()
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server == null) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
