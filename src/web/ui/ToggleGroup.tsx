// A labelled group of buttons of which any number may be on: each says
// whether it is with `aria-pressed`. One of several is a slider pill
// (`SliderTrack`), and one alone a `ToggleInput`.
import type { JSX } from 'react'
import { FieldFrame, type Frame } from './Field.js'

export interface ToggleOption {
  value: string
  label: string
}

export interface ToggleGroupProps extends Frame {
  options: readonly ToggleOption[]
  /** The values that are on. */
  value: readonly string[]
  /** One of them was turned on or off. */
  onToggle: (value: string, on: boolean) => void
  /** The first button's id; the label, help and error take theirs from it. */
  id?: string | undefined
}

/** Toggle buttons with a field's label, help and error. */
export function ToggleGroup({
  label,
  optional,
  help,
  error,
  options,
  value,
  onToggle,
  id,
}: ToggleGroupProps): JSX.Element {
  return (
    <FieldFrame
      label={label}
      optional={optional ?? false}
      help={help}
      error={error}
      id={id}
      labelFor={false}
    >
      {(described) => (
        <div
          className="m-toggles"
          role="group"
          aria-labelledby={`${described.id}-label`}
          aria-describedby={described.describedBy}
        >
          {options.map((option, n) => {
            const on = value.includes(option.value)
            return (
              <button
                key={option.value}
                id={n === 0 ? described.id : undefined}
                type="button"
                className="m-toggles__opt"
                aria-pressed={on}
                onClick={() => onToggle(option.value, !on)}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      )}
    </FieldFrame>
  )
}
