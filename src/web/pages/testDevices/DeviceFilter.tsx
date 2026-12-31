// The Devices tab's filter as it shows: how many devices match
// (`DeviceCount`) and the funnel with its badge (`Funnel`), in the card's
// header; the filters that are on, each a chip that takes itself off, with
// "Show all devices" (`FilterChips`, under it); and the sheet the funnel
// opens (`FilterSheet`), which drafts a filter and shows what each option
// would give before it applies.
import {
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type Ref,
  type RefObject,
} from 'react'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import { Badge, Count } from '../../ui/Badge.js'
import { Button, buttonClass } from '../../ui/Button.js'
import { Chip } from '../../ui/Chip.js'
import { CheckboxInput } from '../../ui/Field.js'
import { FilterPills } from '../../ui/FilterPills.js'
import { KeyedGroup, Resize, Reveal, useLeaving } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import { FormSection } from '../../ui/LargeSheet.js'
import { Sheet } from '../../ui/Sheet.js'
import type { LeaseClass } from './device.js'
import {
  activeCount,
  countMatches,
  filterKey,
  LEASE_CLASSES,
  NO_FILTER,
  offerOptions,
  type DeviceFilter,
  type FilterCounts,
  type FilterOptions,
} from './filter.js'

/** The lease classes as the filter says them. */
export const LEASE_LABELS: Record<LeaseClass, string> = {
  free: 'Free',
  taken: 'Taken',
  unavailable: 'Unavailable',
}

/** No option offered: the sheet is closed. */
const NO_OPTIONS: FilterOptions = { types: [], nodes: [] }

const devicesText = (count: number): string =>
  count === 1 ? '1 device' : `${count} devices`

/** "11 devices", or filtered "5 of 11 devices"; its place kept, empty, until the devices have loaded. */
export function DeviceCount({
  shown,
  total,
  filtered,
}: {
  shown: number
  /** None until the devices have loaded. */
  total: number | undefined
  filtered: boolean
}): JSX.Element {
  const text =
    total == null
      ? ''
      : filtered
        ? `${shown} of ${devicesText(total)}`
        : devicesText(total)
  return (
    <span className="m-testdevices__count" role="status">
      {total != null && (
        <Chip
          kind={filtered ? 'accent' : 'plain'}
          className="m-testdevices__pill m-arrive"
        >
          {/* Keyed by its text: a new count cross-fades in while the pill's width eases. */}
          <Resize axis="width">
            <span key={text} className="m-arrive">
              {text}
            </span>
          </Resize>
        </Chip>
      )}
    </span>
  )
}

/**
 * The button that opens the filter sheet, its badge the number of filters
 * on. The badge stays drawn and keeps its last number while it leaves.
 */
export function Funnel({
  active,
  disabled,
  onOpen,
  ref,
}: {
  active: number
  /** Nothing to filter: dimmed and inert, still able to hold focus. */
  disabled: boolean
  onOpen: () => void
  ref?: Ref<HTMLButtonElement>
}): JSX.Element {
  const on = active > 0
  // Hidden until the first filter, whose number it then has without a swap.
  const last = useRef(1)
  if (on) last.current = active
  return (
    <button
      ref={ref}
      type="button"
      className={buttonClass({
        variant: on ? 'tinted' : 'secondary',
        iconOnly: true,
        className: 'm-iconbadge m-iconbadge--live m-iconbadge--out',
      })}
      data-on={on ? '' : undefined}
      title="Filter devices"
      aria-label={on ? `Filter devices, ${active} active` : 'Filter devices'}
      aria-haspopup="dialog"
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) onOpen()
      }}
    >
      <Icon name="filter_alt" />
      <Badge count={last.current} live />
    </button>
  )
}

/** A filter that is on: what its chip says, and the filter without it. */
interface Active {
  action: string
  label: string
  without: DeviceFilter
}

/** The filters that are on, in the order types, nodes, lease. */
const activeOf = (filter: DeviceFilter): Active[] => [
  ...filter.types.map((type) => ({
    action: `type ${type}`,
    label: type,
    without: { ...filter, types: filter.types.filter((t) => t !== type) },
  })),
  ...filter.nodes.map((node) => ({
    action: `node ${node}`,
    label: node,
    without: { ...filter, nodes: filter.nodes.filter((n) => n !== node) },
  })),
  ...(filter.lease == null
    ? []
    : [
        {
          action: 'lease',
          label: LEASE_LABELS[filter.lease],
          without: { ...filter, lease: undefined },
        },
      ]),
]

/** The row of filters that are on; it grows in with the first and collapses with the last. */
export function FilterChips({
  filter,
  onChange,
}: {
  filter: DeviceFilter
  onChange: (filter: DeviceFilter) => void
}): JSX.Element {
  return (
    <Reveal open={activeCount(filter) > 0}>
      <div className="m-testdevices__chips">
        <KeyedGroup id={filterKey(filter)} className="m-row">
          {activeOf(filter).map(({ action, label, without }) => (
            <button
              key={action}
              type="button"
              className="m-chip m-chip--accent m-chip--remove"
              data-action={action}
              aria-label={`Remove filter ${label}`}
              onClick={() => onChange(without)}
            >
              <span>{label}</span>
              <Icon name="close" />
            </button>
          ))}
          <Button
            variant="plain"
            size="sm"
            data-action="all"
            onClick={() => onChange(NO_FILTER)}
          >
            Show all devices
          </Button>
        </KeyedGroup>
      </div>
    </Reveal>
  )
}

/** A group of the sheet's checkboxes, each with how many devices it would show; one that joins while the sheet is open grows in. */
function Choices({
  legend,
  options,
  chosen,
  counts,
  onChange,
}: {
  legend: string
  options: readonly string[]
  chosen: readonly string[]
  counts: ReadonlyMap<string, number>
  onChange: (chosen: string[]) => void
}): JSX.Element {
  const drawn = useLeaving(options, (option) => option)
  const ticked = new Set(chosen)
  return (
    <FormSection legend={legend} headline>
      {drawn.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed} reach>
          <div className="m-testdevices__option">
            <CheckboxInput
              label={
                <>
                  {item} <Count count={counts.get(item) ?? 0} live />
                </>
              }
              checked={ticked.has(item)}
              onChange={(checked) =>
                // In the order offered, whatever order they were ticked in.
                onChange(
                  options.filter((option) =>
                    option === item ? checked : ticked.has(option),
                  ),
                )
              }
            />
          </div>
        </Reveal>
      ))}
    </FormSection>
  )
}

/** The sheet's three groups, drawn anew each time it opens. */
function FilterForm({
  id,
  draft,
  options,
  counts,
  chosenRef,
  onDraft,
  onSubmit,
}: {
  id: string
  draft: DeviceFilter
  options: FilterOptions
  counts: FilterCounts
  chosenRef: RefObject<HTMLButtonElement | null>
  onDraft: (draft: DeviceFilter) => void
  onSubmit: () => void
}): JSX.Element {
  return (
    <form
      id={id}
      className="m-stack m-testdevices__filter"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <FormSection legend="Current lease" grid={false} headline>
        <FilterPills
          label="Current lease"
          options={[
            { key: 'all', label: 'All', count: counts.lease.all },
            ...LEASE_CLASSES.map((key) => ({
              key,
              label: LEASE_LABELS[key],
              count: counts.lease[key],
            })),
          ]}
          value={draft.lease ?? 'all'}
          onChange={(key) =>
            onDraft({
              ...draft,
              lease: LEASE_CLASSES.find((known) => known === key),
            })
          }
          chosenRef={chosenRef}
        />
      </FormSection>
      <Choices
        legend="Type"
        options={options.types}
        chosen={draft.types}
        counts={counts.types}
        onChange={(types) => onDraft({ ...draft, types })}
      />
      <Choices
        legend="Node"
        options={options.nodes}
        chosen={draft.nodes}
        counts={counts.nodes}
        onChange={(nodes) => onDraft({ ...draft, nodes })}
      />
    </form>
  )
}

/**
 * The Filter devices sheet: one lease class, any types and any nodes, each
 * with the number of devices it would show. It drafts from the address's
 * filter each time it opens, follows the devices while they change, and
 * tells the page nothing until "Show N devices".
 */
export function FilterSheet({
  open,
  devices,
  filter,
  onApply,
  onClose,
}: {
  open: boolean
  /** Every shared device, unfiltered. */
  devices: readonly EngineDevice[]
  /** The filter the address holds. */
  filter: DeviceFilter
  onApply: (filter: DeviceFilter) => void
  onClose: () => void
}): JSX.Element {
  const formId = useId()
  const chosen = useRef<HTMLButtonElement>(null)
  const [state, setState] = useState({
    open: false,
    /** How often it has opened: each opening draws its options afresh. */
    opening: 0,
    draft: filter,
    offered: undefined as FilterOptions | undefined,
  })
  let { draft, offered, opening } = state
  if (open && !state.open) {
    draft = filter
    offered = undefined
    opening += 1
  }
  const options = useMemo(
    () => (open ? offerOptions(devices, draft, offered) : NO_OPTIONS),
    [open, devices, draft, offered],
  )
  if (open !== state.open || (open && options !== state.offered))
    setState({ open, opening, draft, offered: open ? options : undefined })
  const counts = useMemo(
    () => countMatches(open ? devices : [], draft, options),
    [open, devices, draft, options],
  )
  const setDraft = (next: DeviceFilter): void =>
    setState((was) => ({ ...was, draft: next }))
  const nothing = activeCount(draft) === 0
  const show = `Show ${devicesText(counts.total)}`
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Filter devices"
      initialFocus={chosen}
      footer={(close) => (
        <>
          <Button
            variant="plain"
            className="m-formsheet__lead"
            aria-disabled={nothing || undefined}
            onClick={() => {
              if (!nothing) setDraft(NO_FILTER)
            }}
          >
            Reset
          </Button>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form={formId}>
            <Resize axis="width">
              <span key={show} className="m-arrive">
                {show}
              </span>
            </Resize>
          </Button>
        </>
      )}
    >
      <FilterForm
        key={opening}
        id={formId}
        draft={draft}
        options={options}
        counts={counts}
        chosenRef={chosen}
        onDraft={setDraft}
        onSubmit={() => onApply(draft)}
      />
    </Sheet>
  )
}
