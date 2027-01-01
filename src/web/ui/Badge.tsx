import type { JSX } from 'react'
import { cx } from './cx.js'
import { Resize } from './Grow.js'

export interface BadgeProps {
  count: number
  tone?: 'accent' | 'neutral' | 'danger'
  /** The count's meaning ("5 need you"); without it the badge is hidden from assistive tech, as its control names the count. */
  label?: string
  className?: string
  /** For a count that changes while it shows: the new number cross-fades in while the width eases. */
  live?: boolean
}

/** A count's figures; `live`, keyed by the number, so a new one cross-fades in while its width eases. */
function Figures({
  count,
  live,
}: {
  count: number | undefined
  live: boolean
}): JSX.Element {
  const text = count?.toLocaleString('en-US') ?? ''
  if (!live) return <>{text}</>
  return (
    <Resize axis="width">
      <span key={text} className="m-arrive">
        {text}
      </span>
    </Resize>
  )
}

/** A count on a control or a heading. */
export function Badge({
  count,
  tone = 'accent',
  label,
  className,
  live = false,
}: BadgeProps): JSX.Element {
  return (
    <span
      className={cx(
        'm-badge',
        tone !== 'accent' && `m-badge--${tone}`,
        className,
      )}
      aria-hidden={label == null ? 'true' : undefined}
      aria-label={label}
      role={label == null ? undefined : 'img'}
    >
      <Figures count={count} live={live} />
    </span>
  )
}

/** A quiet count beside a label, in tabular mono figures; `live` as a badge's. None while it is not known. */
export function Count({
  count,
  live = false,
}: {
  count: number | undefined
  live?: boolean
}): JSX.Element {
  return (
    <span className="m-count">
      <Figures count={count} live={live} />
    </span>
  )
}
