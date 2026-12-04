// The Test devices page's Test commands tab, on the master and the host:
// P7's TestCommands filtered by the page's `?device=` and `?node=`, which a
// device row's Commands link sets. With neither it shows every record; with
// either, a chip names the filter and clears it back to `?tab=commands`.
import type { JSX } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Icon } from '../../ui/Icon.js'
import { TestCommands } from '../testCommands/TestCommands.js'

export function TestCommandsTab(): JSX.Element {
  const [params] = useSearchParams()
  const device = params.get('device') ?? undefined
  const node = params.get('node') ?? undefined
  const filter = [device, node != null ? `on ${node}` : undefined]
    .filter((part) => part != null)
    .join(' ')
  return (
    <div className="m-stack">
      {filter !== '' && (
        <div className="m-row">
          <span>Only the commands {filter} ran.</span>
          <Link
            className="m-chip m-chip--accent m-chip--remove"
            to="?tab=commands"
            aria-label={`Show every device's commands, not only ${filter}`}
          >
            <Icon name="filter_list" />
            {filter}
            <Icon name="close" />
          </Link>
        </div>
      )}
      <TestCommands device={device} node={node} />
    </div>
  )
}
