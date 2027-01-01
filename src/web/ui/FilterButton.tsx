import { useRef, type JSX, type Ref } from 'react'
import { Badge } from './Badge.js'
import { buttonClass } from './Button.js'
import { cx } from './cx.js'
import { Icon } from './Icon.js'

export interface FilterButtonProps {
  /** How many filters are on: its badge. */
  active: number
  /** Its name for assistive tech, which the count follows: "Filter devices". */
  label: string
  /** The word beside the funnel; the icon alone without it. */
  text?: string
  /** What it opens is a modal sheet. */
  dialog?: boolean
  /** Nothing to filter: dimmed and inert, still able to hold focus. */
  disabled?: boolean
  onOpen: () => void
  className?: string
  ref?: Ref<HTMLButtonElement>
}

/**
 * The button that opens a page's filters, its badge the number of filters
 * on. The badge stays drawn and keeps its last number while it leaves.
 */
export function FilterButton({
  active,
  label,
  text,
  dialog = false,
  disabled = false,
  onOpen,
  className,
  ref,
}: FilterButtonProps): JSX.Element {
  const on = active > 0
  // Hidden until the first filter, whose number it then has without a swap.
  const last = useRef(1)
  if (on) last.current = active
  return (
    <button
      ref={ref}
      type="button"
      className={buttonClass({
        variant: on ? 'tinted' : 'secondary',
        iconOnly: text == null,
        className: cx(
          'm-iconbadge m-iconbadge--live m-iconbadge--out',
          className,
        ),
      })}
      data-on={on ? '' : undefined}
      title={label}
      aria-label={on ? `${label}, ${active} active` : label}
      aria-haspopup={dialog ? 'dialog' : undefined}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) onOpen()
      }}
    >
      <Icon name="filter_alt" />
      {text}
      <Badge count={last.current} live />
    </button>
  )
}
