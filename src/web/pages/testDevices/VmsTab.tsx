// The Test devices page's VMs tab, on the master: the test machines running
// now, each with its purpose, provider, size, state, how long it has run, how
// busy it is as its monitor last said, and when its time ends, with how long
// it has been idle; and what they cost an hour together. A viewer with
// testMachines.manage sees every one, anyone else the ones they started,
// from the page or with their own API keys. It only shows them, and reads
// them again every few seconds. A row grows in and collapses inside its
// cells (`useLeaving`, `RevealRow`); a state, a figure, a time, the count and
// the sum fade in place, and a line under one grows in and collapses; the
// list and the empty state cross-fade, and so does another reason why the
// first read failed. A read that fails later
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
import {
  Cpu,
  Figure,
  Lines,
  Memory,
  monitorFigures,
  Network,
  Second,
  type Figures,
} from '../admin/nodes/monitor.js'
import { CardError, Shifting, SwapText } from '../admin/nodes/parts.js'
import { dollars } from '../admin/nodes/poolProviders.js'
import { duration } from './DevicesTab.js'

/** Where the VMs are cards: the narrow shell, and any window too small for the table's nine columns beside the sidebar. */
export const VM_CARDS = `${NARROW}, (max-width: 79.99em)`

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

/**
 * What one VM's row or card shows, all text, so it renders again only when
 * that changes. It has no figures before the first reading, on macOS, after a
 * failed one and while a snapshot or restore holds it.
 */
interface Shown extends Figures {
  id: string
  purpose: string
  provider: string
  region: string
  size: string
  state: TestMachineState
  running: string
  /** Absent while it is being removed: its time no longer ends it. */
  endsIn?: string
  /** How long it has been idle; absent under `IDLE_SHOWN_MS`. */
  idle?: string
  /** How many idle minutes its pool gives it. */
  idleOf?: string
}

const MINUTE_MS = 60_000

/** A VM is called idle from here on: every VM is quiet between two readings. */
const IDLE_SHOWN_MS = 2 * MINUTE_MS

/** What a machine's last reading says; nothing without one, once a later one has failed, or while it is not up to be read. */
function figuresOf({
  state,
  monitor,
  monitorError,
  memoryGb,
}: TestMachine): Figures {
  if (state !== 'ready' && state !== 'init-failed') return {}
  if (monitorError != null) return { error: monitorError }
  return monitor == null ? {} : monitorFigures(monitor, memoryGb)
}

/** How long a machine has been idle at `now`, and of how long its pool gives it. */
export function idleOf(
  { idleSince, idleEndsAt }: Pick<TestMachine, 'idleSince' | 'idleEndsAt'>,
  now: number,
): Pick<Shown, 'idle' | 'idleOf'> {
  if (idleSince == null || now - idleSince < IDLE_SHOWN_MS) return {}
  const minutes = Math.floor((now - idleSince) / MINUTE_MS)
  return idleEndsAt == null
    ? { idle: duration(minutes * MINUTE_MS) }
    : {
        idle: `${minutes} m`,
        idleOf: String(Math.round((idleEndsAt - idleSince) / MINUTE_MS)),
      }
}

/** A machine as its row shows it at `now`; a time already past is `0 m`. */
export const shownAt = (machine: TestMachine, now: number): Shown => ({
  id: machine.id,
  purpose: machine.purpose,
  provider: providerOf(machine.provider),
  region: machine.region,
  size: machine.size,
  state: machine.state,
  running: duration(now - machine.createdAt),
  ...(machine.state !== 'destroying' && {
    endsIn: duration(machine.expiresAt - now),
  }),
  ...idleOf(machine, now),
  ...figuresOf(machine),
})

/** A row's text, whether it is there or leaving, and what to call once it has left. */
type VmProps = Shown & { present: boolean; onClosed: () => void }

/** The state's pill, fading into the next one. */
function State({ state }: { state: TestMachineState }): JSX.Element {
  return (
    <Resize axis="width" className="m-testdevices__state">
      <span key={state} className="m-arrive">
        <StatusPill quiet {...STATES[state]} />
      </span>
    </Resize>
  )
}

const EndsIn = ({ vm }: { vm: Shown }): JSX.Element => (
  <Lines
    first={<Figure value={vm.endsIn} />}
    second={
      <Second shown={vm.idle != null}>
        Idle <Shifting value={vm.idle ?? ''} />
        {vm.idleOf != null && ' '}
        <Shifting value={vm.idleOf == null ? '' : `of ${vm.idleOf}`} />
      </Second>
    }
  />
)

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
        {
          content: (
            <Lines
              first={vm.provider}
              // In a line of its own, as high as the ones in a `Second`.
              second={
                <span>
                  <span className="m-list__sub">{vm.region}</span>
                </span>
              }
            />
          ),
        },
        {
          content: <span className="m-t-mono-sm m-secondary">{vm.size}</span>,
        },
        { content: <State state={vm.state} /> },
        { content: <Shifting value={vm.running} /> },
        { content: <Cpu figures={vm} /> },
        { content: <Memory figures={vm} /> },
        { content: <Network figures={vm} /> },
        { content: <EndsIn vm={vm} /> },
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
            <dd>
              <Shifting value={vm.running} />
            </dd>
            <dt>CPU</dt>
            <dd>
              <Cpu figures={vm} />
            </dd>
            <dt>Memory</dt>
            <dd>
              <Figure value={vm.memory} name={vm.memoryName} error={vm.error} />
            </dd>
            <dt>Disk</dt>
            <dd>
              <Figure value={vm.disk} error={vm.error} />
            </dd>
            <dt>Network</dt>
            <dd>
              <Network figures={vm} />
            </dd>
            <dt>Ends in</dt>
            <dd>
              <EndsIn vm={vm} />
            </dd>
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
          {[
            'provider',
            'size',
            'state',
            'running',
            'cpu',
            'memory',
            'network',
            'ends',
          ].map((name, at) => (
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
            <th scope="col">CPU</th>
            <th scope="col">Memory</th>
            <th scope="col">Network</th>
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
            {every ? 'Currently' : 'Your'} active Tester VMs from the cloud
            pools. Each is a temporary VM, which is removed when idle or when
            its time ends.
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
            <EmptyState
              icon="error"
              tone="danger"
              title="The VMs did not load"
              detail={
                <SwapText text={read.error?.message ?? ''}>
                  <p>{read.error?.message}</p>
                </SwapText>
              }
            />
          )}
          {kind === 'loading' && (
            <p className="m-card__body m-secondary">Loading VMs…</p>
          )}
        </div>
      </Resize>
    </section>
  )
}
