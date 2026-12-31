import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import { cx } from './cx.js'
import { durationMs, Reveal, useLeaving } from './Grow.js'
import { Icon } from './Icon.js'
import type { IconName } from './icons.js'

export interface StatTileProps {
  label: string
  icon?: IconName
  value: ReactNode
  /** A unit after the value (`GB`), smaller and secondary. */
  unit?: ReactNode
  /** The line under the value; in a tile without a gauge it grows in and collapses. */
  foot?: ReactNode
  /** A gauge on the right, for a value with a range. */
  gauge?: ReactNode
  /** A bar under the value (a meter). */
  children?: ReactNode
}

/** One number, with its label, an optional unit, a meter or gauge, and a note. */
export function StatTile({
  label,
  icon,
  value,
  unit,
  foot,
  gauge,
  children,
}: StatTileProps): JSX.Element {
  const number = (
    <div className="m-stat__value">
      <span className="m-t-metric">{value}</span>
      {unit != null && <span className="m-stat__unit">{unit}</span>}
    </div>
  )
  const footer = foot != null && <div className="m-stat__foot">{foot}</div>
  if (gauge != null)
    return (
      <div className="m-card m-stat m-stat--gauge">
        <div>
          <p className="m-t-eyebrow">{label}</p>
          {number}
          {footer}
        </div>
        {gauge}
      </div>
    )
  return (
    <div className="m-card m-stat">
      <div className="m-stat__head">
        <p className="m-t-eyebrow">{label}</p>
        {icon != null && <Icon name={icon} />}
      </div>
      {number}
      {children}
      <Reveal open={foot != null}>{footer}</Reveal>
    </div>
  )
}

export type GaugeTone = 'success' | 'warning' | 'danger'

/** A gauge's tone by threshold: 90 % and up succeeds, 70 % warns, below that is danger. */
export function gaugeTone(percent: number): GaugeTone {
  if (percent >= 90) return 'success'
  if (percent >= 70) return 'warning'
  return 'danger'
}

/** A ring filled to a percentage, toned by threshold, with the value inside. */
export function Gauge({
  percent,
  label,
}: {
  percent: number
  /** What the value means, for assistive tech. */
  label: string
}): JSX.Element {
  const value = Math.max(0, Math.min(100, percent))
  return (
    <div
      className={cx('m-gauge', `m-gauge--${gaugeTone(value)}`)}
      style={
        {
          ['--v' as string]: String(Math.round(value * 10) / 10),
        } as CSSProperties
      }
      role="img"
      aria-label={label}
    >
      <span aria-hidden="true">{Math.round(value)}%</span>
    </div>
  )
}

/** One share of a meter, in a categorical colour. */
export interface MeterPart {
  label: string
  value: number
  series: number
  /** What its label reads in place of the bare value: `$22.65`. */
  text?: string
}

/** One part of a meter's bar: it grows from nothing, and shrinks to nothing before it goes. */
function MeterShare({
  title,
  series,
  share,
  present,
  onClosed,
}: {
  title: string
  series: number
  share: number
  present: boolean
  onClosed: () => void
}): JSX.Element {
  const bar = useRef<HTMLSpanElement>(null)
  const opened = useRef(present)
  useLayoutEffect(() => {
    if (present) opened.current = true
    // With no transition to wait for (jsdom), it is gone at once.
    else if (
      opened.current &&
      durationMs(getComputedStyle(bar.current!).transitionDuration) === 0
    )
      onClosed()
  }, [present])
  return (
    <span
      ref={bar}
      title={title}
      data-present={present ? '' : undefined}
      onTransitionEnd={(event) => {
        if (!present && opened.current && event.propertyName === 'flex-grow')
          onClosed()
      }}
      style={
        {
          flex: present ? share : 0,
          ['--c' as string]: `var(--m-cat-${series})`,
        } as CSSProperties
      }
    />
  )
}

/**
 * Shares of a whole as one bar, named in words for assistive tech. A part
 * that arrives grows from nothing and one that leaves shrinks away, the
 * others making room. With no share it draws nothing, or with `track` an
 * empty bar.
 */
export function Meter({
  parts,
  track = false,
}: {
  parts: MeterPart[]
  track?: boolean
}): JSX.Element | null {
  const shown = parts.filter((part) => part.value > 0)
  const rows = useLeaving(shown, (part) => part.label)
  if (rows.length === 0 && !track) return null
  // Shares of 1, so parts that add up to less than 1 still fill the bar. A
  // part still held at nothing before it grows takes no share yet, so the
  // others give way only as it grows, and the bar stays full throughout.
  const total = rows.reduce(
    (sum, { item, present }) => (present ? sum + item.value : sum),
    0,
  )
  const says = (part: MeterPart): string =>
    `${part.label} ${part.text ?? part.value}`
  return (
    <div
      className={cx('m-meter', track && 'm-meter--track')}
      data-empty={shown.length === 0 ? '' : undefined}
      {...(shown.length === 0
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': shown.map(says).join(', ') })}
    >
      {rows.map(({ key, item, present, onClosed }) => (
        <MeterShare
          key={key}
          title={says(item)}
          series={item.series}
          share={total > 0 ? item.value / total : 0}
          present={present}
          onClosed={onClosed}
        />
      ))}
    </div>
  )
}
