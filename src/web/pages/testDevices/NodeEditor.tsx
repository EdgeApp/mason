// A node's device configuration, edited on the master. Its left column holds,
// top to bottom, the node's browsers (NodeBrowsers.tsx), its own screen
// (`mac`) and the adb path, a host Mac's iPhone screen-capture permission,
// and at the bottom the devices: one list of every device its engine found,
// every shared device not found now and every device waiting to be unshared
// after its lease. Nothing is selected until a row is clicked (or chosen with
// ↑/↓ and Enter); the right column then shows only that device: its name,
// model and OS version, and id, then its fields (a name, a description, its
// capabilities as JSON, its traffic shaping — none, a paired UDM conditioner,
// or custom calls as JSON, the shaping secrets' names listed — and a lease
// maximum) with Unshare, or for an unshared device a sentence and Share.
// "Unshare and end lease" ends the lease first. Save sends the whole device
// configuration when it changed and the browser counts when they changed,
// and is greyed out while nothing differs from what was read; a device whose
// fields it refuses is marked in the list and selected. "Build again"
// rebuilds WebDriverAgent for a node whose build failed or is ready.
import {
  useEffect,
  useId,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { asUnknown } from 'cleaners'
import {
  asConditionerViews,
  CONDITIONERS_PATH,
  type ConditionerView,
} from '../../../shared/api/conditioners.js'
import {
  asNodeBrowsersView,
  asNodeDevicesView,
  asTestSecretsSetting,
  nodeBrowsersPath,
  type BrowserCounts,
  type BrowserSet,
  type NodeBrowsersView,
  COMPUTER_DEVICE,
  isConditionerShaping,
  nodeDevicePath,
  nodeDevicesPath,
  TEST_SECRETS_SETTINGS_PATH,
  type DiscoveredDeviceView,
  type NodeDeviceInput,
  type NodeDevicesView,
  wdaBuildPath,
} from '../../../shared/api/testDevices.js'
import { useApi } from '../../api/context.js'
import { useResource } from '../../hooks/useResource.js'
import { Alert } from '../../ui/Alert.js'
import { Button } from '../../ui/Button.js'
import { EmptyState } from '../../ui/EmptyState.js'
import {
  CheckboxInput,
  SelectInput,
  TextAreaInput,
  TextInput,
} from '../../ui/Field.js'
import { Resize, Reveal } from '../../ui/Grow.js'
import { Sheet } from '../../ui/Sheet.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { useToast } from '../../ui/Toast.js'
import {
  browsersFormInput,
  countsChanged,
  NodeBrowsers,
  useBrowsersView,
} from './NodeBrowsers.js'
import {
  appliedState,
  captureState,
  useNodeView,
  wdaState,
} from './NodesTab.js'

/** A shared device's traffic shaping, as the form's choice names it. */
export type ShapingKind = 'none' | 'conditioner' | 'custom'

/** One shared device as the form holds it: text fields as typed. */
export interface DraftDevice {
  id: string
  name: string
  description: string
  capabilities: string
  /** None, a paired UDM conditioner, or custom calls (`shaping`). */
  shapingKind: ShapingKind
  /** The conditioner's id, when `shapingKind` is `conditioner`. */
  conditioner: string
  /** The custom calls' JSON, when `shapingKind` is `custom`. */
  shaping: string
  leaseMaxMinutes: string
  /** The seconds the row holds, sent back while the minutes shown for them are unchanged. */
  leaseMaxSeconds?: number
}

/** The form's devices from a node's view: not one unshared and waiting for its lease. */
export function draftOf(view: NodeDevicesView): DraftDevice[] {
  return view.shared
    .filter((device) => !device.unshareAfterLease)
    .map((device) => ({
      id: device.id,
      name: device.name ?? '',
      description: device.description,
      capabilities:
        device.capabilities == null
          ? ''
          : JSON.stringify(device.capabilities, null, 2),
      shapingKind:
        device.shaping == null
          ? 'none'
          : isConditionerShaping(device.shaping)
            ? 'conditioner'
            : 'custom',
      conditioner: isConditionerShaping(device.shaping)
        ? String(device.shaping.conditioner)
        : '',
      shaping:
        device.shaping == null || isConditionerShaping(device.shaping)
          ? ''
          : JSON.stringify(device.shaping, null, 2),
      leaseMaxMinutes: minutesOf(device.leaseMaxSeconds),
      ...(device.leaseMaxSeconds == null
        ? {}
        : { leaseMaxSeconds: device.leaseMaxSeconds }),
    }))
}

/** What a device unshared while leased shows until its lease ends. */
const WAITING = 'Unshared; waits for its lease to end'

/** Seconds as the form's whole minutes; empty for none. */
function minutesOf(seconds: number | undefined): string {
  return seconds == null ? '' : String(Math.round(seconds / 60))
}

/** A JSON object field: the object, none for an empty field, or why it is not one. */
export function jsonObject(text: string): {
  value?: Record<string, unknown>
  error?: string
} {
  if (text.trim() === '') return {}
  try {
    const value = JSON.parse(text) as unknown
    if (value == null || typeof value !== 'object' || Array.isArray(value))
      return { error: 'Enter a JSON object, {…}' }
    return { value: value as Record<string, unknown> }
  } catch (error) {
    return { error: `Not JSON: ${(error as Error).message}` }
  }
}

/** A new shared device's fields: nothing set. */
export const blankDevice = (id: string, name = ''): DraftDevice => ({
  id,
  name,
  description: '',
  capabilities: '',
  shapingKind: 'none',
  conditioner: '',
  shaping: '',
  leaseMaxMinutes: '',
})

/** What a conditioner choice says for an id no paired conditioner has. */
export const notPaired = (id: string): string =>
  `Conditioner ${id} is not paired`

/**
 * The form's errors by `<id>.<field>`, and the configuration to send when
 * there are none. `paired`, once the conditioners are read, refuses a
 * conditioner id none of them has.
 */
export function inputOf(
  devices: readonly DraftDevice[],
  paired?: ReadonlySet<number>,
): {
  devices: NodeDeviceInput[]
  errors: Record<string, string>
} {
  const errors: Record<string, string> = {}
  const out: NodeDeviceInput[] = []
  for (const device of devices) {
    const entry: NodeDeviceInput = { id: device.id }
    if (device.name.trim() !== '') entry.name = device.name.trim()
    if (device.description.trim() !== '')
      entry.description = device.description.trim()
    if (device.id !== COMPUTER_DEVICE) {
      const capabilities = jsonObject(device.capabilities)
      if (capabilities.error != null)
        errors[`${device.id}.capabilities`] = capabilities.error
      else if (capabilities.value != null)
        entry.capabilities = capabilities.value
      if (device.shapingKind === 'conditioner') {
        const id = Number(device.conditioner)
        if (device.conditioner === '' || !Number.isSafeInteger(id))
          errors[`${device.id}.conditioner`] = 'Pick a paired conditioner.'
        else if (paired != null && !paired.has(id))
          errors[`${device.id}.conditioner`] =
            `${notPaired(device.conditioner)}; pick another, or another kind of shaping.`
        else entry.shaping = { conditioner: id }
      } else if (device.shapingKind === 'custom') {
        const shaping = jsonObject(device.shaping)
        if (shaping.error != null)
          errors[`${device.id}.shaping`] = shaping.error
        else if (shaping.value != null)
          entry.shaping = shaping.value as unknown as NodeDeviceInput['shaping']
      }
      const minutes = device.leaseMaxMinutes.trim()
      if (minutes !== '') {
        if (!/^[0-9]+$/.test(minutes) || Number(minutes) < 1)
          errors[`${device.id}.leaseMax`] = 'Enter whole minutes, 1 or more.'
        else if (
          device.leaseMaxSeconds != null &&
          minutes === minutesOf(device.leaseMaxSeconds)
        )
          // Unchanged: the seconds the row holds, not rounded to minutes.
          entry.leaseMaxSeconds = device.leaseMaxSeconds
        else entry.leaseMaxSeconds = Number(minutes) * 60
      }
    }
    out.push(entry)
  }
  return { devices: out, errors }
}

/** Where a listed device stands: shared, unshared waiting for its lease, shared but not found now, or found and not shared. */
export type ListedState = 'shared' | 'waiting' | 'missing' | 'found'

/** One row of the device list. */
export interface ListedDevice {
  id: string
  /** The shared name, else the found name, else the id. */
  name: string
  found: DiscoveredDeviceView | undefined
  state: ListedState
}

/** "iPhone15,4 · 27.2.1": a device's model and OS version, as far as it reports them. */
export const modelAndOs = (found: DiscoveredDeviceView | undefined): string =>
  [found?.model, found?.osVersion]
    .filter((part) => part != null && part !== '')
    .join(' · ')

/** A device's head in the right column: its name, model and OS, and its id. */
function DeviceHead({ device }: { device: ListedDevice }): JSX.Element {
  const model = modelAndOs(device.found)
  return (
    <span className="m-testdevices__head">
      <strong className="m-t-headline">{device.name}</strong>
      {model !== '' && <span className="m-secondary">{model}</span>}
      <code className="m-t-mono-sm m-tertiary">{device.id}</code>
    </span>
  )
}

/** A row of the device list: what it is, its state or Share, and a mark when Save found an error in its fields. */
function DeviceRow({
  device,
  optionId,
  selected,
  active,
  invalid,
  onSelect,
  onShare,
}: {
  device: ListedDevice
  optionId: string
  selected: boolean
  active: boolean
  invalid: boolean
  onSelect: () => void
  onShare: () => void
}): JSX.Element {
  const found = device.found
  return (
    <li
      id={optionId}
      role="option"
      aria-selected={selected}
      data-device={device.id}
      data-active={active ? '' : undefined}
      className="m-list__row m-testdevices__device"
      onClick={onSelect}
    >
      <div className="m-list__main">
        <strong>{device.name}</strong>
        <span className="m-secondary">
          {[found?.platform, found?.kind, found?.model, found?.osVersion]
            .filter((part) => part != null && part !== '')
            .join(' · ')}
        </span>
        <code className="m-t-mono-sm m-secondary">{device.id}</code>
      </div>
      {invalid && <StatusPill status="error" label="Check its fields" quiet />}
      {device.state === 'shared' ? (
        <StatusPill status="ready" label="Shared" quiet />
      ) : device.state === 'waiting' ? (
        <StatusPill status="pending" label={WAITING} quiet />
      ) : device.state === 'missing' ? (
        <StatusPill status="unchecked" label="Not found now" quiet />
      ) : (
        <Button
          size="sm"
          variant="tinted"
          aria-label={`Share ${device.name}`}
          onClick={(event) => {
            event.stopPropagation()
            onShare()
          }}
        >
          Share
        </Button>
      )}
    </li>
  )
}

/**
 * The device list: one listbox of every found device, every shared device
 * not found now, and every device waiting to be unshared. A click, or ↑/↓
 * then Enter or Space, selects a row.
 */
function DeviceList({
  label,
  devices,
  selected,
  invalid,
  onSelect,
  onShare,
}: {
  label: string
  devices: ListedDevice[]
  selected: string | undefined
  invalid: (id: string) => boolean
  onSelect: (id: string) => void
  onShare: (device: ListedDevice) => void
}): JSX.Element {
  const base = useId()
  const [active, setActive] = useState<string | undefined>()
  const at = devices.findIndex((device) => device.id === (active ?? selected))
  const current = at < 0 ? undefined : devices[at]
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next =
        at < 0
          ? step > 0
            ? 0
            : devices.length - 1
          : Math.min(devices.length - 1, Math.max(0, at + step))
      setActive(devices[next]?.id)
    } else if (
      (event.key === 'Enter' || event.key === ' ') &&
      current != null
    ) {
      event.preventDefault()
      onSelect(current.id)
    }
  }
  const optionId = (id: string): string =>
    `${base}-${devices.findIndex((device) => device.id === id)}`
  return (
    <ul
      className="m-list m-testdevices__devices"
      role="listbox"
      aria-label={label}
      tabIndex={0}
      aria-activedescendant={current == null ? undefined : optionId(current.id)}
      onKeyDown={onKeyDown}
    >
      {devices.map((device) => (
        <DeviceRow
          key={device.id}
          device={device}
          optionId={optionId(device.id)}
          selected={device.id === selected}
          active={device.id === current?.id}
          invalid={invalid(device.id)}
          onSelect={() => {
            setActive(device.id)
            onSelect(device.id)
          }}
          onShare={() => {
            setActive(device.id)
            onShare(device)
          }}
        />
      ))}
    </ul>
  )
}

/** One shared device's fields. */
function SharedFields({
  device,
  head,
  found,
  errors,
  secrets,
  conditioners,
  notice,
  onChange,
  onUnshare,
  onEndAndUnshare,
}: {
  device: DraftDevice
  /** Its head: name, model and OS, id. */
  head: ReactNode
  found: DiscoveredDeviceView | undefined
  errors: Record<string, string>
  secrets: string[]
  /** The paired conditioners, once read. */
  conditioners: ConditionerView[] | undefined
  /** Why the device is pushed without its shaping, if it is. */
  notice: string | undefined
  onChange: (device: DraftDevice) => void
  onUnshare: () => void
  onEndAndUnshare: () => void
}): JSX.Element {
  const set =
    (field: keyof DraftDevice): ((value: string) => void) =>
    (value: string): void =>
      onChange({ ...device, [field]: value })
  const label = device.name || found?.name || device.id
  const leased = found?.lease != null || (found?.reservations?.length ?? 0) > 0
  return (
    <fieldset className="m-fieldset m-stack" aria-label={label}>
      <legend>{head}</legend>
      <TextInput
        label="Name"
        optional
        value={device.name}
        onChange={set('name')}
        placeholder={found?.name}
        maxLength={64}
        autoComplete="off"
      />
      <TextInput
        label="Description"
        optional
        value={device.description}
        onChange={set('description')}
        maxLength={500}
        autoComplete="off"
      />
      {device.id !== COMPUTER_DEVICE && (
        <>
          <TextAreaInput
            label="Capabilities (JSON)"
            optional
            mono
            rows={3}
            value={device.capabilities}
            onChange={set('capabilities')}
            error={errors[`${device.id}.capabilities`]}
          />
          <SelectInput
            label="Traffic shaping"
            value={device.shapingKind}
            onChange={(value) =>
              onChange({ ...device, shapingKind: value as ShapingKind })
            }
            options={[
              { value: 'none', label: 'None' },
              { value: 'conditioner', label: 'UDM conditioner' },
              { value: 'custom', label: 'Custom calls (JSON)' },
            ]}
          />
          <Reveal open={device.shapingKind === 'conditioner'}>
            {device.shapingKind === 'conditioner' && (
              <ConditionerChoice
                device={device}
                conditioners={conditioners}
                error={errors[`${device.id}.conditioner`]}
                notice={notice}
                onChange={set('conditioner')}
              />
            )}
          </Reveal>
          <Reveal open={device.shapingKind === 'custom'}>
            {device.shapingKind === 'custom' && (
              <TextAreaInput
                label="Custom calls (JSON)"
                mono
                rows={4}
                value={device.shaping}
                onChange={set('shaping')}
                error={errors[`${device.id}.shaping`]}
                help={
                  secrets.length === 0
                    ? '{"setTrafficShape": {…}, "resetTrafficShape": {…}}. No shaping secrets yet: add them in Settings → Test secrets.'
                    : `{"setTrafficShape": {…}, "resetTrafficShape": {…}}. Secrets: ${secrets
                        .map((name) => `{{secret:${name}}}`)
                        .join(', ')}`
                }
              />
            )}
          </Reveal>
          <TextInput
            label="Lease maximum (minutes)"
            optional
            value={device.leaseMaxMinutes}
            onChange={set('leaseMaxMinutes')}
            error={errors[`${device.id}.leaseMax`]}
            help="Empty: the cluster’s maximum."
            inputMode="numeric"
            mono
            autoComplete="off"
          />
        </>
      )}
      <div className="m-row">
        <Button
          size="sm"
          variant="secondary"
          aria-label={`Unshare ${label}`}
          onClick={onUnshare}
        >
          Unshare
        </Button>
        {leased && (
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Unshare ${label} and end its lease`}
            onClick={onEndAndUnshare}
          >
            Unshare and end lease
          </Button>
        )}
      </div>
    </fieldset>
  )
}

/**
 * The conditioner a device shapes through: the paired ones by name and
 * address, and a saved id none of them has, which must be changed.
 */
function ConditionerChoice({
  device,
  conditioners,
  error,
  notice,
  onChange,
}: {
  device: DraftDevice
  conditioners: ConditionerView[] | undefined
  error: string | undefined
  notice: string | undefined
  onChange: (value: string) => void
}): JSX.Element {
  const listed = conditioners ?? []
  const unknown =
    device.conditioner !== '' &&
    conditioners != null &&
    !listed.some((entry) => String(entry.id) === device.conditioner)
  const options = [
    ...(device.conditioner === ''
      ? [{ value: '', label: 'Pick a conditioner' }]
      : []),
    ...(unknown
      ? [{ value: device.conditioner, label: notPaired(device.conditioner) }]
      : []),
    ...listed.map((entry) => ({
      value: String(entry.id),
      label: `${entry.name} (${entry.host})`,
    })),
  ]
  return (
    <SelectInput
      label="Conditioner"
      value={device.conditioner}
      onChange={onChange}
      options={options}
      error={
        error ??
        (unknown
          ? `${notPaired(device.conditioner)}; pick another before saving.`
          : undefined)
      }
      help={
        notice ??
        (conditioners != null && listed.length === 0
          ? 'No conditioner is paired: pair one under Admin → Nodes → Pair a node.'
          : 'Shapes this device’s Wi-Fi address on the gateway.')
      }
    />
  )
}

/**
 * Whether the device part of the form differs from the view: its devices,
 * the screen (a device too) or the adb path.
 */
export function devicesChanged(
  view: NodeDevicesView,
  devices: readonly DraftDevice[] | undefined,
  adbPath: string | undefined,
): boolean {
  return (
    (devices != null &&
      JSON.stringify(devices) !== JSON.stringify(draftOf(view))) ||
    (adbPath != null && adbPath !== (view.engine.adbPath ?? ''))
  )
}

/** A part whose PUT succeeded, in the render that reloads its read. */
const RELOADING = 'reloading'

/** A read as it stood: its answer and its error, which a later answer or failure replaces. */
interface ReadAt<T> {
  data: T
  error: unknown
}

/**
 * The reads a save waits for before it drops the draft it sent: each part's
 * read as its reload started, its answer and its error, so only an answer
 * or a failure that reload (or a later read) brings drops it, never a poll
 * that landed while the PUT was out, nor an error an earlier poll left.
 */
interface Sent {
  devices?: ReadAt<NodeDevicesView> | typeof RELOADING
  browsers?: ReadAt<NodeBrowsersView> | typeof RELOADING
}

export function NodeEditor({
  fingerprint,
  open = true,
  onClose,
  onExited,
}: {
  fingerprint: string
  /** False while the sheet leaves; its owner unmounts it on `onExited`. */
  open?: boolean
  onClose: () => void
  onExited?: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const read = useNodeView(fingerprint)
  const browsersRead = useBrowsersView(fingerprint)
  const secrets = useResource(TEST_SECRETS_SETTINGS_PATH, asTestSecretsSetting)
  const conditioners = useResource(CONDITIONERS_PATH, asConditionerViews)
  const view = read.data
  const browsersView = browsersRead.data
  // The form's edits; until the first (and again once a save is read back)
  // it shows the node's configuration as read.
  const [devices, setDevices] = useState<DraftDevice[] | undefined>()
  const [typedAdbPath, setAdbPath] = useState<string | undefined>()
  const [counts, setCounts] = useState<BrowserCounts | undefined>()
  const devicesDirty =
    view != null && devicesChanged(view, devices, typedAdbPath)
  const countsDirty =
    counts != null &&
    browsersView != null &&
    countsChanged(counts, browsersView)
  const dirty = devicesDirty || countsDirty
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<string | undefined>()
  const [browsersFailure, setBrowsersFailure] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  // A saved part's draft stays until its read comes back, so the form never
  // shows the old values in between.
  const [sent, setSent] = useState<Sent>({})
  const [ending, setEnding] = useState<string | undefined>()
  // The device shown on the right: none until a row is chosen.
  const [selected, setSelected] = useState<string | undefined>()
  const draft = devices ?? (view == null ? [] : draftOf(view))
  const adbPath = typedAdbPath ?? view?.engine.adbPath ?? ''
  useEffect(() => {
    if (sent.devices == null) return
    if (sent.devices === RELOADING) {
      // This commit started the reload: the read as it stands is the old one.
      const before = { data: read.data, error: read.error }
      if (before.data != null)
        setSent((was) => ({
          ...was,
          devices: before as ReadAt<NodeDevicesView>,
        }))
      return
    }
    if (read.data === sent.devices.data && read.error === sent.devices.error)
      return
    setDevices(undefined)
    setAdbPath(undefined)
    setSent(({ devices: _, ...rest }) => rest)
  }, [sent.devices, read.data, read.error])
  useEffect(() => {
    if (sent.browsers == null) return
    if (sent.browsers === RELOADING) {
      const before = { data: browsersRead.data, error: browsersRead.error }
      if (before.data != null)
        setSent((was) => ({
          ...was,
          browsers: before as ReadAt<NodeBrowsersView>,
        }))
      return
    }
    if (
      browsersRead.data === sent.browsers.data &&
      browsersRead.error === sent.browsers.error
    )
      return
    setCounts(undefined)
    setSent(({ browsers: _, ...rest }) => rest)
  }, [sent.browsers, browsersRead.data, browsersRead.error])
  const saving = busy || sent.devices != null || sent.browsers != null
  const count = (set: BrowserSet, value: number): void => {
    if (browsersView == null) return
    setCounts((was) => ({ ...(was ?? browsersView.sets), [set]: value }))
  }
  const change = (next: DraftDevice[]): void => {
    setDevices(next)
  }
  const sharedIds = new Set(draft.map((device) => device.id))
  // Unshared while leased: never in the form, so a save cannot share it again.
  const waiting = (view?.shared ?? []).filter(
    (device) => device.unshareAfterLease && !sharedIds.has(device.id),
  )
  const waitingIds = new Set(waiting.map((device) => device.id))
  const found = (id: string): DiscoveredDeviceView | undefined =>
    view?.discovered.find((device) => device.id === id)
  const share = (device: DiscoveredDeviceView): void => {
    change([...draft, blankDevice(device.id, device.name ?? '')])
    setSelected(device.id)
  }
  const screenShared = sharedIds.has(COMPUTER_DEVICE)
  const screenSecrets =
    view == null ? undefined : secrets.data?.screens[view.node.fingerprint]
  /**
   * Sends what changed: the device configuration (`PUT …/devices`), then the
   * browser counts (`PUT …/browsers`). A failed request keeps its part of
   * the draft and says why: the devices' above the columns, the browsers'
   * under their block.
   */
  const save = async (): Promise<void> => {
    if (view == null) return
    const sendDevices = devicesDirty
    const sendCounts = countsDirty
    let body: { devices: NodeDeviceInput[] } | undefined
    if (sendDevices) {
      const input = inputOf(
        draft,
        conditioners.data == null
          ? undefined
          : new Set(conditioners.data.map((entry) => entry.id)),
      )
      setErrors(input.errors)
      const invalid = draft.find((device) =>
        Object.keys(input.errors).some((key) =>
          key.startsWith(`${device.id}.`),
        ),
      )
      if (invalid != null) {
        setSelected(invalid.id)
        return
      }
      body = { devices: input.devices }
    }
    setBusy(true)
    setFailure(undefined)
    setBrowsersFailure(undefined)
    // The parts saved, and whether every part sent was.
    let saved = false
    let refused = false
    try {
      if (body != null) {
        try {
          await client.put(nodeDevicesPath(fingerprint), asNodeDevicesView, {
            body: {
              ...body,
              engine: adbPath.trim() === '' ? {} : { adbPath: adbPath.trim() },
            },
          })
        } catch (error) {
          setFailure((error as Error).message)
          return
        }
        saved = true
        setSent((was) => ({ ...was, devices: RELOADING }))
        read.reload()
      }
      if (sendCounts && counts != null && browsersView != null) {
        try {
          await client.put(nodeBrowsersPath(fingerprint), asNodeBrowsersView, {
            body: browsersFormInput(counts, browsersView).body,
          })
        } catch (error) {
          refused = true
          setBrowsersFailure((error as Error).message)
          return
        }
        saved = true
        setSent((was) => ({ ...was, browsers: RELOADING }))
        browsersRead.reload()
      }
    } finally {
      setBusy(false)
      // Saved in part, the toast names the part: the refusal is under the block.
      if (saved)
        toast({
          text: refused
            ? `Saved ${view.node.name}’s devices`
            : `Saved ${view.node.name}`,
          icon: 'check_circle',
        })
    }
  }
  const endAndUnshare = async (id: string): Promise<void> => {
    setBusy(true)
    try {
      await client.delete(
        `${nodeDevicePath(fingerprint, id)}?endLeases=true`,
        asNodeDevicesView,
      )
      toast({ text: 'Unshared, and its lease ended', icon: 'check_circle' })
      setEnding(undefined)
      if (devices != null)
        setDevices(devices.filter((device) => device.id !== id))
      read.reload()
    } catch (error) {
      setFailure((error as Error).message)
      setEnding(undefined)
    } finally {
      setBusy(false)
    }
  }
  const buildAgain = async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      await client.post(wdaBuildPath(fingerprint), asUnknown, {
        body: {},
      })
      toast({ text: 'Building WebDriverAgent again', icon: 'check_circle' })
      read.reload()
    } catch (error) {
      setFailure((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  // Every found device, then every shared one not found now, then every one
  // waiting for its lease that is not found either; never the node's screen.
  const listed: ListedDevice[] = []
  if (view != null) {
    const named = (id: string, name?: string): string =>
      (draft.find((device) => device.id === id)?.name || name) ??
      found(id)?.name ??
      id
    for (const device of view.discovered)
      if (device.id !== COMPUTER_DEVICE)
        listed.push({
          id: device.id,
          name: named(device.id),
          found: device,
          state: sharedIds.has(device.id)
            ? 'shared'
            : waitingIds.has(device.id)
              ? 'waiting'
              : 'found',
        })
    const seen = new Set(listed.map((device) => device.id))
    for (const device of draft)
      if (device.id !== COMPUTER_DEVICE && !seen.has(device.id)) {
        listed.push({
          id: device.id,
          name: named(device.id),
          found: undefined,
          state: 'missing',
        })
        seen.add(device.id)
      }
    for (const device of waiting)
      if (device.id !== COMPUTER_DEVICE && !seen.has(device.id))
        listed.push({
          id: device.id,
          name: named(device.id, device.name),
          found: undefined,
          state: 'waiting',
        })
  }
  const chosen = listed.find((device) => device.id === selected)
  const chosenDraft =
    chosen == null ? undefined : draft.find((device) => device.id === chosen.id)
  const invalid = (id: string): boolean =>
    Object.keys(errors).some((key) => key.startsWith(`${id}.`))
  const applied = view == null ? undefined : appliedState(view)
  const wda = view == null ? undefined : wdaState(view)
  const capture = view == null ? null : captureState(view)
  const rebuild = view?.wda?.state === 'failed' || view?.wda?.state === 'ready'
  const shapingNames = Object.keys(secrets.data?.shaping ?? {}).sort()
  return (
    <>
      <Sheet
        open={open}
        size="large"
        dirty={dirty}
        onClose={onClose}
        {...(onExited == null ? {} : { onExited })}
        title={view == null ? 'Node' : `${view.node.name}’s test devices`}
        footer={(close) => (
          <>
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
            <Button
              variant="primary"
              icon="check"
              busy={saving}
              disabled={!dirty && !saving}
              onClick={() => void save()}
            >
              Save
            </Button>
          </>
        )}
      >
        <Resize>
          {view == null ? (
            <p className="m-secondary" key="loading">
              {read.error?.message ?? 'Loading the node…'}
            </p>
          ) : (
            <div className="m-stack m-stack--lg" key="editor">
              <div className="m-row" aria-label="State">
                {applied != null && (
                  <StatusPill status={applied.status} label={applied.label} />
                )}
                {wda != null && (
                  <StatusPill status={wda.status} label={wda.label} />
                )}
                {rebuild && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="refresh"
                    busy={busy}
                    onClick={() => void buildAgain()}
                  >
                    Build again
                  </Button>
                )}
              </div>
              <Reveal open={failure != null}>
                {failure != null && (
                  <p className="m-field__error" role="alert">
                    {failure}
                  </p>
                )}
              </Reveal>
              <div className="m-testdevices__editor">
                <div className="m-stack m-stack--lg">
                  <NodeBrowsers
                    fingerprint={fingerprint}
                    name={view.node.name}
                    read={browsersRead}
                    counts={counts}
                    onCount={count}
                    saveError={browsersFailure}
                  />
                  <section aria-label="This node’s screen" className="m-stack">
                    <h3 className="m-t-headline">This node’s screen</h3>
                    <CheckboxInput
                      label="Share this node’s screen"
                      checked={screenShared}
                      disabled={waitingIds.has(COMPUTER_DEVICE)}
                      onChange={(checked) =>
                        change(
                          checked
                            ? [...draft, blankDevice(COMPUTER_DEVICE)]
                            : draft.filter(
                                (device) => device.id !== COMPUTER_DEVICE,
                              ),
                        )
                      }
                      help={
                        waitingIds.has(COMPUTER_DEVICE)
                          ? `${WAITING}.`
                          : screenSecrets == null
                            ? 'Its screen credentials are not set: set them in Settings → Test secrets.'
                            : 'Its screen credentials are set.'
                      }
                    />
                    <TextInput
                      label="adb path"
                      optional
                      value={adbPath}
                      onChange={(value) => {
                        setAdbPath(value)
                      }}
                      help="Where this node’s adb is, when it is not on the engine’s PATH."
                      mono
                      verbatim
                      autoComplete="off"
                    />
                  </section>
                  {capture != null && (
                    <section
                      aria-label="iPhone screen capture"
                      className="m-stack"
                    >
                      <h3 className="m-t-headline">
                        iPhone screen capture on {view.node.name}
                      </h3>
                      <div className="m-row">
                        <StatusPill
                          status={capture.status}
                          label={capture.label}
                        />
                      </div>
                      <p>{capture.sentence}</p>
                    </section>
                  )}
                  <section aria-label="Found devices" className="m-stack">
                    <h3 className="m-t-headline">Found on {view.node.name}</h3>
                    {listed.length === 0 ? (
                      <p className="m-secondary">
                        {view.node.connected
                          ? 'Its engine found no devices.'
                          : 'The node is offline; nothing found yet.'}
                      </p>
                    ) : (
                      <DeviceList
                        label={`Found on ${view.node.name}`}
                        devices={listed}
                        selected={chosen?.id}
                        invalid={invalid}
                        onSelect={setSelected}
                        onShare={(device) => {
                          if (device.found != null) share(device.found)
                        }}
                      />
                    )}
                  </section>
                </div>
                <section aria-label="Device" className="m-testdevices__detail">
                  <Resize>
                    {chosen == null ? (
                      <div key="none">
                        <EmptyState icon="mobile">
                          Choose a device on the left to see and edit it.
                        </EmptyState>
                      </div>
                    ) : (
                      <div
                        key={`${chosen.id}:${chosenDraft != null ? 'shared' : 'unshared'}`}
                        className="m-testdevices__panel"
                        data-device={chosen.id}
                      >
                        {chosenDraft != null ? (
                          <SharedFields
                            device={chosenDraft}
                            head={<DeviceHead device={chosen} />}
                            found={chosen.found}
                            errors={errors}
                            secrets={shapingNames}
                            conditioners={conditioners.data}
                            notice={
                              view.deviceNotices?.[chosen.id] ?? view.notice
                            }
                            onChange={(next) =>
                              change(
                                draft.map((entry) =>
                                  entry.id === chosen.id ? next : entry,
                                ),
                              )
                            }
                            onUnshare={() =>
                              change(
                                draft.filter((entry) => entry.id !== chosen.id),
                              )
                            }
                            onEndAndUnshare={() => setEnding(chosen.id)}
                          />
                        ) : (
                          <div className="m-stack">
                            <DeviceHead device={chosen} />
                            <p className="m-secondary">
                              {chosen.state === 'waiting'
                                ? `${WAITING}.`
                                : chosen.found == null
                                  ? 'Not shared, and not found on this node now.'
                                  : 'Not shared: the cluster cannot lease it.'}
                            </p>
                            {chosen.found != null &&
                              chosen.state !== 'waiting' && (
                                <div className="m-row">
                                  <Button
                                    size="sm"
                                    variant="tinted"
                                    aria-label={`Share ${chosen.name}`}
                                    onClick={() => {
                                      if (chosen.found != null)
                                        share(chosen.found)
                                    }}
                                  >
                                    Share
                                  </Button>
                                </div>
                              )}
                          </div>
                        )}
                      </div>
                    )}
                  </Resize>
                </section>
              </div>
            </div>
          )}
        </Resize>
      </Sheet>
      <Alert
        open={ending != null}
        title="Unshare and end its lease?"
        message={`${ending ?? ''} is leased or reserved. Its holder loses it now.`}
        confirm="Unshare and end lease"
        tone="danger"
        busy={busy}
        onConfirm={() => {
          if (ending != null) void endAndUnshare(ending)
        }}
        onCancel={() => setEnding(undefined)}
      />
    </>
  )
}
