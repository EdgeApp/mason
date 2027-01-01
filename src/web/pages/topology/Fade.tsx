// What appears and goes in place on the map, moving nothing: `Fade` keeps
// what leaves until it has faded out, and `Swap` lays an old value over the
// new one while the two cross-fade. Lighter than `Resize`, which observes
// its size: a map holds hundreds of these.
import {
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import { cx } from '../../ui/cx.js'
import { durationMs } from '../../ui/Grow.js'

/** Whether an element's own animation will end: never where there are no styles. */
const fades = (element: Element | null): boolean =>
  element != null && durationMs(getComputedStyle(element).animationDuration) > 0

/** Fades its children in with `show` and out without, then holds nothing. */
export function Fade({
  show,
  className,
  children,
}: {
  show: boolean
  className?: string
  children?: ReactNode
}): JSX.Element | null {
  const box = useRef<HTMLDivElement>(null)
  const last = useRef<ReactNode>(children)
  if (show) last.current = children
  const [held, setHeld] = useState(show)
  useLayoutEffect(() => {
    if (show) setHeld(true)
    else if (!fades(box.current)) setHeld(false)
  }, [show])
  if (!show && !held) return null
  return (
    <div
      ref={box}
      className={cx('m-topology__fade', className)}
      data-leaving={show ? undefined : ''}
      inert={!show}
      onAnimationEnd={(event: AnimationEvent) => {
        if (!show && event.target === box.current) setHeld(false)
      }}
    >
      {show ? children : last.current}
    </div>
  )
}

/** A value that cross-fades to its next where it stands; none, once faded, draws nothing. */
export function Swap<T extends string>({
  value,
  className,
  style,
  draw = (one): ReactNode => one,
}: {
  value: T | undefined
  className?: string
  style?: CSSProperties
  /** What stands for a value; its text when left out. */
  draw?: (value: T) => ReactNode
}): JSX.Element | null {
  const [was, setWas] = useState<{
    now: T | undefined
    old?: T
    /** Only a change fades: what the map opens with is there at once. */
    changed: boolean
  }>({ now: value, changed: false })
  const ghost = useRef<HTMLSpanElement>(null)
  if (was.now !== value)
    setWas({
      now: value,
      ...(was.now == null ? {} : { old: was.now }),
      changed: true,
    })
  const drop = (): void => setWas(({ now, changed }) => ({ now, changed }))
  const { old, changed } = was
  useLayoutEffect(() => {
    if (old != null && !fades(ghost.current)) drop()
  }, [old, value])
  if (value == null && old == null) return null
  return (
    <span className={cx('m-topology__swap', className)} style={style}>
      {value != null && (
        <span key={value} className={changed ? 'm-arrive' : undefined}>
          {draw(value)}
        </span>
      )}
      {old != null && (
        <span
          key={`old ${old}`}
          ref={ghost}
          className="m-topology__ghost"
          aria-hidden="true"
          onAnimationEnd={drop}
        >
          {draw(old)}
        </span>
      )}
    </span>
  )
}
