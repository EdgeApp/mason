// HTTP transport over the daemon's unix socket or TCP address. Every
// failure surfaces as a MasonError: decoded from the body when the daemon
// answered, DAEMON_UNAVAILABLE when it did not, INTERRUPTED when the
// caller's AbortSignal fired.
//
// Over TCP the link can drop, so requests that are safe to send again — a
// read, an attach, and every step-running POST, which carries an
// X-Maestro-Request-Id the daemon answers once per id — are retried with
// the same id after a reset or refused connection, PEER_UNAVAILABLE, or a
// gateway's 502/504.

import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import {
  type Duplex,
  Readable,
  Transform,
  type TransformCallback,
} from 'node:stream'

import { codeFromHeaders, MasonError } from './errors.js'
import { MissingCalls, NODE_READ_MS } from './missing.js'
import type { Envelope, Lease } from '@edge.app/mason-types/testing'

export const API_VERSION = '1'

/** Header carrying the id of one logical request. */
export const REQUEST_ID_HEADER = 'X-Maestro-Request-Id'

/** Header marking an answer the engine gave before, to the same request id. */
export const REPLAYED_HEADER = 'X-Maestro-Replayed'

/** Sent to a hub: the client names its output files and fetches them back from outputs/. */
export const CLIENT_OUTPUTS_HEADER = 'X-Maestro-Client-Outputs'

/** Header naming the caller's computer, so a daemon or hub marks devices on it `local`. */
export const CLIENT_MACHINE_HEADER = 'X-Maestro-Client-Machine'

/**
 * This computer's name as the daemon reports it: the host name, or
 * MAESTRO_D_TEST_MACHINE when that is set (tests run several "machines"
 * on one host).
 */
export function machineName(): string {
  return process.env.MAESTRO_D_TEST_MACHINE || os.hostname()
}

/** Header naming the caller's holder session, to a Mason master. */
export const HOLDER_HEADER = 'X-Mason-Holder'

/** Header carrying the lease of the device a request is for (a hub's leased devices). */
export const LEASE_HEADER = 'X-Maestro-Lease'

/** True when a header can carry `value`: Node refuses a control character, a newline included. */
export function isHeaderValue(value: string): boolean {
  try {
    http.validateHeaderValue('X-Value', value)
    return true
  } catch {
    return false
  }
}

/** Waits before each retry: 0.5 s, then doubling, three retries in all. */
export const RETRY_DELAYS = [500, 1000, 2000]

/** Resolve a leased emulator by its stable grant immediately before each wire attempt. */
type ResolveGrant = (signal?: AbortSignal) => Promise<Lease>
export type DeviceBase = string | ResolveGrant
export type RequestPath = string | { grant: ResolveGrant; suffix: string }

export function devicePath(base: DeviceBase, suffix = ''): RequestPath {
  return typeof base === 'string' ? base + suffix : { grant: base, suffix }
}

async function resolvePath(
  route: RequestPath,
  signal?: AbortSignal,
): Promise<{ path: string; lease?: string }> {
  if (typeof route === 'string') return { path: route }
  const lease = await route.grant(signal)
  return {
    path: `/v1/devices/${encodeURIComponent(lease.device)}${route.suffix}`,
    lease: lease.id,
  }
}

export interface TransportOptions {
  socketPath?: string
  /**
   * `http://127.0.0.1:7788`, `127.0.0.1:7788` or `https://hub:7433`. A path
   * (`https://mason.example.com/api/v2/test-devices`) is the prefix every
   * request's `/v1` is replaced by.
   */
  url?: string
  token?: string
  /** PEM trust roots added to the system's for an https:// url (a self-signed hub). */
  ca?: string | Buffer
  /**
   * The server's leaf public key, `sha256//<base64 SHA-256 of its
   * SubjectPublicKeyInfo>` (the form `masond status` prints): checked on
   * every TLS socket before any request byte is sent, in place of the
   * certificate chain. https:// only, and not with `ca`.
   */
  pin?: string
  /** The url is a hub (`hub` / MAESTRO_D_HUB): calls send no host directories. */
  hub?: boolean
  /** Milliseconds before each retry (default RETRY_DELAYS); [] disables retries. */
  retryDelays?: number[]
  /**
   * Every call settles at once when its signal aborts, also while it waits
   * for a socket, and `timeout` counts that wait too. `close()` is final: it
   * ends the handshakes in progress, and no call is sent after it. An
   * answer that cannot be parsed fails without Node's error as the cause.
   * @internal
   */
  bounded?: boolean
  /**
   * The url is a Mason node's, whose version `GET /api/v2/node` answers.
   * Default: a url with a path.
   * @internal
   */
  node?: boolean
}

export interface RequestOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  accept?: string
  signal?: AbortSignal
  /** Explicit credential for this request. Null sends it without a lease. */
  lease?: string | null
  /** Milliseconds; 0 = none. */
  timeout?: number
  /** Sent as X-Maestro-Request-Id, and kept across retries. */
  requestId?: string
  /**
   * `refused`: sent again only when the connection was refused, so never
   * once the server may have read it. For a request whose id the server does
   * not answer once.
   */
  resend?: 'refused'
  /**
   * A socket of its own in place of the pool's. One the server has just
   * closed fails as a reset, which a request without a retry cannot repeat.
   */
  ownSocket?: boolean
  /** Leaves out the client's own headers: for a server that is not Mason. */
  bare?: boolean
  /** Leaves out the token: for a route that needs none. */
  anonymous?: boolean
}

/** What another thread needs to send one request itself, trusting what the transport does. */
export interface WireTarget {
  secure: boolean
  host: string
  port: number
  path: string
  headers: http.OutgoingHttpHeaders
  /** The pin the server's key must match, in place of the chain. */
  pin?: string
  /** The trust roots; undefined for Node's own. */
  ca?: string[]
}

export interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

/** A streamed response: its headers, and its body as a web stream. */
export interface StreamResponse {
  headers: http.IncomingHttpHeaders
  body: ReadableStream<Uint8Array>
}

const RETRY_ERRNOS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ECONNABORTED',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
])

/**
 * The failure of each address tried, when Node tried several for one name:
 * the error itself then has the first one's code and an empty message.
 */
function addressErrors(err: unknown): NodeJS.ErrnoException[] {
  const errors = (err as AggregateError | undefined)?.errors
  return Array.isArray(errors) ? (errors as NodeJS.ErrnoException[]) : []
}

/** True for a dropped or refused connection, not a certificate or name failure. */
export function isRetryableError(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException
  if (!e) return false
  if (addressErrors(err).some(isRetryableError)) return true
  if (e.code && RETRY_ERRNOS.has(e.code)) return true
  return /socket hang up|ECONNRESET|connection reset/i.test(e.message ?? '')
}

/**
 * True when the connection was refused, so nothing was sent: at the one
 * address, or at one of several when no other got past connecting.
 */
export function isRefused(err: unknown): boolean {
  const errors = addressErrors(err)
  if (errors.length === 0)
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED'
  return (
    errors.every((e) => e.syscall === 'connect') &&
    errors.some((e) => e.code === 'ECONNREFUSED')
  )
}

/**
 * True for Node's error on an answer it cannot parse. It carries the bytes
 * received (`rawPacket`), which can hold a secret or a signed URL.
 */
function isParseError(err: unknown): boolean {
  const e = err as (NodeJS.ErrnoException & { rawPacket?: unknown }) | undefined
  return e?.rawPacket !== undefined || /^HPE_/.test(e?.code ?? '')
}

/** An error's message; for one without, each address's, else its code. */
function errorText(err: unknown): string {
  const e = err as NodeJS.ErrnoException
  return (
    e.message ||
    addressErrors(err)
      .map((one) => one.message)
      .join('; ') ||
    e.code ||
    String(err)
  )
}

/**
 * True when a response asks for a retry: PEER_UNAVAILABLE, or a gateway's
 * 502/504 without a maestro-d envelope (the daemon's own DEVICE_ERROR is a
 * 502 too, and is final).
 */
export function isRetryableResponse(status: number, body: string): boolean {
  if (status !== 502 && status !== 503 && status !== 504) return false
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } }
    if (parsed && parsed.error && parsed.error.code)
      return parsed.error.code === 'PEER_UNAVAILABLE'
  } catch {
    // not an envelope
  }
  return status !== 503
}

/** Waits `ms`, or rejects with INTERRUPTED as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(MasonError.of('INTERRUPTED', 'request aborted'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(t)
      reject(MasonError.of('INTERRUPTED', 'request aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The `sha256//<base64>` pin of a DER certificate: the SHA-256 of its
 * SubjectPublicKeyInfo, as `masond status` prints it and Go's `--pin`
 * takes it. (A peer certificate's `pubkey` is not that for every key
 * type: for an EC key it is the bare point.)
 */
export function certificatePin(der: Buffer): string {
  const spki = new X509Certificate(der).publicKey.export({
    type: 'spki',
    format: 'der',
  })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

const PIN_FORM = /^sha256\/\/[A-Za-z0-9+/]{43}=$/

/**
 * An https agent whose sockets are checked against a pin: each connects
 * without the chain check, waits for the handshake, and is handed to the
 * request only when the leaf's public key matches, so no request byte (and
 * no bearer) reaches a server whose key does not.
 */
class PinnedAgent extends https.Agent {
  /** Ends each handshake in progress: Node's agent does not hold those sockets yet. */
  private readonly handshakes = new Set<(err: Error) => void>()

  constructor(
    opts: https.AgentOptions,
    private readonly pin: string,
    private readonly origin: string,
  ) {
    super(opts)
  }

  /** Fail every handshake in progress, and close its socket. */
  endHandshakes(): void {
    for (const end of [...this.handshakes])
      end(MasonError.of('DAEMON_UNAVAILABLE', `${this.origin}: closed`))
  }

  override createConnection(
    options: http.ClientRequestArgs,
    cb?: (err: Error | null, stream: Duplex) => void,
  ): undefined {
    // No resumed session: every socket's handshake shows the leaf's key.
    const { session: _session, ...connect } = options as tls.ConnectionOptions
    const sock = tls.connect({ ...connect, rejectUnauthorized: false })
    let settled = false
    const settle = (err: Error | null): void => {
      if (settled) return
      settled = true
      this.handshakes.delete(settle)
      sock.removeListener('error', onError)
      sock.removeListener('timeout', onTimeout)
      if (err) {
        sock.destroy()
        cb?.(err, sock)
      } else cb?.(null, sock)
    }
    const onError = (err: Error): void => settle(err)
    // The request's timeout arms only once it has the socket, so the
    // socket's own (the request's `timeout`) bounds the handshake.
    const onTimeout = (): void =>
      settle(
        MasonError.of(
          'DAEMON_UNAVAILABLE',
          `${this.origin} did not finish the TLS handshake within ${String(options.timeout)}ms`,
        ),
      )
    this.handshakes.add(settle)
    sock.once('error', onError)
    sock.once('timeout', onTimeout)
    sock.once('secureConnect', () => {
      const raw = sock.getPeerCertificate()?.raw
      let pin: string | undefined
      try {
        pin = raw === undefined ? undefined : certificatePin(raw)
      } catch {
        pin = undefined
      }
      settle(
        pin === this.pin
          ? null
          : MasonError.of(
              'DAEMON_UNAVAILABLE',
              `${this.origin}'s certificate does not match the pin`,
            ),
      )
    })
    return undefined
  }
}

/** Destroy an agent's sockets, those still in a pinned handshake included. */
function endAgent(agent: http.Agent): void {
  if (agent instanceof PinnedAgent) agent.endHandshakes()
  agent.destroy()
}

/** True while a request waits for one of the agent's sockets. */
function isQueued(agent: http.Agent, req: http.ClientRequest): boolean {
  // Node keeps the requests themselves there; its types say messages.
  const waiting = Object.values(agent.requests) as unknown as Array<
    http.ClientRequest[] | undefined
  >
  return waiting.some((list) => list?.includes(req))
}

/** The device id of a /v1/devices/{id}… path. */
function pathDevice(path: string): string | undefined {
  const m = /^\/v1\/devices\/([^/?]+)/.exec(path)
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1] as string)
  } catch {
    return undefined
  }
}

/**
 * Whether a request takes nothing new, and only frees a lease or a test
 * machine the caller has, or starts its window again: these go out under a
 * holder session that has ended, too.
 */
function keepsOrFrees(method: string, path: string): boolean {
  const m =
    /^(?:\/v1\/leases|\/api\/v2\/test-machines)\/[^/?]+(\/renew|\/keep)?$/.exec(
      path,
    )
  return m !== null && method === (m[1] === undefined ? 'DELETE' : 'POST')
}

/**
 * Open a file to send. It was packed as a regular file: a named pipe that has
 * taken its place since is refused, where a plain open would wait for a
 * writer.
 */
async function openRegular(file: string): Promise<fs.promises.FileHandle> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
    )
    if (!(await handle.stat()).isFile())
      throw new Error(`${file} is not a file`)
    return handle
  } catch (err) {
    await handle?.close()
    throw MasonError.of('USAGE', `upload: ${(err as Error).message}`)
  }
}

/** The roots this process trusts, which an option or a call can have changed; undefined where Node cannot tell. */
function defaultRoots(): string[] | undefined {
  // Node 22.15 and later.
  const { getCACertificates } = tls as Partial<typeof tls>
  return getCACertificates?.('default')
}

export class Transport {
  private readonly agent: http.Agent
  /** The agent of event and screen streams, made at the first; `close()` destroys it. */
  private streamAgent?: http.Agent
  /** The trust roots of an https:// transport given a ca. */
  private readonly ca?: string[]
  /** The pin every TLS socket is checked against. */
  private readonly pin?: string
  /** The url's origin, for errors. */
  private readonly origin: string
  /**
   * The url's path, trailing slashes removed (`/api/v2/test-devices`), that
   * replaces the leading `/v1` of every request; '' for none.
   */
  readonly prefix: string
  private readonly socketPath?: string
  private readonly host: string
  private readonly port: number
  private readonly token?: string
  private readonly secure: boolean
  /** Milliseconds before each retry of a request, or of a blob upload; [] over a unix socket. */
  readonly retryDelays: number[]
  readonly describe: string
  private readonly bounded: boolean
  /** Names both versions in the refusal of a call the server lacks; none over a unix socket. */
  private readonly missing?: MissingCalls
  /** Set by a bounded transport's `close()`. */
  private closed = false
  /** True for a TCP connection (request ids and retries). */
  readonly tcp: boolean
  /** True when connected to a hub: no host directories are sent. */
  readonly hub: boolean
  /**
   * Device id → the lease sent with every request for that device
   * (X-Maestro-Lease).
   */
  readonly leases = new Map<string, string>()
  /** Told when the daemon answers LEASE_EXPIRED to a request that carried a lease; the lease is forgotten first. */
  onLeaseExpired?: (device: string, lease: string) => void | Promise<void>
  /**
   * Names another lease this client holds on a device besides `failed`
   * (undefined for none): a request refused LEASE_NOT_STARTED or
   * LEASE_EXPIRED under `failed` is sent once more with it.
   */
  otherLease?: (device: string, failed: string) => string | undefined
  /**
   * The holder session's id, sent with every request but a bare one
   * (undefined for none). It throws once the session has ended, and the
   * request rejects with that, unless it only `keeps` or frees what the
   * caller has (`keepsOrFrees`).
   */
  holder?: (keeps: boolean) => string | undefined
  /** Told when an answer is HOLDER_ENDED, with the session id its request carried. */
  onHolderEnded?: (id: string) => void

  constructor(opts: TransportOptions) {
    this.secure = false
    this.prefix = ''
    if (opts.socketPath) {
      this.socketPath = opts.socketPath
      this.host = 'mason'
      this.port = 0
      this.describe = opts.socketPath
      this.origin = opts.socketPath
      this.tcp = false
    } else if (opts.url) {
      const u = new URL(
        opts.url.includes('://') ? opts.url : `http://${opts.url}`,
      )
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new TypeError(
          `unsupported url scheme ${u.protocol} (use http:// or https://)`,
        )
      }
      this.secure = u.protocol === 'https:'
      this.host = u.hostname.replace(/^\[(.*)\]$/, '$1')
      this.port = Number(u.port || (this.secure ? 443 : 80))
      this.prefix = urlPrefix(u)
      this.origin = u.origin
      this.describe = u.origin + this.prefix
      this.tcp = true
    } else {
      throw new TypeError('Transport needs a socketPath or url')
    }
    if (opts.pin !== undefined) {
      if (!this.secure)
        throw MasonError.of('USAGE', 'pin: a pin needs an https:// url')
      if (opts.ca)
        throw MasonError.of('USAGE', 'pin: give a pin or a ca, not both')
      if (!PIN_FORM.test(opts.pin))
        throw MasonError.of(
          'USAGE',
          `pin: expected sha256//<base64 SHA-256 of the public key>, got ${JSON.stringify(opts.pin)}`,
        )
      this.pin = opts.pin
    }
    if (this.secure && opts.ca)
      this.ca = [...tls.rootCertificates, opts.ca.toString()]
    this.hub = opts.hub === true
    this.bounded = opts.bounded === true
    this.retryDelays = this.tcp ? (opts.retryDelays ?? RETRY_DELAYS) : []
    // The daemon serialises steps per device; keep a few idle sockets so a
    // long step and an event stream do not fight over one connection.
    this.agent = this.trustAgent({ keepAlive: true, maxSockets: 8 })
    if (opts.token) this.token = opts.token
    if (this.tcp)
      this.missing = new MissingCalls(
        this.origin,
        (opts.node ?? this.prefix !== '')
          ? async (signal) => await this.nodeInfo(signal)
          : undefined,
      )
  }

  /** The body of the node's `GET /api/v2/node`, asked once and without the token. */
  private async nodeInfo(signal: AbortSignal): Promise<string> {
    const res = await this.once('/api/v2/node', {
      anonymous: true,
      ownSocket: true,
      signal,
      timeout: NODE_READ_MS,
    })
    return res.status === 200 ? res.body.toString('utf8') : ''
  }

  /** The error a refusal is decoded into, a missing call's naming both versions. */
  async refusal(
    err: MasonError,
    status: number,
    body: string,
    signal?: AbortSignal,
  ): Promise<MasonError> {
    return (await this.missing?.complete(err, status, body, signal)) ?? err
  }

  /**
   * An agent carrying this transport's trust: its ca, or its pin, checked
   * on every socket it opens.
   */
  private trustAgent(opts: {
    keepAlive: boolean
    maxSockets: number
  }): http.Agent {
    if (!this.secure) return new http.Agent(opts)
    if (this.pin !== undefined)
      return new PinnedAgent(opts, this.pin, this.origin)
    const agentOpts: https.AgentOptions = { ...opts }
    if (this.ca) agentOpts.ca = this.ca
    return new https.Agent(agentOpts)
  }

  /**
   * The path sent for one of the client's own `/v1/…` paths: with a prefix,
   * its leading `/v1` replaced by the prefix; else unchanged.
   */
  wirePath(path: string): string {
    if (this.prefix === '') return path
    const m = /^\/v1(?=[/?]|$)/.exec(path)
    return m ? this.prefix + path.slice(m[0].length) : path
  }

  /** `path` as another thread can send it, with the credential. */
  wireTarget(path: string): WireTarget {
    return {
      secure: this.secure,
      host: this.host,
      port: this.port,
      path: this.wirePath(path),
      headers: {
        ...this.clientHeaders(),
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      pin: this.pin,
      ca: this.pin === undefined ? (this.ca ?? defaultRoots()) : undefined,
    }
  }

  /**
   * Close idle keep-alive sockets, and the streams' agent with its sockets.
   * A bounded transport sends nothing afterwards.
   */
  close(): void {
    this.missing?.close()
    if (this.bounded) {
      this.closed = true
      // Node opens a socket for a request still in the pool's queue once a
      // destroyed one makes room, and would keep it.
      const refuse = (
        _options: unknown,
        cb: (err: Error) => void,
      ): undefined => {
        cb(this.closedError())
        return undefined
      }
      Object.assign(this.agent, { createConnection: refuse })
      endAgent(this.agent)
    } else this.agent.destroy()
    this.streamAgent?.destroy()
    this.streamAgent = undefined
  }

  private closedError(): MasonError {
    return MasonError.of(
      'DAEMON_UNAVAILABLE',
      `${this.describe}: the client is closed`,
    )
  }

  private cachedLease(path: string): string | undefined {
    const device = pathDevice(path)
    return device === undefined ? undefined : this.leases.get(device)
  }

  /** Forget a lease the daemon reported expired (409 LEASE_EXPIRED for a request that carried it). */
  private async noteLeaseExpired(
    path: string,
    lease: string | undefined,
    res: RawResponse,
  ): Promise<void> {
    const id = pathDevice(path)
    if (id === undefined || !lease || res.status !== 409) return
    // A HEAD's answer has no body: its code is in the X-Maestro-Error-Code header.
    if (
      MasonError.fromResponse(
        res.status,
        res.body.toString('utf8'),
        undefined,
        codeFromHeaders(res.headers),
      ).code !== 'LEASE_EXPIRED'
    )
      return
    if (this.leases.get(id) === lease) this.leases.delete(id)
    await this.onLeaseExpired?.(id, lease)
  }

  /**
   * Report the holder session a request was refused under because it has
   * ended. An answer that names another session is a repeated request id's:
   * the engine answers it as it did under that one, and this one lives.
   */
  private noteHolderEnded(holder: unknown, res: RawResponse): void {
    if (typeof holder !== 'string' || res.status !== 410) return
    const { code, details } = MasonError.fromMaster(
      res.status,
      res.body.toString('utf8'),
      codeFromHeaders(res.headers),
    )
    if (code === 'HOLDER_ENDED' && (details?.holderId ?? holder) === holder)
      this.onHolderEnded?.(holder)
  }

  private request(
    reqOpts: http.RequestOptions,
    cb: (res: http.IncomingMessage) => void,
  ): http.ClientRequest {
    return this.secure ? https.request(reqOpts, cb) : http.request(reqOpts, cb)
  }

  /** What every request names itself by: the API version, this computer and the holder session. */
  private clientHeaders(keeps = false): http.OutgoingHttpHeaders {
    const holder = this.holder?.(keeps)
    return {
      'X-Maestro-Api-Version': API_VERSION,
      [CLIENT_MACHINE_HEADER]: machineName(),
      ...(holder === undefined ? {} : { [HOLDER_HEADER]: holder }),
    }
  }

  private baseOptions(
    method: string,
    headers: http.OutgoingHttpHeaders,
    signal?: AbortSignal,
  ): http.RequestOptions {
    const reqOpts: http.RequestOptions = {
      method,
      headers,
      agent: this.agent,
      host: this.host,
      port: this.port,
    }
    if (this.socketPath) {
      reqOpts.socketPath = this.socketPath
      delete reqOpts.port
    }
    if (signal) reqOpts.signal = signal
    return reqOpts
  }

  /** A request that may be sent again: it has an id, only reads, or attaches. */
  private retryable(path: string, opts: RequestOptions): boolean {
    const method = opts.method ?? 'GET'
    return (
      opts.requestId !== undefined ||
      method === 'GET' ||
      method === 'HEAD' ||
      (method === 'POST' && /\/attach(\?|$)/.test(path))
    )
  }

  /** Perform a request and return the raw response, retrying a dropped link. */
  async raw(
    route: RequestPath,
    opts: RequestOptions = {},
  ): Promise<RawResponse> {
    const initial = await resolvePath(route, opts.signal)
    const delays = this.retryable(initial.path, opts) ? this.retryDelays : []
    const id = pathDevice(initial.path)
    const explicit = initial.lease ?? opts.lease
    let lease =
      explicit === undefined
        ? this.cachedLease(initial.path)
        : (explicit ?? undefined)
    let swapped = false
    for (let attempt = 0; ; attempt++) {
      const { path } =
        attempt > 0 && typeof route !== 'string'
          ? await resolvePath(route, opts.signal)
          : initial
      let res: RawResponse
      try {
        res = await this.once(path, { ...opts, lease })
      } catch (err) {
        if (
          opts.signal?.aborted ||
          attempt >= delays.length ||
          !(opts.resend === 'refused' ? isRefused(err) : isRetryableError(err))
        ) {
          throw this.transportError(err, opts.signal)
        }
        await sleep(delays[attempt] as number, opts.signal)
        continue
      }
      if (
        opts.resend === undefined &&
        attempt < delays.length &&
        isRetryableResponse(res.status, res.body.toString('utf8'))
      ) {
        await sleep(delays[attempt] as number, opts.signal)
        continue
      }
      // Refused under a lease that has not started or has ended, while the
      // client holds another on the device (a lease and the reservation
      // after it, told apart by a clock up to a minute off the hub's): sent
      // once more with that one. The hub refused before running anything.
      if (
        explicit === undefined &&
        !swapped &&
        lease &&
        id !== undefined &&
        res.status === 409 &&
        this.otherLease
      ) {
        const code = MasonError.fromResponse(
          res.status,
          res.body.toString('utf8'),
          undefined,
          codeFromHeaders(res.headers),
        ).code
        const alt =
          code === 'LEASE_NOT_STARTED' || code === 'LEASE_EXPIRED'
            ? this.otherLease(id, lease)
            : undefined
        if (alt && alt !== lease) {
          await this.noteLeaseExpired(path, lease, res)
          this.leases.set(id, alt)
          lease = alt
          swapped = true
          if (opts.requestId !== undefined)
            opts = { ...opts, requestId: randomUUID() }
          continue
        }
      }
      await this.noteLeaseExpired(path, lease, res)
      return res
    }
  }

  /**
   * GET a path and resolve with the response once its headers arrive, its
   * body unread and any redirect unfollowed, on a socket of its own: a body
   * can hold it for minutes. A dropped link and a gateway's 502/504 are
   * retried as a read's are, each answer passed over being closed. `signal`
   * ends the wait for the headers; from then on the caller reads the
   * response or destroys it.
   */
  async open(
    path: string,
    opts: Pick<RequestOptions, 'accept' | 'bare' | 'signal'> = {},
  ): Promise<http.IncomingMessage> {
    const { signal } = opts
    for (let attempt = 0; ; attempt++) {
      let res: http.IncomingMessage
      try {
        res = await this.send<http.IncomingMessage>(
          path,
          { ...opts, ownSocket: true },
          (answer, resolve) => {
            // Its reader hears a failure; one nobody reads fails quietly.
            answer.on('error', () => {})
            resolve(answer)
          },
        )
      } catch (err) {
        if (
          signal?.aborted ||
          attempt >= this.retryDelays.length ||
          !isRetryableError(err)
        )
          throw this.transportError(err, signal)
        await sleep(this.retryDelays[attempt] as number, signal)
        continue
      }
      if (
        attempt >= this.retryDelays.length ||
        !isRetryableResponse(res.statusCode ?? 0, '')
      )
        return res
      res.destroy()
      await sleep(this.retryDelays[attempt] as number, signal)
    }
  }

  private once(path: string, opts: RequestOptions): Promise<RawResponse> {
    return this.send<RawResponse>(path, opts, (res, resolve, reject, sent) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = {
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }
        this.noteHolderEnded(sent[HOLDER_HEADER], raw)
        resolve(raw)
      })
      res.on('error', reject)
      res.on('aborted', () =>
        reject(
          Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        ),
      )
    })
  }

  /** Make one attempt of a request, and settle as `answer` does with its response and the headers sent. */
  private send<T>(
    path: string,
    opts: RequestOptions,
    answer: (
      res: http.IncomingMessage,
      resolve: (value: T) => void,
      reject: (err: unknown) => void,
      sent: http.OutgoingHttpHeaders,
    ) => void,
  ): Promise<T> {
    const { signal, timeout } = opts
    if (this.bounded) {
      if (this.closed) return Promise.reject(this.closedError())
      if (signal?.aborted)
        return Promise.reject(MasonError.of('INTERRUPTED', 'request aborted'))
    }
    const method = opts.method ?? 'GET'
    const headers: http.OutgoingHttpHeaders = opts.bare
      ? {}
      : this.clientHeaders(keepsOrFrees(method, path))
    headers.Accept = opts.accept ?? 'application/json'
    let payload: Buffer | undefined
    if (opts.body !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.body), 'utf8')
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = payload.length
    }
    if (this.token && !opts.anonymous)
      headers.Authorization = `Bearer ${this.token}`
    if (opts.requestId) headers[REQUEST_ID_HEADER] = opts.requestId
    if (opts.lease) headers[LEASE_HEADER] = opts.lease
    // On a hub this client names its output files and fetches them back.
    if (this.hub && method === 'POST') headers[CLIENT_OUTPUTS_HEADER] = '1'

    const reqOpts = {
      ...this.baseOptions(method, headers, signal),
      path: this.wirePath(path),
    }
    if (timeout) reqOpts.timeout = timeout
    const own = opts.ownSocket
      ? this.trustAgent({ keepAlive: false, maxSockets: 1 })
      : undefined
    if (own) reqOpts.agent = own

    return new Promise<T>((settle, fail) => {
      let queued: NodeJS.Timeout | undefined
      const done = (): void => {
        clearTimeout(queued)
        signal?.removeEventListener('abort', onAbort)
      }
      const resolve = (value: T): void => {
        done()
        settle(value)
      }
      const reject = (err: unknown): void => {
        done()
        fail(err)
      }
      // Node destroys the request on the abort too, but holds its error back
      // until the request has a socket.
      const onAbort = (): void => {
        reject(MasonError.of('INTERRUPTED', 'request aborted'))
        if (own) endAgent(own)
      }
      if (this.bounded)
        signal?.addEventListener('abort', onAbort, { once: true })
      const req = this.request(reqOpts, (res) =>
        answer(res, resolve, reject, headers),
      )
      req.on('error', reject)
      if (timeout) {
        req.on('timeout', () =>
          req.destroy(new Error(`no response within ${timeout}ms`)),
        )
        // Node counts the timeout from the socket, and a request in the
        // pool's queue has none yet.
        if (this.bounded && isQueued(this.agent, req)) {
          queued = setTimeout(() => {
            const err = new Error(`no free connection within ${timeout}ms`)
            reject(err)
            req.destroy(err)
          }, timeout)
          req.once('socket', () => clearTimeout(queued))
        }
      }
      if (payload) req.write(payload)
      req.end()
    })
  }

  /**
   * PUT bytes [offset, size) of a local file, streamed, with a
   * Content-Range when the file is not empty. Not retried here: the caller
   * asks the daemon how much it holds and resumes from there.
   */
  async putFile(
    route: RequestPath,
    file: string,
    offset: number,
    size: number,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const { path, lease } = await resolvePath(route, signal)
    const headers: http.OutgoingHttpHeaders = {
      ...this.clientHeaders(),
      Accept: 'application/json',
      'Content-Type': 'application/octet-stream',
      'Content-Length': size - offset,
    }
    if (size > 0)
      headers['Content-Range'] = `bytes ${offset}-${size - 1}/${size}`
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    const credential = lease ?? this.cachedLease(path)
    if (credential) headers[LEASE_HEADER] = credential
    const reqOpts = {
      ...this.baseOptions('PUT', headers, signal),
      path: this.wirePath(path),
    }
    const handle = size > offset ? await openRegular(file) : undefined
    return new Promise<RawResponse>((resolve, reject) => {
      const req = this.request(reqOpts, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        )
        res.on('error', reject)
      })
      req.on('error', (err) => reject(this.transportError(err, signal)))
      if (!handle) {
        req.end()
        return
      }
      const stream = handle.createReadStream({ start: offset, end: size - 1 })
      stream.on('error', (err) => req.destroy(err))
      // An answer or a failure can come before the file is read to its end.
      req.on('close', () => stream.destroy())
      stream.pipe(req)
    })
  }

  /**
   * JSON request. A non-2xx response is decoded into a MasonError; when
   * the body is itself a result envelope (a failed step) it is attached as
   * `result`.
   */
  async json<T extends Envelope>(
    path: RequestPath,
    opts: RequestOptions = {},
  ): Promise<T> {
    return (await this.jsonAnswer<T>(path, opts)).value
  }

  /** `json()`, with the answer's headers. */
  async jsonAnswer<T extends Envelope>(
    path: RequestPath,
    opts: RequestOptions = {},
  ): Promise<{ value: T; headers: http.IncomingHttpHeaders }> {
    const res = await this.raw(path, opts)
    const text = res.body.toString('utf8')
    let parsed: T | undefined
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text) as T
      } catch (err) {
        if (res.status < 300) {
          throw MasonError.of(
            'INTERNAL',
            `decode ${opts.method ?? 'GET'} ${typeof path === 'string' ? path : path.suffix}: ${(err as Error).message}`,
          )
        }
      }
    }
    if (res.status >= 300) {
      const result =
        parsed && ('step' in parsed || 'results' in parsed) ? parsed : undefined
      throw await this.refusal(
        MasonError.fromResponse(
          res.status,
          text,
          result as never,
          codeFromHeaders(res.headers),
        ),
        res.status,
        text,
        opts.signal,
      )
    }
    if (parsed === undefined) {
      throw MasonError.of(
        'INTERNAL',
        `empty response from ${opts.method ?? 'GET'} ${typeof path === 'string' ? path : path.suffix}`,
      )
    }
    return { value: parsed, headers: res.headers }
  }

  /** Binary request (screenshots, raw hierarchies). */
  async bytes(path: RequestPath, opts: RequestOptions = {}): Promise<Buffer> {
    const res = await this.raw(path, { accept: '*/*', ...opts })
    if (res.status >= 300) {
      const text = res.body.toString('utf8')
      throw await this.refusal(
        MasonError.fromResponse(
          res.status,
          text,
          undefined,
          codeFromHeaders(res.headers),
        ),
        res.status,
        text,
        opts.signal,
      )
    }
    return res.body
  }

  /**
   * Open a Server-Sent Events stream and yield each event's parsed `data`.
   * Ends when the signal fires or the daemon closes the stream.
   */
  async *sse<T>(
    path: string,
    signal?: AbortSignal,
    lease?: string,
  ): AsyncGenerator<T, void, undefined> {
    const headers: http.OutgoingHttpHeaders = {
      ...this.clientHeaders(),
      Accept: 'text/event-stream',
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    if (lease) headers[LEASE_HEADER] = lease
    // An event stream holds its socket for as long as it runs, so it does
    // not take one of the pool's: a socket of its own, with the same trust.
    const reqOpts: https.RequestOptions = {
      ...this.baseOptions('GET', headers, signal),
      path: this.wirePath(path),
      agent: this.ownSocket(),
    }

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = this.request(reqOpts, resolve)
      req.on('error', (err) => reject(this.transportError(err, signal)))
      req.end()
    })
    if ((res.statusCode ?? 0) >= 300) {
      const chunks: Buffer[] = []
      for await (const c of res) chunks.push(c as Buffer)
      const status = res.statusCode ?? 0
      const text = Buffer.concat(chunks).toString('utf8')
      throw await this.refusal(
        MasonError.fromResponse(
          status,
          text,
          undefined,
          codeFromHeaders(res.headers),
        ),
        status,
        text,
        signal,
      )
    }

    let buffered = ''
    let data: string[] = []
    try {
      for await (const chunk of res) {
        buffered += (chunk as Buffer).toString('utf8')
        let nl: number
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).replace(/\r$/, '')
          buffered = buffered.slice(nl + 1)
          if (line === '') {
            if (data.length > 0) {
              const text = data.join('\n')
              data = []
              try {
                yield JSON.parse(text) as T
              } catch {
                // malformed event; skip
              }
            }
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).trim())
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) return
      throw this.transportError(err, signal)
    } finally {
      res.destroy()
    }
  }

  /**
   * Open a long-lived fragmented-MP4 stream (a device's screen) on a socket
   * of its own, with the device's lease. A non-200 answer rejects with the
   * daemon's error. The body carries whole top-level boxes only (a `moof`
   * together with its `mdat`), so it ends on a fragment boundary both when
   * the daemon ends it and when `signal` fires; it is never retried.
   * Cancelling the body (or abandoning it in a `for await` or a failed
   * `pipeline`) closes the connection.
   */
  async stream(
    route: RequestPath,
    opts: { signal?: AbortSignal; accept?: string } = {},
  ): Promise<StreamResponse> {
    const { signal } = opts
    const headers: http.OutgoingHttpHeaders = {
      ...this.clientHeaders(),
      Accept: opts.accept ?? 'video/mp4',
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    const target = await resolvePath(route, signal)
    const path = target.path
    const lease = target.lease ?? this.cachedLease(path)
    if (lease) headers[LEASE_HEADER] = lease
    // The signal is not handed to the request: aborting it would fail the
    // body. It ends the body here instead.
    const reqOpts: https.RequestOptions = {
      ...this.baseOptions('GET', headers),
      path: this.wirePath(path),
      agent: this.ownSocket(),
    }
    if (signal?.aborted) throw MasonError.of('INTERRUPTED', 'request aborted')

    let req: http.ClientRequest | undefined
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const onAbort = (): void => {
        req?.destroy()
        reject(MasonError.of('INTERRUPTED', 'request aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      req = this.request(reqOpts, (r) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(r)
      })
      req.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort)
        reject(this.transportError(err, signal))
      })
      req.end()
    })
    if (res.statusCode !== 200) {
      const chunks: Buffer[] = []
      for await (const c of res) chunks.push(c as Buffer)
      const raw: RawResponse = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }
      await this.noteLeaseExpired(path, lease, raw)
      const text = raw.body.toString('utf8')
      throw await this.refusal(
        MasonError.fromResponse(
          raw.status,
          text,
          undefined,
          codeFromHeaders(res.headers),
        ),
        raw.status,
        text,
        signal,
      )
    }
    const out = new Mp4Boxes()
    res.pipe(out)
    // The consumer can end the body itself: body.cancel(), a break out of
    // a for await over it, or a pipeline that fails on its write side all
    // destroy out, after which pipe only unpipes res. The response (and
    // its socket, agent: false) goes with it, or the daemon would keep
    // writing into a socket nobody reads.
    out.on('close', () => {
      if (!res.destroyed) res.destroy()
    })
    const finish = (): void => {
      res.unpipe(out)
      out.end()
      res.destroy()
    }
    if (signal?.aborted) finish()
    else signal?.addEventListener('abort', finish, { once: true })
    res.on('error', (err) => {
      if (signal?.aborted) return
      out.destroy(this.transportError(err, signal))
    })
    res.on('close', () => {
      signal?.removeEventListener('abort', finish)
      // A connection that dropped before the body's end is an error.
      if (!res.complete && !signal?.aborted && !out.destroyed)
        out.destroy(
          MasonError.of(
            'DAEMON_UNAVAILABLE',
            `daemon ${this.describe}: the stream was cut off`,
          ),
        )
    })
    return {
      headers: res.headers,
      body: Readable.toWeb(out) as ReadableStream<Uint8Array>,
    }
  }

  /**
   * The agent of a request that keeps its socket (an event or screen
   * stream): one the transport keeps for its streams, not the pool's, with
   * the transport's trust and no keep-alive, so each stream has a socket of
   * its own that ends with it. Over a unix socket, none (a fresh
   * connection).
   */
  private ownSocket(): http.Agent | false {
    if (this.socketPath) return false
    return (this.streamAgent ??= this.trustAgent({
      keepAlive: false,
      maxSockets: Infinity,
    }))
  }

  private transportError(err: unknown, signal?: AbortSignal): MasonError {
    if (err instanceof MasonError) return err
    const e = err as NodeJS.ErrnoException
    const cause = this.bounded && isParseError(err) ? undefined : err
    if (signal?.aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR') {
      return MasonError.of('INTERRUPTED', 'request aborted', { cause })
    }
    // A bounded transport's server is the master or a build's storage.
    const peer = this.bounded ? this.describe : `daemon ${this.describe}`
    return MasonError.of('DAEMON_UNAVAILABLE', `${peer}: ${errorText(err)}`, {
      cause,
    })
  }
}

/** A url's path with trailing slashes removed: '' for none or `/`. */
export function urlPrefix(u: URL): string {
  return u.pathname.replace(/\/+$/, '')
}

/**
 * Splits an MP4 byte stream into whole top-level boxes, as the Go client's
 * boxWriter does: a box passes once it is complete, and a `moof` only
 * together with the box after it (its `mdat`). An incomplete box when the
 * stream ends is dropped, so the output always ends on a box boundary.
 */
export class Mp4Boxes extends Transform {
  private chunks: Buffer[] = []
  private size = 0
  private held: Buffer | undefined

  override _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: TransformCallback,
  ): void {
    this.chunks.push(chunk)
    this.size += chunk.length
    for (;;) {
      const n = boxSize(this.peek(16))
      if (n === undefined || this.size < n) break
      const box = this.shift(n)
      if (box.toString('latin1', 4, 8) === 'moof') {
        this.held = box
        continue
      }
      if (this.held !== undefined) {
        this.push(Buffer.concat([this.held, box]))
        this.held = undefined
      } else {
        this.push(box)
      }
    }
    cb()
  }

  override _flush(cb: TransformCallback): void {
    this.chunks = []
    this.size = 0
    this.held = undefined
    cb()
  }

  /** The first `n` buffered bytes, or fewer when fewer are buffered. */
  private peek(n: number): Buffer {
    const first = this.chunks[0]
    if (first === undefined || first.length >= n || this.chunks.length === 1)
      return (first ?? Buffer.alloc(0)).subarray(0, n)
    const all = Buffer.concat(this.chunks)
    this.chunks = [all]
    return all.subarray(0, n)
  }

  /** Removes and returns the first `n` buffered bytes (n ≤ size). */
  private shift(n: number): Buffer {
    const first = this.chunks[0]
    const all =
      this.chunks.length === 1 && first !== undefined
        ? first
        : Buffer.concat(this.chunks)
    const rest = all.subarray(n)
    this.chunks = rest.length > 0 ? [rest] : []
    this.size = rest.length
    return all.subarray(0, n)
  }
}

/**
 * A box header's total size, or undefined while the header is incomplete.
 * A size below the header's own length (0, "to the end of the file",
 * included) never completes.
 */
export function boxSize(b: Buffer): number | undefined {
  if (b.length < 8) return undefined
  let size = b.readUInt32BE(0)
  let hdr = 8
  if (size === 1) {
    if (b.length < 16) return undefined
    size = Number(b.readBigUInt64BE(8))
    hdr = 16
  }
  if (size < hdr || size > 2 ** 40) return undefined
  return size
}
