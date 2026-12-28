// The Test devices page's VMs tab, on the master: the test machines running
// now, each with its purpose, provider, size, state, how long it has run and
// when its time ends, and what they cost an hour together. A viewer with
// testMachines.manage sees every one, anyone else the ones they started,
// from the page or with their own API keys. It only shows them, and reads
// them again every few seconds. A row grows in and collapses inside its
// cells (`useLeaving`, `RevealRow`); a state, the count and the sum fade in
// place; the list and the empty state cross-fade. A read that fails later
// keeps the list, with why and a Retry growing in above it.
import { memo, type JSX } from 'react'
import {
  asTestMachines,
  TEST_MACHINES_PATH,
  type TestMachine,
  type TestMachineState,
} from '../../../shared/api/testMachines.js'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { usePolled } from '../../hooks/usePolled.js'
import { useShell } from '../../layout/ShellContext.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { Resize, Reveal, RevealRow, useLeaving } from '../../ui/Grow.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { CardError, Shifting } from '../admin/nodes/parts.js'
import { dollars } from '../admin/nodes/poolProviders.js'
import { duration } from './DevicesTab.js'

/** Where the VMs are cards: the narrow shell, and any window too small for the table's six columns. */
export const VM_CARDS = `${NARROW}, (max-width: 51.99em)`

/** How long after each answer the VMs are read again. */
export const vmsPoll = { ms: 5_000 }

/** Each state as a pill: a key of the status table, and the word when it is another. */
const STATES: Record<TestMachineState, { status: string; label?: string }> = {
  creating: { status: 'creating' },
  initializing: { status: 'setting_up' },
  ready: { status: 'ready' },
  'init-failed': { status: 'error', label: 'Init failed' },
  snapshotting: { status: 'busy', label: 'Snapshotting' },
  restoring: { status: 'busy', label: 'Restoring' },
  destroying: { status: 'removing' },
  destroyed: { status: 'removed' },
}

/** The provider as the page names it: a VM on one of the cluster's own hosts is on a `VM host`. */
function providerOf(provider: string): string {
  const [name = '', account = ''] = provider.split(' ')
  if (account.startsWith('host:')) return 'VM host'
  return name === 'digitalocean' ? 'DigitalOcean' : name
}

/** What one VM's row or card shows, all text, so it renders again only when that changes. */
interface Shown {
  id: string
  purpose: string
  provider: string
  region: string
  size: string
  state: TestMachineState
  running: string
  endsIn: string
}

/** A machine as its row shows it at `now`; a time already past is `0 m`. */
const shownAt = (machine: TestMachine, now: number): Shown => ({
  id: machine.id,
  purpose: machine.purpose,
  provider: providerOf(machine.provider),
  region: machine.region,
  size: machine.size,
  state: machine.state,
  running: duration(now - machine.createdAt),
  endsIn: duration(machine.expiresAt - now),
})

/** A row's text, whether it is there or leaving, and what to call once it has left. */
type VmProps = Shown & { present: boolean; onClosed: () => void }

/** The state's pill, fading into the next one. */
function State({ state }: { state: TestMachineState }): JSX.Element {
  return (
    <Resize axis="width">
      <span key={state} className="m-arrive">
        <StatusPill quiet {...STATES[state]} />
      </span>
    </Resize>
  )
}

/** A value with a second line under it: a machine's name over its ID, or plain text. */
function Lines({
  first,
  second,
  name = false,
}: {
  first: string
  second: string
  name?: boolean
}): JSX.Element {
  return (
    <span className="m-testdevices__text">
      {name ? (
        <>
          <strong className="m-wrap-any">{first}</strong>
          <code>{second}</code>
        </>
      ) : (
        <>
          <span className="m-wrap-any">{first}</span>
          <span className="m-list__sub">{second}</span>
        </>
      )}
    </span>
  )
}

const VmRow = memo(function VmRow({
  present,
  onClosed,
  ...vm
}: VmProps): JSX.Element {
  return (
    <RevealRow
      data-vm={vm.id}
      open={present}
      onClosed={onClosed}
      cells={[
        { content: <Lines first={vm.purpose} second={vm.id} name /> },
        { content: <Lines first={vm.provider} second={vm.region} /> },
        {
          content: <span className="m-t-mono-sm m-secondary">{vm.size}</span>,
        },
        { content: <State state={vm.state} /> },
        { content: vm.running },
        { content: vm.endsIn },
      ]}
    />
  )
})

const VmCard = memo(function VmCard({
  present,
  onClosed,
  ...vm
}: VmProps): JSX.Element {
  return (
    <li className="m-testdevices__item" data-vm={vm.id}>
      <Reveal open={present} onClosed={onClosed}>
        <div className="m-testdevices__card">
          <Lines first={vm.purpose} second={vm.id} name />
          <dl className="m-kv m-kv--sm">
            <dt>Provider</dt>
            <dd>
              {vm.provider} · {vm.region}
            </dd>
            <dt>Size</dt>
            <dd className="m-t-mono-sm">{vm.size}</dd>
            <dt>State</dt>
            <dd>
              <State state={vm.state} />
            </dd>
            <dt>Running</dt>
            <dd>{vm.running}</dd>
            <dt>Ends in</dt>
            <dd>{vm.endsIn}</dd>
          </dl>
        </div>
      </Reveal>
    </li>
  )
})

/** The VMs as a table, or as cards on a small window. */
function VmList({ vms }: { vms: readonly Shown[] }): JSX.Element {
  const narrow = useMedia(VM_CARDS)
  const rows = useLeaving(vms, (vm) => vm.id)
  if (narrow)
    return (
      <ul className="m-testdevices__cards" aria-label="VMs">
        {rows.map(({ key, item, present, onClosed }) => (
          <VmCard key={key} {...item} present={present} onClosed={onClosed} />
        ))}
      </ul>
    )
  return (
    <div className="m-table-wrap">
      <table className="m-table m-testdevices__vms" aria-label="VMs">
        <colgroup>
          <col />
          {['provider', 'size', 'state', 'time', 'time'].map((name, at) => (
            <col key={at} className={`m-testdevices__vm${name}`} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Purpose</th>
            <th scope="col">Provider</th>
            <th scope="col">Size</th>
            <th scope="col">State</th>
            <th scope="col">Running</th>
            <th scope="col">Ends in</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, item, present, onClosed }) => (
            <VmRow key={key} {...item} present={present} onClosed={onClosed} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function VmsTab(): JSX.Element {
  const { session } = useShell()
  const every = session.permissions.includes('testMachines.manage')
  const read = usePolled(
    `${TEST_MACHINES_PATH}?live=1${every ? '&all=1' : ''}`,
    asTestMachines,
    { everyMs: vmsPoll.ms },
  )
  const machines = read.data
  const now = Date.now()
  const hourly = (machines ?? []).reduce((sum, vm) => sum + vm.priceHourly, 0)
  let kind: 'failed' | 'loading' | 'empty' | 'list' = 'list'
  if (machines == null) kind = read.error == null ? 'loading' : 'failed'
  else if (machines.length === 0) kind = 'empty'
  return (
    <section className="m-card" aria-label="VMs">
      <header className="m-card__header">
        <div className="m-list__main">
          <h2 className="m-t-title3">VMs</h2>
          <span className="m-list__sub">
            {every
              ? 'Every VM the cluster is running for tests.'
              : 'The VMs you started.'}{' '}
            Each is removed when its time ends.
          </span>
        </div>
        <p
          className="m-list__sub m-testdevices__sum"
          data-shown={kind === 'list' ? '' : undefined}
        >
          <Shifting value={machines?.length ?? 0} /> running ·{' '}
          <Shifting value={dollars(hourly)} /> an hour
        </p>
      </header>
      <Reveal open={machines != null && read.error != null}>
        {read.error != null && (
          <CardError
            what="The VMs"
            message={read.error.message}
            retry={read.reload}
          />
        )}
      </Reveal>
      <Resize>
        <div key={kind} className="m-swap">
          {kind === 'list' && (
            <VmList vms={(machines ?? []).map((vm) => shownAt(vm, now))} />
          )}
          {kind === 'empty' && (
            <EmptyState
              icon="dns"
              title={every ? 'No VMs are running.' : 'You have no VMs running.'}
            />
          )}
          {kind === 'failed' && (
            <EmptyState icon="error" tone="danger" title="The VMs did not load">
              {read.error?.message}
            </EmptyState>
          )}
          {kind === 'loading' && (
            <p className="m-card__body m-secondary">Loading VMs…</p>
          )}
        </div>
      </Resize>
    </section>
  )
}
