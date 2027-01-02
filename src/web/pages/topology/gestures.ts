// What a pointer, a wheel, a trackpad, two fingers and the keys ask of the
// map: to pan or to zoom about a point. It holds no camera and draws nothing.

/** What the wheel does: told from its steps, or always one of the two. */
export type Scrolling = 'auto' | 'pan' | 'zoom'

export type Gesture =
  | { kind: 'pan'; dx: number; dy: number }
  | { kind: 'zoom'; factor: number }

/** The fields of a wheel event the map reads. */
export type WheelInput = Pick<
  WheelEvent,
  'deltaX' | 'deltaY' | 'deltaMode' | 'ctrlKey' | 'metaKey' | 'shiftKey'
>

/** The pixels of a line and of a page, for a wheel that counts in those. */
const LINE = 30
const PAGE = 400

/** Whether a wheel event is a mouse wheel's: whole steps, straight down. */
const isMouseWheel = ({ deltaX, deltaY, deltaMode }: WheelInput): boolean =>
  deltaMode !== 0 ||
  (deltaX === 0 && Math.abs(deltaY) >= 100 && Number.isInteger(deltaY))

/** So soon after another, a wheel event is more of the same: a flick's events follow each other within a frame or two. */
const RUN_MS = 150

/** What the last wheel event was, and when. */
export interface Wheeled {
  mouse: boolean
  at: number
}

/**
 * What a wheel event is, after the one before it. A trackpad's flick starts
 * with small steps and grows some as large as a mouse wheel's, whose first
 * step is whole: an event that follows another keeps that one's kind.
 */
export const wheeled = (
  event: WheelInput,
  at: number,
  before: Wheeled | undefined,
): Wheeled => ({
  mouse:
    before != null && at - before.at < RUN_MS
      ? before.mouse
      : isMouseWheel(event),
  at,
})

/**
 * What a wheel event asks. A pinch on a trackpad comes as the wheel with
 * Control held, in small steps; two fingers pan; a mouse's wheel zooms, or
 * as the setting says.
 */
export function wheelGesture(
  event: WheelInput,
  scrolling: Scrolling,
  mouse = isMouseWheel(event),
): Gesture {
  const unit = event.deltaMode === 1 ? LINE : event.deltaMode === 2 ? PAGE : 1
  const dx = event.deltaX * unit
  const dy = event.deltaY * unit
  if (event.ctrlKey || event.metaKey)
    return {
      kind: 'zoom',
      factor: Math.exp(-Math.max(-40, Math.min(40, dy)) * 0.011),
    }
  if (scrolling === 'zoom' || (scrolling === 'auto' && mouse))
    return {
      kind: 'zoom',
      factor: Math.exp(-Math.sign(dy) * Math.min(0.2, Math.abs(dy) * 0.0016)),
    }
  // Shift turns a wheel that only goes down sideways.
  return event.shiftKey && dx === 0
    ? { kind: 'pan', dx: -dy, dy: 0 }
    : { kind: 'pan', dx: -dx, dy: -dy }
}

/** One press of a zoom button or key. */
export const ZOOM_STEP = 1.3
/** One press of an arrow key, in pixels. */
const KEY_PAN = 80

/** What a key asks of the map; none for a key it does not use. */
export function keyGesture(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>,
): Gesture | 'fit' | undefined {
  if (event.metaKey || event.ctrlKey || event.altKey) return undefined
  switch (event.key) {
    case 'ArrowLeft':
      return { kind: 'pan', dx: KEY_PAN, dy: 0 }
    case 'ArrowRight':
      return { kind: 'pan', dx: -KEY_PAN, dy: 0 }
    case 'ArrowUp':
      return { kind: 'pan', dx: 0, dy: KEY_PAN }
    case 'ArrowDown':
      return { kind: 'pan', dx: 0, dy: -KEY_PAN }
    case '+':
    case '=':
      return { kind: 'zoom', factor: ZOOM_STEP }
    case '-':
      return { kind: 'zoom', factor: 1 / ZOOM_STEP }
    case '0':
      return 'fit'
    default:
      return undefined
  }
}

/** How far a press may wander and still be a press. */
export const PRESS_PX = 4

interface Point {
  x: number
  y: number
}

/** What the pointers on the map did: a pan, with a zoom about a point when there are two. */
export interface Drag {
  dx: number
  dy: number
  factor: number
  /** The point zoomed about, in the window. */
  x: number
  y: number
}

/** The pointers on the map: one drags it; two pinch it and drag it at once. */
export class Pointers {
  private readonly points = new Map<number, Point>()
  private pressed: Point | undefined
  /** Whether this press has become a drag. */
  moved = false

  get size(): number {
    return this.points.size
  }

  down(id: number, x: number, y: number): void {
    this.points.set(id, { x, y })
    this.moved = this.points.size > 1
    if (this.points.size === 1) this.pressed = { x, y }
  }

  /** The pointer is now here; what that asks, if anything. */
  move(id: number, x: number, y: number): Drag | undefined {
    const point = this.points.get(id)
    if (point == null) return undefined
    if (this.points.size === 1) {
      const from = this.pressed ?? point
      if (!this.moved && Math.hypot(x - from.x, y - from.y) < PRESS_PX)
        return undefined
      this.moved = true
      this.points.set(id, { x, y })
      return { dx: x - point.x, dy: y - point.y, factor: 1, x, y }
    }
    this.points.set(id, { x, y })
    const other = [...this.points].find(([key]) => key !== id)![1]
    const before = Math.hypot(point.x - other.x, point.y - other.y)
    const after = Math.hypot(x - other.x, y - other.y)
    return {
      dx: (x - point.x) / 2,
      dy: (y - point.y) / 2,
      factor: before === 0 ? 1 : after / before,
      x: (x + other.x) / 2,
      y: (y + other.y) / 2,
    }
  }

  up(id: number): void {
    this.points.delete(id)
    // The finger that stays goes on dragging from where it is.
    this.pressed = undefined
  }
}

/** Safari's own pinch event: how large the fingers are now, against when they met. */
interface GestureEvent extends UIEvent {
  scale: number
  clientX: number
  clientY: number
}

export interface GestureTarget {
  pan: (dx: number, dy: number) => void
  /** Zooms about a point of the window. */
  zoom: (factor: number, x: number, y: number) => void
  /** A hand is on the map: whatever it was doing stops. */
  hold: () => void
  /** Zooms in a step about a point, easing there. */
  step: (x: number, y: number) => void
  scrolling: () => Scrolling
}

/**
 * Follows every pointer, wheel and pinch on `element` until the answered
 * `stop`; `dragged` says whether the press that is ending was a drag, for a
 * click to tell.
 */
export function followGestures(
  element: HTMLElement,
  target: GestureTarget,
): { stop: () => void; dragged: () => boolean } {
  const pointers = new Pointers()
  const listening = new window.AbortController()
  const { signal } = listening
  let pinch = 1
  let wheel: Wheeled | undefined
  const up = (event: PointerEvent): void => {
    pointers.up(event.pointerId)
    if (pointers.size === 0) delete element.dataset.dragging
  }
  element.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType === 'mouse') {
        if (event.button > 1) return
        // On a Mac it opens the context menu, which hears the release.
        if (event.ctrlKey) {
          pointers.moved = false
          return
        }
      }
      target.hold()
      pointers.down(event.pointerId, event.clientX, event.clientY)
    },
    { signal },
  )
  // The window's, so a drag goes on past the map's edge.
  window.addEventListener(
    'pointermove',
    (event) => {
      // No button down: the press ended unheard, as under a menu.
      if (event.buttons === 0) {
        up(event)
        return
      }
      const drag = pointers.move(event.pointerId, event.clientX, event.clientY)
      if (drag == null) return
      element.dataset.dragging = ''
      target.pan(drag.dx, drag.dy)
      if (drag.factor !== 1) target.zoom(drag.factor, drag.x, drag.y)
    },
    { signal },
  )
  window.addEventListener('pointerup', up, { signal })
  window.addEventListener('pointercancel', up, { signal })
  element.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault()
      wheel = wheeled(event, event.timeStamp, wheel)
      const gesture = wheelGesture(event, target.scrolling(), wheel.mouse)
      if (gesture.kind === 'pan') target.pan(gesture.dx, gesture.dy)
      else target.zoom(gesture.factor, event.clientX, event.clientY)
    },
    { signal, passive: false },
  )
  element.addEventListener(
    'gesturestart',
    (event) => {
      event.preventDefault()
      pinch = 1
    },
    { signal },
  )
  element.addEventListener(
    'gesturechange',
    (event) => {
      event.preventDefault()
      // On a touch screen the two pointers say it already.
      if (pointers.size > 0) return
      const { scale, clientX, clientY } = event as GestureEvent
      target.zoom(scale / pinch, clientX, clientY)
      pinch = scale
    },
    { signal },
  )
  element.addEventListener(
    'dblclick',
    (event) => {
      if ((event.target as Element).closest('button') != null) return
      target.step(event.clientX, event.clientY)
    },
    { signal },
  )
  element.addEventListener('dragstart', (event) => event.preventDefault(), {
    signal,
  })
  return {
    stop: () => listening.abort(),
    dragged: () => pointers.moved,
  }
}
