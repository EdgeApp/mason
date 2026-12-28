import type { JSX, ReactNode } from 'react'
import { Icon } from './Icon.js'

export interface ShareToggleProps {
  label: string
  /** The share's categorical colour, the one its part of the `Meter` has. */
  series: number
  /** What the share comes to: `$22.65`. */
  amount: ReactNode
  open: boolean
  onToggle: () => void
}

/**
 * One share of a `Meter`, by name and amount, that opens what makes it up:
 * its colour's swatch, the label, the amount and a chevron that turns.
 */
export function ShareToggle({
  label,
  series,
  amount,
  open,
  onToggle,
}: ShareToggleProps): JSX.Element {
  return (
    <button
      type="button"
      className="m-sharetoggle"
      aria-expanded={open}
      onClick={onToggle}
    >
      <span
        className="m-sharetoggle__swatch"
        aria-hidden="true"
        style={{ ['--c' as string]: `var(--m-cat-${series})` }}
      />
      <span className="m-sharetoggle__text">
        <span className="m-sharetoggle__label">{label}</span>
        <span className="m-sharetoggle__amount">{amount}</span>
      </span>
      <Icon name="expand_more" />
    </button>
  )
}
