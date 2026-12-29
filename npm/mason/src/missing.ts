// The refusal of a call the server does not have, completed so that it
// names the Mason versions of both sides. What it does for the mason CLI is
// in engine/pkg/mason/client/missing.go.

import { PACKAGE_NAME } from './binary.js'
import { MasonError } from './errors.js'
import { VERSION } from './version.js'

/** The longest refusal body read for its message. */
const BODY_MAX = 64 * 1024

/** Milliseconds a read of the server's version may take. */
export const NODE_READ_MS = 5000

/** A node's note at the end of the message: its own version, and the client's when it sent one. */
const NODE_NOTE =
  /\((?:this node|node [a-z0-9-]+) runs Mason [^\s;()]+(; the client is mason [^\s;()]+)?\)$/

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/

/** The message of a refusal's body, in the daemon's shape or masond's; undefined when it has none. */
function messageOf(body: string): string | undefined {
  if (body.length > BODY_MAX) return undefined
  try {
    const { error } = JSON.parse(body) as {
      error?: string | { message?: string }
    }
    const message = typeof error === 'string' ? error : error?.message
    return typeof message === 'string' ? message : undefined
  } catch {
    return undefined
  }
}

/** Completes one client's refusals; it reads the server's version once. */
export class MissingCalls {
  private node?: { version?: string }
  private reading?: Promise<void>
  private readonly ended = new AbortController()

  /**
   * `read` answers the body of the server's `GET /api/v2/node`; without it
   * the server is not a Mason node, and only this client is named.
   */
  constructor(
    private readonly origin: string,
    private readonly read?: (signal: AbortSignal) => Promise<string>,
  ) {}

  /** End a read in progress: the client is closed. */
  close(): void {
    this.ended.abort()
  }

  /**
   * `err`, decoded from a refusal's `status` and `body`; for a call the
   * server does not have, with both versions in its message and everything
   * else as it was. Rejects `INTERRUPTED` once `signal` fires.
   */
  async complete(
    err: MasonError,
    status: number,
    body: string,
    signal?: AbortSignal,
  ): Promise<MasonError> {
    if (status !== 400 && status !== 404) return err
    const message = messageOf(body)
    if (message === undefined) return err
    const own = `${PACKAGE_NAME} is ${VERSION}`
    const missing = /^(?:no route for |unknown command )/.test(message)
    const note = missing ? NODE_NOTE.exec(message) : null
    if (note !== null)
      return note[1] === undefined
        ? named(err, `${message.slice(0, -1)}; ${own})`)
        : err
    if (message !== 'Not found' && !missing) return err
    const version = await this.nodeVersion(signal)
    const node =
      version === undefined ? '' : `${this.origin} runs Mason ${version}; `
    return named(err, `${message} (${node}${own})`)
  }

  private async nodeVersion(signal?: AbortSignal): Promise<string | undefined> {
    const { read } = this
    if (read === undefined) return undefined
    while (this.node === undefined) {
      if (signal?.aborted) throw MasonError.of('INTERRUPTED', 'request aborted')
      // A read that its own call's signal ended is made again by the next.
      this.reading ??= this.readNode(read, signal).finally(() => {
        this.reading = undefined
      })
      await settled(this.reading, signal)
    }
    return this.node.version
  }

  private async readNode(
    read: (signal: AbortSignal) => Promise<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const limit = new AbortController()
    const end = (): void => limit.abort()
    const timer = setTimeout(end, NODE_READ_MS)
    const signals = [signal, this.ended.signal]
    for (const s of signals) {
      if (s?.aborted) end()
      s?.addEventListener('abort', end, { once: true })
    }
    let version: unknown
    let role: unknown
    try {
      const body = read(limit.signal)
      await settled(body, limit.signal)
      ;({ version, role } = JSON.parse(await body) as {
        version?: unknown
        role?: unknown
      })
    } catch {
      if (signal?.aborted) return
    } finally {
      clearTimeout(timer)
      for (const s of signals) s?.removeEventListener('abort', end)
    }
    // A host answers for itself here and forwards the other calls to its
    // master, so its version may not be that of the node that lacks one.
    this.node =
      role !== 'host' &&
      typeof version === 'string' &&
      version.length <= 64 &&
      SEMVER.test(version)
        ? { version }
        : {}
  }
}

/** Settles with `work`, or rejects `INTERRUPTED` as soon as `signal` fires. */
async function settled(
  work: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(MasonError.of('INTERRUPTED', 'request aborted'))
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([work, aborted])
  } finally {
    signal?.removeEventListener('abort', onAbort as () => void)
  }
}

/** `err` with another message. */
function named(err: MasonError, message: string): MasonError {
  const { code, step, details, result, cause, httpStatus } = err
  return new MasonError(
    { code, message, step, details },
    { cause, result, httpStatus },
  )
}
