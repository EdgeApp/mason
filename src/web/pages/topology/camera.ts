// The camera's arithmetic: where the world stands in the window and how
// large, kept apart from what moves it.
import type { Box } from './layout.js'

/** The world is drawn at `x`, `y` in the window, `k` times its size. */
export interface Camera {
  x: number
  y: number
  k: number
}

/** How far out and in a viewer can zoom, and the closest that Fit comes. */
export const ZOOM = { min: 0.05, max: 2.5, fit: 1.15 }

export const clampZoom = (k: number): number =>
  Math.min(ZOOM.max, Math.max(ZOOM.min, k))

/** Moved by so many pixels. */
export const panned = (camera: Camera, dx: number, dy: number): Camera => ({
  x: camera.x + dx,
  y: camera.y + dy,
  k: camera.k,
})

/** Zoomed by a factor about a point of the window, which keeps the world's point under it. */
export function zoomed(
  camera: Camera,
  factor: number,
  x: number,
  y: number,
): Camera {
  const k = clampZoom(camera.k * factor)
  // At an end of the zoom it stays where it is, to the last digit.
  if (k === camera.k) return camera
  const by = k / camera.k
  return { x: x - (x - camera.x) * by, y: y - (y - camera.y) * by, k }
}

/** How large `bounds` can show in `room` with `margin` around it. */
const scaleFor = (bounds: Box, room: Box, margin: number): number =>
  Math.min(
    ZOOM.fit,
    (room.w - 2 * margin) / Math.max(1, bounds.w),
    (room.h - 2 * margin) / Math.max(1, bounds.h),
  )

/** Everything in view, in the middle of the room. */
export function fitted(bounds: Box, room: Box, margin: number): Camera {
  const k = clampZoom(scaleFor(bounds, room, margin))
  return {
    x: room.x + (room.w - bounds.w * k) / 2 - bounds.x * k,
    y: room.y + (room.h - bounds.h * k) / 2 - bounds.y * k,
    k,
  }
}

/** A box of the world, in the window's pixels. */
export const onScreen = (box: Box, camera: Camera): Box => ({
  x: camera.x + box.x * camera.k,
  y: camera.y + box.y * camera.k,
  w: box.w * camera.k,
  h: box.h * camera.k,
})

/** Whether a box of the world shows whole in the room. */
export function inView(box: Box, camera: Camera, room: Box): boolean {
  const { x, y, w, h } = onScreen(box, camera)
  return (
    x >= room.x &&
    y >= room.y &&
    x + w <= room.x + room.w &&
    y + h <= room.y + room.h
  )
}

/** How far one side must move to stand inside; the start wins when it does not fit. */
const inward = (
  start: number,
  size: number,
  from: number,
  room: number,
): number =>
  start < from || size > room
    ? from - start
    : start + size > from + room
      ? from + room - start - size
      : 0

/** The margin a thing has in so much room: less where it has less to spare, none where it does not fit. */
const spare = (size: number, room: number, margin: number): number =>
  Math.max(0, Math.min(margin, (room - size) / 2))

/** Less than this is no way to go. */
const SLIGHT = 0.01

/** The camera moved no further than brings a box of the world into the room; itself when it is there. */
export function revealing(
  box: Box,
  camera: Camera,
  room: Box,
  margin = 28,
): Camera {
  const { x, y, w, h } = onScreen(box, camera)
  const mx = spare(w, room.w, margin)
  const my = spare(h, room.h, margin)
  const dx = inward(x, w, room.x + mx, room.w - 2 * mx)
  const dy = inward(y, h, room.y + my, room.h - 2 * my)
  return Math.abs(dx) < SLIGHT && Math.abs(dy) < SLIGHT
    ? camera
    : panned(camera, dx, dy)
}

/** Part of the way from one camera to another. */
export const between = (from: Camera, to: Camera, share: number): Camera => ({
  x: from.x + (to.x - from.x) * share,
  y: from.y + (to.y - from.y) * share,
  k: from.k + (to.k - from.k) * share,
})

/** The direction that shows a map larger in a window: its bounds in each. */
export const roomier = (
  down: Box,
  across: Box,
  room: { w: number; h: number },
): 'down' | 'across' => {
  const window = { x: 0, y: 0, ...room }
  return scaleFor(across, window, 36) > scaleFor(down, window, 36)
    ? 'across'
    : 'down'
}
