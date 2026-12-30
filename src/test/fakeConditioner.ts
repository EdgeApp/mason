/**
 * An in-process UDM conditioner over HTTPS, on a self-signed certificate:
 * it pairs, verifies signatures and keeps a node key allowlist as
 * udm-conditioner/src/mason_udm_conditioner does, and records every
 * request, so the master's registry is tested without a gateway.
 */
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import {
  MASTER_KEY_ID,
  nodeKey,
  pairingMac,
  pairingProof,
  randomNonce,
  requestSignature,
  rootKey,
} from '../conditioner/sign.js'
import { certificateHash, createCertificate } from '../node/certificate.js'

/** One request the fake received. */
export interface FakeConditionerRequest {
  method: string
  path: string
  /** The `X-Mason-Key` it was signed with, when its signature checked out. */
  keyId?: string
  body: string
}

export interface FakeConditionerOptions {
  version?: string
  interfaces?: unknown[]
  /** Answers the pairing with a proof from another key. */
  badProof?: boolean
  /** Listens on this port (a gateway reinstalled at the same address); a free one by default. */
  port?: number
}

export class FakeConditioner {
  readonly certificate = createCertificate(['127.0.0.1'])
  readonly certHash = certificateHash(this.certificate.cert)
  readonly requests: FakeConditionerRequest[] = []
  /** Each node key allowlist the master sent, in order. */
  readonly keyPuts: string[][] = []
  version: string
  interfaces: unknown[]
  /** What its signed health reports: devices shaped now, and its slots. */
  activeCount: number | undefined = 0
  maxSlots: number | undefined = 64
  /** What `GET /v1/devices` lists: the gateway's clients. */
  devices: Array<{ mac: string; ip: string }> = []
  /** Each `POST /v1/shape` body, parsed. */
  readonly shapes: unknown[] = []
  /** The warnings a `POST /v1/shape` answers with. */
  shapeWarnings: string[] = []
  /** A status other than 200 that `POST /v1/shape` answers with. */
  shapeStatus: number | undefined
  /** The shapes in effect, by IP, as `merge` entries leave them. */
  readonly active = new Map<string, Record<string, unknown>>()
  /** While set, a `PUT /v1/keys` gets no answer until `dropHeld()`. */
  holdKeys = false
  private readonly held: ServerResponse[] = []
  badProof: boolean
  private secret = randomNonce(32)
  private root: Buffer | undefined
  private masterId: string | undefined
  private allowed: string[] = []
  private server: Server | undefined
  private port = 0

  constructor(options: FakeConditionerOptions = {}) {
    this.version = options.version ?? '2.0.0'
    this.interfaces = options.interfaces ?? [
      { name: 'br5', ssid: 'test1', present: true, hooked: true },
      { name: 'br6', ssid: 'test2', present: true, hooked: true },
    ]
    this.badProof = options.badProof === true
    this.port = options.port ?? 0
  }

  /** `host:port`, once started. */
  get address(): string {
    return `127.0.0.1:${this.port}`
  }
  /** The pairing key it would print: `masonudm1:<certHash>.<secret>`. */
  get key(): string {
    return `masonudm1:${this.certHash}.${this.secret}`
  }
  get paired(): boolean {
    return this.root != null
  }
  /** The master that paired it, while paired. */
  get pairedTo(): string | undefined {
    return this.masterId
  }
  /** The root key it derived, while paired. */
  get rootKey(): Buffer | undefined {
    return this.root
  }
  get allowedKeys(): string[] {
    return [...this.allowed]
  }

  /** Listens, on the port it had before when restarted. */
  async start(): Promise<this> {
    const server = createServer(
      { cert: this.certificate.cert, key: this.certificate.key },
      (req, res) => this.handle(req, res),
    )
    server.listen(this.port, '127.0.0.1')
    await once(server, 'listening')
    this.port = (server.address() as AddressInfo).port
    this.server = server
    return this
  }

  /** Stops listening: the gateway is unreachable until `start()`. */
  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server == null) return
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }

  /** Cuts the connections whose `PUT /v1/keys` was held. */
  dropHeld(): void {
    for (const res of this.held.splice(0)) res.destroy()
  }

  /** `mason-udm-conditioner --new-key`: forgets the master and makes a new key. */
  newKey(): string {
    this.root = undefined
    this.masterId = undefined
    this.allowed = []
    this.secret = randomNonce(32)
    return this.key
  }

  private reply(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      const entry: FakeConditionerRequest = {
        method: req.method!,
        path: req.url!,
        body: raw.toString(),
      }
      this.requests.push(entry)
      if (req.method === 'POST' && req.url === '/v1/pair')
        return this.pair(req, res, raw)
      const signed = req.headers['x-mason-signature'] != null
      if (req.method === 'GET' && req.url === '/v1/health' && !signed)
        return this.reply(res, 200, {
          ok: true,
          version: this.version,
          paired: this.paired,
        })
      const root = this.root
      if (root == null)
        return this.reply(res, 403, { ok: false, error: 'not paired' })
      const keyId = String(req.headers['x-mason-key'] ?? '')
      if (keyId !== MASTER_KEY_ID && !this.allowed.includes(keyId))
        return this.reply(res, 401, { ok: false, error: 'key not allowed' })
      const key = keyId === MASTER_KEY_ID ? root : nodeKey(root, keyId)
      const signature = requestSignature(
        key,
        req.method!,
        req.url!,
        String(req.headers['x-mason-time']),
        String(req.headers['x-mason-nonce']),
        raw,
      )
      if (req.headers['x-mason-signature'] !== signature)
        return this.reply(res, 401, {
          ok: false,
          error: 'signature does not match',
        })
      entry.keyId = keyId
      this.route(req, res, raw, keyId)
    })
  }

  private pair(req: IncomingMessage, res: ServerResponse, raw: Buffer): void {
    if (this.root != null)
      return this.reply(res, 409, {
        ok: false,
        error: `Already paired to ${this.masterId}; run mason-udm-conditioner --new-key on the gateway to pair again`,
      })
    const { masterId, masterNonce } = JSON.parse(raw.toString()) as {
      masterId: string
      masterNonce: string
    }
    const secret = Buffer.from(this.secret, 'base64url')
    if (
      req.headers['x-mason-pairing'] !==
      pairingMac(secret, masterId, masterNonce)
    )
      return this.reply(res, 401, {
        ok: false,
        error: "Pairing MAC does not match this conditioner's pairing key",
      })
    const conditionerNonce = randomNonce(32)
    const root = rootKey(secret, masterNonce, conditionerNonce)
    this.reply(res, 200, {
      ok: true,
      conditionerNonce,
      proof: pairingProof(
        this.badProof ? Buffer.alloc(32) : root,
        masterNonce,
        conditionerNonce,
      ),
      version: this.version,
      interfaces: this.interfaces,
    })
    if (this.badProof) return
    this.root = root
    this.masterId = masterId
    this.allowed = []
  }

  private route(
    req: IncomingMessage,
    res: ServerResponse,
    raw: Buffer,
    keyId: string,
  ): void {
    const route = `${req.method} ${req.url}`
    const master = keyId === MASTER_KEY_ID
    if (route === 'GET /v1/health')
      return this.reply(res, 200, {
        ok: true,
        version: this.version,
        paired: true,
        pairedAt: '2026-12-05T00:00:00Z',
        interfaces: this.interfaces,
        activeCount: this.activeCount,
        maxSlots: this.maxSlots,
      })
    if (route === 'PUT /v1/keys' && master) {
      if (this.holdKeys) {
        this.held.push(res)
        return
      }
      const { keyIds } = JSON.parse(raw.toString()) as { keyIds: string[] }
      this.allowed = [...keyIds]
      this.keyPuts.push([...keyIds])
      return this.reply(res, 200, { keyIds })
    }
    if (route === 'POST /v1/unpair' && master) {
      this.newKey()
      return this.reply(res, 200, { ok: true, paired: false })
    }
    if (route === 'GET /v1/shape')
      return this.reply(res, 200, { shapes: [...this.active.values()] })
    if (route === 'GET /v1/devices')
      return this.reply(res, 200, {
        count: this.devices.length,
        devices: this.devices,
      })
    if (route === 'POST /v1/shape') {
      const body = JSON.parse(raw.toString()) as {
        merge?: boolean
        shapes?: Array<Record<string, unknown>>
      }
      this.shapes.push(body)
      if (this.shapeStatus != null)
        return this.reply(res, this.shapeStatus, {
          ok: false,
          error: 'tc failed',
        })
      if (body.merge !== true) this.active.clear()
      for (const entry of body.shapes ?? []) {
        const ip = String(entry.ip)
        const values = ['mbit', 'latencyMs', 'jitterMs', 'lossPct'].map(
          (name) => Number(entry[name] ?? 0),
        )
        if (values.every((value) => value === 0)) this.active.delete(ip)
        else this.active.set(ip, entry)
      }
      return this.reply(res, 200, {
        ok: true,
        merge: body.merge === true,
        applied: [...this.active.keys()].map((ip) => ({ ip })),
        warnings: this.shapeWarnings,
      })
    }
    this.reply(res, master ? 404 : 403, {
      ok: false,
      error: `No route ${route} for ${keyId}`,
    })
  }
}

/** A started fake conditioner. */
export async function fakeConditioner(
  options?: FakeConditionerOptions,
): Promise<FakeConditioner> {
  return await new FakeConditioner(options).start()
}
