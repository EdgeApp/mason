import { useRef, useState, type JSX } from 'react'
import { Link } from 'react-router'
import {
  asNotifications,
  NOTIFICATIONS_PATH,
  type NotificationItem,
} from '../../shared/api/index.js'
import { useResource } from '../hooks/useResource.js'
import { Badge } from '../ui/Badge.js'
import { buttonClass } from '../ui/Button.js'
import { EmptyState } from '../ui/EmptyState.js'
import { Resize, Reveal, useLeaving } from '../ui/Grow.js'
import { Icon } from '../ui/Icon.js'
import { Popover } from '../ui/Popover.js'
import { SkeletonText } from '../ui/Skeleton.js'
import { StatusPill } from '../ui/StatusPill.js'

/** "Notifications, 2 need you": the button's name carries the count. */
export const notificationsName = (count: number): string =>
  count === 0
    ? 'Notifications, nothing needs you'
    : `Notifications, ${count} ${count === 1 ? 'needs' : 'need'} you`

/**
 * What an item is about, for its row's key: an approval's run, else its text
 * up to the first `;` without its figures. So a notice whose amounts or
 * threshold change is still the same row.
 */
const subjectOf = (item: NotificationItem): string =>
  item.href ?? item.text.replace(/;.*/s, '').replace(/[\d.,]*\d/g, '')

/** The items with their rows' keys: the subject, and the place among equal ones. */
export function keyedItems(
  items: readonly NotificationItem[],
): Array<{ key: string; item: NotificationItem }> {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const subject = subjectOf(item)
    const place = seen.get(subject) ?? 0
    seen.set(subject, place + 1)
    return { key: `${subject}\n${place}`, item }
  })
}

function Row({ item }: { item: NotificationItem }): JSX.Element {
  const pill =
    item.kind === 'approval' ? (
      <StatusPill status="awaiting_approval" label="Approve" quiet />
    ) : (
      <StatusPill status="unconfirmed" label="Notice" quiet />
    )
  const main = (
    <span className="m-list__main">
      <Resize>
        <div className="m-swap" key={item.text}>
          <span className="m-t-callout">{item.text}</span>
        </div>
      </Resize>
    </span>
  )
  return item.href == null ? (
    <div className="m-list__row">
      {pill}
      {main}
    </div>
  ) : (
    <Link className="m-list__row" to={item.href}>
      {pill}
      {main}
    </Link>
  )
}

/** The rows: one that arrives grows in and one that goes collapses, moving those below. */
function Rows({ items }: { items: readonly NotificationItem[] }): JSX.Element {
  const rows = useLeaving(keyedItems(items), ({ key }) => key)
  return (
    <ul className="m-list m-notices">
      {rows.map(({ key, item: { item }, present, onClosed }) => (
        <li key={key}>
          <Reveal open={present} onClosed={onClosed} reach>
            <Row item={item} />
          </Reveal>
        </li>
      ))}
    </ul>
  )
}

/**
 * The top bar's notifications: a badge counting what needs the viewer, and
 * a popover (a sheet on narrow) listing it from `GET /api/v2/notifications`,
 * refreshed by the shell's live status and on every open. The badge, and the
 * count beside the title, stay drawn and keep their last number while they
 * leave.
 */
export function Notifications(): JSX.Element {
  const [open, setOpen] = useState(false)
  const { data, error, reload } = useResource(
    NOTIFICATIONS_PATH,
    asNotifications,
    {
      invalidatedBy: ['status'],
    },
  )
  const count = data?.length ?? 0
  const last = useRef(1)
  if (count > 0) last.current = count
  const on = count > 0 ? '' : undefined
  const shows =
    data == null
      ? error == null
        ? 'loading'
        : 'error'
      : count === 0
        ? 'empty'
        : 'list'
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      title="Notifications"
      aside={
        <span className="m-iconbadge--live" data-on={on}>
          <Badge
            count={last.current}
            label={count > 0 ? `${count} need you` : undefined}
            live
          />
        </span>
      }
      trigger={
        <button
          type="button"
          className={buttonClass({
            variant: 'plain',
            iconOnly: true,
            className: 'm-iconbadge m-iconbadge--live',
          })}
          data-on={on}
          aria-label={notificationsName(count)}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => {
            if (!open) reload()
            setOpen(!open)
          }}
        >
          <Icon name="notifications" />
          <Badge count={last.current} live />
        </button>
      }
    >
      <Resize>
        <div className="m-swap" key={shows}>
          {shows === 'error' ? (
            <EmptyState icon="error" tone="danger">
              {error?.message}
            </EmptyState>
          ) : shows === 'loading' ? (
            <div className="m-card__body">
              <SkeletonText lines={2} label="Loading notifications" />
            </div>
          ) : shows === 'empty' ? (
            <EmptyState icon="check">Nothing needs you.</EmptyState>
          ) : (
            <Rows items={data ?? []} />
          )}
        </div>
      </Resize>
    </Popover>
  )
}
