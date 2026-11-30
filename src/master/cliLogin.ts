import { randomBytes } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import express, { Router, type Request, type Response } from 'express'
import {
  CLI_CLIENT_MAX,
  CLI_LOGIN_EXPIRED,
  cliLoginRoleRefusal,
  CLI_LOGIN_INTERVAL,
  CLI_LOGIN_PAGE,
  CLI_LOGIN_PATH,
  CLI_LOGIN_SECONDS,
  CLI_LOGIN_TOKEN_PATH,
  type CliLoginApproved,
  type CliLoginDenied,
  type CliLoginInfo,
  type CliLoginKey,
  type CliLoginPollError,
  type CliLoginStart,
  type CliLoginToken,
} from '../shared/api/index.js'
import {
  actorOf,
  apiErrors,
  authenticate,
  json,
  NotFound,
  Unauthorized,
} from './api.js'
import { clientAddress, FORWARDED_FOR } from './forward.js'
import { can } from './permissions.js'
import { Forbidden, type Actor } from './roles.js'
import type { Master } from './runtime.js'

/** `userCode`'s alphabet: no 0/O or 1/I to misread. 32 characters, so a byte's low five bits pick one. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
/** Starts one address (an IPv6 address's /64) may make in a minute. */
const STARTS_PER_MINUTE = 10
/**
 * Sign-ins kept at once, across every address; past it a start drops the
 * oldest denied one, else the oldest pending one (never an approved one
 * while another remains), rather than refuse every `mason login` until the
 * flood's ten minutes are up.
 */
const MAX_PENDING = 1000
/**
 * How long a finished sign-in waits for the CLI's next poll past its ten
 * minutes: one approved at 9:58 still hands over its key, already made.
 */
const FINISHED_GRACE_MS = 6 * CLI_LOGIN_INTERVAL * 1000

/**
 * The key an address's starts are counted under: an IPv6 address's /64,
 * which one machine usually holds whole, else the address.
 */
export function limitKey(address: string): string {
  if (isIPv4(address) || !isIPv6(address)) return address
  const [head = '', tail = ''] = address.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === '' ? [] : tail.split(':')
  const groups = address.includes('::')
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

/** A started sign-in, kept in memory: a master restart ends it. */
interface Login {
  deviceCode: string
  userCode: string
  client: string
  address: string
  createdAt: number
  expiresAt: number
  state: 'pending' | 'approved' | 'denied'
  /** When the CLI last polled, for `slow_down`. */
  polled?: number
  /** The approval's key, handed to the CLI once. */
  token?: CliLoginToken
}

/** Too many starts from one address in the last minute. */
export class TooManyLogins extends Error {
  constructor() {
    super(
      'Too many sign-ins from this address; wait a minute and run mason login again',
    )
  }
}

/** A start through a host when neither the host's nor the master's origin is set. */
export const HOST_ORIGIN_UNSET =
  "This host's public address is not set, so there is no page to approve the sign-in on. An administrator sets it in the master's host settings (mason settings set host --file <json>, with its origin); then run mason login again."

/** A key on a person's route: as Install apps answers one, 401. */
class SignInNeeded extends Unauthorized {
  constructor() {
    super()
    this.message = 'Sign in to approve a mason login; an API key cannot'
  }
}

/** What a poll answers: the key, or the device-code flow's refusal. */
export type CliLoginPoll =
  | { token: CliLoginToken }
  | { error: CliLoginPollError }

/** A user code: `XXXX-XXXX` from {@link ALPHABET}. */
function userCode(): string {
  const bytes = randomBytes(8)
  const letters = [...bytes].map((byte) => ALPHABET[byte & 31]!).join('')
  return `${letters.slice(0, 4)}-${letters.slice(4)}`
}

/**
 * The `mason login` sign-ins waiting for a person: by the CLI's device
 * code and by the code the person sees. Runtime state, not configuration:
 * nothing is stored or backed up.
 */
export class CliLogins {
  private readonly byDevice = new Map<string, Login>()
  private readonly byUser = new Map<string, Login>()
  /** Each address's starts in the last minute. */
  private readonly starts = new Map<string, number[]>()

  constructor(private readonly now: () => number) {}

  /** Forgets expired sign-ins and starts older than a minute. */
  private sweep(time: number): void {
    for (const [code, login] of this.byDevice)
      if (login.expiresAt <= time) {
        this.byDevice.delete(code)
        this.byUser.delete(login.userCode)
      }
    for (const [address, times] of this.starts) {
      const recent = times.filter((at) => at > time - 60_000)
      if (recent.length === 0) this.starts.delete(address)
      else this.starts.set(address, recent)
    }
  }

  /**
   * Drops a sign-in to make room: the oldest denied one, else the oldest
   * pending one. An approved one holds a key already made, not yet handed
   * to its CLI, so it goes only when every kept sign-in is approved.
   */
  private evict(): void {
    const oldest: Partial<Record<Login['state'], Login>> = {}
    for (const login of this.byDevice.values()) oldest[login.state] ??= login
    const login = oldest.denied ?? oldest.pending ?? oldest.approved
    if (login != null) this.forget(login)
  }

  /** Starts a sign-in for `client` from `address`: at most ten a minute from one address. */
  start(client: unknown, address: string): Login {
    if (
      typeof client !== 'string' ||
      client.length < 1 ||
      client.length > CLI_CLIENT_MAX ||
      /[\u0000-\u001f\u007f]/.test(client)
    )
      throw new Error(
        `The client label is 1 to ${CLI_CLIENT_MAX} characters, with no control characters`,
      )
    const time = this.now()
    this.sweep(time)
    const key = limitKey(address)
    const recent = this.starts.get(key) ?? []
    if (recent.length >= STARTS_PER_MINUTE) throw new TooManyLogins()
    this.starts.set(key, [...recent, time])
    while (this.byDevice.size >= MAX_PENDING) this.evict()
    let code = userCode()
    while (this.byUser.has(code)) code = userCode()
    const login: Login = {
      deviceCode: randomBytes(32).toString('base64url'),
      userCode: code,
      client,
      address,
      createdAt: time,
      expiresAt: time + CLI_LOGIN_SECONDS * 1000,
      state: 'pending',
    }
    this.byDevice.set(login.deviceCode, login)
    this.byUser.set(login.userCode, login)
    return login
  }

  /** The CLI's poll: pending, too fast, denied, expired or used, or the key once. */
  poll(deviceCode: unknown): CliLoginPoll {
    const time = this.now()
    this.sweep(time)
    const login =
      typeof deviceCode === 'string' ? this.byDevice.get(deviceCode) : undefined
    if (login == null) return { error: 'expired_token' }
    const last = login.polled
    login.polled = time
    if (last != null && time - last < CLI_LOGIN_INTERVAL * 1000)
      return { error: 'slow_down' }
    if (login.state === 'denied') return { error: 'access_denied' }
    if (login.state === 'pending') return { error: 'authorization_pending' }
    // Handed over once: the next poll finds nothing.
    this.forget(login)
    return { token: login.token! }
  }

  /** A sign-in still waiting for its approval, by the code the person sees. */
  pending(code: string): Login | undefined {
    this.sweep(this.now())
    const login = this.byUser.get(code.toUpperCase())
    return login?.state === 'pending' ? login : undefined
  }

  approved(login: Login, token: CliLoginToken): void {
    login.state = 'approved'
    login.token = token
    this.graced(login)
  }

  denied(login: Login): void {
    login.state = 'denied'
    this.graced(login)
  }

  /** Keeps a finished sign-in for the CLI's next poll, even past its ten minutes. */
  private graced(login: Login): void {
    login.expiresAt = Math.max(login.expiresAt, this.now() + FINISHED_GRACE_MS)
  }

  private forget(login: Login): void {
    this.byDevice.delete(login.deviceCode)
    this.byUser.delete(login.userCode)
  }
}

/**
 * `mason login`'s device-code sign-in (docs/api.md, "CLI sign-in"): the CLI
 * starts it and polls with no caller; a person signed in on the master or
 * a host reads it, and approves it, which makes a personal key with their
 * role, or denies it. Mounted ahead of `masterApi`, whose `/api/v2` gate
 * would ask the CLI for a key.
 */
export function cliLoginRoutes(
  master: Master,
  options: { now?: () => number } = {},
): Router {
  const logins = new CliLogins(options.now ?? master.database.now)
  const router = Router()
  const body = express.json({ limit: '4kb' })
  /**
   * Where the CLI is: the client the host saw for a request it forwarded
   * (its header is believed only on the API socket), else this request's.
   */
  const address = (req: Request): string =>
    master.forwarder.forwarded(req)
      ? req.get(FORWARDED_FOR) || 'via host'
      : clientAddress(req)
  /** A setting area's `origin`, when it names one. */
  const origin = (area: string): string | undefined => {
    const value = (master.settings.value(area) as { origin?: unknown } | null)
      ?.origin
    return typeof value === 'string' && value !== ''
      ? value.replace(/\/+$/, '')
      : undefined
  }
  /**
   * Where the person approves: the host's origin through the host, else the
   * master's, else this request's own. A request the host forwarded has no
   * origin of its own (its Host is the API socket's), so with neither
   * setting there is none: undefined.
   */
  const verificationUri = (req: Request): string | undefined => {
    const base =
      (master.forwarder.forwarded(req) ? origin('host') : undefined) ??
      origin('master') ??
      (master.forwarder.forwarded(req)
        ? undefined
        : `${req.protocol}://${req.get('host') ?? 'localhost'}`)
    return base == null ? undefined : `${base}${CLI_LOGIN_PAGE}`
  }
  /** The person behind a session, the master's or a host's; never an API key. */
  const person = (res: Response): Actor => {
    const actor = actorOf(res)
    if (actor.accountId == null) throw new SignInNeeded()
    return actor
  }
  const find = (req: Request): Login => {
    const login = logins.pending(String(req.params.code))
    if (login == null) throw new NotFound(CLI_LOGIN_EXPIRED)
    return login
  }
  const keyOf = (key: CliLoginKey): CliLoginKey => ({
    id: key.id,
    name: key.name,
    role: key.role,
  })

  router.post(CLI_LOGIN_PATH, body, (req, res, next) => {
    try {
      const uri = verificationUri(req)
      if (uri == null) {
        res.status(409).json({ error: HOST_ORIGIN_UNSET })
        return
      }
      const login = logins.start(
        (req.body as { client?: unknown } | null)?.client,
        address(req),
      )
      const answer: CliLoginStart = {
        deviceCode: login.deviceCode,
        userCode: login.userCode,
        verificationUri: uri,
        verificationUriComplete: `${uri}?code=${login.userCode}`,
        expiresIn: CLI_LOGIN_SECONDS,
        interval: CLI_LOGIN_INTERVAL,
      }
      res.json(answer)
    } catch (error) {
      if (error instanceof TooManyLogins) {
        res.status(429).json({ error: error.message })
        return
      }
      next(error)
    }
  })
  router.post(CLI_LOGIN_TOKEN_PATH, body, (req, res) => {
    const answer = logins.poll(
      (req.body as { deviceCode?: unknown } | null)?.deviceCode,
    )
    if ('error' in answer) res.status(400).json(answer)
    else res.json(answer.token)
  })
  const signedIn = [body, authenticate(master)]
  router.get(
    `${CLI_LOGIN_PATH}/:code`,
    signedIn,
    json((req, res): CliLoginInfo => {
      const actor = person(res)
      const login = find(req)
      return {
        client: login.client,
        address: login.address,
        createdAt: login.createdAt,
        expiresAt: login.expiresAt,
        canApprove: can(actor, 'keys.create'),
      }
    }),
  )
  router.post(
    `${CLI_LOGIN_PATH}/:code/approve`,
    signedIn,
    json((req, res): CliLoginApproved => {
      const actor = person(res)
      const login = find(req)
      // A tester's sign-in stays pending, for someone who may make the key.
      if (!can(actor, 'keys.create'))
        throw new Forbidden(cliLoginRoleRefusal(actor.role))
      const made = master.database.transaction(() => {
        const key = master.keys.create(actor, {
          name: `mason CLI: ${login.client}`,
          role: actor.role,
        })
        master.database.audit(
          actor,
          'cli.login',
          JSON.stringify({
            key: key.id,
            client: login.client,
            address: login.address,
          }),
        )
        return key
      })
      // The CLI says whose key it now holds.
      const approver = master.people.person(actor.accountId!)
      logins.approved(login, {
        token: made.token,
        key: keyOf(made),
        account: approver?.username ?? approver?.name ?? actor.label,
      })
      return { approved: true, key: keyOf(made) }
    }),
  )
  router.post(
    `${CLI_LOGIN_PATH}/:code/deny`,
    signedIn,
    json((req, res): CliLoginDenied => {
      person(res)
      logins.denied(find(req))
      return { denied: true }
    }),
  )
  router.use(CLI_LOGIN_PATH, apiErrors)
  return router
}
