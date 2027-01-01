// Where everything on the map goes: a tidy tree of the objects, their leaves
// gathered in titled trays, in either direction. Pure: objects, folds and a
// direction in; places, trays, lines and bounds out.
import { FIRST_LABELS, type Labels } from './filter.js'
import { childrenOf, isBig, MASTER, type MapObject } from './model.js'

/** Top to bottom, or left to right. */
export type Direction = 'down' | 'across'

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** The leaves of one kind under an object, gathered. */
export interface Tray {
  id: string
  parent: string
  title: string
  temporary: boolean
  leaves: string[]
}

/** A line from an object to one under it, or to a tray. */
export interface Line {
  id: string
  from: string
  to: string
  /** Drawn dashed: an end is offline, or the object hangs loose. */
  dashed: boolean
  /** The objects it leads to. */
  leads: string[]
}

/** The button that folds an object's branch. */
export interface Fold {
  id: string
  object: string
  /** How many objects are under it. */
  under: number
  folded: boolean
}

export interface Layout {
  direction: Direction
  /** The objects shown, in tree order. */
  objects: MapObject[]
  /** Each object's, tray's and fold button's box, by its id. */
  boxes: Map<string, Box>
  trays: Tray[]
  lines: Line[]
  folds: Map<string, Fold>
  bounds: Box
}

/** Over this many objects the trays change shape, to keep the map's. */
export const CROWDED = 30

const GAP_LEVELS = { down: 74, across: 92 }
const GAP_SIBLINGS = { down: 30, downCrowded: 16, across: 22 }
/** A leaf's cell in its tray, the space inside the tray and its title's. */
const CELL = 112
const TRAY = { side: 8, title: 34, row: 10, foot: 2 }
/** The fold button's size, and how far it stands from its object. */
export const FOLD = { size: 24, down: 10, across: 14 }

/** The side of an object's picture. */
export const pictureSize = (object: Pick<MapObject, 'kind'>): number =>
  object.kind === 'master'
    ? 72
    : object.kind === 'node' ||
        object.kind === 'host' ||
        object.kind === 'account'
      ? 56
      : isBig(object.kind)
        ? 50
        : 42

/** The height of a line under an object's name. */
export const LINE = 16

/** The lines that may stand under an object's name, in order: each its text, or none. */
export const linesUnder = (
  { state, detail, cpu, address }: MapObject,
  labels: Labels,
): ReadonlyArray<{ key: keyof Labels; text: string | undefined }> => [
  { key: 'state', text: labels.state ? state?.word : undefined },
  { key: 'detail', text: labels.detail ? detail : undefined },
  { key: 'cpu', text: labels.cpu ? cpu : undefined },
  { key: 'address', text: labels.address ? address : undefined },
]

/** How much height they take. */
export const linesHeight = (object: MapObject, labels: Labels): number =>
  LINE * linesUnder(object, labels).filter(({ text }) => text != null).length

/** How much room an object takes: its picture, its name and the lines under it. */
export function sizeOf(
  object: MapObject,
  labels: Labels,
): { w: number; h: number } {
  const big = isBig(object.kind)
  return {
    w: object.kind === 'master' ? 170 : big ? 150 : 104,
    h:
      pictureSize(object) +
      7 +
      (big ? 19 : 17) +
      linesHeight(object, labels) +
      4,
  }
}

const plural = (count: number, word: string): string =>
  `${count} ${word}${count === 1 ? '' : 's'}`

/** A tray's title: how many it holds, and of what. */
export function trayTitle(leaves: readonly MapObject[]): string {
  const count = leaves.length
  switch (leaves[0]!.kind) {
    case 'machine':
      return plural(count, 'machine')
    case 'vm':
      return plural(count, 'VM')
    case 'browser':
      return `${plural(count, 'browser')} in use`
    default:
      return plural(count, 'device')
  }
}

/** A branch while it is measured: how far it spreads across the levels, and where on that its own middle is. */
interface Branch {
  id: string
  size: { w: number; h: number }
  object?: MapObject
  tray?: Tray & { columns: number; row: number; objects: MapObject[] }
  dashed: boolean
  branches: Branch[]
  span: number
  anchor: number
  /** Where it starts in its parent's span. */
  start: number
}

/** Where a line meets the side of a tray, going across. */
const trayAnchor = (height: number): number => Math.min(height / 2, 60)

/**
 * Lays the objects out. A folded object keeps its button and hides what is
 * under it; everything keeps the order it came in.
 */
export function layOut(
  objects: readonly MapObject[],
  folded: ReadonlySet<string>,
  direction: Direction,
  labels: Labels = FIRST_LABELS,
): Layout {
  const across = direction === 'across'
  const crowded = objects.length > CROWDED
  const columns = across ? (crowded ? 7 : 4) : crowded ? 1 : 2
  const between = across
    ? GAP_SIBLINGS.across
    : crowded
      ? GAP_SIBLINGS.downCrowded
      : GAP_SIBLINGS.down
  const children = childrenOf(objects)
  const out: Layout = {
    direction,
    objects: [],
    boxes: new Map(),
    trays: [],
    lines: [],
    folds: new Map(),
    bounds: { x: 0, y: 0, w: 0, h: 0 },
  }
  const { boxes } = out
  const byId = new Map(objects.map((object) => [object.id, object]))
  const offline = (id: string): boolean =>
    byId.get(id)?.state?.group === 'offline'

  const under = new Map<string, number>()
  const countUnder = (id: string): number => {
    let count = 0
    for (const child of children.get(id) ?? [])
      count += 1 + countUnder(child.id)
    under.set(id, count)
    return count
  }

  const trayOf = (parent: string, key: string, leaves: MapObject[]): Branch => {
    const sizes = leaves.map((leaf) => sizeOf(leaf, labels))
    const wide = Math.min(leaves.length, columns)
    const row = Math.max(...sizes.map(({ h }) => h)) + TRAY.row
    const size = {
      w: wide * CELL + 2 * TRAY.side,
      h: TRAY.title + Math.ceil(leaves.length / wide) * row + TRAY.foot,
    }
    const id = `tray:${parent}:${key}`
    return {
      id,
      size,
      tray: {
        id,
        parent,
        title: trayTitle(leaves),
        temporary: leaves[0]!.temporary,
        leaves: leaves.map((leaf) => leaf.id),
        columns: wide,
        row,
        objects: leaves,
      },
      dashed: leaves[0]!.loose || offline(parent),
      branches: [],
      span: across ? size.h : size.w,
      anchor: across ? trayAnchor(size.h) : size.w / 2,
      start: 0,
    }
  }

  const measure = (object: MapObject): Branch => {
    const size = sizeOf(object, labels)
    const branches: Branch[] = []
    if (!folded.has(object.id)) {
      const trays = new Map<string, MapObject[]>()
      const rest: MapObject[] = []
      for (const child of children.get(object.id) ?? []) {
        // A leaf with something of its own under it stands as a branch.
        if (isBig(child.kind) || children.has(child.id)) {
          rest.push(child)
          continue
        }
        const key = `${child.kind}${child.temporary ? ':temporary' : ''}${child.loose ? ':loose' : ''}`
        const gathered = trays.get(key)
        if (gathered == null) trays.set(key, [child])
        else gathered.push(child)
      }
      for (const [key, leaves] of trays)
        branches.push(trayOf(object.id, key, leaves))
      for (const child of rest) branches.push(measure(child))
    }
    const own = across ? size.h : size.w
    const middle = across ? pictureSize(object) / 2 : size.w / 2
    let spread = 0
    for (const branch of branches) {
      branch.start = spread
      spread += branch.span + between
    }
    spread = Math.max(0, spread - between)
    const first = branches[0]
    const last = branches.at(-1)
    // Its middle is halfway between its first branch's and its last's.
    const centre =
      first == null || last == null
        ? middle
        : (first.start + first.anchor + last.start + last.anchor) / 2
    const before = Math.min(0, centre - middle)
    for (const branch of branches) branch.start -= before
    return {
      id: object.id,
      size,
      object,
      dashed:
        object.loose ||
        offline(object.id) ||
        (object.parent != null && offline(object.parent)),
      branches,
      span: Math.max(spread, centre - middle + own) - before,
      anchor: centre - before,
      start: 0,
    }
  }

  const place = (
    branch: Branch,
    level: number,
    start: number,
    parent: string | undefined,
  ): void => {
    const { size, tray, object } = branch
    const middle = start + branch.anchor
    if (tray != null) {
      const x = across ? level : start
      const y = across ? start : level
      boxes.set(tray.id, { x, y, ...size })
      const { columns: wide, row, objects: leaves, ...shown } = tray
      out.trays.push(shown)
      leaves.forEach((leaf, at) => {
        const box = sizeOf(leaf, labels)
        boxes.set(leaf.id, {
          x: x + TRAY.side + (at % wide) * CELL + (CELL - box.w) / 2,
          y: y + TRAY.title + Math.floor(at / wide) * row,
          ...box,
        })
        out.objects.push(leaf)
      })
    } else if (object != null) {
      const box = {
        x: across ? level : middle - size.w / 2,
        y: across ? middle - pictureSize(object) / 2 : level,
        ...size,
      }
      boxes.set(object.id, box)
      out.objects.push(object)
      const count = under.get(object.id) ?? 0
      if (count > 0) {
        const id = `fold:${object.id}`
        out.folds.set(object.id, {
          id,
          object: object.id,
          under: count,
          folded: folded.has(object.id),
        })
        boxes.set(id, foldBox(box, object, direction))
      }
    }
    if (parent != null)
      out.lines.push({
        id: `line:${branch.id}`,
        from: parent,
        to: branch.id,
        dashed: branch.dashed,
        leads: tray?.leaves ?? [branch.id],
      })
    const next = level + (across ? size.w : size.h) + GAP_LEVELS[direction]
    for (const child of branch.branches)
      place(child, next, start + child.start, branch.id)
  }

  const root = byId.get(MASTER)
  if (root == null) return out
  countUnder(MASTER)
  place(measure(root), 0, 0, undefined)
  out.bounds = boundsOf(boxes.values())
  return out
}

/** Where an object's fold button stands: under it, or at its picture's right. */
const foldBox = (box: Box, object: MapObject, direction: Direction): Box => ({
  x:
    direction === 'across'
      ? box.x + box.w + FOLD.across
      : box.x + box.w / 2 - FOLD.size / 2,
  y:
    direction === 'across'
      ? box.y + pictureSize(object) / 2 - FOLD.size / 2
      : box.y + box.h + FOLD.down,
  w: FOLD.size,
  h: FOLD.size,
})

/** The smallest box around them all. */
export function boundsOf(boxes: Iterable<Box>): Box {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const { x, y, w, h } of boxes) {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + w)
    bottom = Math.max(bottom, y + h)
  }
  return right < left
    ? { x: 0, y: 0, w: 0, h: 0 }
    : { x: left, y: top, w: right - left, h: bottom - top }
}

/** The corner of a line, at most. */
const RADIUS = 9
const at = (value: number): number => Math.round(value * 10) / 10

/**
 * A line's path from an object to what is under it, turning halfway into
 * the gap before that: an elbow, with round corners.
 */
export function linePath(
  from: Box,
  fromPicture: number,
  to: Box,
  /** The picture's side of the object it leads to; none for a tray. */
  toPicture: number | undefined,
  direction: Direction,
): string {
  if (direction === 'across') {
    const sx = from.x + from.w / 2 + fromPicture / 2 + 4
    const sy = from.y + fromPicture / 2
    const ex = toPicture == null ? to.x : to.x + to.w / 2 - toPicture / 2 - 5
    const ey = to.y + (toPicture == null ? trayAnchor(to.h) : toPicture / 2)
    if (Math.abs(sy - ey) < 1) return `M${at(sx)} ${at(sy)}H${at(ex)}`
    const turn = to.x - 34
    const r = Math.min(RADIUS, Math.abs(ey - sy) / 2)
    const s = Math.sign(ey - sy) * r
    return `M${at(sx)} ${at(sy)}H${at(turn - r)}Q${at(turn)} ${at(sy)} ${at(turn)} ${at(sy + s)}V${at(ey - s)}Q${at(turn)} ${at(ey)} ${at(turn + r)} ${at(ey)}H${at(ex)}`
  }
  const sx = from.x + from.w / 2
  const sy = from.y + from.h + 2
  const ex = to.x + to.w / 2
  const ey = to.y - (toPicture == null ? 0 : 4)
  if (Math.abs(sx - ex) < 1) return `M${at(sx)} ${at(sy)}V${at(ey)}`
  const turn = to.y - 26
  const r = Math.min(RADIUS, Math.abs(ex - sx) / 2)
  const s = Math.sign(ex - sx) * r
  return `M${at(sx)} ${at(sy)}V${at(turn - r)}Q${at(sx)} ${at(turn)} ${at(sx + s)} ${at(turn)}H${at(ex - s)}Q${at(ex)} ${at(turn)} ${at(ex)} ${at(turn + r)}V${at(ey)}`
}
