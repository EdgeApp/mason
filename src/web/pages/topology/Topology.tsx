// Topology, on the master for managers and administrators: the whole
// cluster as a map, live. The page fills the window; the map's buttons, the
// banners, one object's details and what stands for an empty or failed read
// lie over it.
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react'
import { asNodeInfo, NODE_PATH } from '../../../shared/api/node.js'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { useResource } from '../../hooks/useResource.js'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { Banner, type BannerItem } from '../../ui/Banner.js'
import { Button } from '../../ui/Button.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { Skeleton } from '../../ui/Skeleton.js'
import { PairNodeSheet } from '../admin/nodes/nodeCards.js'
import { CardError } from '../admin/nodes/parts.js'
import { roomier } from './camera.js'
import { Canvas, elementOf, pathTo, zoomIn, zoomOut } from './Canvas.js'
import { Details } from './Details.js'
import { Fade } from './Fade.js'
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
  const [stage] = useState(() => new Stage())
  const room = useRef<HTMLDivElement>(null)
  const focusMap = useCallback(
    () =>
      room.current
        ?.querySelector<HTMLElement>('.m-topology__canvas')
        ?.focus({ preventScroll: true }),
    [],
  )
  useLayoutEffect(() => {
    stage.bannersReach = (): number => {
      const map = room.current
      const banners = map?.parentElement?.querySelector('.m-banners')
      return map == null || banners == null
        ? 0
        : banners.getBoundingClientRect().bottom -
            map.getBoundingClientRect().top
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
    const { clientWidth: w, clientHeight: h } = room.current
    const none = new Set<string>()
    setDirection(
      roomier(
        layOut(objects, none, 'down').bounds,
        layOut(objects, none, 'across').bounds,
        { w, h },
      ),
    )
  }, [ready, direction, objects])
  const turn = useCallback(() => {
    const next = direction === 'across' ? 'down' : 'across'
    keepDirection(next)
    setDirection(next)
  }, [direction])

  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const fold = useCallback((id: string) => {
    setFolded((was) => {
      const next = new Set(was)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])
  /** The latest to be picked, which has the focus back; one that has gone leaves it to the map. */
  const chosen = useRef<string | undefined>(undefined)
  const current = useRef(objects)
  current.current = objects
  /** Opens an object's details, and whatever is folded over it; or closes them. */
  const select = useCallback((id: string | undefined) => {
    setPicked(id)
    if (id == null) return
    chosen.current = id
    const over = pathTo(id, current.current)
    over.delete(id)
    setFolded((was) =>
      [...was].some((one) => over.has(one))
        ? new Set([...was].filter((one) => !over.has(one)))
        : was,
    )
  }, [])
  const close = useCallback(() => select(undefined), [select])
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
  const selected = objects.some(({ id }) => id === picked) ? picked : undefined

  const drawn = ready && direction != null
  const alone = drawn && objects.length === 1
  const [pairing, setPairing] = useState(false)
  // The sheet stays for as long as the page does, once it may be needed.
  const mayPair = session.permissions.includes('nodes.change')
  const [pairs, setPairs] = useState(false)
  if (alone && mayPair && !pairs) setPairs(true)
  const empty = useRef<HTMLDivElement>(null)
  // It leaves as something joins: the focus in it goes to the map.
  useLayoutEffect(() => {
    if (!alone && empty.current?.contains(document.activeElement)) focusMap()
  }, [alone, focusMap])
  const pane = useRef<HTMLElement>(null)
  const narrow = useMedia(NARROW)
  const opened = picked != null
  // The empty state lies under the master, which the map shows above it, and
  // the details beside the map, or over its lower part.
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
            alone ? (empty.current?.offsetHeight ?? 0) : 0,
          ),
          left: 0,
        },
        selected,
      )
    }
    measure()
    if (!opened || pane.current == null || typeof ResizeObserver !== 'function')
      return undefined
    const watch = new ResizeObserver(measure)
    watch.observe(pane.current)
    const over = room.current?.parentElement?.querySelector('.m-fill__over')
    if (over != null) watch.observe(over)
    return (): void => watch.disconnect()
  }, [stage, alone, narrow, opened, selected])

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
              objects={objects}
              direction={direction}
              folded={folded}
              onFold={fold}
              selected={selected}
              onSelect={select}
              scrolling="auto"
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
          <div ref={empty}>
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
