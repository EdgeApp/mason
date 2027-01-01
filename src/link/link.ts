import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'
import type { Frame, Wire } from './wire.js'

/** Link protocol major version; peers with another major are refused. */
export const PROTOCOL_MAJOR = 1
/** Largest JSON message. */
export const MAX_MESSAGE = 1024 * 1024
/** Bytes a stream receiver grants before the sender must wait. */
export const STREAM_WINDOW = 1024 * 1024
/** Largest binary chunk. */
export const MAX_CHUNK = 256 * 1024

export type Role = 'master' | 'worker' | 'host'

/** Codes a link closes with; the WebSocket reason is always empty. */
export const CLOSE = {
  normal: 1000,
  protocol: 4000,
  refused: 4001,
  replaced: 4002,
  removed: 4003,
  heartbeat: 4004,
}

/** Timed-out request ids a link remembers, to drop their late answers. */
const MAX_EXPIRED = 1024

/** Beats with nothing at all heard from the peer before the heartbeat closes a link. */
export const HEARTBEAT_MISSES = 3

/** What a close code means, for the log. */
export function closeCodeName(code: number | undefined): string {
  switch (code) {
    case CLOSE.normal:
      return 'shutdown'
    case CLOSE.protocol:
      return 'protocol violation'
    case CLOSE.refused:
      return 'refused'
    case CLOSE.replaced:
      return 'replaced by a newer link'
    case CLOSE.removed:
      return 'node removed'
    case CLOSE.heartbeat:
      return 'heartbeat: nothing heard'
    case undefined:
    case 1005:
    case 1006:
      return 'connection lost'
    default:
      return `code ${code}`
  }
}

/** Why a stream ends when its link closes. */
export const LINK_CLOSED = 'Link closed'

export class LinkError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_allowed'
      | 'failed'
      | 'closed'
      | 'timeout'
      | 'refused'
      /** A VM host has no room for the VM: a kind of refusal. */
      | 'capacity' = 'failed',
  ) {
    super(message)
  }
}

export type Handler = (
  params: unknown,
  link: Link,
) => Promise<unknown> | unknown
export type StreamHandler = (
  stream: Stream,
  params: unknown,
  link: Link,
) => Promise<void> | void

/** Methods one role accepts from one peer role. */
export interface MethodTable {
  requests?: Record<string, Handler>
  events?: Record<string, Handler>
  streams?: Record<string, StreamHandler>
}

type Message =
  | { kind: 'request'; id: number; method: string; params?: unknown }
  | {
      kind: 'response'
      id: number
      result?: unknown
      error?: string
      code?: string
    }
  | { kind: 'event'; method: string; params?: unknown }
  | {
      kind: 'stream'
      op: 'open' | 'credit' | 'end' | 'abort'
      stream: number
      method?: string
      params?: unknown
      bytes?: number
      /** Why a stream was aborted, for the other end's error. */
      reason?: string
    }

/**
 * A bulk-data stream inside a link. Data travels in binary frames; the
 * receiver grants credit as it consumes, and a writer waits when the credit
 * runs out.
 */
export class Stream extends EventEmitter {
  private credit = 0
  private waiters: Array<() => void> = []
  /** This end finished sending. */
  private sendEnded = false
  /** The peer finished sending. */
  private receiveEnded = false
  private aborted: string | undefined
  /** Whether credit waits for `grant`, so the reader paces the writer. */
  private held = false
  constructor(
    readonly id: number,
    private readonly link: Link,
  ) {
    super()
  }
  /**
   * Grants credit only when `grant` says, not as data arrives: a reader
   * that passes the data on paces the writer by how fast it goes.
   */
  holdCredit(): void {
    this.held = true
  }
  /** Grants the writer `bytes` more, once a held reader has passed them on. */
  grant(bytes: number): void {
    for (let left = bytes; left > 0; left -= STREAM_WINDOW)
      this.link.sendMessage({
        kind: 'stream',
        op: 'credit',
        stream: this.id,
        bytes: Math.min(left, STREAM_WINDOW),
      })
  }
  /** Writes one chunk, waiting for credit first. */
  async write(chunk: Buffer): Promise<void> {
    for (let offset = 0; offset < chunk.length; ) {
      if (this.aborted != null) throw new LinkError(this.aborted, 'closed')
      if (this.sendEnded) throw new LinkError('Stream ended', 'closed')
      if (this.credit === 0) {
        await new Promise<void>((resolve) => this.waiters.push(resolve))
        continue
      }
      const size = Math.min(chunk.length - offset, this.credit, MAX_CHUNK)
      const header = Buffer.alloc(4)
      header.writeUInt32BE(this.id)
      this.link.sendFrame(
        Buffer.concat([header, chunk.subarray(offset, offset + size)]),
      )
      this.credit -= size
      offset += size
    }
  }
  /** Ends this end's sending; the peer may still send until it ends too. */
  end(): void {
    if (this.sendEnded || this.aborted != null) return
    this.sendEnded = true
    // A writer still waiting for credit gets none once the stream is
    // forgotten: its write fails now, as one after the end does.
    for (const wake of this.waiters.splice(0)) wake()
    this.link.sendMessage({ kind: 'stream', op: 'end', stream: this.id })
    if (this.receiveEnded) this.link.forgetStream(this.id)
  }
  abort(reason = 'Stream aborted'): void {
    if (this.aborted != null) return
    this.receiveAbort(reason)
    this.link.sendMessage({
      kind: 'stream',
      op: 'abort',
      stream: this.id,
      reason: reason.slice(0, 500),
    })
  }
  /** Reads every chunk until the end; rejects if the stream is aborted. */
  async collect(limit = Number.MAX_SAFE_INTEGER): Promise<Buffer> {
    if (this.aborted != null) throw new LinkError(this.aborted, 'closed')
    if (this.receiveEnded) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    let size = 0
    return await new Promise<Buffer>((resolve, reject) => {
      this.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limit) {
          this.abort('Stream too large')
          return
        }
        chunks.push(chunk)
      })
      this.once('end', () => resolve(Buffer.concat(chunks)))
      this.once('abort', (reason: string) =>
        reject(new LinkError(reason, 'closed')),
      )
    })
  }
  /** @internal */
  receiveData(chunk: Buffer): void {
    this.emit('data', chunk)
    // Consumed data is granted back to the writer, unless the reader grants it.
    if (!this.held) this.grant(chunk.length)
  }
  /** @internal */
  receiveCredit(bytes: number): void {
    this.credit += bytes
    for (const wake of this.waiters.splice(0)) wake()
  }
  /** @internal */
  receiveEnd(): void {
    if (this.receiveEnded) return
    this.receiveEnded = true
    this.emit('end')
    if (this.sendEnded) this.link.forgetStream(this.id)
  }
  /** @internal */
  receiveAbort(reason: string): void {
    if (this.aborted != null) return
    this.aborted = reason
    for (const wake of this.waiters.splice(0)) wake()
    this.emit('abort', reason)
    this.link.forgetStream(this.id)
  }
}

/** How long a bridge's open side may take to write and read its end once the other side has closed cleanly. */
export const BRIDGE_TAIL_MS = 10_000

/**
 * Pipes two duplexes both ways until both directions have ended. A side
 * that ends cleanly hands its last bytes and its end to the other, and the
 * bridge closes once that one has written them and read its own end (or
 * after `tailMs`), so the tail (a TLS peer's last frames and its
 * close_notify) is never cut by a destroy. An error, or a side closing
 * without ending, closes both at once. `done` is called once, with both
 * sides destroyed; the answer closes the bridge now.
 */
export function bridgeDuplexes(
  a: Duplex,
  b: Duplex,
  done: () => void,
  tailMs = BRIDGE_TAIL_MS,
): () => void {
  let closed = false
  let tail: NodeJS.Timeout | undefined
  const close = (): void => {
    if (closed) return
    closed = true
    clearTimeout(tail)
    a.destroy()
    b.destroy()
    done()
  }
  let ended = 0
  for (const [side, other] of [
    [a, b],
    [b, a],
  ] as const) {
    side.on('error', close)
    side.once('close', () => {
      if (!side.readableEnded) {
        close()
        return
      }
      ended += 1
      if (ended === 2) {
        close()
        return
      }
      // Its pipe from the other side is gone: what the other still reads
      // has nowhere to go, so it is read only to reach its end.
      other.resume()
      tail = setTimeout(close, tailMs)
    })
  }
  a.pipe(b)
  b.pipe(a)
  return close
}

/**
 * A link stream as a Node duplex, for code that takes a socket. What the
 * duplex is written goes out paced by the stream's credit; what arrives is
 * granted back only as the duplex's reader takes it, so a slow reader
 * slows the writer at the other end. Ending the duplex ends the stream's
 * sending. Destroying it before both ends have finished aborts the stream,
 * and an abort destroys the duplex.
 */
export function streamDuplex(stream: Stream): Duplex {
  stream.holdCredit()
  let owed = 0
  let sent = false
  let received = false
  const duplex = new Duplex({
    read(): void {
      if (owed === 0) return
      const bytes = owed
      owed = 0
      stream.grant(bytes)
    },
    write(chunk: Buffer, _encoding, done): void {
      stream.write(chunk).then(
        () => done(),
        (error: Error) => done(error),
      )
    },
    final(done): void {
      sent = true
      stream.end()
      done()
    },
    destroy(error, done): void {
      if (!sent || !received) stream.abort(error?.message ?? 'Stream closed')
      done(error)
    },
  })
  stream.on('data', (chunk: Buffer) => {
    if (duplex.push(chunk)) stream.grant(chunk.length)
    else owed += chunk.length
  })
  stream.once('end', () => {
    received = true
    duplex.push(null)
  })
  stream.once('abort', (reason: string) => {
    duplex.destroy(new LinkError(reason, 'closed'))
  })
  return duplex
}

export interface LinkOptions {
  localRole: Role
  peerRole: Role
  /** Who opened the transport; the master always does. */
  dialer: boolean
  methods: MethodTable
  /**
   * Heartbeat interval. Any frame from the peer is life; the link closes
   * only when nothing at all arrived for `heartbeatMisses` beats in a row.
   */
  heartbeatMs?: number
  heartbeatMisses?: number
  requestTimeoutMs?: number
  /** Facts learned in the handshake. */
  peer?: { fingerprint: string; version: string; hostname?: string }
}

/**
 * One authenticated link between two roles. Requests and events flow in both
 * directions; each side accepts only the methods its table registers for
 * the peer's role and closes on any protocol violation.
 */
export class Link extends EventEmitter {
  private nextId: number
  private nextStream: number
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  private seen = new Set<number>()
  /**
   * Requests of this side that timed out, newest last: the peer's late
   * answer to one is dropped, not a violation.
   */
  private expired = new Set<number>()
  private streams = new Map<number, Stream>()
  private heartbeat: NodeJS.Timeout | undefined
  /** Whether anything arrived since the last beat. */
  private heard = false
  /** Beats in a row with nothing heard. */
  private silentBeats = 0
  closed = false
  /** Why the link closed: by this side with a code, or by the peer or the network. */
  closeReason: string | undefined
  readonly localRole: Role
  readonly peerRole: Role
  readonly peer: LinkOptions['peer']
  constructor(
    private readonly wire: Wire,
    private readonly options: LinkOptions,
  ) {
    super()
    this.localRole = options.localRole
    this.peerRole = options.peerRole
    this.peer = options.peer
    // Each side numbers its requests and streams in its own parity.
    this.nextId = options.dialer ? 1 : 2
    this.nextStream = options.dialer ? 1 : 2
    wire.onClose(() => {
      this.closeReason ??= `peer closed: ${closeCodeName(wire.closeCode)}`
      this.shutdown()
    })
    wire.onPong(() => {
      this.heard = true
    })
    const beat = options.heartbeatMs ?? 15000
    const misses = options.heartbeatMisses ?? HEARTBEAT_MISSES
    if (wire.ping != null && beat > 0) {
      // A pong waits behind data already on the socket, so on a slow path
      // carrying a large transfer it may come late; the data is life too.
      this.heartbeat = setInterval(() => {
        this.silentBeats = this.heard ? 0 : this.silentBeats + 1
        this.heard = false
        if (this.silentBeats >= misses) {
          // The last frame came between `misses` and `misses + 1` beats ago.
          const time = (ms: number): string =>
            ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`
          this.closeReason = `heartbeat: nothing heard for ${misses} beats of ${time(beat)}`
          this.close(CLOSE.heartbeat)
          return
        }
        wire.ping!()
      }, beat)
      this.heartbeat.unref()
    }
    wire.setReceiver((data) => this.receive(data))
  }

  /** Sends a request and resolves with the peer's result. */
  async request(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed) throw new LinkError('Link closed', 'closed')
    const id = this.nextId
    this.nextId += 2
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id)
          this.expired.add(id)
          // A peer that never answers leaves only the newest few.
          if (this.expired.size > MAX_EXPIRED)
            this.expired.delete(this.expired.values().next().value!)
          reject(new LinkError(`${method} timed out`, 'timeout'))
        },
        timeoutMs ?? this.options.requestTimeoutMs ?? 60000,
      )
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      this.sendMessage({
        kind: 'request',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      })
    })
  }

  /** Sends an event; nothing is returned. */
  event(method: string, params?: unknown): void {
    if (this.closed) throw new LinkError('Link closed', 'closed')
    this.sendMessage({
      kind: 'event',
      method,
      ...(params === undefined ? {} : { params }),
    })
  }

  /** Opens a stream to the peer's stream handler for `method`. */
  openStream(method: string, params?: unknown): Stream {
    if (this.closed) throw new LinkError('Link closed', 'closed')
    const id = this.nextStream
    this.nextStream += 2
    const stream = new Stream(id, this)
    this.streams.set(id, stream)
    this.sendMessage({
      kind: 'stream',
      op: 'open',
      stream: id,
      method,
      ...(params === undefined ? {} : { params }),
    })
    // Streams carry data both ways; each end grants the other a window.
    this.sendMessage({
      kind: 'stream',
      op: 'credit',
      stream: id,
      bytes: STREAM_WINDOW,
    })
    return stream
  }

  close(code = CLOSE.normal): void {
    if (this.closed) return
    this.closeReason ??= closeCodeName(code)
    this.wire.close(code)
    this.shutdown()
  }

  /** @internal */
  sendMessage(message: Message): void {
    if (this.closed) return
    const text = JSON.stringify(message)
    if (Buffer.byteLength(text) > MAX_MESSAGE)
      throw new LinkError('Message too large')
    this.wire.send(text)
  }
  /** @internal */
  sendFrame(frame: Buffer): void {
    if (!this.closed) this.wire.send(frame)
  }
  /** @internal */
  forgetStream(id: number): void {
    this.streams.delete(id)
  }

  private violation(): void {
    this.close(CLOSE.protocol)
  }

  private receive(data: Frame): void {
    if (this.closed) return
    this.heard = true
    if (typeof data !== 'string') {
      if (data.length < 4 || data.length > MAX_CHUNK + 4)
        return this.violation()
      // Frames for a stream that just closed are dropped.
      this.streams
        .get(data.readUInt32BE(0))
        ?.receiveData(Buffer.from(data.subarray(4)))
      return
    }
    if (Buffer.byteLength(data) > MAX_MESSAGE) return this.violation()
    let message: Message
    try {
      message = JSON.parse(data) as Message
    } catch {
      return this.violation()
    }
    if (message == null || typeof message !== 'object') return this.violation()
    switch (message.kind) {
      case 'request':
        return this.receiveRequest(message)
      case 'response':
        return this.receiveResponse(message)
      case 'event':
        return this.receiveEvent(message)
      case 'stream':
        return this.receiveStream(message)
      default:
        return this.violation()
    }
  }

  private receiveRequest(message: Extract<Message, { kind: 'request' }>): void {
    const { id, method } = message
    // Requests from the peer carry the peer's parity and are never reused.
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      (id % 2 === 1) !== !this.options.dialer ||
      this.seen.has(id) ||
      typeof method !== 'string'
    )
      return this.violation()
    this.seen.add(id)
    const handler = Object.hasOwn(this.options.methods.requests ?? {}, method)
      ? this.options.methods.requests![method]
      : undefined
    if (handler == null) {
      this.sendMessage({
        kind: 'response',
        id,
        error: `${method} is not allowed`,
        code: 'not_allowed',
      })
      return
    }
    void (async (): Promise<void> => {
      try {
        const result = await handler(message.params, this)
        this.sendMessage({ kind: 'response', id, result: result ?? null })
      } catch (error) {
        // A handler's deliberate refusal keeps its code; any other error is a failure.
        this.sendMessage({
          kind: 'response',
          id,
          error: error instanceof Error ? error.message : 'Request failed',
          ...(error instanceof LinkError &&
          (error.code === 'refused' || error.code === 'capacity')
            ? { code: error.code }
            : {}),
        })
      }
    })()
  }

  private receiveResponse(
    message: Extract<Message, { kind: 'response' }>,
  ): void {
    const pending = this.pending.get(message.id)
    if (pending == null) {
      if (this.expired.delete(message.id)) return
      return this.violation()
    }
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error != null)
      pending.reject(
        new LinkError(
          message.error,
          message.code === 'not_allowed' ||
          message.code === 'refused' ||
          message.code === 'capacity'
            ? message.code
            : 'failed',
        ),
      )
    else pending.resolve(message.result)
  }

  private receiveEvent(message: Extract<Message, { kind: 'event' }>): void {
    if (typeof message.method !== 'string') return this.violation()
    const handler = Object.hasOwn(
      this.options.methods.events ?? {},
      message.method,
    )
      ? this.options.methods.events![message.method]
      : undefined
    if (handler == null) {
      this.emit('refused', message.method)
      return
    }
    void (async (): Promise<void> => {
      try {
        await handler(message.params, this)
      } catch (error) {
        this.emit('error', error)
      }
    })()
  }

  private receiveStream(message: Extract<Message, { kind: 'stream' }>): void {
    const { op, stream: id } = message
    if (!Number.isSafeInteger(id) || id < 1) return this.violation()
    if (op === 'open') {
      const handler =
        typeof message.method === 'string' &&
        Object.hasOwn(this.options.methods.streams ?? {}, message.method)
          ? this.options.methods.streams![message.method]
          : undefined
      if ((id % 2 === 1) !== !this.options.dialer || this.streams.has(id))
        return this.violation()
      const stream = new Stream(id, this)
      this.streams.set(id, stream)
      if (handler == null) {
        stream.abort(`${String(message.method)} is not allowed`)
        return
      }
      this.sendMessage({
        kind: 'stream',
        op: 'credit',
        stream: id,
        bytes: STREAM_WINDOW,
      })
      void (async (): Promise<void> => {
        try {
          await handler(stream, message.params, this)
        } catch (error) {
          stream.abort(error instanceof Error ? error.message : 'Stream failed')
        }
      })()
      return
    }
    const stream = this.streams.get(id)
    if (stream == null) return
    if (op === 'credit') {
      if (
        !Number.isSafeInteger(message.bytes) ||
        message.bytes! < 1 ||
        message.bytes! > STREAM_WINDOW
      )
        return this.violation()
      stream.receiveCredit(message.bytes!)
    } else if (op === 'end') stream.receiveEnd()
    else if (op === 'abort')
      stream.receiveAbort(
        typeof message.reason === 'string' && message.reason !== ''
          ? message.reason.slice(0, 500)
          : 'Stream aborted by peer',
      )
    else this.violation()
  }

  private shutdown(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat != null) clearInterval(this.heartbeat)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new LinkError('Link closed', 'closed'))
    }
    this.pending.clear()
    for (const stream of this.streams.values()) stream.receiveAbort(LINK_CLOSED)
    this.streams.clear()
    this.emit('close')
  }
}
