import {
  createHmac,
  randomBytes,
  sign,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import { identifierOf } from '../auth/passwordProtocol.js'
import {
  LinkError,
  type Link,
  type MethodTable,
  type Stream,
} from '../link/link.js'
import {
  DEVICE_RETRYABLE_PARAMS,
  DEVICE_RETRYABLE_SQL,
} from '../shared/catalog.js'
import {
  SYNC_PAGE_BYTES,
  syncPages,
  type Changes,
  type Projected,
  type Sync,
} from './changes.js'
import type { MasterDatabase } from './database.js'
import type { Jobs } from './jobs.js'
import { repositoryName } from './mirrors.js'
import type { NodeRegistry } from './nodes.js'
import type { Projects } from './projects.js'
import type { Pushes } from './pushes.js'
import {
  PublicationRefused,
  type Artifacts,
  type HostAccess,
} from './artifacts.js'
import { ruleFor } from './rules.js'

/** The cluster has a host, and it is not connected now. */
export class HostNotConnected extends Error {}

/** Live master sessions per `catalog.liveSessions` message: about 280 KiB, well under the link's cap. */
const LIVE_SESSIONS_PAGE = 4096

/** How long a host may leave a paged sync's next page unasked before its pages are dropped. */
const PAGE_HOLD_MS = 5 * 60_000

/** The only writes a host makes to the master. */
export const outboxKinds = ['device', 'prepare', 'artifact'] as const
export type OutboxKind = (typeof outboxKinds)[number]

export interface WebhookResult {
  status: 'accepted' | 'scheduled' | 'unchanged' | 'ignored' | 'ok' | 'refused'
  job?: string
  /** For a refused delivery: the HTTP status the host answers with, and why. */
  http?: 401 | 404 | 422
  reason?: string
}

const refused = (http: 401 | 404 | 422, reason: string): WebhookResult => ({
  status: 'refused',
  http,
  reason,
})

/**
 * A sync for a host on an earlier release, which would store a key's
 * permission list nowhere and let the key act with its whole role: a
 * snapshot leaves out every key with a list, and a change that puts one
 * becomes its delete. So that host does not know listed keys at all.
 */
export function withoutListedKeys(sync: Sync): Sync {
  const listed = (value: Projected | undefined): boolean =>
    value?.row.permissions != null
  if (sync.kind === 'snapshot') {
    const keys = sync.entities.key
    if (keys == null || !keys.some(listed)) return sync
    return {
      ...sync,
      entities: {
        ...sync.entities,
        key: keys.filter((value) => !listed(value)),
      },
    }
  }
  if (
    !sync.changes.some(
      (change) => change.entity === 'key' && listed(change.value),
    )
  )
    return sync
  return {
    ...sync,
    changes: sync.changes.map((change) =>
      change.entity === 'key' && listed(change.value)
        ? {
            revision: change.revision,
            entity: change.entity,
            key: change.key,
            operation: 'delete',
          }
        : change,
    ),
  }
}

/**
 * The master's side of its host links: it answers a host's sync with the
 * changes since its revision (or a snapshot), pushes new changes as they
 * commit, verifies the GitHub deliveries the host relays, records the host's
 * outbox messages once each, and serves the current release's files.
 */
export class HostLinks {
  /** The revision each connected host has been sent. */
  private readonly sent = new Map<string, number>()
  /**
   * The pages of syncs hosts are fetching (`host.syncPage`), by token. While
   * a host holds one its pushes wait, so no change lands between its pages
   * and is overwritten by an older snapshot.
   */
  private readonly paged = new Map<
    string,
    {
      fingerprint: string
      link: Link
      pages: Sync[]
      expires: number
      /** Sweeps once the pages expire, so the held pushes go then. */
      timer?: NodeJS.Timeout
    }
  >()
  /**
   * Hosts that said at their last `host.sync` they keep keys' permission
   * lists (`lists: true`); any other gets no listed key.
   */
  private readonly lists = new Set<string>()
  /** Each host's own web listener, as it reported it: where nodes fetch a mirrored Xcode. */
  private readonly webs = new Map<string, { url: string; pin?: string }>()
  private pending: NodeJS.Timeout | undefined
  private readonly listener = (entity: string): void => {
    if (entity in this.options.changes.entities) this.schedule()
  }

  constructor(
    private readonly options: {
      master: MasterDatabase
      registry: NodeRegistry
      changes: Changes
      projects: Projects
      jobs: Jobs
      /** Decides each push; without it a push on an automatic branch always builds. */
      pushes?: Pick<Pushes, 'later'>
      /** Signs download grants for the host's Xcode mirror. */
      privateKey: KeyObject
      /** The host's public origins, from the `host` setting. */
      origins: () => { origin?: string; workerOrigin?: string }
      /** Publication: what the host's staged uploads and saved artifacts become. */
      artifacts?: Artifacts
      /** How long writes are gathered before a push; well under a second. */
      pushMs?: number
      /** The most of a sync one page holds; tests set it below SYNC_PAGE_BYTES. */
      syncPageBytes?: number
      /** How long an unasked paged sync is held (PAGE_HOLD_MS); tests shorten it. */
      pageHoldMs?: number
      /** Where the master's log lines go. */
      log?: (line: string) => void
      /** Called after a device or a prepare request arrives, to provision it. */
      onDevices?: () => void
      /** Runs a request the host forwards to the master's API. */
      forward?: (params: unknown, stream: Stream) => Promise<void>
      /** Serves one of the host's pages' live connections. */
      live?: (params: unknown, stream: Stream) => void
      /** Takes an SSH WebSocket a client opened on the host, into the relay. */
      ssh?: (params: unknown, stream: Stream) => void
      /** Password sign-in on the host, checked by the master. */
      password?: {
        parameters: (username: unknown) => unknown
        verify: (value: unknown, address: string) => Promise<number>
      }
      /** A flagged sign-in method admits a verified identity as a tester. */
      admit?: (params: unknown) => { accountId: number; account: unknown }
      /** Invitation links opened on the host, checked and used by the master. */
      invitation?: {
        lookup: (token: unknown) => unknown
        accept: (
          value: unknown,
        ) => Promise<{ accountId: number; permissionVersion: number }>
      }
    },
  ) {}

  start(): void {
    this.options.master.listeners.add(this.listener)
  }
  stop(): void {
    this.options.master.listeners.delete(this.listener)
    clearTimeout(this.pending)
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
   * Sends every connected host what changed since its last revision, one
   * `changes` event per page, so a burst larger than one link message
   * still arrives. Anything that goes wrong for a host stops its sends
   * until its link reopens; it never escapes the push timer.
   */
  push(): void {
    this.sweepPages()
    for (const node of this.options.registry.list()) {
      if (node.role !== 'host') continue
      const link = this.options.registry.link(node.fingerprint)
      const revision = this.sent.get(node.fingerprint)
      if (link == null || link.closed || revision == null) continue
      if (this.fetchingPages(node.fingerprint)) continue
      try {
        const sync = this.forHost(
          node.fingerprint,
          this.options.changes.since(revision),
        )
        if (sync.revision === revision) continue
        const pages = syncPages(sync, this.pageBytes)
        // A host applies a pushed snapshot as the whole cache: one that
        // takes several pages goes to its opening sync, which fetches them.
        if (sync.kind === 'snapshot' && pages.length > 1) {
          this.sent.delete(node.fingerprint)
          this.log(`Changes for host ${node.name} need a full sync`)
          link.close()
          continue
        }
        for (const page of pages) {
          link.event('changes', page)
          this.sent.set(node.fingerprint, page.revision)
        }
      } catch (error) {
        // The host syncs again when its link reopens.
        this.sent.delete(node.fingerprint)
        this.log(
          `Changes for host ${node.name} could not be sent: ${(error as Error).message}`,
        )
      }
    }
  }

  /**
   * Drops pages whose link has closed or whose five minutes have passed. A
   * host still linked whose pages expired gets the pushes it was held from.
   */
  private sweepPages(): void {
    const now = this.options.master.now()
    let release = false
    for (const [token, held] of this.paged)
      if (held.link.closed || held.expires <= now) {
        this.dropPages(token)
        if (!held.link.closed) release = true
      }
    if (release) this.schedule()
  }

  private dropPages(token: string): void {
    clearTimeout(this.paged.get(token)?.timer)
    this.paged.delete(token)
  }

  /** (Re)starts the timer that sweeps a held sync once its time runs out. */
  private expireLater(token: string): void {
    const held = this.paged.get(token)
    if (held == null) return
    clearTimeout(held.timer)
    const hold = this.options.pageHoldMs ?? PAGE_HOLD_MS
    held.expires = this.options.master.now() + hold
    // Its own clock: when it fires the sync is let go, whatever the
    // master's clock reads, and the host's held pushes go.
    held.timer = setTimeout(() => {
      if (this.paged.get(token) !== held) return
      this.dropPages(token)
      if (!held.link.closed) this.schedule()
    }, hold)
    held.timer.unref()
  }

  /** A sync as a host may have it: without listed keys, unless it keeps lists. */
  private forHost(fingerprint: string, sync: Sync): Sync {
    return this.lists.has(fingerprint) ? sync : withoutListedKeys(sync)
  }

  /** Whether a host is fetching a sync's pages. */
  private fetchingPages(fingerprint: string): boolean {
    for (const held of this.paged.values())
      if (held.fingerprint === fingerprint) return true
    return false
  }

  /** The most of a sync one page holds. */
  private get pageBytes(): number {
    return this.options.syncPageBytes ?? SYNC_PAGE_BYTES
  }

  private log(line: string): void {
    ;(this.options.log ?? console.log)(line)
  }

  /** The host a request came from, by the fingerprint its handshake proved. */
  private host(link: Link): string {
    const fingerprint = link.peer?.fingerprint
    const node =
      fingerprint == null ? undefined : this.options.registry.get(fingerprint)
    if (node?.role !== 'host' || link.peerRole !== 'host')
      throw new LinkError('Only a host asks for this', 'not_allowed')
    return node.fingerprint
  }

  /** Verifies a GitHub delivery with the project's webhook secret and decides the push under its branch rules and Masonfile. */
  webhook(params: unknown): WebhookResult {
    const {
      project: slug,
      event,
      signature,
      body,
    } = (params ?? {}) as Record<string, unknown>
    let project
    try {
      project = this.options.projects.get(String(slug))
    } catch {
      return refused(404, 'Unknown project')
    }
    const secret = this.options.projects.webhookSecret(project.id)
    if (secret == null)
      return refused(401, 'This project has no webhook secret')
    const raw = Buffer.from(String(body ?? ''), 'base64')
    const expected = Buffer.from(
      `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    )
    const given = Buffer.from(String(signature ?? ''))
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return refused(401, 'The delivery signature does not verify')
    if (event === 'ping') return { status: 'ok' }
    if (event !== 'push') return { status: 'ignored' }
    let payload: {
      ref?: unknown
      after?: unknown
      deleted?: unknown
      repository?: { full_name?: unknown }
    }
    try {
      payload = JSON.parse(raw.toString('utf8')) as typeof payload
    } catch {
      return refused(422, 'The delivery is not JSON')
    }
    if (
      typeof payload.repository?.full_name !== 'string' ||
      payload.repository.full_name.toLowerCase() !==
        repositoryName(project.repository).toLowerCase()
    )
      return refused(422, 'The delivery is for another repository')
    const branch = /^refs\/heads\/(.+)$/.exec(String(payload.ref ?? ''))?.[1]
    const commit = String(payload.after ?? '')
    if (
      branch == null ||
      payload.deleted === true ||
      !/^[0-9a-f]{40}$/.test(commit) ||
      /^0+$/.test(commit)
    )
      return { status: 'ignored' }
    if (ruleFor(project.rules, branch)?.mode !== 'automatic')
      return { status: 'ignored' }
    // The master decides the push after answering: GitHub, and the host's
    // link, wait seconds at most, and deciding may fetch the repository.
    if (this.options.pushes != null) {
      void this.options.pushes.later(project, branch, commit)
      return { status: 'accepted' }
    }
    const job = this.options.jobs.automatic(project, branch, commit)
    return job == null
      ? { status: 'unchanged' }
      : { status: 'scheduled', job: job.id }
  }

  /** Records one outbox message; a redelivery returns the same receipt and changes nothing. */
  deliver(
    params: unknown,
    fingerprint: string,
  ): { receipt: string; duplicate: boolean } {
    const { id, kind, payload } = (params ?? {}) as {
      id?: unknown
      kind?: unknown
      payload?: unknown
    }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id))
      throw new LinkError(
        'An outbox message needs an idempotency ID',
        'refused',
      )
    if (!(outboxKinds as readonly unknown[]).includes(kind))
      throw new LinkError(`${String(kind)} is not an outbox message`, 'refused')
    const db = this.options.master.db
    try {
      return this.receive(db, id, kind as string, payload, fingerprint)
    } catch (error) {
      if (!(error instanceof PublicationRefused)) throw error
      // The delivery rolled back; what the refused confirmation stood for
      // goes on its own, and the host hears a refusal rather than a failure.
      this.options.artifacts?.forgetRefused(payload)
      throw new LinkError(error.message, 'refused')
    }
  }

  private receive(
    db: MasterDatabase['db'],
    id: string,
    kind: string,
    payload: unknown,
    fingerprint: string,
  ): { receipt: string; duplicate: boolean } {
    return this.options.master.transaction(() => {
      if (db.prepare('SELECT 1 FROM host_receipts WHERE id=?').get(id) != null)
        return { receipt: id, duplicate: true }
      if (kind === 'device') this.device(payload)
      else if (kind === 'prepare') this.prepare(payload)
      else this.artifact(payload)
      db.prepare(
        'INSERT INTO host_receipts(id,kind,host,payload,received_at) VALUES(?,?,?,?,?)',
      ).run(
        id,
        String(kind),
        fingerprint,
        JSON.stringify(payload ?? null),
        this.options.master.now(),
      )
      // Devices and prepare requests are provisioned once the receipt is written.
      if (kind === 'device' || kind === 'prepare')
        setImmediate(() => this.options.onDevices?.())
      return { receipt: id, duplicate: false }
    })
  }

  /** A device the host registered, with the account it belongs to. */
  private device(payload: unknown): void {
    const value = (payload ?? {}) as Record<string, unknown>
    const text = (field: string, max = 200): string => {
      const out = value[field]
      if (typeof out !== 'string' || out.length === 0 || out.length > max)
        throw new LinkError(`device.${field} is required`, 'refused')
      return out
    }
    const udid = text('udid', 100)
    const account = Number(value.accountId)
    if (!Number.isSafeInteger(account))
      throw new LinkError('device.accountId is required', 'refused')
    const db = this.options.master.db
    const now = this.options.master.now()
    const action = value.action ?? 'register'
    if (action !== 'register') {
      // A change a tester made on the host to a device of theirs.
      const row = db
        .prepare(
          'SELECT d.id FROM devices d JOIN account_devices a ON a.device_id=d.id WHERE d.udid=? AND a.account_id=?',
        )
        .get(udid, account) as { id: number } | undefined
      if (row == null) return
      if (action === 'rename')
        db.prepare(
          'UPDATE account_devices SET name=? WHERE account_id=? AND device_id=?',
        ).run(text('name', 120), account, row.id)
      else if (action === 'retry')
        db.prepare(
          `UPDATE devices SET status='pending',message='',updated_at=? WHERE id=? AND ${DEVICE_RETRYABLE_SQL}`,
        ).run(now, row.id, ...DEVICE_RETRYABLE_PARAMS)
      else if (action === 'remove')
        db.prepare(
          'DELETE FROM account_devices WHERE account_id=? AND device_id=?',
        ).run(account, row.id)
      else
        throw new LinkError(
          `Unknown device action ${String(action)}`,
          'refused',
        )
      this.options.master.change('device', row.id)
      this.options.master.change('account', account)
      return
    }
    db.prepare(
      "INSERT INTO devices(udid,product,model,os_version,status,created_at,updated_at) VALUES(?,?,?,?,'pending',?,?) ON CONFLICT(udid) DO UPDATE SET product=excluded.product,model=excluded.model,os_version=excluded.os_version,updated_at=excluded.updated_at",
    ).run(udid, text('product'), text('model'), text('osVersion'), now, now)
    const device = Number(
      (
        db.prepare('SELECT id FROM devices WHERE udid=?').get(udid) as {
          id: number
        }
      ).id,
    )
    db.prepare(
      'INSERT INTO account_devices(account_id,device_id,name,created_at) VALUES(?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET name=excluded.name',
    ).run(account, device, text('name'), now)
    this.options.master.change('device', device)
    this.options.master.change('account', account)
  }

  /** A staged upload, a saved artifact, or a deleted file, from the host's outbox. */
  private artifact(payload: unknown): void {
    const artifacts = this.options.artifacts
    if (artifacts == null)
      throw new LinkError('Artifacts are unavailable', 'failed')
    const value = (payload ?? {}) as { action?: unknown } & Record<
      string,
      unknown
    >
    if (value.action === 'staged') artifacts.staged(value)
    else if (value.action === 'saved')
      artifacts.saved(value as unknown as Parameters<Artifacts['saved']>[0])
    else if (value.action === 'deleted')
      artifacts.deleted(value as Parameters<Artifacts['deleted']>[0])
    else throw new LinkError('Unknown artifact message', 'refused')
  }

  /** "Prepare for this device": the master queues the build request; the device milestone turns it into a pinned job. */
  private prepare(payload: unknown): void {
    const value = (payload ?? {}) as Record<string, unknown>
    const [account, device, build] = [
      value.accountId,
      value.deviceId,
      value.buildId,
    ].map(Number)
    if (![account, device, build].every((n) => Number.isSafeInteger(n)))
      throw new LinkError(
        'prepare needs accountId, deviceId and buildId',
        'refused',
      )
    this.options.master.db
      .prepare(
        'INSERT OR IGNORE INTO device_build_requests(account_id,device_id,build_id,created_at) VALUES(?,?,?,?)',
      )
      .run(account!, device!, build!, this.options.master.now())
  }

  /**
   * Asks the host something about its storage: undefined when the cluster has
   * no host; an error when it has one that is not connected.
   */
  async askHost<T>(
    method: string,
    params: unknown,
    timeoutMs = 30_000,
  ): Promise<T | undefined> {
    if (!this.options.registry.list().some((node) => node.role === 'host'))
      return undefined
    const host = this.connectedHost()
    if (host == null) throw new HostNotConnected('the host is not connected')
    return (await host.link.request(method, params, timeoutMs)) as T
  }

  /**
   * Tells the connected host a master session ended, so the relay session
   * standing for it (its install grants and registration requests) ends
   * too. A host that is away, or misses this, drops it at its next sync,
   * which lists the live sessions (`liveSessions`).
   */
  endSession(id: string): void {
    this.connectedHost()
      ?.link.request('catalog.endSession', { session: id })
      .catch(() => undefined)
  }

  /** Links the live sessions were sent on. */
  private readonly listed = new WeakSet<Link>()

  /**
   * Sends a host every live master session, in pages, so it ends the relay
   * sessions of any that ended while it was away, or before the master
   * restarted.
   */
  private async liveSessions(link: Link): Promise<void> {
    const ids = (
      this.options.master.db
        .prepare('SELECT hash FROM master_sessions WHERE expires_at>?')
        .all(this.options.master.now()) as Array<{ hash: string }>
    ).map((row) => row.hash)
    for (let at = 0; at === 0 || at < ids.length; at += LIVE_SESSIONS_PAGE)
      await link.request('catalog.liveSessions', {
        sessions: ids.slice(at, at + LIVE_SESSIONS_PAGE),
        first: at === 0,
        last: at + LIVE_SESSIONS_PAGE >= ids.length,
      })
  }

  /** Opens a stream to the connected host, for a relay of a node's; with none connected it throws. */
  openHostStream(method: string, params: unknown): Stream {
    const host = this.connectedHost()
    if (host == null) throw new HostNotConnected('No host is connected')
    return host.link.openStream(method, params)
  }

  /** A connected host and its link, for relaying an Xcode to its mirror. */
  private connectedHost(): { fingerprint: string; link: Link } | undefined {
    for (const node of this.options.registry.list()) {
      const link = this.options.registry.link(node.fingerprint)
      if (
        node.role === 'host' &&
        link != null &&
        !link.closed &&
        this.sent.has(node.fingerprint)
      )
        return { fingerprint: node.fingerprint, link }
    }
    return undefined
  }

  /**
   * How workers reach the host: the worker origin (or the public origin),
   * with the pin the host reported when it serves its own certificate.
   */
  access(): HostAccess | undefined {
    const origins = this.options.origins()
    const origin = origins.workerOrigin ?? origins.origin
    if (origin == null) return undefined
    const pin = [...this.webs.values()].find((web) => web.pin != null)?.pin
    return { origin, ...(pin == null ? {} : { pin }) }
  }

  /** The Mason version each host last reported. */
  versions(): string[] {
    return this.options.master.db
      .prepare("SELECT version FROM nodes WHERE role='host' AND removed=0")
      .all()
      .map((row) => String(row.version))
  }

  mirrored(version: string): boolean {
    return (
      this.options.master.db
        .prepare('SELECT 1 FROM xcode_mirrors WHERE version=?')
        .get(version) != null
    )
  }

  /**
   * Relays a node's first download of an Xcode to the host's storage. The
   * node's stream carries the `.xip`; the host verifies the digest.
   */
  async mirror(
    params: { version: string; sha256: string; size: number },
    from: Stream,
  ): Promise<void> {
    if (
      !/^\d+(?:\.\d+){0,2}(?:-beta\d*|-rc\d*)?$/.test(params.version) ||
      !/^[0-9a-f]{64}$/.test(params.sha256)
    )
      throw new Error('Invalid mirror request')
    if (this.mirrored(params.version)) throw new Error('Already mirrored')
    const host = this.connectedHost()
    if (host == null) throw new Error('No host is connected')
    const to = host.link.openStream('mirror.put', params)
    const done = new Promise<void>((resolve, reject) => {
      to.once('end', () => resolve())
      to.once('abort', (reason: string) => reject(new Error(reason)))
    })
    done.catch(() => undefined)
    await new Promise<void>((resolve, reject) => {
      // Chunks are written in order; the host's window paces the node.
      from.holdCredit()
      let chain = Promise.resolve()
      from.on('data', (chunk: Buffer) => {
        chain = chain
          .then(async () => {
            await to.write(chunk)
            from.grant(chunk.length)
          })
          .catch((error: unknown) => {
            // The host's side is gone: the node stops sending.
            from.abort((error as Error).message)
          })
      })
      from.once('end', () => {
        void chain.then(() => {
          to.end()
          resolve()
        })
      })
      from.once('abort', (reason: string) => {
        to.abort(reason)
        reject(new Error(reason))
      })
    })
    await done
    this.options.master.db
      .prepare(
        'INSERT OR REPLACE INTO xcode_mirrors(version,sha256,size,at) VALUES(?,?,?,?)',
      )
      .run(
        params.version,
        params.sha256,
        params.size,
        this.options.master.now(),
      )
  }

  /**
   * When Apple's session has lapsed: a download of the mirrored `.xip` from
   * the host over HTTPS, with a grant the master signed for that one version
   * for an hour, pinned when the node reaches the host's own listener.
   */
  mirrorAuthorization(
    version: string,
  ): { url: string; cookie: string; pin?: string } | undefined {
    if (!this.mirrored(version)) return undefined
    const host = this.connectedHost()
    if (host == null) return undefined
    const web = this.webs.get(host.fingerprint)
    const origins = this.options.origins()
    const base =
      web?.pin != null ? web.url : (origins.workerOrigin ?? origins.origin)
    if (base == null) return undefined
    const claims = Buffer.from(
      JSON.stringify({
        version,
        expires: this.options.master.now() + 3_600_000,
      }),
    ).toString('base64url')
    const signature = sign(
      null,
      Buffer.from(`mason-xcode-grant-v1\n${claims}`),
      this.options.privateKey,
    ).toString('base64url')
    return {
      url: `${base}/xcode/Xcode-${version}.xip?grant=${claims}.${signature}`,
      cookie: '',
      ...(web?.pin != null && web.url === base ? { pin: web.pin } : {}),
    }
  }

  /** Runs an invitation request; a refusal reaches the host as its message. */
  private async invited<T>(
    run: (
      invitation: NonNullable<HostLinks['options']['invitation']>,
    ) => T | Promise<T>,
  ): Promise<T> {
    const invitation = this.options.invitation
    if (invitation == null)
      throw new LinkError('Invitations are unavailable', 'failed')
    try {
      return await run(invitation)
    } catch (error) {
      throw new LinkError(
        JSON.stringify({ error: (error as Error).message }),
        'not_allowed',
      )
    }
  }

  methods(): MethodTable {
    return {
      requests: {
        'host.sync': (params, link): Sync => {
          const fingerprint = this.host(link)
          const web = (params as { web?: { url?: unknown; pin?: unknown } })
            ?.web
          if (typeof web?.url === 'string' && /^https?:\/\//.test(web.url))
            this.webs.set(fingerprint, {
              url: web.url.replace(/\/$/, ''),
              ...(typeof web.pin === 'string' ? { pin: web.pin } : {}),
            })
          if ((params as { lists?: unknown })?.lists === true)
            this.lists.add(fingerprint)
          else this.lists.delete(fingerprint)
          const revision = Number(
            (params as { revision?: unknown })?.revision ?? 0,
          )
          // A host fetches one paged sync at a time: asking again gives up
          // the last one, which then holds none of its pushes.
          this.sweepPages()
          for (const [token, held] of this.paged)
            if (held.fingerprint === fingerprint) this.dropPages(token)
          const sync = this.forHost(
            fingerprint,
            this.options.changes.since(
              Number.isSafeInteger(revision) ? revision : 0,
            ),
          )
          // Recorded at once, paged or not: the host counts as connected
          // while it fetches, and its pushes wait for the last page.
          this.sent.set(fingerprint, sync.revision)
          // Once per link, at its first sync: on-demand syncs follow back
          // to back, and one list at a time keeps the host's pages in order.
          if (!this.listed.has(link)) {
            this.listed.add(link)
            this.liveSessions(link).catch(() => undefined)
          }
          // A host on an earlier release asks for no pages: it gets the
          // sync whole, which the link refuses when it is too large.
          if ((params as { pages?: unknown })?.pages !== true) return sync
          const pages = syncPages(sync, this.pageBytes)
          if (pages.length === 1) return sync
          const token = randomBytes(18).toString('base64url')
          this.paged.set(token, {
            fingerprint,
            link,
            pages,
            expires: 0,
          })
          this.expireLater(token)
          // A link that closes lets go of its pages at once.
          link.once('close', () => {
            if (this.paged.has(token)) this.dropPages(token)
          })
          return { ...pages[0]!, page: { token, count: pages.length } }
        },
        /** The next page of a paged host.sync; the last lets its pushes go. */
        'host.syncPage': (params, link): Sync => {
          const fingerprint = this.host(link)
          this.sweepPages()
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
          if (index === held.pages.length - 1) {
            this.dropPages(token as string)
            this.schedule()
          } else
            // The window bounds a host that stopped asking, not a slow one.
            this.expireLater(token as string)
          return held.pages[index]!
        },
        /** A kept Masonfile's text, which a sync leaves out. */
        'masonfile.text': (params, link): { text: string | null } => {
          this.host(link)
          const row = this.options.master.db
            .prepare('SELECT text FROM masonfiles WHERE key=?')
            .get(String((params as { key?: unknown } | null)?.key ?? '')) as
            | { text: string }
            | undefined
          return { text: row?.text ?? null }
        },
        'webhook.github': (params, link): WebhookResult => {
          this.host(link)
          return this.webhook(params)
        },
        /** A username's or email's hashing parameters, for the host's sign-in page. */
        'auth.parameters': (params, link): unknown => {
          this.host(link)
          if (this.options.password == null)
            throw new LinkError('Password sign-in is unavailable', 'failed')
          return this.options.password.parameters(identifierOf(params))
        },
        /** Checks a password the host received; answers only whose it is. */
        'auth.password': async (
          params,
          link,
        ): Promise<{ accountId: number }> => {
          this.host(link)
          if (this.options.password == null)
            throw new LinkError('Password sign-in is unavailable', 'failed')
          const { clientHash, address } = (params ?? {}) as Record<
            string,
            unknown
          >
          try {
            return {
              accountId: await this.options.password.verify(
                { identifier: identifierOf(params), clientHash },
                `host:${String(address ?? '')}`,
              ),
            }
          } catch (error) {
            const refused = error as Error & { retryAt?: number }
            throw new LinkError(
              JSON.stringify({
                error: refused.message,
                ...(refused.retryAt == null
                  ? {}
                  : { retryAt: refused.retryAt }),
              }),
              'not_allowed',
            )
          }
        },
        /** Creates the tester a flagged sign-in method admits, or returns the account that address already has. */
        'auth.admit': (
          params,
          link,
        ): { accountId: number; account: unknown } => {
          this.host(link)
          if (this.options.admit == null)
            throw new LinkError('Sign-in admission is unavailable', 'failed')
          try {
            return this.options.admit(params)
          } catch (error) {
            throw new LinkError((error as Error).message, 'not_allowed')
          }
        },
        /** Whom an invitation link is for, for the host's invitation page. */
        'auth.invitation': (params, link): unknown => {
          this.host(link)
          return this.invited((invitation) =>
            invitation.lookup((params as { token?: unknown } | null)?.token),
          )
        },
        /** Uses an invitation link opened on the host; answers whose account it set. */
        'auth.accept': async (
          params,
          link,
        ): Promise<{ accountId: number; permissionVersion: number }> => {
          this.host(link)
          const { token, username, clientHash, clientParameters } = (params ??
            {}) as Record<string, unknown>
          return await this.invited(
            async (invitation) =>
              await invitation.accept({
                token,
                username,
                clientHash,
                clientParameters,
              }),
          )
        },
        'outbox.deliver': (
          params,
          link,
        ): { receipt: string; duplicate: boolean } =>
          this.deliver(params, this.host(link)),
        /** A staged pipeline upload, published at once while the link is up. */
        'artifacts.staged': (params, link): unknown => {
          this.host(link)
          if (this.options.artifacts == null)
            throw new LinkError('Artifacts are unavailable', 'failed')
          try {
            return this.options.artifacts.staged(params)
          } catch (error) {
            if (!(error instanceof PublicationRefused))
              throw new LinkError((error as Error).message, 'failed')
            this.options.artifacts.forgetRefused(params)
            throw new LinkError(error.message, 'refused')
          }
        },
      },
      streams: {
        /** A request the host forwards to the master's API (`api.forward`). */
        'api.forward': async (stream, params, link): Promise<void> => {
          try {
            this.host(link)
          } catch (error) {
            stream.abort((error as Error).message)
            return
          }
          if (this.options.forward == null) {
            stream.abort('The master does not forward requests')
            return
          }
          await this.options.forward(params, stream)
        },
        /** A page's live connection on the host, relayed both ways (`live`). */
        live: (stream, params, link): void => {
          try {
            this.host(link)
          } catch (error) {
            stream.abort((error as Error).message)
            return
          }
          if (this.options.live == null) {
            stream.abort('The master does not serve live pages')
            return
          }
          this.options.live(params, stream)
        },
        /** An SSH WebSocket on the host, carried to the relay (`ssh.forward`). */
        'ssh.forward': (stream, params, link): void => {
          try {
            this.host(link)
          } catch (error) {
            stream.abort((error as Error).message)
            return
          }
          if (this.options.ssh == null) {
            stream.abort('The master does not relay SSH')
            return
          }
          this.options.ssh(params, stream)
        },
      },
    }
  }
}
