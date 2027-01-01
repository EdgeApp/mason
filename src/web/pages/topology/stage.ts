// The map on the page: it holds the element of every object, tray, line and
// fold button, and writes where each stands, and the camera, from one
// `requestAnimationFrame` step while anything moves. React draws what the
// elements hold and never where they are, so a hand on the map draws
// nothing again.
import {
  fitted,
  inView,
  onScreen,
  panned,
  revealing,
  ZOOM,
  zoomed,
  type Camera,
} from './camera.js'
import {
  linePath,
  pictureSize,
  type Box,
  type Layout,
  type Line,
} from './layout.js'
import type { MapObject } from './model.js'
import { ease, Glide, MOVE_MS, Movement } from './move.js'

/** Under these zooms the small names go, then the small pictures. */
export const FAR = 0.6
export const FARTHER = 0.33
/** The dots behind the map: this far apart at a zoom of one. */
const DOTS = 24
/** A large name keeps this many pixels in the window, far out. */
const NAME_PX = 11.5
const NAME_SIZE = 15
/** Its line's height, and what of the gap over it the name may take. */
const NAME_LINE = 19
const NAME_GAP = 5
/** How wide a large name may grow, in the map's own pixels, and a letter's share of its size. */
const NAME_ROOM = 172
const LETTER = 0.58
/** The space kept around the map when all of it shows. */
const MARGIN = { wide: 30, narrow: 16 }
/** The floating buttons' share of a window with room for them. */
const TOOLS = 48
/** Under the banners this much height is enough for the map, whatever they take. */
const USABLE = 240
/** So much of a strip is enough for an object too tall for it: the small pictures, 42 px at a zoom of one, are drawn down to that height. */
const STRIP = 42 * FARTHER
/** A pane has slid in or out by then, and the banners beside it have their new place. */
const PANE_MS = 600
/** What one frame counts of that at most: a page that stands still draws the slide's end late. */
const FRAME_MS = 50

/** What covers the map's edges, which Fit and focus keep clear of. */
export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}
const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 }
const sameInsets = (a: Insets, b: Insets): boolean =>
  a.top === b.top &&
  a.right === b.right &&
  a.bottom === b.bottom &&
  a.left === b.left

const sameCamera = (a: Camera, b: Camera): boolean =>
  a.x === b.x && a.y === b.y && a.k === b.k

/** Whether any of a box lies in the room. */
const meets = (box: Box, room: Box): boolean =>
  box.x <= room.x + room.w &&
  box.y <= room.y + room.h &&
  box.x + box.w >= room.x &&
  box.y + box.h >= room.y

/** Whether the viewer asked for less motion. */
const calm = (): boolean =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** At which end of the zoom the camera stands. */
export type Limit = 'in' | 'out' | undefined

export class Stage {
  private readonly movement = new Movement()
  private readonly glide = new Glide({ x: 0, y: 0, k: 1 })
  private readonly elements = new Map<string, HTMLElement | SVGPathElement>()
  /** The large names' wrappers, by object. */
  private readonly names = new Map<string, HTMLElement>()
  private layout: Layout | undefined
  private objects = new Map<string, MapObject>()
  /** Each tray's object, those leaving too. */
  private readonly trays = new Map<string, string>()
  /** The lines as drawn, those of what is leaving too. */
  private lines = new Map<string, Line>()
  /** The lines that come to or leave an object which stays, since when. */
  private readonly fades = new Map<string, { at: number; leaves: boolean }>()
  /** Which way the lines run: a turned map's change halfway. */
  private turning: { at: number; from: Layout['direction'] } | undefined
  private frame: number | undefined
  /** How wide the letters of all pools' names may be, so that they grow alike. */
  private poolLetters = 1
  /** How large each name that has grown is drawn. */
  private readonly drawnNames = new Map<string, number>()
  /** How far each large name may grow, and its way there when its room changes. */
  private readonly rooms = new Map<
    string,
    { from: number; to: number; at: number }
  >()
  /** When the last of those is there. */
  private roomsUntil = 0
  /** When what moves from the next frame on began, objects and camera alike. */
  private moment: number | undefined
  /** The map as it was, while it fades out: what jumps meanwhile needs no other picture. */
  private picture: HTMLElement | undefined
  private canvas: HTMLElement | undefined
  private world: HTMLElement | undefined
  private dots: HTMLElement | undefined
  private insets = NO_INSETS
  private limit: Limit
  /** Everything was in view and nobody has moved the map since. */
  private whole = true
  /** What covered the edges when it was last fitted. */
  private fittedIn = NO_INSETS
  /** The viewer has moved the map, by hand or by a button, a key or a choice. */
  private touched = false
  /** The viewer has panned or zoomed since it was last fitted. */
  private theirs = false
  /** The object chosen last, until its details close or the viewer moves the map. */
  private chosen: string | undefined
  /** For so long yet, as the page draws, the banners move with a pane the map was fitted beside. */
  private besideFor = 0
  /** When the last frame was drawn. */
  private stepped = 0

  /** How far the banners reach down over the map now, which Fit and a revealed object keep clear of. */
  bannersReach: () => number = () => 0
  /** What the banners alone take at the top, and at each side the buttons in the row under them. */
  besideButtons: () => Omit<Insets, 'bottom'> = () => NO_INSETS
  /** How much of the lower left corner the floating buttons take now. */
  toolsCorner: () => { w: number; h: number } = () => ({ w: 0, h: 0 })
  /** Hears which things have left, whose elements may go. */
  onGone: (ids: string[]) => void = () => undefined
  /** Hears when the zoom reaches one of its ends, and leaves it. */
  onLimit: (limit: Limit) => void = () => undefined

  /** Puts the map in the page; the answer takes it out. */
  mount(parts: {
    canvas: HTMLElement
    world: HTMLElement
    dots: HTMLElement
  }): () => void {
    this.canvas = parts.canvas
    this.world = parts.world
    this.dots = parts.dots
    return () => {
      if (this.frame != null) cancelAnimationFrame(this.frame)
      this.frame = undefined
    }
  }

  /** Holds an object's, a tray's, a line's or a fold button's element while it is drawn. */
  hold(id: string, element: HTMLElement | SVGPathElement): () => void {
    this.elements.set(id, element)
    if (this.movement.places.has(id)) this.write(id)
    return () => {
      if (this.elements.get(id) === element) this.elements.delete(id)
    }
  }

  holdName(id: string, element: HTMLElement): () => void {
    this.names.set(id, element)
    return () => {
      if (this.names.get(id) !== element) return
      this.names.delete(id)
      this.drawnNames.delete(id)
      this.rooms.delete(id)
    }
  }

  get camera(): Camera {
    return this.glide.camera
  }

  /**
   * Draws a layout: everything travels there from where it is. With `hold`
   * the camera goes along with that object, which stays where it is in the
   * window.
   */
  show(
    layout: Layout,
    { instant = false, hold }: { instant?: boolean; hold?: string } = {},
  ): void {
    const now = this.starting()
    const before = this.layout
    this.layout = layout
    this.objects = new Map([
      ...this.objects,
      ...layout.objects.map((object) => [object.id, object] as const),
    ])
    const drawnLines = this.lines
    this.lines = new Map([
      ...drawnLines,
      ...layout.lines.map((line) => [line.id, line] as const),
    ])
    for (const { id, parent } of layout.trays) this.trays.set(id, parent)
    const pools = layout.objects.filter(
      ({ kind }) => kind === 'vmPool' || kind === 'browserPool',
    )
    // The last to leave go as they are.
    if (pools.length > 0)
      this.poolLetters = Math.max(...pools.map(({ name }) => name.length))
    const turned = before != null && before.direction !== layout.direction
    // Turned, everything crosses the map: for less motion it is there at once.
    const atOnce = instant || (turned && calm())
    if (turned && atOnce) this.crossFade()
    const leaving = [...this.movement.places.keys()].filter(
      (id) => !layout.boxes.has(id),
    )
    if (turned && !atOnce) this.turning = { at: now, from: before.direction }
    this.fadeLines(drawnLines, layout, now)
    const held = hold == null ? undefined : this.movement.places.get(hold)
    const next = hold == null ? undefined : layout.boxes.get(hold)
    this.movement.aim(
      {
        boxes: layout.boxes,
        homeOf: this.homeOf,
        instant: atOnce,
        together: hold != null,
      },
      now,
    )
    if (held != null && next != null) {
      const { camera } = this.glide
      this.touched = true
      this.whole = false
      this.glide.to(
        panned(
          camera,
          (held.x - next.x) * camera.k,
          (held.y - next.y) * camera.k,
        ),
        now,
      )
    } else if (
      !instant &&
      this.whole &&
      before != null &&
      before.direction === layout.direction &&
      !inView(layout.bounds, this.glide.end, this.room())
    )
      this.refit()
    if (atOnce) {
      this.endFades(Infinity)
      this.writeAll()
      if (leaving.length > 0) this.forget(leaving)
    }
    this.run()
  }

  /**
   * A line fades with the objects it joins. One whose object stays, as a
   * machine does that moves into a tray or out of it, fades by itself.
   */
  private fadeLines(
    drawn: ReadonlyMap<string, Line>,
    layout: Layout,
    now: number,
  ): void {
    const kept = new Set(layout.lines.map(({ id }) => id))
    for (const [id, { to }] of this.lines) {
      const leaves = !kept.has(id)
      if (leaves && !layout.boxes.has(to)) continue
      const fade = this.fades.get(id)
      const comes = !drawn.has(id) && this.movement.places.has(to)
      if (fade == null ? !leaves && !comes : fade.leaves === leaves) continue
      // One that turns back goes on from how far it was.
      const since = fade == null ? MOVE_MS : Math.min(MOVE_MS, now - fade.at)
      this.fades.set(id, { at: now - MOVE_MS + since, leaves })
    }
  }

  /** Lets go of the fades that are done by then, and of the lines that left. */
  private endFades(now: number): void {
    const left: string[] = []
    for (const [id, { at, leaves }] of this.fades) {
      if (now - at < MOVE_MS) continue
      this.fades.delete(id)
      if (leaves && this.lines.delete(id)) left.push(id)
    }
    if (left.length > 0) this.onGone(left)
  }

  /** How much of a line shows at `now`, of what its objects let show. */
  private fadeOf(id: string, now: number): number {
    const fade = this.fades.get(id)
    if (fade == null) return 1
    const share = Math.min(1, (now - fade.at) / MOVE_MS)
    return fade.leaves ? 1 - share : share
  }

  /** What a thing comes from and leaves into: a leaf's tray counts as its parent. */
  private readonly homeOf = (id: string): string | undefined => {
    const tray = this.trays.get(id)
    if (tray != null) return tray
    if (id.startsWith('fold:')) return id.slice('fold:'.length)
    return this.objects.get(id)?.parent
  }

  /** The window's part of the map that nothing covers. */
  private room(): Box {
    const { top, right, bottom, left } = this.insets
    const w = this.canvas?.clientWidth ?? 0
    const h = this.canvas?.clientHeight ?? 0
    return {
      x: left,
      y: top,
      w: Math.max(1, w - left - right),
      h: Math.max(1, h - top - bottom),
    }
  }

  /** What is left of a box under the banners. */
  private under(room: Box): Box {
    const banners = Math.max(0, this.bannersReach() - room.y)
    return { ...room, y: room.y + banners, h: room.h - banners }
  }

  /**
   * Where an object of that size has room: under the banners and the buttons
   * below them, else under the banners and between those buttons. One too
   * tall for either has the taller of them, whose top it stands at, unless
   * that is too low to show its picture: then wherever the map has.
   */
  private roomFor({ w, h }: Box): Box {
    const all = this.room()
    const { top, left, right } = this.besideButtons()
    const x = Math.max(all.x, left)
    const y = Math.max(all.y, top)
    const between = {
      x,
      y,
      w: Math.min(all.x + all.w, (this.canvas?.clientWidth ?? 0) - right) - x,
      h: all.y + all.h - y,
    }
    const under = this.under(all)
    return (
      [under, between].find((room) => w <= room.w && h <= room.h) ??
      [between, under].find((room) => w <= room.w && room.h >= STRIP) ??
      this.clear(all)
    )
  }

  /** What the banners leave of a box for the map. */
  private clear(room: Box): Box {
    const under = this.under(room)
    // All of it where they would leave no room, as on a phone on its side.
    return under.h > room.h / 2 || under.h >= USABLE ? under : room
  }

  /**
   * What covers the map's edges now. A pane that closes, or gives way to the
   * other, leaves the map whole beside what is open, unless the viewer has
   * panned or zoomed since it was last fitted. With `keep` that object stays
   * in view, and nothing else moves for a pane that opens.
   */
  cover(insets: Insets, keep?: string): void {
    if (keep == null) this.chosen = undefined
    const was = this.insets
    if (sameInsets(insets, was)) return
    this.insets = insets
    const closed =
      (was.left > 0 && insets.left === 0) ||
      (was.right > 0 && insets.right === 0)
    const fits =
      keep == null ? !this.whole || !sameInsets(insets, this.fittedIn) : closed
    if (fits && !this.theirs) {
      this.refit()
      this.besideFor = PANE_MS
      this.run()
    } else if (keep != null) this.reveal(keep)
  }

  /**
   * The banners over the map came, went or changed height: until the viewer
   * has moved the map it makes room for them. From then on they move nothing,
   * but for those that go along with a pane, and those that would cover the
   * object whose details are open.
   */
  bannersMoved(): void {
    if (!this.touched || (!this.theirs && this.besideFor > 0)) this.refit()
    else if (this.chosen != null) this.reveal(this.chosen, { hidden: true })
  }

  /** The window changed size: a map that showed whole shows whole at once. */
  resized(): void {
    if (this.whole && this.layout != null) this.refit({ instant: true })
    else this.run()
  }

  /** Everything in view, as the viewer asks for it; `instant` for the first drawing, which nobody did. */
  fit({ instant = false }: { instant?: boolean } = {}): void {
    if (!instant) this.touched = true
    this.chosen = undefined
    this.refit({ instant })
  }

  /**
   * Other objects are drawn, as the viewer filters them: everything in view
   * again. With `whole` only where everything was.
   */
  refill({ whole = false }: { whole?: boolean } = {}): void {
    if (!whole || this.whole) this.refit()
  }

  private refit({ instant = false }: { instant?: boolean } = {}): void {
    if (this.layout == null) return
    const room = this.room()
    const wide = room.w > 480
    if (wide) {
      room.x += TOOLS
      room.w -= TOOLS
    }
    const { bounds } = this.layout
    const clear = this.clear(room)
    const margin = wide ? MARGIN.wide : MARGIN.narrow
    let camera = fitted(bounds, clear, margin)
    // A narrow window gives them their share only where something would lie under them.
    if (!wide && this.underTools(camera, room))
      camera = fitted(
        bounds,
        { ...clear, x: clear.x + TOOLS, w: clear.w - TOOLS },
        margin,
      )
    // One that is there, or on its way, is left alone.
    if (instant || !sameCamera(camera, this.glide.end))
      this.go(camera, { instant })
    this.whole = true
    this.theirs = false
    this.fittedIn = this.insets
  }

  /** Whether anything would lie under the floating buttons. */
  private underTools(camera: Camera, room: Box): boolean {
    const { w, h } = this.toolsCorner()
    return [...(this.layout?.boxes.values() ?? [])].some((one) => {
      const box = onScreen(one, camera)
      return box.x < room.x + w && box.y + box.h > room.y + room.h - h
    })
  }

  /** The viewer moves the map, which is theirs from now on. */
  private moved(): void {
    this.touched = true
    this.theirs = true
    this.chosen = undefined
  }

  /** Moves by so many pixels, under a hand or in a step. */
  pan(dx: number, dy: number, { eased = false } = {}): void {
    this.moved()
    if (eased) {
      this.whole = false
      this.glide.to(panned(this.glide.end, dx, dy), this.starting())
      this.run()
    } else this.put(panned(this.camera, dx, dy))
  }

  /** Zooms about a point of the window, or the middle of what shows. */
  zoom(
    factor: number,
    {
      at,
      eased = false,
    }: { at?: { x: number; y: number }; eased?: boolean } = {},
  ): void {
    this.moved()
    const room = this.room()
    const corner = this.canvas?.getBoundingClientRect()
    const x = at == null ? room.x + room.w / 2 : at.x - (corner?.left ?? 0)
    const y = at == null ? room.y + room.h / 2 : at.y - (corner?.top ?? 0)
    if (eased) this.go(zoomed(this.glide.end, factor, x, y))
    else this.put(zoomed(this.camera, factor, x, y))
  }

  /** The viewer chose an object: it comes into view, and the map is theirs. */
  choose(id: string): void {
    this.touched = true
    this.chosen = id
    this.reveal(id)
  }

  /** Brings an object into view, moving no further than that; with `hidden` only one that is not whole in view. */
  reveal(id: string, { hidden = false }: { hidden?: boolean } = {}): void {
    const box = this.layout?.boxes.get(id)
    if (box == null) return
    const { end } = this.glide
    const room = this.roomFor(onScreen(box, end))
    // Fitted beside what is open, the map is as it should be.
    if (
      (hidden || (this.whole && sameInsets(this.insets, this.fittedIn))) &&
      inView(box, end, room)
    )
      return
    const camera = revealing(box, end, room)
    if (camera === end) return
    this.touched = true
    this.go(camera)
  }

  /** A hand is on the map: the camera stays where it is. */
  stop(): void {
    this.glide.stop()
  }

  private put(camera: Camera): void {
    this.whole = false
    this.glide.set(camera)
    this.run()
  }

  /** The map as it was drawn last fades out where it stands, over what is drawn next, which fades in. */
  private crossFade(): void {
    const { world } = this
    if (this.picture != null || typeof world?.animate !== 'function') return
    // What has only just come has no place yet, or is not put there.
    for (const [id, element] of this.elements) {
      if (this.movement.places.has(id)) this.write(id)
      else if (!this.lines.has(id)) element.style.opacity = '0'
    }
    const was = world.cloneNode() as HTMLElement
    this.picture = was
    const drawn: Element[] = [world]
    const copies: HTMLElement[] = [was]
    const away = this.outside()
    for (const part of world.children) {
      if (away.has(part)) continue
      const copy = part.cloneNode(true) as HTMLElement
      was.append(copy)
      drawn.push(part, ...part.querySelectorAll('*'))
      copies.push(copy, ...copy.querySelectorAll<HTMLElement>('*'))
    }
    was.classList.add('m-topology__was')
    was.setAttribute('aria-hidden', 'true')
    was.inert = true
    // What is fading stays as far as it is: a copy would start over, or be done.
    const at = new Map(drawn.map((element, n) => [element, copies[n]!]))
    for (const animation of world.getAnimations({ subtree: true })) {
      const { target, pseudoElement } = animation.effect as KeyframeEffect
      const copy = target == null ? undefined : at.get(target)
      if (copy == null || pseudoElement != null) continue
      const property =
        (animation as Partial<CSSTransition>).transitionProperty ?? 'opacity'
      copy.style.setProperty(
        property,
        getComputedStyle(target!).getPropertyValue(property),
      )
    }
    const shown = getComputedStyle(world).opacity
    world.after(was)
    const time = { duration: 200, easing: 'ease-out' }
    const fading = was.animate([{ opacity: shown }, { opacity: 0 }], time)
    fading.onfinish = fading.oncancel = (): void => {
      was.remove()
      this.picture = undefined
    }
    world.animate([{ opacity: 0 }, { opacity: 1 }], time)
  }

  /** The elements of what stands outside the window, clear of its edge by the most a name reaches past its object. */
  private outside(): Set<Element> {
    const room = {
      x: -NAME_ROOM,
      y: -NAME_ROOM,
      w: (this.canvas?.clientWidth ?? 0) + 2 * NAME_ROOM,
      h: (this.canvas?.clientHeight ?? 0) + 2 * NAME_ROOM,
    }
    const away = new Set<Element>()
    for (const [id, place] of this.movement.places) {
      const element = this.elements.get(id)
      if (element != null && !meets(onScreen(place, this.glide.camera), room))
        away.add(element)
    }
    return away
  }

  /** Eases the camera there; for a viewer who wants less motion it is there at once, in a cross-fade. */
  private go(camera: Camera, { instant = false } = {}): void {
    this.whole = false
    // It stands there, as at an end of the zoom, or is on its way.
    if (!instant && sameCamera(camera, this.glide.end)) return
    if (instant) this.glide.set(camera)
    else if (calm()) {
      this.crossFade()
      this.glide.set(camera)
    } else this.glide.to(camera, this.starting())
    if (instant) this.writeCamera()
    else this.run()
  }

  /** Draws the next frame, and those after it until nothing moves. */
  private run(): void {
    this.frame ??= requestAnimationFrame(this.step)
  }

  /**
   * When a move called for now begins: one moment for all of a frame's, or
   * the camera would trail the objects it follows and the map start backwards.
   */
  private starting(): number {
    return (this.moment ??= performance.now())
  }

  private readonly step = (): void => {
    this.frame = undefined
    this.moment = undefined
    const now = performance.now()
    this.besideFor -= Math.min(FRAME_MS, this.besideFor, now - this.stepped)
    this.stepped = now
    const { moved, gone } = this.movement.step(now)
    this.glide.step(now)
    for (const id of moved) this.write(id)
    if (moved.length > 0 || this.fades.size > 0) this.writeLines(now)
    this.writeCamera()
    if (gone.length > 0) this.forget(gone)
    this.endFades(now)
    if (
      this.movement.moving ||
      this.glide.moving ||
      this.turning != null ||
      this.fades.size > 0 ||
      this.besideFor > 0 ||
      now < this.roomsUntil
    )
      this.run()
  }

  /** What has left takes its line along. */
  private forget(gone: string[]): void {
    const lines: string[] = []
    for (const id of gone) {
      this.objects.delete(id)
      this.trays.delete(id)
      const line = `line:${id}`
      this.fades.delete(line)
      if (this.lines.delete(line)) lines.push(line)
    }
    this.onGone([...gone, ...lines])
  }

  private writeAll(): void {
    for (const id of this.movement.places.keys()) this.write(id)
    this.writeLines(performance.now())
    this.writeCamera()
  }

  /** Where one thing stands. */
  private write(id: string): void {
    const place = this.movement.places.get(id)
    const element = this.elements.get(id)
    if (place == null || element == null) return
    const { style } = element
    const scale = place.scale * (id.startsWith('fold:') ? this.foldScale : 1)
    style.transform = `translate(${place.x}px, ${place.y}px)${scale === 1 ? '' : ` scale(${scale})`}`
    style.opacity = String(place.opacity)
    // A tray is the one thing whose size travels: it holds a line of text.
    if (id.startsWith('tray:')) {
      style.width = `${place.w}px`
      style.height = `${place.h}px`
    }
  }

  private writeLines(now: number): void {
    const { places } = this.movement
    let direction = this.layout?.direction ?? 'down'
    let shown = 1
    if (this.turning != null) {
      // They fade out running the old way and in running the new.
      const share = (now - this.turning.at) / MOVE_MS
      if (share >= 1) this.turning = undefined
      else {
        if (share < 0.5) direction = this.turning.from
        shown = Math.abs(1 - 2 * share)
      }
    }
    for (const [id, line] of this.lines) {
      const element = this.elements.get(id)
      const from = places.get(line.from)
      const to = places.get(line.to)
      const parent = this.objects.get(line.from)
      if (element == null || from == null || to == null || parent == null)
        continue
      const object = this.objects.get(line.to)
      element.setAttribute(
        'd',
        linePath(
          from,
          pictureSize(parent),
          to,
          object == null ? undefined : pictureSize(object),
          direction,
        ),
      )
      element.style.opacity = String(
        shown * this.fadeOf(id, now) * Math.min(from.opacity, to.opacity),
      )
    }
  }

  /** A fold button keeps a size a finger can find, a little way out. */
  private get foldScale(): number {
    return Math.min(1.6, Math.max(1, 0.55 / this.camera.k))
  }
  private drawnFoldScale = 1

  private writeCamera(): void {
    const { canvas, world, dots } = this
    if (canvas == null || world == null || dots == null) return
    const { camera } = this.glide
    const { x, y, k } = camera
    world.style.transform = `translate(${x}px, ${y}px) scale(${k})`
    // The dots keep between 17 and 34 pixels apart, twice or half as many at a time.
    const scale = k * 2 ** Math.round(-Math.log2(k))
    const every = DOTS * scale
    const into = (value: number): number =>
      (((value % every) + every) % every) - every
    dots.style.transform = `translate(${into(x)}px, ${into(y)}px) scale(${scale})`
    world.toggleAttribute('data-far', k < FAR)
    world.toggleAttribute('data-farther', k < FARTHER)
    this.writeNames(camera)
    if (this.foldScale !== this.drawnFoldScale) {
      this.drawnFoldScale = this.foldScale
      for (const { id } of this.layout?.folds.values() ?? []) this.write(id)
    }
    const limit = k >= ZOOM.max ? 'in' : k <= ZOOM.min ? 'out' : undefined
    if (limit !== this.limit) {
      this.limit = limit
      this.onLimit(limit)
    }
  }

  /** How far a large name may grow now: another room is eased to, as the map moves. */
  private roomOf(id: string, most: number): number {
    const now = performance.now()
    const way = this.rooms.get(id)
    if (way == null) {
      this.rooms.set(id, { from: most, to: most, at: -Infinity })
      return most
    }
    const drawn =
      way.from + (way.to - way.from) * ease((now - way.at) / MOVE_MS)
    if (way.to === most) return drawn
    this.rooms.set(id, { from: drawn, to: most, at: now })
    this.roomsUntil = now + MOVE_MS
    return drawn
  }

  /** Large names keep a readable size far out: those in view, each as far as its own room goes. */
  private writeNames(camera: Camera): void {
    const wanted = NAME_PX / (NAME_SIZE * camera.k)
    const w = this.canvas?.clientWidth ?? 0
    const h = this.canvas?.clientHeight ?? 0
    for (const [id, element] of this.names) {
      if (wanted <= 1 && !this.drawnNames.has(id)) continue
      const object = this.objects.get(id)
      const place = this.movement.places.get(id)
      if (object == null || place == null) continue
      const box = onScreen(place, camera)
      if (!meets(box, { x: 0, y: 0, w, h })) continue
      const pool = object.kind === 'vmPool' || object.kind === 'browserPool'
      const letters = Math.max(7, pool ? this.poolLetters : object.name.length)
      const most = NAME_ROOM / (LETTER * NAME_SIZE * letters)
      const scale = Math.max(1, Math.min(wanted, this.roomOf(id, most)))
      if (scale === (this.drawnNames.get(id) ?? 1)) continue
      // It grows into the gap over it first, clear of the line below.
      const up = Math.min(NAME_GAP, NAME_LINE * (scale - 1))
      element.style.transform =
        scale === 1 ? '' : `translateY(${-up}px) scale(${scale})`
      if (scale === 1) this.drawnNames.delete(id)
      else this.drawnNames.set(id, scale)
    }
  }
}
