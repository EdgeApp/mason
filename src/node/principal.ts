import { createHmac } from 'node:crypto'
import type { Permission, Role } from '../shared/permissions.js'

/** The header masond names a caller in on the engine's front socket. */
export const PRINCIPAL_HEADER = 'x-mason-principal'

/** How long a signed header is good for. */
export const PRINCIPAL_LIFETIME_S = 60

/**
 * Who a request on the engine's front socket is for: the actor's label
 * (`account:<id>` or `key:<id>`), its role, its `testDevices.*`
 * permissions (in the shared list's order), the node the header is for,
 * and when it was issued and expires, in Unix seconds. The fields are in
 * the order the engine's verifier writes them.
 */
export interface Principal {
  sub: string
  role: Role
  perms: Permission[]
  node: string
  iat: number
  exp: number
}

/**
 * The `X-Mason-Principal` header for `principal`: `v1.<payload>.<mac>`, both
 * base64url without padding, the MAC an HMAC-SHA256 keyed by the engine's
 * 32-byte principal key over `mason-principal-v1\n` and the payload's
 * base64url text. `mason-engine serve` verifies it on its front socket.
 */
export function signPrincipal(key: Buffer, principal: Principal): string {
  const { sub, role, perms, node, iat, exp } = principal
  const payload = Buffer.from(
    JSON.stringify({ sub, role, perms, node, iat, exp }),
  ).toString('base64url')
  const mac = createHmac('sha256', key)
    .update('mason-principal-v1\n')
    .update(payload)
    .digest('base64url')
  return `v1.${payload}.${mac}`
}
