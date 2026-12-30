/**
 * The queue of messages to browsers, in `push_deliveries`: one row per
 * subscription, notice and occasion. A row is claimed (`sending`) before
 * its request is made, so a master that stops in between never sends it
 * again; it may lose one, while the web app's own notice still stands.
 */
import { retryAfterMs } from '../cloud/digitalocean.js'
import type { EngineClock } from '../../node/engine.js'
import { roles, type Permission, type Role } from '../../shared/permissions.js'
import type { MasterDatabase } from '../database.js'
import { roleCan } from '../permissions.js'
import {
  AddressRefused,
  NoAnswer,
  NotConnected,
  postMessage,
  PUSH_TIMEOUTS,
  type PushOptions,
} from './endpoints.js'
import { authorization, encryptMessage, TOKEN_MS } from './message.js'
import { shortId, type PushSubscriptions } from './subscriptions.js'

/** One warning for every browser whose person may see it. */
export interface PushNotice {
  /** What it is about, as `cloudBudget`: a newer one takes the place of an older one. */
  notice: string
  /** Which one it is; a browser gets each at most once. */
  occasion: string
  /** Occasions this one makes needless. */
  passes: readonly string[]
  title: string
  body: string
  /** The page a click opens. */
  path: string
  /** What an account's role must allow, now and again at each send. */
  permission: Permission
  expiresAt: number
}

/** `push_deliveries.message`, while the row is due or sending. */
type Message = Pick<PushNotice, 'title' | 'body' | 'path' | 'permission'>

/** A due row, with the browser and the person it is for, when they are still there. */
interface DueRow {
  subscription: string
  notice: string
  occasion: string
  message: string
  attempts: number
  created_at: number
  expires_at: number
  endpoint: string | null
  p256dh: string
  auth: string
  role: Role | null
}
type Claimed = DueRow & { endpoint: string }

/** What becomes of a claimed row. */
type Outcome =
  | { state: 'sent' | 'unknown' | 'failed' }
  | { state: 'gone' }
  | { state: 'retry'; afterMs?: number }

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
/** The waits after the first tries; the last one repeats. */
const WAITS_MS = [1, 5, 15, 60].map((minutes) => minutes * MINUTE_MS)
const RETRY_AFTER_MAX_MS = 6 * HOUR_MS
/** A message is tried for this long after its first try. */
const TRIES_MS = 24 * HOUR_MS
/** The longest a push service is asked to keep a message. */
const TTL_MAX_SECONDS = 28 * 24 * 60 * 60
const AT_ONCE = 4

/** An account that may get a notice; its parameter is the roles that may, as JSON. */
const MAY_RECEIVE =
  'a.disabled=0 AND a.removed_at IS NULL AND a.role IN (SELECT value FROM json_each(?))'

export interface PushSenderOptions {
  master: MasterDatabase
  subscriptions: PushSubscriptions
  push?: PushOptions
  log: (line: string) => void
}

export class PushSender {
  private readonly master: MasterDatabase
  private readonly push: PushOptions
  private readonly clock: EngineClock
  private stopped = false
  private timer: unknown
  private readonly underWay = new Set<Promise<void>>()
  private readonly abort = new AbortController()
  /**
   * The occasion that stands for each notice, and those it passes, or that
   * none does; nothing until the notice's first check after a start.
   */
  private readonly standing = new Map<
    string,
    { occasion?: string; passes: readonly string[] }
  >()
  /** A push service's `Authorization`, by its origin. */
  private readonly tokens = new Map<string, { value: string; until: number }>()
  private readonly logged = new Set<string>()

  constructor(private readonly options: PushSenderOptions) {
    this.master = options.master
    this.push = options.push ?? {}
    this.clock = this.push.clock ?? {
      now: this.master.now,
      setTimeout: (run, ms): NodeJS.Timeout => setTimeout(run, ms).unref(),
      clearTimeout: (handle): void => clearTimeout(handle as NodeJS.Timeout),
    }
  }

  /** Takes the queue up where the last master left it. What that one was sending may have arrived. */
  start(): void {
    this.master.db
      .prepare(
        "UPDATE push_deliveries SET state='unknown',message=NULL WHERE state='sending'",
      )
      .run()
    this.wake()
  }

  /**
   * Queues a notice for each browser that may get it and had no such
   * occasion yet, in place of what is still due of the same notice. It waits
   * for no push service.
   */
  offer(notice: PushNotice): void {
    const { db } = this.master
    const { occasion, passes, title, body, path, permission } = notice
    const message: Message = { title, body, path, permission }
    const allowed = JSON.stringify(
      roles.filter((role) => roleCan(role, permission)),
    )
    const now = this.clock.now()
    this.master.transaction(() => {
      db.prepare(
        `INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at)
         SELECT s.id,?,p.value,'passed',?,? FROM push_subscriptions s JOIN accounts a ON a.id=s.account_id JOIN json_each(?) p
         WHERE ${MAY_RECEIVE}
         ON CONFLICT DO UPDATE SET state='passed',message=NULL,due_at=NULL WHERE state='due'`,
      ).run(
        notice.notice,
        notice.expiresAt,
        now,
        JSON.stringify(passes),
        allowed,
      )
      db.prepare(
        "DELETE FROM push_deliveries WHERE state='due' AND notice=? AND occasion<>?",
      ).run(notice.notice, occasion)
      db.prepare(
        `INSERT INTO push_deliveries(subscription,notice,occasion,state,message,due_at,expires_at,created_at)
         SELECT s.id,?,?,'due',?,?,?,? FROM push_subscriptions s JOIN accounts a ON a.id=s.account_id
         WHERE ${MAY_RECEIVE}
         ON CONFLICT DO NOTHING`,
      ).run(
        notice.notice,
        occasion,
        JSON.stringify(message),
        now,
        notice.expiresAt,
        now,
        allowed,
      )
    })
    this.standing.set(notice.notice, { occasion, passes })
    this.wake()
  }

  /** Drops what is still due of a notice that no longer stands. */
  withdraw(notice: string): void {
    this.master.db
      .prepare("DELETE FROM push_deliveries WHERE state='due' AND notice=?")
      .run(notice)
    this.standing.set(notice, { passes: [] })
  }

  /** Sends nothing more, and gives the requests under way a moment to end. */
  async stop(): Promise<void> {
    this.stopped = true
    this.clock.clearTimeout(this.timer)
    if (this.underWay.size === 0) return
    const grace = setTimeout(
      () => this.abort.abort(),
      this.push.timeouts?.stop ?? PUSH_TIMEOUTS.stop,
    )
    await Promise.all(this.underWay)
    clearTimeout(grace)
  }

  /** Looks at the queue soon, outside the caller's turn. */
  private wake(): void {
    setImmediate(() => {
      if (this.stopped) return
      this.clock.clearTimeout(this.timer)
      try {
        this.pump()
      } catch (error) {
        this.logOnce(`Pop-ups cannot be sent: ${(error as Error).message}`)
        this.wakeAfter(MINUTE_MS)
      }
    })
  }
  private wakeAfter(ms: number): void {
    this.timer = this.clock.setTimeout(() => this.wake(), ms)
  }

  /** Starts what is due, a few at once, and waits for the next that will be. */
  private pump(): void {
    while (this.underWay.size < AT_ONCE) {
      const row = this.claim()
      if (row == null) break
      const sending = this.deliver(row)
        .catch((error: unknown) =>
          this.logOnce(
            `A pop-up's result could not be kept: ${(error as Error).message}`,
          ),
        )
        .finally(() => {
          this.underWay.delete(sending)
          this.wake()
        })
      this.underWay.add(sending)
    }
    // One that ends looks at the queue again.
    if (this.underWay.size >= AT_ONCE) return
    const next = this.master.db
      .prepare("SELECT MIN(due_at) at FROM push_deliveries WHERE state='due'")
      .get()!.at as number | null
    if (next != null)
      // Within the hour, should this computer's clock be set back meanwhile.
      this.wakeAfter(Math.min(HOUR_MS, Math.max(0, next - this.clock.now())))
  }

  /**
   * Takes the message due longest as `sending`, committed before anything is
   * sent. The person's right to it is read in the same transaction; a
   * message whose browser or right is gone is dropped.
   */
  private claim(): Claimed | undefined {
    const { db } = this.master
    const now = this.clock.now()
    return this.master.transaction(() => {
      for (;;) {
        const row = db
          .prepare(
            `SELECT d.subscription,d.notice,d.occasion,d.message,d.attempts,d.created_at,d.expires_at,s.endpoint,s.p256dh,s.auth,a.role
             FROM push_deliveries d LEFT JOIN push_subscriptions s ON s.id=d.subscription
             LEFT JOIN accounts a ON a.id=s.account_id AND a.disabled=0 AND a.removed_at IS NULL
             WHERE d.state='due' AND d.due_at<=? ORDER BY d.due_at LIMIT 1`,
          )
          .get(now) as unknown as DueRow | undefined
        if (row == null) return undefined
        const { permission } = JSON.parse(row.message) as Message
        if (
          row.endpoint == null ||
          row.role == null ||
          !roleCan(row.role, permission)
        ) {
          this.drop(row)
          continue
        }
        const first = row.attempts === 0
        if (
          row.expires_at <= now ||
          (!first && row.created_at + TRIES_MS <= now)
        ) {
          this.settle(row, 'failed', 'due')
          continue
        }
        // From the first try on, `created_at` is that try's time: a master
        // that was off meanwhile has not used up the message's day.
        const createdAt = first ? now : row.created_at
        db.prepare(
          "UPDATE push_deliveries SET state='sending',attempts=attempts+1,due_at=NULL,created_at=? WHERE subscription=? AND notice=? AND occasion=?",
        ).run(createdAt, row.subscription, row.notice, row.occasion)
        return {
          ...row,
          endpoint: row.endpoint,
          attempts: row.attempts + 1,
          created_at: createdAt,
        }
      }
    })
  }

  private async deliver(row: Claimed): Promise<void> {
    const outcome = await this.send(row)
    if (outcome.state === 'retry') this.retry(row, outcome.afterMs)
    else if (outcome.state === 'gone')
      this.master.transaction(() => {
        this.settle(row, 'gone')
        this.options.subscriptions.gone(row.subscription)
      })
    else this.settle(row, outcome.state)
  }

  /** Makes the one request, and says what its answer means. */
  private async send(row: Claimed): Promise<Outcome> {
    const { origin, host } = new URL(row.endpoint)
    const say = (what: string): void => {
      // What the stop ended says nothing about the push service.
      if (!this.abort.signal.aborted)
        this.logOnce(
          `The push service ${host} ${what} (browser ${shortId(row.subscription)})`,
          `${host} ${what}`,
        )
    }
    try {
      const { title, body, path } = JSON.parse(row.message) as Message
      const now = this.clock.now()
      const { status, retryAfter } = await postMessage(
        row.endpoint,
        {
          headers: {
            authorization: this.token(origin, now),
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(
              Math.min(
                TTL_MAX_SECONDS,
                Math.floor((row.expires_at - now) / 1000),
              ),
            ),
            // A browser that was off gets only the newest.
            topic: `mason${row.notice[0]!.toUpperCase()}${row.notice.slice(1)}`,
            urgency: 'normal',
          },
          body: encryptMessage(
            JSON.stringify({ title, body, path, tag: row.notice }),
            row,
          ),
        },
        this.push,
        this.abort.signal,
      )
      if (status >= 200 && status < 300) return { state: 'sent' }
      if (status === 404 || status === 410) return { state: 'gone' }
      if (status === 429 || status >= 500) {
        say(`answered ${status}: Mason tries again`)
        const afterMs =
          retryAfter == null
            ? undefined
            : retryAfterMs(
                new Headers({ 'retry-after': retryAfter }),
                this.clock.now(),
                status,
              )
        return { state: 'retry', afterMs }
      }
      // A token made by a wrong clock is not kept for its 12 hours.
      this.tokens.delete(origin)
      say(`refused a pop-up with ${status}`)
      return { state: 'failed' }
    } catch (error) {
      const reason = (error as Error).message
      // Another network's answer (a captive portal, a DNS filter) may be right
      // later. Every try checks the addresses again.
      if (error instanceof NotConnected || error instanceof AddressRefused) {
        say(`cannot be reached (${reason}): Mason tries again`)
        return { state: 'retry' }
      }
      if (error instanceof NoAnswer) {
        say(`gave no answer (${reason}): the pop-up may have arrived`)
        return { state: 'unknown' }
      }
      say(`was sent nothing: ${reason}`)
      return { state: 'failed' }
    }
  }

  /** Queues a message again, unless its time is over or another stands in its place by now. */
  private retry(row: Claimed, afterMs?: number): void {
    const standing = this.standing.get(row.notice)
    if (standing != null) {
      if (standing.passes.includes(row.occasion))
        return this.settle(row, 'passed')
      // It never arrived, so it may be offered again.
      if (standing.occasion !== row.occasion) return this.drop(row)
    }
    const wait =
      afterMs == null
        ? WAITS_MS[Math.min(row.attempts, WAITS_MS.length) - 1]!
        : Math.min(Math.max(afterMs, MINUTE_MS), RETRY_AFTER_MAX_MS)
    const at = this.clock.now() + wait
    if (at >= Math.min(row.expires_at, row.created_at + TRIES_MS))
      return this.settle(row, 'failed')
    this.master.db
      .prepare(
        "UPDATE push_deliveries SET state='due',due_at=? WHERE subscription=? AND notice=? AND occasion=? AND state='sending'",
      )
      .run(at, row.subscription, row.notice, row.occasion)
  }

  /** Records how a message ended. */
  private settle(
    row: DueRow,
    state: 'sent' | 'unknown' | 'failed' | 'gone' | 'passed',
    from: 'sending' | 'due' = 'sending',
  ): void {
    this.master.db
      .prepare(
        'UPDATE push_deliveries SET state=?,message=NULL,due_at=NULL WHERE subscription=? AND notice=? AND occasion=? AND state=?',
      )
      .run(state, row.subscription, row.notice, row.occasion, from)
  }

  /** Forgets a message that reached nobody. */
  private drop(row: DueRow): void {
    this.master.db
      .prepare(
        "DELETE FROM push_deliveries WHERE subscription=? AND notice=? AND occasion=? AND state IN ('due','sending')",
      )
      .run(row.subscription, row.notice, row.occasion)
  }

  /** A push service's token, made again in the last hour of its 12. */
  private token(origin: string, now: number): string {
    const kept = this.tokens.get(origin)
    if (kept != null && kept.until > now) return kept.value
    const value = authorization(origin, this.options.subscriptions.key(), now)
    this.tokens.set(origin, { value, until: now + TOKEN_MS - HOUR_MS })
    return value
  }

  private logOnce(line: string, key = line): void {
    if (this.logged.has(key)) return
    this.logged.add(key)
    this.options.log(line)
  }
}
