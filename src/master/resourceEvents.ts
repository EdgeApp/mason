import type { AuditEntry, MasterDatabase } from './database.js'

/** Whether an audit action is a resource event the master's system log carries. */
export const isResourceEvent = (action: string): boolean =>
  action.startsWith('testStorage.') ||
  action.startsWith('addressPair.') ||
  action.startsWith('testSnapshot.') ||
  action === 'testMachine.restore'

/**
 * An `audited` listener that writes one master system-log line,
 * `<action> <target> by <via>`, per committed test-storage, address-pair
 * and snapshot audit row and `testMachine.restore`. The row is written
 * inside a transaction that may still roll back, so the line waits for
 * the turn to end and is written only when the same row (rowid, action,
 * target and time) is still there: a rolled-back row writes nothing, even
 * when a later insert has taken its rowid. The audit row stays the record.
 */
export function resourceEventLines(
  database: MasterDatabase,
  log: (line: string) => void,
): (entry: AuditEntry) => void {
  return (entry): void => {
    if (!isResourceEvent(entry.action)) return
    setImmediate(() => {
      let kept: boolean
      try {
        kept =
          database.db
            .prepare(
              'SELECT 1 FROM audit WHERE rowid=? AND action=? AND target=? AND at=?',
            )
            .get(entry.rowid, entry.action, entry.target, entry.at) != null
      } catch {
        // The database closed with the master: nothing more is logged.
        return
      }
      if (kept) log(`${entry.action} ${entry.target} by ${entry.actor}`)
    })
  }
}
