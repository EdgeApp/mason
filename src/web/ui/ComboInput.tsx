// A text field with suggestions: the iOS 27 library's TextField inside
// Mason's field frame, and a list of suggestions in the top layer under it.
// Typing filters the list; ↓/↑ move through it, Enter or a click picks one,
// and Esc, Tab or a press elsewhere close it and keep what was typed. The
// list is a `popover` so the sheet that holds the field neither clips it
// nor grows for it; it follows the input as the sheet moves, and leaves
// along the path it came in (DESIGN-LANGUAGE.md §12, ui-state-animation).
import { TextField as LibraryTextField } from '@ios27_design_system/react'
import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type AnimationEvent,
  type JSX,
  type KeyboardEvent,
  type UIEvent,
} from 'react'
import { relativeTime } from '../../shared/format.js'
import { Button } from './Button.js'
import { cx } from './cx.js'
import { FieldFrame, type Frame } from './Field.js'
import { durationMs, Reveal } from './Grow.js'
import { highlight } from './highlight.js'
import { Icon } from './Icon.js'
import { Spinner } from './Spinner.js'
import { useDismiss } from './useDismiss.js'

/** A suggestion: its value, when it last changed (seconds), and the group it is listed under. */
export interface ComboOption {
  value: string
  /** Seconds since the epoch: a branch head's committer date. */
  at?: number
  /** The heading it is listed under; options without one are listed with no heading. */
  group?: string
}

/** The most suggestions a filtered list shows. */
export const COMBO_LIMIT = 50

/**
 * The rows an unfiltered list draws at first, and adds each time it is
 * scrolled within a list's height of its last drawn row: ▾ lists every
 * option, up to the branches route's 2,000, without putting them all in the
 * page at once.
 */
export const COMBO_PAGE = 60

/** The options' groups in the order they first appear, each with its options. */
export function comboGroups(
  options: readonly ComboOption[],
  filter: string | null,
  limit = COMBO_LIMIT,
): Array<{ group: string; options: ComboOption[] }> {
  const text = filter?.trim().toLowerCase() ?? ''
  const groups = new Map<string, ComboOption[]>()
  for (const option of options) {
    if (text !== '' && !option.value.toLowerCase().includes(text)) continue
    const key = option.group ?? ''
    const list = groups.get(key) ?? []
    list.push(option)
    groups.set(key, list)
  }
  const ordered = [...groups].map(([group, list]) => ({
    group,
    options:
      text === ''
        ? list
        : // Within a group, a name that starts with the text comes first, then by recency.
          list
            .map((option, n) => ({ option, n }))
            .sort((a, b) => {
              const prefix =
                Number(b.option.value.toLowerCase().startsWith(text)) -
                Number(a.option.value.toLowerCase().startsWith(text))
              if (prefix !== 0) return prefix
              const recent = (b.option.at ?? 0) - (a.option.at ?? 0)
              return recent !== 0 ? recent : a.n - b.n
            })
            .map(({ option }) => option),
  }))
  if (text === '') return ordered
  let left = limit
  return ordered
    .map((entry) => {
      const kept = entry.options.slice(0, Math.max(0, left))
      left -= kept.length
      return { group: entry.group, options: kept }
    })
    .filter((entry) => entry.options.length > 0)
}

/** The lengths the list is placed with, in pixels: read once each time it opens. */
interface Metrics {
  /** `--m-space-2`: between the input and the list. */
  gap: number
  /** `--m-space-4`: kept free below the list. */
  margin: number
  /** The root font size. */
  rem: number
}

function readMetrics(): Metrics {
  const style = getComputedStyle(document.documentElement)
  const rem = Number.parseFloat(style.fontSize) || 16
  // A length token (`0.25rem`, `4px`) in pixels; `fallback` when it cannot be read.
  const token = (name: string, fallback: number): number => {
    const value = style.getPropertyValue(name).trim()
    const number = Number.parseFloat(value)
    if (!Number.isFinite(number)) return fallback
    return value.endsWith('rem') ? number * rem : number
  }
  return { gap: token('--m-space-2', 4), margin: token('--m-space-4', 12), rem }
}

interface ComboRowProps {
  id: string
  option: ComboOption
  /** Its place in the whole list, from 0. */
  index: number
  /** How many options the whole list has. */
  of: number
  query: string
  /** When the options arrived: what the row's age is counted from. */
  now: number
  active: boolean
  onHover: (index: number) => void
  onPick: (value: string) => void
}

/**
 * One option. Its props keep their identity while the list's state changes,
 * so moving the active option re-renders the two rows whose state flips, and
 * each row formats its time once.
 */
const ComboRow = memo(function ComboRow({
  id,
  option,
  index,
  of,
  query,
  now,
  active,
  onHover,
  onPick,
}: ComboRowProps): JSX.Element {
  return (
    <div
      id={id}
      className="m-palette__item m-combo__option"
      role="option"
      aria-selected={active}
      aria-posinset={index + 1}
      aria-setsize={of}
      onMouseMove={active ? undefined : (): void => onHover(index)}
      onClick={() => onPick(option.value)}
    >
      <span className="m-t-mono m-wrap-any">
        {highlight(option.value, query)}
      </span>
      {option.at != null && (
        <span className="m-t-subhead m-tertiary">
          {relativeTime(option.at * 1000, now)}
        </span>
      )}
    </div>
  )
})

export interface ComboInputProps extends Frame {
  value: string
  onChange: (value: string) => void
  options: readonly ComboOption[]
  /** The suggestions are being read. */
  loading?: boolean
  /** Under the field, in the warning tone: the value is likely refused. */
  warning?: string | undefined
  /** In the list: why there are no suggestions (they could not be read). */
  unavailable?: string | undefined
  /** What the list holds, plural, for its name and its button: "Branches". */
  listLabel?: string
  id?: string
  name?: string
  /** Machine values in the mono face. */
  mono?: boolean
  /** Typed as it is: no capitals, no spelling fixes. */
  verbatim?: boolean
  required?: boolean
}

/**
 * A text field whose suggestions drop down under it, grouped under
 * headings, newest first. What is typed is kept unless an option is picked.
 */
export function ComboInput({
  label,
  optional,
  help,
  error,
  value,
  onChange,
  options,
  loading = false,
  warning,
  unavailable,
  listLabel = 'Suggestions',
  id,
  name,
  mono = false,
  verbatim = false,
  required = false,
}: ComboInputProps): JSX.Element {
  const generated = useId()
  const listId = `${generated}-list`
  const warningId = `${generated}-warning`
  const optionId = (n: number): string => `${generated}-option-${n}`
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  /** The list element now in the top layer. */
  const showing = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  /** The list is in the DOM: open, or leaving. */
  const [mounted, setMounted] = useState(false)
  /** Bumped when the list opens again while it leaves, so its entrance plays again. */
  const [generation, setGeneration] = useState(0)
  /** What the list is filtered by; `null`: every option (▾, or ↓ on a closed list). */
  const [filter, setFilter] = useState<string | null>(null)
  const [active, setActive] = useState(-1)
  /** The next change of `active` came from ↓/↑, so the option is scrolled into view. */
  const keyed = useRef(false)
  /** How many rows of the list are drawn. */
  const [drawn, setDrawn] = useState(COMBO_PAGE)
  const leaving = mounted && !open

  const groups = useMemo(() => comboGroups(options, filter), [options, filter])
  const flat = useMemo(() => groups.flatMap((entry) => entry.options), [groups])
  // The rows' ages count from when the options arrived, not from each render.
  const now = useMemo(() => Date.now(), [options])

  const show = (text: string | null): void => {
    setFilter(text)
    setActive(-1)
    setDrawn(COMBO_PAGE)
    if (open) return
    if (mounted) setGeneration((n) => n + 1)
    setOpen(true)
    setMounted(true)
  }
  const close = useCallback((): void => setOpen(false), [])
  const changed = useRef(onChange)
  changed.current = onChange
  const pick = useCallback(
    (picked: string): void => {
      changed.current(picked)
      close()
    },
    [close],
  )

  useDismiss(open, root, close)

  const metrics = useRef<Metrics | null>(null)
  // Under the input, as wide as it, as tall as the viewport leaves room for.
  const place = useCallback((): void => {
    const element = list.current
    const anchor = input.current
    if (element == null || anchor == null) return
    const { gap, margin, rem } = (metrics.current ??= readMetrics())
    const rect = anchor.getBoundingClientRect()
    const top = rect.bottom + gap
    const room = window.innerHeight - top - margin
    element.style.left = `${rect.left}px`
    element.style.width = `${rect.width}px`
    element.style.top = `${top}px`
    element.style.maxHeight = `${Math.max(0, Math.min(window.innerHeight * 0.6, 28 * rem, room))}px`
  }, [])

  // Opening puts the list in the top layer before it paints, so its entrance plays.
  useLayoutEffect(() => {
    const element = list.current
    if (!open || element == null || showing.current === element) return
    element.showPopover()
    showing.current = element
    place()
  }, [open, mounted, generation, place])

  const settle = (): void => {
    const element = showing.current
    showing.current = null
    try {
      element?.hidePopover()
    } catch {
      // Already out of the top layer.
    }
    setMounted(false)
  }

  // Closing waits for the list's own exit, or ends at once with none to play.
  useLayoutEffect(() => {
    if (open || !mounted) return
    const element = list.current
    if (
      element != null &&
      durationMs(getComputedStyle(element).animationDuration) > 0
    )
      return
    settle()
  }, [open, mounted])

  const onAnimationEnd = (event: AnimationEvent<HTMLDivElement>): void => {
    if (!open && event.target === event.currentTarget) settle()
  }

  // While shown, it follows the input: on a scroll that moves the input (once
  // a frame), on resize, and as the sheet's size changes.
  useLayoutEffect(() => {
    if (!mounted) return undefined
    metrics.current = readMetrics()
    place()
    let frame = 0
    const onScroll = (event: Event): void => {
      // The list's own scroll, or a scroller beside the input, moves nothing.
      const scroller = event.target
      if (scroller instanceof Node && !scroller.contains(input.current)) return
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        place()
      })
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', place)
    const surface =
      input.current?.closest('.m-formsheet') ?? document.documentElement
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => place())
        : null
    observer?.observe(surface)
    return (): void => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', place)
      observer?.disconnect()
    }
  }, [mounted, generation, place])

  // The active option stays in view as ↓/↑ move; under the pointer it already is.
  useLayoutEffect(() => {
    if (!open || active < 0 || !keyed.current) return
    keyed.current = false
    const element = document.getElementById(optionId(active))
    element?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active])

  const hover = useCallback((index: number): void => setActive(index), [])

  // Scrolled within a list's height of its last drawn row, it draws the next page.
  const onListScroll = (event: UIEvent<HTMLDivElement>): void => {
    if (drawn >= flat.length) return
    const element = event.currentTarget
    if (element.scrollTop + 2 * element.clientHeight >= element.scrollHeight)
      setDrawn((was) => was + COMBO_PAGE)
  }

  // ↓/↑ stay within the drawn rows, as the pointer does: ↑ from none or from
  // the first row goes to the last row drawn, not the list's end, and ↓ past
  // it draws the next page, as scrolling there does. A keystroke so draws at
  // most a page, and the rows drawn only grow while the list is open.
  const move = (step: number): void => {
    if (flat.length === 0) return
    keyed.current = true
    const last = Math.min(flat.length, drawn) - 1
    const next =
      active < 0
        ? step > 0
          ? 0
          : last
        : step < 0 && active === 0
          ? last
          : (active + step + flat.length) % flat.length
    if (next >= drawn) setDrawn(next + COMBO_PAGE)
    setActive(next)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (open) move(1)
      else show(null)
    } else if (event.key === 'ArrowUp') {
      if (!open) return
      event.preventDefault()
      move(-1)
    } else if (event.key === 'Enter') {
      if (!open) return
      // Enter picks the active option, or only closes the list: it never submits.
      event.preventDefault()
      const chosen = active >= 0 ? flat[active] : undefined
      if (chosen != null) pick(chosen.value)
      else close()
    } else if (event.key === 'Escape') {
      if (!open) return
      // Esc closes only the list: not the sheet, whose <dialog> cancels on Esc's default.
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'Tab') {
      if (open) close()
    }
  }

  const lower = listLabel.toLowerCase()
  const query = filter ?? ''
  // The rows exist only while the list does.
  let body: JSX.Element | null = null
  if (!mounted) body = null
  else if (unavailable != null)
    body = (
      <div className="m-row m-palette__status">
        <Icon name="warning" />
        <span>{unavailable}</span>
      </div>
    )
  else if (loading && options.length === 0)
    body = (
      <div className="m-row m-palette__status">
        <Spinner size="sm" label={`Loading ${lower}`} />
        <span>Loading {lower}…</span>
      </div>
    )
  else if (flat.length === 0)
    body = (
      <p className="m-picker__empty m-t-subhead m-secondary">
        Nothing matches.
      </p>
    )
  else {
    // The drawn rows: a page or more; the active one is always among them.
    const limit = Math.min(flat.length, drawn)
    let first = 0
    const shown: JSX.Element[] = []
    for (const entry of groups) {
      const start = first
      first += entry.options.length
      if (start >= limit) break
      shown.push(
        <div
          key={entry.group}
          className="m-palette__group"
          role="group"
          aria-label={entry.group === '' ? listLabel : entry.group}
        >
          {entry.group !== '' && (
            <p
              className="m-t-eyebrow"
              style={{ padding: 'var(--m-space-1) var(--m-space-3)' }}
              aria-hidden="true"
            >
              {entry.group}
            </p>
          )}
          {entry.options.slice(0, limit - start).map((option, n) => (
            <ComboRow
              key={option.value}
              id={optionId(start + n)}
              option={option}
              index={start + n}
              of={flat.length}
              query={query}
              now={now}
              active={start + n === active}
              onHover={hover}
              onPick={pick}
            />
          ))}
        </div>,
      )
    }
    body = <>{shown}</>
  }

  return (
    <FieldFrame
      label={label}
      optional={optional ?? false}
      help={help}
      error={error}
      id={id}
    >
      {(described) => (
        <>
          <div className="m-field__control m-combo" ref={root}>
            <LibraryTextField
              ref={input}
              id={described.id}
              className={cx(
                'm-textfield',
                mono && 'm-textfield--mono',
                'm-textfield--end',
              )}
              value={value}
              onChange={(next: string) => {
                onChange(next)
                show(next)
              }}
              onKeyDown={onKeyDown}
              name={name}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              aria-activedescendant={
                open && active >= 0 && active < flat.length
                  ? optionId(active)
                  : undefined
              }
              autoComplete="off"
              required={required}
              aria-required={required || undefined}
              aria-invalid={described.invalid || undefined}
              aria-describedby={
                [described.describedBy, warning != null && warningId]
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              {...(verbatim
                ? {
                    autoCapitalize: 'none',
                    autoCorrect: 'off',
                    spellCheck: false,
                  }
                : {})}
            />
            <span className="m-affix__end">
              <Button
                type="button"
                variant="plain"
                size="sm"
                iconOnly
                icon="expand_more"
                label={`Show ${lower}`}
                className="m-combo__toggle"
                aria-expanded={open}
                aria-controls={open ? listId : undefined}
                tabIndex={-1}
                onClick={() => {
                  if (open) close()
                  else show(null)
                  input.current?.focus()
                }}
              />
            </span>
            {mounted && (
              <div
                key={generation}
                ref={list}
                id={listId}
                role="listbox"
                aria-label={listLabel}
                popover="manual"
                className="m-menu m-combo__list m-palette__results"
                data-leaving={leaving ? '' : undefined}
                onAnimationEnd={onAnimationEnd}
                onScroll={onListScroll}
                // A press in the list keeps focus in the input.
                onMouseDown={(event) => event.preventDefault()}
              >
                {body}
              </div>
            )}
          </div>
          <Reveal open={warning != null}>
            <p className="m-field__error m-field__warning" id={warningId}>
              <Icon name="warning" />
              {warning}
            </p>
          </Reveal>
        </>
      )}
    </FieldFrame>
  )
}
