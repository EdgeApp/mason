// Settings → Browsers, for testDevices.manage: the headless Chrome browsers
// each node's engine offers as test devices. One block per node, the
// master's own engine first: what its browser probe detected (GPU, video
// decode, HEVC) and when, Re-check, and how many browsers of each capability
// set it offers. The form takes a count per set the probe supports, 0 to 16,
// where 0 is off; a set whose capability is no longer detected is withdrawn, its
// count kept, and the block says so.
import { useEffect, useState, type FormEvent, type JSX } from 'react'
import {
  asNodeViews,
  NODES_PATH,
  type NodeView,
} from '../../../../shared/api/admin.js'
import {
  asNodeBrowsersView,
  BROWSER_COUNT_MAX,
  BROWSER_FEATURE_LABELS,
  BROWSER_FEATURE_NAMES,
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  MASTER_NODE,
  nodeBrowsersCheckPath,
  nodeBrowsersPath,
  type BrowserFeature,
  type BrowserProbe,
  type BrowserSet,
  type BrowserCounts,
  type NodeBrowsersInput,
  type NodeBrowsersView,
  type WithdrawnBrowsers,
} from '../../../../shared/api/testDevices.js'
import { relativeTime } from '../../../../shared/format.js'
import type { ApiError } from '../../../api/client.js'
import { useApi } from '../../../api/context.js'
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { Chip } from '../../../ui/Chip.js'
import { FormError, StepperInput } from '../../../ui/Field.js'
import { Icon } from '../../../ui/Icon.js'
import { SkeletonText } from '../../../ui/Skeleton.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import { settling } from '../../testDevices/NodesTab.js'
import { Failure, SettingsCard, useActions } from './parts.js'

/** "1 browser", "3 browsers". */
export const browsers = (count: number): string =>
  count === 1 ? '1 browser' : `${count} browsers`

/** A set's features as its row says them: "GPU, Video decode"; Generic's "GPU off". */
export const setFeatures = (set: BrowserSet): string =>
  set === 'generic'
    ? 'GPU off'
    : BROWSER_SET_FEATURES[set]
        .map((feature) => BROWSER_FEATURE_LABELS[feature])
        .join(', ')

/** Names in a sentence: "GPU", "GPU and HEVC", "GPU, video decode and HEVC". */
const sentence = (names: string[]): string =>
  names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/** A withdrawn set's notice: what it held, and which capability went. */
export function withdrawnNotice(withdrawn: WithdrawnBrowsers): string {
  const missing = withdrawn.missing.map(
    (feature: BrowserFeature) => BROWSER_FEATURE_NAMES[feature],
  )
  const what =
    missing.length === 0
      ? 'no browser is detected'
      : `${sentence(missing)} ${missing.length === 1 ? 'is' : 'are'} no longer detected`
  return `${BROWSER_SET_LABELS[withdrawn.set]}: ${browsers(withdrawn.count)} withdrawn — ${what}. The count is kept.`
}

/**
 * The form's `PUT` body and its total: every supported set's count as the
 * form has it, every other set (withdrawn, or never supported) as stored,
 * so a save never changes what the form does not show. The total sums the
 * supported sets' counts.
 */
export function browsersFormInput(
  form: BrowserCounts,
  view: Pick<NodeBrowsersView, 'sets' | 'supported'>,
): { body: NodeBrowsersInput; total: number } {
  const sets = Object.fromEntries(
    BROWSER_SETS.map((set) => [
      set,
      view.supported.includes(set) ? form[set] : view.sets[set],
    ]),
  ) as BrowserCounts
  const total = view.supported.reduce((sum, set) => sum + form[set], 0)
  return { body: { sets }, total }
}

/** Whether the probe found a browser (or a check runs after one was found). */
const found = (probe: BrowserProbe): boolean =>
  probe.state === 'ok' || (probe.state === 'checking' && probe.browser != null)

/**
 * The probe's badges: a chip per detected capability, "No GPU", or its
 * state; while a check runs, "Checking" beside the last result's chips.
 */
function Badges({ probe }: { probe: BrowserProbe | null }): JSX.Element {
  if (probe == null)
    return (
      <div className="m-row">
        <StatusPill status="unchecked" quiet />
      </div>
    )
  const detected = (['gpu', 'videoDecode', 'hevc'] as const).filter(
    (feature) => probe[feature],
  )
  return (
    <div className="m-row">
      {probe.state === 'checking' && <StatusPill status="checking" quiet />}
      {probe.state === 'noBrowser' && (
        <StatusPill status="unchecked" label="No browser" quiet />
      )}
      {probe.state === 'failed' && <StatusPill status="failed" />}
      {found(probe) &&
        (probe.gpu ? (
          detected.map((feature) => (
            <Chip key={feature}>{BROWSER_FEATURE_LABELS[feature]}</Chip>
          ))
        ) : (
          <Chip>No GPU</Chip>
        ))}
    </div>
  )
}

/** When the probe last ended, its browser, and a failed check's error. */
function Checked({ probe }: { probe: BrowserProbe | null }): JSX.Element {
  const at = probe?.checkedAt == null ? NaN : Date.parse(probe.checkedAt)
  return (
    <>
      {probe != null && (Number.isFinite(at) || probe.browser != null) && (
        <p className="m-t-callout m-secondary">
          {Number.isFinite(at) && `Checked ${relativeTime(at, Date.now())} `}
          {probe.browser != null && <Chip kind="mono">{probe.browser}</Chip>}
        </p>
      )}
      {probe?.state === 'failed' && (
        <p className="m-t-callout m-secondary">
          The check failed: {probe.error ?? 'the engine gave no reason'}
        </p>
      )}
    </>
  )
}

/** A notice in the Apple card's markup. */
function Notice({ children }: { children: string }): JSX.Element {
  return (
    <div className="m-callout m-settings__notice">
      <Icon name="warning" />
      <span>{children}</span>
    </div>
  )
}

/** The block's edit form: a row per supported set, its total, Cancel and Save. */
function BrowsersForm({
  fingerprint,
  view,
  done,
  cancel,
}: {
  fingerprint: string
  view: NodeBrowsersView
  done: () => void
  cancel: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [form, setForm] = useState<BrowserCounts>(() => ({ ...view.sets }))
  const change = (set: BrowserSet, count: number): void =>
    setForm((was) => ({ ...was, [set]: count }))
  const input = browsersFormInput(form, view)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const ok = await actions.run('browsers', async () => {
      await client.put(nodeBrowsersPath(fingerprint), asNodeBrowsersView, {
        body: input.body,
      })
    })
    if (!ok) return
    toast({ text: 'Browsers saved', icon: 'check_circle' })
    done()
  }
  return (
    <form
      className="m-stack"
      aria-label={`${view.node.name}’s browsers`}
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <ul className="m-list">
        {view.supported.map((set) => {
          const label = BROWSER_SET_LABELS[set]
          return (
            <li key={set} className="m-list__row">
              <div className="m-list__main">
                <span className="m-list__title">{label}</span>
                <span className="m-list__sub">{setFeatures(set)}</span>
              </div>
              <div className="m-list__end m-list__end--field">
                <StepperInput
                  label={
                    <>
                      Browsers <span className="m-sr">for {label}</span>
                    </>
                  }
                  value={form[set]}
                  onChange={(count) => change(set, count)}
                  min={0}
                  max={BROWSER_COUNT_MAX}
                  unit="browsers"
                  help={`0–${BROWSER_COUNT_MAX}. With 0 this set is off.`}
                />
              </div>
            </li>
          )
        })}
      </ul>
      <p className="m-t-callout">Total: {browsers(input.total)}</p>
      <Failure actions={actions} name="browsers" />
      <div className="m-form__actions">
        <Button variant="secondary" onClick={cancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'browsers'}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

/** The longest wait between reads of a busy block whose reads fail. */
export const MAX_BROWSERS_BACKOFF_MS = 30_000

/**
 * Whether a failed read is one asking again cannot change: a 4xx, such as
 * the node removed (404) or the viewer's role taken away (403).
 */
export const lastingFailure = (error: ApiError | undefined): boolean =>
  error != null && error.status >= 400 && error.status < 500

/**
 * The wait before the next read of a busy block after `failures` reads in
 * a row failed: `settling.ms`, doubled per failure up to
 * MAX_BROWSERS_BACKOFF_MS.
 */
export const browsersPollDelay = (failures: number): number =>
  Math.min(settling.ms * 2 ** failures, MAX_BROWSERS_BACKOFF_MS)

/**
 * A node's browsers, read again `settling.ms` after each answer that says
 * a connected node has not applied its last change or its probe runs. The
 * next read is armed only once the last one has landed, so a slow link
 * never has its answers aborted by the next tick, and a node that went
 * away is not polled (its check cannot end until it is back). A read that
 * failed with a 4xx stops the polling (the block shows the error and its
 * Retry); one that failed otherwise (the master restarting, a network
 * blip) backs off, doubling up to 30 s, until a read lands again.
 */
function useBrowsersView(fingerprint: string): Resource<NodeBrowsersView> {
  const read = useResource(nodeBrowsersPath(fingerprint), asNodeBrowsersView)
  const view = read.data
  const busy =
    view != null &&
    view.node.connected &&
    (view.pending || view.probe?.state === 'checking')
  const { reload, loading, error } = read
  const [failures, setFailures] = useState(0)
  useEffect(() => {
    if (loading) return
    setFailures((n) => (error == null ? 0 : n + 1))
  }, [loading, error])
  const stopped = lastingFailure(error)
  useEffect(() => {
    if (!busy || loading || stopped) return undefined
    const timer = setTimeout(reload, browsersPollDelay(failures))
    return (): void => clearTimeout(timer)
  }, [busy, loading, stopped, failures, reload])
  return read
}

/** One node's block: its heading and buttons, badges, checked time, notices, and its sets or the form. */
function NodeBrowsers({
  fingerprint,
  name: given,
  master = false,
}: {
  fingerprint: string
  /** The node's name; the master's comes from its own view. */
  name?: string
  master?: boolean
}): JSX.Element {
  const client = useApi()
  const actions = useActions()
  const read = useBrowsersView(fingerprint)
  const [editing, setEditing] = useState(false)
  const view = read.data
  const base = given ?? view?.node.name ?? 'This node'
  const name = master ? `${base} (master)` : base
  const recheck = async (): Promise<void> => {
    const ok = await actions.run('check', async () => {
      await client.post(nodeBrowsersCheckPath(fingerprint), asNodeBrowsersView)
    })
    if (ok) read.reload()
  }
  const checking = actions.busy === 'check' || view?.probe?.state === 'checking'
  return (
    <section className="m-stack" aria-label={name}>
      <div className="m-row m-row--between">
        <div className="m-row">
          <h3 className="m-t-headline">{name}</h3>
          {view != null && !view.node.connected && (
            <StatusPill status="offline" quiet />
          )}
        </div>
        {view != null && (
          <div className="m-row">
            <Button
              variant="tinted"
              size="sm"
              icon="refresh"
              busy={checking}
              onClick={() => void recheck()}
            >
              Re-check
            </Button>
            {!editing && (
              <Button
                variant="tinted"
                size="sm"
                icon="edit"
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
            )}
          </div>
        )}
      </div>
      {view == null ? (
        read.error != null ? (
          <div className="m-stack">
            <FormError>
              {name}’s browsers could not be read: {read.error.message}
            </FormError>
            <Button
              variant="secondary"
              size="sm"
              icon="refresh"
              onClick={read.reload}
            >
              Retry
            </Button>
          </div>
        ) : (
          <SkeletonText lines={3} label={`Loading ${name}’s browsers`} />
        )
      ) : (
        <>
          {lastingFailure(read.error) && (
            <div className="m-stack">
              <FormError>
                {name}’s browsers could not be read again: {read.error?.message}
              </FormError>
              <Button
                variant="secondary"
                size="sm"
                icon="refresh"
                onClick={read.reload}
              >
                Retry
              </Button>
            </div>
          )}
          <Badges probe={view.probe} />
          <Checked probe={view.probe} />
          <Failure actions={actions} name="check" />
          {view.withdrawn.map((withdrawn) => (
            <Notice key={withdrawn.set}>{withdrawnNotice(withdrawn)}</Notice>
          ))}
          {view.notice != null && <Notice>{view.notice}</Notice>}
          {editing ? (
            <BrowsersForm
              fingerprint={fingerprint}
              view={view}
              cancel={() => setEditing(false)}
              done={() => {
                setEditing(false)
                read.reload()
              }}
            />
          ) : (
            <>
              {view.supported.some((set) => view.sets[set] > 0) && (
                <ul className="m-settings__readonly m-t-callout">
                  {view.supported
                    .filter((set) => view.sets[set] > 0)
                    .map((set) => (
                      <li key={set}>
                        {BROWSER_SET_LABELS[set]}: {browsers(view.sets[set])}
                      </li>
                    ))}
                </ul>
              )}
              <p className="m-t-callout">
                {view.probe == null
                  ? `No browser reported yet: ${browsers(view.total)} set, offered once this node’s engine reports one`
                  : `This node offers ${browsers(view.total)}`}
              </p>
            </>
          )}
        </>
      )}
    </section>
  )
}

/** The master's in-process co-worker, which `/api/v2/nodes` lists beside the paired nodes. */
const IN_PROCESS = 'in-process'

/**
 * Settings → Browsers. The master's block reads its own view at once,
 * beside the node list, which the paired nodes' blocks follow.
 */
export function BrowsersCard(): JSX.Element {
  const nodes = useResource(NODES_PATH, asNodeViews)
  const paired: NodeView[] | undefined = nodes.data
    ?.filter((node) => node.host !== IN_PROCESS)
    .sort((a, b) => a.name.localeCompare(b.name))
  return (
    <SettingsCard id="browsers" icon="apps" title="Browsers">
      <div className="m-card__body m-stack m-stack--lg">
        <p className="m-t-callout m-secondary">
          Headless Chrome browsers each node offers as test devices, by what its
          browser can do. A Generic browser runs with its GPU off.
        </p>
        <p className="m-t-callout m-secondary">
          A browser runs on its node: a flow on it can open the web services on
          the rest of that node’s network (its LAN), but nothing on the node
          itself (its loopback, its own addresses or its files), nor a
          link-local or cloud metadata address. Offer browsers only on a node
          whose LAN the whole cluster may see.
        </p>
        <NodeBrowsers fingerprint={MASTER_NODE} master />
        {paired != null ? (
          paired.map((node) => (
            <NodeBrowsers
              key={node.fingerprint}
              fingerprint={node.fingerprint}
              name={node.name}
            />
          ))
        ) : nodes.error != null ? (
          <div className="m-stack">
            <FormError>
              The nodes’ browsers could not be read: {nodes.error.message}
            </FormError>
            <Button
              variant="secondary"
              size="sm"
              icon="refresh"
              onClick={nodes.reload}
            >
              Retry
            </Button>
          </div>
        ) : (
          <SkeletonText lines={3} label="Loading the nodes’ browsers" />
        )}
      </div>
    </SettingsCard>
  )
}
