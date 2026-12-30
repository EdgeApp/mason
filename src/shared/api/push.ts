import { asJSON, asObject, asString } from 'cleaners'

/**
 * `GET /api/v2/push`: the key a browser subscribes with. On the master
 * only, for the browser's own session of a manager or an administrator.
 */
export const PUSH_PATH = '/api/v2/push'
/** `PUT` turns this browser's pop-ups on, or renews them; `DELETE` ends them. */
export const PUSH_SUBSCRIPTION_PATH = '/api/v2/push/subscription'

/**
 * The pop-ups' service worker, from the master alone. Its scope is the
 * default, `/push/`, where no page is, so it controls none.
 */
export const PUSH_WORKER_PATH = '/push/worker.js'

export interface PushKey {
  /** The master's P-256 public key as `subscribe()` takes it: 65 bytes, base64url. */
  publicKey: string
}

/** What `PUT` takes: the browser's `PushSubscription`, as its `toJSON()` gives it. */
export interface PushSubscriptionRequest {
  /** The browser's address at its push service. Whoever holds it may send. */
  endpoint: string
  keys: {
    /** The browser's P-256 public key: 65 bytes, base64url. */
    p256dh: string
    /** The browser's 16-byte secret, base64url. */
    auth: string
  }
}

/** What `DELETE` takes. */
export interface PushSubscriptionEnd {
  endpoint: string
}

export const asPushKey = asObject<PushKey>({ publicKey: asString })

/** What the master sends a browser, as the service worker reads it. */
export interface PushMessage {
  title: string
  body: string
  /** The page a click opens. */
  path: string
  /** The notice: a later pop-up of the same one takes its place. */
  tag: string
}

export const asPushMessage = asJSON(
  asObject<PushMessage>({
    title: asString,
    body: asString,
    path: asString,
    tag: asString,
  }),
)
