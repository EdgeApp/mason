// The Test devices page's Test commands tab, on the master and the host:
// P7's TestCommands filtered by the page's `?device=` and `?node=`, which a
// device row's Commands link sets. With neither it shows every record.
import type { JSX } from 'react'
import { useSearchParams } from 'react-router'
import { TestCommands } from '../testCommands/TestCommands.js'

export function TestCommandsTab(): JSX.Element {
  const [params] = useSearchParams()
  return (
    <TestCommands
      device={params.get('device') ?? undefined}
      node={params.get('node') ?? undefined}
    />
  )
}
