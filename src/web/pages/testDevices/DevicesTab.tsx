// The Test devices page's Devices tab, on the master and the host: every
// device the cluster shares, with its type, its node, its current lease
// (the holder's name, the label, the time left) and its upcoming
// reservations; cards on a narrow screen. A shared phone on a Mason node
// shows its preparation (preparing, not ready, no address) or its Wi-Fi
// address with its age. It follows the engine's events (live.ts). A viewer
// with testDevices.lease leases a free device, releases and views their
// own; testDevices.manage ends another's lease and retries a phone's
// preparation. A physical phone is restarted, after a confirmation that says
// what its passcode means for it, by its lease's holder or, while nobody
// holds it, by a manager; a line under the chip of a phone that is not ready
// says how its last restart ended. "Open node" opens a worker's own page
// through a device ticket. The page's address filters the list (filter.ts);
// the funnel's sheet and the chips change it (DeviceFilter.tsx). A device's
// lease state (device.ts) decides its Current lease cell, its Lease button
// and its lease filter alike. What changes on a showing row moves: rows grow
// in and collapse, and a cell's old content cross-fades with the new.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react'
import { asUnknown } from 'cleaners'
import { Link, useSearchParams } from 'react-router'
import {
  asDevicePrepareAnswer,
  asDeviceRestartAnswer,
  asDeviceWorkers,
  asEngineDevices,
  asEngineLeaseAnswer,
  asEngineLeases,
  asPrincipalNames,
  BROWSER_FEATURE_LABELS,
  DEVICE_WORKERS_PATH,
  PRINCIPALS_PATH,
  TEST_DEVICES_API,
  type DevicePrep,
  type EngineDevice,
  type EngineHold,
  type EngineLease,
} from '../../../shared/api/testDevices.js'
import { useApi } from '../../api/context.js'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { usePageHidden, useShownAgain } from '../../hooks/usePolled.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { useShell } from '../../layout/ShellContext.js'
import { Alert } from '../../ui/Alert.js'
import { Button, buttonClass } from '../../ui/Button.js'
import { Card } from '../../ui/Card.js'
import { Chip } from '../../ui/Chip.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { TextInput } from '../../ui/Field.js'
import {
  KeyedGroup,
  Resize,
  Reveal,
  RevealRow,
  useLeaving,
} from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import type { IconName } from '../../ui/icons.js'
import { Sheet } from '../../ui/Sheet.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { useToast } from '../../ui/Toast.js'
import {
  hasAddress,
  isConnected,
  isPhone,
  isRestarting,
  leaseState,
  nodeOf,
  typeOf,
  type LeaseState,
} from './device.js'
import {
  DeviceCount,
  FilterChips,
  FilterSheet,
  Funnel,
} from './DeviceFilter.js'
import {
  activeCount,
  filterDevices,
  filterKey,
  NO_FILTER,
  readFilter,
  writeFilter,
  type DeviceFilter,
} from './filter.js'
import { changesTable, useDeviceFeed, type FeedEvent } from './live.js'
import { settling } from './NodesTab.js'
import { Viewer } from './Viewer.js'

/** A duration as the table says it: `1 h 5 m`, `12 m`. */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return [hours > 0 && `${hours} h`, (rest > 0 || hours === 0) && `${rest} m`]
    .filter(Boolean)
    .join(' ')
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const weekday = new Intl.DateTimeFormat('en', { weekday: 'short' })

/** When a reservation starts: `Today 14:00`, `Thu 09:30`. */
export function startsAt(at: string, now: Date): string {
  const start = new Date(at)
  const day =
    start.toDateString() === now.toDateString()
      ? 'Today'
      : weekday.format(start)
  return `${day} ${clock.format(start)}`
}

const PLATFORM_ICONS: Record<string, IconName> = {
  android: 'android',
  ios: 'ios',
  ipados: 'ios',
  tvos: 'ios',
  web: 'apps',
  macos: 'desktop_mac',
}

/**
 * How often the tab reads the devices again on its own: the engine sends
 * no event when a phone's preparation moves on, so while one is preparing
 * the tab polls quickly, and while any is prepared (a retry, a re-read, the
 * address's age) slowly.
 */
export const prepTiming = { preparingMs: 3000, preparedMs: 30_000 }

/** The tab's own polling interval for these devices; none when no device is prepared. */
export function prepPollMs(
  devices: readonly EngineDevice[],
): number | undefined {
  if (devices.some((device) => device.prep?.state === 'preparing'))
    return prepTiming.preparingMs
  if (devices.some((device) => device.prep != null))
    return prepTiming.preparedMs
  return undefined
}

/** The preparation step as the chip names it. */
const STEPS: Record<string, string> = {
  webdriveragent: 'WebDriverAgent',
  address: 'address',
  restart: 'restarting the phone',
}

/** How long ago a time was: `just now`, `4 m ago`, `1 h 5 m ago`. */
export function age(at: string, now: Date): string {
  const ms = now.getTime() - Date.parse(at)
  if (Number.isNaN(ms)) return ''
  return ms < 60_000 ? 'just now' : `${duration(ms - 59_999)} ago`
}

/**
 * A prepared phone's chip: the step under way, what only a person can do, why
 * it is not ready, why it has no address, or its address with its age. None
 * for a device the engine does not prepare. A phone that is not connected offers
 * no Retry, since the engine prepares only one that is.
 */
export function prepChip(
  device: Pick<EngineDevice, 'prep' | 'address' | 'ready' | 'state'>,
  now: Date,
):
  | { status: string; label: string; retry: boolean; address?: boolean }
  | undefined {
  const prep: DevicePrep | undefined = device.prep
  if (prep == null) return undefined
  if (prep.state === 'preparing')
    return {
      status: 'setting_up',
      label: `Preparing — ${STEPS[prep.step ?? ''] ?? prep.step ?? 'starting'}`,
      retry: false,
    }
  if (prep.needsHand != null)
    return {
      status: 'attention',
      label: `Needs a hand: ${prep.needsHand.message}`,
      retry: isConnected(device),
    }
  if (prep.state === 'failed')
    return {
      status: 'attention',
      label: `Not ready: ${prep.reason ?? 'preparation failed'}`,
      retry: isConnected(device),
    }
  if (!hasAddress(device))
    return {
      status: 'unconfirmed',
      label: `No address: ${prep.reason ?? 'not read yet'}`,
      retry: true,
    }
  const ipv4 = device.address?.ipv4 ?? ''
  const ago = age(device.address?.readAt ?? '', now)
  return {
    status: 'ready',
    label: ago === '' ? ipv4 : `${ipv4} · read ${ago}`,
    retry: false,
    address: true,
  }
}

/** How a restart ended, as the recovery line says it of a phone that is not ready. */
const ENDED = {
  ok: 'worked, then failed again',
  failed: 'did not help',
  unsure: 'result unknown',
}

/**
 * What a phone that is not ready says of its last restart: who made it, when,
 * how it ended, and when Mason may make the next. None for a phone that is
 * ready, and while a restart runs.
 */
export function recoveryLine(
  device: Pick<EngineDevice, 'prep' | 'ready' | 'state'>,
  now: Date,
): string | undefined {
  const restart = device.prep?.recovery?.restart
  if (restart?.outcome == null || isRestarting(device)) return undefined
  if (isConnected(device) && device.prep?.state !== 'failed')
    return undefined
  const ago = age(restart.lastAt, now)
  const next = Date.parse(restart.nextAt ?? '') - now.getTime()
  return [
    `Restarted ${restart.by === 'mason' ? 'by Mason' : 'by hand'}${ago === '' ? '' : ` ${ago}`}`,
    `, ${ENDED[restart.outcome]}`,
    next > 0 ? `; next try in ${duration(next)}` : '',
  ].join('')
}

/** What the confirmation of a phone's restart says, as far as its passcode is known. */
export function restartMessage(
  device: Pick<EngineDevice, 'id' | 'name' | 'passcode'>,
  holder: boolean,
): string {
  const name = device.name ?? device.id
  const text =
    device.passcode === 'none'
      ? `${name} restarts and is back in a few minutes.`
      : device.passcode === 'set'
        ? `${name} has a passcode. After the restart somebody must enter it on the phone.`
        : `${name} may have a passcode. After the restart somebody may have to enter it on the phone.`
  return holder ? `${text} Your lease stays; open sessions close.` : text
}

/** Every principal the table names. */
const holdersOf = (devices: readonly EngineDevice[]): string[] =>
  [
    ...new Set(
      devices.flatMap((device) =>
        [device.lease, ...(device.reservations ?? [])]
          .map((hold) => hold?.holder)
          .filter((holder): holder is string => holder != null),
      ),
    ),
  ].sort()

/** What a row offers its viewer. */
interface Row {
  device: EngineDevice
  /** The lease's id, from the leases list, when the viewer may act on it. */
  lease?: EngineLease
  own: boolean
  /** The worker's fingerprint, for "Open node". */
  worker?: string
}

/**
 * The preparation chip, and Retry for a manager on an idle phone that is not
 * ready or has no address: one line, which grows in and collapses, and
 * cross-fades as one when its chip or its Retry changes. Under it, in the same
 * way, what the last restart of a phone that is not ready did.
 */
function Prep({
  device,
  now,
  acts,
}: {
  device: EngineDevice
  now: Date
  acts: Acts
}): JSX.Element {
  const chip = prepChip(device, now)
  const retry = chip?.retry === true && acts.manage && device.lease == null
  const recovery = recoveryLine(device, now)
  return (
    <>
      <Reveal open={chip != null} reach>
        {chip != null && (
          <div
            className="m-testdevices__prepspace"
            data-prep={device.prep?.state}
          >
            <KeyedGroup
              id={JSON.stringify([chip.status, chip.label, retry])}
              className="m-testdevices__prep"
            >
              {chip.address === true ? (
                <span className="m-t-caption m-secondary m-testdevices__address">
                  <Icon name="lan" size="sm" />
                  {chip.label}
                </span>
              ) : (
                <StatusPill status={chip.status} label={chip.label} quiet />
              )}
              {retry && (
                <Button
                  size="sm"
                  variant="plain"
                  icon="refresh"
                  data-action="retry"
                  aria-label={`Retry preparing ${device.name ?? device.id}`}
                  onClick={() => acts.onPrepare(device)}
                >
                  Retry
                </Button>
              )}
            </KeyedGroup>
          </div>
        )}
      </Reveal>
      <Reveal open={recovery != null}>
        {recovery != null && (
          <div className="m-testdevices__prepspace" data-recovery="">
            <KeyedGroup id={recovery} className="m-testdevices__prep">
              <span className="m-t-caption m-secondary">{recovery}</span>
            </KeyedGroup>
          </div>
        )}
      </Reveal>
    </>
  )
}

/** A browser's feature as its chip says it; an unknown one as the engine names it. */
const featureLabels: Record<string, string | undefined> = BROWSER_FEATURE_LABELS

function DeviceName({ device }: { device: EngineDevice }): JSX.Element {
  const local = device.localId ?? device.id.replace(/@[^@]*$/, '')
  return (
    <div className="m-testdevices__identity">
      <span className="m-testdevices__glyph">
        <Icon name={PLATFORM_ICONS[device.platform] ?? 'mobile'} />
      </span>
      <span className="m-testdevices__text">
        <strong>{device.name ?? local}</strong>
        {device.model != null && device.model !== device.name && (
          <span className="m-secondary">{device.model}</span>
        )}
        {device.features != null && device.features.length > 0 && (
          <span className="m-row">
            {device.features.map((feature) => (
              <Chip key={feature}>{featureLabels[feature] ?? feature}</Chip>
            ))}
          </span>
        )}
        <code title={device.id}>{local}</code>
      </span>
    </div>
  )
}

/** A cell's content keyed by the text it shows: a new text cross-fades in while the cell's height eases. */
function Swapped({
  text,
  children,
}: {
  text: string
  children: ReactNode
}): JSX.Element {
  return (
    <Resize>
      <div key={text} className="m-swap">
        <div>{children}</div>
      </div>
    </Resize>
  )
}

/** The status and words of a device with no current lease. */
const NOT_TAKEN: Record<
  Exclude<LeaseState, 'taken'>,
  { status: string; label: string }
> = {
  offline: { status: 'offline', label: 'Offline' },
  preparing: { status: 'setting_up', label: 'Preparing' },
  notReady: { status: 'attention', label: 'Not ready' },
  busy: { status: 'busy', label: 'Busy' },
  noAddress: { status: 'unconfirmed', label: 'Unavailable' },
  free: { status: 'idle', label: 'Free' },
}

/** A holder by name, as far as its name is known. */
const holderOf = (hold: EngineHold, names: Record<string, string>): string =>
  hold.holder == null ? '' : (names[hold.holder] ?? hold.holder)

/** The current lease: the holder named, the label, the time left; else the device's state. */
function Current({
  device,
  names,
  now,
}: {
  device: EngineDevice
  names: Record<string, string>
  now: Date
}): JSX.Element {
  const state = leaseState(device)
  if (state !== 'taken') {
    const { status, label } = NOT_TAKEN[state]
    return (
      <Swapped text={label}>
        <StatusPill status={status} label={label} quiet />
      </Swapped>
    )
  }
  const hold = device.lease!
  const lines = [
    holderOf(hold, names),
    hold.label ?? '',
    `${duration(Date.parse(hold.expiresAt) - now.getTime())} left · until ${clock.format(new Date(hold.expiresAt))}`,
  ] as const
  return (
    <Swapped text={JSON.stringify(lines)}>
      <div className="m-testdevices__lease">
        <strong>{lines[0]}</strong>
        {lines[1] !== '' && <span className="m-secondary">{lines[1]}</span>}
        <span className="m-secondary">{lines[2]}</span>
      </div>
    </Swapped>
  )
}

function Upcoming({
  holds,
  names,
  now,
}: {
  holds: readonly EngineHold[]
  names: Record<string, string>
  now: Date
}): JSX.Element {
  const shown = [...holds]
    .sort((a, b) => Date.parse(a.startsAt ?? '') - Date.parse(b.startsAt ?? ''))
    .map((hold) => ({
      holder: holderOf(hold, names),
      when:
        hold.startsAt == null
          ? ''
          : `${startsAt(hold.startsAt, now)} for ${duration(Date.parse(hold.expiresAt) - Date.parse(hold.startsAt))}`,
      label: hold.label ?? '',
    }))
  return (
    <Swapped text={JSON.stringify(shown)}>
      {shown.length === 0 ? (
        <span className="m-tertiary">None</span>
      ) : (
        <ul className="m-testdevices__upcoming">
          {shown.map(({ holder, when, label }, n) => (
            <li key={n}>
              <strong>{holder}</strong> {when}
              {label !== '' && <span className="m-secondary"> · {label}</span>}
            </li>
          ))}
        </ul>
      )}
    </Swapped>
  )
}

interface Acts {
  lease: boolean
  manage: boolean
  /** Reads the audit log: the row links to its Test commands. */
  commands: boolean
  onLease: (device: EngineDevice) => void
  onRelease: (row: Row) => void
  onEnd: (row: Row) => void
  onView: (row: Row) => void
  /** Asks before it restarts the row's phone. */
  onRestart: (row: Row) => void
  /** Retries a phone's preparation (testDevices.manage). */
  onPrepare: (device: EngineDevice) => void
}

/** What a row can offer, in the order it is drawn. */
type Action =
  | 'lease'
  | 'view'
  | 'release'
  | 'end'
  | 'restart'
  | 'commands'
  | 'node'

/** What a row offers its viewer now. */
function offeredBy(row: Row, acts: Acts): Action[] {
  const state = leaseState(row.device)
  const held = state === 'taken' && row.lease != null
  return [
    acts.lease && state === 'free' && ('lease' as const),
    held && row.own && ('view' as const),
    held && row.own && ('release' as const),
    held && !row.own && acts.manage && ('end' as const),
    isPhone(row.device) &&
      !isRestarting(row.device) &&
      (state === 'taken' ? held && row.own : acts.manage) &&
      ('restart' as const),
    acts.commands && ('commands' as const),
    row.worker != null && ('node' as const),
  ].filter((action) => action !== false)
}

function Actions({ row, acts }: { row: Row; acts: Acts }): JSX.Element {
  const { device } = row
  const label = device.name ?? device.id
  const offered = offeredBy(row, acts)
  const draw: Record<Action, () => JSX.Element> = {
    lease: () => (
      <Button
        key="lease"
        size="sm"
        variant="tinted"
        data-action="lease"
        aria-label={`Lease ${label}`}
        onClick={() => acts.onLease(device)}
      >
        Lease
      </Button>
    ),
    view: () => (
      <Button
        key="view"
        size="sm"
        variant="tinted"
        icon="visibility"
        data-action="view"
        aria-label={`View ${label}`}
        onClick={() => acts.onView(row)}
      >
        View
      </Button>
    ),
    release: () => (
      <Button
        key="release"
        size="sm"
        variant="secondary"
        data-action="release"
        aria-label={`Release ${label}`}
        onClick={() => acts.onRelease(row)}
      >
        Release
      </Button>
    ),
    end: () => (
      <Button
        key="end"
        size="sm"
        variant="secondary"
        data-action="end"
        aria-label={`End lease on ${label}`}
        onClick={() => acts.onEnd(row)}
      >
        End lease
      </Button>
    ),
    restart: () => (
      <Button
        key="restart"
        size="sm"
        variant="secondary"
        icon="replay"
        data-action="restart"
        aria-label={`Restart ${label}`}
        onClick={() => acts.onRestart(row)}
      >
        Restart
      </Button>
    ),
    commands: () => (
      <Link
        key="commands"
        className={buttonClass({ variant: 'plain', size: 'sm' })}
        data-action="commands"
        to={`?tab=commands&device=${encodeURIComponent(device.id)}`}
        aria-label={`Commands on ${label}`}
      >
        Commands
      </Link>
    ),
    node: () => (
      <a
        key="node"
        className={buttonClass({ variant: 'plain', size: 'sm' })}
        data-action="node"
        href={`/device-ticket?node=${encodeURIComponent(row.worker ?? '')}&next=/`}
      >
        Open node
      </a>
    ),
  }
  return (
    <KeyedGroup
      id={offered.join(' ')}
      className="m-table__actions m-testdevices__actions"
    >
      {offered.map((action) => draw[action]())}
    </KeyedGroup>
  )
}

/** What one row or card shows: its device, lease and viewer, the names, the time, and the actions. */
interface RowProps {
  row: Row
  names: Record<string, string>
  now: Date
  acts: Acts
  /** Open: false for a row that left, until it has collapsed, and for one that just arrived (`useLeaving`). */
  present: boolean
  onClosed: () => void
}

/** A row's content as text: what it shows and what its actions act on. */
const rowText = (row: Row): string =>
  JSON.stringify([row.device, row.lease, row.own, row.worker])

/** The holds a row shows: its lease, then its reservations. */
const holdsOf = (row: Row): EngineHold[] =>
  [row.device.lease, ...(row.device.reservations ?? [])].filter(
    (hold): hold is EngineHold => hold != null,
  )

/**
 * The times a row shows that depend on now, as it shows them: its lease's
 * time left, its reservations' start days, its address's age and how long
 * ago it was restarted. A row with none of them shows none.
 */
const shownTimes = (row: Row, now: Date): string =>
  JSON.stringify([
    prepChip(row.device, now)?.label ?? null,
    recoveryLine(row.device, now) ?? null,
    row.device.lease == null
      ? null
      : duration(Date.parse(row.device.lease.expiresAt) - now.getTime()),
    ...(row.device.reservations ?? []).map((hold) =>
      hold.startsAt == null ? null : startsAt(hold.startsAt, now),
    ),
  ])

/**
 * Whether a row may skip a render: open or not as before, the same content
 * and actions, the same names for the holders it shows, and the same times
 * as it shows them. A refresh after one lease changes, a holder joining or
 * leaving the names, or a new minute then re-renders only the rows whose
 * text changed.
 */
export const sameRow = (a: RowProps, b: RowProps): boolean =>
  a.present === b.present &&
  a.onClosed === b.onClosed &&
  a.acts === b.acts &&
  rowText(a.row) === rowText(b.row) &&
  holdsOf(a.row).every(
    (hold) =>
      hold.holder == null || a.names[hold.holder] === b.names[hold.holder],
  ) &&
  shownTimes(a.row, a.now) === shownTimes(b.row, b.now)

const DeviceRow = memo(function DeviceRow({
  row,
  names,
  now,
  acts,
  present,
  onClosed,
}: RowProps): JSX.Element {
  const { device } = row
  return (
    <RevealRow
      data-device={device.id}
      open={present}
      onClosed={onClosed}
      cells={[
        {
          content: (
            <>
              <DeviceName device={device} />
              <Prep device={device} now={now} acts={acts} />
            </>
          ),
        },
        { content: typeOf(device) },
        { content: nodeOf(device) },
        { content: <Current device={device} names={names} now={now} /> },
        {
          content: (
            <Upcoming
              holds={device.reservations ?? []}
              names={names}
              now={now}
            />
          ),
        },
        { content: <Actions row={row} acts={acts} /> },
      ]}
    />
  )
}, sameRow)

const DeviceCard = memo(function DeviceCard({
  row,
  names,
  now,
  acts,
  present,
  onClosed,
}: RowProps): JSX.Element {
  const { device } = row
  return (
    <li className="m-testdevices__item" data-device={device.id}>
      <Reveal open={present} onClosed={onClosed}>
        <div className="m-testdevices__card">
          <DeviceName device={device} />
          <Prep device={device} now={now} acts={acts} />
          <dl className="m-kv m-kv--sm">
            <dt>Type</dt>
            <dd>{typeOf(device)}</dd>
            <dt>Node</dt>
            <dd>{nodeOf(device)}</dd>
            <dt>Current lease</dt>
            <dd>
              <Current device={device} names={names} now={now} />
            </dd>
            <dt>Upcoming</dt>
            <dd>
              <Upcoming
                holds={device.reservations ?? []}
                names={names}
                now={now}
              />
            </dd>
          </dl>
          <Actions row={row} acts={acts} />
        </div>
      </Reveal>
    </li>
  )
}, sameRow)

/** The rows a list shows, and what each needs beside its device. */
interface ListProps extends Pick<RowProps, 'names' | 'now' | 'acts'> {
  rows: readonly Row[]
}

const deviceOf = (row: Row): string => row.device.id

/** The table's columns, whose widths test-devices.css fixes, so no row's content moves another's. */
const COLUMNS = ['device', 'type', 'node', 'lease', 'upcoming', 'actions']

function DeviceTable({ rows, names, now, acts }: ListProps): JSX.Element {
  const drawn = useLeaving(rows, deviceOf)
  return (
    <div className="m-table-wrap">
      <table
        className="m-table m-testdevices__table"
        aria-label="Shared devices"
      >
        <colgroup>
          {COLUMNS.map((column) => (
            <col key={column} className={`m-testdevices__col-${column}`} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Device</th>
            <th scope="col">Type</th>
            <th scope="col">Node</th>
            <th scope="col">Current lease</th>
            <th scope="col">Upcoming reservations</th>
            <th scope="col">
              <span className="m-sr">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {drawn.map(({ key, item, present, onClosed }) => (
            <DeviceRow
              key={key}
              row={item}
              names={names}
              now={now}
              acts={acts}
              present={present}
              onClosed={onClosed}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function DeviceCards({ rows, names, now, acts }: ListProps): JSX.Element {
  const drawn = useLeaving(rows, deviceOf)
  return (
    <ul className="m-testdevices__cards" aria-label="Shared devices">
      {drawn.map(({ key, item, present, onClosed }) => (
        <DeviceCard
          key={key}
          row={item}
          names={names}
          now={now}
          acts={acts}
          present={present}
          onClosed={onClosed}
        />
      ))}
    </ul>
  )
}

/** Lease a device: how long, and a label others see. */
function LeaseSheet({
  device,
  onClose,
  onLeased,
}: {
  device: EngineDevice | undefined
  onClose: () => void
  onLeased: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const formId = useId()
  const [minutes, setMinutes] = useState('30')
  const [label, setLabel] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const max =
    device?.maxSec == null ? undefined : Math.floor(device.maxSec / 60)
  const submit = async (): Promise<void> => {
    if (device == null) return
    const typed = Number(minutes.trim())
    if (
      !/^[0-9]+$/.test(minutes.trim()) ||
      typed < 1 ||
      (max != null && typed > max)
    ) {
      setError(
        max == null
          ? 'Enter whole minutes, 1 or more.'
          : `Enter whole minutes from 1 to ${max}.`,
      )
      return
    }
    setError(undefined)
    setBusy(true)
    try {
      await client.post(`${TEST_DEVICES_API}/leases`, asEngineLeaseAnswer, {
        body: {
          device: device.id,
          ttlSec: typed * 60,
          ...(label.trim() === '' ? {} : { holder: label.trim() }),
        },
      })
      toast({
        text: `Leased ${device.name ?? device.id}`,
        icon: 'check_circle',
      })
      onLeased()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet
      open={device != null}
      onClose={onClose}
      title={`Lease ${device?.name ?? device?.id ?? ''}`}
      footer={(close) => (
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={busy}
            icon="check"
          >
            Lease
          </Button>
        </>
      )}
    >
      <form
        id={formId}
        className="m-stack"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <TextInput
          label="Minutes"
          value={minutes}
          onChange={setMinutes}
          error={error}
          help={
            max == null
              ? 'How long you hold it.'
              : `How long you hold it, up to ${max} minutes.`
          }
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
        <TextInput
          label="Label"
          value={label}
          onChange={setLabel}
          help="What others see beside your name: a branch, a test."
          autoComplete="off"
        />
      </form>
    </Sheet>
  )
}

/** No holder's name known yet: one object, so rows need not re-render for it. */
const NO_NAMES: Record<string, string> = {}

/** Devices sorted by node, then name. */
const byNodeAndName = (a: EngineDevice, b: EngineDevice): number =>
  nodeOf(a).localeCompare(nodeOf(b)) ||
  (a.name ?? a.id).localeCompare(b.name ?? b.id)

/** How long an unlisted node waits before its events read the workers again. */
const ASK_AGAIN_MS = 30_000

/**
 * How long an answer waits for the other read of its refresh before it shows
 * alone. A test shortens it.
 */
export const togetherTiming = { waitMs: 1000 }

/** What the tab draws: an answer of each read, or none yet. */
interface Shown {
  devices: EngineDevice[] | undefined
  leases: EngineLease[] | undefined
}

/**
 * The devices and the leases as one pair, so a refresh, which reads both,
 * changes a row once whichever answer lands first. The pair changes when
 * neither read is under way (a failed one is not), or once an answer has
 * waited `togetherTiming.waitMs`; from then on each answer shows as it lands,
 * until both reads are done.
 */
function useTogether(
  devices: Resource<{ devices: EngineDevice[] }>,
  leases: Resource<{ leases: EngineLease[] }>,
): Shown {
  const latest: Shown = {
    devices: devices.data?.devices,
    leases: leases.data?.leases,
  }
  const [shown, setShown] = useState(latest)
  const [late, setLate] = useState(false)
  const reading = devices.loading || leases.loading
  const differs =
    shown.devices !== latest.devices || shown.leases !== latest.leases
  if (differs && (late || !reading)) setShown(latest)
  if (late && !reading) setLate(false)
  const waiting = differs && reading && !late
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setTimeout(() => setLate(true), togetherTiming.waitMs)
    return (): void => clearTimeout(timer)
  }, [waiting])
  return shown
}

/** A key for a lease's device and holder. */
const heldBy = (device: string, holder: string | undefined): string =>
  JSON.stringify([device, holder ?? null])

export function DevicesTab(): JSX.Element {
  const { session } = useShell()
  const client = useApi()
  const toast = useToast()
  const narrow = useMedia(NARROW)
  const may = (permission: string): boolean =>
    (session.permissions as readonly string[]).includes(permission)
  const devices = useResource(`${TEST_DEVICES_API}/devices`, asEngineDevices)
  const leases = useResource(`${TEST_DEVICES_API}/leases`, asEngineLeases)
  const workers = useResource(DEVICE_WORKERS_PATH, asDeviceWorkers)
  const shown = useTogether(devices, leases)
  const list = useMemo(
    () => [...(shown.devices ?? [])].sort(byNodeAndName),
    [shown.devices],
  )
  const [params, setParams] = useSearchParams()
  const filter = useMemo(() => readFilter(params), [params])
  const [filtering, setFiltering] = useState(false)
  const funnel = useRef<HTMLButtonElement>(null)
  const applyFilter = (next: DeviceFilter): void => {
    // The same filter again is no new page to go Back from.
    if (filterKey(next) !== filterKey(filter))
      setParams(writeFilter(params, next))
  }
  /** From a control the change takes away: the funnel, which stays, gets its focus. */
  const applyFromPage = (next: DeviceFilter): void => {
    funnel.current?.focus()
    applyFilter(next)
  }
  const holders = holdersOf(list)
  const names = useResource(
    holders.length === 0
      ? null
      : `${PRINCIPALS_PATH}?sub=${holders.map(encodeURIComponent).join(',')}`,
    asPrincipalNames,
    { keepAcrossQuery: true },
  )
  const refresh = useCallback(() => {
    devices.reload()
    leases.reload()
  }, [devices.reload, leases.reload])
  const meshNames = workers.data?.map((w) => w.meshName) ?? []
  const knownMeshNames = new Set(meshNames)
  // When each node was last asked about since the workers' names last
  // changed. The master's engine and hosts are never listed, so without this
  // each of their devices' events would read the workers again. A node is
  // asked about again after ASK_AGAIN_MS, since a worker whose link was down
  // at the last read may be listed now (9.harness-review.2).
  const asked = useRef({ names: '', nodes: new Map<string, number>() })
  const meshKey = [...meshNames].sort().join('\n')
  const onEvent = (event: FeedEvent): void => {
    // A device on a node the list does not name yet: its worker may be new.
    // Its devices first arrive as device or lease events.
    if (!changesTable(event)) return
    const device = (event.data as { device?: unknown } | undefined)?.device
    if (typeof device !== 'string' || !device.includes('@')) return
    const node = device.slice(device.lastIndexOf('@') + 1)
    if (workers.data == null || knownMeshNames.has(node)) return
    if (asked.current.names !== meshKey)
      asked.current = { names: meshKey, nodes: new Map() }
    const now = Date.now()
    const last = asked.current.nodes.get(node)
    if (last != null && now - last < ASK_AGAIN_MS) return
    asked.current.nodes.set(node, now)
    workers.reload()
  }
  useDeviceFeed(refresh, onEvent)
  // Nothing is read while the page is hidden. When it shows again it reads what
  // the events of that time would have: the workers too.
  const hidden = usePageHidden()
  useShownAgain(hidden, () => {
    refresh()
    workers.reload()
  })
  const pollMs = prepPollMs(list)
  const reloadDevices = devices.reload
  // Armed once the last read has landed: a listing that waits for a hub that
  // does not answer takes longer than the quick poll, and a reload aborts the
  // read before it. Each read arms the next, as in usePolled. One that never
  // answers, as on a connection gone dead, is started again as the Nodes tab's
  // are.
  const [polls, setPolls] = useState(0)
  useEffect(() => {
    if (pollMs == null || hidden) return
    const timer = setTimeout(
      () => {
        reloadDevices()
        setPolls((n) => n + 1)
      },
      devices.loading ? settling.stalledMs : pollMs,
    )
    return (): void => clearTimeout(timer)
  }, [pollMs, hidden, devices.loading, polls, reloadDevices])
  const [leasing, setLeasing] = useState<EngineDevice | undefined>()
  const [ending, setEnding] = useState<Row | undefined>()
  const [viewing, setViewing] = useState<Row | undefined>()
  const [restarting, setRestarting] = useState<Row | undefined>()
  const [busy, setBusy] = useState(false)
  const own = `account:${session.accountId}`
  const nameOf = (holder: string | undefined): string =>
    holder == null ? 'someone' : (names.data?.[holder] ?? holder)
  /** Each current lease by its device and holder; a reservation is no current lease. */
  const current = useMemo(() => {
    const byHolder = new Map<string, EngineLease>()
    for (const entry of shown.leases ?? []) {
      const key = heldBy(entry.device, entry.holder)
      if (entry.state !== 'scheduled' && !byHolder.has(key))
        byHolder.set(key, entry)
    }
    return byHolder
  }, [shown.leases])
  const fingerprints = useMemo(() => {
    const byNode = new Map<string, string>()
    for (const { meshName, fingerprint } of workers.data ?? [])
      if (!byNode.has(meshName)) byNode.set(meshName, fingerprint)
    return byNode
  }, [workers.data])
  const rows: Row[] = useMemo(
    () =>
      filterDevices(list, filter).map((device) => {
        // Only a device that has a lease matches one: the leases may be older.
        const lease =
          device.lease == null
            ? undefined
            : current.get(heldBy(device.id, device.lease.holder))
        const worker = fingerprints.get(nodeOf(device))
        return {
          device,
          ...(lease == null ? {} : { lease }),
          own: device.lease?.holder === own,
          ...(worker == null ? {} : { worker }),
        }
      }),
    [list, filter, current, fingerprints, own],
  )
  const end = useCallback(
    async (row: Row, verb: string): Promise<void> => {
      if (row.lease == null) return
      setBusy(true)
      try {
        await client.delete(
          `${TEST_DEVICES_API}/leases/${encodeURIComponent(row.lease.id)}`,
          asUnknown,
        )
        toast({
          text: `${verb} ${row.device.name ?? row.device.id}`,
          icon: 'check_circle',
        })
        setEnding(undefined)
        refresh()
      } catch (failure) {
        toast({ text: (failure as Error).message, icon: 'error' })
      } finally {
        setBusy(false)
      }
    },
    [client, toast, refresh],
  )
  const prepare = useCallback(
    async (device: EngineDevice): Promise<void> => {
      try {
        const answer = await client.post(
          `${TEST_DEVICES_API}/devices/${encodeURIComponent(device.id)}/prepare`,
          asDevicePrepareAnswer,
        )
        const name = device.name ?? device.id
        toast({
          // With no prep nothing runs: a failed attach was forgotten.
          text:
            answer.device.prep != null
              ? `Preparing ${name}`
              : `${name} is available again; its next attach decides`,
          icon: 'check_circle',
        })
        refresh()
      } catch (failure) {
        toast({ text: (failure as Error).message, icon: 'error' })
      }
    },
    [client, toast, refresh],
  )
  const restart = async (row: Row): Promise<void> => {
    const { device, lease } = row
    setBusy(true)
    try {
      await client.post(
        `${TEST_DEVICES_API}/devices/${encodeURIComponent(device.id)}/restart`,
        asDeviceRestartAnswer,
        {
          body: { allowPasscode: device.passcode !== 'none' },
          ...(row.own && lease != null
            ? { headers: { 'X-Maestro-Lease': lease.id } }
            : {}),
        },
      )
      toast({
        text: `Restarting ${device.name ?? device.id}`,
        icon: 'check_circle',
      })
      setRestarting(undefined)
      refresh()
    } catch (failure) {
      toast({ text: (failure as Error).message, icon: 'error' })
    } finally {
      setBusy(false)
    }
  }
  // Stable across renders, so a refresh re-renders only the rows whose
  // content changed (sameRow).
  const mayLease = may('testDevices.lease')
  const mayManage = may('testDevices.manage')
  const mayRead = may('audit.read')
  const acts: Acts = useMemo(
    () => ({
      lease: mayLease,
      manage: mayManage,
      commands: mayRead,
      onLease: setLeasing,
      onRelease: (row) => void end(row, 'Released'),
      onEnd: setEnding,
      onView: setViewing,
      onRestart: setRestarting,
      onPrepare: (device) => void prepare(device),
    }),
    [mayLease, mayManage, mayRead, end, prepare],
  )
  const now = new Date()
  const nameMap = names.data ?? NO_NAMES
  const filtered = activeCount(filter) > 0
  // What the list shows: its content, and the key it cross-fades on.
  let key: string
  let body: JSX.Element
  if (shown.devices == null && devices.error != null) {
    key = 'error'
    body = (
      <EmptyState icon="error" tone="danger" title="The devices did not load">
        {devices.error.message}
      </EmptyState>
    )
  } else if (shown.devices == null) {
    key = 'loading'
    body = <p className="m-card__body m-secondary">Loading devices…</p>
  } else if (list.length === 0) {
    key = 'none'
    body = (
      <EmptyState icon="mobile" title="No shared devices">
        A manager shares a node’s devices on the Nodes tab.
      </EmptyState>
    )
  } else if (rows.length === 0) {
    key = 'nothing matches'
    body = (
      <EmptyState
        icon="filter_alt"
        title="No devices match"
        actions={
          <Button variant="secondary" onClick={() => applyFromPage(NO_FILTER)}>
            Show all devices
          </Button>
        }
      >
        No shared device fits every filter.
      </EmptyState>
    )
  } else {
    key = `${narrow ? 'cards' : 'table'} ${filterKey(filter)}`
    const List = narrow ? DeviceCards : DeviceTable
    body = <List rows={rows} names={nameMap} now={now} acts={acts} />
  }
  return (
    <>
      <Card
        flush
        className="m-testdevices__shared"
        title="Devices"
        label="Devices"
        actions={
          <div className="m-testdevices__tools">
            <DeviceCount
              shown={rows.length}
              total={shown.devices?.length}
              filtered={filtered}
            />
            <Funnel
              ref={funnel}
              active={activeCount(filter)}
              disabled={
                shown.devices == null || (list.length === 0 && !filtered)
              }
              onOpen={() => setFiltering(true)}
            />
          </div>
        }
      >
        <FilterChips filter={filter} onChange={applyFromPage} />
        <Resize>
          <div key={key} className="m-swap">
            {body}
          </div>
        </Resize>
      </Card>
      <FilterSheet
        open={filtering}
        devices={list}
        filter={filter}
        onApply={(next) => {
          setFiltering(false)
          applyFilter(next)
        }}
        onClose={() => setFiltering(false)}
      />
      <LeaseSheet
        device={leasing}
        onClose={() => setLeasing(undefined)}
        onLeased={() => {
          setLeasing(undefined)
          refresh()
        }}
      />
      <Alert
        open={ending != null}
        title={`End ${nameOf(ending?.device.lease?.holder)}’s lease?`}
        message={`${ending?.device.name ?? ending?.device.id ?? ''} is leased by ${nameOf(ending?.device.lease?.holder)}. Ending it frees the device at once.`}
        confirm="End lease"
        tone="danger"
        busy={busy}
        onConfirm={() => {
          if (ending != null) void end(ending, 'Ended the lease on')
        }}
        onCancel={() => setEnding(undefined)}
      />
      <Alert
        open={restarting != null}
        title={`Restart ${restarting?.device.name ?? restarting?.device.id ?? ''}?`}
        message={
          restarting == null
            ? ''
            : restartMessage(restarting.device, restarting.own)
        }
        confirm="Restart"
        tone={restarting?.device.passcode === 'none' ? 'default' : 'danger'}
        busy={busy}
        onConfirm={() => {
          if (restarting != null) void restart(restarting)
        }}
        onCancel={() => setRestarting(undefined)}
      />
      {viewing?.lease != null && (
        <Viewer
          device={viewing.device}
          lease={viewing.lease.id}
          onClose={() => setViewing(undefined)}
        />
      )}
    </>
  )
}
