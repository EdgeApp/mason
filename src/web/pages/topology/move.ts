// How the map moves. `Movement` carries every object, tray, line end and
// fold button from where it is to where it goes, and `Glide` the camera, so
// both can share one clock and one frame: what is held still in the window
// while the map changes is still on every frame of it. A CSS transition
// cannot move an SVG path along with its ends, which is why this is timed
// here. Nothing in it touches the page: the clock comes in, places go out.
import { between, type Camera } from './camera.js'
import type { Box } from './layout.js'

/** How long a move takes, and how soon what leaves is gone. */
export const MOVE_MS = 340
export const LEAVE_MS = 200

/** Fast at first and eased to a stop, never past the end. */
export const ease = (share: number): number =>
  1 - (1 - Math.min(1, Math.max(0, share))) ** 3

/** How small what comes and goes is at its parent's place. */
const SMALL = 0.4

/** Where something is drawn, how large, and how much it shows. */
export interface Place extends Box {
  scale: number
  opacity: number
}

const FIELDS = ['x', 'y', 'w', 'h', 'scale', 'opacity'] as const

/** `box` drawn small and unseen in the middle of `home`. */
const within = (box: Box, home: Box): Place => ({
  x: home.x + (home.w - box.w) / 2,
  y: home.y + (home.h - box.h) / 2,
  w: box.w,
  h: box.h,
  scale: SMALL,
  opacity: 0,
})

const samePlace = (a: Place, b: Place): boolean =>
  FIELDS.every((field) => a[field] === b[field])

interface Move {
  from: Place
  to: Place
  start: number
  ms: number
  leaving: boolean
}

export interface Aim {
  /** Where everything shown goes, a parent before what is under it. */
  boxes: ReadonlyMap<string, Box>
  /** What something comes from and leaves into. */
  homeOf: (id: string) => string | undefined
  /** Put everything there at once: the first drawing, and a page at rest. */
  instant?: boolean
  /** Start every move over from now, so that all of them share this moment with the camera's. */
  together?: boolean
}

/** Every drawn thing's place, and its way to the next. */
export class Movement {
  readonly places = new Map<string, Place>()
  private readonly moves = new Map<string, Move>()

  get moving(): boolean {
    return this.moves.size > 0
  }

  /** Sends everything to its box; what has none leaves for its home. */
  aim(
    { boxes, homeOf, instant = false, together = false }: Aim,
    now: number,
  ): void {
    // What comes grows from where its home is now: read before anything is put.
    const homes = new Map<string, Box | undefined>()
    for (const id of boxes.keys())
      if (!this.places.has(id)) homes.set(id, this.nearest(id, homeOf))
    for (const [id, box] of boxes) {
      const to: Place = { ...box, scale: 1, opacity: 1 }
      if (instant) {
        this.moves.delete(id)
        this.places.set(id, to)
        continue
      }
      const at = this.places.get(id) ?? within(box, homes.get(id) ?? box)
      this.places.set(id, at)
      const under = this.moves.get(id)
      if (under != null && !together && samePlace(under.to, to)) continue
      if (under == null && samePlace(at, to)) continue
      this.moves.set(id, {
        // Its size changes at once with what it holds, unless it is a tray's.
        from: { ...at },
        to,
        start: now,
        ms: MOVE_MS,
        leaving: false,
      })
    }
    for (const [id, at] of this.places) {
      if (boxes.has(id)) continue
      if (instant) {
        this.moves.delete(id)
        this.places.delete(id)
        continue
      }
      if (this.moves.get(id)?.leaving === true) continue
      let home = homeOf(id)
      while (home != null && !boxes.has(home)) home = homeOf(home)
      const into = home == null ? undefined : boxes.get(home)
      this.moves.set(id, {
        from: { ...at },
        to: within(at, into ?? at),
        start: now,
        ms: LEAVE_MS,
        leaving: true,
      })
    }
  }

  /** The place of the closest home something has that is drawn. */
  private nearest(
    id: string,
    homeOf: (id: string) => string | undefined,
  ): Box | undefined {
    for (let home = homeOf(id); home != null; home = homeOf(home)) {
      const place = this.places.get(home)
      if (place != null) return place
    }
    return undefined
  }

  /** Moves everything to where it is at `now`; answers what moved, and what is gone. */
  step(now: number): { moved: string[]; gone: string[] } {
    const moved: string[] = []
    const gone: string[] = []
    for (const [id, { from, to, start, ms, leaving }] of this.moves) {
      moved.push(id)
      const share = (now - start) / ms
      if (share >= 1) {
        this.moves.delete(id)
        if (leaving) {
          this.places.delete(id)
          gone.push(id)
        } else this.places.set(id, { ...to })
        continue
      }
      const eased = ease(share)
      const place = { ...to }
      for (const field of FIELDS)
        place[field] = from[field] + (to[field] - from[field]) * eased
      this.places.set(id, place)
    }
    return { moved, gone }
  }
}

/** The camera, and its way to where it is going. */
export class Glide {
  private way: { from: Camera; to: Camera; start: number } | undefined

  constructor(public camera: Camera) {}

  get moving(): boolean {
    return this.way != null
  }

  /** Where it is going, or where it stands. */
  get end(): Camera {
    return this.way?.to ?? this.camera
  }

  /** Puts it there now, ending any glide. */
  set(camera: Camera): void {
    this.way = undefined
    this.camera = camera
  }

  /** Sends it there, from wherever it is. */
  to(camera: Camera, now: number): void {
    this.way = { from: this.camera, to: camera, start: now }
  }

  /** Stops it where it is. */
  stop(): void {
    this.way = undefined
  }

  /** Moves it to where it is at `now`. */
  step(now: number): void {
    if (this.way == null) return
    const { from, to, start } = this.way
    const share = (now - start) / MOVE_MS
    if (share >= 1) this.set(to)
    else this.camera = between(from, to, ease(share))
  }
}
