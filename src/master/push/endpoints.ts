/**
 * The browsers' own push services, the only places the master sends to. A
 * name that starts with `*.` is every name under the rest, and not the rest
 * itself. A new service is one line here, and one in `docs/api.md`.
 */
export const PUSH_SERVICES: readonly string[] = [
  // Chrome, and the Chromium browsers that use Google's.
  'fcm.googleapis.com',
  // Firefox.
  'updates.push.services.mozilla.com',
  // Safari.
  '*.push.apple.com',
  // Edge.
  '*.notify.windows.com',
]

/** The longest address taken. */
export const ENDPOINT_MAX = 2048

/** For tests alone: no setting, flag or environment variable reaches it. */
export interface PushOptions {
  /** Origins taken besides the browsers' own services, as `https://127.0.0.1:4433`. */
  services?: readonly string[]
}

const known = (host: string): boolean =>
  PUSH_SERVICES.some((service) =>
    service.startsWith('*.')
      ? host.endsWith(service.slice(1)) &&
        /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)
      : host === service,
  )

/**
 * Checks an address a browser gave: `https`, at one of the browsers' push
 * services, on its usual port, with no user, password or fragment. No error
 * repeats the address, which is itself the right to send; an unknown
 * service's names its host.
 */
export function asEndpoint(value: unknown, options: PushOptions = {}): string {
  if (typeof value !== 'string' || value.length > ENDPOINT_MAX)
    throw new Error(
      `A push address is text of at most ${ENDPOINT_MAX} characters`,
    )
  const invalid = 'A push address is a plain https:// address'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(invalid)
  }
  // The address must begin with its own origin as parsed, which leaves no
  // room for a user, a written port 443, or a host spelled another way.
  if (
    url.protocol !== 'https:' ||
    !value.startsWith(`${url.origin}/`) ||
    /[\s\\#]/.test(value)
  )
    throw new Error(invalid)
  if (options.services?.includes(url.origin) === true) return value
  if (!known(url.hostname))
    throw new Error(
      `Mason does not know this browser's push service (${url.hostname.slice(0, 253)})`,
    )
  if (url.port !== '') throw new Error('A push address names no port')
  return value
}
