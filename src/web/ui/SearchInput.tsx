import type { JSX } from 'react'
import { cx } from './cx.js'
import { Icon } from './Icon.js'

/** A field that finds something in what shows, as it is typed in. */
export function SearchInput({
  label,
  placeholder,
  value,
  onChange,
  className,
}: {
  /** Its name for assistive tech: "Find a stage". */
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  className?: string
}): JSX.Element {
  return (
    <div className={cx('m-affix', className)}>
      <Icon name="search" />
      <input
        className="m-input"
        type="search"
        placeholder={placeholder}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}
