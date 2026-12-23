import { createHmac } from 'node:crypto'
import type { Permission, Role } from '../shared/permissions.js'

/** The header masond names a caller in on the engine's front socket. */
export const PRINCIPAL_HEADER = 'x-mason-principal'

/** The header a client names itself in (`mason` sends its holder text); masond signs it into the principal. */
export const CLIENT_LABEL_HEADER = 'x-mason-client-label'

/** The header a client names its holder session in; masond signs it into the principal. */
export const HOLDER_HEADER = 'x-mason-holder'

const HOLDER_ID = /^hs_[0-9a-z]{26}$/

/** Whether `text` has the form of a holder session's id, as the engine checks it. */
export const isHolderId = (text: string): boolean => HOLDER_ID.test(text)

/** How long a signed header is good for. */
export const PRINCIPAL_LIFETIME_S = 60

/**
 * Who a request on the engine's front socket is for: the actor's label
 * (`account:<id>` or `key:<id>`), its role, its `testDevices.*`
 * permissions (in the shared list's order), the node the header is for,
 * and when it was issued and expires, in Unix seconds; and the client's
 * address as masond saw it (no port) and its label, which the engine puts
 * in its audit records; and the holder session the request was made under,
 * which scopes the leases it takes. The fields are in the order the
 * engine's verifier writes them.
 */
export interface Principal {
  sub: string
  role: Role
  perms: Permission[]
  node: string
  iat: number
  exp: number
  addr?: string
  label?: string
  hid?: string
}

/** Go's `unicode.IsSpace` past the control characters `clientLabel` already dropped. */
const SPACE = '[ \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]'
const EDGES = new RegExp(`^${SPACE}+|${SPACE}+$`, 'gu')

/**
 * A client's label as the engine's `daemon.LeaseLabel` cleans a lease
 * label: control characters (`\p{Cc}`) dropped, spaces trimmed, cut at 64
 * code points. Empty means none.
 */
export function clientLabel(text: string | undefined): string | undefined {
  if (text == null) return undefined
  const cleaned = text.replace(/\p{Cc}/gu, '').replace(EDGES, '')
  const label = Array.from(cleaned).slice(0, 64).join('')
  return label === '' ? undefined : label
}

/**
 * The `X-Mason-Principal` header for `principal`: `v1.<payload>.<mac>`, both
 * base64url without padding, the MAC an HMAC-SHA256 keyed by the engine's
 * 32-byte principal key over `mason-principal-v1\n` and the payload's
 * base64url text. `mason-engine serve` verifies it on its front socket.
 */
export function signPrincipal(key: Buffer, principal: Principal): string {
  const { sub, role, perms, node, iat, exp, addr, label, hid } = principal
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      role,
      perms,
      node,
      iat,
      exp,
      ...(addr == null || addr === '' ? {} : { addr }),
      ...(label == null || label === '' ? {} : { label }),
      ...(hid == null || hid === '' ? {} : { hid }),
    }),
  ).toString('base64url')
  const mac = createHmac('sha256', key)
    .update('mason-principal-v1\n')
    .update(payload)
    .digest('base64url')
  return `v1.${payload}.${mac}`
}
