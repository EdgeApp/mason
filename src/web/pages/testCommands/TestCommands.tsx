// Test commands: one device's (or one node's) device-command records,
// newest first, kept current while the table is scrolled to its top. The
// Test devices page's Test commands tab (TestCommandsTab) shows it;
// TestCommandsPage serves it alone at /test-devices/commands, on the master
// and the host, for the addresses that link there.
import { useCallback, useEffect, type JSX } from 'react'
import { asDeviceCommandRecord, logsPath } from '../../../shared/api/logs.js'
import { usePageHidden, useShownAgain } from '../../hooks/usePolled.js'
import { useShell } from '../../layout/ShellContext.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { CommandTable, useLogPages } from '../logs/records.js'

/** How often the table reads its first page again, while at the top. */
export const REFRESH_MS = 5000

/**
 * Device commands filtered by `device` and `node`, refreshed every
 * `every` ms (5 s) while the page is scrolled to its top, only the first
 * page is shown and no page is loading. Nothing is refreshed while the browser
 * hides the page; when it shows again, that first page is read at once.
 * Without `audit.read` it shows why it shows nothing.
 */
export function TestCommands({
  device,
  node,
  every = REFRESH_MS,
}: {
  device?: string | undefined
  node?: string | undefined
  every?: number
}): JSX.Element {
  const { session } = useShell()
  const allowed =
    session.permissions.includes('audit.read') &&
    session.permissions.includes('testDevices.read')
  const pages = useLogPages(
    allowed ? logsPath('device-commands', { device, node }) : null,
    asDeviceCommandRecord,
  )
  const { refresh, pages: shown, loading } = pages
  const hidden = usePageHidden()
  const refreshAtTop = useCallback(() => {
    if (allowed && window.scrollY === 0 && shown <= 1 && !loading) refresh()
  }, [allowed, refresh, shown, loading])
  useShownAgain(hidden, refreshAtTop)
  useEffect(() => {
    if (!allowed || hidden) return undefined
    const timer = setInterval(refreshAtTop, every)
    return (): void => clearInterval(timer)
  }, [allowed, hidden, every, refreshAtTop])
  if (!allowed)
    return (
      <section className="m-card">
        <EmptyState
          icon="lock"
          title="Test commands are for managers and admins"
        >
          Your role is {session.role}: reading the audit log needs audit.read.
        </EmptyState>
      </section>
    )
  return (
    <CommandTable
      pages={pages}
      linkFlows={false}
      label="Test commands"
      empty={
        device != null
          ? `No commands on ${device} in the last 30 days.`
          : 'No device commands in the last 30 days.'
      }
    />
  )
}
