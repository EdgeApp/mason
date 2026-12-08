import type { CloudProvider } from './digitalocean.js'
import {
  SpaceError,
  type SpaceClient,
  type SpaceCredentials,
} from './spaces.js'

/** A `SpaceClient` at one region's endpoint, signed for that region. */
export type SpaceAt = (region: string) => SpaceClient

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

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
 */
export async function withSetupKey<T>(
  provider: CloudProvider,
  keyName: string,
  client: (region: string, credentials: SpaceCredentials) => SpaceClient,
  use: (at: SpaceAt) => Promise<T>,
  undeleted?: (error: unknown) => void,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  const setup = await provider.createSpacesKey!(`${keyName}-setup`, [
    { bucket: '', permission: 'fullaccess' },
  ])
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
