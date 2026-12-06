import { installAppHost } from './testDevicesSettings.js'

/** Where this cluster's own Mason hosts are read from. */
export interface MasonHostsInput {
  /** The `master` area's `origin`. */
  masterOrigin?: string | undefined
  /**
   * The names nodes can reach the master at: its web listener's
   * `--listen` address, else its host name and interface addresses
   * (`reachableHosts`).
   */
  ownHosts?: readonly string[]
  /** The `host` column of every registered node whose role is `host`. */
  hostNodes?: readonly string[]
  /** Every cloud host's DNS name and address. */
  cloudHosts?: ReadonlyArray<{
    dns?: string | null | undefined
    address?: string | null | undefined
  }>
  /** The `host` area's `origin` and `workerOrigin`. */
  hostOrigins?: { origin?: unknown; workerOrigin?: unknown }
}

/** An origin's host name, or undefined for none or one that is not a URL. */
const hostOf = (origin: unknown): string | undefined => {
  if (typeof origin !== 'string' || origin === '') return undefined
  try {
    return new URL(origin).hostname
  } catch {
    return undefined
  }
}

/**
 * The hosts every node lets a url `installApp` download from whatever the
 * `testDevices` setting lists: this cluster's own Mason hosts. Sorted,
 * lowercased and without duplicates, each read as `installAppHost` reads a
 * setting's host; one that it refuses is left out.
 */
export function masonHosts(input: MasonHostsInput): string[] {
  const raw: unknown[] = [
    hostOf(input.masterOrigin),
    ...(input.ownHosts ?? []),
    ...(input.hostNodes ?? []),
    ...(input.cloudHosts ?? []).flatMap((row) => [row.dns, row.address]),
    hostOf(input.hostOrigins?.origin),
    hostOf(input.hostOrigins?.workerOrigin),
  ]
  const out = new Set<string>()
  raw.forEach((value, i) => {
    if (value == null || value === '') return
    try {
      out.add(installAppHost(value, i))
    } catch {
      // Not a host name: nothing a node could be told to allow.
    }
  })
  return [...out].sort()
}
