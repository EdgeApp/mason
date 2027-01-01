import { useId, type JSX, type ReactNode } from 'react'
import { Reveal } from './Grow.js'
import { Icon } from './Icon.js'

/** A group under a button of its name, which grows open and collapses. */
export function Disclosure({
  title,
  open,
  onToggle,
  children,
}: {
  title: ReactNode
  open: boolean
  onToggle: (open: boolean) => void
  children: ReactNode
}): JSX.Element {
  const id = useId()
  return (
    <section className="m-expander" aria-labelledby={id}>
      <h3>
        <button
          type="button"
          id={id}
          className="m-expander__head"
          aria-expanded={open}
          onClick={() => onToggle(!open)}
        >
          <span>{title}</span>
          <Icon name="expand_more" />
        </button>
      </h3>
      <Reveal open={open} reach>
        <div className="m-expander__body">{children}</div>
      </Reveal>
    </section>
  )
}
