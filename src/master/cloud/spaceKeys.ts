import {
  isTransient,
  ProviderError,
  type CloudProvider,
} from './digitalocean.js'
import {
  SpaceError,
  type SpaceClient,
  type SpaceCredentials,
} from './spaces.js'

/** A `SpaceClient` at one region's endpoint, signed for that region. */
export type SpaceAt = (region: string) => SpaceClient

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** How many times `transient` tries a request. */
const TRIES = 4
/** The longest `retryAfterMs` hint `transient` waits when it has no deadline. */
const MAX_HINT_MS = 60_000
/** A hint shorter than this (`Retry-After: 0`, a past date) is no wait: the backoff is. */
const MIN_HINT_MS = 1_000

/** What `transient` stops by and tells about each retry. */
export interface TransientOptions {
  /** A time on `now`'s clock: no retry starts whose wait would end past it. */
  deadline?: number
  now?: () => number
  /** Told before each retry's wait, with the failure and the wait. */
  retrying?: (error: unknown, waitMs: number) => void
}

/**
 * Whether a DigitalOcean or Spaces request failed for now only: no answer
 * (`fetch failed`, a request's own `AbortSignal.timeout`), a Spaces 429 or
 * 5xx, or a provider error `isTransient` counts (`rate`, `unavailable`).
 */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof TypeError && error.message === 'fetch failed')
    return true
  if ((error as { name?: unknown } | null)?.name === 'TimeoutError') return true
  if (error instanceof SpaceError)
    return error.status === 429 || error.status >= 500
  return isTransient(error)
}

/**
 * Runs a request that may fail for now only (`isTransientFailure`): it is
 * tried 4 times, 2, 4 and 8 s apart, and any other failure, or the 4th, is
 * thrown. A DigitalOcean `retryAfterMs` hint of a second or more is waited
 * instead of the backoff, at most 60 s without a deadline. With a
 * `deadline`, a retry whose wait would end past it is not started, and the
 * last failure is thrown.
 */
export async function transient<T>(
  request: () => Promise<T>,
  wait: (ms: number) => Promise<void> = sleep,
  options: TransientOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now
  for (let attempt = 1; ; attempt++) {
    try {
      return await request()
    } catch (error) {
      if (!isTransientFailure(error) || attempt >= TRIES) throw error
      const hinted =
        error instanceof ProviderError ? error.retryAfterMs : undefined
      const waitMs =
        hinted != null && hinted >= MIN_HINT_MS ? hinted : 1_000 * 2 ** attempt
      if (
        options.deadline == null
          ? waitMs > MAX_HINT_MS
          : now() + waitMs > options.deadline
      )
        throw error
      options.retrying?.(error, waitMs)
      await wait(waitMs)
    }
  }
}

/**
 * Runs a request with a key DigitalOcean just made, which refuses it for a
 * few seconds: a 403 is retried every five seconds, up to 12 tries, and a
 * refusal that lasts is the request's own. Any other error is thrown at once.
 */
export async function settled<T>(
  request: () => Promise<T>,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request()
    } catch (error) {
      if (
        !(error instanceof SpaceError && error.status === 403) ||
        attempt >= 12
      )
        throw error
      await wait(5_000)
    }
  }
}

/**
 * Runs `use` with a full-access Spaces key named `<keyName>-setup`, made for
 * it and deleted after it, whether `use` resolves or throws. A Spaces key is
 * account-wide, so `at(region)` gives a client on that one key for any of the
 * account's regions; a Space is reached only at its own region.
 *
 * A caller that later finds a leftover setup key by its name passes
 * `undeleted`: the delete is then tried three times, five seconds apart
 * (`wait`), a last failure is told to it, and the result or error of `use`
 * stands. Without it, a failure to delete the key is thrown.
 *
 * With `retry`, the setup key's create runs inside `transient` with those
 * options; without it, it is tried once.
 */
export async function withSetupKey<T>(
  provider: CloudProvider,
  keyName: string,
  client: (region: string, credentials: SpaceCredentials) => SpaceClient,
  use: (at: SpaceAt) => Promise<T>,
  undeleted?: (error: unknown) => void,
  wait: (ms: number) => Promise<void> = sleep,
  retry?: TransientOptions,
): Promise<T> {
  const make = async (): Promise<{ id: string; secret: string }> =>
    await provider.createSpacesKey!(`${keyName}-setup`, [
      { bucket: '', permission: 'fullaccess' },
    ])
  const setup =
    retry == null ? await make() : await transient(make, wait, retry)
  try {
    const credentials: SpaceCredentials = {
      accessKeyId: setup.id,
      secretAccessKey: setup.secret,
    }
    return await use((region) => client(region, credentials))
  } finally {
    // A full-access key is account-wide: a failed delete is tried again.
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.deleteSpacesKey!(setup.id)
        break
      } catch (error) {
        if (undeleted == null) throw error
        if (attempt >= 3) {
          undeleted(error)
          break
        }
        await wait(5_000)
      }
    }
  }
}
