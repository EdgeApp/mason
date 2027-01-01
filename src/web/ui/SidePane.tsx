import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  type TransitionEvent,
} from 'react'
import { NARROW, useMedia } from '../hooks/useMedia.js'
import { Button } from './Button.js'
import { cx } from './cx.js'
import { durationMs } from './Grow.js'
import type { IconName } from './icons.js'
import { useSheetDrag } from '../hooks/useSheetDrag.js'

export interface SidePaneProps {
  open: boolean
  onClose: () => void
  /** The edge it stands at on a window with room for it. */
  side: 'left' | 'right'
  title: ReactNode
  /** Before the title: a picture. */
  lead?: ReactNode
  /** Under the title: what kind of thing it is. */
  detail?: ReactNode
  /** Between the title and Close: a state. */
  aside?: ReactNode
  /** What scrolls. */
  children: ReactNode
  footer?: ReactNode
  /** The button that closes it, when it is not the usual cross called Close. */
  closer?: { icon: IconName; label: string }
  /** What takes focus as it closes, when not what had it as it opened. */
  returnTo?: () => HTMLElement | null | undefined
  /** The pane's element while it is drawn, for a page that makes room for it. */
  surface?: RefObject<HTMLElement | null>
}

/** How far a closed sheet was dragged, for an exit that fades it there. */
const draggedTo = (
  style: CSSProperties | undefined,
): CSSProperties | undefined =>
  style && ({ ...style, transform: undefined } as CSSProperties)

/** Whether the pane is on its way out, so that its end is still to come. */
const moves = (element: HTMLElement): boolean =>
  durationMs(getComputedStyle(element).transitionDuration) > 0 &&
  // One dragged all the way off has nowhere left to go.
  (element.getAnimations == null || element.getAnimations().length > 0)

/**
 * A pane at a side of the positioned element it is in, over the content
 * there, which stays usable: no scrim, no focus trap. On narrow it is a sheet
 * over the lower part, which a drag down closes. It slides in from its edge
 * and back, and turns round when it is opened again on the way. Focus moves
 * to its title as it opens and back as it closes, but not to one a page opens
 * with; `Escape` in it closes it.
 */
export function SidePane({
  open,
  onClose,
  side,
  title,
  lead,
  detail,
  aside,
  children,
  footer,
  closer = { icon: 'close', label: 'Close' },
  returnTo,
  surface,
}: SidePaneProps): JSX.Element | null {
  const titleId = useId()
  const narrow = useMedia(NARROW)
  const own = useRef<HTMLElement>(null)
  const pane = surface ?? own
  const heading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<Element | null>(null)
  /** Whether it has been drawn: open from the start, it leaves the focus to the page. */
  const begun = useRef(false)
  const drag = useSheetDrag({ enabled: narrow, open, onClose })
  /** Drawn: open, or not yet gone. */
  const [held, setHeld] = useState(open)
  // What it last drew while open, drawn again while it leaves.
  const drawn = { title, lead, detail, aside, children, footer }
  const last = useRef(drawn)
  if (open) last.current = drawn
  const shown = last.current
  const back = useRef(returnTo)
  back.current = returnTo
  useLayoutEffect(() => {
    const first = !begun.current
    begun.current = true
    if (open) {
      setHeld(true)
      if (first) return
      opener.current = document.activeElement
      heading.current?.focus({ preventScroll: true })
      return
    }
    const element = pane.current
    if (element == null) return
    // Focus the viewer has moved elsewhere stays there.
    const { activeElement } = document
    if (
      activeElement == null ||
      activeElement === document.body ||
      element.contains(activeElement)
    )
      (back.current?.() ?? (opener.current as HTMLElement | null))?.focus({
        preventScroll: true,
      })
    if (!moves(element)) setHeld(false)
  }, [open, pane])
  if (!open && !held) return null
  const { onPointerDown, ...handle } = drag.handle
  return (
    <section
      ref={pane}
      className={cx('m-sidepane', `m-sidepane--${side}`)}
      aria-labelledby={titleId}
      data-open={open ? '' : undefined}
      inert={!open}
      {...drag.surface}
      // Let go far enough, it leaves from where it is: its rule takes over.
      style={open ? drag.surface.style : draggedTo(drag.surface.style)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
      onTransitionEnd={(event: TransitionEvent) => {
        if (
          !open &&
          event.target === event.currentTarget &&
          (event.propertyName === 'transform' ||
            event.propertyName === 'opacity')
        )
          setHeld(false)
      }}
    >
      <header
        className="m-sidepane__head"
        {...handle}
        onPointerDown={(event: PointerEvent<HTMLElement>) => {
          // Close is pressed, not dragged.
          if ((event.target as Element).closest('button') != null) return
          // The drag goes on over the page beside it.
          if (narrow) event.currentTarget.setPointerCapture?.(event.pointerId)
          onPointerDown(event)
        }}
      >
        {shown.lead}
        <div className="m-sidepane__title">
          <h2
            ref={heading}
            id={titleId}
            className="m-t-headline m-wrap-any"
            tabIndex={-1}
          >
            {shown.title}
          </h2>
          {shown.detail}
        </div>
        {shown.aside}
        <Button
          variant="plain"
          iconOnly
          icon={closer.icon}
          label={closer.label}
          onClick={onClose}
        />
      </header>
      <div className="m-sidepane__body">{shown.children}</div>
      {shown.footer != null && (
        <footer className="m-sidepane__foot">{shown.footer}</footer>
      )}
    </section>
  )
}
