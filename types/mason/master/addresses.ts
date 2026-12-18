// The pool of DNS/IP address pairs: docs/api.md section 21.

/**
 * Where a pool pair is: on nothing (`free`), held for a machine being made or
 * a claim in progress (`pending`), on a Mason test machine (`assigned`), on a
 * droplet outside Mason (`outside`), or unusable (`invalid`).
 */
export type AddressPairState =
  | 'free'
  | 'pending'
  | 'assigned'
  | 'outside'
  | 'invalid'

/** The Proxmox VM host whose public address a pair is: its fingerprint and its node's current name. */
export interface AddressPairHost {
  fingerprint: string
  name: string
}

/** One pool pair, as the listing answers it. */
export interface AddressPair {
  /** The full DNS name. */
  name: string
  ip: string
  /**
   * The DigitalOcean cloud account whose domain holds the A record, and
   * the reserved IP's when the pair is one.
   */
  account: string
  region: string
  /** A pair on a VM host's public address: the host; absent for a reserved IP. */
  host?: AddressPairHost
  state: AddressPairState
  /** The test machine holding it (`pending` and `assigned`). */
  machine?: string
  /**
   * A host pair whose address a pool machine's lease holds (`assigned`):
   * that machine, as `<pool> · <id>`. Never with `machine`.
   */
  poolMachine?: string
  /** When it was assigned to that machine. */
  assignedAt?: number
  /** Why it is `invalid`. */
  reason?: string
  /** Its labels (`mason address label`); absent when it has none. */
  labels?: string[]
}
