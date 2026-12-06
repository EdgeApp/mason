import type { DatabaseSync } from 'node:sqlite'
import { backoffDelay } from '../link/backoff.js'
import type { Link, MethodTable } from '../link/link.js'
import { mergePages, type Projected, type Sync } from '../master/changes.js'
import { clusterDefaults } from '../master/hostSettings.js'
import { copiedKey } from '../master/keys.js'
import { Forbidden, type Actor } from '../master/roles.js'

/** How often a linked worker records that it reached its master. */
export const CONTACT_MS = 60_000

const HOUR_MS = 3_600_000

/** Before the first applied sync, every credential is refused with this. */
export const WAITING_FOR_MASTER = 'This worker is waiting for its master'

/** The 503 sentence once a worker has been away from its master past the grace. */
export const notReachedFor = (hours: number): string =>
  `This worker has not reached its master for ${hours} hours`

/** The settings areas a worker keeps: the grace, and the origins its sign-in redirect names. */
export const replicatedAreas = ['cluster', 'master', 'host'] as const

/** Why a credential is refused: its HTTP status and sentence. */
export class AuthRefused extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    message: string,
  ) {
    super(message)
  }
}

/** Whether the replica may be used, and why not. */
export type Freshness =
  | { state: 'ok' }
  | { state: 'waitingForMaster' }
  | { state: 'offlineGraceOver'; hours: number }

type Row = Record<string, unknown>

const text = (value: unknown): string => String(value ?? '')
const integerOrNull = (value: unknown): number | null =>
  value == null ? null : Number(value)

/**
 * A worker's copy of what its listener needs to decide a credential, in
 * `worker.sqlite` (`Journal` schema 3): every live key's digest, role,
 * scopes, creator, expiry and permission list; every account's role,
 * state and name (for its page); and the `cluster`, `master` and `host`
 * settings. It holds no secret. The master sends it whole (`worker.sync`, and the `workerAuth`
 * event on each change), and the worker honours it for the cluster's
 * `offlineGraceHours` after it last reached its master.
 */
export class AuthReplica {
  private readonly now: () => number
  /** Whether a sync or a push was applied on the link that is up now (in memory only). */
  private current = false
  constructor(
    private readonly db: DatabaseSync,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now
  }

  private meta(key: string): string | undefined {
    const row = this.db
      .prepare('SELECT value FROM auth_meta WHERE key=?')
      .get(key) as { value: string } | undefined
    return row?.value
  }

  private setMeta(key: string, value: string | number): void {
    this.db
      .prepare(
        'INSERT INTO auth_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, String(value))
  }

  /** The master's revision the replica was last synced to; 0 before the first sync. */
  revision(): number {
    return Number(this.meta('revision') ?? 0)
  }

  /** When the worker last knew its link to the master was up; undefined before it ever was. */
  contactAt(): number | undefined {
    const value = this.meta('contact_at')
    return value == null ? undefined : Number(value)
  }

  /** When a sync or a push was last applied. */
  syncedAt(): number | undefined {
    const value = this.meta('synced_at')
    return value == null ? undefined : Number(value)
  }

  /** Records that a link the replica was synced on is up now (or was, as it closes). */
  touch(): void {
    this.setMeta('contact_at', this.now())
  }

  /**
   * Marks whether the replica is current: a sync or a push has been
   * applied on the link that is up now. `ReplicaLink` sets it after each
   * applied sync or push and clears it on link up and on that link's close.
   */
  setCurrent(current: boolean): void {
    this.current = current
  }

  /**
   * Replaces the replica with a snapshot from the master, in one
   * transaction. A changes sync is not expected (the master always sends
   * the whole set) and is refused.
   */
  apply(sync: Sync): void {
    if (sync.kind !== 'snapshot')
      throw new Error('The worker keeps only whole snapshots of its keys')
    const rows = (name: string): Row[] =>
      (sync.entities[name] ?? []).map((value: Projected) => value.row)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(
        'DELETE FROM auth_keys; DELETE FROM auth_accounts; DELETE FROM auth_settings;',
      )
      const key = this.db.prepare(
        'INSERT INTO auth_keys(id,hash,role,permissions,projects,branches,format,creator,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      for (const row of rows('key'))
        key.run(
          text(row.id),
          text(row.hash),
          text(row.role),
          row.permissions == null ? null : text(row.permissions),
          text(row.projects ?? '[]'),
          text(row.branches ?? '[]'),
          text(row.format ?? 'v1'),
          integerOrNull(row.creator),
          integerOrNull(row.expires_at),
        )
      const account = this.db.prepare(
        'INSERT INTO auth_accounts(id,role,disabled,removed_at,name) VALUES(?,?,?,?,?)',
      )
      for (const row of rows('workerAccount'))
        account.run(
          Number(row.id),
          text(row.role),
          Number(row.disabled ?? 0),
          integerOrNull(row.removed_at),
          typeof row.name === 'string' && row.name !== '' ? row.name : null,
        )
      const setting = this.db.prepare(
        'INSERT INTO auth_settings(area,value) VALUES(?,?)',
      )
      for (const row of rows('setting'))
        if ((replicatedAreas as readonly string[]).includes(text(row.area)))
          setting.run(text(row.area), text(row.value))
      const now = this.now()
      this.setMeta('revision', sync.revision)
      this.setMeta('synced_at', now)
      this.setMeta('contact_at', now)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** A replicated settings area's value, as the master's host projection gave it. */
  setting(area: (typeof replicatedAreas)[number]): Row | undefined {
    const row = this.db
      .prepare('SELECT value FROM auth_settings WHERE area=?')
      .get(area) as { value: string } | undefined
    return row == null ? undefined : (JSON.parse(row.value) as Row)
  }

  /** An account's current role and state, as the master last sent it; none when unknown. */
  account(
    id: number,
  ):
    | { role: string; disabled: boolean; removed: boolean; name?: string }
    | undefined {
    const row = this.db
      .prepare(
        'SELECT role,disabled,removed_at,name FROM auth_accounts WHERE id=?',
      )
      .get(id) as
      | {
          role: string
          disabled: number
          removed_at: number | null
          name: string | null
        }
      | undefined
    return row == null
      ? undefined
      : {
          role: row.role,
          disabled: Number(row.disabled) !== 0,
          removed: row.removed_at != null,
          ...(row.name == null ? {} : { name: row.name }),
        }
  }

  /** The cluster's offline grace, in hours: the replicated `cluster` setting, else its default. */
  graceHours(): number {
    const hours = this.setting('cluster')?.offlineGraceHours
    return typeof hours === 'number' && Number.isFinite(hours) && hours > 0
      ? hours
      : clusterDefaults.offlineGraceHours
  }

  /** Until when the replica is honoured while the link is down; undefined before any contact. */
  honouredUntil(): number | undefined {
    const contact = this.contactAt()
    return contact == null ? undefined : contact + this.graceHours() * HOUR_MS
  }

  /**
   * Whether the replica may decide credentials now: not before its first
   * applied sync (`synced_at`; the master's revision may be 0 once its
   * change log is compacted); always while it is current on the link that
   * is up; and otherwise (the link down, or up with no sync applied on it
   * yet), until the grace after the last contact has passed.
   */
  freshness(linked: boolean): Freshness {
    if (this.syncedAt() == null) return { state: 'waitingForMaster' }
    if (linked && this.current) return { state: 'ok' }
    const contact = this.contactAt() ?? 0
    const away = this.now() - contact
    if (away < this.graceHours() * HOUR_MS) return { state: 'ok' }
    return { state: 'offlineGraceOver', hours: Math.floor(away / HOUR_MS) }
  }

  /**
   * The worker's `GET /api/v2/node` state: `ok` only while the replica is
   * current on the link that is up, `offlineGraceOver` once the grace has
   * passed, and `waitingForMaster` otherwise: before the first sync (every
   * credential 503), with the link up but no sync applied on it yet, or
   * away from the master within the grace (the replica still honoured).
   */
  nodeState(linked: boolean): Freshness['state'] {
    const fresh = this.freshness(linked)
    if (fresh.state === 'ok' && !(linked && this.current))
      return 'waitingForMaster'
    return fresh.state
  }

  /** Refuses with 503 when the replica may not be used now. */
  assertFresh(linked: boolean): void {
    const fresh = this.freshness(linked)
    if (fresh.state === 'waitingForMaster')
      throw new AuthRefused(503, WAITING_FOR_MASTER)
    if (fresh.state === 'offlineGraceOver')
      throw new AuthRefused(503, notReachedFor(fresh.hours))
  }

  /**
   * The actor a bearer token acts as, by the host's rule (`copiedKey`)
   * over the replica: found by its id (or a builder token's digest),
   * compared in fixed time, not expired, and no higher than its creator's
   * current role. Refused with 401 for any unknown, revoked, expired or
   * wrong key, and 403 when the creator may no longer act. The caller
   * checks freshness first.
   */
  authenticate(token: string): Actor {
    let key: ReturnType<typeof copiedKey>
    try {
      key = copiedKey(
        this.db,
        { keys: 'auth_keys', accounts: 'auth_accounts' },
        token,
        this.now(),
      )
    } catch (error) {
      if (error instanceof Forbidden) throw new AuthRefused(403, error.message)
      throw error
    }
    if (typeof key === 'string')
      throw new AuthRefused(401, 'An API key is required')
    return {
      role: key.role,
      keyId: key.id,
      label: `key:${key.id}`,
      scopes: key.scopes,
      ...(key.creator == null ? {} : { creator: key.creator }),
      ...(key.permissions == null ? {} : { permissions: key.permissions }),
    }
  }
}

/** How long the worker waits for one page of its key sync. */
const SYNC_TIMEOUT_MS = 60_000

export interface ReplicaLinkOptions {
  /** The worker's current link to its master. */
  link: () => Link | undefined
  /** The worker's own web listener, reported in each sync. */
  web?: () => { url: string; pin?: string } | undefined
  log?: (line: string) => void
  /** How often a linked worker records contact (CONTACT_MS); tests shorten it. */
  contactMs?: number
  /** The wait before sync retry `attempt` on the same link; the link's backoff by default. */
  retryMs?: (attempt: number) => number
}

/**
 * Keeps a worker's replica in step with its master over the link: a
 * `worker.sync` (paged with `worker.syncPage`) on every link up, and the
 * master's `workerAuth` pushes. Only a link that a sync or a push was
 * applied on counts as contact: `contact_at` moves when one is applied,
 * every `CONTACT_MS` while that link stays up, and as it closes, when the
 * worker says until when it honours the keys it has. Until then, a link
 * that is up but whose sync keeps failing leaves the offline grace running
 * from the last applied sync. A push that cannot be applied makes the
 * replica stale on that link too, until a whole sync on it is applied.
 */
export class ReplicaLink {
  private timer: NodeJS.Timeout | undefined
  private retry: NodeJS.Timeout | undefined
  /** The link whose opening sync is in flight; pushes on it wait for that sync. */
  private syncing: Link | undefined
  /** The link a sync or a push was last applied on. */
  private syncedOn: Link | undefined
  /**
   * The newest push that arrived during the opening sync, with the link it
   * arrived on. Only that link's sync applies it: revisions can go back
   * across links (a compacted change log, a restored master), so a push from
   * a link that closed is never laid over the next link's snapshot.
   */
  private queued: { sync: Sync; link: Link } | undefined
  private stopped = false
  constructor(
    readonly replica: AuthReplica,
    private readonly options: ReplicaLinkOptions,
  ) {}

  /** The worker's side of the link: the master's pushes. */
  methods(): MethodTable {
    return {
      events: {
        workerAuth: (params, link): void => {
          this.pushed(params as Sync, link)
        },
      },
    }
  }

  /** On each link up: sync, and record contact while it stays up once a sync is applied on it. */
  connected(link: Link): void {
    if (this.stopped) return
    this.syncedOn = undefined
    this.queued = undefined
    this.replica.setCurrent(false)
    clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (this.current(link) && this.syncedOn === link) this.replica.touch()
    }, this.options.contactMs ?? CONTACT_MS)
    this.timer.unref()
    link.once('close', () => {
      if (this.stopped) return
      if (this.syncedOn === link) {
        this.replica.touch()
        this.syncedOn = undefined
        this.replica.setCurrent(false)
      }
      // A link that replaced this one keeps its own timer.
      const now = this.options.link()
      if (now != null && now !== link) return
      clearInterval(this.timer)
      const until = this.replica.honouredUntil()
      if (this.replica.syncedAt() != null && until != null)
        this.log(`Honouring cached keys until ${new Date(until).toISOString()}`)
    })
    void this.sync(link, 1)
  }

  /** Records that a sync or a push was applied on `link`, the current one. */
  private applied(link: Link): void {
    this.syncedOn = link
    this.replica.setCurrent(true)
  }

  /**
   * Records that a sync or a push on `link` could not be applied: the
   * replica is no longer current, the contact timer stops moving
   * `contact_at`, and the offline grace runs from the last contact until a
   * sync is applied again.
   */
  private unapplied(link: Link): void {
    if (this.syncedOn === link) this.syncedOn = undefined
    this.replica.setCurrent(false)
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.retry)
  }

  private current(link: Link): boolean {
    return !link.closed && this.options.link() === link
  }

  /** Fetches the whole snapshot on `link` and applies it; retried with backoff on the same link. */
  async sync(link: Link, attempt: number): Promise<void> {
    if (this.stopped || !this.current(link)) return
    this.syncing = link
    try {
      const web = this.options.web?.()
      const first = (await link.request(
        'worker.sync',
        { revision: this.replica.revision(), ...(web == null ? {} : { web }) },
        SYNC_TIMEOUT_MS,
      )) as Sync
      const pages: Sync[] = [first]
      if (first.page != null)
        for (let index = 1; index < first.page.count; index++)
          pages.push(
            (await link.request(
              'worker.syncPage',
              { token: first.page.token, index },
              SYNC_TIMEOUT_MS,
            )) as Sync,
          )
      if (this.stopped || !this.current(link)) return
      this.replica.apply(pages.length === 1 ? first : mergePages(pages))
      this.applied(link)
      const queued = this.queued
      this.queued = undefined
      if (
        queued != null &&
        queued.link === link &&
        queued.sync.revision >= this.replica.revision()
      )
        this.replica.apply(queued.sync)
    } catch (error) {
      if (this.stopped || !this.current(link)) return
      // A queued push that failed after the sync was applied leaves the
      // replica behind the master too.
      this.unapplied(link)
      this.log(`Key sync with the master failed: ${(error as Error).message}`)
      const wait = this.options.retryMs?.(attempt) ?? backoffDelay(attempt)
      clearTimeout(this.retry)
      this.retry = setTimeout(() => {
        void this.sync(link, attempt + 1)
      }, wait)
      this.retry.unref()
    } finally {
      if (this.syncing === link) this.syncing = undefined
    }
  }

  private pushed(sync: Sync, link: Link): void {
    if (this.stopped || !this.current(link)) return
    if (sync?.kind !== 'snapshot') return
    if (this.syncing === link) {
      if (
        this.queued?.link !== link ||
        sync.revision >= this.queued.sync.revision
      )
        this.queued = { sync, link }
      return
    }
    try {
      this.replica.apply(sync)
      this.applied(link)
    } catch (error) {
      // The replica is behind the master now: it stops being current, and
      // a whole sync on the same link brings it back.
      this.unapplied(link)
      this.log(`A key push could not be applied: ${(error as Error).message}`)
      clearTimeout(this.retry)
      void this.sync(link, 1)
    }
  }

  private log(line: string): void {
    ;(this.options.log ?? console.log)(line)
  }
}
