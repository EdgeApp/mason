// The master's `/api/v2/` routes: runs, builds, projects, secrets, test
// machines, addresses and snapshots, over the same Transport as Mason's
// daemon and hub client (bearer API key, SPKI pin, retries, MasonError).

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import type { IncomingMessage } from 'node:http'

import { readCA } from './daemon.js'
import { codeFromHeaders, isMasonError, MasonError } from './errors.js'
import { type Holder, joinHolder } from './holder.js'
import { isHeaderValue, type RequestOptions, Transport } from './transport.js'
import type {
  AddressPair,
  Build,
  BuildQuery,
  Project,
  Run,
  RunQuery,
  RunRequest,
  Secret,
  SecretVariant,
  Snapshot,
  SnapshotRequest,
  TestMachine,
  TestMachineLogs,
  TestMachineRequest,
} from '@edge.app/mason-types/master'

/** Milliseconds a request may go with nothing sent or received. */
const REQUEST_LIMIT = 120_000
/** Milliseconds a download may go with nothing received, by default. */
const STALL_MS = 120_000
/** The longest wait a Node timer takes; a longer one fires at once. */
const MAX_TIMER = 2 ** 31 - 1
/** The bytes read of a refused download's body, for its message. */
const REFUSAL_BYTES = 64 * 1024

const REDIRECTS = new Set([301, 302, 303, 307, 308])

export interface MasterConnectOptions {
  /** The master's origin: `https://mason.example.com`. */
  url: string
  /** An API key, sent as the bearer of every request to the master. */
  token: string
  /**
   * The master's public key as `mason status` prints it (`sha256//…`),
   * checked before any byte is sent, in place of the certificate chain. For
   * a master with a certificate of its own; not with `ca`.
   */
  pin?: string
  /** Trust roots added to the system's: PEM text, a Buffer, or a PEM file's path. */
  ca?: string | Buffer
  /** Aborts every request made through the client. */
  signal?: AbortSignal
  /** Milliseconds before each retry (default 500, 1000, 2000); [] for none. */
  retryDelays?: number[]
  /**
   * The holder session the client's requests are made under, as for
   * `Mason.connect`: this process's own by default (or `$MASON_HOLDER`), an
   * id, or `false` for none. A test machine made under a session is
   * destroyed when the session ends, at the last `close()` or this process's
   * death; made under none, it lives to its `ttlMinutes`.
   */
  holderSession?: string | false
}

export interface MasterCallOptions {
  /** Aborts the call: it rejects `INTERRUPTED`. */
  signal?: AbortSignal
}

export interface BuildDownloadOptions extends MasterCallOptions {
  /** Milliseconds with nothing received before it fails `DOWNLOAD_STALLED` (default 120,000). */
  stallMs?: number
}

/** A finished download. */
export interface BuildDownload {
  path: string
  /** The file's size. */
  bytes: number
}

export interface MasterRuns {
  /**
   * Request a run (`POST /api/v2/runs`). It is sent with a request id
   * (`requestId`, else a fresh UUID) and sent again only when the connection
   * was refused: the master does not answer a repeated id with the first
   * run. After a call that ended with no answer from the master (the 120 s
   * limit, a dropped link, a gateway's 502 or 504, an abort) it may still
   * create the run, and does so only once its git fetch of the repository
   * ends: up to 30 minutes, longer behind another fetch of that repository,
   * or never when the fetch fails or the master refuses the run. So a run
   * missing from `runs.list` may still appear, and requesting again can
   * start a second one.
   */
  request(
    body: RunRequest,
    opts?: MasterCallOptions & { requestId?: string },
  ): Promise<Run>
  get(id: string, opts?: MasterCallOptions): Promise<Run>
  /** Runs, newest first. */
  list(query?: RunQuery, opts?: MasterCallOptions): Promise<Run[]>
}

export interface MasterBuilds {
  /** Published builds, newest first. `variant: ''` asks for the default variant. */
  list(query?: BuildQuery, opts?: MasterCallOptions): Promise<Build[]>
  /**
   * Download a build's file to `path`, following the master's one redirect
   * to its storage, which is sent neither the API key nor the pin. The file
   * appears at `path` once it is whole, readable by its owner only (mode
   * 0600) whatever it replaces; a failure leaves what was there. It fails `DOWNLOAD_STALLED` after `stallMs` with nothing received, and
   * `DAEMON_UNAVAILABLE` when the body breaks off, which is not resumed. The
   * file is not hashed: compare it with the build's `digest`.
   */
  download(
    id: number,
    path: string,
    opts?: BuildDownloadOptions,
  ): Promise<BuildDownload>
}

export interface MasterProjects {
  /** Every project the key covers, in position order. */
  list(opts?: MasterCallOptions): Promise<Project[]>
}

export interface MasterSecrets {
  /** A project's secret variants, never their contents. */
  list(project: string, opts?: MasterCallOptions): Promise<SecretVariant[]>
  /** One variant's contents. The master audits each fetch as viewed. */
  get(project: string, id: number, opts?: MasterCallOptions): Promise<Secret>
}

/**
 * `create`, `delete`, `keep` and `snapshot` are never sent again. After a call
 * that ended with no answer from the master, a `delete` or a `keep` can be
 * repeated; `create` and `snapshot` each say what to do.
 */
export interface MasterTestMachines {
  /**
   * Make a machine; it answers `creating`. After a call that ended with no
   * answer from the master, it may still make the machine, and lists it only
   * once it has read the budget and the providers' catalogs. So a machine
   * missing from `list` may still appear, and creating again can make a
   * second one. Give each request a label or `purpose` of its own, to
   * recognise its machine by. The machine is destroyed with the client's
   * holder session; connect with `holderSession: false` for one that a later
   * process uses.
   */
  create(
    body: TestMachineRequest,
    opts?: MasterCallOptions,
  ): Promise<TestMachine>
  get(id: string, opts?: MasterCallOptions): Promise<TestMachine>
  /**
   * Every machine the key made, newest first, destroyed ones included, so it
   * grows for the key's life. To follow one machine, poll `get(id)`.
   */
  list(opts?: MasterCallOptions): Promise<TestMachine[]>
  /** Destroy a machine; it answers `destroying`. Deleting it again only answers it. */
  delete(id: string, opts?: MasterCallOptions): Promise<TestMachine>
  /**
   * Say the machine is in use, for a run that waits with nothing passing over
   * SSH: its idle time starts again; its `expiresAt` stays. The answer has
   * no `idleSince` or `idleEndsAt`, and `get` has none either until two
   * later readings find the machine idle, up to about 4 minutes on. So call
   * it every few minutes while the run waits, not by `idleEndsAt`. A machine
   * that is not up is refused with a 409.
   */
  keep(id: string, opts?: MasterCallOptions): Promise<TestMachine>
  /**
   * One page of the init script's output: at most 1000 chunks after chunk
   * number `after` (default 0). Pass the last chunk's `seq` as the next
   * `after`. `done` is true only on the last page of a script that has
   * ended, so a loop that never passes `after` can wait on it forever.
   */
  logs(
    id: string,
    opts?: MasterCallOptions & { after?: number },
  ): Promise<TestMachineLogs>
  /**
   * Take a snapshot of a machine; it answers `creating`. Give it a `name` of
   * its own: after a call that ended with no answer from the master, repeat
   * it with the same name. While the first one is being taken or available
   * the repeat is refused with a 409, and `snapshots.get(name)` answers it.
   * Without a name, a repeat can take a second one.
   */
  snapshot(
    id: string,
    body?: SnapshotRequest,
    opts?: MasterCallOptions,
  ): Promise<Snapshot>
}

export interface MasterAddresses {
  /** The pool's address pairs; with `available`, only those free to claim. */
  list(
    opts?: MasterCallOptions & { available?: boolean },
  ): Promise<AddressPair[]>
}

export interface MasterSnapshots {
  /** A snapshot by its id, or by name while it is being taken or available. */
  get(name: string, opts?: MasterCallOptions): Promise<Snapshot>
}

/**
 * A client of a Mason master's API.
 *
 *   const master = MasonMaster.connect({ url: 'https://mason.example.com', token })
 *   const [build] = await master.builds.list({ project: 'phones', latest: true })
 *   await master.builds.download(build.id, '/tmp/app.apk')
 *   await master.close()
 *
 * Every failure is a `MasonError`, whose `httpStatus` is the status the
 * master answered: `DAEMON_UNAVAILABLE` when nothing did, `INTERRUPTED` on
 * an abort. Its `reason` is the master's message, and its `details` the
 * other fields of the master's answer (`failed`, `retryAt`). Only a bad
 * argument is not one: an id that is empty, `.` or `..`, a `requestId` that
 * is empty or only whitespace or that a header cannot carry, and a `stallMs`
 * not above 0 reject with a `TypeError`, and nothing is sent. Reads are sent
 * again after a dropped link or a 502/504. A request with nothing
 * sent or received for 120 s fails `DAEMON_UNAVAILABLE`. Once the master has
 * ended the client's holder session, every call rejects `HOLDER_ENDED` but
 * `testMachines.delete` and `testMachines.keep`.
 */
export class MasonMaster {
  /** The calls in progress, each with what ends it. */
  private readonly calls = new Set<AbortController>()
  private closed = false

  /** @internal Use `MasonMaster.connect`. */
  constructor(
    private readonly transport: Transport,
    private readonly opts: Pick<
      MasterConnectOptions,
      'ca' | 'retryDelays' | 'signal'
    >,
    private readonly requestLimit = REQUEST_LIMIT,
    private readonly holder?: Holder,
  ) {
    if (holder) {
      transport.holder = (keeps) => holder.header(keeps)
      transport.onHolderEnded = (id) => holder.ended(id)
    }
  }

  /**
   * A client of the master at `url`. Nothing is sent until the first call, so
   * a wrong pin or key shows there. `testMachines.create` begins the holder
   * session, and any call begins one that `holderSession` names. Bad options, a malformed `$MASON_HOLDER` included, throw `USAGE`.
   */
  static connect(opts: MasterConnectOptions): MasonMaster {
    if (!opts.token) throw MasonError.of('USAGE', 'token: an API key is needed')
    if (!isHeaderValue(opts.token))
      throw MasonError.of(
        'USAGE',
        'token: it holds a character that no header can carry, such as a newline',
      )
    let url: URL
    try {
      url = new URL(opts.url)
    } catch {
      throw badURL()
    }
    if (
      !/^https?:$/.test(url.protocol) ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== ''
    )
      throw badURL()
    const { token, pin, signal, retryDelays } = opts
    const ca = readCA(opts.ca)
    const transport = new Transport({
      url: url.origin,
      token,
      pin,
      ca,
      retryDelays,
      bounded: true,
      node: true,
    })
    const holder = joinHolder({
      url: `${url.origin}/api/v2`,
      token,
      pin,
      ca,
      retryDelays,
      holderSession: opts.holderSession,
    })
    return new MasonMaster(
      transport,
      { ca, signal, retryDelays },
      REQUEST_LIMIT,
      holder,
    )
  }

  /**
   * End the client: every call in progress rejects `DAEMON_UNAVAILABLE` at
   * once, as does every later one, which sends nothing, and its sockets
   * close. The last connection of this process's holder session ends that
   * too: the promise resolves once the master has answered, and never
   * rejects.
   */
  async close(): Promise<void> {
    this.closed = true
    for (const call of [...this.calls]) call.abort(this.closedError())
    this.transport.close()
    await this.holder?.close()
  }

  readonly runs: MasterRuns = {
    request: async (body, opts = {}) => {
      if (opts.requestId?.trim() === '')
        throw new TypeError('requestId is blank')
      if (opts.requestId !== undefined && !isHeaderValue(opts.requestId))
        throw new TypeError('requestId holds a character no header can carry')
      return await this.json('/api/v2/runs', opts.signal, {
        method: 'POST',
        body,
        requestId: opts.requestId ?? randomUUID(),
        resend: 'refused',
      })
    },
    get: async (id, opts) =>
      await this.json(`/api/v2/runs/${segment('id', id)}`, opts?.signal),
    list: async (query, opts) =>
      await this.json(`/api/v2/runs${queryString(query)}`, opts?.signal),
  }

  readonly builds: MasterBuilds = {
    list: async (query, opts) =>
      await this.json(`/api/v2/builds${queryString(query)}`, opts?.signal),
    download: async (id, path, opts = {}) => {
      const route = `/api/v2/builds/${segment('id', id)}/download`
      const stallMs = opts.stallMs ?? STALL_MS
      if (!(stallMs > 0)) throw new TypeError('stallMs must be above 0')
      return await this.call(opts.signal, (call) =>
        this.download(route, path, Math.min(stallMs, MAX_TIMER), call),
      )
    },
  }

  readonly projects: MasterProjects = {
    list: async (opts) => await this.json('/api/v2/projects', opts?.signal),
  }

  readonly secrets: MasterSecrets = {
    list: async (project, opts) =>
      await this.json(
        `/api/v2/projects/${segment('project', project)}/secrets`,
        opts?.signal,
      ),
    get: async (project, id, opts) =>
      await this.json(
        `/api/v2/projects/${segment('project', project)}/secrets/${segment('id', id)}`,
        opts?.signal,
      ),
  }

  readonly testMachines: MasterTestMachines = {
    create: async (body, opts) =>
      await this.json(
        '/api/v2/test-machines',
        opts?.signal,
        { method: 'POST', body },
        true,
      ),
    get: async (id, opts) =>
      await this.json(
        `/api/v2/test-machines/${segment('id', id)}`,
        opts?.signal,
      ),
    list: async (opts) =>
      await this.json('/api/v2/test-machines', opts?.signal),
    delete: async (id, opts) =>
      await this.json(
        `/api/v2/test-machines/${segment('id', id)}`,
        opts?.signal,
        { method: 'DELETE' },
      ),
    keep: async (id, opts) =>
      await this.json(
        `/api/v2/test-machines/${segment('id', id)}/keep`,
        opts?.signal,
        { method: 'POST' },
      ),
    logs: async (id, opts = {}) =>
      await this.json(
        `/api/v2/test-machines/${segment('id', id)}/logs${queryString({ after: opts.after })}`,
        opts.signal,
      ),
    snapshot: async (id, body = {}, opts) =>
      await this.json(
        `/api/v2/test-machines/${segment('id', id)}/snapshots`,
        opts?.signal,
        { method: 'POST', body },
      ),
  }

  readonly addresses: MasterAddresses = {
    list: async (opts = {}) =>
      (
        await this.json<{ pairs: AddressPair[] }>(
          `/api/v2/addresses${queryString({ available: opts.available })}`,
          opts.signal,
        )
      ).pairs,
  }

  readonly snapshots: MasterSnapshots = {
    get: async (name, opts) =>
      await this.json(
        `/api/v2/snapshots/${segment('name', name)}`,
        opts?.signal,
      ),
  }

  private closedError(): MasonError {
    return MasonError.of(
      'DAEMON_UNAVAILABLE',
      `${this.transport.describe}: the client is closed`,
    )
  }

  /**
   * Run one call under a controller that the caller's signal, the client's
   * and `close()` each abort. The first of them decides the call's error,
   * which is the abort's reason.
   */
  private async call<T>(
    signal: AbortSignal | undefined,
    run: (call: AbortController) => Promise<T>,
    /** Whether the call takes something the holder session then holds. */
    takes = false,
  ): Promise<T> {
    if (this.closed) throw this.closedError()
    const call = new AbortController()
    const interrupt = (): void =>
      call.abort(MasonError.of('INTERRUPTED', 'request aborted'))
    const signals = [signal, this.opts.signal]
    for (const s of signals) {
      if (s?.aborted) interrupt()
      s?.addEventListener('abort', interrupt, { once: true })
    }
    this.calls.add(call)
    try {
      await (takes
        ? this.holder?.begin(call.signal)
        : this.holder?.ready(call.signal))
      return await run(call)
    } catch (err) {
      if (call.signal.aborted && isMasonError(err, 'INTERRUPTED'))
        throw call.signal.reason
      throw err
    } finally {
      this.calls.delete(call)
      for (const s of signals) s?.removeEventListener('abort', interrupt)
    }
  }

  /** Make a request and answer its JSON body; a write takes a socket of its own. */
  private async json<T>(
    path: string,
    signal: AbortSignal | undefined,
    request: Pick<
      RequestOptions,
      'body' | 'method' | 'requestId' | 'resend'
    > = {},
    takes = false,
  ): Promise<T> {
    const method = request.method ?? 'GET'
    return await this.call(
      signal,
      async (call) => {
        const res = await this.transport.raw(path, {
          ...request,
          ownSocket: method !== 'GET',
          signal: call.signal,
          timeout: this.requestLimit,
        })
        const body = res.body.toString('utf8')
        if (res.status < 200 || res.status >= 300)
          throw await this.transport.refusal(
            MasonError.fromMaster(
              res.status,
              body,
              codeFromHeaders(res.headers),
            ),
            res.status,
            body,
            call.signal,
          )
        try {
          return JSON.parse(body) as T
        } catch {
          // The parser's message quotes the body, which can be a secret.
          throw MasonError.of(
            'INTERNAL',
            `${method} ${path}: the answer is not JSON`,
          )
        }
      },
      takes,
    )
  }

  /** Download `route` to `path` through a part file beside it. */
  private async download(
    route: string,
    path: string,
    stallMs: number,
    call: AbortController,
  ): Promise<BuildDownload> {
    call.signal.throwIfAborted()
    const part = `${path}.part-${randomUUID()}`
    // Before the first request: an unwritable directory sends nothing.
    const file = await local(path, fs.promises.open(part, 'wx', 0o600))
    const watchdog = new Watchdog(stallMs, call)
    let storage: Transport | undefined
    try {
      let res = await this.transport.open(route, {
        accept: '*/*',
        signal: call.signal,
      })
      watchdog.feed()
      if (REDIRECTS.has(res.statusCode ?? 0)) {
        res.destroy()
        const target = this.redirectTarget(route, res.headers.location)
        storage = new Transport({
          url: target.origin,
          ca: this.opts.ca,
          retryDelays: this.opts.retryDelays,
          bounded: true,
        })
        res = await openStorage(storage, target, call.signal)
        watchdog.feed()
      } else if (res.statusCode !== 200) {
        const status = res.statusCode ?? 0
        const body = await refusalBody(res, call.signal, watchdog)
        throw await this.transport.refusal(
          MasonError.fromMaster(status, body, codeFromHeaders(res.headers)),
          status,
          body,
          call.signal,
        )
      }
      const source = storage ?? this.transport
      let bytes = 0
      for await (const chunk of bodyChunks(res, source.describe, call.signal)) {
        watchdog.feed()
        await local(path, writeAll(file, chunk))
        bytes += chunk.length
      }
      watchdog.stop()
      await local(path, file.close())
      call.signal.throwIfAborted()
      await local(path, fs.promises.rename(part, path))
      return { path, bytes }
    } catch (err) {
      // A handle that is already closed, or a part file that cannot be
      // removed, does not hide the failure itself.
      await file.close().catch(() => {})
      await fs.promises.rm(part, { force: true }).catch(() => {})
      throw err
    } finally {
      watchdog.stop()
      storage?.close()
    }
  }

  /**
   * Where the master's redirect leads. An error never names it: a signed URL
   * is a credential, and Node's parse error carries it.
   */
  private redirectTarget(route: string, location: string | undefined): URL {
    let target: URL | undefined
    try {
      if (location !== undefined)
        target = new URL(location, new URL(route, this.transport.describe))
    } catch {
      // answered below
    }
    if (target === undefined || !/^https?:$/.test(target.protocol))
      throw MasonError.of(
        'INTERNAL',
        `GET ${route}: the master's redirect has no usable Location`,
      )
    if (
      target.protocol === 'http:' &&
      this.transport.describe.startsWith('https:')
    )
      throw MasonError.of(
        'INTERNAL',
        `GET ${route}: the master redirects from https to http`,
      )
    return target
  }
}

/** Aborts a call `DOWNLOAD_STALLED` once nothing has fed it for its limit. */
class Watchdog {
  private readonly timer: NodeJS.Timeout

  constructor(limit: number, call: AbortController) {
    this.timer = setTimeout(
      () =>
        call.abort(
          MasonError.of(
            'DOWNLOAD_STALLED',
            `the download received nothing for ${limit}ms`,
          ),
        ),
      limit,
    )
  }

  feed(): void {
    this.timer.refresh()
  }

  stop(): void {
    clearTimeout(this.timer)
  }
}

function badURL(): MasonError {
  return MasonError.of(
    'USAGE',
    "url: expected the master's origin, as https://mason.example.com",
  )
}

/**
 * A path segment, encoded. An empty one would reach another route, and so
 * would a dot segment once a proxy normalizes the path.
 */
function segment(name: string, value: string | number): string {
  const text = String(value ?? '')
  if (text === '') throw new TypeError(`${name} is empty`)
  if (text === '.' || text === '..')
    throw new TypeError(`${name} cannot be ${text}`)
  return encodeURIComponent(text)
}

/**
 * The query these routes read: true as `1`, '' kept (`variant=` asks for the
 * default variant), undefined and false left out.
 */
function queryString(query: object = {}): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query) as Array<
    [string, string | number | boolean | undefined]
  >)
    if (value !== undefined && value !== false)
      params.set(key, value === true ? '1' : String(value))
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}

/** A file operation's failure as INTERNAL, naming the path and the errno. */
async function local<T>(path: string, operation: Promise<T>): Promise<T> {
  try {
    return await operation
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    throw MasonError.of('INTERNAL', `write ${path}: ${code ?? message}`, {
      cause: err,
    })
  }
}

/** Write a whole chunk: one `write` can take part of it. */
async function writeAll(
  file: fs.promises.FileHandle,
  chunk: Buffer,
): Promise<void> {
  for (let done = 0; done < chunk.length; )
    done += (await file.write(chunk, done)).bytesWritten
}

/**
 * GET a signed URL. Its errors name the host and the status only, and carry
 * no cause: Node's can hold bytes of the answer.
 */
async function openStorage(
  storage: Transport,
  target: URL,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  let res: IncomingMessage
  try {
    res = await storage.open(target.pathname + target.search, {
      accept: '*/*',
      bare: true,
      signal,
    })
  } catch (err) {
    const { code, reason } = err as MasonError
    throw MasonError.of(code, reason)
  }
  const status = res.statusCode ?? 0
  if (status === 200) return res
  res.destroy()
  throw MasonError.of(
    status >= 500 ? 'DAEMON_UNAVAILABLE' : 'INTERNAL',
    REDIRECTS.has(status)
      ? `${storage.describe}: the build's storage redirects again (HTTP ${status})`
      : `${storage.describe}: the build's storage answered HTTP ${status}`,
  )
}

/** A response's chunks; a body that ends early throws. */
async function* bodyChunks(
  res: IncomingMessage,
  source: string,
  signal: AbortSignal,
): AsyncGenerator<Buffer, void, undefined> {
  const end = (): void => {
    res.destroy()
  }
  if (signal.aborted) end()
  signal.addEventListener('abort', end, { once: true })
  try {
    for await (const chunk of res) yield chunk as Buffer
  } catch {
    // Told below, without Node's error.
  } finally {
    signal.removeEventListener('abort', end)
    res.destroy()
  }
  if (signal.aborted) throw MasonError.of('INTERRUPTED', 'request aborted')
  if (!res.complete)
    throw MasonError.of(
      'DAEMON_UNAVAILABLE',
      `${source}: the download was cut off`,
    )
}

/**
 * The start of a refused download's body, for its error: what came of it
 * when it breaks off or stalls, since the master has answered the status.
 */
async function refusalBody(
  res: IncomingMessage,
  signal: AbortSignal,
  watchdog: Watchdog,
): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of bodyChunks(res, 'the master', signal)) {
      watchdog.feed()
      chunks.push(chunk)
      size += chunk.length
      if (size >= REFUSAL_BYTES) break
    }
  } catch (err) {
    // Only the caller's abort and close() take the place of the refusal.
    if (signal.aborted && !isMasonError(signal.reason, 'DOWNLOAD_STALLED'))
      throw err
  }
  return Buffer.concat(chunks).toString('utf8')
}
