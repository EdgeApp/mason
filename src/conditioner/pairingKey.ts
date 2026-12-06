/**
 * The UDM conditioner's pairing key, `masonudm1:<certHash>.<secret>`, which
 * `mason-udm-conditioner pairing-key` prints on the gateway.
 */

export const CONDITIONER_KEY_PREFIX = 'masonudm1:'

const KEY = /^masonudm1:([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/

export interface ConditionerPairingKey {
  /** base64url SHA-256 of the conditioner's DER certificate: the TLS pin. */
  certHash: string
  /** 32 random bytes, base64url: proves the master holds the printed key. */
  secret: string
}

/** Whether `key` is meant as a conditioner key, whether or not it is valid. */
export function isConditionerKey(key: unknown): boolean {
  return (
    typeof key === 'string' && key.trim().startsWith(CONDITIONER_KEY_PREFIX)
  )
}

export function parseConditionerKey(key: unknown): ConditionerPairingKey {
  const match = typeof key === 'string' ? KEY.exec(key.trim()) : null
  if (match == null)
    throw new Error(
      'Expected a UDM conditioner pairing key like masonudm1:<certHash>.<secret>, ' +
        'each part 43 base64url characters, as mason-udm-conditioner pairing-key prints it',
    )
  return { certHash: match[1]!, secret: match[2]! }
}
