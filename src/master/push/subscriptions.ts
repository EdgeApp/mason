import { createHash, ECDH, generateKeyPairSync } from 'node:crypto'
import type { MasterDatabase } from '../database.js'
import type { Actor } from '../roles.js'
import { storeSetting, type Settings, type SettingsArea } from '../settings.js'
import type { PushSubscriptionRequest } from '../../shared/api/push.js'
import { asEndpoint, ENDPOINT_MAX, type PushOptions } from './endpoints.js'

/** The settings area that holds the master's push key. */
export const PUSH_AREA = 'webPush'

/** The master's P-256 pair, which only signs: the point and the scalar, base64url. */
export interface PushKeyPair {
  publicKey: string
  privateKey: string
}

/**
 * The `webPush` settings area. Only the master writes it, through
 * `PushSubscriptions.key()`: an API write is always refused. Its private
 * key is a secret, never read back.
 */
export const webPushArea: SettingsArea = {
  secrets: ['privateKey'],
  validate: (): never => {
    throw new Error('The master makes its push key')
  },
}

const DAY_MS = 24 * 60 * 60 * 1000
/** The most browsers an account has; one more removes the one renewed longest ago. */
export const SUBSCRIPTIONS_MAX = 10
/** A browser that sends itself again is written again only after this. */
const RENEW_MS = DAY_MS
/** A browser not renewed for this long is removed. */
export const SUBSCRIPTION_MS = 90 * DAY_MS
/** What was sent is remembered this long, past the month it was for. */
export const DELIVERY_MS = 62 * DAY_MS

/** The actor of what the master does by itself. */
const masterActor: Actor = { role: 'admin', label: 'master' }

/** A subscription's id: its endpoint's SHA-256, so the id gives no right to send. */
export const subscriptionId = (endpoint: string): string =>
  createHash('sha256').update(endpoint).digest('hex')

/** How logs and the audit name a subscription. */
export const shortId = (id: string): string => id.slice(0, 8)

interface Ending {
  id: string
  account_id: number
  role: Actor['role']
}

/**
 * Removes the subscriptions a condition on `s` picks, with what was still
 * due to them, and audits each as `actor`'s doing, or else as its own
 * person's. It runs in the caller's transaction, or one of its own.
 */
function end(
  master: MasterDatabase,
  condition: string,
  values: Array<string | number>,
  actor?: Actor,
): void {
  master.transaction(() => {
    const rows = master.db
      .prepare(
        `SELECT s.id,s.account_id,a.role FROM push_subscriptions s JOIN accounts a ON a.id=s.account_id WHERE ${condition}`,
      )
      .all(...values) as unknown as Ending[]
    if (rows.length === 0) return
    const ids = JSON.stringify(rows.map((row) => row.id))
    master.db
      .prepare(
        "DELETE FROM push_deliveries WHERE state='due' AND subscription IN (SELECT value FROM json_each(?))",
      )
      .run(ids)
    master.db
      .prepare(
        'DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))',
      )
      .run(ids)
    for (const row of rows)
      master.audit(
        actor ?? {
          role: row.role,
          accountId: row.account_id,
          label: `account:${row.account_id}`,
        },
        'push.off',
        `${row.account_id} ${shortId(row.id)}`,
      )
  })
}

/**
 * Ends the pop-ups of a session's browser, or of every browser of an
 * account, in the transaction that ends the session or the account's right.
 */
export function endSubscriptions(
  master: MasterDatabase,
  of: { session: string } | { account: number },
  actor?: Actor,
): void {
  if ('session' in of) end(master, 's.session=?', [of.session], actor)
  else end(master, 's.account_id=?', [of.account], actor)
}

/** Base64url of exactly `bytes` bytes, in its one spelling. */
function asBytes(value: unknown, bytes: number, name: string): string {
  const decoded =
    typeof value === 'string' && value.length === Math.ceil((bytes * 4) / 3)
      ? Buffer.from(value, 'base64url')
      : undefined
  if (decoded?.length !== bytes || decoded.toString('base64url') !== value)
    throw new Error(`${name} is ${bytes} bytes in base64url`)
  return value as string
}

/** A browser's public key: an uncompressed point on P-256. */
function asPoint(value: unknown): string {
  const text = asBytes(value, 65, 'p256dh')
  const point = Buffer.from(text, 'base64url')
  try {
    if (point[0] !== 4) throw new Error('Not an uncompressed point')
    ECDH.convertKey(point, 'prime256v1')
  } catch {
    throw new Error('p256dh is not a point on P-256')
  }
  return text
}

/** Checks a subscription; no error repeats any part of it but an unknown service's host. */
export function asSubscription(
  value: unknown,
  options?: PushOptions,
): PushSubscriptionRequest {
  const input = (value ?? {}) as { endpoint?: unknown; keys?: unknown }
  const keys = (input.keys ?? {}) as { p256dh?: unknown; auth?: unknown }
  return {
    endpoint: asEndpoint(input.endpoint, options),
    keys: {
      p256dh: asPoint(keys.p256dh),
      auth: asBytes(keys.auth, 16, 'auth'),
    },
  }
}

/** The push service has dropped this endpoint, so the browser needs another one. */
export class EndpointGone extends Error {
  constructor() {
    super(
      "The browser's push service has dropped this subscription. The browser must subscribe again",
    )
  }
}

/** Who sends a subscription: the person, and the session of the browser. */
export interface Subscriber {
  actor: Actor
  accountId: number
  /** The session's digest. */
  session: string
}

/**
 * The master's push key and the browsers that subscribed with it. An
 * endpoint is itself the right to send to its browser: it is in no answer,
 * log, audit entry or backup.
 */
export class PushSubscriptions {
  constructor(
    private readonly master: MasterDatabase,
    private readonly settings: Settings,
    private readonly options: PushOptions = {},
  ) {}

  /** Counts the browsers turned on, or gone over to another account, since the master started. */
  turnedOn = 0

  /** The key pair, made at the first call and kept from then on. */
  key(): PushKeyPair {
    const stored = (): PushKeyPair | undefined =>
      this.settings.value(PUSH_AREA) as PushKeyPair | undefined
    const kept = stored()
    if (kept != null) return kept
    const { x, y, d } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    }).privateKey.export({ format: 'jwk' })
    const made = {
      publicKey: Buffer.concat([
        Buffer.from([4]),
        Buffer.from(x!, 'base64url'),
        Buffer.from(y!, 'base64url'),
      ]).toString('base64url'),
      privateKey: d!,
    }
    const key = this.master.transaction(() => {
      // Another connection may have made one since the read above.
      const other = stored()
      if (other != null) return other
      storeSetting(
        this.master.db,
        PUSH_AREA,
        { ...made },
        masterActor,
        this.master.now(),
      )
      return made
    })
    // `storeSetting` tells no listener, so the backup is asked for here.
    if (key === made) this.master.edited()
    return key
  }

  /**
   * Turns a browser's pop-ups on, or renews them. The row goes over to the
   * caller whoever had it. Sent again unchanged within a day it writes
   * nothing. An endpoint its push service answered 404 or 410 for is dead
   * for good, so it is refused and nothing is written.
   */
  put(subscriber: Subscriber, value: unknown): void {
    const { endpoint, keys } = asSubscription(value, this.options)
    const { actor, accountId, session } = subscriber
    const id = subscriptionId(endpoint)
    const now = this.master.now()
    this.master.transaction(() => {
      const gone = this.master.db
        .prepare(
          "SELECT 1 FROM push_deliveries WHERE subscription=? AND state='gone' LIMIT 1",
        )
        .get(id)
      if (gone != null) throw new EndpointGone()
      const row = this.master.db
        .prepare(
          'SELECT account_id,session,p256dh,auth,renewed_at FROM push_subscriptions WHERE id=?',
        )
        .get(id)
      const same = row?.account_id === accountId
      if (
        same &&
        row!.session === session &&
        row!.p256dh === keys.p256dh &&
        row!.auth === keys.auth &&
        now - Number(row!.renewed_at) <= RENEW_MS
      )
        return
      this.master.db
        .prepare(
          `INSERT INTO push_subscriptions(id,account_id,session,endpoint,p256dh,auth,created_at,renewed_at) VALUES(?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id,session=excluded.session,p256dh=excluded.p256dh,auth=excluded.auth,renewed_at=excluded.renewed_at`,
        )
        .run(id, accountId, session, endpoint, keys.p256dh, keys.auth, now, now)
      if (same) return
      this.turnedOn++
      this.master.audit(actor, 'push.on', `${accountId} ${shortId(id)}`)
      end(
        this.master,
        's.account_id=? AND s.id<>? AND s.id NOT IN (SELECT id FROM push_subscriptions WHERE account_id=? AND id<>? ORDER BY renewed_at DESC,created_at DESC,id LIMIT ?)',
        [accountId, id, accountId, id, SUBSCRIPTIONS_MAX - 1],
        actor,
      )
    })
  }

  /** Ends one of the caller's own browsers; one that is not theirs, or not there, is left alone. */
  remove(
    subscriber: Pick<Subscriber, 'actor' | 'accountId'>,
    value: unknown,
  ): void {
    const endpoint = (value as { endpoint?: unknown } | null | undefined)
      ?.endpoint
    if (typeof endpoint !== 'string' || endpoint.length > ENDPOINT_MAX)
      throw new Error(
        `A push address is text of at most ${ENDPOINT_MAX} characters`,
      )
    end(
      this.master,
      's.id=? AND s.account_id=?',
      [subscriptionId(endpoint), subscriber.accountId],
      subscriber.actor,
    )
  }

  /** Ends a subscription its push service no longer knows. */
  gone(id: string): void {
    end(this.master, 's.id=?', [id], masterActor)
  }

  /** Forgets browsers not seen for 90 days, and what was sent more than 62 days ago. */
  prune(): void {
    const now = this.master.now()
    end(this.master, 's.renewed_at<=?', [now - SUBSCRIPTION_MS], masterActor)
    this.master.db
      .prepare('DELETE FROM push_deliveries WHERE created_at<=?')
      .run(now - DELIVERY_MS)
  }
}
