// How busy a machine was over the last hour, in one graph: CPU and memory
// against the left scale, upload and download against the right. A new
// reading slides the lines left as it comes in, a new bandwidth scale
// cross-fades with its lines, and a pointer, a finger or the arrow keys read
// a moment. `LoadKeys` turns lines on and off in every graph on the page at
// once, until the page is loaded again. The styles are in components.css.
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import type { LoadPoint } from '../../shared/api/testMachines.js'
import { bitRate, percent } from '../../shared/format.js'
import { Button } from './Button.js'
import { cx } from './cx.js'
import { Resize } from './Grow.js'
import {
  bandwidthTop,
  HEIGHT,
  linePath,
  nearest,
  pointsOf,
  pushed,
  sameReading,
  scaleLabel,
  slideOf,
  WIDTH,
  type Line,
  type Point,
} from './loadScale.js'
import { Skeleton } from './Skeleton.js'
import { ToggleGroup } from './ToggleGroup.js'

/** What a switch turns on and off: the network's two lines go together. */
type Switch = 'cpu' | 'memory' | 'network'

type Shown = Readonly<Record<Switch, boolean>>

/** The one choice every graph and every row of switches follows. */
let shown: Shown = { cpu: true, memory: true, network: true }
const followers = new Set<() => void>()
const follow = (follower: () => void): (() => void) => {
  followers.add(follower)
  return (): void => void followers.delete(follower)
}
const useShown = (): Shown => useSyncExternalStore(follow, () => shown)

/** The lines in the order they are drawn and read out. */
const LINES: ReadonlyArray<{ line: Line; on: Switch; name: string }> = [
  { line: 'cpu', on: 'cpu', name: 'CPU' },
  { line: 'memory', on: 'memory', name: 'Memory' },
  { line: 'sent', on: 'network', name: 'Upload' },
  { line: 'received', on: 'network', name: 'Download' },
]

const figureOf = (line: Line, value: number | null): string =>
  value == null
    ? '—'
    : line === 'cpu' || line === 'memory'
      ? percent(value)
      : bitRate(value)

/** A short stroke in a line's colour, beside what it draws. */
export const LoadStroke = ({ line }: { line: Line }): JSX.Element => (
  <span className="m-load__stroke" data-line={line} aria-hidden="true" />
)

const KEYS = [
  {
    value: 'cpu',
    label: (
      <>
        <LoadStroke line="cpu" />
        CPU
      </>
    ),
  },
  {
    value: 'memory',
    label: (
      <>
        <LoadStroke line="memory" />
        Memory
      </>
    ),
  },
  {
    value: 'network',
    label: (
      <>
        <span className="m-load__pair" aria-hidden="true">
          <span>
            <LoadStroke line="sent" />↑
          </span>
          <span>
            <LoadStroke line="received" />↓
          </span>
        </span>
        Network
      </>
    ),
  },
]

/** The switches of every graph on the page: CPU, Memory and Network. */
export function LoadKeys({ label }: { label: string }): JSX.Element {
  const on = useShown()
  return (
    <ToggleGroup
      compact
      label={label}
      options={KEYS}
      value={KEYS.map(({ value }) => value).filter((key) => on[key as Switch])}
      onToggle={(key, turned) => {
        shown = { ...shown, [key]: turned }
        for (const follower of followers) follower()
      }}
    />
  )
}

export interface LoadGraphProps {
  /** The machine's name, for the graph's own. */
  name: string
  /** Its readings of the last hour, oldest first. */
  history: readonly LoadPoint[]
  /** When its latest reading was taken, only ever compared with the one before. */
  at?: number | undefined
  /** Nothing is read from it now. */
  offline?: boolean
  /** The hour is still to be read. */
  loading?: boolean
  /** Why the hour could not be read. */
  failed?: { message: string; retry: () => void } | undefined
}

type View = 'loading' | 'failed' | 'offline' | 'graph'

const viewOf = ({ loading, failed, offline }: LoadGraphProps): View =>
  loading === true
    ? 'loading'
    : failed != null
      ? 'failed'
      : offline === true
        ? 'offline'
        : 'graph'

/**
 * Whether two answers draw the same graph: the ages in `history` grow with
 * every answer, so only its reading's time and its length are compared.
 */
function drawsTheSame(was: LoadGraphProps, next: LoadGraphProps): boolean {
  const view = viewOf(next)
  if (was.name !== next.name || viewOf(was) !== view) return false
  if (view === 'failed')
    return (
      was.failed?.message === next.failed?.message &&
      was.failed?.retry === next.failed?.retry
    )
  return (
    view !== 'graph' ||
    (was.history.length === next.history.length && sameReading(was.at, next.at))
  )
}

/**
 * A machine's last hour of load, drawn again only as a reading arrives. Every
 * form is as tall as the graph, so what follows never moves.
 */
export const LoadGraph = memo(function LoadGraph(
  props: LoadGraphProps,
): JSX.Element {
  const view = viewOf(props)
  return (
    <Resize>
      <div key={view} className="m-swap">
        {view === 'graph' ? (
          <Graph name={props.name} history={props.history} at={props.at} />
        ) : view === 'loading' ? (
          <div
            className="m-load__still"
            role="status"
            aria-label="Loading the last hour"
          >
            <Skeleton height="100%" />
          </div>
        ) : view === 'offline' ? (
          <p className="m-load__still m-load__still--framed">
            No readings while the node is offline.
          </p>
        ) : (
          <div className="m-load__still m-load__still--framed" role="alert">
            <span>
              The last hour could not be read: {props.failed?.message}
            </span>
            <Button variant="secondary" size="sm" onClick={props.failed?.retry}>
              Retry
            </Button>
          </div>
        )}
      </div>
    </Resize>
  )
}, drawsTheSame)

/** What the graph last drew, to tell a new reading from the last. */
interface Drawn {
  history: readonly LoadPoint[]
  at: number | undefined
  /** Counts the readings that slid the lines. */
  slides: number
  /** How far the last one slid them. */
  slide: number
  /** The point that reading pushed out at the left, which the lines still run to. */
  left: Point | undefined
}

/** What `was` becomes with a new answer. */
function drawnNext(
  was: Drawn,
  history: readonly LoadPoint[],
  at: number | undefined,
): Drawn {
  if (at == null || sameReading(was.at, at)) return { ...was, history }
  if (was.at == null) return { ...was, history, at }
  const seconds = (at - was.at) / 1000
  const oldest = pointsOf(history)[0]?.before ?? 0
  return {
    history,
    at,
    slides: was.slides + 1,
    slide: slideOf(seconds),
    left: pointsOf(was.history)
      .map((point) => pushed(point, seconds))
      .findLast((point) => point.before > oldest + 30),
  }
}

function Graph({
  name,
  history,
  at,
}: Pick<LoadGraphProps, 'name' | 'history' | 'at'>): JSX.Element {
  const on = useShown()
  const [kept, setKept] = useState<Drawn>({
    history,
    at,
    slides: 0,
    slide: 0,
    left: undefined,
  })
  let drawn = kept
  if (kept.history !== history || !sameReading(kept.at, at ?? kept.at)) {
    drawn = drawnNext(kept, history, at)
    setKept(drawn)
  }
  const points = useMemo(() => pointsOf(history), [history])
  const top = useMemo(() => bandwidthTop(points), [points])
  const any = on.cpu || on.memory || on.network

  // The moment being read, counted back from the newest reading, so the
  // hairline keeps its place as a reading comes in. It outlives the reading
  // of it, for the hairline and its box to fade out as they were.
  const [moment, setMoment] = useState({ back: 0, reading: false })
  const area = useRef<HTMLDivElement>(null)
  const last = points.length - 1
  const index = Math.max(0, last - moment.back)
  const point = points[index]
  const reading = moment.reading && any && point != null
  const read = (to: number): void => {
    const back = last - Math.min(last, Math.max(0, to))
    if (last < 0 || (moment.reading && moment.back === back)) return
    setMoment({ back, reading: true })
  }
  const stop = (): void =>
    setMoment((was) => (was.reading ? { ...was, reading: false } : was))
  // A finger that lifts leaves the box up, until it touches something else.
  useEffect(() => {
    if (!moment.reading) return undefined
    const onPress = (event: Event): void => {
      if (area.current?.contains(event.target as Node) !== true) stop()
    }
    document.addEventListener('pointerdown', onPress)
    return (): void => document.removeEventListener('pointerdown', onPress)
  }, [moment.reading])
  const onPointer = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect()
    if (box.width === 0) return
    read(nearest(points, ((event.clientX - box.left) / box.width) * WIDTH))
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Escape') {
      if (!reading) return
      // This one ends the reading; the next is for what the graph stands in.
      event.stopPropagation()
      event.preventDefault()
      stop()
      return
    }
    const to = {
      ArrowLeft: reading ? index - 1 : last,
      ArrowRight: reading ? index + 1 : last,
      Home: 0,
      End: last,
    }[event.key]
    if (to == null) return
    event.preventDefault()
    read(to)
  }

  const latest = points.at(-1)
  const now = LINES.filter(({ line }) => latest?.[line] != null)
    .map(({ line, name: what }) => {
      const word = line === 'cpu' ? what : what.toLowerCase()
      return `${word} ${figureOf(line, latest![line])}`
    })
    .join(', ')
  const x = point == null ? 100 : Math.max(0, (point.x / WIDTH) * 100)
  const scale = [top, top / 2, 0].map(scaleLabel)
  return (
    <div className="m-load">
      <div
        className="m-load__axis"
        data-off={on.cpu || on.memory ? undefined : ''}
        aria-hidden="true"
      >
        <span>100%</span>
        <span>50%</span>
        <span>0</span>
      </div>
      <div
        ref={area}
        className="m-load__plot"
        role="group"
        tabIndex={0}
        aria-label={`Load of ${name} over the last hour. ${now === '' ? 'No reading yet.' : `Latest: ${now}. Arrow keys read earlier ones.`}`}
        onPointerMove={onPointer}
        onPointerDown={onPointer}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') stop()
        }}
        onBlur={stop}
        onKeyDown={onKeyDown}
      >
        <Lines points={points} drawn={drawn} top={top} on={on} />
        <Words shown={any && points.length < 2}>
          The lines grow with each reading, every 2 minutes.
        </Words>
        <Words shown={!any}>
          Turn on CPU, memory or network to see its line.
        </Words>
        <span
          className="m-load__hair"
          data-off={reading ? undefined : ''}
          style={{ left: `${x}%` }}
        />
      </div>
      <div
        className="m-load__axis m-load__axis--right"
        data-off={on.network ? undefined : ''}
        aria-hidden="true"
      >
        <Resize>
          <div key={top} className="m-load__scale m-arrive">
            {scale.map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>
        </Resize>
      </div>
      <div className="m-load__foot" aria-hidden="true">
        <span>1 h ago</span>
        <span>Now</span>
      </div>
      <div
        className="m-load__box"
        role="status"
        data-off={reading ? undefined : ''}
        aria-hidden={!reading}
        style={{ left: `${x}%`, transform: `translateX(${-x}%)` }}
      >
        {point != null && (
          <>
            <span>{agoOf(point)}</span>
            {LINES.filter((entry) => on[entry.on]).map(
              ({ line, name: what }) => (
                <span key={line} className="m-load__figure">
                  <LoadStroke line={line} />
                  <strong>{figureOf(line, point[line])}</strong>
                  {what}
                </span>
              ),
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** How long before the latest reading a point is: `Now`, `4 min ago`. */
const agoOf = ({ before }: Point): string =>
  before === 0 ? 'Now' : `${Math.round(before / 60)} min ago`

/** A sentence over the plot, which fades in and out in place. */
const Words = ({
  shown: isShown,
  children,
}: {
  shown: boolean
  children: string
}): JSX.Element => (
  <p
    className="m-load__words"
    data-off={isShown ? undefined : ''}
    aria-hidden={!isShown}
  >
    <span>{children}</span>
  </p>
)

/** The grid and the lines, drawn again as a reading arrives or a line is turned on or off, not as a moment is read. */
const Lines = memo(function Lines({
  points,
  drawn,
  top,
  on,
}: {
  points: readonly Point[]
  drawn: Drawn
  top: number
  on: Shown
}): JSX.Element {
  const { left, slide, slides } = drawn
  const paths = useMemo(() => {
    const all = left == null ? points : [left, ...points]
    return LINES.map(({ line, on: by }) => ({
      line,
      by,
      ...linePath(all, line, by === 'network' ? top : 100),
    }))
  }, [points, left, top])
  /** One switch's lines or more. The new reading's key starts the slide again. */
  const run = (network: boolean): JSX.Element => (
    <g
      key={slides}
      className={cx('m-load__run', slide > 0 && 'm-load__run--slides')}
      style={{ '--m-load-slide': `${slide.toFixed(2)}px` } as CSSProperties}
    >
      {paths
        .filter(({ by }) => (by === 'network') === network)
        .map(({ line, by, runs, dots }) => (
          <g
            key={line}
            className="m-load__line"
            data-line={line}
            data-off={on[by] ? undefined : ''}
          >
            <path d={runs} />
            <path className="m-load__dot" d={dots} />
          </g>
        ))}
    </g>
  )
  const box = {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    preserveAspectRatio: 'none',
    'aria-hidden': true,
  }
  return (
    <div className="m-load__lines">
      <svg {...box}>
        <path
          className="m-load__grid"
          d={[0, HEIGHT / 2, HEIGHT].map((y) => `M0 ${y}H${WIDTH}`).join('')}
        />
        {run(false)}
      </svg>
      <Resize>
        <div key={top} className="m-load__scaled m-arrive">
          <svg {...box}>{run(true)}</svg>
        </div>
      </Resize>
    </div>
  )
})
