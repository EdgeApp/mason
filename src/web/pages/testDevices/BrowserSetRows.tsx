// The browser set rows a node's editor (NodeBrowsers.tsx) and a browser
// pool's sheet (admin/nodes/pools.tsx) draw: per set, its label, its
// features and its count, a 0–16 stepper or, read-only, the count as text.
// Each set's row grows in and out in its own `Reveal`; a change of
// `readOnly` cross-fades the whole row while its height eases (`Resize`
// with a keyed `.m-swap` child), and a read-only count that changes
// cross-fades while its width eases (`Resize axis="width"`). `Notice` is the
// warning callout both draw their notices in.
import type { JSX, ReactNode } from 'react'
import {
  BROWSER_COUNT_MAX,
  BROWSER_FEATURE_LABELS,
  BROWSER_SET_FEATURES,
  BROWSER_SET_LABELS,
  type BrowserCounts,
  type BrowserSet,
} from '../../../shared/api/testDevices.js'
import { StepperInput } from '../../ui/Field.js'
import { Resize, Reveal } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'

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

/** A notice in the Apple card's markup. */
export function Notice({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="m-callout m-settings__notice">
      <Icon name="warning" />
      <span>{children}</span>
    </div>
  )
}

/**
 * The set rows, an `m-list` and nothing else: a caller places its notices
 * in its own stack. Each of `sets` keeps its `<li>`; a set `open` leaves
 * out collapses in its `Reveal`.
 */
export function BrowserSetRows({
  sets,
  open = (): boolean => true,
  counts,
  onCount,
  readOnly = false,
}: {
  /** The sets drawn, in order. */
  sets: readonly BrowserSet[]
  /** Whether a set's row is open; all are by default. */
  open?: (set: BrowserSet) => boolean
  /** Each set's count; no row is drawn until there are some. */
  counts: BrowserCounts | undefined
  onCount: (set: BrowserSet, count: number) => void
  /** The counts as text in place of the steppers. */
  readOnly?: boolean
}): JSX.Element {
  return (
    <ul className="m-list" aria-label="Browser sets">
      {sets.map((set) => {
        const label = BROWSER_SET_LABELS[set]
        const shown = open(set)
        return (
          <li key={set} className="m-browsers__set">
            <Reveal open={shown}>
              {shown && counts != null && (
                <Resize>
                  <div className="m-swap" key={readOnly ? 'text' : 'stepper'}>
                    <div className="m-list__row">
                      <div className="m-list__main">
                        <span className="m-list__title">{label}</span>
                        <span className="m-list__sub">{setFeatures(set)}</span>
                      </div>
                      {readOnly ? (
                        <div className="m-list__end">
                          {/* Keyed by the count: a re-read's new one cross-fades in while the width eases. */}
                          <span className="m-list__sub">
                            <Resize axis="width">
                              <span key={counts[set]} className="m-arrive">
                                {browsers(counts[set])}
                              </span>
                            </Resize>
                          </span>
                        </div>
                      ) : (
                        <div className="m-list__end m-list__end--field">
                          <StepperInput
                            label={
                              <>
                                Browsers{' '}
                                <span className="m-sr">for {label}</span>
                              </>
                            }
                            value={counts[set]}
                            onChange={(count) => onCount(set, count)}
                            min={0}
                            max={BROWSER_COUNT_MAX}
                            unit="browsers"
                            help={`0–${BROWSER_COUNT_MAX}. With 0 this set is off.`}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </Resize>
              )}
            </Reveal>
          </li>
        )
      })}
    </ul>
  )
}
