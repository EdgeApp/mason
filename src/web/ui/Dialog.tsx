// The one overlay primitive: a <dialog> shown with showModal(), so the page
// behind it is inert. Focus moves into it when it opens (the first field, or
// its title when it has none) and back to whatever opened it when it closes;
// Tab stays inside it; Esc closes it.
//
// Closing plays an exit: the <dialog> stops being modal at once (close(),
// then showPopover(), so it stays in the top layer while the page is live),
// turns inert, and keeps drawing what it last showed while its surface and
// scrim play their exit animations; once each has fired its own
// `animationend` (or at once when neither animates) it is removed.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { cx } from './cx.js'

/** What can take focus inside an overlay, in document order. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** The fields an overlay focuses first. */
const FIELDS =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])'

export interface DialogProps {
  open: boolean
  /** Esc, the scrim (unless `dismissOnScrim` is false) or a close button asks this. */
  onClose: () => void
  /** The id of the element that names the overlay (its title). */
  labelledBy?: string
  /** The overlay's name, when it has no visible title. */
  label?: string
  /** `alertdialog` for an Alert. */
  role?: 'dialog' | 'alertdialog'
  /** Whether a press on the dim area closes it; never for alerts. */
  dismissOnScrim?: boolean
  /** Where focus goes on open, instead of the first field or the title. */
  initialFocus?: RefObject<HTMLElement | null>
  /** Extra classes on the scrim: `m-scrim--top` for the palette. */
  scrimClassName?: string
  /** Called once the overlay has finished leaving and is removed. */
  onExited?: () => void
  children: ReactNode
}

/** The element that opened each overlay, while it is open or leaving. */
const openers = new WeakMap<HTMLDialogElement, HTMLElement | null>()

/** What opened the overlay an element is in, and has focus back when it closes; none outside one. */
export const openerOf = (element: Element | null): HTMLElement | null => {
  const dialog = element?.closest<HTMLDialogElement>('dialog.m-dialog')
  return dialog == null ? null : (openers.get(dialog) ?? null)
}

/** A leaving overlay: still drawn, but inert. */
const leavingDialog = (element: Element | null): HTMLDialogElement | null => {
  const dialog = element?.closest<HTMLDialogElement>('dialog.m-dialog')
  return dialog?.hasAttribute('inert') === true ? dialog : null
}

/**
 * Where focus goes when an overlay leaves: the element that opened it or,
 * when that element sits in another overlay leaving with it, that overlay's
 * opener.
 */
function returnTarget(dialog: HTMLDialogElement): HTMLElement | null {
  let target = openers.get(dialog) ?? null
  const seen = new Set<HTMLDialogElement>([dialog])
  for (;;) {
    const inside = leavingDialog(target)
    if (inside == null || seen.has(inside)) return target
    seen.add(inside)
    target = openers.get(inside) ?? null
  }
}

/** Whether focus is still where a leaving overlay left it: inside one, or nowhere. */
function focusIsAdrift(): boolean {
  const active = document.activeElement
  return (
    active == null || active === document.body || leavingDialog(active) != null
  )
}

/** Whether an element plays a keyframe animation now. */
function animates(element: Element | null): element is Element {
  if (element == null) return false
  const value = getComputedStyle(element).animationDuration
  if (value == null || value === '') return false
  return value.split(',').some((part) => Number.parseFloat(part) > 0)
}

/** A modal overlay: a form sheet, an alert, the palette, an action sheet. */
export function Dialog({
  open,
  onClose,
  labelledBy,
  label,
  role,
  dismissOnScrim = true,
  initialFocus,
  scrimClassName,
  onExited,
  children,
}: DialogProps): JSX.Element | null {
  const dialog = useRef<HTMLDialogElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const close = useRef(onClose)
  close.current = onClose
  const exited = useRef(onExited)
  exited.current = onExited
  // What it last drew while open, drawn again while it leaves.
  const last = useRef<ReactNode>(children)
  if (open) last.current = children
  // The render in which `open` turns false starts the exit, inert from its first frame.
  const [shownOpen, setShownOpen] = useState(open)
  const [leaving, setLeaving] = useState(false)
  if (shownOpen !== open) {
    setShownOpen(open)
    setLeaving(!open)
  }
  const popped = useRef(false)
  const pending = useRef(new Set<Element>())
  // Whether it is drawn (open or leaving), for an owner that removes it so.
  const drawn = useRef(false)
  drawn.current = open || leaving

  const settle = (): void => {
    const element = dialog.current
    pending.current.clear()
    if (element != null && popped.current) {
      popped.current = false
      element.hidePopover?.()
    }
    if (element != null) openers.delete(element)
    setLeaving(false)
    exited.current?.()
  }

  // The element that had focus opens the overlay; it gets focus back.
  useLayoutEffect(() => {
    const element = dialog.current
    if (!open || element == null) return
    trigger.current = document.activeElement as HTMLElement | null
    openers.set(element, trigger.current)
  }, [open])

  // Leaving: no longer modal, still drawn above the page, focus back to the opener.
  useLayoutEffect(() => {
    const element = dialog.current
    if (open || !leaving || element == null) return
    if (element.open) element.close()
    if (!popped.current && typeof element.showPopover === 'function') {
      element.showPopover()
      popped.current = true
    }
    const back = returnTarget(element)
    if (back?.isConnected === true && focusIsAdrift()) back.focus()
    pending.current.clear()
    const surface = scrim.current?.firstElementChild ?? null
    for (const part of [surface, scrim.current])
      if (animates(part)) pending.current.add(part)
    if (pending.current.size === 0) settle()
    // Only `open` turning false starts an exit.
  }, [open])

  // Removed while open or leaving: focus goes back as it would have.
  useLayoutEffect(
    () => (): void => {
      const back = trigger.current
      const element = dialog.current
      if (element != null) openers.delete(element)
      if (drawn.current && back?.isConnected === true) back.focus()
    },
    [],
  )

  useEffect(() => {
    const element = dialog.current
    if (!open || element == null) return
    // Reopened while leaving: the same <dialog>, modal again.
    if (popped.current) {
      popped.current = false
      element.hidePopover?.()
    }
    if (!element.open) element.showModal()
    const first =
      initialFocus?.current ??
      element.querySelector<HTMLElement>(FIELDS) ??
      element.querySelector<HTMLElement>('[data-dialog-title]') ??
      element.querySelector<HTMLElement>(FOCUSABLE)
    first?.focus()
  }, [open, initialFocus])

  if (!open && !leaving) return null

  const onAnimationEnd = (event: AnimationEvent<HTMLDivElement>): void => {
    if (open || !leaving || !pending.current.has(event.target as Element))
      return
    pending.current.delete(event.target as Element)
    if (pending.current.size === 0) settle()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close.current()
      return
    }
    if (event.key !== 'Tab') return
    // showModal() already keeps focus in the page's top layer; this wraps it.
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE),
    ]
    if (items.length === 0) return
    const first = items[0]!
    const last = items[items.length - 1]!
    const active = document.activeElement
    if (
      event.shiftKey &&
      (active === first || !items.includes(active as HTMLElement))
    ) {
      event.preventDefault()
      last.focus()
    } else if (
      !event.shiftKey &&
      (active === last || !items.includes(active as HTMLElement))
    ) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <dialog
      ref={dialog}
      className="m-dialog"
      popover="manual"
      inert={!open}
      role={role}
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-label={label}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        // The browser's own Esc handling: the overlay closes through its owner.
        event.preventDefault()
        close.current()
      }}
    >
      <div
        ref={scrim}
        className={cx('m-scrim', scrimClassName)}
        data-leaving={open ? undefined : ''}
        onAnimationEnd={onAnimationEnd}
        onMouseDown={(event) => {
          if (open && dismissOnScrim && event.target === event.currentTarget)
            close.current()
        }}
      >
        {open ? children : last.current}
      </div>
    </dialog>
  )
}
