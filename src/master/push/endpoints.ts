import { lookup as systemLookup, type LookupAddress } from 'node:dns'
import { BlockList, isIPv4, isIPv6, type LookupFunction } from 'node:net'
import { Agent, buildConnector, request } from 'undici'
import type { EngineClock } from '../../node/engine.js'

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
  /** The certificate, PEM, that those services' own chains to. */
  ca?: string
  /** Every address of a name; the system's resolver when there is none. */
  resolve?: Resolve
  /** The clock and timers of the queue. */
  clock?: EngineClock
  timeouts?: Partial<PushTimeouts>
}

export type Resolve = (hostname: string) => Promise<LookupAddress[]>

/** How long a push service has, in milliseconds. */
export interface PushTimeouts {
  /**
   * To connect, its name's lookup and TLS included: room for three addresses
   * that do not answer (`CONNECT_ATTEMPT_MS` each) before one that does.
   */
  connect: number
  /** To answer, the connection included. */
  answer: number
  /** To finish a request under way when the master stops. */
  stop: number
}
export const PUSH_TIMEOUTS: PushTimeouts = {
  connect: 12_000,
  answer: 17_000,
  stop: 3_000,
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

const subnets = (
  family: 'ipv4' | 'ipv6',
  ranges: ReadonlyArray<[string, number]>,
): BlockList => {
  const list = new BlockList()
  for (const [net, prefix] of ranges) list.addSubnet(net, prefix, family)
  return list
}
/**
 * IPv4's ranges that are not the public internet's: IANA's special-purpose
 * registry (https://www.iana.org/assignments/iana-ipv4-special-registry),
 * whole, and multicast.
 */
const SPECIAL_IPV4 = subnets('ipv4', [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])
/** IPv6's only public addresses, which leaves out loopback, private, link-local, mapped and translated ones. */
const GLOBAL_IPV6 = subnets('ipv6', [['2000::', 3]])
/** The special ranges inside those, from the registry's IPv6 twin. */
const SPECIAL_IPV6 = subnets('ipv6', [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3fff::', 20],
])

/** Whether an address is one of the public internet's. */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !SPECIAL_IPV4.check(address, 'ipv4')
  return (
    isIPv6(address) &&
    // A zone (`%en0`) names a link of this computer.
    !address.includes('%') &&
    GLOBAL_IPV6.check(address, 'ipv6') &&
    !SPECIAL_IPV6.check(address, 'ipv6')
  )
}

/** A push service's name that leads somewhere other than the public internet. */
export class AddressRefused extends Error {}
/** The push service was never reached: it has seen nothing of the message. */
export class NotConnected extends Error {}
/** The message may have reached the push service, which gave no answer. */
export class NoAnswer extends Error {}

const systemResolve: Resolve = async (hostname) =>
  await new Promise((resolve, reject) =>
    systemLookup(hostname, { all: true }, (error, addresses) =>
      error == null ? resolve(addresses) : reject(error),
    ),
  )

/**
 * A socket's name lookup that refuses a name when any of its addresses is
 * not public, and hands the socket the very addresses it checked: nothing
 * looks the name up again, so an answer that changes gains nothing.
 */
export function publicLookup(resolve: Resolve = systemResolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const first = addresses[0]
        if (
          first == null ||
          !addresses.every(({ address }) => isPublicAddress(address))
        )
          callback(
            new AddressRefused(`${hostname} has an address that is not public`),
            '',
          )
        else if (options.all === true) callback(null, addresses)
        else callback(null, first.address, first.family)
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    )
  }
}

/** The most of an answer's body that is read; nothing looks at it. */
const ANSWER_MAX = 1024

/**
 * Posts one message to a browser's address, which is checked again here,
 * and answers the push service's status. No redirect is followed. Each
 * message has a connection of its own, so whether the push service can have
 * seen it is known: `NotConnected` or `NoAnswer`. No error holds the
 * address.
 */
export async function postMessage(
  endpoint: string,
  message: { headers: Record<string, string>; body: Buffer },
  options: PushOptions = {},
  signal?: AbortSignal,
): Promise<{ status: number; retryAfter?: string }> {
  asEndpoint(endpoint, options)
  const { connect, answer } = { ...PUSH_TIMEOUTS, ...options.timeouts }
  const connector = buildConnector({
    timeout: connect,
    allowH2: false,
    lookup: publicLookup(options.resolve),
    ...(options.ca == null ? {} : { ca: options.ca }),
  })
  let connected = false
  const agent = new Agent({
    connect: (to, callback): void =>
      connector(to, (...result) => {
        if (result[0] == null) connected = true
        callback(...result)
      }),
  })
  const limit = AbortSignal.any([
    AbortSignal.timeout(answer),
    ...(signal == null ? [] : [signal]),
  ])
  // undici's own handling of a signal waits for a connection being made.
  limit.addEventListener('abort', () => void agent.destroy(limit.reason), {
    once: true,
  })
  try {
    limit.throwIfAborted()
    const { statusCode, headers, body } = await request(endpoint, {
      method: 'POST',
      ...message,
      dispatcher: agent,
      signal: limit,
    })
    // The answer is known: a body that is long, slow or cut short changes nothing.
    await body.dump({ limit: ANSWER_MAX, signal: limit }).catch(() => undefined)
    const after = headers['retry-after']
    return {
      status: statusCode,
      ...(typeof after === 'string' ? { retryAfter: after } : {}),
    }
  } catch (error) {
    if (error instanceof AddressRefused) throw error
    const { code, name } = error as { code?: unknown; name: string }
    throw new (connected ? NoAnswer : NotConnected)(
      typeof code === 'string' ? code : name,
    )
  } finally {
    await agent.destroy()
  }
}
