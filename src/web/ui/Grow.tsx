// Height transitions for content that comes and goes, or changes while it
// stays. `Reveal` grows a row in and out (a `0fr → 1fr` grid row), keeping
// what it last showed while it collapses, so a closing error keeps its text;
// `Resize` follows its content's height as the content swaps, the old content
// fading out over the new as it fades in. Content that is itself moving (a
// `Reveal` or a `Resize` inside a `Resize`) is followed frame by frame, not
// chased, and content at rest that a new width wraps again (a window resized,
// a zoom) is followed at once: easing would cut its last line off meanwhile.
// Each settles only on its own wrapper's transition, never on one
// bubbling from inside it, and at once when there is no transition to wait
// for (Reduce Motion, where the height snaps and the old and new content
// cross-fade, and jsdom, which loads no styles). `useLeaving` keeps a list's
// rows that left on screen until each one's `Reveal` has settled closed.
// `RevealRow` is a table's row that does the same, and `KeyedGroup` a group of
// controls that cross-fades as one when what it offers changes; `SteadyGroup`
// does so for fields, keeping each one that stays, and what is being typed.
import {
  Component,
  createRef,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type AnimationEvent,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
  type RefObject,
  type TdHTMLAttributes,
  type TransitionEvent,
} from 'react'
import { cx } from './cx.js'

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
 * reached by Tab. `onClosed` is called each time it settles closed after
 * being held open (never for one that mounts closed). With `reach`, a focus
 * ring at the content's edge shows whole while it is open: the clipping box
 * reaches past the content by the ring's width, and moves nothing. With
 * `unclipped` it clips only while it moves or is closed, so the shadow of a
 * card in it shows. With `keep` it holds its children while closed too, inert
 * and hidden from assistive tech, for a table whose columns are as wide as
 * what their cells hold. With `inertClosing` it is inert from the moment it
 * starts to close, for content with a button that must not act twice. With
 * `still`, what it holds as it mounts is drawn at
 * once under Reduce Motion too, where anything else fades in.
 */
export function Reveal({
  open,
  onClosed,
  reach = false,
  unclipped = false,
  keep = false,
  inertClosing = false,
  still = false,
  children,
}: {
  open: boolean
  onClosed?: () => void
  /** For content with a control at its edge. */
  reach?: boolean
  /** For a card, whose shadow falls outside it: clipped only while it moves or is closed. */
  unclipped?: boolean
  /** Holds its children once closed, out of reach. */
  keep?: boolean
  /** Out of reach as soon as it starts to close. */
  inertClosing?: boolean
  /** For what a page opens with: no fade until it has been closed. */
  still?: boolean
  children?: ReactNode
}): JSX.Element {
  const wrapper = useRef<HTMLDivElement>(null)
  const pad = useRef<HTMLDivElement>(null)
  const last = useRef<ReactNode>(children)
  if (open) last.current = children
  /** Open ever since it mounted. */
  const first = useRef(open)
  if (!open) first.current = false
  const [held, setHeld] = useState(open)
  const wait = useRef<Wait | null>(null)
  const leaving = !open && held
  const kept = keep && !open
  const closedRef = useRef(onClosed)
  closedRef.current = onClosed
  /** Settled closed: drop the children, and say so. */
  const settleClosed = (): void => {
    wait.current = null
    setHeld(false)
    closedRef.current?.()
  }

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
    else settleClosed()
    // Only a change of `open` starts or ends a close.
  }, [open])

  const onTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      !open &&
      wait.current === 'transition' &&
      event.target === wrapper.current &&
      event.propertyName === 'grid-template-rows'
    )
      settleClosed()
  }
  const onAnimationEnd = (event: AnimationEvent<HTMLDivElement>): void => {
    if (!open && wait.current === 'animation' && event.target === pad.current)
      settleClosed()
  }

  return (
    <div
      ref={wrapper}
      className={cx(
        'm-grow',
        reach && 'm-grow--reach',
        unclipped && 'm-grow--unclipped',
      )}
      data-open={open ? '' : undefined}
      data-leaving={leaving ? '' : undefined}
      data-still={still && first.current ? '' : undefined}
      onTransitionEnd={onTransitionEnd}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="m-grow__clip">
        <div
          ref={pad}
          className="m-grow__pad"
          inert={kept || (inertClosing && !open)}
          aria-hidden={kept || undefined}
        >
          {open ? children : leaving || kept ? last.current : null}
        </div>
      </div>
    </div>
  )
}

/** One cell of a `RevealRow`: its content, and the attributes of its `td`. */
export interface RevealCell
  extends Omit<TdHTMLAttributes<HTMLTableCellElement>, 'content' | 'children'> {
  content: ReactNode
  [data: `data-${string}`]: string | boolean | undefined
}

/**
 * A table row that grows in when `open` and collapses when not, as `Reveal`
 * does for a block: a row cannot be clipped, so each cell's content is in a
 * `Reveal` of its own and the cell's padding and divider close with it.
 * `onClosed` is called once each time the row settles closed. With `keep` a
 * closed row goes on holding its cells' content, as `Reveal` says. From the
 * moment it starts to close it is inert: a key or a press meant for what
 * comes next does nothing in the content that is leaving.
 */
export function RevealRow({
  open,
  onClosed,
  keep,
  cells,
  className,
  ...rest
}: {
  open: boolean
  onClosed?: () => void
  /** Holds the columns as wide as they are while the row is closed. */
  keep?: boolean
  /** The row's cells, in the table's fixed column order. */
  cells: readonly RevealCell[]
} & Omit<HTMLAttributes<HTMLTableRowElement>, 'children'>): JSX.Element {
  return (
    <tr
      {...rest}
      className={cx('m-growrow', className)}
      data-open={open ? '' : undefined}
      inert={!open}
    >
      {cells.map(({ content, ...cell }, column) => (
        <td key={column} {...cell}>
          <Reveal
            open={open}
            onClosed={column === 0 ? onClosed : undefined}
            reach
            keep={keep}
          >
            {content}
          </Reveal>
        </td>
      ))}
    </tr>
  )
}

/** A list row as `useLeaving` gives it: drawn in `<Reveal open={present} onClosed={onClosed}>`. */
export interface LeavingItem<T> {
  key: string | number
  /** The item, or for one that left, its last value. */
  item: T
  /** Open its `Reveal`: false for one that left, and for one that just arrived until the next frame. */
  present: boolean
  /** Its `Reveal`'s `onClosed`: a row that left is forgotten once it has settled closed. */
  onClosed: () => void
}

type Key = string | number

/**
 * A row's `onClosed`, made here so that it holds nothing of the render that
 * first drew the row: kept for as long as the row is, it would keep that
 * render's list, and through that every list before it.
 */
const closerOf =
  (key: Key, closed: Set<Key>, redraw: () => void) => (): void => {
    closed.add(key)
    redraw()
  }

/**
 * A list's rows, kept while they leave: the items in order, plus each item
 * that left, at its last place with its last value and `present: false`,
 * until its `Reveal` settles closed and calls `onClosed` (no timer: under
 * Reduce Motion that is the end of its fade). A key that comes back while it
 * leaves is present again. An item that arrives after the first render is
 * `present: false` on its first render and `true` from the next frame, so
 * its `Reveal` mounts closed and then grows in; the first render's items are
 * present at once, so a page load draws them without motion. So is the first
 * render of another `view` (a filter), for a list that then changes as one,
 * in a `SteadyGroup` of that id: nothing is kept of the rows that left.
 */
export function useLeaving<T>(
  items: readonly T[],
  keyOf: (item: T, at: number) => string | number,
  view?: string | number,
): Array<LeavingItem<T>> {
  /** The rows last committed, leaving ones included. */
  const shown = useRef<Array<{ key: Key; item: T }>>([])
  /** The keys whose rows may be open: the first render's, and each arrival once its frame has passed. */
  const opened = useRef<Set<Key> | null>(null)
  /** Rows that settled closed since the last commit, to forget. */
  const closed = useRef(new Set<Key>())
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const now = items.map((item, at) => ({ key: keyOf(item, at), item }))
  const current = new Set(now.map((entry) => entry.key))
  const drawn = useRef(view)
  if (drawn.current !== view) {
    drawn.current = view
    shown.current = []
    opened.current = null
  }
  if (opened.current == null) opened.current = new Set(current)
  const open = opened.current
  // Rows that left, each back after the staying row it last followed: only
  // those once open (a row that never opened never settles closed), and not
  // those already settled.
  const after = new Map<Key | null, Array<{ key: Key; item: T }>>()
  let previous: Key | null = null
  for (const entry of shown.current) {
    if (current.has(entry.key)) previous = entry.key
    else if (open.has(entry.key) && !closed.current.has(entry.key)) {
      const kept = after.get(previous) ?? []
      kept.push(entry)
      after.set(previous, kept)
    }
  }
  const rows: Array<{ key: Key; item: T; present: boolean }> = []
  const leave = (anchor: Key | null): void => {
    for (const entry of after.get(anchor) ?? [])
      rows.push({ ...entry, present: false })
  }
  leave(null)
  for (const entry of now) {
    rows.push({ ...entry, present: open.has(entry.key) })
    leave(entry.key)
  }
  const forget = useRef(new Map<Key, () => void>())
  const onClosedOf = (key: Key): (() => void) => {
    let done = forget.current.get(key)
    if (done == null) {
      done = closerOf(key, closed.current, redraw)
      forget.current.set(key, done)
    }
    return done
  }
  const arriving = rows
    .filter((row) => !row.present && current.has(row.key))
    .map((row) => row.key)
  useLayoutEffect(() => {
    shown.current = rows
      .filter((row) => !closed.current.has(row.key))
      .map(({ key, item }) => ({ key, item }))
    for (const key of closed.current) if (!current.has(key)) open.delete(key)
    closed.current.clear()
    // Also a row that came and went before its frame, as every row does on a
    // page that is hidden: it never opened, so it never settles closed.
    const drawn = new Set(rows.map((row) => row.key))
    for (const key of forget.current.keys())
      if (!drawn.has(key)) forget.current.delete(key)
  })
  const waiting = arriving.join('\u0000')
  const arrivals = useRef(arriving)
  arrivals.current = arriving
  useEffect(() => {
    if (waiting === '') return undefined
    // Drawn closed in this frame, opened in the next, so each grows in.
    const frame = requestAnimationFrame(() => {
      for (const key of arrivals.current) open.add(key)
      redraw()
    })
    return (): void => cancelAnimationFrame(frame)
  }, [waiting, open])
  return rows.map((row) => ({
    key: row.key,
    item: row.item,
    present: row.present,
    onClosed: onClosedOf(row.key),
  }))
}

/**
 * Whether what stands for an empty list shows: with no items, and until the
 * first to arrive opens its row a frame later, so that the one collapses
 * while the other grows and nothing below them moves back first.
 */
export const showsEmpty = (
  rows: ReadonlyArray<LeavingItem<unknown>>,
  items: number,
): boolean =>
  items === 0 ||
  (rows.length === items && rows.every(({ present }) => !present))

/** A swapped-out child a `Resize` keeps while it fades out. */
const isGhost = (element: Element): boolean =>
  element instanceof HTMLElement && element.dataset.ghost != null

/** The size a `Resize` follows: its content's height, or its width in a line. */
type Axis = 'height' | 'width'

/** An observed element's size on `axis`, from its border box when the browser gives it. */
function sizeOf(entry: ResizeObserverEntry, axis: Axis): number {
  const box = entry.borderBoxSize as
    | ReadonlyArray<ResizeObserverSize>
    | ResizeObserverSize
    | undefined
  const size = Array.isArray(box)
    ? (box as ReadonlyArray<ResizeObserverSize>)[0]
    : (box as ResizeObserverSize | undefined)
  return axis === 'height'
    ? (size?.blockSize ?? entry.contentRect.height)
    : (size?.inlineSize ?? entry.contentRect.width)
}

/** How soon after moving content's last frame its final step still counts as that motion. */
const TAIL_MS = 100

/** The height properties whose transitions move a layout: a `Resize`'s and a `Reveal`'s. */
const LAYOUT_MOTION = new Set(['height', 'grid-template-rows'])

/**
 * Every element with something inside it that is moving its height, looked
 * for once for all the boxes the observer reports together; undefined until
 * one of them asks.
 */
let aroundMotion: Set<Element> | undefined

/** Notes that `target` is moving its height, for everything around it. */
function noteMotion(around: Set<Element>, target: Element): void {
  let element = target.parentElement
  while (element != null && !around.has(element)) {
    around.add(element)
    element = element.parentElement
  }
}

/**
 * Whether something inside `box` (not `box` itself) is moving its height now:
 * a `Reveal` growing or a nested `Resize` following its own content. Such
 * content reports a new height every frame, so `box` follows it as drawn.
 */
function contentMoving(box: HTMLElement): boolean {
  if (aroundMotion == null) {
    aroundMotion = new Set()
    if (typeof document.getAnimations === 'function')
      for (const animation of document.getAnimations()) {
        const property = (animation as Partial<CSSTransition>)
          .transitionProperty
        if (property == null || !LAYOUT_MOTION.has(property)) continue
        const target = (animation.effect as KeyframeEffect | null)?.target
        if (target != null && animation.playState === 'running')
          noteMotion(aroundMotion, target)
      }
  }
  return aroundMotion.has(box)
}

/**
 * What a `Resize` does with its content's new sizes: it takes them in, and
 * answers how its box moves, when it does.
 */
type Follow = (
  entries: readonly ResizeObserverEntry[],
) => (() => void) | undefined

/** Each `Resize` on the page, by its box. */
const follows = new WeakMap<Element, Follow>()

/** The one observer of every `Resize`'s content, while there is any. */
let observer: ResizeObserver | undefined
let observed = 0

function onSizes(entries: readonly ResizeObserverEntry[]): void {
  const reports = new Map<Element, ResizeObserverEntry[]>()
  for (const entry of entries) {
    const box = entry.target.parentElement
    if (box == null) continue
    const report = reports.get(box)
    if (report == null) reports.set(box, [entry])
    else report.push(entry)
  }
  const moves: Array<{ box: Element; move: () => void }> = []
  for (const [box, report] of reports) {
    const move = follows.get(box)?.(report)
    if (move != null) moves.push({ box, move })
  }
  // The inner boxes first: one around them then finds the motion they begin.
  if (moves.length > 1)
    moves.sort((a, b) =>
      (a.box.compareDocumentPosition(b.box) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
      0
        ? 1
        : -1,
    )
  aroundMotion = undefined
  for (const { move } of moves) move()
  aroundMotion = undefined
}

function observe(element: Element): void {
  observer ??= new ResizeObserver(onSizes)
  observer.observe(element)
  observed++
}

function unobserve(element: Element): void {
  if (--observed > 0) {
    observer?.unobserve(element)
    return
  }
  observer?.disconnect()
  observer = undefined
}

/** Whether a box's own size on `axis` is in transition, or to begin one; true where the browser cannot say. */
const isMoving = (box: HTMLElement, axis: Axis): boolean =>
  typeof box.getAnimations !== 'function' ||
  box
    .getAnimations()
    .some(
      (animation) =>
        (animation as Partial<CSSTransition>).transitionProperty === axis,
    )

/** A keyed swap a `Resize` found in this commit. */
interface Swap {
  box: HTMLElement
  axis: Axis
  /** The box's size with the old content. */
  size: number
  /** The old content, out of the document. */
  removed: Element[]
}

/** The swaps of the commit under way, begun together by `beginSwaps`. */
const swaps: Swap[] = []

/**
 * How wide a width box's new content is at rest, before the box is held: no
 * wider than its line has room for. A hair more, since a length's text form
 * rounds, and content a hair wider than its limit would wrap.
 */
function roomOf(box: HTMLElement): string | undefined {
  const content = [...box.children].find((element) => !isGhost(element))
  if (content == null) return undefined
  const width = Number.parseFloat(getComputedStyle(content).width)
  return Number.isFinite(width) ? `${width + 0.05}px` : undefined
}

/**
 * Begins every swap of a commit at once: all the writes together and all the
 * reads together, so a poll that changes twenty cells works the page's styles
 * out twice, not twice a cell.
 *
 * A box is held at its old size (its height, or width) before any frame
 * draws the new content at its own size; its observer then moves the size
 * from there. A height is held before its styles are read, since a page with
 * container queries lays out to answer them: at the new content's size, a
 * shorter page would lose its scroll position. A width is held after, for
 * that layout says how wide the new content is on its line (`--m-room`): one
 * that wraps there does so from its first frame. Under Reduce Motion the size has
 * no transition and goes straight to the new content's. The old content is
 * kept in the box, drawn over the new where it was while it fades out, with
 * or without the size's motion, so the two cross-fade; it is removed when
 * its fade ends, or at once when there is no fade to wait for. A hidden page
 * runs no animation to its end, so there it is not kept.
 */
function beginSwaps(): void {
  const begun = swaps.splice(0)
  const free = begun.filter(({ box, axis }) => box.style[axis] === '')
  // From here on its content fades in: at first it came with what is around it.
  for (const { box } of begun) box.dataset.swapped = ''
  for (const { box, axis, size } of free)
    if (axis === 'height') box.style.height = `${size}px`
  // One already on its way is not laid out at rest: its content is as wide as it asks.
  for (const { box, axis } of begun)
    if (axis === 'width') box.style.removeProperty('--m-room')
  const moves = free.map(
    ({ box }) => durationMs(getComputedStyle(box).transitionDuration) > 0,
  )
  const rooms = free.map(({ box, axis }, n) =>
    axis === 'width' && moves[n] === true ? roomOf(box) : undefined,
  )
  free.forEach(({ box, axis, size }, n) => {
    const room = rooms[n]
    if (moves[n] === true) {
      if (axis === 'width') box.style.width = `${size}px`
      if (room != null) box.style.setProperty('--m-room', room)
      box.dataset.resizing = ''
      box.dataset.locked = ''
    } else box.style[axis] = ''
  })
  if (document.hidden) return
  const ghosts: HTMLElement[] = []
  for (const { box, axis, size, removed } of begun)
    for (const element of removed) {
      if (!(element instanceof HTMLElement) || element.isConnected) continue
      element.dataset.ghost = ''
      element.setAttribute('aria-hidden', 'true')
      element.inert = true
      // Wrapped as it was.
      if (axis === 'width') element.style.maxWidth = `${size + 0.05}px`
      box.append(element)
      ghosts.push(element)
    }
  const still = ghosts.filter(
    (ghost) => durationMs(getComputedStyle(ghost).animationDuration) === 0,
  )
  for (const ghost of still) ghost.remove()
  for (const ghost of ghosts) {
    if (still.includes(ghost)) continue
    const done = (event: Event): void => {
      if (event.target !== ghost) return
      ghost.removeEventListener('animationend', done)
      ghost.remove()
    }
    ghost.addEventListener('animationend', done)
  }
}

/**
 * A wrapper that follows its content's height: when the content (its element
 * children, observed) changes size, the wrapper's height moves from the old
 * pixel value to the new one and returns to `auto` once settled. For content
 * that swaps while staying open: a skeleton becoming its content, one
 * selection's panel becoming another's. A swapped-out child fades out over
 * its replacement. While the content is itself moving its height (a `Reveal`
 * or `Resize` inside), the wrapper stays at `auto` and so moves with it,
 * unless it is on its way itself: then it goes on, to each new height. It
 * stays at `auto` too when settled content changes height with its width: the
 * page was laid out anew, and nothing in it changed.
 * With `axis="width"` it is inline and follows its content's width instead,
 * for a value that swaps in a line (a state pill, a count), so what follows
 * it on the line moves rather than jumps. It moves for a keyed swap alone:
 * content that stays changes width with the room its line has.
 */
export function Resize({
  children,
  className,
  axis = 'height',
  before,
}: {
  children?: ReactNode
  className?: string
  axis?: Axis
  /** A picture of the content before this commit changed it in place: swapped as if it had been replaced. */
  before?: RefObject<Element | null>
}): JSX.Element {
  const wrapper = useRef<HTMLDivElement>(null)
  const sizes = useRef(new Map<Element, number>())
  /** Each element's last width, for a height that follows it. */
  const widths = useRef(new WeakMap<Element, number>())
  const total = useRef<number | null>(null)
  /** When the content last reported a height while moving, if it just did. */
  const followed = useRef<number | null>(null)
  /** Counts the swaps found here, each of which draws once more to begin it. */
  const [found, setFound] = useState(0)

  const settle = (): void => {
    const box = wrapper.current
    if (box == null) return
    box.style[axis] = ''
    if (axis === 'width') box.style.removeProperty('--m-room')
    delete box.dataset.resizing
    delete box.dataset.locked
  }

  /** Moves the box, whose content went from one size to another. */
  const move = (
    box: HTMLElement,
    {
      before,
      next,
      locked,
      rewrapped,
    }: { before: number; next: number; locked: boolean; rewrapped: boolean },
  ): void => {
    delete box.dataset.locked
    // Moving content is followed as drawn, and so is the step its motion
    // ends on: the frame it finishes reports no motion but a last change.
    // Only height moves a layout (`LAYOUT_MOTION`), so a width box looks
    // for none.
    const now = performance.now()
    const nested = axis === 'height' && contentMoving(box)
    const tail = followed.current != null && now - followed.current < TAIL_MS
    followed.current = nested ? now : null
    // A box already on its way keeps moving, to where its content now is:
    // let go to follow it, the rest of the way would be one jump.
    const own = box.style[axis] !== '' && !locked
    const relaid = (rewrapped || axis === 'width') && box.style[axis] === ''
    // A locked box (a keyed swap) was locked only with a transition.
    if (
      ((nested || tail) && !own) ||
      relaid ||
      (!locked && durationMs(getComputedStyle(box).transitionDuration) === 0)
    ) {
      settle()
      return
    }
    // Nothing here reads a layout, so the instances the browser calls
    // one after another force none. A keyed swap's box already holds the
    // old size, drawn, and mid-move a running transition retargets from
    // where it is: either way the new size is written alone. From auto,
    // the old size is written and its style flushed (no layout), so the
    // transition starts from it.
    if (box.style[axis] === '') {
      box.style[axis] = `${before}px`
      box.dataset.resizing = ''
      void getComputedStyle(box).transitionProperty
    }
    box.style[axis] = `${next}px`
    if (axis === 'height' && aroundMotion != null) noteMotion(aroundMotion, box)
    // Sent back to the size it is still drawn at (a name that changed and
    // changed back at once), the box has nowhere to move: the browser drops
    // its transition, which then never ends.
    if (own && !isMoving(box, axis)) settle()
  }

  useLayoutEffect(() => {
    const box = wrapper.current
    if (box == null) return undefined
    follows.set(box, (entries) => {
      let rewrapped = false
      for (const entry of entries) {
        // Swapped out since it was measured.
        if (!sizes.current.has(entry.target)) continue
        sizes.current.set(entry.target, sizeOf(entry, axis))
        if (axis === 'width') continue
        const width = sizeOf(entry, 'width')
        const was = widths.current.get(entry.target)
        if (was != null && was !== width) rewrapped = true
        widths.current.set(entry.target, width)
      }
      let next = 0
      for (const [element, height] of sizes.current)
        if (element.parentElement === box) next += height
      const before = total.current
      total.current = next
      if (before == null) return undefined
      const locked = box.dataset.locked != null
      // A swap whose new content is as tall as the old: nothing to move.
      if (before === next) return locked ? settle : undefined
      return (): void => move(box, { before, next, locked, rewrapped })
    })
    const held = sizes.current
    return (): void => {
      follows.delete(box)
      for (const element of held.keys()) unobserve(element)
      held.clear()
    }
  }, [])

  // The content changes from render to render: observe what is there now.
  useLayoutEffect(() => {
    const box = wrapper.current
    if (box == null || typeof ResizeObserver !== 'function') return
    const picture = before?.current
    const removed: Element[] = picture == null ? [] : [picture]
    // Changed in place, it is observed anew: it reports its size, changed or not.
    for (const element of [...sizes.current.keys()])
      if (picture != null && element.parentElement === box) {
        unobserve(element)
        sizes.current.delete(element)
      } else if (element.parentElement !== box) {
        unobserve(element)
        sizes.current.delete(element)
        removed.push(element)
      }
    let swapped = false
    for (const element of box.children)
      if (!sizes.current.has(element) && !isGhost(element)) {
        sizes.current.set(element, 0)
        observe(element)
        swapped = true
      }
    if (!swapped || total.current == null) return
    // A keyed swap, begun with this commit's others in the commit React
    // makes of these updates before the browser draws.
    swaps.push({ box, axis, size: total.current, removed })
    setFound((n) => n + 1)
  })
  useLayoutEffect(() => {
    if (found > 0) beginSwaps()
  }, [found])

  const onTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (event.target === wrapper.current && event.propertyName === axis)
      settle()
  }

  return (
    <div
      ref={wrapper}
      className={[
        'm-resize',
        axis === 'width' ? 'm-resize--width' : null,
        className,
      ]
        .filter((name) => name != null)
        .join(' ')}
      onTransitionEnd={onTransitionEnd}
    >
      {children}
    </div>
  )
}

/** The keyed child of a `KeyedGroup`: as it leaves it notes which of its controls has focus. */
function Group({
  current,
  lost,
  className,
  children,
}: {
  current: RefObject<HTMLDivElement | null>
  lost: RefObject<string | null>
  className: string | undefined
  children: ReactNode
}): JSX.Element {
  const group = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = group.current
    current.current = element
    // Runs while the old controls are still in the document.
    return (): void => {
      const focused = document.activeElement
      if (element?.contains(focused) === true)
        lost.current =
          focused?.closest<HTMLElement>('[data-action]')?.dataset.action ?? ''
    }
  }, [current, lost])
  return (
    <div
      ref={group}
      className={className == null ? 'm-arrive' : `${className} m-arrive`}
    >
      {children}
    </div>
  )
}

/**
 * A group of controls that changes as one: when `id`, which names what the
 * group offers, changes, the old group fades out over the new one in place
 * while the height eases (`Resize`), and no control travels on its own.
 * `className` lays the controls out. The group is drawn with nothing to offer
 * too, so none to some is a swap like any other. Focus inside the old group
 * goes to the new group's control of the same `data-action`, else to its
 * first. For fields, use `SteadyGroup`: here each is drawn anew, and what is
 * half typed in one is lost.
 */
export function KeyedGroup({
  id,
  className,
  children,
}: {
  id: string
  className?: string
  children?: ReactNode
}): JSX.Element {
  const current = useRef<HTMLDivElement | null>(null)
  const lost = useRef<string | null>(null)
  useLayoutEffect(() => {
    const action = lost.current
    lost.current = null
    if (action == null) return
    const controls = [
      ...(current.current?.querySelectorAll<HTMLElement>('[data-action]') ??
        []),
    ]
    const next =
      controls.find((control) => control.dataset.action === action) ??
      controls[0]
    next?.focus({ preventScroll: true })
  }, [id])
  return (
    <Resize className="m-resize--group">
      <Group key={id} current={current} lost={lost} className={className}>
        {children}
      </Group>
    </Resize>
  )
}

/** The rows of a table, or the items of a list, a picture holds: more than a window shows of one. */
export const PICTURE_ROWS = 40

/**
 * Whether a picture holds a thing: it is not past the first `PICTURE_ROWS`
 * of any long table or list it is in.
 */
const isPictured = (thing: Element, long: readonly Element[]): boolean =>
  long.every(
    (list) =>
      !list.contains(thing) ||
      [...list.children]
        .slice(0, PICTURE_ROWS)
        .some((row) => row.contains(thing)),
  )

/**
 * A copy of an element without the rows of a table, or the items of a list,
 * past `PICTURE_ROWS`, which are never copied. A table's columns are as wide
 * as the whole table made them.
 */
function copyOf(element: Element, long: readonly Element[]): Element {
  if (!long.some((list) => element.contains(list)))
    return element.cloneNode(true) as Element
  const copy = element.cloneNode(false) as Element
  const children = [...element.childNodes]
  for (const child of long.includes(element)
    ? [...element.children].slice(0, PICTURE_ROWS)
    : children)
    copy.append(
      child instanceof Element ? copyOf(child, long) : child.cloneNode(true),
    )
  if (element instanceof HTMLTableElement) {
    const heads = copy.querySelectorAll<HTMLElement>('th')
    const drawn = [...element.querySelectorAll('th')].filter((head) =>
      isPictured(head, long),
    )
    drawn.forEach((head, n) => {
      heads[n]!.style.boxSizing = 'border-box'
      heads[n]!.style.width = `${head.getBoundingClientRect().width}px`
    })
  }
  return copy
}

/**
 * A picture of an element as it is drawn, to fade out over what it becomes:
 * a copy with each select's choice (which a copy does not take), without the
 * ids and names that would make it answer for the original's fields. Of a
 * long table or list it holds the first rows or items alone, so its cost has
 * a bound.
 */
function pictureOf(element: Element): Element {
  const long = [...element.querySelectorAll('tbody, ol, ul')].filter(
    (list) => list.children.length > PICTURE_ROWS,
  )
  const picture = copyOf(element, long)
  const selects = [...element.querySelectorAll('select')].filter((select) =>
    isPictured(select, long),
  )
  picture.querySelectorAll('select').forEach((select, n) => {
    select.selectedIndex = selects[n]!.selectedIndex
  })
  for (const ghost of picture.querySelectorAll('[data-ghost]')) ghost.remove()
  for (const named of picture.querySelectorAll('[id], [name], [for]'))
    for (const name of ['id', 'name', 'for']) named.removeAttribute(name)
  picture.removeAttribute('data-redrawn')
  return picture
}

interface SteadyGroupProps {
  id: string
  className?: string
  children?: ReactNode
}

/**
 * A group of fields that changes as one, as a `KeyedGroup` does, but keeps
 * the elements that stay: when `id`, which names what the group shows,
 * changes, a picture of the old group fades out over the new one while the
 * height eases, and the group fades in. A field that is there before and
 * after is the same element, so focus, the caret and half-typed text stay in
 * it. A class, since only one sees its elements before a commit changes them.
 */
export class SteadyGroup extends Component<
  SteadyGroupProps,
  { id: string; redrawn: boolean }
> {
  static getDerivedStateFromProps(
    { id }: SteadyGroupProps,
    was: { id: string; redrawn: boolean },
  ): { id: string; redrawn: boolean } | null {
    return id === was.id ? null : { id, redrawn: !was.redrawn }
  }

  private readonly group = createRef<HTMLDivElement>()
  private readonly before: RefObject<Element | null> = { current: null }

  constructor(props: SteadyGroupProps) {
    super(props)
    this.state = { id: props.id, redrawn: false }
  }

  getSnapshotBeforeUpdate(was: SteadyGroupProps): null {
    if (was.id !== this.props.id && this.group.current != null)
      this.before.current = pictureOf(this.group.current)
    return null
  }

  componentDidUpdate(): void {
    // The `Resize` inside has taken it.
    this.before.current = null
  }

  render(): JSX.Element {
    const { className, children } = this.props
    return (
      <Resize className="m-resize--group m-resize--steady" before={this.before}>
        <div
          ref={this.group}
          className={cx(className, 'm-arrive')}
          // Each change turns it on or off, which starts the fade-in again.
          data-redrawn={this.state.redrawn ? '' : undefined}
        >
          {children}
        </div>
      </Resize>
    )
  }
}
