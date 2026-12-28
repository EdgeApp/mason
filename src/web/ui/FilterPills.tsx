import type { JSX, RefObject } from 'react'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Count } from './Badge.js'

export interface FilterOption {
  key: string
  label: string
  count: number
}

/** Narrows a collection: up to six pills with counts, one pressed. */
export function FilterPills({
  label,
  options,
  value,
  onChange,
  chosenRef,
}: {
  /** What the pills choose, for assistive tech ("Platform"). */
  label: string
  options: FilterOption[]
  value: string
  onChange: (key: string) => void
  /** Holds the pressed pill, for a sheet that opens with focus on it. */
  chosenRef?: RefObject<HTMLButtonElement | null>
}): JSX.Element {
  const track = useSlidingThumb<HTMLDivElement>()
  return (
    <div ref={track} className="m-filter" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.key}
          ref={option.key === value ? chosenRef : undefined}
          type="button"
          className="m-filter__opt"
          aria-pressed={option.key === value}
          onClick={() => onChange(option.key)}
        >
          {option.label} <Count count={option.count} live />
        </button>
      ))}
    </div>
  )
}
