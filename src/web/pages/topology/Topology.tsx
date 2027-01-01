// Topology, on the master for managers and administrators: the whole
// cluster as a map, live. The page fills the window; the map's buttons, the
// banners, the filters, one object's details and what stands for an empty or
// failed read lie over it.
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type Ref,
} from 'react'
import { asNodeInfo, NODE_PATH } from '../../../shared/api/node.js'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { useResource } from '../../hooks/useResource.js'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { Banner, type BannerItem } from '../../ui/Banner.js'
import { Button } from '../../ui/Button.js'
import { Chip } from '../../ui/Chip.js'
import { cx } from '../../ui/cx.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { FilterButton } from '../../ui/FilterButton.js'
import { Resize } from '../../ui/Grow.js'
import { Skeleton } from '../../ui/Skeleton.js'
import { PairNodeSheet } from '../admin/nodes/nodeCards.js'
import { CardError } from '../admin/nodes/parts.js'
import { roomier } from './camera.js'
import { Canvas, elementOf, pathTo, zoomIn, zoomOut } from './Canvas.js'
import { Details } from './Details.js'
import { Fade } from './Fade.js'
import {
  activeCount,
  familyOf,
  filterObjects,
  NO_FILTER,
  type Offer,
} from './filter.js'
import { Filters, FIRST_LOOK, type Look } from './Filters.js'
import { drawnFolds, NO_FOLDS, pressFold, unfold } from './folds.js'
import type { Scrolling } from './gestures.js'
import { layOut, type Direction } from './layout.js'
import { mapObjects, sameObject, type MapObject } from './model.js'
import { Stage, type Limit } from './stage.js'
import { useTopology } from './useTopology.js'

/** Where the viewer's direction is kept. */
export const DIRECTION_KEY = 'mason-topology-direction'

/** The viewer's own choice, when they have made one. */
function keptDirection(): Direction | undefined {
  try {
    const kept = localStorage.getItem(DIRECTION_KEY)
    return kept === 'down' || kept === 'across' ? kept : undefined
  } catch {
    // Storage is closed to the page: the choice lasts as long as it does.
    return undefined
  }
}

function keepDirection(direction: Direction): void {
  try {
    localStorage.setItem(DIRECTION_KEY, direction)
  } catch {
    // As above.
  }
}

/** The window has room for the map between the filters and the details. */
const ROOMY = '(min-width: 1000px)'
const matches = (query: string): boolean => window.matchMedia(query).matches

/** What lies over the map's top edge: the banners, and what stands under them unless it is leaving. */
const REACHING = '.m-banners, .m-topology__reaches:not([inert])'

/** The objects, each as it was while it draws the same, and all of them while none changed. */
function useSteady(objects: readonly MapObject[]): readonly MapObject[] {
  const last = useRef(objects)
  const steady = useMemo(() => {
    const was = new Map(last.current.map((object) => [object.id, object]))
    const next = objects.map((object) => {
      const old = was.get(object.id)
      return old != null && sameObject(old, object) ? old : object
    })
    return next.length === last.current.length &&
      next.every((object, n) => object === last.current[n])
      ? last.current
      : next
  }, [objects])
  useEffect(() => {
    last.current = steady
  }, [steady])
  return steady
}

/** The map's floating buttons. */
const Tools = memo(function Tools({
  stage,
  direction,
  onTurn,
}: {
  stage: Stage
  direction: Direction
  onTurn: () => void
}): JSX.Element {
  const [limit, setLimit] = useState<Limit>()
  useLayoutEffect(() => {
    stage.onLimit = setLimit
  }, [stage])
  return (
    <div className="m-topology__tools" role="group" aria-label="Map view">
      <Button
        variant="plain"
        iconOnly
        icon="add"
        label="Zoom in"
        // Not `disabled`, which would drop the focus of whoever pressed it.
        aria-disabled={limit === 'in' || undefined}
        onClick={() => zoomIn(stage)}
      />
      <Button
        variant="plain"
        iconOnly
        icon="remove"
        label="Zoom out"
        aria-disabled={limit === 'out' || undefined}
        onClick={() => zoomOut(stage)}
      />
      <Button
        variant="plain"
        iconOnly
        icon="fit_screen"
        label="Fit the whole map"
        onClick={() => stage.fit()}
      />
      <Button
        variant="plain"
        iconOnly
        icon="rotate_90_degrees_ccw"
        label={
          direction === 'down'
            ? 'Turn the map left to right'
            : 'Turn the map top to bottom'
        }
        data-across={direction === 'across' ? '' : undefined}
        onClick={onTurn}
      />
    </div>
  )
})

/** The map's shape while its first read is under way: a master and a row under it. */
function MapLoading(): JSX.Element {
  return (
    <div
      className="m-topology__loading"
      role="status"
      aria-label="Loading the topology"
    >
      <Skeleton width="4.5rem" height="4.5rem" />
      <div className="m-topology__row">
        {Array.from({ length: 4 }, (_, n) => (
          <div key={n} className="m-topology__shape">
            <Skeleton width="3.5rem" height="3.5rem" />
            <Skeleton width="5.5rem" height="0.875rem" />
          </div>
        ))}
      </div>
    </div>
  )
}

/** A warning over the map, with a way to read again. */
const warning = (
  key: string,
  title: string,
  retry: () => void,
): BannerItem => ({
  key,
  tone: 'warning',
  node: (
    <Banner
      tone="warning"
      announce
      title={title}
      actions={
        <Button variant="secondary" size="sm" icon="refresh" onClick={retry}>
          Retry
        </Button>
      }
    />
  ),
})

/** Pairs a node from an empty map, whose empty state may go while this is filled in. */
function PairFirst({
  open,
  onClose,
  onClosed,
  onPaired,
}: {
  open: boolean
  onClose: () => void
  /** It no longer holds the focus, which is back on what opened it, if that is there. */
  onClosed: () => void
  onPaired: () => void
}): JSX.Element {
  const node = useResource(NODE_PATH, asNodeInfo)
  const was = useRef(open)
  useLayoutEffect(() => {
    if (was.current && !open) onClosed()
    was.current = open
  }, [open, onClosed])
  return (
    <PairNodeSheet
      open={open}
      release={node.data?.release}
      onClose={onClose}
      onPaired={onPaired}
    />
  )
}

/** How many objects the filters let through, and the way back to all of them. */
function MatchNote({
  matched,
  total,
  onClear,
  surface,
}: {
  matched: number
  total: number
  onClear: () => void
  surface: Ref<HTMLDivElement>
}): JSX.Element {
  const text = `${matched} of ${total}`
  return (
    <div ref={surface} className="m-topology__note">
      <Chip kind="accent" role="status">
        <Resize axis="width">
          <span key={text} className="m-arrive">
            {text}
          </span>
        </Resize>
      </Chip>
      <Button variant="plain" size="sm" onClick={onClear}>
        Clear
      </Button>
    </div>
  )
}

/** `/topology`, the master only. */
export function TopologyPage(): JSX.Element {
  const { session } = useShell()
  const [picked, setPicked] = useState<string | undefined>()
  const read = useTopology(picked)
  const { topology, devices, budget, names, ready } = read
  const objects = useSteady(
    useMemo(
      () =>
        topology == null
          ? []
          : mapObjects({ topology, devices, budget, names: names.known }),
      [topology, devices, budget, names.known],
    ),
  )
  const room = useRef<HTMLDivElement>(null)
  const [look, setLook] = useState(FIRST_LOOK)
  const change = useCallback(
    (next: Partial<Look>) => setLook((was) => ({ ...was, ...next })),
    [],
  )
  const focusMap = useCallback(
    () =>
      room.current
        ?.querySelector<HTMLElement>('.m-topology__canvas')
        ?.focus({ preventScroll: true }),
    [],
  )
  /** From the note and the empty state, which go: the focus is on the map then. */
  const clear = useCallback(() => {
    change({ filter: NO_FILTER })
    focusMap()
  }, [change, focusMap])
  // The form shows a letter at once. The map and all that is said of it
  // follow together, and a letter typed meanwhile starts that over.
  const { filter, temporary, faint, spotlight, labels } = useDeferredValue(look)
  const offer = useRef<Offer | undefined>(undefined)
  const filtered = useMemo(
    () => filterObjects(objects, { filter, temporary, faint }, offer.current),
    [objects, filter, temporary, faint],
  )
  useEffect(() => {
    offer.current = filtered.offer
  }, [filtered])
  const shown = useSteady(filtered.objects)
  const active = activeCount(filter)
  const view = useMemo(
    () => ({ filter, temporary, faint, labels }),
    [filter, temporary, faint, labels],
  )
  const [stage] = useState(() => new Stage())
  const filters = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    stage.bannersReach = (): number => {
      const map = room.current
      if (map == null) return 0
      const { top } = map.getBoundingClientRect()
      return Math.max(
        0,
        ...[...(map.parentElement?.querySelectorAll(REACHING) ?? [])].map(
          (one) => one.getBoundingClientRect().bottom - top,
        ),
      )
    }
    stage.besideButtons = (): ReturnType<Stage['besideButtons']> => {
      const map = room.current?.getBoundingClientRect()
      if (map == null) return { top: 0, left: 0, right: 0 }
      const at = (css: string): DOMRect | undefined =>
        room.current?.parentElement?.querySelector(css)?.getBoundingClientRect()
      // To the last one's own edge, not that of the space under it.
      const banners = [
        ...(room.current?.parentElement?.querySelectorAll(
          '.m-banner, .m-banners__more',
        ) ?? []),
      ].map((one) => one.getBoundingClientRect().bottom)
      const button = at('.m-topology__opens:not([inert])')
      const note = at('.m-topology__noted:not([inert]) .m-topology__note')
      return {
        top:
          Math.min(
            at('.m-banners')?.bottom ?? map.top,
            Math.max(map.top, ...banners),
          ) - map.top,
        left: button == null ? 0 : button.right - map.left,
        right: note == null ? 0 : map.right - note.left,
      }
    }
    stage.toolsCorner = (): { w: number; h: number } => {
      const map = room.current
      const tools = map?.querySelector<HTMLElement>('.m-topology__tools')
      // They are as far from the map's lower edge as from its left one.
      return tools == null || map?.hasAttribute('data-tight')
        ? { w: 0, h: 0 }
        : {
            w: tools.offsetLeft + tools.offsetWidth,
            h: tools.offsetLeft + tools.offsetHeight,
          }
    }
    // They come with the page, and after it, and go.
    const over = room.current?.parentElement?.querySelector('.m-fill__over')
    if (over == null || typeof ResizeObserver !== 'function') return undefined
    const watch = new ResizeObserver(() => stage.bannersMoved())
    watch.observe(over)
    return (): void => watch.disconnect()
  }, [stage])
  const [direction, setDirection] = useState(keptDirection)
  // The first opening draws the map whichever way shows it larger.
  useLayoutEffect(() => {
    if (!ready || direction != null || room.current == null) return
    const { clientWidth, clientHeight: h } = room.current
    const w = clientWidth - (filters.current?.offsetWidth ?? 0)
    const none = new Set<string>()
    setDirection(
      roomier(
        layOut(objects, none, 'down').bounds,
        layOut(objects, none, 'across').bounds,
        { w, h },
      ),
    )
  }, [ready, direction, objects])
  const turnTo = useCallback((next: Direction) => {
    keepDirection(next)
    setDirection(next)
  }, [])
  const turn = useCallback(
    () => turnTo(direction === 'across' ? 'down' : 'across'),
    [direction, turnTo],
  )
  const [scrolling, setScrolling] = useState<Scrolling>('auto')

  const [folds, setFolds] = useState(NO_FOLDS)
  const opening = useMemo(
    () => ({ filter, over: filtered.over }),
    [filter, filtered.over],
  )
  const folded = useMemo(() => drawnFolds(folds, opening), [folds, opening])
  const openingNow = useRef(opening)
  useLayoutEffect(() => {
    openingNow.current = opening
  }, [opening])
  const fold = useCallback(
    (id: string) => setFolds((was) => pressFold(was, id, openingNow.current)),
    [],
  )
  /** The latest to be picked, which has the focus back; one that has gone leaves it to the map. */
  const chosen = useRef<string | undefined>(undefined)
  const current = useRef(objects)
  current.current = objects
  const narrow = useMedia(NARROW)
  const roomy = useMedia(ROOMY)
  const opened = picked != null
  const [filtering, setFiltering] = useState(!narrow && roomy)
  // A window that narrows past the room for both keeps the details, and one
  // that becomes narrow keeps no pane, which would be a sheet nobody opened.
  const [tier, setTier] = useState({ narrow, roomy })
  if (tier.narrow !== narrow || tier.roomy !== roomy) {
    setTier({ narrow, roomy })
    if ((narrow && !tier.narrow) || (!roomy && opened)) setFiltering(false)
  }
  /** Opens an object's details, and whatever is folded over it; or closes them. */
  const select = useCallback((id: string | undefined) => {
    setPicked(id)
    if (id == null) return
    if (!matches(ROOMY)) setFiltering(false)
    chosen.current = id
    const over = pathTo(id, current.current)
    over.delete(id)
    setFolds((was) => unfold(was, over))
  }, [])
  const close = useCallback(() => select(undefined), [select])
  const openFilters = useCallback(() => {
    setFiltering(true)
    if (!matches(ROOMY)) select(undefined)
  }, [select])
  const closeFilters = useCallback(() => setFiltering(false), [])
  const opener = useRef<HTMLButtonElement>(null)
  const returnToOpener = useCallback(() => opener.current, [])
  const returnTo = useCallback(() => {
    const id = chosen.current
    return (
      (id != null && current.current.some((object) => object.id === id)
        ? elementOf(room.current, id)
        : null) ??
      room.current?.querySelector<HTMLElement>('.m-topology__canvas')
    )
  }, [])
  // One that has left the cluster is selected no more; its details say so.
  const selected = shown.some(({ id }) => id === picked) ? picked : undefined
  const dimmed = useMemo(() => {
    if (!spotlight || selected == null) return filtered.faint
    const family = familyOf(selected, shown)
    return new Set([
      ...filtered.faint,
      ...shown.filter(({ id }) => !family.has(id)).map(({ id }) => id),
    ])
  }, [spotlight, selected, shown, filtered.faint])

  const drawn = ready && direction != null
  const alone = drawn && objects.length === 1
  // Kept faint, the rest shows that nothing matches.
  const none = drawn && !alone && active > 0 && filtered.matched === 0 && !faint
  const noted = drawn && !alone && !none && active > 0
  const [pairing, setPairing] = useState(false)
  // The sheet stays for as long as the page does, once it may be needed.
  const mayPair = session.permissions.includes('nodes.change')
  const [pairs, setPairs] = useState(false)
  if (alone && mayPair && !pairs) setPairs(true)
  const only = useRef<HTMLDivElement>(null)
  const nothing = useRef<HTMLDivElement>(null)
  const note = useRef<HTMLDivElement>(null)
  // These leave as the cluster changes: the focus in one goes to the map.
  useLayoutEffect(() => {
    const held = document.activeElement
    if (
      (!alone && only.current?.contains(held)) ||
      (!none && nothing.current?.contains(held)) ||
      (!noted && note.current?.contains(held))
    )
      focusMap()
  }, [alone, none, noted, focusMap])
  const pane = useRef<HTMLElement>(null)
  // The empty state lies under the master, which the map shows above it, and
  // the filters and the details beside the map, or these over its lower part.
  useLayoutEffect(() => {
    const measure = (): void => {
      const { offsetWidth = 0, offsetHeight = 0 } =
        (opened ? pane.current : null) ?? {}
      const sheet = narrow ? offsetHeight : 0
      const map = room.current
      map?.style.setProperty('--m-details-sheet', `${sheet}px`)
      // The map's buttons stand between the banners and the sheet, if they can.
      const tools = map?.querySelector<HTMLElement>('.m-topology__tools')
      map?.toggleAttribute(
        'data-tight',
        sheet > 0 &&
          map.offsetHeight - sheet - stage.bannersReach() <
            (tools?.offsetHeight ?? 0) + (tools?.offsetLeft ?? 0),
      )
      stage.cover(
        {
          top: 0,
          right: narrow ? 0 : offsetWidth,
          bottom: Math.max(
            sheet,
            (alone ? only : none ? nothing : undefined)?.current
              ?.offsetHeight ?? 0,
          ),
          left: filtering && !narrow ? (filters.current?.offsetWidth ?? 0) : 0,
        },
        selected,
      )
    }
    measure()
    const panes = [opened && pane.current, filtering && filters.current].filter(
      (one) => one instanceof HTMLElement,
    )
    if (panes.length === 0 || typeof ResizeObserver !== 'function')
      return undefined
    const watch = new ResizeObserver(measure)
    for (const one of panes) watch.observe(one)
    const over = room.current?.parentElement?.querySelector('.m-fill__over')
    if (over != null) watch.observe(over)
    return (): void => watch.disconnect()
  }, [stage, alone, none, narrow, opened, filtering, selected])

  const failed = topology == null ? read.topologyError : undefined
  const notices: BannerItem[] = []
  if (topology != null && read.topologyError != null)
    notices.push(
      warning(
        'topology',
        'The topology could not be read again.',
        read.reloadTopology,
      ),
    )
  if (topology != null && read.devicesError != null)
    notices.push(
      warning('devices', 'Test devices could not be read.', read.reloadDevices),
    )
  return (
    <Page
      crumbs={[{ label: 'Topology' }]}
      title="Topology"
      fill
      notices={notices}
      over={
        <div className="m-topology__top">
          {/* A sheet lies over the button, which has the focus back from it. */}
          <Fade
            show={drawn && (narrow || !filtering)}
            className={cx('m-topology__opens', narrow && 'm-topology__reaches')}
          >
            <FilterButton
              ref={opener}
              className="m-topology__open"
              active={active}
              label="Filters"
              {...(narrow ? { dialog: true } : { text: 'Filters' })}
              onOpen={openFilters}
            />
          </Fade>
          <Fade show={noted} className="m-topology__noted m-topology__reaches">
            <MatchNote
              matched={filtered.matched}
              total={filtered.total}
              onClear={clear}
              surface={note}
            />
          </Fade>
        </div>
      }
    >
      <div
        ref={room}
        className="m-topology"
        // From the map's buttons, and from a map whose object has gone.
        onKeyDown={(event) => {
          if (event.key === 'Escape' && opened && !event.defaultPrevented)
            close()
        }}
      >
        {drawn && (
          <div className="m-topology__map">
            <Canvas
              stage={stage}
              objects={shown}
              direction={direction}
              labels={labels}
              faint={dimmed}
              view={view}
              filtered={active > 0}
              folded={folded}
              onFold={fold}
              selected={selected}
              onSelect={select}
              scrolling={scrolling}
            />
            <Tools stage={stage} direction={direction} onTurn={turn} />
          </div>
        )}
        <Fade show={!drawn && failed == null} className="m-topology__middle">
          <MapLoading />
        </Fade>
        <Fade show={failed != null} className="m-topology__middle">
          <CardError
            what="The topology"
            message={failed?.message ?? ''}
            retry={read.reloadTopology}
          />
        </Fade>
        <Fade show={alone} className="m-topology__empty">
          <div ref={only}>
            <EmptyState
              title="Only the master so far"
              actions={
                mayPair && (
                  <Button
                    variant="primary"
                    icon="lan"
                    aria-haspopup="dialog"
                    onClick={() => setPairing(true)}
                  >
                    Pair a node
                  </Button>
                )
              }
            >
              Pair a computer with it, and it shows here with its devices and
              the VMs it runs.
            </EmptyState>
          </div>
        </Fade>
        {pairs && (
          <PairFirst
            open={pairing}
            onClose={() => setPairing(false)}
            onClosed={() => {
              if (!alone) focusMap()
            }}
            onPaired={read.reloadTopology}
          />
        )}
        <Fade show={none} className="m-topology__empty">
          <div ref={nothing}>
            <EmptyState
              title="Nothing matches"
              actions={
                <Button variant="secondary" onClick={clear}>
                  Clear filters
                </Button>
              }
            >
              No object in the cluster passes these filters.
            </EmptyState>
          </div>
        </Fade>
        <Filters
          open={filtering}
          onClose={closeFilters}
          look={look}
          onLook={change}
          filtered={filtered}
          ready={ready}
          direction={direction}
          onDirection={turnTo}
          scrolling={scrolling}
          onScrolling={setScrolling}
          returnTo={returnToOpener}
          surface={filters}
        />
        <Details
          picked={picked}
          objects={objects}
          topology={topology}
          devices={devices}
          read={read}
          permissions={session.permissions}
          onSelect={select}
          onClose={close}
          returnTo={returnTo}
          surface={pane}
        />
      </div>
    </Page>
  )
}
