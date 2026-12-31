import {
  useLayoutEffect,
  useRef,
  type JSX,
  type RefCallback,
  type RefObject,
} from 'react'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Count } from './Badge.js'
import { durationMs, useLeaving } from './Grow.js'

export interface FilterOption {
  key: string
  label: string
  count: number
}

/** One pill: it grows in from no width as it fades in, and leaves the same way. */
function Pill({
  option,
  pressed,
  offered,
  present,
  onClosed,
  onPress,
  chosenRef,
}: {
  option: FilterOption
  pressed: boolean
  /** Still an option: one that leaves cannot be pressed. */
  offered: boolean
  present: boolean
  onClosed: () => void
  onPress: () => void
  chosenRef: RefObject<HTMLButtonElement | null> | undefined
}): JSX.Element {
  const button = useRef<HTMLButtonElement | null>(null)
  const leaving = !present && !offered
  useLayoutEffect(() => {
    // With no transition to wait for (jsdom), it is gone at once.
    if (
      leaving &&
      durationMs(getComputedStyle(button.current!).transitionDuration) === 0
    )
      onClosed()
  }, [leaving])
  const ref: RefCallback<HTMLButtonElement> = (element) => {
    button.current = element
    if (pressed && chosenRef != null) chosenRef.current = element
  }
  return (
    <button
      ref={ref}
      type="button"
      className="m-filter__opt"
      aria-pressed={pressed}
      data-closed={present ? undefined : ''}
      disabled={leaving}
      onClick={onPress}
      onTransitionEnd={(event) => {
        if (
          leaving &&
          event.target === event.currentTarget &&
          event.propertyName === 'opacity'
        )
          onClosed()
      }}
    >
      <span className="m-filter__text">
        {option.label} <Count count={option.count} live />
      </span>
    </button>
  )
}

/** Narrows a collection: up to six pills with counts, one pressed. */
export function FilterPills({
  label,
  options,
  value,
  onChange,
  chosenRef,
}: {
  /** What the pills choose, for assistive tech ("Platform"). */
  label: string
  options: FilterOption[]
  value: string
  onChange: (key: string) => void
  /** Holds the pressed pill, for a sheet that opens with focus on it. */
  chosenRef?: RefObject<HTMLButtonElement | null>
}): JSX.Element {
  const track = useSlidingThumb<HTMLDivElement>()
  const pills = useLeaving(options, (option) => option.key)
  return (
    <div ref={track} className="m-filter" role="group" aria-label={label}>
      {pills.map(({ key, item, present, onClosed }) => (
        <Pill
          key={key}
          option={item}
          pressed={item.key === value}
          offered={options.some((option) => option.key === item.key)}
          present={present}
          onClosed={onClosed}
          onPress={() => onChange(item.key)}
          chosenRef={chosenRef}
        />
      ))}
    </div>
  )
}
