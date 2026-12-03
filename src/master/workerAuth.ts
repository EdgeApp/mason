import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { LinkError, type Link, type MethodTable } from '../link/link.js'
import {
  SYNC_PAGE_BYTES,
  syncPages,
  type Changes,
  type Projected,
  type Sync,
} from './changes.js'
import type { MasterDatabase } from './database.js'
import type { NodeRegistry } from './nodes.js'

/** The settings areas a worker's replica holds: the grace, and the origins of its sign-in redirect. */
export const workerAuthAreas = ['cluster', 'master', 'host'] as const

/** The link methods and event of the worker's key replica. */
export const WORKER_SYNC = 'worker.sync'
export const WORKER_SYNC_PAGE = 'worker.syncPage'
export const WORKER_AUTH_EVENT = 'workerAuth'

/** How long a worker may leave a paged sync's next page unasked before its pages are dropped. */
const PAGE_HOLD_MS = 5 * 60_000

/** The master's entities a worker's replica changes with. */
const watched = new Set(['key', 'account', 'setting'])

/**
 * Every account's role and state, for a key's creator and a ticket's
 * session, and its name (its display name, else its username) for the
 * worker's page: nothing else (no email, no password hash). Not a
 * `Changes` entity, so no host sync carries it.
 */
function workerAccounts(db: DatabaseSync): Projected[] {
  return (
    db
      .prepare(
        "SELECT id,role,disabled,removed_at,COALESCE(NULLIF(name,''),username) AS name FROM accounts ORDER BY id",
      )
      .all() as Array<Record<string, unknown>>
  ).map((row) => ({ row: { ...row } }))
}

/**
 * The master's side of its workers' key replicas: it answers `worker.sync`
 * with a snapshot of the live keys (the host's `key` projection, with
 * permission lists), every account's role and state, and the `cluster`,
 * `master` and `host` settings (through the host's projection; never
 * `signIn` or `storage`, which hold secrets for the host); pages it when it
 * is large; pushes it whole (`workerAuth`) to each worker that synced, on
 * every change to a key, an account or one of those areas; and keeps each
 * worker's web listener as its latest sync on its open link reported it.
 */
export class WorkerAuth {
  /** Each worker that synced on its current link: where pushes go. */
  private readonly synced = new Map<string, Link>()
  /**
   * Each worker's own web listener, as its latest sync reported it, with the
   * link it came on: a sync without one, or that link's close, forgets it.
   */
  private readonly webs = new Map<
    string,
    { url: string; pin?: string; link: Link }
  >()
  /** The links whose close already forgets their worker's listener. */
  private readonly watchedLinks = new WeakSet<Link>()
  private readonly paged = new Map<
    string,
    { fingerprint: string; link: Link; pages: Sync[]; timer?: NodeJS.Timeout }
  >()
  private pending: NodeJS.Timeout | undefined
  private readonly listener = (entity: string, key: string): void => {
    if (!watched.has(entity)) return
    if (
      entity === 'setting' &&
      !(workerAuthAreas as readonly string[]).includes(key)
    )
      return
    this.schedule()
  }

  constructor(
    private readonly options: {
      master: MasterDatabase
      registry: NodeRegistry
      changes: Changes
      /** How long changes are gathered before a push; well under a second. */
      pushMs?: number
      /** The most of a sync one page holds; tests set it below SYNC_PAGE_BYTES. */
      syncPageBytes?: number
      /** How long an unasked paged sync is held; tests shorten it. */
      pageHoldMs?: number
      log?: (line: string) => void
    },
  ) {}

  start(): void {
    this.options.master.listeners.add(this.listener)
  }

  stop(): void {
    this.options.master.listeners.delete(this.listener)
    clearTimeout(this.pending)
    this.pending = undefined
    for (const token of [...this.paged.keys()]) this.dropPages(token)
  }

  /** The worker replica's whole set, at the master's current revision. */
  snapshot(): Sync {
    const { master, changes } = this.options
    const db = master.db
    return master.transaction(() => {
      const keys = changes.entities.key!
      const setting = changes.entities.setting!
      const project = (
        entity: typeof keys,
        names: readonly string[],
      ): Projected[] =>
        names.flatMap((name) => {
          const value = entity.project(db, name)
          return value == null ? [] : [value]
        })
      return {
        kind: 'snapshot',
        revision: changes.revision(),
        entities: {
          key: project(keys, keys.keys(db)),
          workerAccount: workerAccounts(db),
          setting: project(setting, workerAuthAreas),
        },
      }
    })
  }

  /**
   * A worker's own web listener, as its latest sync on its open link
   * reported it; none once a sync reports none or that link closes.
   */
  web(fingerprint: string): { url: string; pin?: string } | undefined {
    const known = this.webs.get(fingerprint)
    if (known == null) return undefined
    return { url: known.url, ...(known.pin == null ? {} : { pin: known.pin }) }
  }

  /** Keeps the listener a sync reports, or forgets the one before it. */
  private noteWeb(fingerprint: string, link: Link, params: unknown): void {
    const web = (params as { web?: { url?: unknown; pin?: unknown } })?.web
    if (
      link.closed ||
      typeof web?.url !== 'string' ||
      !/^https?:\/\//.test(web.url)
    ) {
      this.webs.delete(fingerprint)
      return
    }
    this.webs.set(fingerprint, {
      url: web.url.replace(/\/$/, ''),
      ...(typeof web.pin === 'string' ? { pin: web.pin } : {}),
      link,
    })
    if (this.watchedLinks.has(link)) return
    this.watchedLinks.add(link)
    link.once('close', () => {
      if (this.webs.get(fingerprint)?.link === link)
        this.webs.delete(fingerprint)
    })
  }

  private schedule(): void {
    if (this.pending != null) return
    this.pending = setTimeout(() => {
      this.pending = undefined
      this.push()
    }, this.options.pushMs ?? 50)
    this.pending.unref()
  }

  /**
   * Sends each worker that synced on its open link the whole snapshot. One
   * that takes more than a page, or that could not be sent, is not pushed:
   * the worker's link is closed, and the sync it makes when it reopens
   * fetches the pages. A worker is never left linked on keys it was not
   * sent, since a linked worker trusts its replica.
   */
  push(): void {
    if (this.synced.size === 0) return
    let pages: Sync[]
    try {
      pages = syncPages(this.snapshot(), this.pageBytes)
    } catch (error) {
      this.log(
        `The workers' keys could not be sent: ${(error as Error).message}`,
      )
      for (const [fingerprint, link] of this.synced) {
        this.synced.delete(fingerprint)
        link.close()
      }
      return
    }
    for (const [fingerprint, link] of this.synced) {
      if (link.closed) {
        this.synced.delete(fingerprint)
        continue
      }
      if (pages.length > 1) {
        this.synced.delete(fingerprint)
        this.log(`Keys for worker ${this.nameOf(fingerprint)} need a full sync`)
        link.close()
        continue
      }
      try {
        link.event(WORKER_AUTH_EVENT, pages[0])
      } catch (error) {
        this.synced.delete(fingerprint)
        this.log(
          `Keys for worker ${this.nameOf(fingerprint)} could not be sent: ${(error as Error).message}`,
        )
        link.close()
      }
    }
  }

  methods(): MethodTable {
    return {
      requests: {
        [WORKER_SYNC]: (params, link): Sync => {
          const fingerprint = this.worker(link)
          this.noteWeb(fingerprint, link, params)
          for (const [token, held] of this.paged)
            if (held.fingerprint === fingerprint) this.dropPages(token)
          this.synced.set(fingerprint, link)
          const sync = this.snapshot()
          const pages = syncPages(sync, this.pageBytes)
          if (pages.length === 1) return sync
          const token = randomBytes(18).toString('base64url')
          this.paged.set(token, { fingerprint, link, pages })
          this.holdPages(token)
          link.once('close', () => {
            if (this.paged.has(token)) this.dropPages(token)
          })
          return { ...pages[0]!, page: { token, count: pages.length } }
        },
        /** The next page of a paged worker.sync. */
        [WORKER_SYNC_PAGE]: (params, link): Sync => {
          const fingerprint = this.worker(link)
          const { token, index } = (params ?? {}) as {
            token?: unknown
            index?: unknown
          }
          const held =
            typeof token === 'string' ? this.paged.get(token) : undefined
          if (
            held == null ||
            held.fingerprint !== fingerprint ||
            held.link !== link ||
            typeof index !== 'number' ||
            !Number.isSafeInteger(index) ||
            index < 1 ||
            index >= held.pages.length
          )
            throw new LinkError('No such sync page', 'refused')
          if (index === held.pages.length - 1) this.dropPages(token as string)
          else this.holdPages(token as string)
          return held.pages[index]!
        },
      },
    }
  }

  /** The calling worker's fingerprint; anything but a worker's link is refused. */
  private worker(link: Link): string {
    const fingerprint = link.peer?.fingerprint
    const node =
      fingerprint == null ? undefined : this.options.registry.get(fingerprint)
    if (node == null || link.peerRole !== 'worker')
      throw new LinkError('Only a worker asks for this', 'not_allowed')
    return node.fingerprint
  }

  private holdPages(token: string): void {
    const held = this.paged.get(token)
    if (held == null) return
    clearTimeout(held.timer)
    held.timer = setTimeout(() => {
      if (this.paged.get(token) === held) this.dropPages(token)
    }, this.options.pageHoldMs ?? PAGE_HOLD_MS)
    held.timer.unref()
  }

  private dropPages(token: string): void {
    clearTimeout(this.paged.get(token)?.timer)
    this.paged.delete(token)
  }

  private nameOf(fingerprint: string): string {
    return this.options.registry.get(fingerprint)?.name ?? fingerprint
  }

  private get pageBytes(): number {
    return this.options.syncPageBytes ?? SYNC_PAGE_BYTES
  }

  private log(line: string): void {
    ;(this.options.log ?? console.log)(line)
  }
}
