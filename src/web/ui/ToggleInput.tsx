import { useId, type JSX, type ReactNode } from 'react'

/** A switch: a setting that applies at once, or opens more of a form. */
export function ToggleInput({
  label,
  checked,
  onChange,
  help,
}: {
  label: ReactNode
  checked: boolean
  onChange: (checked: boolean) => void
  /** Under it: what it does when it is on. */
  help?: ReactNode
}): JSX.Element {
  const helpId = useId()
  return (
    <div className="m-field">
      <label className="m-toggle">
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          onChange={(event) => onChange(event.currentTarget.checked)}
          aria-describedby={help == null ? undefined : helpId}
        />
        <span>{label}</span>
      </label>
      {help != null && (
        <p className="m-field__help" id={helpId}>
          {help}
        </p>
      )}
    </div>
  )
}
