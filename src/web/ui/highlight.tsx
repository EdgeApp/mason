// A label with the typed text's first match marked, as the command palette
// and the branch combobox show their matches (`.m-palette__item mark`).
import type { ReactNode } from 'react'

/** The label with the query's first match marked. */
export function highlight(label: string, query: string): ReactNode {
  const q = query.trim().replace(/^#/, '')
  const at = q === '' ? -1 : label.toLowerCase().indexOf(q.toLowerCase())
  if (at < 0) return label
  return (
    <>
      {label.slice(0, at)}
      <mark>{label.slice(at, at + q.length)}</mark>
      {label.slice(at + q.length)}
    </>
  )
}
