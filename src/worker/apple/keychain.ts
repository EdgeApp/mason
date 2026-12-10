import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { appleAuthorities } from './intermediates.js'

/** Runs `security` (or `openssl`) with arguments and secrets only in its environment. */
export type Command = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<string>
/**
 * A command past its time limit is killed and fails with `timedOut` set.
 * Only the tool and its subcommand are named: the arguments can hold a
 * password.
 */
export const runCommand: Command = async (file, args, options = {}) =>
  await new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...options.env },
        ...(options.timeoutMs == null
          ? {}
          : { timeout: options.timeoutMs, killSignal: 'SIGKILL' as const }),
      },
      (error, stdout, stderr) => {
        if (error == null) {
          resolve(stdout)
          return
        }
        // Killed at its limit, not for too much output.
        const timedOut =
          options.timeoutMs != null &&
          error.killed === true &&
          (error as { code?: unknown }).code !==
            'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        // Never execFile's own message: it holds the command line, and so
        // any password in it.
        const reason = timedOut
          ? `no answer in ${seconds(options.timeoutMs!)}`
          : stderr.trim().split('\n').pop() ||
            `exit ${String((error as { code?: unknown }).code ?? error.signal)}`
        reject(
          Object.assign(
            new Error(`${path.basename(file)} ${args[0]} failed: ${reason}`),
            timedOut ? { timedOut: true } : {},
          ),
        )
      },
    )
  })

const seconds = (ms: number): string => `${Math.round(ms / 100) / 10} s`

const SECURITY = '/usr/bin/security'
/**
 * How long a `security` call on the account's default keychain may take: a
 * locked login keychain can ask for its password in the GUI session, which
 * no one answers on an unattended Mac.
 */
export const SHARED_KEYCHAIN_TIMEOUT_MS = 15_000
/**
 * How long each `security` call on a stage keychain may take. A keychain
 * that locked itself on the search list makes every search ask SecurityAgent
 * for its password, and on an unattended Mac no one answers: without a limit
 * the call, and the stage or build behind it, waits forever. `slowMs` is for
 * `create-keychain` and `import`, which take longer on a busy Mac. Tests
 * shorten them.
 */
export const stageKeychainLimits = { callMs: 30_000, slowMs: 60_000 }

/** A `security` (or `openssl`) call on a stage keychain that did not answer within its limit. */
export class KeychainWaitError extends Error {
  /** `command` is the tool and its subcommand, such as `security import`. */
  constructor(command: string, ms: number) {
    super(
      `${command} did not answer in ${seconds(ms)}: the keychain is waiting for a GUI prompt (SecurityAgent); a locked keychain is on the search list`,
    )
    this.name = 'KeychainWaitError'
  }
}

/**
 * Runs `security` (or `openssl`) on the stage-keychain path within its
 * limit. The limit is passed to `run`, which kills the process, and also
 * held here, so a `run` that ignores it cannot wait longer.
 */
async function limited(
  run: Command,
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; slow?: boolean } = {},
): Promise<string> {
  const ms = options.slow
    ? stageKeychainLimits.slowMs
    : stageKeychainLimits.callMs
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new KeychainWaitError(`${path.basename(file)} ${args[0]!}`, ms))
    }, ms)
  })
  try {
    return await Promise.race([
      run(file, args, {
        ...(options.env == null ? {} : { env: options.env }),
        timeoutMs: ms,
      }).catch((error: unknown) => {
        if ((error as { timedOut?: boolean })?.timedOut === true)
          throw new KeychainWaitError(`${path.basename(file)} ${args[0]!}`, ms)
        throw error
      }),
      late,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** How long after a failed attempt the account's keychain is tried again. */
export const SHARED_KEYCHAIN_RETRY_MS = 10 * 60_000
/**
 * Apple's authorities in the account's keychain, by its path or `default`:
 * done once every one is in, for the rest of the worker process; an attempt
 * under way, which a stage starting meanwhile waits for; or when the last
 * attempt failed.
 */
const sharedKeychains = new Map<
  string,
  { done?: boolean; running?: Promise<void>; failedAt?: number }
>()
/**
 * Forgets which account keychains hold Apple's authorities, as a new worker
 * process would: for tests, which share one process.
 */
export function forgetSharedKeychains(): void {
  sharedKeychains.clear()
}

/** macOS's own LibreSSL, whose PKCS#12 files `security import` reads. */
const OPENSSL = '/usr/bin/openssl'

/** The keychain paths in `security list-keychains` output. */
export function parseKeychains(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => line.replace(/^"(.*)"$/, '$1'))
}

// One search-list change at a time in this process; each re-reads the list just before writing.
let queue: Promise<unknown> = Promise.resolve()
async function locked<T>(body: () => Promise<T>): Promise<T> {
  const next = queue.then(body, body)
  queue = next.catch(() => undefined)
  return await next
}

/**
 * Adds a keychain to the end of the user's search list. The list is read
 * immediately before it is written and written back with only this
 * keychain added, so another program's concurrent change survives; the
 * default keychain is never touched.
 */
export async function addToSearchList(
  keychain: string,
  run: Command = runCommand,
): Promise<void> {
  await locked(async () => {
    const current = parseKeychains(
      await limited(run, SECURITY, ['list-keychains', '-d', 'user']),
    )
    if (current.includes(keychain)) return
    await limited(run, SECURITY, [
      'list-keychains',
      '-d',
      'user',
      '-s',
      ...current,
      keychain,
    ])
  })
}

/** Removes only this keychain from the user's search list. */
export async function removeFromSearchList(
  keychain: string,
  run: Command = runCommand,
): Promise<void> {
  await locked(async () => {
    const current = parseKeychains(
      await limited(run, SECURITY, ['list-keychains', '-d', 'user']),
    )
    if (!current.includes(keychain)) return
    await limited(run, SECURITY, [
      'list-keychains',
      '-d',
      'user',
      '-s',
      ...current.filter((entry) => entry !== keychain),
    ])
  })
}

export interface StageKeychain {
  path: string
  password: string
}

/** Where a stage's keychain lives: its name ties it to the run for crash recovery. */
export function stageKeychainPath(dir: string, key: string): string {
  return path.join(
    dir,
    `mason-stage-${key.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 80)}.keychain-db`,
  )
}

/** A stage keychain's file name, as `stageKeychainPath` makes it. */
const STAGE_KEYCHAIN = /^mason-stage-[A-Za-z0-9-]*\.keychain-db$/

/**
 * The stage keychains this process made and has not removed: a stage's or a
 * WebDriverAgent build's, live until `removeStageKeychain`. The sweep leaves
 * these alone. One process holds a data directory (its lock), so a Mason
 * keychain under it that is not here belongs to no one.
 */
const live = new Set<string>()

/** A keychain path as written and with its directory's real path, so `/var` and `/private/var` agree. */
function spellings(keychain: string): string[] {
  const out = [path.resolve(keychain)]
  try {
    out.push(
      path.join(realpathSync(path.dirname(keychain)), path.basename(keychain)),
    )
  } catch {
    // The directory is gone; the path as written is all there is.
  }
  return out
}

const isLive = (keychain: string): boolean =>
  spellings(keychain).some((spelling) => live.has(spelling))

/** Whether `keychain` lies under `root` (as written or by its real path). */
function under(root: string, keychain: string): boolean {
  const roots = [path.resolve(root)]
  try {
    roots.push(realpathSync(root))
  } catch {
    // No such root: only the path as written.
  }
  return spellings(keychain).some((spelling) =>
    roots.some((dir) => spelling.startsWith(dir + path.sep)),
  )
}

/**
 * Takes off the user's search list every Mason stage keychain under `root`
 * (the node's data directory) that no stage or build of this process owns,
 * and deletes it: one left by a worker that stopped mid-build, by an older
 * Mason without recovery, or by a removal that failed. Left on the list, it
 * locks itself after six hours, and from then on every keychain search on
 * the Mac waits for a password prompt no one answers. Entries outside
 * `root`, and any not named like a stage keychain (the login keychain,
 * another program's), stay. Returns the keychains it removed.
 */
export async function sweepStageKeychains(
  root: string,
  run: Command = runCommand,
): Promise<string[]> {
  const orphans = await locked(async () => {
    const current = parseKeychains(
      await limited(run, SECURITY, ['list-keychains', '-d', 'user']),
    )
    const found = current.filter(
      (entry) =>
        STAGE_KEYCHAIN.test(path.basename(entry)) &&
        under(root, entry) &&
        !isLive(entry),
    )
    if (found.length > 0)
      await limited(run, SECURITY, [
        'list-keychains',
        '-d',
        'user',
        '-s',
        ...current.filter((entry) => !found.includes(entry)),
      ])
    return found
  })
  for (const keychain of orphans) {
    if (existsSync(keychain))
      await limited(run, SECURITY, ['delete-keychain', keychain]).catch(
        () => undefined,
      )
    rmSync(keychain, { force: true })
  }
  return orphans
}

/**
 * A temporary keychain for one stage: a random password, the signing
 * identity imported for `codesign` and the packaging tools with Apple's
 * intermediate and root authorities beside it, the partition list set so
 * nothing prompts, and the keychain appended to the search list so
 * `xcodebuild` finds the identity.
 *
 * Apple's authorities also go into `shared`, the account's default keychain
 * unless named (the login keychain, where Xcode installs them), until all
 * are in, once per worker process: codesign on
 * macOS 27 sees a new keychain's certificates only some of the time, and
 * without the issuer and root fails with "unable to build chain to
 * self-signed root" and errSecInternalComponent. They are certificates
 * alone and grant no trust; one already there stays as it is. The first
 * refusal (locked, read-only) or call past its time limit ends the attempt,
 * and a stage `SHARED_KEYCHAIN_RETRY_MS` later tries again.
 *
 * Every other call has its limit in `stageKeychainLimits` and fails past it
 * with a `KeychainWaitError`. A failure at any step, the first included,
 * removes the keychain again.
 */
export async function createStageKeychain(
  keychain: string,
  identity: { certificate: string; privateKey: string; sha1: string },
  run: Command = runCommand,
  shared?: string,
  now: () => number = Date.now,
): Promise<StageKeychain> {
  const password = randomBytes(24).toString('base64url')
  const env = {
    MASON_KEYCHAIN_PASSWORD: password,
    MASON_P12_PASSWORD: password,
  }
  for (const spelling of spellings(keychain)) live.add(spelling)
  try {
    await limited(
      run,
      SECURITY,
      ['create-keychain', '-p', password, keychain],
      { env, slow: true },
    )
    await limited(run, SECURITY, [
      'set-keychain-settings',
      '-lut',
      '21600',
      keychain,
    ])
    await limited(run, SECURITY, ['unlock-keychain', '-p', password, keychain])
    const pem = `${keychain}.identity.pem`
    const p12 = `${keychain}.identity.p12`
    try {
      writeFileSync(pem, identity.privateKey + '\n' + identity.certificate, {
        mode: 0o600,
      })
      await limited(
        run,
        OPENSSL,
        [
          'pkcs12',
          '-export',
          '-in',
          pem,
          '-out',
          p12,
          '-passout',
          'env:MASON_P12_PASSWORD',
        ],
        { env },
      )
      await limited(
        run,
        SECURITY,
        [
          'import',
          p12,
          '-k',
          keychain,
          '-f',
          'pkcs12',
          '-P',
          password,
          '-T',
          '/usr/bin/codesign',
          '-T',
          '/usr/bin/productsign',
          '-T',
          '/usr/bin/productbuild',
          '-T',
          '/usr/bin/security',
        ],
        { slow: true },
      )
    } finally {
      rmSync(pem, { force: true })
      rmSync(p12, { force: true })
    }
    // Apple's intermediates and roots, so the identity's chain builds from
    // this keychain alone and codesign accepts it.
    const authorities = appleAuthorities.map((entry) => {
      const file = `${keychain}.${entry.name}.pem`
      writeFileSync(file, entry.pem + '\n', { mode: 0o600 })
      return file
    })
    try {
      // One at a time: one the .p12 brought along is already in the keychain,
      // which `security` refuses as a whole otherwise.
      for (const file of authorities)
        await limited(run, SECURITY, [
          'add-certificates',
          '-k',
          keychain,
          file,
        ]).catch(
          (error: unknown) => {
            if (!/already in/.test((error as Error).message)) throw error
          },
        )
      const key = shared ?? 'default'
      const entry = sharedKeychains.get(key) ?? {}
      sharedKeychains.set(key, entry)
      if (
        entry.done !== true &&
        entry.running == null &&
        (entry.failedAt == null ||
          now() - entry.failedAt >= SHARED_KEYCHAIN_RETRY_MS)
      )
        entry.running = (async (): Promise<boolean> => {
          const account =
            shared ??
            parseKeychains(
              await run(SECURITY, ['default-keychain', '-d', 'user'], {
                timeoutMs: SHARED_KEYCHAIN_TIMEOUT_MS,
              }).catch(() => ''),
            )[0]
          if (account == null) return false
          // One already there is fine; the first refusal or call that does
          // not answer in time ends the attempt.
          for (const file of authorities) {
            const added = await run(
              SECURITY,
              ['add-certificates', '-k', account, file],
              { timeoutMs: SHARED_KEYCHAIN_TIMEOUT_MS },
            ).then(
              () => true,
              (error: unknown) => /already in/.test((error as Error).message),
            )
            if (!added) return false
          }
          return true
        })().then((done) => {
          if (done) entry.done = true
          else entry.failedAt = now()
          delete entry.running
        })
      // A stage starting while another adds them waits for it.
      await entry.running
    } finally {
      for (const file of authorities) rmSync(file, { force: true })
    }
    await limited(run, SECURITY, [
      'set-key-partition-list',
      '-S',
      'apple-tool:,apple:,codesign:',
      '-s',
      '-k',
      password,
      keychain,
    ])
    const identities = await limited(run, SECURITY, [
      'find-identity',
      '-p',
      'codesigning',
      keychain,
    ])
    if (!identities.toUpperCase().includes(identity.sha1.toUpperCase()))
      throw new Error(
        'The signing identity did not import into the stage keychain',
      )
    await addToSearchList(keychain, run)
    return { path: keychain, password }
  } catch (error) {
    await removeStageKeychain(keychain, run).catch(() => undefined)
    throw error
  }
}

/**
 * Takes the stage keychain off the search list and deletes it. From here on
 * no one owns it: when this fails, the next sweep removes it.
 */
export async function removeStageKeychain(
  keychain: string,
  run: Command = runCommand,
): Promise<void> {
  for (const spelling of spellings(keychain)) live.delete(spelling)
  await removeFromSearchList(keychain, run)
  if (existsSync(keychain))
    await limited(run, SECURITY, ['delete-keychain', keychain]).catch(
      () => undefined,
    )
  rmSync(keychain, { force: true })
}
