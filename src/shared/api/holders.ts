import {
  asArray,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/**
 * Holder sessions: one agent under a shared API key. A client mints the
 * id, beats the master every `intervalSec` and sends the id with every
 * request; once two beats are missed, or the client ends the session, the
 * master ends the leases taken under it and destroys its test machines.
 */

/** The header a client names its holder session in. */
export const HOLDER_HEADER = 'X-Mason-Holder'

const HOLDER_ID = /^hs_[0-9a-z]{26}$/

/** Whether text is a holder session id: `hs_` and 26 lowercase base32 characters. */
export const isHolderId = (value: unknown): value is string =>
  typeof value === 'string' && HOLDER_ID.test(value)

/** The refusal of a malformed `X-Mason-Holder`: its 400 answer's body. */
export const holderHeaderRefusal = {
  error: `${HOLDER_HEADER} is a holder session id: hs_ and 26 lowercase letters or digits`,
  code: 'USAGE',
}

export const HOLDERS_PATH = '/api/v2/holders'

/** A holder session as every route answers it. */
export interface HolderView {
  id: string
  /** The caller it belongs to: `key:<id>` or `account:<id>`. */
  sub: string
  /** The client's display name for it. */
  label?: string
  startedAt: number
  lastSeenAt: number
  endedAt?: number
  /** `end`: the client ended it; `missed`: its beats stopped. */
  endedVia?: 'end' | 'missed'
  /** The seconds between beats the client keeps. */
  intervalSec: number
  /** The beats a session may miss before it is ended. */
  missedLimit: number
}

/** `POST /api/v2/holders/:id/heartbeat` and `GET /api/v2/holders/:id`. */
export interface HolderAnswer {
  holder: HolderView
}

/** `GET /api/v2/holders`. */
export interface HolderList {
  holders: HolderView[]
  /** The next page of ended sessions, when more remain. */
  nextCursor?: string
}

/** What a session's end reached at once. */
export interface HolderEnded {
  /** The leases its nodes ended. */
  leases: string[]
  /** The test machines being destroyed. */
  machines: string[]
  /** The nodes still ending its leases when the answer was sent. */
  ending: string[]
  /** The nodes not reached; the master asks each again for 24 hours. */
  unreached: string[]
}

/** `DELETE /api/v2/holders/:id`. */
export interface HolderEndAnswer extends HolderAnswer {
  ended: HolderEnded
}

export const asHolderView = asObject<HolderView>({
  id: asString,
  sub: asString,
  label: asOptional(asString),
  startedAt: asNumber,
  lastSeenAt: asNumber,
  endedAt: asOptional(asNumber),
  endedVia: asOptional(asValue('end', 'missed')),
  intervalSec: asNumber,
  missedLimit: asNumber,
})

export const asHolderAnswer = asObject<HolderAnswer>({ holder: asHolderView })

export const asHolderList = asObject<HolderList>({
  holders: asArray(asHolderView),
  nextCursor: asOptional(asString),
})

export const asHolderEndAnswer = asObject<HolderEndAnswer>({
  holder: asHolderView,
  ended: asObject({
    leases: asArray(asString),
    machines: asArray(asString),
    ending: asArray(asString),
    unreached: asArray(asString),
  }),
})
