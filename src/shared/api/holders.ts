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
