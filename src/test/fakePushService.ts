import { createECDH, randomBytes, type ECDH } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { createCertificate } from '../node/certificate.js'
import type { PushSubscriptionRequest } from '../shared/api/push.js'

/** A subscribed browser: what it gives the master, and what it keeps. */
export interface FakeBrowser extends PushSubscriptionRequest {
  /** The private half of `keys.p256dh`, which never leaves a real browser. */
  readonly private: ECDH
}

/**
 * A push service over HTTPS on loopback that plays its browsers too: each
 * `subscribe()` is one more browser, with its own keys and endpoint. It
 * records every request, so a test can say that none was made.
 */
export class FakePushService {
  readonly certificate = createCertificate(['127.0.0.1'])
  readonly requests: Array<{ method: string; path: string }> = []
  private server: Server | undefined
  /** `https://127.0.0.1:<port>`; a placeholder until `start()`. */
  origin = 'https://127.0.0.1:1'

  async start(): Promise<void> {
    const server = createServer(
      { cert: this.certificate.cert, key: this.certificate.key },
      (req, res) => {
        this.requests.push({ method: req.method ?? '', path: req.url ?? '' })
        req.resume()
        res.writeHead(201).end()
      },
    )
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    this.server = server
    this.origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  /** A browser subscribes: its endpoint here and its keys. */
  subscribe(): FakeBrowser {
    const pair = createECDH('prime256v1')
    const browser = {
      endpoint: `${this.origin}/send/${randomBytes(24).toString('base64url')}`,
      keys: {
        p256dh: pair.generateKeys('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    }
    // Out of sight of `JSON.stringify`, as in a browser.
    return Object.defineProperty(browser, 'private', {
      value: pair,
      enumerable: false,
    }) as typeof browser & { private: ECDH }
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server == null) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
