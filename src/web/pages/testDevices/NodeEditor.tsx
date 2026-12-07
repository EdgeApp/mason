// A node's device configuration, edited on the master: a list of its
// devices (the ones its engine found, then the shared ones it does not list
// now, then its own screen, `mac`) beside the one chosen's sharing
// settings. Each row names the device (never only its id when anything is
// known of it, from its node's report or what it was last seen as), says
// what it is, whether it is shared, leased, reserved or waiting for its
// lease to end, what to do when a found phone is not ready, and marks
// unsaved changes. Share adds a device under its found name; a shared one
// takes a name, a description, its capabilities and traffic shaping as
// JSON (the shaping secrets' names listed), and a lease maximum; Unshare
// drops it (a leased one waits for its lease, shown with no controls and
// kept out of later saves), and "Unshare and end lease" ends the lease
// first. The screen takes a name and a description. Below the list and
// details: the adb path, with the adb the node uses (or why it has none)
// and "Restart adb server" when another adb's server holds the adb port,
// then the node's applied and WebDriverAgent state. Edits to any device are
// kept while another is chosen (one shared only in the form stays listed,
// Not connected, if its node stops listing it); Save is one PUT of the
// whole configuration. "Build again" rebuilds WebDriverAgent for a node
// whose build failed or is ready. The node is read again every 3 s while
// the editor is open, so a phone allowed meanwhile turns ready in place. At
// phone width one pane shows: the list, or the chosen device with
// "Devices" to go back; focus follows to the device's heading and back to
// its row.
import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react'
import { asUnknown } from 'cleaners'
import {
  ADB_SOURCE_NAMES,
  adbRestartPath,
  type AdbStatus,
  asAdbStatus,
  asNodeDevicesView,
  asTestSecretsSetting,
  COMPUTER_DEVICE,
  nodeDevicePath,
  nodeDevicesPath,
  TEST_SECRETS_SETTINGS_PATH,
  type DiscoveredDeviceView,
  type NodeDevice,
  type NodeDeviceInput,
  type NodeDevicesView,
  wdaBuildPath,
} from '../../../shared/api/testDevices.js'
import { useApi } from '../../api/context.js'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { useResource } from '../../hooks/useResource.js'
import { Alert } from '../../ui/Alert.js'
import { Button } from '../../ui/Button.js'
import { cx } from '../../ui/cx.js'
import { TextAreaInput, TextInput } from '../../ui/Field.js'
import { Icon } from '../../ui/Icon.js'
import { Sheet } from '../../ui/Sheet.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { useToast } from '../../ui/Toast.js'
import { platformName } from './DevicesTab.js'
import { appliedState, useNodeView, wdaState } from './NodesTab.js'

/** How often the open editor reads the node again; a test shortens it. */
export const rereading = { ms: 3_000 }

/** The lines under the adb path: the adb in use and its source, or why there is none; another adb's server, with Restart. */
export function AdbLines({
  adb,
  busy,
  onRestart,
}: {
  adb: AdbStatus | undefined
  busy: boolean
  onRestart: () => void
}): JSX.Element | null {
  if (adb == null) return null
  return (
    <>
      {adb.path == null || adb.source === 'none' || adb.error != null ? (
        <p className="m-field__error">
          <Icon name="error" />
          {adb.error ?? "No adb on this node: Android phones can't be found."}
        </p>
      ) : (
        <p className="m-field__help">
          Using <code>{adb.path}</code> ({ADB_SOURCE_NAMES[adb.source]})
        </p>
      )}
      {adb.foreignServer != null && (
        <div className="m-row">
          <p className="m-field__help">
            Another adb server (<code>{adb.foreignServer.path}</code>, pid{' '}
            {adb.foreignServer.pid}) is running
          </p>
          <Button
            size="sm"
            variant="secondary"
            icon="refresh"
            busy={busy}
            onClick={onRestart}
          >
            Restart adb server
          </Button>
        </div>
      )}
    </>
  )
}

/** One shared device as the form holds it: text fields as typed. */
export interface DraftDevice {
  id: string
  name: string
  description: string
  capabilities: string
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
      shaping:
        device.shaping == null ? '' : JSON.stringify(device.shaping, null, 2),
      leaseMaxMinutes: minutesOf(device.leaseMaxSeconds),
      ...(device.leaseMaxSeconds == null
        ? {}
        : { leaseMaxSeconds: device.leaseMaxSeconds }),
    }))
}

/** What a device unshared while leased shows until its lease ends. */
const WAITING = 'Unshares when its lease ends'

/** The screen's row title when it has no name. */
const SCREEN = 'This node’s screen'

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

/** The form's errors by `<id>.<field>`, and the configuration to send when there are none. */
export function inputOf(devices: readonly DraftDevice[]): {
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
      const shaping = jsonObject(device.shaping)
      if (shaping.error != null) errors[`${device.id}.shaping`] = shaping.error
      else if (shaping.value != null)
        entry.shaping = shaping.value as unknown as NodeDeviceInput['shaping']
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

/** A blank shared device: Share's starting point, named as it was found. */
const shareDraft = (id: string, name = ''): DraftDevice => ({
  id,
  name,
  description: '',
  capabilities: '',
  shaping: '',
  leaseMaxMinutes: '',
})

/** Whether two drafts send the same configuration. */
const sameDraft = (
  a: DraftDevice | undefined,
  b: DraftDevice | undefined,
): boolean => JSON.stringify(a) === JSON.stringify(b)

/** One row of the device list, and what the details pane shows for it. */
export interface DeviceEntry {
  id: string
  /** The engine lists it now. */
  found?: DiscoveredDeviceView
  /** Its stored row, while it is shared or waits for its lease. */
  stored?: NodeDevice
  /** The form's configuration of it while it is shared there; absent when not. */
  draft?: DraftDevice
  /** Unshared while leased: no controls until its lease ends. */
  waiting: boolean
  /** Its draft differs from what was read. */
  unsaved: boolean
}

/**
 * A row's title: its name as edited (or stored, with no draft), the
 * screen's own title, the name or model its node lists, what it was last
 * seen as, its description as edited (or stored); its id only when nothing
 * is known of it. A name or description cleared in the draft is cleared.
 */
export function titleOf(entry: DeviceEntry): string {
  const seen = entry.stored?.lastSeen
  const draft = entry.draft
  const named = [
    draft == null ? entry.stored?.name : draft.name,
    entry.id === COMPUTER_DEVICE ? SCREEN : undefined,
    entry.found?.name,
    entry.found?.model,
    seen?.name,
    seen?.model,
    draft == null ? entry.stored?.description : draft.description,
  ].find(
    // A mock's or an emulator's name can be its id: that names nothing more.
    (part) => part != null && part.trim() !== '' && part.trim() !== entry.id,
  )
  return named?.trim() ?? entry.id
}

/**
 * `Android · SM-S911U · 16`: each from the found device, else from what it
 * was last seen as (a phone not ready lists no model or OS).
 */
export function descriptorsOf(entry: DeviceEntry): string {
  const found = entry.found
  const seen = entry.stored?.lastSeen
  const either = (
    field: 'platform' | 'model' | 'osVersion',
  ): string | undefined =>
    [found?.[field], seen?.[field]].find((part) => part != null && part !== '')
  const platform = either('platform')
  return [
    platform == null ? undefined : platformName(platform),
    either('model'),
    either('osVersion'),
  ]
    .filter((part) => part != null)
    .join(' · ')
}

/** A row's one badge: its sharing, lease or reservation. */
export function badgeOf(entry: DeviceEntry): { status: string; label: string } {
  if (entry.waiting) return { status: 'retiring', label: WAITING }
  if (entry.draft == null) return { status: 'not_set_up', label: 'Not shared' }
  if (entry.found?.lease != null) return { status: 'busy', label: 'Leased' }
  if ((entry.found?.reservations?.length ?? 0) > 0)
    return { status: 'pending', label: 'Reserved' }
  if (entry.found == null && entry.id !== COMPUTER_DEVICE)
    return { status: 'disconnected', label: 'Not connected' }
  return { status: 'ready', label: 'Shared' }
}

/** What to do about a found device that is not ready, when the engine says. */
const notReady = (entry: DeviceEntry): string | undefined =>
  entry.found?.ready === false ? entry.found.statusMessage : undefined

/** One row of the list: title, id, descriptors, badge, what to do, and the unsaved marker. */
function DeviceOption({
  entry,
  selected,
  focusable,
  onChoose,
}: {
  entry: DeviceEntry
  selected: boolean
  focusable: boolean
  onChoose: () => void
}): JSX.Element {
  const title = titleOf(entry)
  const descriptors = descriptorsOf(entry)
  const badge = badgeOf(entry)
  const message = notReady(entry)
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={focusable ? 0 : -1}
      data-device={entry.id}
      className="m-testdevices__device"
      onClick={onChoose}
    >
      <span className="m-testdevices__device-title">
        <strong>{title}</strong>
        {entry.unsaved && (
          <span
            className="m-testdevices__unsaved"
            role="img"
            aria-label="Unsaved changes"
            title="Unsaved changes"
          />
        )}
      </span>
      {title !== entry.id && <code className="m-secondary">{entry.id}</code>}
      {descriptors !== '' && <span className="m-secondary">{descriptors}</span>}
      <StatusPill status={badge.status} label={badge.label} quiet />
      {message != null && (
        <span className="m-testdevices__status">
          <Icon name="warning" />
          {message}
        </span>
      )}
    </div>
  )
}

/** The device list: a listbox ArrowUp/ArrowDown/Home/End move through, Enter or a click chooses. */
function DeviceList({
  entries,
  selected,
  onChoose,
}: {
  entries: readonly DeviceEntry[]
  selected: string | undefined
  onChoose: (id: string) => void
}): JSX.Element {
  const list = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<string | undefined>()
  const ids = entries.map((entry) => entry.id)
  const current =
    active != null && ids.includes(active)
      ? active
      : selected != null && ids.includes(selected)
        ? selected
        : ids[0]
  const move = (id: string | undefined): void => {
    if (id == null) return
    setActive(id)
    list.current
      ?.querySelector<HTMLElement>(`[data-device="${CSS.escape(id)}"]`)
      ?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const at = current == null ? -1 : ids.indexOf(current)
    switch (event.key) {
      case 'ArrowDown':
        move(ids[Math.min(ids.length - 1, at + 1)])
        break
      case 'ArrowUp':
        move(ids[Math.max(0, at - 1)])
        break
      case 'Home':
        move(ids[0])
        break
      case 'End':
        move(ids[ids.length - 1])
        break
      case 'Enter':
      case ' ':
        if (current != null) onChoose(current)
        break
      default:
        return
    }
    event.preventDefault()
  }
  return (
    <div
      ref={list}
      role="listbox"
      aria-label="Devices"
      className="m-testdevices__devices"
      onKeyDown={onKeyDown}
    >
      {entries.map((entry) => (
        <DeviceOption
          key={entry.id}
          entry={entry}
          selected={entry.id === selected}
          focusable={entry.id === current}
          onChoose={() => {
            setActive(entry.id)
            onChoose(entry.id)
          }}
        />
      ))}
    </div>
  )
}

/** One shared device's fields. */
function SharedFields({
  device,
  label,
  found,
  errors,
  secrets,
  onChange,
  onUnshare,
  onEndAndUnshare,
}: {
  device: DraftDevice
  label: string
  found: DiscoveredDeviceView | undefined
  errors: Record<string, string>
  secrets: string[]
  onChange: (device: DraftDevice) => void
  onUnshare: () => void
  onEndAndUnshare: () => void
}): JSX.Element {
  const set =
    (field: keyof DraftDevice): ((value: string) => void) =>
    (value: string): void =>
      onChange({ ...device, [field]: value })
  const leased = found?.lease != null || (found?.reservations?.length ?? 0) > 0
  return (
    <fieldset className="m-fieldset m-stack" aria-label={label}>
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
          <TextAreaInput
            label="Traffic shaping (JSON)"
            optional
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

const seenAt = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

/** The chosen device: what it is, and its sharing settings or Share. */
function DeviceDetails({
  entry,
  errors,
  secrets,
  screenCredentials,
  onChange,
  onShare,
  onUnshare,
  onEndAndUnshare,
}: {
  entry: DeviceEntry
  errors: Record<string, string>
  secrets: string[]
  /** For `mac`: whether the node's screen credentials are set. */
  screenCredentials: boolean
  onChange: (device: DraftDevice) => void
  onShare: () => void
  onUnshare: () => void
  onEndAndUnshare: () => void
}): JSX.Element {
  const title = titleOf(entry)
  const descriptors = descriptorsOf(entry)
  const badge = badgeOf(entry)
  const message = notReady(entry)
  const seen = entry.stored?.lastSeen
  const screen = entry.id === COMPUTER_DEVICE
  return (
    <div className="m-stack">
      <div className="m-testdevices__heading">
        <h3 className="m-t-headline" tabIndex={-1}>
          {title}
        </h3>
        {title !== entry.id && <code className="m-secondary">{entry.id}</code>}
        {descriptors !== '' && (
          <span className="m-secondary">{descriptors}</span>
        )}
        <div className="m-row">
          <StatusPill status={badge.status} label={badge.label} quiet />
          {entry.found == null && !screen && seen != null && (
            <span className="m-secondary">
              Last seen {seenAt.format(new Date(seen.at))}
            </span>
          )}
        </div>
        {message != null && (
          <span className="m-testdevices__status">
            <Icon name="warning" />
            {message}
          </span>
        )}
      </div>
      {screen && (
        <p className="m-secondary">
          {screenCredentials
            ? 'Its screen credentials are set.'
            : 'Its screen credentials are not set: set them in Settings → Test secrets.'}
        </p>
      )}
      {entry.waiting ? (
        <p className="m-secondary">
          {WAITING}: its holder keeps it until then.
        </p>
      ) : entry.draft == null ? (
        <div className="m-row">
          <Button
            variant="tinted"
            icon="add"
            aria-label={`Share ${title}`}
            onClick={onShare}
          >
            Share
          </Button>
        </div>
      ) : (
        <SharedFields
          device={entry.draft}
          label={title}
          found={entry.found}
          errors={errors}
          secrets={secrets}
          onChange={onChange}
          onUnshare={onUnshare}
          onEndAndUnshare={onEndAndUnshare}
        />
      )}
    </div>
  )
}

/**
 * The list's rows from a node's view and the form's edits (`null` for a
 * device unshared there): found devices, then shared ones the engine does
 * not list now, then ones shared only in the form that it no longer lists
 * (an adb blip), then the node's screen.
 */
export function entriesOf(
  view: NodeDevicesView,
  edits: Readonly<Record<string, DraftDevice | null>>,
): DeviceEntry[] {
  const read = new Map(draftOf(view).map((draft) => [draft.id, draft]))
  const stored = new Map(view.shared.map((device) => [device.id, device]))
  const found = new Map(view.discovered.map((device) => [device.id, device]))
  const entry = (id: string): DeviceEntry => {
    const edit = edits[id]
    const draft = edit === undefined ? read.get(id) : (edit ?? undefined)
    const row = stored.get(id)
    const waiting = row?.unshareAfterLease === true && draft == null
    return {
      id,
      ...(found.has(id) ? { found: found.get(id)! } : {}),
      ...(row == null ? {} : { stored: row }),
      ...(draft == null ? {} : { draft }),
      waiting,
      unsaved:
        edit !== undefined && !sameDraft(edit ?? undefined, read.get(id)),
    }
  }
  const listed = [
    ...view.discovered.map((device) => device.id),
    ...view.shared.map((device) => device.id).filter((id) => !found.has(id)),
  ]
  const known = new Set(listed)
  // A draft with no stored row stays, Not connected, so it is still saved.
  const drafted = Object.keys(edits).filter(
    (id) => edits[id] != null && !known.has(id),
  )
  const ids = [...listed, ...drafted].filter((id) => id !== COMPUTER_DEVICE)
  return [...ids, COMPUTER_DEVICE].map(entry)
}

export function NodeEditor({
  fingerprint,
  onClose,
}: {
  fingerprint: string
  onClose: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const narrow = useMedia(NARROW)
  const read = useNodeView(fingerprint, { every: rereading.ms })
  const secrets = useResource(TEST_SECRETS_SETTINGS_PATH, asTestSecretsSetting)
  // The view a save or an end of lease answered, shown over the read it
  // followed until the next read lands, so saved fields never show old.
  const [answered, setAnswered] = useState<{
    view: NodeDevicesView
    over: NodeDevicesView | undefined
  }>()
  const lastRead = useRef(read.data)
  lastRead.current = read.data
  const view =
    answered != null && answered.over === read.data ? answered.view : read.data
  // The form's edits by device, kept while another device is chosen: a
  // draft, or null for a device unshared here. Until a save they stand
  // over the node's configuration as each read gives it.
  const [edits, setEdits] = useState<Record<string, DraftDevice | null>>({})
  const [selected, setSelected] = useState<string | undefined>()
  // At phone width: the list shown again, the chosen device kept.
  const [listing, setListing] = useState(false)
  // Where focus goes once a pane change at phone width has rendered.
  const focusNext = useRef<'details' | 'list' | undefined>(undefined)
  const editor = useRef<HTMLDivElement>(null)
  const [typedAdbPath, setAdbPath] = useState<string | undefined>()
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [ending, setEnding] = useState<string | undefined>()
  const entries = view == null ? [] : entriesOf(view, edits)
  const dirty = entries.some((entry) => entry.unsaved) || typedAdbPath != null
  const adbPath = typedAdbPath ?? view?.engine.adbPath ?? ''
  const chosen = entries.find((entry) => entry.id === selected)
  // The chosen device left the list with no draft: nothing is chosen.
  if (view != null && selected != null && chosen == null) setSelected(undefined)
  const choose = (id: string): void => {
    if (narrow) focusNext.current = 'details'
    setSelected(id)
    setListing(false)
  }
  useEffect(() => {
    const to = focusNext.current
    if (to == null) return
    focusNext.current = undefined
    editor.current
      ?.querySelector<HTMLElement>(
        to === 'details'
          ? '.m-testdevices__heading h3'
          : '[role="option"][aria-selected="true"]',
      )
      ?.focus()
  })
  const edit = (id: string, draft: DraftDevice | null): void =>
    setEdits((current) => ({ ...current, [id]: draft }))
  const screenSecrets =
    view == null ? undefined : secrets.data?.screens[view.node.fingerprint]
  const save = async (): Promise<void> => {
    const input = inputOf(
      entries.flatMap((entry) => (entry.draft == null ? [] : [entry.draft])),
    )
    setErrors(input.errors)
    const wrong = Object.keys(input.errors)[0]
    if (wrong != null) {
      // The first device with an error is shown with it.
      choose(wrong.slice(0, wrong.lastIndexOf('.')))
      return
    }
    setBusy(true)
    setFailure(undefined)
    try {
      const saved = await client.put(
        nodeDevicesPath(fingerprint),
        asNodeDevicesView,
        {
          body: {
            devices: input.devices,
            engine: adbPath.trim() === '' ? {} : { adbPath: adbPath.trim() },
          },
        },
      )
      setAnswered({ view: saved, over: lastRead.current })
      toast({
        text: `Saved ${view?.node.name ?? 'the node'}`,
        icon: 'check_circle',
      })
      setEdits({})
      setAdbPath(undefined)
      read.reload()
    } catch (error) {
      setFailure((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const endAndUnshare = async (id: string): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const ended = await client.delete(
        `${nodeDevicePath(fingerprint, id)}?endLeases=true`,
        asNodeDevicesView,
      )
      setAnswered({ view: ended, over: lastRead.current })
      toast({ text: 'Unshared, and its lease ended', icon: 'check_circle' })
      setEnding(undefined)
      setEdits((current) => {
        const rest = { ...current }
        delete rest[id]
        return rest
      })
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
  const restartAdb = async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      await client.post(adbRestartPath(fingerprint), asAdbStatus, {
        body: {},
      })
      toast({ text: 'Restarted the adb server', icon: 'check_circle' })
      read.reload()
    } catch (error) {
      setFailure((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const applied = view == null ? undefined : appliedState(view)
  const wda = view == null ? undefined : wdaState(view)
  const rebuild = view?.wda?.state === 'failed' || view?.wda?.state === 'ready'
  const shapingNames = Object.keys(secrets.data?.shaping ?? {}).sort()
  // At phone width one pane shows: the chosen device's, else the list.
  const pane = narrow
    ? chosen == null || listing
      ? 'list'
      : 'details'
    : 'both'
  const endingEntry = entries.find((entry) => entry.id === ending)
  return (
    <>
      <Sheet
        open
        size="wide"
        dirty={dirty}
        onClose={onClose}
        title={view == null ? 'Node' : `${view.node.name}’s test devices`}
        footer={(close) => (
          <>
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
            <Button
              variant="primary"
              icon="check"
              busy={busy}
              disabled={view == null}
              onClick={() => void save()}
            >
              Save
            </Button>
          </>
        )}
      >
        {view == null ? (
          <p className="m-secondary">
            {read.error?.message ?? 'Loading the node…'}
          </p>
        ) : (
          <div className="m-stack m-stack--lg">
            {failure != null && (
              <p className="m-field__error" role="alert">
                {failure}
              </p>
            )}
            <div
              ref={editor}
              className={cx(
                'm-testdevices__editor',
                pane !== 'both' && 'm-testdevices__editor--one',
              )}
            >
              {pane !== 'details' && (
                <section aria-label="Device list" className="m-stack">
                  {!view.node.connected && (
                    <p className="m-secondary">
                      The node is offline; its devices are as last found.
                    </p>
                  )}
                  <DeviceList
                    entries={entries}
                    selected={selected}
                    onChoose={choose}
                  />
                </section>
              )}
              {pane !== 'list' && (
                <section aria-label="Device settings" className="m-stack">
                  {pane === 'details' && (
                    <div>
                      <Button
                        size="sm"
                        variant="plain"
                        icon="chevron_left"
                        onClick={() => {
                          focusNext.current = 'list'
                          setListing(true)
                        }}
                      >
                        Devices
                      </Button>
                    </div>
                  )}
                  {chosen == null ? (
                    <p className="m-secondary m-testdevices__prompt">
                      Choose a device to see its sharing settings.
                    </p>
                  ) : (
                    <DeviceDetails
                      key={chosen.id}
                      entry={chosen}
                      errors={errors}
                      secrets={shapingNames}
                      screenCredentials={screenSecrets != null}
                      onChange={(draft) => edit(chosen.id, draft)}
                      onShare={() => {
                        // Shared again before a save: back to what was read.
                        if (
                          chosen.stored != null &&
                          !chosen.stored.unshareAfterLease
                        ) {
                          setEdits((current) => {
                            const rest = { ...current }
                            delete rest[chosen.id]
                            return rest
                          })
                          return
                        }
                        edit(
                          chosen.id,
                          shareDraft(
                            chosen.id,
                            // A mock's name is its id: that names nothing.
                            chosen.id === COMPUTER_DEVICE ||
                              chosen.found?.name === chosen.id
                              ? ''
                              : (chosen.found?.name ?? ''),
                          ),
                        )
                      }}
                      onUnshare={() => edit(chosen.id, null)}
                      onEndAndUnshare={() => setEnding(chosen.id)}
                    />
                  )}
                </section>
              )}
            </div>
            {pane !== 'details' && (
              <div
                role="group"
                aria-label="This node’s adb"
                className="m-field"
              >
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
                <AdbLines
                  adb={view.engine.adb}
                  busy={busy}
                  onRestart={() => void restartAdb()}
                />
              </div>
            )}
            {pane !== 'details' && (
              <div className="m-row" aria-label="State">
                {applied != null && (
                  <StatusPill status={applied.status} label={applied.label} />
                )}
                {/* The Xcode first: a failed build's error can be long. */}
                {wda != null && view.wda?.xcode != null && (
                  <span className="m-secondary">{view.wda.xcode}</span>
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
            )}
          </div>
        )}
      </Sheet>
      <Alert
        open={ending != null}
        title="Unshare and end its lease?"
        message={`${endingEntry == null ? (ending ?? '') : titleOf(endingEntry)} is leased or reserved. Its holder loses it now.`}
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
