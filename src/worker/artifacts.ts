import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type {
  ArtifactOptions,
  ArtifactQuery,
  PublishOptions,
  PublishResult,
  TestSummary,
} from '../../types/mason/index.js'
import { baseEnvironment } from '../builder/config.js'
import { backoffDelay } from '../link/backoff.js'
import { LinkError, type Stream } from '../link/link.js'
import type { StageAssignment } from '../pipeline/assignment.js'
import { inside } from '../pipeline/context.js'
import { parseTests, type TestFormat } from '../pipeline/tests.js'
import { packageIdentity } from '../upload/metadata.js'
import {
  asFormat,
  asVariant,
  packagedFormats,
  outsideBlock,
  text,
  type Format,
} from '../validation.js'

const run = promisify(execFile)

/** What the artifact calls need from the worker running the stage. */
export interface ArtifactContext {
  assignment: StageAssignment
  /** The stage's workspace. */
  dir: string
  /** Scratch space owned by the worker. */
  scratch: string
  /** Aborts when the stage is cancelled or ends: no wait or try goes on after it. */
  signal: AbortSignal
  /** A request to the master; a LinkError `closed` when it is unreachable. */
  request<T>(method: string, params: unknown): Promise<T>
  /** A stream to the master; a LinkError `closed` when it is unreachable. */
  stream(method: string, params: unknown): Stream
  /** Waits for the master's link. */
  connected(): Promise<void>
  /** Journals a record the master receives exactly once, after a reconnect if need be. */
  journal(kind: 'publication' | 'tests', data: string): void
  select(
    root: string,
    patterns: string | string[],
    exclude?: string[],
  ): Promise<string[]>
  log(text: string): void
}

const sha256 = async (file: string): Promise<string> => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const ticket = (context: ArtifactContext): { key: string; token: string } => ({
  key: context.assignment.key,
  token: context.assignment.token,
})

/** What a request fails with when the link to the master is down. */
const LINK_DOWN = ['Link closed', 'The master is not connected']

/** The longest wait between two tries of a request. */
const RETRY_MAX_MS = 15_000

/**
 * Sends `file`, if any, to the master over a new link stream and reads its
 * answer: the host's JSON header line, then the body, written to `into`
 * when the request succeeded and `into` is given, else parsed as JSON. The
 * master answers every refusal with a status, so a stream that ends without
 * one, or is aborted, is the link: it is tried again once the master is back.
 * A download into `into` continues from the bytes already there: a 206
 * answer is the rest, and is reported as 200 once the file is whole; a 200
 * (from a master or host that predates offsets) is the whole file again.
 * A 503, the master with no host to relay to, is tried again shortly. The
 * stage's signal ends the waits and a try under way with its reason;
 * the waits grow to `RETRY_MAX_MS`, from the start again once a download
 * has got further.
 */
async function exchange(
  context: ArtifactContext,
  method: string,
  params: Record<string, unknown>,
  options: { file?: string; into?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  let offset = 0
  const { signal } = context
  let failures = 0
  /** Said once for an outage of the host, however many tries it takes. */
  let hostAway = false
  const pause = async (firstMs: number): Promise<void> => {
    const ms = backoffDelay(++failures, firstMs, RETRY_MAX_MS)
    await sleep(ms, undefined, { signal }).catch(() => undefined)
  }
  for (;;) {
    signal.throwIfAborted()
    try {
      const answer = await exchangeOnce(
        context,
        method,
        offset > 0 ? { ...params, offset } : params,
        options,
      )
      // 503: the master has no host to relay to right now.
      if (answer.status !== 503) return answer
      if (!hostAway)
        context.log(
          `The host is unreachable (${String(answer.body.error ?? 'no host')}); waiting to send ${method}\n`,
        )
      hostAway = true
      await pause(2000)
    } catch (error) {
      if (!(error instanceof LinkError && error.code === 'closed')) throw error
      signal.throwIfAborted()
      hostAway = false
      const had = offset
      offset =
        options.into != null && existsSync(options.into)
          ? statSync(options.into).size
          : 0
      if (offset > had) failures = 0
      context.log(
        `${LINK_DOWN.includes(error.message) ? 'The master is unreachable' : `The transfer was cut off (${error.message})`}; waiting to ${offset > 0 ? `resume ${method} at byte ${offset}` : `send ${method}`}\n`,
      )
      await context.connected()
      await pause(1000)
    }
  }
}

/** The longest answer header the master may send. */
const HEADER_LIMIT = 64 * 1024

async function exchangeOnce(
  context: ArtifactContext,
  method: string,
  params: Record<string, unknown>,
  options: { file?: string; into?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const stream = context.stream(method, params)
  let answered = false
  const answer = new Promise<{
    status: number
    body: Record<string, unknown>
  }>((resolve, reject) => {
    let status: number | undefined
    let pending = Buffer.alloc(0)
    const chunks: Buffer[] = []
    let sink: ReturnType<typeof createWriteStream> | undefined
    stream.on('data', (chunk: Buffer) => {
      if (status == null) {
        pending = Buffer.concat([pending, chunk])
        const newline = pending.indexOf(0x0a)
        if (newline < 0) {
          if (pending.length > HEADER_LIMIT) {
            stream.abort('The answer has no header')
            reject(new Error('The master’s answer has no header'))
          }
          return
        }
        try {
          const header = JSON.parse(
            pending.subarray(0, newline).toString('utf8'),
          ) as { status?: unknown }
          status = Number(header.status)
        } catch {
          stream.abort('The answer header is not JSON')
          reject(new Error('The master’s answer header is not JSON'))
          return
        }
        chunk = pending.subarray(newline + 1)
        // A 206 is the rest of the file asked for by offset.
        if (options.into != null && (status === 200 || status === 206))
          sink = createWriteStream(options.into, {
            mode: 0o600,
            flags: status === 206 ? 'a' : 'w',
          })
        if (status === 206) status = 200
      }
      if (sink != null) sink.write(chunk)
      else chunks.push(chunk)
    })
    stream.once('end', () => {
      answered = true
      stream.end()
      if (status == null) {
        reject(new LinkError('The stream ended without an answer', 'closed'))
        return
      }
      const known = status
      const done = (): void => {
        let body: Record<string, unknown> = {}
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          body = text === '' ? {} : (JSON.parse(text) as typeof body)
        } catch {
          body = { error: text.slice(0, 500) }
        }
        resolve({ status: known, body })
      }
      if (sink == null) done()
      else {
        sink.once('error', reject)
        sink.end(done)
      }
    })
    stream.once('abort', (reason: string) => {
      // What arrived stays, for a download that continues from it.
      if (sink == null) reject(new LinkError(reason, 'closed'))
      else sink.end(() => reject(new LinkError(reason, 'closed')))
    })
  })
  answer.catch(() => undefined)
  const cancel = (): void => stream.abort('The stage has ended')
  context.signal.addEventListener('abort', cancel)
  try {
    try {
      if (options.file != null)
        for await (const chunk of createReadStream(options.file))
          await stream.write(chunk as Buffer)
      stream.end()
    } catch (error) {
      // An answer that came before the file was sent (no host, a refusal)
      // ended the stream under the write, and stands. Otherwise the link
      // dropped, or the file could not be read.
      if (!answered) {
        stream.abort('The file could not be sent')
        throw error
      }
    }
    return await answer
  } finally {
    context.signal.removeEventListener('abort', cancel)
  }
}

/**
 * `ctx.publish`: hashes the file, asks the master for a grant into the
 * stage's reservation and uploads it to the host. While the master is away
 * the stage's token authorizes the upload with its fields; the host stages
 * it and the master publishes it when it returns.
 */
export async function publish(
  context: ArtifactContext,
  options: PublishOptions,
): Promise<PublishResult> {
  const uploads = context.assignment.uploads
  if (uploads == null)
    throw new Error(
      'This stage cannot publish: no host is configured, or the stage lists no publications',
    )
  const file = inside(
    context.dir,
    checkoutFile(checkoutPath(context.dir, options.path)),
  )
  const format: Format = asFormat(path.extname(file).slice(1).toLowerCase())
  const variant = asVariant(options.variant)
  const reservation = uploads.reservations.find(
    (entry) => entry.app === options.app && entry.platform === options.platform,
  )
  if (reservation == null)
    throw new Error(
      `This stage has no ${options.platform} publication of ${options.app}; list it in publishes`,
    )
  const size = statSync(file).size
  const digest = await sha256(file)
  let version = options.version
  // An IPA's, APK's or simulator zip's own number is its publication's; a desktop file's is given.
  let packageNumber: string | undefined
  if (packagedFormats.includes(format)) {
    const identity = await packageIdentity(file, format, {})
    version = identity.version
    packageNumber = identity.buildNumber
    if (options.buildNumber != null && options.buildNumber !== packageNumber)
      throw new Error(
        `${path.basename(file)} is build ${packageNumber}, not ${options.buildNumber}`,
      )
  }
  if (version == null) throw new Error(`A ${format} needs its version`)
  const buildNumber =
    packageNumber ?? options.buildNumber ?? reservation.buildNumber
  const outside = outsideBlock(
    buildNumber,
    reservation.buildNumber,
    reservation.block ?? 1,
  )
  if (outside != null) throw new Error(outside)
  // The master grants the file and relays it to the host; while the master
  // is away the stage waits for it.
  const answer = await exchange(
    context,
    'artifacts.publish',
    {
      ...ticket(context),
      app: options.app,
      platform: options.platform,
      format,
      digest,
      size,
      version,
      buildNumber,
      variant,
      ...(options.changelog == null ? {} : { changelog: options.changelog }),
    },
    { file },
  )
  if (answer.status === 202) {
    context.journal(
      'publication',
      JSON.stringify({
        reservation: reservation.id,
        app: options.app,
        platform: options.platform,
        variant,
        digest,
      }),
    )
    return {
      buildId: 0,
      url: String(answer.body.url ?? uploads.origin),
      installUrl: String(answer.body.url ?? uploads.origin),
      visible: false,
      variant,
    }
  }
  if (answer.status !== 201)
    throw new Error(
      `The host refused ${path.basename(file)}: ${String(answer.body.error ?? answer.status)}`,
    )
  context.log(
    `Published ${options.app} ${version} (${buildNumber}) for ${options.platform}${variant === '' ? '' : `, variant ${variant}`}\n`,
  )
  return {
    buildId: Number(answer.body.buildId),
    url: String(answer.body.url),
    installUrl: String(answer.body.installUrl),
    visible: answer.body.visible === true,
    variant,
  }
}

/**
 * A path a stage gives, relative to its checkout or absolute inside it, as
 * `ctx.apple.archive` resolves with; anything else is refused.
 */
export function checkoutPath(dir: string, value: unknown): unknown {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return value
  const relative = path.relative(dir, value)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error(`${value} is outside the checkout`)
  return relative
}

/**
 * A path in the checkout for `inside()`, which keeps it there: any file name
 * (Xcode names exports after the product, `TS Cameraman.ipa`), but nothing
 * in `.git`.
 */
export function checkoutFile(value: unknown): string {
  const out = text(1024)(value)
  if (
    out.includes('\0') ||
    out.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')
  )
    throw new Error('Unsafe relative path')
  return out
}

/** `ctx.artifacts.save`: the matching files, as one tar.gz kept with the run on the host. */
export async function save(
  context: ArtifactContext,
  name: string,
  paths: string | string[],
  options: ArtifactOptions,
): Promise<void> {
  const uploads = context.assignment.uploads
  if (uploads == null)
    throw new Error('This stage cannot save artifacts: no host is configured')
  const files = await context.select(
    context.dir,
    (typeof paths === 'string' ? [paths] : paths).map(
      (entry) => checkoutPath(context.dir, entry) as string,
    ),
  )
  if (files.length === 0) throw new Error(`Artifact ${name} matched no files`)
  mkdirSync(context.scratch, { recursive: true, mode: 0o700 })
  const archive = path.join(
    context.scratch,
    `artifact-${process.pid}-${Date.now()}.tar.gz`,
  )
  const list = `${archive}.list`
  writeFileSync(list, files.join('\n') + '\n', { mode: 0o600 })
  try {
    // The stage's end stops the packing too, and its reason is the error.
    await run('tar', ['-czf', archive, '-C', context.dir, '-T', list], {
      env: baseEnvironment(),
      signal: context.signal,
    }).catch((error: unknown) => {
      context.signal.throwIfAborted()
      throw error
    })
    const answer = await exchange(
      context,
      'artifacts.save',
      {
        ...ticket(context),
        name,
        uploadToken: uploads.token,
        kind: options.kind ?? 'file',
        ...(options.entry == null ? {} : { entry: options.entry }),
        ...(options.visibleTo == null ? {} : { visibleTo: options.visibleTo }),
      },
      { file: archive },
    )
    if (answer.status !== 201)
      throw new Error(
        `The host refused artifact ${name}: ${String(answer.body.error ?? answer.status)}`,
      )
    context.log(`Saved artifact ${name} (${files.length} files)\n`)
  } finally {
    rmSync(archive, { force: true })
    rmSync(list, { force: true })
  }
}

/**
 * `ctx.artifacts.fetch`: the latest matching run's artifact through a
 * download grant, its digest checked, unpacked into `into`. While the
 * master is away it waits for it.
 */
export async function fetchArtifacts(
  context: ArtifactContext,
  query: ArtifactQuery,
  into: string,
): Promise<string[]> {
  let found: {
    grant: string
    url: string
    pin?: string
    digest: string
    size: number
    name: string
  }
  for (;;)
    try {
      found = await context.request('artifacts.query', {
        ...ticket(context),
        query,
      })
      break
    } catch (error) {
      if (!(error instanceof LinkError && error.code === 'closed')) throw error
      await context.connected()
    }
  mkdirSync(context.scratch, { recursive: true, mode: 0o700 })
  const archive = path.join(
    context.scratch,
    `fetch-${process.pid}-${Date.now()}.tar.gz`,
  )
  try {
    const answer = await exchange(
      context,
      'artifacts.download',
      { ...ticket(context), grant: found.grant },
      { into: archive },
    )
    if (answer.status !== 200)
      throw new Error(
        `The host refused artifact ${found.name}: ${String(answer.body.error ?? answer.status)}`,
      )
    if ((await sha256(archive)) !== found.digest)
      throw new Error(`Artifact ${found.name} does not match its digest`)
    const target = inside(context.dir, checkoutFile(into))
    mkdirSync(target, { recursive: true })
    const listed = await run('tar', ['-tzf', archive], {
      env: baseEnvironment(),
      maxBuffer: 64 * 1024 * 1024,
    })
    await run('tar', ['-xzf', archive, '-C', target], {
      env: baseEnvironment(),
    })
    return listed.stdout
      .split('\n')
      .filter((line) => line !== '' && !line.endsWith('/'))
      .map((line) => path.join(target, line))
  } finally {
    rmSync(archive, { force: true })
  }
}

/** `ctx.tests`: the matching result files parsed and kept with the run. */
export async function tests(
  context: ArtifactContext,
  format: TestFormat,
  paths: string | string[],
): Promise<TestSummary> {
  const files = await context.select(context.dir, paths)
  if (files.length === 0)
    throw new Error(`No ${format} results match ${JSON.stringify(paths)}`)
  const summary = parseTests(
    format,
    files.map((file) => readFileSync(inside(context.dir, file), 'utf8')),
  )
  context.log(
    `Tests: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped\n`,
  )
  for (const failure of summary.failures.slice(0, 50))
    context.log(`  ✗ ${failure.name}: ${failure.message.split('\n')[0]}\n`)
  try {
    await context.request('artifacts.tests', { ...ticket(context), summary })
  } catch (error) {
    if (!(error instanceof LinkError && error.code === 'closed')) throw error
    context.journal('tests', JSON.stringify(summary))
  }
  return summary
}
