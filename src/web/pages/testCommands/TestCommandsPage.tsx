// /test-devices/commands, on the master and the host: Test commands alone,
// filtered by the address's `device` and `node`. The Test devices page shows
// the same table as its Test commands tab; this route stays for the links
// made to it.
import type { JSX } from 'react'
import { useSearchParams } from 'react-router'
import { Page } from '../../layout/Page.js'
import { TestCommands } from './TestCommands.js'

/** The Test commands route: the component, filtered from the query. */
export function TestCommandsPage(): JSX.Element {
  const [params] = useSearchParams()
  const device = params.get('device') ?? undefined
  const node = params.get('node') ?? undefined
  return (
    <Page
      crumbs={[{ label: 'Test commands' }]}
      title="Test commands"
      description={
        device != null
          ? `Every command ${device} ran, newest first.`
          : 'Every command a test device ran, newest first.'
      }
    >
      <TestCommands device={device} node={node} />
    </Page>
  )
}
