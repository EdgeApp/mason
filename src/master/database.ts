import type { DatabaseSync } from 'node:sqlite'
import type { Actor } from './roles.js'
import { migrateMaster } from './schema.js'

/**
 * Audited actions that are not settings edits, so they do not back up
 * before the half-hourly tick: runs, sign-ins, a discovery run, the Apple
 * sign-in's code steps, holder sessions' ends, address pairs' claims, releases,
 * detaches and DNS fixes (half-hourly state), and a browser's pop-ups turned
 * on or off. An entry ending in `.` names every action under it.
 */
export const NOT_EDITS: readonly string[] = [
  'run.',
  'session.',
  'project.discover',
  'apple.resend',
  'apple.code',
  'testMachine.',
  'holder.',
  'ssh.session',
  'addressPair.claim',
  'addressPair.release',
  'addressPair.detach',
  'addressPair.dnsFix',
  'testSnapshot.',
  'push.on',
  'push.off',
]

/** One audit row as `audit()` wrote it: its rowid, `via`, action, target and time. */
export interface AuditEntry {
  rowid: number
  /** The actor's label (`via`). */
  actor: string
  action: string
  target: string
  at: number
}

const isEdit = (action: string): boolean =>
  !NOT_EDITS.some((entry) =>
    entry.endsWith('.') ? action.startsWith(entry) : action === entry,
  )

/** The master's database: migrations, transactions, audit and change log. */
export class MasterDatabase {
  constructor(
    readonly db: DatabaseSync,
    readonly now: () => number = Date.now,
  ) {
    migrateMaster(db)
  }
  transaction<T>(body: () => T): T {
    if (this.db.isTransaction) return body()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = body()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      // A full disk ends the transaction by itself; a rollback would then throw in place of the error.
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  audit(actor: Actor, action: string, target: string): void {
    const at = this.now()
    const rowid = Number(
      this.db
        .prepare(
          'INSERT INTO audit(actor,action,target,at,via) VALUES(?,?,?,?,?)',
        )
        .run(actor.accountId ?? null, action, target, at, actor.label)
        .lastInsertRowid,
    )
    if (isEdit(action)) this.edited()
    const entry: AuditEntry = { rowid, actor: actor.label, action, target, at }
    for (const listener of this.audited)
      try {
        listener(entry)
      } catch (error) {
        console.error(
          `An audit listener failed on ${action}: ${(error as Error)?.message ?? String(error)}`,
        )
      }
  }
  /**
   * Called after each audit row's insert, in its turn and inside its
   * transaction, which may still roll back: a listener that acts on the
   * row checks it is still there once the turn is over.
   */
  readonly audited = new Set<(entry: AuditEntry) => void>()
  /** Called after each settings edit, in the edit's turn and transaction; the master backs up from here. */
  readonly edits = new Set<() => void>()
  /**
   * Tells the listeners a settings edit was written. A listener that throws
   * is logged: an edit never fails because of its backup.
   */
  edited(): void {
    for (const listener of this.edits)
      try {
        listener()
      } catch (error) {
        console.error(
          `A settings edit could not schedule its backup: ${(error as Error)?.message ?? String(error)}`,
        )
      }
  }
  /** Called after each recorded change, in the master's process. */
  readonly listeners = new Set<
    (entity: string, key: string, operation: 'put' | 'delete') => void
  >()
  /** Records a replicated write for the host's cache. */
  change(
    entity: string,
    key: string | number,
    operation: 'put' | 'delete' = 'put',
  ): void {
    this.db
      .prepare(
        'INSERT INTO change_log(entity,key,operation,at) VALUES(?,?,?,?)',
      )
      .run(entity, String(key), operation, this.now())
    for (const listener of this.listeners)
      listener(entity, String(key), operation)
  }
  /** Whether a local admin exists, which locks the master's setup. */
  configured(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM accounts WHERE role='admin' AND password IS NOT NULL AND disabled=0 LIMIT 1",
        )
        .get() != null
    )
  }
}
