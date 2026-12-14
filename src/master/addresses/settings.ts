import { Forbidden } from '../roles.js'
import type { SettingsArea, SettingValue } from '../settings.js'

/** A pair's own label, as `PUT /api/v2/addresses/:name/labels` and `addressPairLabel` take it. */
export const PAIR_LABEL = /^[a-z0-9][a-z0-9:_-]{0,59}$/

/** One pool pair as the `addressPairs` area stores it. */
export interface StoredAddressPair {
  /** The full DNS name; unique in the pool. */
  name: string
  /** The reserved IP; unique in the pool. */
  ip: string
  /**
   * The DigitalOcean cloud account the domain is in, and the reserved IP
   * when the pair is one.
   */
  account: string
  /** The reserved IP's region, or a host pair's `local-<node>`. */
  region: string
  /**
   * A pair on a Proxmox VM host's public address: the host's fingerprint.
   * Absent for a DigitalOcean reserved IP.
   */
  host?: string
  /** The account's domain the A record is in, and the record's relative name and id. */
  domain: string
  label: string
  recordId: string
  addedAt: number
  /** The actor's label. */
  addedBy: string
  /**
   * The pair's own labels (`mason address label`), apart from the A
   * record's `label`; absent when it has none.
   */
  labels?: string[]
}

/** The `addressPairs` setting: the pool. */
export interface AddressPairsSetting {
  pairs: StoredAddressPair[]
}

/** The pool a stored value holds; none when nothing is stored. */
export function storedPairs(
  value: SettingValue | undefined,
): StoredAddressPair[] {
  return ((value as AddressPairsSetting | undefined)?.pairs ?? []).map(
    (pair) => ({ ...pair }),
  )
}

/**
 * The `addressPairs` settings area. Only `mason address` (the addresses
 * routes) changes the pool, so every write through the settings API is
 * refused; the area is read back and backed up like every other.
 */
export const addressPairsArea: SettingsArea = {
  permission: 'testMachines.manage',
  validate: (): never => {
    throw new Forbidden('Address pairs are changed with mason address')
  },
}
