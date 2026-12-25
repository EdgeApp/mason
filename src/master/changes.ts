import { createHash } from 'node:crypto'
import { MAX_MESSAGE } from '../link/link.js'
import type { ProjectDetails } from './projectDetails.js'
import type { DatabaseSync } from 'node:sqlite'
import { reservedBuildNumber } from './buildNumbers.js'
import { clusterDefaults } from './hostSettings.js'
import type { MasterDatabase } from './database.js'
import { requesterName, shownLabel } from './requesters.js'

/**
 * What the host's cache holds: each replicated entity, projected from the
 * master's tables at send time. Secrets, env, files, branch rules, password
 * hashes, node keys and channel keys are never part of a projection; API
 * keys and channel keys travel only as their SHA-256 digests.
 */

type Row = Record<string, unknown>

/** One entity's projected state: its row and the rows of its child tables. */
export interface Projected {
  row: Row
  children?: Record<string, Row[]>
}

export interface Change {
  revision: number
  entity: string
  key: string
  operation: 'put' | 'delete'
  value?: Projected
}

/** The first page of a sync answered in pages, and how the host asks for the rest (`host.syncPage`). */
export interface SyncPage {
  token: string
  count: number
}

export type Sync =
  | { kind: 'changes'; revision: number; changes: Change[]; page?: SyncPage }
  | {
      kind: 'snapshot'
      revision: number
      entities: Record<string, Projected[]>
      page?: SyncPage
    }

/**
 * The most a page of a sync holds, measured as its items' JSON: a link
 * message may be 1 MiB (`MAX_MESSAGE`), and the envelope and the page's own
 * fields fit in the rest.
 */
export const SYNC_PAGE_BYTES = 768 * 1024

/**
 * The largest one item may be: a page with that item alone, in its link
 * message's envelope, still fits in MAX_MESSAGE.
 */
export const SYNC_ITEM_BYTES = MAX_MESSAGE - 16 * 1024

/**
 * A sync split into pages of at most `budget` bytes of items, in order: a
 * snapshot's rows entity by entity, or a sync's changes. A snapshot's pages
 * carry its revision, and its first page names every entity, an empty one
 * as `[]`, so the merged pages are the snapshot. A changes page carries its
 * last change's revision and the last page the sync's. A sync that fits is
 * one page, itself. An item larger than `budget` takes a page of its own;
 * only one too large for a link message (SYNC_ITEM_BYTES) is refused.
 */
export function syncPages(sync: Sync, budget = SYNC_PAGE_BYTES): Sync[] {
  const size = (item: unknown): number =>
    Buffer.byteLength(JSON.stringify(item))
  const tooLarge = (name: string): Error =>
    new Error(`${name} is larger than a link message`)
  if (sync.kind === 'changes') {
    const pages: Change[][] = [[]]
    let used = 0
    for (const change of sync.changes) {
      const bytes = size(change)
      if (bytes > SYNC_ITEM_BYTES)
        throw tooLarge(`${change.entity} ${change.key}`)
      if (used + bytes > budget && pages.at(-1)!.length > 0) {
        pages.push([])
        used = 0
      }
      pages.at(-1)!.push(change)
      used += bytes
    }
    if (pages.length === 1) return [sync]
    return pages.map((changes, index) => ({
      kind: 'changes',
      revision:
        index === pages.length - 1 ? sync.revision : changes.at(-1)!.revision,
      changes,
    }))
  }
  const pages: Array<Record<string, Projected[]>> = [
    Object.fromEntries(Object.keys(sync.entities).map((name) => [name, []])),
  ]
  let used = 0
  for (const [name, values] of Object.entries(sync.entities))
    values.forEach((value, index) => {
      const bytes = size(value)
      if (bytes > SYNC_ITEM_BYTES) throw tooLarge(`${name} row ${index}`)
      if (used + bytes > budget && used > 0) {
        pages.push({})
        used = 0
      }
      ;(pages.at(-1)![name] ??= []).push(value)
      used += bytes
    })
  if (pages.length === 1) return [sync]
  return pages.map((entities) => ({
    kind: 'snapshot',
    revision: sync.revision,
    entities,
  }))
}

/** The sync a host's pages make: the last page's revision, and every page's items in order. */
export function mergePages(pages: Sync[]): Sync {
  const first = pages[0]!
  const revision = pages.at(-1)!.revision
  if (first.kind === 'changes')
    return {
      kind: 'changes',
      revision,
      changes: pages.flatMap((page) =>
        page.kind === 'changes' ? page.changes : [],
      ),
    }
  const entities: Record<string, Projected[]> = {}
  for (const page of pages)
    if (page.kind === 'snapshot')
      for (const [name, values] of Object.entries(page.entities))
        (entities[name] ??= []).push(...values)
  return { kind: 'snapshot', revision, entities }
}

const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex')

const all = (
  db: DatabaseSync,
  sql: string,
  ...args: Array<string | number>
): Row[] => db.prepare(sql).all(...args) as Row[]
const one = (
  db: DatabaseSync,
  sql: string,
  ...args: Array<string | number>
): Row | undefined => db.prepare(sql).get(...args) as Row | undefined

/** Settings areas the host needs; anything else stays on the master. */
// `master` is its public origin, which the host's GET /api/v2/node names.
// `cluster` is the offline grace the host and workers act on.
export const publishedSettings = [
  'host',
  'master',
  'signIn',
  'storage',
  'cluster',
] as const

/** The `cluster` setting as stored, else its defaults. */
function clusterValue(db: DatabaseSync): { offlineGraceHours: number } {
  const row = one(db, "SELECT value FROM settings WHERE area='cluster'")
  const stored =
    row == null
      ? undefined
      : (JSON.parse(String(row.value)) as { offlineGraceHours?: unknown })
  return {
    offlineGraceHours:
      typeof stored?.offlineGraceHours === 'number'
        ? stored.offlineGraceHours
        : clusterDefaults.offlineGraceHours,
  }
}

interface Entity {
  /** Every key, for a snapshot. */
  keys(db: DatabaseSync): string[]
  /** The projection of one key, or undefined once it is gone. */
  project(db: DatabaseSync, key: string): Projected | undefined
}

/** The master's view of a setting as the host may hold it (a hook strips what the host must not see). */
export type SettingProjection = (area: string, value: Row) => Row

/** A project's details for its pages on the host, by slug; undefined when unknown. */
export type DetailsProjection = (slug: string) => ProjectDetails | undefined

export function entities(
  setting: SettingProjection,
  details: DetailsProjection = () => undefined,
): Record<string, Entity> {
  return {
    project: {
      keys: (db): string[] =>
        all(db, 'SELECT slug FROM projects').map((row) => String(row.slug)),
      project: (db, slug): Projected | undefined => {
        const row = one(
          db,
          'SELECT id,slug,name,position,enabled,default_branch FROM projects WHERE slug=?',
          slug,
        )
        if (row == null) return undefined
        const shown = details(slug)
        return {
          row: {
            ...row,
            ...(shown == null ? {} : { details: JSON.stringify(shown) }),
          },
          children: {
            project_apps: all(
              db,
              'SELECT app_id,project_id FROM project_apps WHERE project_id=?',
              Number(row.id),
            ),
          },
        }
      },
    },
    // Each run's Masonfile as the master read it, for the host's Masonfile
    // tab: without its text, which can be large; the host fetches each text
    // in its own request (`masonfile.text`), so a sync stays one small message.
    masonfile: {
      keys: (db): string[] =>
        all(db, 'SELECT key FROM masonfiles').map((row) => String(row.key)),
      project: (db, key): Projected | undefined => {
        const row = one(
          db,
          'SELECT key,project_id,commit_sha,file,length(text) AS size FROM masonfiles WHERE key=?',
          key,
        )
        return row == null ? undefined : { row }
      },
    },
    app: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM apps').map((row) => String(row.id)),
      project: (db, id): Projected | undefined => {
        const row = one(
          db,
          'SELECT id,slug,name,position,enabled FROM apps WHERE id=?',
          Number(id),
        )
        if (row == null) return undefined
        // A channel's key is a credential: the host keeps only its digest.
        const channels = all(
          db,
          'SELECT id,app_id,platform,channel_key,formats,enabled FROM channels WHERE app_id=?',
          Number(id),
        ).map((channel) => ({
          ...channel,
          channel_key: digest(String(channel.channel_key)),
        }))
        return { row, children: { channels } }
      },
    },
    build: {
      keys: (db): string[] =>
        all(db, "SELECT id FROM builds WHERE state<>'deleted'").map((row) =>
          String(row.id),
        ),
      project: (db, id): Projected | undefined => {
        const row = one(db, 'SELECT * FROM builds WHERE id=?', Number(id))
        if (row == null || row.state === 'deleted') return undefined
        return {
          row,
          children: {
            build_provisioning: all(
              db,
              'SELECT * FROM build_provisioning WHERE build_id=?',
              Number(id),
            ),
          },
        }
      },
    },
    account: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM accounts').map((row) => String(row.id)),
      project: (db, id): Projected | undefined => {
        const row = one(
          db,
          // Whether they have a password, never the password itself.
          'SELECT id,name,username,email,is_admin,is_tester,disabled,permission_version,created_at,role,open_admission,(password IS NOT NULL) AS has_password FROM accounts WHERE id=?',
          Number(id),
        )
        if (row == null) return undefined
        return {
          row,
          children: {
            account_emails: all(
              db,
              'SELECT account_id,email,position,confirmed FROM account_emails WHERE account_id=? ORDER BY position',
              Number(id),
            ),
            // For this release only: a host still on the previous one reads
            // its any-method address from here, so it keeps provider sign-in
            // for the person's first confirmed email until it updates.
            account_addresses: all(
              db,
              "SELECT account_id,'*' AS method,email FROM account_emails WHERE account_id=? AND confirmed=1 ORDER BY position LIMIT 1",
              Number(id),
            ),
            account_devices: all(
              db,
              'SELECT * FROM account_devices WHERE account_id=?',
              Number(id),
            ),
          },
        }
      },
    },
    group: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM groups').map((row) => String(row.id)),
      project: (db, id): Projected | undefined => {
        const row = one(
          db,
          'SELECT id,name,created_at FROM groups WHERE id=?',
          Number(id),
        )
        if (row == null) return undefined
        return {
          row,
          children: {
            group_apps: all(
              db,
              'SELECT group_id,app_id FROM group_apps WHERE group_id=?',
              Number(id),
            ),
            group_members: all(
              db,
              'SELECT group_id,account_id FROM group_members WHERE group_id=?',
              Number(id),
            ),
          },
        }
      },
    },
    device: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM devices').map((row) => String(row.id)),
      project: (db, id): Projected | undefined => {
        const row = one(db, 'SELECT * FROM devices WHERE id=?', Number(id))
        return row == null ? undefined : { row }
      },
    },
    job: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM jobs').map((row) => String(row.id)),
      project: (db, id): Projected | undefined => {
        const row = one(
          db,
          'SELECT id,project_id,workflow,number,branch,commit_sha,trigger,status,created,started,finished,params,actor,description,graph_key,reason,app_id FROM jobs WHERE id=?',
          id,
        )
        if (row == null) return undefined
        const graph =
          row.graph_key == null
            ? undefined
            : one(
                db,
                'SELECT graph FROM graphs WHERE key=?',
                String(row.graph_key),
              )
        const rest = { ...row }
        delete rest.graph_key
        return {
          // The host has no keys: it shows who requested the run as the master names them.
          row: {
            ...rest,
            // Never a key's whole id off the master.
            actor: shownLabel(String(row.actor ?? '')),
            graph: graph?.graph ?? null,
            requested_by: requesterName(db, String(row.actor ?? '')),
            build_number: reservedBuildNumber(db, id) ?? null,
          },
          children: {
            job_stages: all(
              db,
              // The host shows the node's name, never its fingerprint.
              'SELECT job_id,name,position,kind,status,attempt,(SELECT n.name FROM nodes n WHERE n.fingerprint=job_stages.worker) AS worker,started,finished,reason,output,reused,approval FROM job_stages WHERE job_id=?',
              id,
            ),
            job_steps: all(
              db,
              'SELECT job_id,stage,attempt,id,kind,title,status,ms,log_start,log_end,parent FROM job_steps WHERE job_id=?',
              id,
            ),
            run_artifacts: all(
              db,
              'SELECT job_id,stage,name,kind,size,digest,visible_to,entry,storage_key,created_at,deleting FROM run_artifacts WHERE job_id=?',
              id,
            ),
            run_tests: all(
              db,
              'SELECT job_id,stage,attempt,summary FROM run_tests WHERE job_id=?',
              id,
            ),
          },
        }
      },
    },
    key: {
      keys: (db): string[] =>
        all(db, 'SELECT id FROM api_keys WHERE revoked=0').map((row) =>
          String(row.id),
        ),
      // What the host needs to verify a key for the builds API: its digest
      // (never the token, and not its name), role, scopes, creator, expiry
      // and permission list.
      project: (db, id): Projected | undefined => {
        const row = one(
          db,
          'SELECT id,hash,role,projects,branches,format,creator,expires_at,permissions FROM api_keys WHERE id=? AND revoked=0',
          id,
        )
        return row == null ? undefined : { row }
      },
    },
    setting: {
      keys: (): string[] => [...publishedSettings],
      project: (db, area): Projected | undefined => {
        if (!(publishedSettings as readonly string[]).includes(area))
          return undefined
        const row = one(db, 'SELECT value FROM settings WHERE area=?', area)
        if (row == null) return undefined
        let value = JSON.parse(String(row.value)) as Row
        // A host one release behind reads the grace from `host`.
        if (area === 'host') value = { ...value, ...clusterValue(db) }
        return {
          row: {
            area,
            value: JSON.stringify(setting(area, value)),
          },
        }
      },
    },
  }
}

/** How long change rows are kept; a host further behind gets a snapshot. */
export const KEEP_MS = 7 * 24 * 60 * 60 * 1000

/** The master's change log, read by the host's sync. */
export class Changes {
  readonly entities: Record<string, Entity>
  constructor(
    private readonly master: MasterDatabase,
    setting: SettingProjection,
    details?: DetailsProjection,
  ) {
    this.entities = entities(setting, details)
  }

  revision(): number {
    return Number(
      (
        this.master.db
          .prepare('SELECT COALESCE(MAX(revision),0) n FROM change_log')
          .get() as { n: number }
      ).n,
    )
  }

  /**
   * How many changes a host at revision `from` lacks at revision `to`. They
   * are counted, as a restored master's log starts far above the old one's.
   */
  behind(from: number, to: number): number {
    return Number(
      this.master.db
        .prepare(
          'SELECT COUNT(*) n FROM change_log WHERE revision>? AND revision<=?',
        )
        .get(from, to)!.n,
    )
  }

  /** The projection of one entity, as a host would store it. */
  projection(entity: string, key: string): Projected | undefined {
    return this.project(entity, key)
  }

  private project(entity: string, key: string): Projected | undefined {
    const known = this.entities[entity]
    if (known == null) return undefined
    return known.project(this.master.db, key)
  }

  /**
   * Everything after `revision`: the changes, each projected as it is now
   * (later writes to the same key collapse into one), or a snapshot when the
   * host is new or the log was compacted past it.
   */
  since(revision: number): Sync {
    const db = this.master.db
    return this.master.transaction(() => {
      const current = this.revision()
      const oldest = Number(
        (
          db
            .prepare('SELECT COALESCE(MIN(revision),0) n FROM change_log')
            .get() as { n: number }
        ).n,
      )
      if (
        revision <= 0 ||
        revision > current ||
        (oldest > 0 && revision < oldest - 1)
      )
        return this.snapshot(current)
      const rows = db
        .prepare(
          'SELECT revision,entity,key,operation FROM change_log WHERE revision>? ORDER BY revision',
        )
        .all(revision) as Array<{
        revision: number
        entity: string
        key: string
        operation: 'put' | 'delete'
      }>
      const latest = new Map<string, (typeof rows)[number]>()
      for (const row of rows) {
        if (this.entities[row.entity] == null) continue
        const id = `${row.entity}\u0000${row.key}`
        latest.delete(id)
        latest.set(id, row)
      }
      const changes: Change[] = []
      for (const row of latest.values()) {
        const value =
          row.operation === 'delete'
            ? undefined
            : this.project(row.entity, row.key)
        changes.push({
          revision: Number(row.revision),
          entity: row.entity,
          key: row.key,
          operation: value == null ? 'delete' : 'put',
          ...(value == null ? {} : { value }),
        })
      }
      return { kind: 'changes', revision: current, changes }
    })
  }

  snapshot(revision = this.revision()): Sync {
    const db = this.master.db
    const out: Record<string, Projected[]> = {}
    for (const [name, entity] of Object.entries(this.entities))
      out[name] = entity.keys(db).flatMap((key) => {
        const value = entity.project(db, key)
        return value == null ? [] : [value]
      })
    return { kind: 'snapshot', revision, entities: out }
  }

  /** Drops change rows older than seven days. */
  compact(now = this.master.now()): number {
    return Number(
      this.master.db
        .prepare('DELETE FROM change_log WHERE at<?')
        .run(now - KEEP_MS).changes,
    )
  }
}
