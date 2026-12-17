// A node's headless Chrome browsers, in its editor on Test devices → Nodes:
// what its browser probe detected (GPU, video decode, HEVC) and when,
// Re-check, and how many browsers of each capability set it offers. The
// counts are part of the editor's draft and its one Save (NodeEditor.tsx):
// a count per set the probe supports, 0 to 16, where 0 is off. A set whose
// capability is no longer detected is withdrawn, its count kept, and the
// block says so. Rows and notices grow in and out (`Reveal`), and the block
// follows its content's height from its skeleton (`Resize`).
import { useEffect, useRef, useState, type JSX } from 'react'
import {
  asNodeBrowsersView,
  BROWSER_COUNT_MAX,
  BROWSER_FEATURE_LABELS,
  BROWSER_FEATURE_NAMES,
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  nodeBrowsersCheckPath,
  nodeBrowsersPath,
  type BrowserCounts,
  type BrowserFeature,
  type BrowserProbe,
  type BrowserSet,
  type NodeBrowsersInput,
  type NodeBrowsersView,
  type WithdrawnBrowsers,
} from '../../../shared/api/testDevices.js'
import { relativeTime } from '../../../shared/format.js'
import type { ApiError } from '../../api/client.js'
import { useApi } from '../../api/context.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { Button } from '../../ui/Button.js'
import { Chip } from '../../ui/Chip.js'
import { FormError, StepperInput } from '../../ui/Field.js'
import { Resize, Reveal } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import { SkeletonText } from '../../ui/Skeleton.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { settling } from './NodesTab.js'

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
 * The draft's `PUT` body and its total: every supported set's count as the
 * draft has it, every other set (withdrawn, or never supported) as stored,
 * so a save never changes what the block does not show. The total sums the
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

/** Whether a draft's counts differ from the view's on a set the block shows. */
export const countsChanged = (
  form: BrowserCounts,
  view: Pick<NodeBrowsersView, 'sets' | 'supported'>,
): boolean => view.supported.some((set) => form[set] !== view.sets[set])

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

/** When the probe last ended and its browser: the "Checked" line, or none. */
function checkedLine(probe: BrowserProbe | null): JSX.Element | null {
  const at = probe?.checkedAt == null ? NaN : Date.parse(probe.checkedAt)
  if (probe == null || (!Number.isFinite(at) && probe.browser == null))
    return null
  return (
    <p className="m-t-callout m-secondary">
      {Number.isFinite(at) && `Checked ${relativeTime(at, Date.now())} `}
      {probe.browser != null && <Chip kind="mono">{probe.browser}</Chip>}
    </p>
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
export function useBrowsersView(
  fingerprint: string,
): Resource<NodeBrowsersView> {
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

/**
 * The keys to render: those `now` lists plus every one rendered earlier in
 * this mount, in `order`, so a leaving row stays while its `Reveal` closes.
 */
function useKept<T>(now: readonly T[], order: readonly T[]): T[] {
  const seen = useRef(new Set<T>())
  for (const key of now) seen.current.add(key)
  return order.filter((key) => seen.current.has(key))
}

/**
 * The editor's Browsers block: its help, badges, checked time, notices, and
 * a stepper per supported set over `counts`, the editor's draft. Re-check
 * posts the check here; the counts are saved by the editor's Save.
 */
export function NodeBrowsers({
  fingerprint,
  name,
  read,
  counts,
  onCount,
  saveError,
}: {
  fingerprint: string
  /** The node's name, for the messages. */
  name: string
  read: Resource<NodeBrowsersView>
  /** The counts as the draft has them; the view's until one changes. */
  counts: BrowserCounts | undefined
  onCount: (set: BrowserSet, count: number) => void
  /** Why the last save's browsers request failed. */
  saveError: string | undefined
}): JSX.Element {
  const client = useApi()
  const view = read.data
  const [rechecking, setRechecking] = useState(false)
  const [checkError, setCheckError] = useState<string | undefined>()
  const recheck = async (): Promise<void> => {
    setRechecking(true)
    setCheckError(undefined)
    try {
      await client.post(nodeBrowsersCheckPath(fingerprint), asNodeBrowsersView)
      read.reload()
    } catch (error) {
      setCheckError((error as Error).message)
    } finally {
      setRechecking(false)
    }
  }
  const checking = rechecking || view?.probe?.state === 'checking'
  const supported = view?.supported ?? []
  const sets = useKept(supported, BROWSER_SETS)
  const withdrawn = view?.withdrawn ?? []
  const form = counts ?? view?.sets
  const total =
    view == null || form == null ? 0 : browsersFormInput(form, view).total
  const checked = checkedLine(view?.probe ?? null)
  const probeFailed =
    view?.probe?.state === 'failed'
      ? (view.probe.error ?? 'the engine gave no reason')
      : undefined
  const readAgain = view != null && lastingFailure(read.error)
  return (
    <section aria-label="Browsers" className="m-stack">
      <div className="m-row m-row--between">
        <h3 className="m-t-headline">Browsers</h3>
        <Button
          variant="tinted"
          size="sm"
          icon="refresh"
          busy={checking}
          disabled={view == null}
          onClick={() => void recheck()}
        >
          Re-check
        </Button>
      </div>
      <p className="m-t-callout m-secondary">
        Headless Chrome browsers this node offers as test devices, by what its
        browser can do. A Generic browser runs with its GPU off. A browser can
        open the web services on the rest of this node’s network (its LAN), but
        nothing on the node itself (its loopback, its own addresses or its
        files), nor a link-local or cloud metadata address: offer browsers only
        on a node whose LAN the whole cluster may see.
      </p>
      <Resize>
        {view == null ? (
          read.error != null ? (
            <div className="m-stack" key="error">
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
            <SkeletonText
              key="loading"
              lines={3}
              label={`Loading ${name}’s browsers`}
            />
          )
        ) : (
          <div className="m-stack" key="view">
            <Reveal open={readAgain}>
              {readAgain && (
                <div className="m-stack">
                  <FormError>
                    {name}’s browsers could not be read again:{' '}
                    {read.error?.message}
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
            </Reveal>
            <Badges probe={view.probe} />
            <Reveal open={checked != null}>{checked}</Reveal>
            <Reveal open={probeFailed != null}>
              {probeFailed != null && (
                <p className="m-t-callout m-secondary">
                  The check failed: {probeFailed}
                </p>
              )}
            </Reveal>
            <Reveal open={checkError != null}>
              {checkError != null && <FormError>{checkError}</FormError>}
            </Reveal>
            {/* A closed Reveal per set, so a set's notice grows in when it is withdrawn. */}
            {BROWSER_SETS.map((set) => {
              const entry = withdrawn.find((item) => item.set === set)
              return (
                <Reveal key={set} open={entry != null}>
                  {entry != null && <Notice>{withdrawnNotice(entry)}</Notice>}
                </Reveal>
              )
            })}
            <Reveal open={view.notice != null}>
              {view.notice != null && <Notice>{view.notice}</Notice>}
            </Reveal>
            {view.probe == null ? (
              <p className="m-t-callout">
                No browser reported yet: {browsers(view.total)} set, offered
                once this node’s engine reports one
              </p>
            ) : (
              <>
                <ul className="m-list" aria-label="Browser sets">
                  {sets.map((set) => {
                    const label = BROWSER_SET_LABELS[set]
                    const open = supported.includes(set)
                    return (
                      <li key={set} className="m-browsers__set">
                        <Reveal open={open}>
                          {open && form != null && (
                            <div className="m-list__row">
                              <div className="m-list__main">
                                <span className="m-list__title">{label}</span>
                                <span className="m-list__sub">
                                  {setFeatures(set)}
                                </span>
                              </div>
                              <div className="m-list__end m-list__end--field">
                                <StepperInput
                                  label={
                                    <>
                                      Browsers{' '}
                                      <span className="m-sr">for {label}</span>
                                    </>
                                  }
                                  value={form[set]}
                                  onChange={(count) => onCount(set, count)}
                                  min={0}
                                  max={BROWSER_COUNT_MAX}
                                  unit="browsers"
                                  help={`0–${BROWSER_COUNT_MAX}. With 0 this set is off.`}
                                />
                              </div>
                            </div>
                          )}
                        </Reveal>
                      </li>
                    )
                  })}
                </ul>
                <p className="m-t-callout">Total: {browsers(total)}</p>
              </>
            )}
            <Reveal open={saveError != null}>
              {saveError != null && (
                <FormError>
                  {name}’s browsers were not saved: {saveError}
                </FormError>
              )}
            </Reveal>
          </div>
        )}
      </Resize>
    </section>
  )
}
