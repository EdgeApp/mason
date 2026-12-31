import type { JSX } from 'react'
import { Icon } from '../../ui/Icon.js'

/** The header of a card on Your account: its glyph and title. */
export function CardHeader({
  id,
  icon,
  title,
}: {
  id: string
  icon: 'person' | 'tune' | 'notifications' | 'lock'
  title: string
}): JSX.Element {
  return (
    <header className="m-card__header">
      <div className="m-card__title">
        <Icon name={icon} />
        <h2 className="m-t-title3" id={id}>
          {title}
        </h2>
      </div>
    </header>
  )
}
