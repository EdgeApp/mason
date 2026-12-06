import type { LogService } from './ingest.js'
import {
  LogReadError,
  type LogStore,
  type LogStoreStatus,
  type Page,
  type SystemLogSource,
} from './store.js'

// The seam LogShipping drives. The master runs it over P7's LogService
// (logServiceHost: its useStore and useSystemSource, D3); detachedLogHost(),
// which holds no records, is for tests that need no logs.

/** What the master's own process and every linked node are told about system lines. */
export interface LogFlags {
  /** Whether system lines are written to the outbox and shipped. */
  system: boolean
  /** The short local tail, MiB, while shipping is on. */
  tailMb: number
}

export interface LogHost {
  /** The store the drain writes to now. */
  current(): LogStore
  /** P7's LocalLogStore. */
  local(): LogStore
  /** Swaps the store between drain turns (P7's useStore). */
  useStore(store: LogStore): void
  /** The system-log source GET /api/v2/logs/system reads now; its kind is /logs/status's systemSource (D3, D5). */
  systemSource(): SystemLogSource
  /** P7's LinkSystemLogSource, the read of each node over the link. */
  linkSource(): SystemLogSource
  /** Swaps the system-log source at once (P7's LogService.useSystemSource, D3). */
  useSystemSource(source: SystemLogSource): void
  /** Resolves once the drain has finished its turn and will start no other until resume(). */
  pause(): Promise<void>
  /** Ends a pause. The drain starts held: it takes no turn until the first resume(), which LogShipping.start() makes. */
  resume(): void
  /**
   * logs.configure to every linked node, now and on each link up; P8 appends
   * tailMb. The master's own process gets the same flags from LogShipping
   * through onLogConfigure, not through this (no link hop).
   */
  configureNodes(flags: LogFlags): void
  /**
   * Empties device_commands and ssh_sessions in batches, stopping between
   * two once `cancelled()` (a disconnect has put the local store back in
   * use); their pages stay free for reuse.
   */
  clearLocal(cancelled?: () => boolean): Promise<void>
  /**
   * The master's queue: rows and UTF-8 bytes of `data` in its log_outbox,
   * read from running totals (the outbox's, or a fake's QueueTotal), so a
   * call runs no query.
   */
  queue(): { rows: number; bytes: number }
  /** Durable state that is not configuration (P7's log_meta). */
  meta: {
    get(key: string): string | undefined
    set(key: string, value: string | undefined): void
  }
}

/** The local store's fixed retention, days. */
export const LOCAL_RETENTION_DAYS = 30

/** A local store that holds nothing: every read is an empty page. */
function emptyLocalStore(): LogStore {
  const empty = async <T>(): Promise<Page<T>> => ({ records: [] })
  return {
    kind: 'local',
    write: async (): Promise<void> => undefined,
    deviceCommands: empty,
    sshSessions: empty,
    prune: async (): Promise<number> => 0,
    status: async (): Promise<LogStoreStatus> => ({
      store: 'local',
      retentionDays: LOCAL_RETENTION_DAYS,
      counts: { deviceCommands: 0, sshSessions: 0 },
    }),
    close: async (): Promise<void> => undefined,
  }
}

/** The host a master runs with until J2 passes P7's LogService. */
export interface DetachedLogHost extends LogHost {
  /** The flags configureNodes was last given. */
  flags(): LogFlags | undefined
}

/**
 * A LogHost with no records behind it: its local store answers empty pages,
 * its link source answers 503 (no node is linked for logs in this build),
 * the drain has nothing to move, and meta lives in memory. A master on it
 * connects, installs the templates and the policy, copies nothing and
 * reports itself connected; after a restart it runs the (idempotent) switch
 * again.
 */
export function detachedLogHost(): DetachedLogHost {
  const local = emptyLocalStore()
  const link: SystemLogSource = {
    kind: 'link',
    lines: async (query): Promise<Page<never>> => {
      throw new LogReadError(503, `node ${query.node} is not connected`)
    },
  }
  let store: LogStore = local
  let source: SystemLogSource = link
  let flags: LogFlags | undefined
  const meta = new Map<string, string>()
  return {
    current: () => store,
    local: () => local,
    useStore: (next): void => {
      store = next
    },
    systemSource: () => source,
    linkSource: () => link,
    useSystemSource: (next): void => {
      source = next
    },
    pause: async (): Promise<void> => undefined,
    resume: (): void => undefined,
    configureNodes: (next): void => {
      flags = { ...next }
    },
    flags: () => flags,
    clearLocal: async (): Promise<void> => undefined,
    queue: () => ({ rows: 0, bytes: 0 }),
    meta: {
      get: (key) => meta.get(key),
      set: (key, value): void => {
        if (value == null) meta.delete(key)
        else meta.set(key, value)
      },
    },
  }
}

/**
 * The master's LogHost: P7's LogService. Its drain is held from now until
 * LogShipping's start() resumes it, so no record reaches a store before the
 * store in use is chosen. `linkSource` is the source the service was given
 * at the start, which LogShipping returns to when it leaves OpenSearch.
 * LogShipping's durable state is kept in `logs.sqlite`'s `log_meta`, under
 * `shipping:`.
 */
export function logServiceHost(
  logs: LogService,
  options: { linkSource: SystemLogSource },
): LogHost {
  logs.drain.hold()
  return {
    current: (): LogStore => logs.activeStore(),
    local: (): LogStore => logs.local,
    useStore: (store): void => logs.useStore(store),
    systemSource: (): SystemLogSource =>
      logs.activeSystemSource() ?? options.linkSource,
    linkSource: (): SystemLogSource => options.linkSource,
    useSystemSource: (source): void => logs.useSystemSource(source),
    pause: async (): Promise<void> => await logs.drain.pause(),
    resume: (): void => logs.drain.resume(),
    configureNodes: (flags): void =>
      logs.setShipping(flags.system, flags.tailMb),
    clearLocal: async (cancelled): Promise<void> =>
      await logs.local.clear(cancelled),
    // Both from the outbox's running totals: no query per call.
    queue: (): { rows: number; bytes: number } => ({
      rows: logs.outbox.rows(),
      bytes: logs.outbox.bytes(),
    }),
    meta: {
      get: (key): string | undefined => logs.outbox.meta(`shipping:${key}`),
      set: (key, value): void => {
        if (value == null) logs.outbox.deleteMeta(`shipping:${key}`)
        else logs.outbox.setMeta(`shipping:${key}`, value)
      },
    },
  }
}
