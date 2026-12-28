// The Devices tab's filter as it shows in the card: how many devices match
// (`DeviceCount`, in the header) and the filters that are on, each a chip
// that takes itself off, with "Show all devices" (`FilterChips`, under it).
import type { JSX } from 'react'
import { Button } from '../../ui/Button.js'
import { Chip } from '../../ui/Chip.js'
import { KeyedGroup, Resize, Reveal } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import type { LeaseClass } from './device.js'
import {
  activeCount,
  filterKey,
  NO_FILTER,
  type DeviceFilter,
} from './filter.js'

/** The lease classes as the filter says them. */
export const LEASE_LABELS: Record<LeaseClass, string> = {
  free: 'Free',
  taken: 'Taken',
  unavailable: 'Unavailable',
}

const devices = (count: number): string =>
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
        ? `${shown} of ${devices(total)}`
        : devices(total)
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
