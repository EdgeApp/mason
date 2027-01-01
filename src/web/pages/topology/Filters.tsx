// The map's search, filters and view switches: a pane at its left, or a
// sheet on a narrow window. They act at once and keep nothing but the layout
// past the page.
import { memo, useRef, useState, type JSX, type RefObject } from 'react'
import { NARROW, useMedia } from '../../hooks/useMedia.js'
import { Count } from '../../ui/Badge.js'
import { Button } from '../../ui/Button.js'
import { Disclosure } from '../../ui/Disclosure.js'
import { CheckboxInput } from '../../ui/Field.js'
import { Resize, Reveal, useLeaving } from '../../ui/Grow.js'
import { SearchInput } from '../../ui/SearchInput.js'
import { Sheet } from '../../ui/Sheet.js'
import { SidePane } from '../../ui/SidePane.js'
import { SliderTrack } from '../../ui/SliderTrack.js'
import { ToggleInput } from '../../ui/ToggleInput.js'
import {
  activeCount,
  FIRST_LABELS,
  GROUP_TITLES,
  GROUPS,
  NO_FILTER,
  type Filtered,
  type Group,
  type Labels,
  type Option,
  type View,
} from './filter.js'
import type { Scrolling } from './gestures.js'
import type { Direction } from './layout.js'

/** What the viewer asked to see of the map, and how. */
export interface Look extends View {
  spotlight: boolean
  labels: Labels
}

/** What the page opens with. */
export const FIRST_LOOK: Look = {
  filter: NO_FILTER,
  temporary: true,
  faint: false,
  spotlight: false,
  labels: FIRST_LABELS,
}

const LAYOUTS: ReadonlyArray<{ value: Direction; label: string }> = [
  { value: 'down', label: 'Top to bottom' },
  { value: 'across', label: 'Left to right' },
]
const SCROLLINGS: ReadonlyArray<{ value: Scrolling; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'pan', label: 'Pans' },
  { value: 'zoom', label: 'Zooms' },
]
const LABELS: ReadonlyArray<{ key: keyof Labels; label: string }> = [
  { key: 'detail', label: 'System, model or count' },
  { key: 'cpu', label: 'CPU load' },
  { key: 'state', label: 'State in words' },
  { key: 'address', label: 'Address' },
]

/** The groups that grow with the cluster, which have a search and a button for all of them. */
const LONG: ReadonlySet<Group> = new Set<Group>(['type', 'node'])

/** One of a few, on a thumb that slides to it. */
function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
  chosenRef,
}: {
  label: string
  options: ReadonlyArray<{ value: T; label: string }>
  value: T | undefined
  onChange: (value: T) => void
  chosenRef?: RefObject<HTMLButtonElement | null>
}): JSX.Element {
  return (
    <SliderTrack className="m-seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          ref={option.value === value ? chosenRef : undefined}
          type="button"
          className="m-seg__opt"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </SliderTrack>
  )
}

/** A group's choices, each with how many objects it would show, once that is known. */
function Options({
  group,
  options,
  chosen,
  counts,
  onChange,
}: {
  group: Group
  options: readonly Option[]
  chosen: readonly string[]
  counts: ReadonlyMap<string, number> | undefined
  onChange: (chosen: string[]) => void
}): JSX.Element {
  const [find, setFind] = useState('')
  const long = LONG.has(group)
  const title = GROUP_TITLES[group].toLowerCase()
  const text = find.trim().toLowerCase()
  const found = options.filter(({ label }) =>
    label.toLowerCase().includes(text),
  )
  const drawn = useLeaving(found, ({ value }) => value)
  const ticked = new Set(chosen)
  const all = ticked.size > 0 ? 'Select none' : 'Select all'
  return (
    <>
      {long && (
        <SearchInput
          label={`Search ${title}`}
          placeholder="Search"
          value={find}
          onChange={setFind}
        />
      )}
      <div role="group" aria-label={GROUP_TITLES[group]}>
        {drawn.map(({ key, item: { value, label }, present, onClosed }) => {
          const count = counts && (counts.get(value) ?? 0)
          return (
            <Reveal key={key} open={present} onClosed={onClosed} reach>
              <div
                className="m-filters__option"
                data-none={count === 0 ? '' : undefined}
              >
                <CheckboxInput
                  label={
                    <>
                      {label} <Count count={count} live />
                    </>
                  }
                  checked={ticked.has(value)}
                  onChange={(checked) =>
                    onChange(
                      checked
                        ? [...chosen, value]
                        : chosen.filter((one) => one !== value),
                    )
                  }
                />
              </div>
            </Reveal>
          )
        })}
      </div>
      {long && (
        <Button
          variant="plain"
          size="sm"
          aria-label={`${all}: ${title}`}
          onClick={() =>
            onChange(ticked.size > 0 ? [] : found.map(({ value }) => value))
          }
        >
          <Resize axis="width">
            <span key={all} className="m-arrive">
              {all}
            </span>
          </Resize>
        </Button>
      )}
    </>
  )
}

export interface FiltersProps {
  open: boolean
  onClose: () => void
  look: Look
  onLook: (change: Partial<Look>) => void
  filtered: Filtered
  /** The cluster has been read: until then nothing is counted. */
  ready: boolean
  /** None until the page has chosen one. */
  direction: Direction | undefined
  onDirection: (direction: Direction) => void
  scrolling: Scrolling
  onScrolling: (scrolling: Scrolling) => void
  /** The button that opens them, which has the focus back. */
  returnTo: () => HTMLElement | null
  surface: RefObject<HTMLElement | null>
}

export const Filters = memo(function Filters({
  open,
  onClose,
  look,
  onLook,
  filtered,
  ready,
  direction,
  onDirection,
  scrolling,
  onScrolling,
  returnTo,
  surface,
}: FiltersProps): JSX.Element {
  const narrow = useMedia(NARROW)
  const [unfolded, setUnfolded] = useState<ReadonlySet<Group | 'labels'>>(
    new Set<Group | 'labels'>(['kind', 'state', 'type']),
  )
  const layout = useRef<HTMLButtonElement>(null)
  const { filter, temporary, spotlight, faint, labels } = look
  const { offer, counts, matched } = filtered
  const disclosed = (
    key: Group | 'labels',
  ): { open: boolean; onToggle: (open: boolean) => void } => ({
    open: unfolded.has(key),
    onToggle: (on) =>
      setUnfolded((was) => {
        const next = new Set(was)
        if (on) next.add(key)
        else next.delete(key)
        return next
      }),
  })
  const form = (
    <div className="m-filters">
      <Choice
        label="Layout"
        options={LAYOUTS}
        value={direction}
        onChange={onDirection}
        chosenRef={layout}
      />
      <SearchInput
        label="Find an object"
        placeholder="Name, model or address"
        value={filter.text}
        onChange={(text) => onLook({ filter: { ...filter, text } })}
      />
      <div className="m-filters__switches">
        <ToggleInput
          label="Temporary VMs and browsers"
          checked={temporary}
          onChange={(on) => onLook({ temporary: on })}
        />
        <ToggleInput
          label="Spotlight the selection"
          checked={spotlight}
          onChange={(on) => onLook({ spotlight: on })}
        />
        <ToggleInput
          label="Keep the rest, faint"
          checked={faint}
          onChange={(on) => onLook({ faint: on })}
        />
      </div>
      <div>
        {GROUPS.map((group) => (
          // A group with nothing to offer, as in a cluster without pools, is not there.
          <Reveal key={group} open={offer[group].length > 0} reach>
            <Disclosure title={GROUP_TITLES[group]} {...disclosed(group)}>
              <Options
                group={group}
                options={offer[group]}
                chosen={filter[group]}
                counts={ready ? counts[group] : undefined}
                onChange={(chosen) =>
                  onLook({ filter: { ...filter, [group]: chosen } })
                }
              />
            </Disclosure>
          </Reveal>
        ))}
        <Disclosure title="Labels" {...disclosed('labels')}>
          <div role="group" aria-label="Labels">
            {LABELS.map(({ key, label }) => (
              <div key={key} className="m-filters__option">
                <CheckboxInput
                  label={label}
                  checked={labels[key]}
                  onChange={(on) =>
                    onLook({ labels: { ...labels, [key]: on } })
                  }
                />
              </div>
            ))}
          </div>
        </Disclosure>
      </div>
      <div className="m-filters__scrolling">
        <h3>Scrolling</h3>
        <Choice
          label="Scrolling"
          options={SCROLLINGS}
          value={scrolling}
          onChange={onScrolling}
        />
      </div>
    </div>
  )
  if (!narrow)
    return (
      <SidePane
        open={open}
        onClose={onClose}
        side="left"
        title="Filters"
        closer={{ icon: 'left_panel_close', label: 'Hide the filters' }}
        returnTo={returnTo}
        surface={surface}
      >
        {form}
      </SidePane>
    )
  const nothing = activeCount(filter) === 0
  const show = `Show ${matched}`
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Filters"
      initialFocus={layout}
      footer={(close) => (
        <>
          <Button
            variant="plain"
            className="m-formsheet__lead"
            aria-disabled={nothing || undefined}
            onClick={() => {
              if (!nothing) onLook({ filter: NO_FILTER })
            }}
          >
            Clear filters
          </Button>
          <Button variant="primary" onClick={close}>
            <Resize axis="width">
              <span key={show} className="m-arrive">
                {show}
              </span>
            </Resize>
          </Button>
        </>
      )}
    >
      {form}
    </Sheet>
  )
})
