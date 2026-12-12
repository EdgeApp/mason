// The Test devices page's Devices tab, on the master and the host: every
// device the cluster shares, with its type, its node, its current lease
// (the holder's name, the label, the time left) and its upcoming
// reservations; cards on a narrow screen. A shared phone on a Mason node
// shows its preparation (preparing, not ready, no address) or its Wi-Fi
// address with its age. It follows the engine's events (live.ts). A viewer
// with testDevices.lease leases a free device, releases and views their
// own; testDevices.manage ends another's lease and retries a phone's
// preparation. "Open node" opens a worker's own page through a device
// ticket.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react'
import { asNull, asUnknown } from 'cleaners'
import { Link } from 'react-router'
import {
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
import { useResource } from '../../hooks/useResource.js'
import { useShell } from '../../layout/ShellContext.js'
import { Alert } from '../../ui/Alert.js'
import { Button, buttonClass } from '../../ui/Button.js'
import { Card } from '../../ui/Card.js'
import { Chip } from '../../ui/Chip.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { TextInput } from '../../ui/Field.js'
import { Icon } from '../../ui/Icon.js'
import type { IconName } from '../../ui/icons.js'
import { Sheet } from '../../ui/Sheet.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { useToast } from '../../ui/Toast.js'
import { changesTable, useDeviceFeed, type FeedEvent } from './live.js'
import { Viewer } from './Viewer.js'

/** The device's node: the part of its id after the last `@`. */
export const nodeOf = (device: Pick<EngineDevice, 'id' | 'hub'>): string => {
  const at = device.id.lastIndexOf('@')
  return device.hub ?? (at < 0 ? '' : device.id.slice(at + 1))
}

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

/** A device's type: its platform and kind (`Android device`, `iOS simulator`). */
export function typeOf(device: EngineDevice): string {
  const platform =
    {
      android: 'Android',
      ios: 'iOS',
      ipados: 'iPadOS',
      tvos: 'tvOS',
      web: 'Web',
      macos: 'macOS',
      mock: 'Mock',
    }[device.platform] ?? device.platform
  return device.kind == null || device.kind === ''
    ? platform
    : `${platform} ${device.kind}`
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
}

/** How long ago a time was: `just now`, `4 m ago`, `1 h 5 m ago`. */
export function age(at: string, now: Date): string {
  const ms = now.getTime() - Date.parse(at)
  if (Number.isNaN(ms)) return ''
  return ms < 60_000 ? 'just now' : `${duration(ms - 59_999)} ago`
}

/**
 * A prepared phone's chip: the step under way, why it is not ready, why it
 * has no address, or its address with its age. None for a device the
 * engine does not prepare.
 */
export function prepChip(
  device: Pick<EngineDevice, 'prep' | 'address'>,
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
  if (prep.state === 'failed')
    return {
      status: 'attention',
      label: `Not ready: ${prep.reason ?? 'preparation failed'}`,
      retry: true,
    }
  const ipv4 = device.address?.ipv4
  if (ipv4 == null || ipv4 === '')
    return {
      status: 'unconfirmed',
      label: `No address: ${prep.reason ?? 'not read yet'}`,
      retry: true,
    }
  const ago = age(device.address?.readAt ?? '', now)
  return {
    status: 'ready',
    label: ago === '' ? ipv4 : `${ipv4} · read ${ago}`,
    retry: false,
    address: true,
  }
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

/** The preparation chip, and Retry for a manager on an idle phone that is not ready or has no address. */
function Prep({
  device,
  now,
  acts,
}: {
  device: EngineDevice
  now: Date
  acts: Acts
}): JSX.Element | null {
  const chip = prepChip(device, now)
  if (chip == null) return null
  const label = device.name ?? device.id
  return (
    <div className="m-testdevices__prep" data-prep={device.prep?.state}>
      {chip.address === true ? (
        <span className="m-t-caption m-secondary m-testdevices__address">
          <Icon name="lan" size="sm" />
          {chip.label}
        </span>
      ) : (
        <StatusPill status={chip.status} label={chip.label} quiet />
      )}
      {chip.retry && acts.manage && device.lease == null && (
        <Button
          size="sm"
          variant="plain"
          icon="refresh"
          aria-label={`Retry preparing ${label}`}
          onClick={() => acts.onPrepare(device)}
        >
          Retry
        </Button>
      )}
    </div>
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

/** The current lease: the holder named, the label, the time left; else the device's state. */
function Current({
  hold,
  device,
  names,
  now,
}: {
  hold: EngineHold | undefined
  device: EngineDevice
  names: Record<string, string>
  now: Date
}): JSX.Element {
  if (hold == null) {
    if (device.state === 'offline' || device.ready === false)
      return <StatusPill status="offline" quiet />
    if (device.prep?.state === 'preparing')
      return <StatusPill status="setting_up" label="Preparing" quiet />
    if (device.prep?.state === 'failed')
      return <StatusPill status="attention" label="Not ready" quiet />
    if (device.available === false) return <StatusPill status="busy" quiet />
    return <StatusPill status="idle" label="Free" quiet />
  }
  const holder = hold.holder == null ? '' : (names[hold.holder] ?? hold.holder)
  return (
    <div className="m-testdevices__lease">
      <strong>{holder}</strong>
      {hold.label != null && hold.label !== '' && (
        <span className="m-secondary">{hold.label}</span>
      )}
      <span className="m-secondary">
        {duration(Date.parse(hold.expiresAt) - now.getTime())} left · until{' '}
        {clock.format(new Date(hold.expiresAt))}
      </span>
    </div>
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
  if (holds.length === 0) return <span className="m-tertiary">None</span>
  const sorted = [...holds].sort(
    (a, b) => Date.parse(a.startsAt ?? '') - Date.parse(b.startsAt ?? ''),
  )
  return (
    <ul className="m-testdevices__upcoming">
      {sorted.map((hold, n) => (
        <li key={n}>
          <strong>
            {hold.holder == null ? '' : (names[hold.holder] ?? hold.holder)}
          </strong>{' '}
          {hold.startsAt != null && startsAt(hold.startsAt, now)}
          {hold.startsAt != null &&
            ` for ${duration(Date.parse(hold.expiresAt) - Date.parse(hold.startsAt))}`}
          {hold.label != null && hold.label !== '' && (
            <span className="m-secondary"> · {hold.label}</span>
          )}
        </li>
      ))}
    </ul>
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
  /** Retries a phone's preparation (testDevices.manage). */
  onPrepare: (device: EngineDevice) => void
}

function Actions({ row, acts }: { row: Row; acts: Acts }): JSX.Element {
  const { device } = row
  const label = device.name ?? device.id
  const free =
    device.lease == null &&
    device.available !== false &&
    device.ready !== false &&
    device.state !== 'offline' &&
    device.prep?.state !== 'preparing' &&
    device.prep?.state !== 'failed'
  return (
    <div className="m-table__actions m-testdevices__actions">
      {acts.lease && free && (
        <Button
          size="sm"
          variant="tinted"
          aria-label={`Lease ${label}`}
          onClick={() => acts.onLease(device)}
        >
          Lease
        </Button>
      )}
      {row.own && row.lease != null && (
        <>
          <Button
            size="sm"
            variant="tinted"
            icon="visibility"
            aria-label={`View ${label}`}
            onClick={() => acts.onView(row)}
          >
            View
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Release ${label}`}
            onClick={() => acts.onRelease(row)}
          >
            Release
          </Button>
        </>
      )}
      {!row.own && acts.manage && row.lease != null && (
        <Button
          size="sm"
          variant="secondary"
          aria-label={`End lease on ${label}`}
          onClick={() => acts.onEnd(row)}
        >
          End lease
        </Button>
      )}
      {acts.commands && (
        <Link
          className={buttonClass({ variant: 'plain', size: 'sm' })}
          to={`?tab=commands&device=${encodeURIComponent(device.id)}`}
          aria-label={`Commands on ${label}`}
        >
          Commands
        </Link>
      )}
      {row.worker != null && (
        <a
          className={buttonClass({ variant: 'plain', size: 'sm' })}
          href={`/device-ticket?node=${encodeURIComponent(row.worker)}&next=/`}
        >
          Open node
        </a>
      )}
    </div>
  )
}

/** What one row or card shows: its device, lease and viewer, the names, the time, and the actions. */
interface RowProps {
  row: Row
  names: Record<string, string>
  now: Date
  acts: Acts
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
 * time left, its reservations' start days and its address's age. A row
 * with none of them shows none.
 */
const shownTimes = (row: Row, now: Date): string =>
  JSON.stringify([
    prepChip(row.device, now)?.label ?? null,
    row.device.lease == null
      ? null
      : duration(Date.parse(row.device.lease.expiresAt) - now.getTime()),
    ...(row.device.reservations ?? []).map((hold) =>
      hold.startsAt == null ? null : startsAt(hold.startsAt, now),
    ),
  ])

/**
 * Whether a row may skip a render: the same content and actions, the same
 * names for the holders it shows, and the same times as it shows them. A
 * refresh after one lease changes, a holder joining or leaving the names,
 * or a new minute then re-renders only the rows whose text changed.
 */
export const sameRow = (a: RowProps, b: RowProps): boolean =>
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
}: RowProps): JSX.Element {
  return (
    <tr data-device={row.device.id}>
      <td>
        <DeviceName device={row.device} />
        <Prep device={row.device} now={now} acts={acts} />
      </td>
      <td className="m-testdevices__fit">{typeOf(row.device)}</td>
      <td className="m-testdevices__fit">{nodeOf(row.device)}</td>
      <td>
        <Current
          hold={row.device.lease}
          device={row.device}
          names={names}
          now={now}
        />
      </td>
      <td>
        <Upcoming
          holds={row.device.reservations ?? []}
          names={names}
          now={now}
        />
      </td>
      <td>
        <Actions row={row} acts={acts} />
      </td>
    </tr>
  )
}, sameRow)

const DeviceCard = memo(function DeviceCard({
  row,
  names,
  now,
  acts,
}: RowProps): JSX.Element {
  return (
    <li className="m-testdevices__card" data-device={row.device.id}>
      <DeviceName device={row.device} />
      <Prep device={row.device} now={now} acts={acts} />
      <dl className="m-kv m-kv--sm">
        <dt>Type</dt>
        <dd>{typeOf(row.device)}</dd>
        <dt>Node</dt>
        <dd>{nodeOf(row.device)}</dd>
        <dt>Current lease</dt>
        <dd>
          <Current
            hold={row.device.lease}
            device={row.device}
            names={names}
            now={now}
          />
        </dd>
        <dt>Upcoming</dt>
        <dd>
          <Upcoming
            holds={row.device.reservations ?? []}
            names={names}
            now={now}
          />
        </dd>
      </dl>
      <Actions row={row} acts={acts} />
    </li>
  )
}, sameRow)

function DeviceTable({
  rows,
  names,
  now,
  acts,
}: {
  rows: readonly Row[]
  names: Record<string, string>
  now: Date
  acts: Acts
}): JSX.Element {
  return (
    <div className="m-table-wrap">
      <table className="m-table" aria-label="Shared devices">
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
          {rows.map((row) => (
            <DeviceRow
              key={row.device.id}
              row={row}
              names={names}
              now={now}
              acts={acts}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function DeviceCards({
  rows,
  names,
  now,
  acts,
}: {
  rows: readonly Row[]
  names: Record<string, string>
  now: Date
  acts: Acts
}): JSX.Element {
  return (
    <ul className="m-testdevices__cards" aria-label="Shared devices">
      {rows.map((row) => (
        <DeviceCard
          key={row.device.id}
          row={row}
          names={names}
          now={now}
          acts={acts}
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
  const list = useMemo(
    () => [...(devices.data?.devices ?? [])].sort(byNodeAndName),
    [devices.data],
  )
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
  const pollMs = prepPollMs(list)
  const reloadDevices = devices.reload
  useEffect(() => {
    if (pollMs == null) return
    const timer = setInterval(reloadDevices, pollMs)
    return (): void => clearInterval(timer)
  }, [pollMs, reloadDevices])
  const [leasing, setLeasing] = useState<EngineDevice | undefined>()
  const [ending, setEnding] = useState<Row | undefined>()
  const [viewing, setViewing] = useState<Row | undefined>()
  const [busy, setBusy] = useState(false)
  const own = `account:${session.accountId}`
  const nameOf = (holder: string | undefined): string =>
    holder == null ? 'someone' : (names.data?.[holder] ?? holder)
  const rows: Row[] = list.map((device) => {
    const lease = leases.data?.leases.find(
      (entry) =>
        entry.device === device.id &&
        entry.state !== 'scheduled' &&
        (device.lease == null || entry.holder === device.lease.holder),
    )
    const worker = workers.data?.find((w) => w.meshName === nodeOf(device))
    return {
      device,
      ...(lease == null ? {} : { lease }),
      own: device.lease?.holder === own,
      ...(worker == null ? {} : { worker: worker.fingerprint }),
    }
  })
  const end = useCallback(
    async (row: Row, verb: string): Promise<void> => {
      if (row.lease == null) return
      setBusy(true)
      try {
        await client.delete(
          `${TEST_DEVICES_API}/leases/${encodeURIComponent(row.lease.id)}`,
          asNull,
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
        await client.post(
          `${TEST_DEVICES_API}/devices/${encodeURIComponent(device.id)}/prepare`,
          asUnknown,
        )
        toast({
          text: `Preparing ${device.name ?? device.id}`,
          icon: 'check_circle',
        })
        refresh()
      } catch (failure) {
        toast({ text: (failure as Error).message, icon: 'error' })
      }
    },
    [client, toast, refresh],
  )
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
      onPrepare: (device) => void prepare(device),
    }),
    [mayLease, mayManage, mayRead, end, prepare],
  )
  const now = new Date()
  const nameMap = names.data ?? NO_NAMES
  let body: JSX.Element
  if (devices.data == null && devices.error != null)
    body = (
      <EmptyState icon="error" tone="danger" title="The devices did not load">
        {devices.error.message}
      </EmptyState>
    )
  else if (devices.data == null)
    body = <p className="m-card__body m-secondary">Loading devices…</p>
  else if (rows.length === 0)
    body = (
      <EmptyState icon="mobile" title="No shared devices">
        A manager shares a node’s devices on the Nodes tab.
      </EmptyState>
    )
  else if (narrow)
    body = <DeviceCards rows={rows} names={nameMap} now={now} acts={acts} />
  else body = <DeviceTable rows={rows} names={nameMap} now={now} acts={acts} />
  return (
    <>
      <Card flush title="Devices" label="Devices">
        {body}
      </Card>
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
