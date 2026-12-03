import type { Router } from 'express'
import type { PrincipalNames } from '../shared/api/testDevices.js'
import { accountName, principalsRoute } from '../master/principals.js'
import { hostAuthenticate } from './reads.js'
import type { HostRuntime } from './runtime.js'

/**
 * The host's names for lease holders, from its cache: an account by its
 * name; a key as `key <id>` (the cache keeps no key names); anything else
 * as it is.
 */
export function hostPrincipalNames(
  host: HostRuntime,
  subs: string[],
): PrincipalNames {
  const out: PrincipalNames = {}
  for (const sub of subs) {
    const account = /^account:(\d+)$/.exec(sub)
    const key = /^key:(.+)$/.exec(sub)
    out[sub] =
      account != null
        ? (accountName(host.cache.db, Number(account[1])) ?? sub)
        : key != null
          ? `key ${key[1]}`
          : sub
  }
  return out
}

/** The host's `GET /api/v2/principals`, before `forwardRoutes`. */
export function hostPrincipalsApi(host: HostRuntime): Router {
  return principalsRoute(hostAuthenticate(host), (subs) =>
    hostPrincipalNames(host, subs),
  )
}
