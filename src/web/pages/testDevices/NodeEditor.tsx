// A node's device configuration, edited on the master: the devices its
// engine found beside the ones it shares. Share adds a found device under
// its discovered name; each shared device takes a name, a description, its
// capabilities as JSON, its traffic shaping (none, a paired UDM conditioner,
// or custom calls as JSON, the shaping secrets' names listed), and a lease
// maximum; Unshare drops it (a leased one waits for
// its lease, shown with no controls and kept out of later saves), and
// "Unshare and end lease" ends the lease first. The node's
// own screen (`mac`) and the adb path are here too, and the node's browsers
// (NodeBrowsers.tsx) at the top. Save sends the whole device configuration
// when it changed and the browser counts when they changed, and is greyed out
// while nothing differs from what was read. "Build again" rebuilds WebDriverAgent for a node
// whose build failed or is ready. A host Mac with an iPhone says whether
// its screen capture may use the camera, and what to do when it may not.
import { useEffect, useState, type JSX } from 'react'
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

/** A found device's line: what it is, and Share when it is neither shared nor waiting. */
function Found({
  device,
  shared,
  waiting,
  onShare,
}: {
  device: DiscoveredDeviceView
  shared: boolean
  waiting: boolean
  onShare: () => void
}): JSX.Element {
  return (
    <li className="m-list__row">
      <div className="m-list__main">
        <strong>{device.name ?? device.id}</strong>
        <span className="m-secondary">
          {[device.platform, device.kind, device.model, device.osVersion]
            .filter((part) => part != null && part !== '')
            .join(' · ')}
        </span>
        <code className="m-secondary">{device.id}</code>
      </div>
      {shared ? (
        <StatusPill status="ready" label="Shared" quiet />
      ) : waiting ? (
        <StatusPill status="pending" label={WAITING} quiet />
      ) : (
        <Button
          size="sm"
          variant="tinted"
          aria-label={`Share ${device.name ?? device.id}`}
          onClick={onShare}
        >
          Share
        </Button>
      )}
    </li>
  )
}

/** One shared device's fields. */
function SharedFields({
  device,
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
      <legend>
        <strong>{label}</strong>{' '}
        <code className="m-secondary">{device.id}</code>
      </legend>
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
          {device.shapingKind === 'conditioner' && (
            <ConditionerChoice
              device={device}
              conditioners={conditioners}
              error={errors[`${device.id}.conditioner`]}
              notice={notice}
              onChange={set('conditioner')}
            />
          )}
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

/** The reads a save waits for before it drops the draft it sent. */
interface Sent {
  devices?: NodeDevicesView
  browsers?: NodeBrowsersView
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
  const draft = devices ?? (view == null ? [] : draftOf(view))
  const adbPath = typedAdbPath ?? view?.engine.adbPath ?? ''
  useEffect(() => {
    if (sent.devices == null) return
    if (read.data === sent.devices && read.error == null) return
    setDevices(undefined)
    setAdbPath(undefined)
    setSent(({ devices: _, ...rest }) => rest)
  }, [sent.devices, read.data, read.error])
  useEffect(() => {
    if (sent.browsers == null) return
    if (browsersRead.data === sent.browsers && browsersRead.error == null)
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
  const share = (device: DiscoveredDeviceView): void =>
    change([...draft, blankDevice(device.id, device.name ?? '')])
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
      if (Object.keys(input.errors).length > 0) return
      body = { devices: input.devices }
    }
    setBusy(true)
    setFailure(undefined)
    setBrowsersFailure(undefined)
    let saved = false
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
        setSent((was) => ({ ...was, devices: view }))
        read.reload()
      }
      if (sendCounts && counts != null && browsersView != null) {
        try {
          await client.put(nodeBrowsersPath(fingerprint), asNodeBrowsersView, {
            body: browsersFormInput(counts, browsersView).body,
          })
        } catch (error) {
          setBrowsersFailure((error as Error).message)
          return
        }
        saved = true
        setSent((was) => ({ ...was, browsers: browsersView }))
        browsersRead.reload()
      }
    } finally {
      setBusy(false)
      if (saved)
        toast({
          text: `Saved ${view.node.name}`,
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
                  <section aria-label="Found devices" className="m-stack">
                    <h3 className="m-t-headline">Found on {view.node.name}</h3>
                    {view.discovered.filter((d) => d.id !== COMPUTER_DEVICE)
                      .length === 0 ? (
                      <p className="m-secondary">
                        {view.node.connected
                          ? 'Its engine found no devices.'
                          : 'The node is offline; nothing found yet.'}
                      </p>
                    ) : (
                      <ul className="m-list">
                        {view.discovered
                          .filter((device) => device.id !== COMPUTER_DEVICE)
                          .map((device) => (
                            <Found
                              key={device.id}
                              device={device}
                              shared={sharedIds.has(device.id)}
                              waiting={waitingIds.has(device.id)}
                              onShare={() => share(device)}
                            />
                          ))}
                      </ul>
                    )}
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
                </div>
                <section aria-label="Shared devices" className="m-stack">
                  <h3 className="m-t-headline">Shared</h3>
                  {draft.filter((d) => d.id !== COMPUTER_DEVICE).length === 0 &&
                    waiting.every((d) => d.id === COMPUTER_DEVICE) && (
                      <p className="m-secondary">Nothing shared.</p>
                    )}
                  {waiting.some((d) => d.id !== COMPUTER_DEVICE) && (
                    <ul className="m-list" aria-label="Waiting for a lease">
                      {waiting
                        .filter((device) => device.id !== COMPUTER_DEVICE)
                        .map((device) => (
                          <li key={device.id} className="m-list__row">
                            <div className="m-list__main">
                              <strong>
                                {device.name ??
                                  found(device.id)?.name ??
                                  device.id}
                              </strong>
                              <code className="m-secondary">{device.id}</code>
                            </div>
                            <StatusPill
                              status="pending"
                              label={WAITING}
                              quiet
                            />
                          </li>
                        ))}
                    </ul>
                  )}
                  {draft
                    .filter((device) => device.id !== COMPUTER_DEVICE)
                    .map((device) => (
                      <SharedFields
                        key={device.id}
                        device={device}
                        found={found(device.id)}
                        errors={errors}
                        secrets={shapingNames}
                        conditioners={conditioners.data}
                        notice={view.deviceNotices?.[device.id] ?? view.notice}
                        onChange={(next) =>
                          change(
                            draft.map((entry) =>
                              entry.id === device.id ? next : entry,
                            ),
                          )
                        }
                        onUnshare={() =>
                          change(
                            draft.filter((entry) => entry.id !== device.id),
                          )
                        }
                        onEndAndUnshare={() => setEnding(device.id)}
                      />
                    ))}
                </section>
              </div>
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
              </section>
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
