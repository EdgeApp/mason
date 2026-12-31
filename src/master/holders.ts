import {
  holderEndedMessage,
  type HolderEnded,
  type HolderList,
  type HolderView,
} from '../shared/api/holders.js'
import { clientLabel } from '../node/principal.js'
import { Conflict, NotFound } from './api.js'
import type { MasterDatabase } from './database.js'
import { masterActor, type TestMachines } from './machines/machines.js'
import type { ReapSource } from './machines/reaper.js'
import type { HolderCallResult, NodeDevices } from './nodeDevices.js'
import { Forbidden, type Actor } from './roles.js'
import { LEASE_MAX_MINUTES } from './testDevicesSettings.js'

/** The time between a session's beats. */
export const HOLDER_INTERVAL_MS = 60_000
/** The beats a session may miss before it is dead. */
export const HOLDER_MISSED = 2
/**
 * How late the beat after a lost one may come, in intervals (15 s of 60): it
 * is sent just as the two intervals end, and may be slow. With the reaper's
 * 30 s tick a dead session is still reaped within 3 minutes.
 */
export const HOLDER_LATE = 0.25
/** The most sessions one tick reaps first, and the most one node is retried for. */
export const HOLDER_BATCH = 200
/** How long a reap waits for the nodes; a longer call goes on without it. */
export const HOLDER_WAIT_MS = 5_000
/**
 * How long a node is still asked: the longest window a lease can have, and
 * an hour, so its leases have expired on their own by then.
 */
export const UNREACHED_KEEP_MS = (LEASE_MAX_MINUTES + 60) * 60_000
/** How often the master looks at its clock (`HolderSessions.look`). */
export const HOLDER_LOOK_MS = 10_000
/**
 * The most time between two looks at the clock. More means the master was
 * asleep, paused or stalled, or its clock was set: no beat could be heard,
 * or none can be timed.
 */
export const HOLDER_GAP_MS = 30_000
/** How long a reaped session's row is kept. */
export const HOLDER_KEEP_MS = 30 * 24 * 3_600_000
const RETENTION_BATCH = 500
const PAGE = 50
const PAGE_MAX = 100

/**
 * The beat interval: `MASON_TEST_HOLDER_INTERVAL_MS` on a master started
 * with `--test-endpoints` (whole seconds, as `intervalSec` is answered), else
 * 60 s. Without `--test-endpoints` the variable is ignored.
 */
export function holderInterval(
  testEndpoints: boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const text = env.MASON_TEST_HOLDER_INTERVAL_MS
  if (!testEndpoints || text == null || text === '') return HOLDER_INTERVAL_MS
  const ms = Number(text)
  if (!Number.isInteger(ms) || ms < 1000 || ms % 1000 !== 0)
    throw new Error(
      `MASON_TEST_HOLDER_INTERVAL_MS is ${text}: it is whole seconds in milliseconds, 1000 or more`,
    )
  return ms
}

/** A request on a session that has ended: 410 with `code: 'HOLDER_ENDED'`. */
export class HolderGone extends Error {
  readonly code = 'HOLDER_ENDED'
}

/** One `holders` row. */
interface HolderRow {
  id: string
  sub: string
  label: string | null
  started_at: number
  last_seen_at: number
  ended_at: number | null
  ended_via: 'end' | 'missed' | null
  reaped_at: number | null
}

/** A session some node is asked about. */
export interface DueHolder {
  id: string
  sub: string
}

/**
 * The queries that run every tick, each a range on an index; the tests
 * read their plans.
 */
export const HOLDER_SQL = {
  /** Live sessions beaten before the clock was set back, whose beats would count until it is there again. */
  ahead:
    'UPDATE holders SET last_seen_at=? WHERE ended_at IS NULL AND last_seen_at>?',
  /** Live sessions whose last beat is before a time, oldest first. */
  missed:
    'SELECT id,sub FROM holders WHERE ended_at IS NULL AND last_seen_at<? ORDER BY last_seen_at LIMIT ?',
  /** Ended sessions not yet reaped, oldest first. */
  unreaped:
    'SELECT id,sub FROM holders WHERE ended_at IS NOT NULL AND ended_at>0 AND reaped_at IS NULL ORDER BY ended_at LIMIT ?',
  /**
   * What one node is still owed, but for the sessions it is ending leases of
   * now; the last to end first, as those are the ones whose leases can still
   * be there when a node was away for long.
   */
  retry:
    'SELECT h.id,h.sub FROM holder_unreached u CROSS JOIN holders h ON h.id=u.holder_id WHERE u.node=? AND u.holder_id NOT IN (SELECT value FROM json_each(?)) ORDER BY u.since DESC LIMIT ?',
  dropUnreached: `DELETE FROM holder_unreached WHERE rowid IN (SELECT rowid FROM holder_unreached WHERE since<? LIMIT ${RETENTION_BATCH})`,
  dropReaped: `DELETE FROM holders WHERE rowid IN (SELECT rowid FROM holders WHERE ended_at<? AND reaped_at IS NOT NULL AND reaped_at<? LIMIT ${RETENTION_BATCH})`,
} as const

export interface HolderSessionsOptions {
  database: MasterDatabase
  nodes: Pick<
    NodeDevices,
    | 'holderNodes'
    | 'holderNodeName'
    | 'holderReachable'
    | 'holderBusy'
    | 'endHolderLeases'
  >
  machines: Pick<TestMachines, 'endHolderMachines' | 'tearDown'>
  /** `HOLDER_INTERVAL_MS`, or `holderInterval`'s override. */
  intervalMs?: number
  /** `HOLDER_WAIT_MS`; a test shortens it. */
  waitMs?: number
  log: (line: string) => void
}

const encodeCursor = (row: HolderRow): string =>
  Buffer.from(`${row.ended_at}:${row.id}`).toString('base64url')

function decodeCursor(text: string): [number, string] {
  const match = /^([0-9]{1,15}):(hs_[0-9a-z]{26})$/.exec(
    Buffer.from(text, 'base64url').toString(),
  )
  if (match == null)
    throw new Error('cursor is a nextCursor this list answered')
  return [Number(match[1]), match[2]!]
}

/** The holder sessions: their beats, their end, and the reap of what they held. */
export class HolderSessions {
  /**
   * No session is dead before clients had the whole limit (`limitMs`) to beat
   * this master since then: its start, or the last time it was away (`look`).
   */
  private graceFrom: number
  /** When the master last looked at its clock. */
  private lookedAt: number
  private readonly looking: NodeJS.Timeout
  /** The sessions being reaped now, so a tick and a `DELETE` never both reap one. */
  private readonly reaping = new Set<string>()
  private readonly stopping = new AbortController()

  constructor(private readonly options: HolderSessionsOptions) {
    this.graceFrom = this.lookedAt = options.database.now()
    this.looking = setInterval(() => {
      this.look()
    }, HOLDER_LOOK_MS)
    this.looking.unref()
  }

  /**
   * Looks at the clock, on a timer and before anything is judged by it.
   * When the last look is long past, or ahead, the master slept, stalled or
   * had its clock set, and the sessions' last beats say nothing of their
   * clients: each has the whole limit to beat again, as after a start.
   */
  look(): void {
    const now = this.now()
    const passed = now - this.lookedAt
    this.lookedAt = now
    if (passed >= 0 && passed <= HOLDER_GAP_MS) return
    this.graceFrom = now
    this.options.log(
      `Holder sessions: the clock moved ${Math.round(passed / 1000)} s between two looks; every session has ${this.limitMs / 1000} s to beat again`,
    )
  }

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }
  private now(): number {
    return this.options.database.now()
  }
  private get intervalMs(): number {
    return this.options.intervalMs ?? HOLDER_INTERVAL_MS
  }
  /** The time since its last beat after which a session is dead. */
  private get limitMs(): number {
    return this.intervalMs * (HOLDER_MISSED + HOLDER_LATE)
  }

  private view(row: HolderRow): HolderView {
    return {
      id: row.id,
      sub: row.sub,
      ...(row.label == null ? {} : { label: row.label }),
      startedAt: row.started_at,
      lastSeenAt: row.last_seen_at,
      ...(row.ended_at == null ? {} : { endedAt: row.ended_at }),
      ...(row.ended_via == null ? {} : { endedVia: row.ended_via }),
      intervalSec: this.intervalMs / 1000,
      missedLimit: HOLDER_MISSED,
    }
  }

  private row(id: string): HolderRow | undefined {
    return this.db.prepare('SELECT * FROM holders WHERE id=?').get(id) as
      | HolderRow
      | undefined
  }

  /** The caller's own session, ended or not: 404 for none, 403 for another caller's. */
  private own(actor: Actor, id: string): HolderRow {
    const row = this.row(id)
    if (row == null) throw new NotFound(`No holder session ${id}`)
    if (row.sub !== actor.label)
      throw new Forbidden(`Holder session ${id} belongs to another caller`)
    return row
  }

  /** The caller's own live session; 410 for one that has ended. */
  private live(actor: Actor, id: string): HolderRow {
    const row = this.own(actor, id)
    if (row.ended_at != null)
      throw new HolderGone(`Holder session ${id} has ended`)
    return row
  }

  /** One beat: the first starts the session, the next ones keep it alive. */
  heartbeat(actor: Actor, id: string, body: unknown): HolderView {
    const given = (body as { label?: unknown } | null | undefined)?.label
    if (given != null && typeof given !== 'string')
      throw new Error('label is text')
    const now = this.now()
    const row = this.db
      .prepare(
        `INSERT INTO holders(id,sub,label,started_at,last_seen_at) VALUES(?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET last_seen_at=excluded.last_seen_at, label=COALESCE(excluded.label,label)
           WHERE ended_at IS NULL AND sub=excluded.sub
         RETURNING *`,
      )
      .get(
        id,
        actor.label,
        clientLabel(given ?? undefined) ?? null,
        now,
        now,
      ) as HolderRow | undefined
    // Nothing written: the session is another caller's, or has ended.
    return this.view(row ?? this.live(actor, id))
  }

  /** A session: the caller's own, or any for `manage`. */
  get(actor: Actor, id: string, manage: boolean): HolderView {
    const row = manage ? this.row(id) : this.own(actor, id)
    if (row == null) throw new NotFound(`No holder session ${id}`)
    return this.view(row)
  }

  /**
   * The live sessions, newest first; with `ended`, the ended ones instead,
   * the last to end first, a page at a time. The caller's own, or every
   * caller's with `all`.
   */
  list(
    actor: Actor,
    query: { all?: boolean; ended?: boolean; limit?: number; cursor?: string },
  ): HolderList {
    const whose = query.all === true ? '' : 'sub=? AND '
    const sub = query.all === true ? [] : [actor.label]
    if (query.ended !== true) {
      const rows = this.db
        .prepare(
          `SELECT * FROM holders WHERE ${whose}ended_at IS NULL ORDER BY started_at DESC, id`,
        )
        .all(...sub) as unknown as HolderRow[]
      return { holders: rows.map((row) => this.view(row)) }
    }
    const limit = query.limit ?? PAGE
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX)
      throw new Error(`limit is a whole number from 1 to ${PAGE_MAX}`)
    const [at, id] =
      query.cursor == null
        ? [Number.MAX_SAFE_INTEGER, '']
        : decodeCursor(query.cursor)
    const rows = this.db
      .prepare(
        `SELECT * FROM holders WHERE ${whose}ended_at<=? AND (ended_at<? OR id<?) ORDER BY ended_at DESC, id DESC LIMIT ?`,
      )
      .all(...sub, at, at, id, limit + 1) as unknown as HolderRow[]
    const page = rows.slice(0, limit)
    return {
      holders: page.map((row) => this.view(row)),
      ...(rows.length > limit
        ? { nextCursor: encodeCursor(page.at(-1)!) }
        : {}),
    }
  }

  /** Whether a session's beats stopped long enough ago that the next tick reaps it. */
  private dead(row: HolderRow): boolean {
    this.look()
    return (
      this.now() - Math.max(row.last_seen_at, this.graceFrom) > this.limitMs
    )
  }

  /**
   * Whether a session is the actor's and has ended, so nothing would end a
   * lease taken under it now. An id this master has not seen is not: it can
   * be another master's, and one restored from a backup knows none.
   */
  ended(actor: Actor, id: string): boolean {
    const row = this.row(id)
    return row != null && row.sub === actor.label && row.ended_at != null
  }

  /**
   * Refuses a session that is not live and the actor's, as nothing is made
   * under it: 410 for the actor's own that has ended, else 409.
   */
  assertLive(actor: Actor, id: string): void {
    const row = this.row(id)
    const own = row != null && row.sub === actor.label
    if (own && row.ended_at != null)
      throw new HolderGone(holderEndedMessage(id))
    if (!own || this.dead(row))
      throw new Conflict(
        `holder session ${id} is not live at this master for this key`,
      )
  }

  /** Ends the caller's session now and reaps what it held. */
  async end(
    actor: Actor,
    id: string,
  ): Promise<{ holder: HolderView; ended: HolderEnded }> {
    this.live(actor, id)
    this.db
      .prepare("UPDATE holders SET ended_at=?, ended_via='end' WHERE id=?")
      .run(this.now(), id)
    this.reaping.add(id)
    try {
      const ended = await this.reap([{ id, sub: actor.label }], [], (target) =>
        this.options.database.audit(actor, 'holder.end', target),
      )
      return { holder: this.view(this.row(id)!), ended }
    } finally {
      this.reaping.delete(id)
    }
  }

  /**
   * The sessions to reap first: live ones past the limit, then ended ones
   * no pass has reaped, at most `HOLDER_BATCH` in all.
   */
  dueFirst(now: number): { missed: DueHolder[]; ended: DueHolder[] } {
    this.look()
    const missed = (now - this.graceFrom > this.limitMs
      ? this.db.prepare(HOLDER_SQL.missed).all(now - this.limitMs, HOLDER_BATCH)
      : []) as unknown as DueHolder[]
    const ended = (
      this.db
        .prepare(HOLDER_SQL.unreaped)
        .all(HOLDER_BATCH - missed.length) as unknown as DueHolder[]
    ).filter(({ id }) => !this.reaping.has(id))
    return { missed, ended }
  }

  /** The reaped sessions a node is still owed, at most `HOLDER_BATCH`. */
  dueRetry(node: string): DueHolder[] {
    return this.db
      .prepare(HOLDER_SQL.retry)
      .all(
        node,
        JSON.stringify(this.options.nodes.holderBusy(node)),
        HOLDER_BATCH,
      ) as unknown as DueHolder[]
  }

  /**
   * One tick: the dead sessions are ended in one transaction before any
   * node is asked, then everything the tick learned is written in a
   * second. A node that is away or too old is neither asked nor read.
   */
  async tick(now: number): Promise<void> {
    const first = this.options.database.transaction(() => {
      this.db.prepare(HOLDER_SQL.ahead).run(now, now)
      const { missed, ended } = this.dueFirst(now)
      if (missed.length > 0)
        this.db
          .prepare(
            "UPDATE holders SET ended_at=?, ended_via='missed' WHERE id IN (SELECT value FROM json_each(?))",
          )
          .run(now, JSON.stringify(missed.map(({ id }) => id)))
      return [...missed, ...ended]
    })
    const retries = this.options.nodes
      .holderNodes()
      .filter((node) => this.options.nodes.holderReachable(node))
      .map((node) => ({ node, holders: this.dueRetry(node) }))
    for (const { id } of first) this.reaping.add(id)
    try {
      await this.reap(
        first,
        retries,
        (target) =>
          this.options.database.audit(
            masterActor('reaper holder'),
            'holder.reap',
            target,
          ),
        () => this.retain(now),
      )
    } finally {
      for (const { id } of first) this.reaping.delete(id)
    }
  }

  /** Two bounded deletes: what nodes were owed past any lease's window, and sessions reaped a month ago. */
  private retain(now: number): void {
    this.db.prepare(HOLDER_SQL.dropUnreached).run(now - UNREACHED_KEEP_MS)
    this.db
      .prepare(HOLDER_SQL.dropReaped)
      .run(now - HOLDER_KEEP_MS, now - HOLDER_KEEP_MS)
  }

  /** Drops the rows of the sessions a call was for and its node is owed no more. */
  private clear({ node, holderIds, owed }: HolderCallResult): void {
    const left = new Set(owed)
    const done = holderIds.filter((id) => !left.has(id))
    if (done.length === 0) return
    this.db
      .prepare(
        'DELETE FROM holder_unreached WHERE node=? AND holder_id IN (SELECT value FROM json_each(?))',
      )
      .run(node, JSON.stringify(done))
  }

  /** An answer that came after its reap stopped waiting. */
  private late(result: HolderCallResult): void {
    if (this.stopping.signal.aborted || result.state !== 'ended') return
    try {
      this.options.database.transaction(() => {
        this.clear(result)
      })
    } catch (error) {
      this.options.log(
        `Holder sessions: ${result.node}'s late answer was not recorded, so it is asked again: ${(error as Error).message}`,
      )
    }
  }

  /**
   * Asks each node, once a caller (`sub`), to end the leases of the
   * sessions reaped now and of those it is still owed; then, in one
   * transaction, records who is still owed and the sessions reaped, and
   * marks the test machines of reaped sessions `destroying`; then tears
   * those down. A machine a snapshot or restore holds is marked by the
   * first tick after that ends. A master that stops after the transaction
   * finishes the teardowns when it is back, and one that stops before it
   * reaps the sessions again.
   */
  private async reap(
    first: DueHolder[],
    retries: Array<{ node: string; holders: DueHolder[] }>,
    audit: (target: string) => void,
    also: () => void = () => undefined,
  ): Promise<HolderEnded> {
    const { nodes, machines, database } = this.options
    const calls = new Map<
      string,
      { node: string; sub: string; first: string[]; holderIds: string[] }
    >()
    const add = (node: string, holder: DueHolder, isFirst: boolean): void => {
      const key = `${node} ${holder.sub}`
      let call = calls.get(key)
      if (call == null)
        calls.set(
          key,
          (call = { node, sub: holder.sub, first: [], holderIds: [] }),
        )
      call.holderIds.push(holder.id)
      if (isFirst) call.first.push(holder.id)
    }
    if (first.length > 0)
      for (const node of nodes.holderNodes())
        for (const holder of first) add(node, holder, true)
    for (const { node, holders } of retries)
      for (const holder of holders) add(node, holder, false)
    const asked = [...calls.values()]
    const results = await nodes.endHolderLeases(asked, {
      waitMs: this.options.waitMs ?? HOLDER_WAIT_MS,
      signal: this.stopping.signal,
      late: (result) => this.late(result),
    })

    const ids = first.map(({ id }) => id)
    const held = database.transaction(() => {
      const now = this.now()
      const owed: Array<[string, string]> = []
      const leases = new Map<string, number>()
      const waiting = new Map<string, number>()
      const count = (map: Map<string, number>, id: string, n: number): void => {
        map.set(id, (map.get(id) ?? 0) + n)
      }
      results.forEach((result, index) => {
        const call = asked[index]!
        // Only a retried session has a row to drop.
        if (call.holderIds.length > call.first.length) this.clear(result)
        const left = new Set(result.owed)
        for (const id of call.first) {
          count(leases, id, result.holders[id] ?? 0)
          if (!left.has(id)) continue
          owed.push([call.node, id])
          count(waiting, id, 1)
        }
      })
      if (owed.length > 0)
        this.db
          .prepare(
            "INSERT OR IGNORE INTO holder_unreached(node,holder_id,since) SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), ? FROM json_each(?)",
          )
          .run(now, JSON.stringify(owed))
      if (ids.length > 0)
        this.db
          .prepare(
            'UPDATE holders SET reaped_at=? WHERE id IN (SELECT value FROM json_each(?))',
          )
          .run(now, JSON.stringify(ids))
      const found = machines.endHolderMachines()
      for (const id of ids)
        audit(
          `${id} leases=${leases.get(id) ?? 0} machines=${found.get(id)?.length ?? 0} nodesOwed=${waiting.get(id) ?? 0}`,
        )
      also()
      return found
    })
    for (const list of held.values()) machines.tearDown(list)
    const named = (which: HolderCallResult[]): string[] =>
      which.map((result) => nodes.holderNodeName(result.node))
    const left = results.filter((result) => result.owed.length > 0)
    return {
      leases: results.flatMap((result) => result.ended),
      machines: ids.flatMap((id) => held.get(id) ?? []),
      ending: named(left.filter(({ state }) => state === 'ending')),
      unreached: named(left.filter(({ state }) => state !== 'ending')),
    }
  }

  /** The holder reaper's one source: a tick's sessions as one batch. */
  reapSource(): ReapSource<number> {
    return {
      kind: 'holders',
      due: (now): number[] => [now],
      reap: async (now): Promise<void> => {
        await this.tick(now)
      },
    }
  }

  /** Before the holder reaper stops: a pass waiting for nodes records what it has and ends. */
  stop(): void {
    clearInterval(this.looking)
    this.stopping.abort()
  }
}
