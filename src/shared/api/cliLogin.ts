import { asBoolean, asNumber, asObject, asString, asValue } from 'cleaners'
import { asRoleName } from './session.js'
import type { Role } from '../permissions.js'

/** `POST`, no caller: starts a `mason login` device-code sign-in. */
export const CLI_LOGIN_PATH = '/api/v2/cli/login'
/** `POST`, no caller: the CLI polls for its key. */
export const CLI_LOGIN_TOKEN_PATH = '/api/v2/cli/login/token'
/** The page a person approves a sign-in on, with `?code=`. */
export const CLI_LOGIN_PAGE = '/cli/login'

/** `GET` a pending sign-in; `POST …/approve` and `…/deny` it. */
export const cliLoginPath = (userCode: string): string =>
  `${CLI_LOGIN_PATH}/${encodeURIComponent(userCode)}`

/** How long a sign-in waits for its approval, in seconds. */
export const CLI_LOGIN_SECONDS = 600
/** How often the CLI may poll, in seconds. */
export const CLI_LOGIN_INTERVAL = 5
/** The longest client label a sign-in takes: its key's name, `mason CLI: <label>`, fits 120. */
export const CLI_CLIENT_MAX = 109

/** Why a role that may not make keys cannot approve: the API's 403 and the page's sentence. */
export const cliLoginRoleRefusal = (role: Role): string =>
  `Your role (${role}) cannot make API keys; ask a developer or an administrator to approve this sign-in`

/**
 * What the API and the page say for a code no longer waiting: approved,
 * denied or expired, which a 404 does not tell apart.
 */
export const CLI_LOGIN_EXPIRED =
  'This sign-in is no longer waiting: it was approved, denied or has expired. Run mason login again to sign in.'

/** What `POST /api/v2/cli/login` answers. */
export interface CliLoginStart {
  /** The CLI's secret for polling: 32 random bytes, base64url. */
  deviceCode: string
  /** What the person compares on the page: `XXXX-XXXX`. */
  userCode: string
  verificationUri: string
  /** `verificationUri` with `?code=<userCode>`. */
  verificationUriComplete: string
  expiresIn: number
  interval: number
}

/** The key a sign-in made, without its token. */
export interface CliLoginKey {
  id: string
  name: string
  role: Role
}

/** What `POST /api/v2/cli/login/token` answers once, after the approval. */
export interface CliLoginToken {
  token: string
  key: CliLoginKey
  /** Who approved, so whose key it is: their username, else their name. */
  account: string
}

/** `GET /api/v2/cli/login/:userCode`: a pending sign-in, for the page. */
export interface CliLoginInfo {
  /** `<user>@<hostname>`, as the CLI named itself. */
  client: string
  /** Where the CLI started the sign-in from. */
  address: string
  createdAt: number
  expiresAt: number
  /** Whether the viewer's role may make the key (`keys.create`). */
  canApprove: boolean
}

/** What approving answers: the key the sign-in made. */
export interface CliLoginApproved {
  approved: true
  key: CliLoginKey
}

/** What denying answers. */
export interface CliLoginDenied {
  denied: true
}

/** The token route's refusals, as the device-code flow names them. */
export type CliLoginPollError =
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'

export const asCliLoginStart = asObject<CliLoginStart>({
  deviceCode: asString,
  userCode: asString,
  verificationUri: asString,
  verificationUriComplete: asString,
  expiresIn: asNumber,
  interval: asNumber,
})

export const asCliLoginKey = asObject<CliLoginKey>({
  id: asString,
  name: asString,
  role: asRoleName,
})

export const asCliLoginToken = asObject<CliLoginToken>({
  token: asString,
  key: asCliLoginKey,
  account: asString,
})

export const asCliLoginInfo = asObject<CliLoginInfo>({
  client: asString,
  address: asString,
  createdAt: asNumber,
  expiresAt: asNumber,
  canApprove: asBoolean,
})

export const asCliLoginApproved = asObject<CliLoginApproved>({
  approved: asValue(true),
  key: asCliLoginKey,
})

export const asCliLoginDenied = asObject<CliLoginDenied>({
  denied: asValue(true),
})
