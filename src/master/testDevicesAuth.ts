import type { MethodTable } from '../link/link.js'
import type { MasterKeys } from './keys.js'
import type { Actor } from './roles.js'

/** The link method a worker checks a caller's API key with. */
export const TEST_DEVICES_AUTHENTICATE = 'testDevices.authenticate'

/** What the master answers about a key: who it acts as. */
export interface TestDevicesKeyActor {
  role: Actor['role']
  keyId: string
  label: string
  creator?: number
}

/** The master's answer to `testDevices.authenticate`. */
export type TestDevicesAuthAnswer =
  | { actor: TestDevicesKeyActor }
  | { error: string; status: 401 | 403 }

/**
 * The key, and the actor it acts as, for a token a worker was sent on its
 * own listener; or why there is none: 401 for a malformed, unknown,
 * revoked or expired key, 403 for a key whose creator may no longer act.
 */
export function authenticateTestDevicesKey(
  keys: MasterKeys,
  params: unknown,
): TestDevicesAuthAnswer {
  const token = (params as { token?: unknown } | null)?.token
  const key = typeof token === 'string' ? keys.authenticate(token) : undefined
  if (key == null) return { error: 'An API key is required', status: 401 }
  let actor: Actor
  try {
    actor = keys.actor(key)
  } catch (error) {
    return { error: (error as Error).message, status: 403 }
  }
  return {
    actor: {
      role: actor.role,
      keyId: key.id,
      label: actor.label,
      ...(actor.creator == null ? {} : { creator: actor.creator }),
    },
  }
}

/**
 * `testDevices.authenticate`, which the master accepts from its workers
 * only: until P4 replicates the key table, a worker checks every API key
 * sent to its `/api/v2/test-devices` with the master.
 */
export function testDevicesAuthMethods(keys: MasterKeys): MethodTable {
  return {
    requests: {
      [TEST_DEVICES_AUTHENTICATE]: (params): TestDevicesAuthAnswer =>
        authenticateTestDevicesKey(keys, params),
    },
  }
}
