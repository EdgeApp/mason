// The map itself: one world that the camera moves, holding the lines, the
// trays and a button for every object in tree order, each with the button
// that folds its branch. The stage (stage.ts) places them all; what is drawn
// here is only what each one says.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import { Resize, useLeaving } from '../../ui/Grow.js'
import { glyph } from '../../ui/icons.js'
import { PlatformMark } from '../../ui/PlatformMark.js'
import { Swap } from './Fade.js'
import {
  followGestures,
  keyGesture,
  ZOOM_STEP,
  type Scrolling,
} from './gestures.js'
import type { Labels } from './filter.js'
import {
  layOut,
  LINE,
  linesHeight,
  linesUnder,
  pictureSize,
  sizeOf,
  type Direction,
  type Fold,
  type Layout,
  type Line,
  type Tray,
} from './layout.js'
import { isBig, objectLabel, sameObject, type MapObject } from './model.js'
import { Picture } from './pictures.js'
import type { Stage } from './stage.js'

/** The picture's share of its plate: less of a large one, which shows its edge. */
const pictureShare = (object: MapObject): number =>
  object.kind === 'master' ? 0.82 : isBig(object.kind) ? 0.62 : 0.76

/** Gives the stage this element for as long as it is drawn. */
function useHeld<T extends HTMLElement | SVGPathElement>(
  stage: Stage,
  id: string,
): RefObject<T | null> {
  const element = useRef<T>(null)
  useLayoutEffect(() => stage.hold(id, element.current!), [stage, id])
  return element
}

/** A value, or the last there was once it has gone. */
function useLast<T>(value: T | undefined): T | undefined {
  const last = useRef(value)
  if (value != null) last.current = value
  return last.current
}

interface ObjectProps {
  stage: Stage
  object: MapObject
  /** How many objects are under it. */
  under: number
  selected: boolean
  faint: boolean
  labels: Labels
  leaving: boolean
}

/** What is said under an object's name; a line goes to its new place as another comes or goes over it. */
function Lines({
  object,
  labels,
}: {
  object: MapObject
  labels: Labels
}): JSX.Element {
  let over = 0
  return (
    <span
      className="m-topology__said"
      style={{ height: linesHeight(object, labels) }}
    >
      {linesUnder(object, labels).map(({ key, text }) => {
        const top = over
        if (text != null) over += LINE
        return (
          <Swap
            key={key}
            className="m-topology__line"
            value={text}
            style={{ transform: `translateY(${top}px)` }}
          />
        )
      })}
    </span>
  )
}

/** One object: its picture with its state's badge, its name and what is said under it. */
const ObjectButton = memo(
  function ObjectButton({
    stage,
    object,
    under,
    selected,
    faint,
    labels,
    leaving,
  }: ObjectProps): JSX.Element {
    const { id, kind, name, state } = object
    const big = isBig(kind)
    const element = useHeld<HTMLButtonElement>(stage, id)
    const label = useRef<HTMLSpanElement>(null)
    useLayoutEffect(
      () => (big ? stage.holdName(id, label.current!) : undefined),
      [stage, id, big],
    )
    const size = pictureSize(object)
    // A mark or a badge that goes fades out as it last was.
    const mark = useLast(object.mark)
    const badge = useLast(state)
    return (
      <button
        ref={element}
        type="button"
        className="m-topology__object"
        style={{ width: sizeOf(object, labels).w }}
        data-object={id}
        data-kind={kind}
        data-big={big ? '' : undefined}
        data-temporary={object.temporary ? '' : undefined}
        data-state={state?.group}
        data-faint={faint ? '' : undefined}
        aria-label={objectLabel(object, under)}
        aria-pressed={selected}
        title={name}
        inert={leaving}
      >
        <span
          className="m-topology__plate"
          style={{ width: size, height: size }}
        >
          <Swap
            className="m-topology__drawn"
            value={object.picture}
            draw={(name) => (
              <Picture
                name={name}
                size={Math.round(size * pictureShare(object))}
              />
            )}
          />
          {mark != null && (
            <span
              className="m-topology__system"
              data-off={object.mark == null ? '' : undefined}
            >
              <Swap
                value={mark}
                draw={(name) => <PlatformMark name={name} />}
              />
            </span>
          )}
          {badge != null && (
            <span
              className="m-topology__badge m-icon"
              data-off={state == null ? '' : undefined}
              style={{ color: `var(--m-${badge.tone}-solid)` }}
            >
              <Swap value={glyph(badge.icon)} />
            </span>
          )}
        </span>
        <span ref={label} className="m-topology__name">
          <Swap value={name} />
        </span>
        <Lines object={object} labels={labels} />
      </button>
    )
  },
  (a, b) =>
    a.stage === b.stage &&
    a.under === b.under &&
    a.selected === b.selected &&
    a.faint === b.faint &&
    a.labels === b.labels &&
    a.leaving === b.leaving &&
    sameObject(a.object, b.object),
)

/** Folds an object's branch, and says how many it hid. */
const FoldButton = memo(function FoldButton({
  stage,
  id,
  object,
  name,
  under,
  folded,
  faint,
  leaving,
}: Fold & {
  stage: Stage
  name: string
  faint: boolean
  leaving: boolean
}): JSX.Element {
  const element = useHeld<HTMLButtonElement>(stage, id)
  return (
    <button
      ref={element}
      type="button"
      className="m-topology__fold"
      data-fold={object}
      data-faint={faint ? '' : undefined}
      aria-expanded={!folded}
      aria-label={
        folded
          ? `Show the ${under} under ${name}`
          : `Hide what is under ${name}`
      }
      inert={leaving}
    >
      <span className="m-badge">
        <Resize axis="width">
          <span key={folded ? under : 'bar'} className="m-arrive">
            {folded ? `+${under}` : <i className="m-topology__bar" />}
          </span>
        </Resize>
      </span>
    </button>
  )
})

/** The box around an object's leaves of one kind, titled with their count. */
const TrayBox = memo(function TrayBox({
  stage,
  id,
  title,
  temporary,
  faint,
}: Pick<Tray, 'id' | 'title' | 'temporary'> & {
  stage: Stage
  faint: boolean
}): JSX.Element {
  const element = useHeld<HTMLDivElement>(stage, id)
  return (
    <div
      ref={element}
      className="m-topology__tray"
      data-tray={id}
      data-temporary={temporary ? '' : undefined}
      data-faint={faint ? '' : undefined}
      aria-hidden="true"
    >
      <Swap className="m-topology__title" value={title} />
    </div>
  )
})

const LinePath = memo(function LinePath({
  stage,
  id,
  dashed,
  lit,
  faint,
}: Pick<Line, 'id' | 'dashed'> & {
  stage: Stage
  lit: boolean
  faint: boolean
}): JSX.Element {
  const element = useHeld<SVGPathElement>(stage, id)
  return (
    <path
      ref={element}
      data-line={id}
      data-dashed={dashed ? '' : undefined}
      data-lit={lit ? '' : undefined}
      data-faint={faint ? '' : undefined}
    />
  )
})

/** An object, or the button beside it: together they are the map in tree order. */
type Entry =
  | { key: string; object: MapObject; under: number; fold?: undefined }
  | { key: string; fold: Fold; name: string; object?: undefined }

const entriesOf = (layout: Layout): Entry[] =>
  layout.objects.flatMap((object): Entry[] => {
    const fold = layout.folds.get(object.id)
    const entry = { key: object.id, object, under: fold?.under ?? 0 }
    return fold == null
      ? [entry]
      : [entry, { key: fold.id, fold, name: object.name }]
  })

/** An object and everything it is under. */
export function pathTo(
  id: string | undefined,
  objects: readonly MapObject[],
): Set<string> {
  const byId = new Map(objects.map((object) => [object.id, object]))
  const path = new Set<string>()
  for (
    let object = id == null ? undefined : byId.get(id);
    object != null;
    object = object.parent == null ? undefined : byId.get(object.parent)
  )
    path.add(object.id)
  return path
}

/** The button of an object in the map, or in what holds it. */
export const elementOf = (
  within: HTMLElement | null,
  id: string,
): HTMLElement | null =>
  within?.querySelector<HTMLElement>(`[data-object="${CSS.escape(id)}"]`) ??
  null

export interface CanvasProps {
  stage: Stage
  objects: readonly MapObject[]
  direction: Direction
  labels: Labels
  /** The objects drawn faint. */
  faint: ReadonlySet<string>
  /** What the viewer asked to see: another brings all it draws into view. */
  view: object
  /** Whether filters are on. */
  filtered: boolean
  folded: ReadonlySet<string>
  onFold: (id: string) => void
  selected: string | undefined
  onSelect: (id: string | undefined) => void
  scrolling: Scrolling
}

export const Canvas = memo(function Canvas({
  stage,
  objects,
  direction,
  labels,
  faint,
  view,
  filtered,
  folded,
  onFold,
  selected,
  onSelect,
  scrolling,
}: CanvasProps): JSX.Element {
  const canvas = useRef<HTMLDivElement>(null)
  const world = useRef<HTMLDivElement>(null)
  const dots = useRef<HTMLDivElement>(null)
  const keysId = useId()
  const layout = useMemo(
    () => layOut(objects, folded, direction, labels),
    [objects, folded, direction, labels],
  )
  const entries = useMemo(() => entriesOf(layout), [layout])
  const lit = useMemo(() => pathTo(selected, objects), [selected, objects])
  const lines = useLeaving(layout.lines, (line) => line.id)
  const trays = useLeaving(layout.trays, (tray) => tray.id)
  const drawn = useLeaving(entries, (entry) => entry.key)
  const shown = useMemo(
    () => new Set(entries.map((entry) => entry.key)),
    [entries],
  )
  // What has left the map leaves the page once the stage has taken it there.
  const closers = useRef(new Map<string | number, () => void>())
  useLayoutEffect(() => {
    closers.current = new Map(
      [...lines, ...trays, ...drawn].map(({ key, onClosed }) => [
        key,
        onClosed,
      ]),
    )
  }, [lines, trays, drawn])
  // What leaves with the focus hands it on: a fold button to its object, and
  // what goes altogether to the map.
  useLayoutEffect(() => {
    const held = document.activeElement
    if (!world.current?.contains(held) || held?.closest('[inert]') == null)
      return
    const folds = held.closest<HTMLElement>('[data-fold]')?.dataset.fold
    const heir =
      folds != null && objects.some(({ id }) => id === folds)
        ? elementOf(canvas.current, folds)
        : canvas.current
    heir?.focus({ preventScroll: true })
  }, [objects, entries])
  useLayoutEffect(() => {
    stage.onGone = (ids): void => {
      for (const id of ids) closers.current.get(id)?.()
    }
    return stage.mount({
      canvas: canvas.current!,
      world: world.current!,
      dots: dots.current!,
    })
  }, [stage])

  /** The object whose branch was just folded or opened: it stays where it is in the window. */
  const pressed = useRef<string | undefined>(undefined)
  const before = useRef<Layout | undefined>(undefined)
  useLayoutEffect(() => {
    const first = before.current == null
    const turned = !first && before.current?.direction !== layout.direction
    before.current = layout
    const hold = pressed.current
    pressed.current = undefined
    stage.show(layout, {
      instant: first,
      ...(hold == null ? {} : { hold }),
    })
    if (first) stage.fit({ instant: true })
    else if (turned) stage.fit()
  }, [stage, layout])

  // After the layout is shown: filters bring all they leave into view, and
  // another view without any keeps a map that showed whole so.
  const was = useRef({ view, filtered })
  useLayoutEffect(() => {
    const before = was.current
    was.current = { view, filtered }
    if (before.view !== view)
      stage.refill({ whole: !filtered && !before.filtered })
  }, [stage, view, filtered])

  const wheel = useRef(scrolling)
  wheel.current = scrolling
  const dragged = useRef<() => boolean>(() => false)
  useEffect(() => {
    const element = canvas.current!
    const gestures = followGestures(element, {
      pan: (dx, dy) => stage.pan(dx, dy),
      zoom: (factor, x, y) => stage.zoom(factor, { at: { x, y } }),
      hold: () => stage.stop(),
      step: (x, y) => stage.zoom(1.6, { at: { x, y }, eased: true }),
      scrolling: () => wheel.current,
    })
    dragged.current = gestures.dragged
    const sized =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => stage.resized())
        : undefined
    sized?.observe(element)
    return (): void => {
      gestures.stop()
      sized?.disconnect()
    }
  }, [stage])
  useEffect(() => {
    if (selected != null) stage.choose(selected)
  }, [stage, selected])

  /** Lets the selected object go, and gives it the focus. */
  const letGo = useCallback(() => {
    onSelect(undefined)
    if (selected != null)
      elementOf(canvas.current, selected)?.focus({ preventScroll: true })
  }, [onSelect, selected])
  const onClick = useCallback(
    (event: MouseEvent): void => {
      // The click that ends a drag is no press; one from a key always is.
      if (event.detail !== 0 && dragged.current()) return
      const target = event.target as Element
      const fold = target.closest<HTMLElement>('[data-fold]')?.dataset.fold
      if (fold != null) {
        pressed.current = fold
        onFold(fold)
        return
      }
      const { object } =
        target.closest<HTMLElement>('[data-object]')?.dataset ?? {}
      if (object == null) letGo()
      else onSelect(object)
    },
    [onFold, onSelect, letGo],
  )
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && selected != null) {
      event.preventDefault()
      letGo()
      return
    }
    const gesture = keyGesture(event)
    if (gesture == null) return
    event.preventDefault()
    if (gesture === 'fit') stage.fit()
    else if (gesture.kind === 'pan')
      stage.pan(gesture.dx, gesture.dy, { eased: true })
    else stage.zoom(gesture.factor, { eased: true })
  }

  return (
    <div
      ref={canvas}
      className="m-topology__canvas"
      role="group"
      aria-label="Topology map"
      aria-describedby={keysId}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const { object } = event.target.dataset
        if (object != null && event.target.matches(':focus-visible'))
          stage.reveal(object)
      }}
      // The browser scrolls a focused object into view; the camera does that here.
      onScroll={(event) => event.currentTarget.scrollTo?.(0, 0)}
    >
      <p id={keysId} className="m-vh">
        Arrow keys move the map, + and − zoom it, and 0 shows all of it.
      </p>
      <div ref={dots} className="m-topology__dots" />
      <div ref={world} className="m-topology__world">
        <svg className="m-topology__lines" aria-hidden="true">
          {lines.map(({ key, item }) => (
            <LinePath
              key={key}
              stage={stage}
              id={item.id}
              dashed={item.dashed}
              lit={item.leads.some((id) => lit.has(id))}
              faint={item.leads.every((id) => faint.has(id))}
            />
          ))}
        </svg>
        {trays.map(({ key, item }) => (
          <TrayBox
            key={key}
            stage={stage}
            id={item.id}
            title={item.title}
            temporary={item.temporary}
            faint={item.leaves.every((id) => faint.has(id))}
          />
        ))}
        {drawn.map(({ key, item }) =>
          item.object != null ? (
            <ObjectButton
              key={key}
              stage={stage}
              object={item.object}
              under={item.under}
              selected={selected === item.object.id}
              faint={faint.has(item.object.id)}
              labels={labels}
              leaving={!shown.has(item.key)}
            />
          ) : (
            <FoldButton
              key={key}
              stage={stage}
              {...item.fold}
              name={item.name}
              faint={faint.has(item.fold.object)}
              leaving={!shown.has(item.key)}
            />
          ),
        )}
      </div>
    </div>
  )
})

/** One press of a zoom button. */
export const zoomIn = (stage: Stage): void =>
  stage.zoom(ZOOM_STEP, { eased: true })
export const zoomOut = (stage: Stage): void =>
  stage.zoom(1 / ZOOM_STEP, { eased: true })
