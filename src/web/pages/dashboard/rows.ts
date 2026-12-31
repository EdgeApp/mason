// A list's rows on Projects & apps, which come, go and change places while
// the page is open. `useLeaving` grows a row in and collapses it; here a row
// that changed places does both, collapsing at its old place as it grows in
// at its new one, and the rows between slide. Focus goes with it.
import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { useLeaving, type LeavingItem } from '../../ui/Grow.js'

/**
 * The keys that changed places: each one now above a key it was below. The
 * others keep their order, whatever came and went between them.
 */
export function movedKeys(
  before: readonly string[],
  now: readonly string[],
): string[] {
  const place = new Map(before.map((key, at) => [key, at]))
  const moved: string[] = []
  /** The highest old place of the keys below the one looked at. */
  let highest = Infinity
  for (const key of [...now].reverse()) {
    const was = place.get(key)
    if (was == null) continue
    if (was > highest) moved.push(key)
    else highest = was
  }
  return moved
}

/**
 * The keys with each that repeats told apart: two workers may have one name,
 * and each row needs a key of its own.
 */
export function distinctKeys(keys: readonly string[]): string[] {
  const taken = new Set(keys)
  const seen = new Set<string>()
  return keys.map((key) => {
    if (!seen.has(key)) {
      seen.add(key)
      return key
    }
    let nth = 2
    while (taken.has(`${key} (${nth})`)) nth++
    const own = `${key} (${nth})`
    taken.add(own)
    return own
  })
}

/** What in a row can take focus. */
const controlsOf = (row: Element | null | undefined): HTMLElement[] => [
  ...(row?.querySelectorAll<HTMLElement>('a, button') ?? []),
]

export interface Row<T> extends LeavingItem<T> {
  /** The `data-row` of an element inside the row's `Reveal`, by which its focus is found. */
  name: string
}

/**
 * `useLeaving`'s rows, with a row that changed places given a new key, so it
 * leaves its old place and arrives at the new one. Every other row keeps its
 * element. `list` is the ref of an element around the rows.
 */
export function useRows<T>(
  items: readonly T[],
  keyOf: (item: T) => string | number,
): { list: (element: HTMLElement | null) => void; rows: Array<Row<T>> } {
  const id = useId()
  const around = useRef<HTMLElement | null>(null)
  const list = useCallback((element: HTMLElement | null): void => {
    around.current = element
  }, [])
  /** The order last drawn, and how often each key has moved. */
  const order = useRef<string[]>([])
  const moves = useRef(new Map<string, number>())
  /** The row focus was in as it moved, which of its controls had it, and where the row went. */
  const following = useRef<{ from: Element; at: number; to: string } | null>(
    null,
  )

  const keys = distinctKeys(items.map((item) => String(keyOf(item))))
  const moved = movedKeys(order.current, keys)
  const times = (key: string): number => moves.current.get(key) ?? 0
  const keyAfter = (key: string, count: number): string =>
    count === 0 ? key : `${key} #${count}`
  const drawn = new Map(
    keys.map((key) => [
      key,
      keyAfter(key, times(key) + (moved.includes(key) ? 1 : 0)),
    ]),
  )
  const rows = useLeaving(items, (_, at) => drawn.get(keys[at]!)!)
  const nameOf = (key: string | number): string => `${id} ${key}`

  useLayoutEffect(() => {
    const rowOf = (key: string): Element | null | undefined =>
      around.current?.querySelector(`[data-row=${JSON.stringify(nameOf(key))}]`)
    const active = document.activeElement as HTMLElement
    for (const key of moved) {
      const from = rowOf(keyAfter(key, times(key)))
      if (from?.contains(active) === true)
        following.current = {
          from,
          at: controlsOf(from).indexOf(active),
          to: drawn.get(key)!,
        }
      moves.current.set(key, times(key) + 1)
    }
    order.current = keys
    // Once nothing is leaving, no old key can come back as another row's.
    if (rows.length === keys.length)
      for (const key of moves.current.keys())
        if (!drawn.has(key)) moves.current.delete(key)
    const going = following.current
    if (going == null) return
    // The viewer has gone on to something else.
    if (active !== document.body && !going.from.contains(active)) {
      following.current = null
      return
    }
    // The row's content is drawn a frame after it arrives.
    const next = controlsOf(rowOf(going.to))[going.at]
    if (next == null) return
    following.current = null
    next.focus({ preventScroll: true })
  })

  return { list, rows: rows.map((row) => ({ ...row, name: nameOf(row.key) })) }
}
