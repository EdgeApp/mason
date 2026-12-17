// Height transitions for content that comes and goes, or changes while it
// stays. `Reveal` grows a row in and out (a `0fr → 1fr` grid row), keeping
// what it last showed while it collapses, so a closing error keeps its text;
// `Resize` follows its content's height as the content swaps, the old content
// fading out over the new as it fades in. Content that is itself moving (a
// `Reveal` or a `Resize` inside a `Resize`) is followed frame by frame, not
// chased. Each settles only on its own wrapper's transition, never on one
// bubbling from inside it, and at once when there is no transition to wait
// for (Reduce Motion, where the height snaps and the old and new content
// cross-fade, and jsdom, which loads no styles).
import {
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent,
  type JSX,
  type ReactNode,
  type TransitionEvent,
} from 'react'

/** The longest of a computed duration list ("0s, 0.22s"), in milliseconds. */
export function durationMs(value: string | undefined): number {
  if (value == null || value.trim() === '') return 0
  return Math.max(
    0,
    ...value.split(',').map((part) => {
      const text = part.trim()
      const number = Number.parseFloat(text)
      if (!Number.isFinite(number)) return 0
      return text.endsWith('ms') ? number : number * 1000
    }),
  )
}

/** What a closing `Reveal` waits for before it drops its children. */
type Wait = 'transition' | 'animation'

/**
 * A row that grows in when `open` and collapses when not, pushing what is
 * below it smoothly. While it closes it keeps rendering the children it last
 * had while open; once settled closed it holds none, so nothing in it can be
 * reached by Tab.
 */
export function Reveal({
  open,
  children,
}: {
  open: boolean
  children?: ReactNode
}): JSX.Element {
  const wrapper = useRef<HTMLDivElement>(null)
  const pad = useRef<HTMLDivElement>(null)
  const last = useRef<ReactNode>(children)
  if (open) last.current = children
  const [held, setHeld] = useState(open)
  const wait = useRef<Wait | null>(null)
  const leaving = !open && held

  useLayoutEffect(() => {
    if (open) {
      wait.current = null
      setHeld(true)
      return
    }
    if (!held || wrapper.current == null) return
    // Full motion waits for the row's own collapse; Reduce Motion for its fade.
    if (durationMs(getComputedStyle(wrapper.current).transitionDuration) > 0)
      wait.current = 'transition'
    else if (
      pad.current != null &&
      durationMs(getComputedStyle(pad.current).animationDuration) > 0
    )
      wait.current = 'animation'
    else {
      wait.current = null
      setHeld(false)
    }
    // Only a change of `open` starts or ends a close.
  }, [open])

  const onTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      !open &&
      wait.current === 'transition' &&
      event.target === wrapper.current &&
      event.propertyName === 'grid-template-rows'
    ) {
      wait.current = null
      setHeld(false)
    }
  }
  const onAnimationEnd = (event: AnimationEvent<HTMLDivElement>): void => {
    if (!open && wait.current === 'animation' && event.target === pad.current) {
      wait.current = null
      setHeld(false)
    }
  }

  return (
    <div
      ref={wrapper}
      className="m-grow"
      data-open={open ? '' : undefined}
      data-leaving={leaving ? '' : undefined}
      onTransitionEnd={onTransitionEnd}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="m-grow__clip">
        <div ref={pad} className="m-grow__pad">
          {open ? children : leaving ? last.current : null}
        </div>
      </div>
    </div>
  )
}

/** A swapped-out child a `Resize` keeps while it fades out. */
const isGhost = (element: Element): boolean =>
  element instanceof HTMLElement && element.dataset.ghost != null

/** An observed element's height, from its border box when the browser gives it. */
function heightOf(entry: ResizeObserverEntry): number {
  const box = entry.borderBoxSize as
    | ReadonlyArray<ResizeObserverSize>
    | ResizeObserverSize
    | undefined
  const size = Array.isArray(box)
    ? (box as ReadonlyArray<ResizeObserverSize>)[0]
    : (box as ResizeObserverSize | undefined)
  return size?.blockSize ?? entry.contentRect.height
}

/** How soon after moving content's last frame its final step still counts as that motion. */
const TAIL_MS = 100

/** The height properties whose transitions move a layout: a `Resize`'s and a `Reveal`'s. */
const LAYOUT_MOTION = new Set(['height', 'grid-template-rows'])

/**
 * Whether something inside `box` (not `box` itself) is moving its height now:
 * a `Reveal` growing or a nested `Resize` following its own content. Such
 * content reports a new height every frame, so `box` follows it as drawn.
 */
function contentMoving(box: HTMLElement): boolean {
  if (typeof box.getAnimations !== 'function') return false
  return box.getAnimations({ subtree: true }).some((animation) => {
    const property = (animation as Partial<CSSTransition>).transitionProperty
    const target = (animation.effect as KeyframeEffect | null)?.target
    return (
      property != null &&
      LAYOUT_MOTION.has(property) &&
      target != null &&
      target !== box &&
      animation.playState === 'running'
    )
  })
}

/**
 * Keeps content a keyed swap just removed in `box`, drawn over the new
 * content where it was while it fades out, so the two cross-fade; it is
 * removed when its fade ends, or at once when there is no fade to wait for.
 */
function fadeOut(box: HTMLElement, element: Element): void {
  if (!(element instanceof HTMLElement) || element.isConnected) return
  element.dataset.ghost = ''
  element.setAttribute('aria-hidden', 'true')
  element.inert = true
  box.append(element)
  if (durationMs(getComputedStyle(element).animationDuration) === 0) {
    element.remove()
    return
  }
  const done = (event: Event): void => {
    if (event.target !== element) return
    element.removeEventListener('animationend', done)
    element.remove()
  }
  element.addEventListener('animationend', done)
}

/**
 * A wrapper that follows its content's height: when the content (its element
 * children, observed) changes size, the wrapper's height moves from the old
 * pixel value to the new one and returns to `auto` once settled. For content
 * that swaps while staying open: a skeleton becoming its content, one
 * selection's panel becoming another's. A swapped-out child fades out over
 * its replacement. While the content is itself moving its height (a `Reveal`
 * or `Resize` inside), the wrapper stays at `auto` and so moves with it.
 */
export function Resize({
  children,
  className,
}: {
  children?: ReactNode
  className?: string
}): JSX.Element {
  const wrapper = useRef<HTMLDivElement>(null)
  const observer = useRef<ResizeObserver | null>(null)
  const sizes = useRef(new Map<Element, number>())
  const total = useRef<number | null>(null)
  /** When the content last reported a height while moving, if it just did. */
  const followed = useRef<number | null>(null)

  const settle = (): void => {
    const box = wrapper.current
    if (box == null) return
    box.style.height = ''
    delete box.dataset.resizing
    delete box.dataset.locked
  }

  useLayoutEffect(() => {
    if (typeof ResizeObserver !== 'function') return undefined
    const watching = new ResizeObserver((entries) => {
      const box = wrapper.current
      if (box == null) return
      for (const entry of entries) {
        if (entry.target.parentElement !== box) continue
        sizes.current.set(entry.target, heightOf(entry))
      }
      let next = 0
      for (const [element, height] of sizes.current)
        if (element.parentElement === box) next += height
      const before = total.current
      total.current = next
      if (before == null) return
      if (before === next) {
        // A swap whose new content is as tall as the old: nothing to move.
        if (box.dataset.locked != null) settle()
        return
      }
      delete box.dataset.locked
      // Moving content is followed as drawn, and so is the step its motion
      // ends on: the frame it finishes reports no motion but a last change.
      const now = performance.now()
      const nested = contentMoving(box)
      const tail = followed.current != null && now - followed.current < TAIL_MS
      followed.current = nested ? now : null
      if (
        nested ||
        tail ||
        durationMs(getComputedStyle(box).transitionDuration) === 0
      ) {
        settle()
        return
      }
      // Mid-move, start from where it is drawn; else from the old content's height.
      const moving = box.style.height !== ''
      const from = moving
        ? box.getBoundingClientRect().height || before
        : before
      box.style.height = `${from}px`
      box.dataset.resizing = ''
      void box.offsetHeight
      box.style.height = `${next}px`
    })
    observer.current = watching
    return (): void => {
      watching.disconnect()
      observer.current = null
    }
  }, [])

  // The content changes from render to render: observe what is there now.
  useLayoutEffect(() => {
    const box = wrapper.current
    const watching = observer.current
    if (box == null || watching == null) return
    const removed: Element[] = []
    for (const element of [...sizes.current.keys()])
      if (element.parentElement !== box) {
        watching.unobserve(element)
        sizes.current.delete(element)
        removed.push(element)
      }
    let swapped = false
    for (const element of box.children)
      if (!sizes.current.has(element) && !isGhost(element)) {
        sizes.current.set(element, 0)
        watching.observe(element)
        swapped = true
      }
    if (!swapped || total.current == null) return
    // New content (a keyed swap): hold the old height before anything lays
    // the new content out, so no frame draws it at its own height first; the
    // observer then moves the height from there. Under Reduce Motion the
    // height has no transition and goes straight to the new content's.
    if (
      box.style.height === '' &&
      durationMs(getComputedStyle(box).transitionDuration) > 0
    ) {
      box.style.height = `${total.current}px`
      box.dataset.resizing = ''
      box.dataset.locked = ''
    }
    // The old content fades out over the new, which fades in (`.m-swap`),
    // with or without the height's motion, so no frame draws the box empty.
    for (const element of removed) fadeOut(box, element)
  })

  const onTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (event.target === wrapper.current && event.propertyName === 'height')
      settle()
  }

  return (
    <div
      ref={wrapper}
      className={className == null ? 'm-resize' : `m-resize ${className}`}
      onTransitionEnd={onTransitionEnd}
    >
      {children}
    </div>
  )
}
