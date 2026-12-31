// Holder sessions: this process as one agent under a shared API key. A
// session is an id the client mints, beats the master with every
// `intervalSec` and sends with every request, so the leases and test
// machines taken under it are its own. The master ends them once two beats
// are missed, or at once when the session is ended.
//
// One process has one session per master origin and API key, shared by its
// `Mason` and `MasonMaster` connections. It begins at the first request that
// can take something, a lease or a test machine: a client that only reads
// beats nothing and ends nothing. The last connection's `close()` ends it.

import { randomBytes, randomUUID } from 'node:crypto'

import { startBeats } from './beats.js'
import { MasonError } from './errors.js'
import { type RawResponse, RETRY_DELAYS, Transport } from './transport.js'

/** The variable naming the holder session this process belongs to (`mason session start` prints it). */
export const ENV_HOLDER = 'MASON_HOLDER'

const HOLDER_ID = /^hs_[0-9a-z]{26}$/
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** The seconds between beats when an answer names none. */
const DEFAULT_INTERVAL_SEC = 60
/** Milliseconds a beat may go with nothing received. */
const BEAT_LIMIT = 30_000
/** Milliseconds the end of a session may take: the master waits 5 s for its nodes. */
const END_LIMIT = 15_000

export interface HolderOptions {
  /** The API's base url: `https://mason.example.com/api/v2`. */
  url: string
  token?: string
  pin?: string
  ca?: string | Buffer
  retryDelays?: number[]
  /** The caller's option: an id, `false` for none, else `$MASON_HOLDER` or a session of this process's own. */
  holderSession?: string | false
}

/** One connection's part in a session. */
export interface Holder {
  /** The session's id, also before it has begun; undefined once the master has none for this key. */
  readonly id: string | undefined
  /**
   * Before any request: begins a session its caller named, so that one the
   * master refuses shows at once. Aborting `signal` ends only this wait.
   */
  ready(signal?: AbortSignal): Promise<void>
  /** Before a request that can take a lease or a test machine: resolves once the session has begun. */
  begin(signal?: AbortSignal): Promise<void>
  /**
   * The id to send with a request. Once the master has ended the session it
   * throws HOLDER_ENDED, but for a request that only frees or `keeps` what
   * the caller has: a claimed reservation is no session's, and outlives it.
   */
  header(keeps?: boolean): string | undefined
  /** The master refused a request sent under session `id`: it has ended. Any other session is left as it is. */
  ended(id: string): void
  /** Leave the session, ending it when no other connection uses it. Never rejects. */
  close(): Promise<void>
}

/** A fresh id: `hs_` and 128 random bits in lowercase base32. */
function mintId(): string {
  let bits = BigInt(`0x${randomBytes(16).toString('hex')}`)
  let text = ''
  for (let i = 0; i < 26; i++) {
    text += BASE32[Number(bits & 31n)]
    bits >>= 5n
  }
  return `hs_${text}`
}

function checkId(id: string, source: string): string {
  if (!HOLDER_ID.test(id))
    throw MasonError.of(
      'USAGE',
      `${source}: expected a holder session id, hs_ and 26 lowercase letters or digits, got ${JSON.stringify(id)}`,
    )
  return id
}

/** This process's sessions, by base url, API key and the id asked for. */
const sessions = new Map<string, HolderSession>()

/**
 * Join the session a connection to a master uses: `$MASON_HOLDER`'s, which
 * its own beater keeps alive, else this process's own. Nothing is sent
 * before `ready()` or `begin()`. Undefined for `holderSession: false` and without an API
 * key; a malformed id throws USAGE.
 */
export function joinHolder(opts: HolderOptions): Holder | undefined {
  const { holderSession: asked } = opts
  if (asked === false) return undefined
  if (asked !== undefined) checkId(asked, 'holderSession')
  const inherited = process.env[ENV_HOLDER]
  if (asked === undefined && inherited) {
    const id = checkId(inherited, ENV_HOLDER)
    return {
      id,
      ready: async () => {},
      begin: async () => {},
      header: () => id,
      ended: () => {},
      close: async () => {},
    }
  }
  if (!opts.token) return undefined
  const key = JSON.stringify([opts.url, opts.token, asked])
  let session = sessions.get(key)
  if (session === undefined) {
    const begun = new HolderSession(opts, asked, () => {
      // A later session may have taken its place.
      if (sessions.get(key) === begun) sessions.delete(key)
    })
    session = begun
    sessions.set(key, session)
  }
  return session.join()
}

class HolderSession {
  private readonly transport: Transport
  private readonly sessionId: string
  private connections = 0
  /** The first beat, shared by every connection; cleared when it fails, for the next call to repeat. */
  private first?: Promise<void>
  /** The master took the first beat, so requests carry the id. */
  private live = false
  /** This process began the session, so it ends it. */
  private owned = false
  private endedError?: MasonError
  /** The master has no sessions, or none for this key. */
  private none = false
  /** Ends the beats. */
  private stopBeats?: () => void
  /** Aborts the first beat when the last connection leaves. */
  private readonly left = new AbortController()

  constructor(
    private readonly opts: HolderOptions,
    private readonly asked: string | undefined,
    /** Takes the session out of the shared ones, so a later connection starts another. */
    private readonly forget: () => void,
  ) {
    this.sessionId = asked ?? mintId()
    this.transport = new Transport({
      url: opts.url,
      token: opts.token,
      pin: opts.pin,
      ca: opts.ca,
      retryDelays: opts.retryDelays,
      bounded: true,
    })
  }

  join(): Holder {
    this.connections++
    const id = (): string | undefined =>
      this.none ? undefined : this.sessionId
    let closed: Promise<void> | undefined
    const begin = async (signal?: AbortSignal): Promise<void> =>
      await untilAborted(this.begin(), signal)
    return {
      get id() {
        return id()
      },
      ready: async (signal) => {
        if (this.asked !== undefined) await begin(signal)
      },
      begin,
      header: (keeps = false) => {
        if (this.endedError && !keeps) throw this.endedError
        return this.live ? this.sessionId : undefined
      },
      ended: (refused) => {
        if (refused === this.sessionId) this.ended()
      },
      close: async () => await (closed ??= this.leave()),
    }
  }

  private begin(): Promise<void> {
    this.first ??= this.start().catch((err: unknown) => {
      this.first = undefined
      throw err
    })
    return this.first
  }

  private async start(): Promise<void> {
    if (this.endedError) throw this.endedError
    const res = await this.send('POST')
    if (res.status === 410) throw this.ended()
    if (res.status === 403 || res.status === 404) {
      // A key that may not lease, or a master from before holder sessions:
      // the connection goes on without one, unless its caller named it.
      if (this.asked === undefined) {
        this.none = true
        return
      }
      if (res.status === 404)
        throw MasonError.of(
          'UNSUPPORTED',
          `holderSession: ${this.transport.describe} has no holder sessions`,
        )
    }
    if (res.status < 200 || res.status >= 300)
      throw MasonError.fromMaster(res.status, res.body.toString('utf8'))
    const view = holderView(res)
    // A named session that beat before, or may have, is another process's.
    this.owned =
      this.asked === undefined ||
      (view.startedAt !== undefined && view.startedAt === view.lastSeenAt)
    if (!this.left.signal.aborted)
      this.stopBeats = startBeats(
        {
          target: this.transport.wireTarget(this.path('/heartbeat')),
          intervalMs: intervalOf(view),
          limitMs: BEAT_LIMIT,
          retryDelays: this.opts.retryDelays ?? RETRY_DELAYS,
        },
        () => this.ended(),
      )
    this.live = true
  }

  /** The master ended the session: no beat follows, and every request but `header`'s exceptions fails with the error answered here. */
  private ended(): MasonError {
    this.stopBeats?.()
    this.owned = false
    this.forget()
    return (this.endedError ??= MasonError.of(
      'HOLDER_ENDED',
      `holder session ${this.sessionId} has ended, and its leases and test machines with it; ${
        this.asked === undefined
          ? 'connect again for a new one'
          : 'connect with another id'
      }`,
      { details: { holderId: this.sessionId } },
    ))
  }

  private async leave(): Promise<void> {
    if (--this.connections > 0) return
    this.forget()
    this.stopBeats?.()
    this.left.abort()
    try {
      if (this.owned) await this.send('DELETE')
    } catch {
      // The master ends it once its beats are missed.
    } finally {
      this.transport.close()
    }
  }

  private path(suffix: string): string {
    // The url's path takes the place of `/v1`.
    return `/v1/holders/${this.sessionId}${suffix}`
  }

  private async send(method: 'DELETE' | 'POST'): Promise<RawResponse> {
    const beat = method === 'POST'
    return await this.transport.raw(this.path(beat ? '/heartbeat' : ''), {
      method,
      ...(beat ? { body: {}, signal: this.left.signal } : {}),
      timeout: beat ? BEAT_LIMIT : END_LIMIT,
      // Both can be repeated, so a dropped link is retried; and the pool's
      // sockets would be long closed by the end.
      requestId: randomUUID(),
      ownSocket: true,
    })
  }
}

interface BeatView {
  intervalSec?: unknown
  startedAt?: unknown
  lastSeenAt?: unknown
}

/** The session a beat's answer carries; one that is not an answer reads as empty. */
function holderView(res: RawResponse): BeatView {
  try {
    const { holder } = JSON.parse(res.body.toString('utf8')) as {
      holder?: BeatView
    }
    return holder ?? {}
  } catch {
    return {}
  }
}

/** Milliseconds to the next beat: the answer's `intervalSec`, at least a second. */
function intervalOf(view: BeatView): number {
  const { intervalSec } = view
  const sec =
    typeof intervalSec === 'number' && Number.isFinite(intervalSec)
      ? intervalSec
      : DEFAULT_INTERVAL_SEC
  return Math.max(1, sec) * 1000
}

/** `promise`, or INTERRUPTED as soon as `signal` aborts. */
async function untilAborted(
  promise: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) return await promise
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void =>
      reject(MasonError.of('INTERRUPTED', 'request aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}
