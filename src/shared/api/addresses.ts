import {
  asArray,
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/**
 * `GET /api/v2/addresses[?available=1][&label=<l>]`, master only
 * (`testMachines.lease`): the pool of DNS/IP address pairs and where each
 * one is; `label` keeps the pairs carrying it. `POST` imports
 * pairs and `DELETE /api/v2/addresses/:name` removes one
 * (`testMachines.manage`).
 */
export const ADDRESSES_PATH = '/api/v2/addresses'
/** `GET /api/v2/addresses/candidates[?account=<id>]` (`testMachines.manage`). */
export const ADDRESS_CANDIDATES_PATH = '/api/v2/addresses/candidates'
/** `DELETE /api/v2/addresses/:name`. */
export const addressPath = (name: string): string =>
  `${ADDRESSES_PATH}/${encodeURIComponent(name)}`

/**
 * `PUT /api/v2/addresses/:name/labels` `{labels}` (`testMachines.manage`)
 * replaces a pair's labels; `[]` clears them. Answers the pair.
 */
export const addressLabelsPath = (name: string): string =>
  `${addressPath(name)}/labels`

/** `PUT /api/v2/addresses/:name/labels`: up to 10, each `^[a-z0-9][a-z0-9:_-]{0,59}$`. */
export interface AddressLabelsRequest {
  labels: string[]
}

/**
 * `POST /api/v2/test-machines/:id/address` claims a pair for a machine
 * (`{name?}`), and `DELETE` releases it (`testMachines.lease`, the
 * machine's owner or a `testMachines.manage` holder).
 */
export const machineAddressPath = (id: string): string =>
  `/api/v2/test-machines/${encodeURIComponent(id)}/address`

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

/** What the listing (and an import) answers. */
export interface AddressPairs {
  pairs: AddressPair[]
}

/**
 * Who holds a candidate's address now: nobody, a Mason machine (its
 * droplet, or a host address's open lease), or something outside Mason (a
 * droplet, or a VM holding a host address with no lease).
 */
export type AddressHeld = 'free' | 'mason' | 'outside'

/**
 * An A record of one of the account's domains whose address is one of its
 * reserved IPs, or one of a VM host's public addresses.
 */
export interface AddressCandidate {
  name: string
  ip: string
  region: string
  domain: string
  /** The name is in the pool. */
  inPool: boolean
  held: AddressHeld
  /** The VM host whose public address it is; absent for a reserved IP. */
  host?: AddressPairHost
}

/** What `GET /api/v2/addresses/candidates` answers. */
export interface AddressCandidates {
  account: string
  candidates: AddressCandidate[]
  /** Names on a reserved IP that cannot join the pool, and why. */
  skipped: Array<{ name: string; reason: string }>
}

/** `POST /api/v2/addresses`: the names to import, all or none. */
export interface AddressImportRequest {
  /** The DigitalOcean account; may be left out when there is only one. */
  account?: string
  names: string[]
}

/** What `DELETE /api/v2/addresses/:name` answers. */
export interface AddressRemoved {
  removed: string
}

export const asAddressPairState = asValue(
  'free',
  'pending',
  'assigned',
  'outside',
  'invalid',
)

export const asAddressPairHost = asObject<AddressPairHost>({
  fingerprint: asString,
  name: asString,
})

export const asAddressPair = asObject<AddressPair>({
  name: asString,
  ip: asString,
  account: asString,
  region: asString,
  host: asOptional(asAddressPairHost),
  state: asAddressPairState,
  machine: asOptional(asString),
  poolMachine: asOptional(asString),
  assignedAt: asOptional(asNumber),
  reason: asOptional(asString),
  labels: asOptional(asArray(asString)),
})

export const asAddressPairs = asObject<AddressPairs>({
  pairs: asArray(asAddressPair),
})

export const asAddressCandidates = asObject<AddressCandidates>({
  account: asString,
  candidates: asArray(
    asObject({
      name: asString,
      ip: asString,
      region: asString,
      domain: asString,
      inPool: asBoolean,
      held: asValue('free', 'mason', 'outside'),
      host: asOptional(asAddressPairHost),
    }),
  ),
  skipped: asArray(asObject({ name: asString, reason: asString })),
})

export const asAddressRemoved = asObject<AddressRemoved>({ removed: asString })

/** `POST /api/v2/test-machines/:id/address`: the pair to claim; the first free one in the machine's region when left out. */
export interface AddressClaimRequest {
  name?: string
}

/** What a claim answers: the pair now on the machine. */
export interface AddressClaim {
  name: string
  ip: string
  region: string
  machine: string
  assignedAt: number
}

/** What a release answers. */
export interface AddressReleased {
  released: string
}

export const asAddressClaim = asObject<AddressClaim>({
  name: asString,
  ip: asString,
  region: asString,
  machine: asString,
  assignedAt: asNumber,
})

export const asAddressReleased = asObject<AddressReleased>({
  released: asString,
})

/**
 * `GET /api/v2/addresses/spend[?month=YYYY-MM]` (`testMachines.lease`): what
 * the pool's reserved IPs cost in a month, UTC (this month by default). A
 * reserved IP on no droplet is billed by the hour up to $5 a month; one on
 * any droplet, or one that no longer exists, costs nothing. The pool is not
 * counted against `cloud.monthlyBudget`.
 */
export const ADDRESS_SPEND_PATH = '/api/v2/addresses/spend'

/** One pool pair's month: its hours by where it was, and what its unassigned hours cost. */
export interface AddressPairSpend {
  name: string
  ip: string
  account: string
  /** Hours on no droplet: the billed ones. */
  unassignedHours: number
  /** Hours on a Mason test machine. */
  assignedHours: number
  /** Hours on a droplet outside Mason. */
  outsideHours: number
  /** Hours while DigitalOcean no longer had the reserved IP. */
  goneHours: number
  dollars: number
}

/** What `GET /api/v2/addresses/spend` answers. */
export interface AddressSpend {
  month: string
  pairs: AddressPairSpend[]
  total: number
}

export const asAddressSpend = asObject<AddressSpend>({
  month: asString,
  pairs: asArray(
    asObject({
      name: asString,
      ip: asString,
      account: asString,
      unassignedHours: asNumber,
      assignedHours: asNumber,
      outsideHours: asNumber,
      goneHours: asNumber,
      dollars: asNumber,
    }),
  ),
  total: asNumber,
})
