import { useState, type JSX, type ReactNode } from 'react'
import { Button } from './Button.js'
import { cx } from './cx.js'
import { Resize, Reveal, useLeaving } from './Grow.js'
import { Icon } from './Icon.js'
import type { IconName } from './icons.js'

export type BannerTone = 'danger' | 'warning' | 'info' | 'success'

const ICONS: Record<BannerTone, IconName> = {
  danger: 'error',
  warning: 'warning',
  info: 'info',
  success: 'check_circle',
}

export interface BannerProps {
  tone: BannerTone
  icon?: IconName
  title: ReactNode
  /** One sentence on what it means. */
  children?: ReactNode
  /** A mono line: when, which. */
  meta?: ReactNode
  /** Its action: Retry, Reload, Open Backups. */
  actions?: ReactNode
  /** The one-line form, for informational lines. */
  compact?: boolean
  /** Announce it politely when it appears (master unreachable). */
  announce?: boolean
}

/** A condition affecting the page, with what to do about it. */
export function Banner({
  tone,
  icon,
  title,
  children,
  meta,
  actions,
  compact = false,
  announce = false,
}: BannerProps): JSX.Element {
  return (
    <div
      className={cx(
        'm-banner',
        `m-banner--${tone}`,
        compact && 'm-banner--compact',
      )}
      role={announce ? 'status' : undefined}
    >
      <Icon name={icon ?? ICONS[tone]} />
      <div className="m-banner__body">
        <span className="m-banner__title">{title}</span>
        {children != null && (
          <span className="m-t-callout m-secondary">{children}</span>
        )}
        {meta != null && <span className="m-banner__meta">{meta}</span>}
      </div>
      {actions != null && <div className="m-banner__actions">{actions}</div>}
    </div>
  )
}

/** A banner in a stack, with its tone deciding its place. */
export interface BannerItem {
  key: string
  tone: BannerTone
  node: ReactNode
}

const SEVERITY: Record<BannerTone, number> = {
  danger: 0,
  warning: 1,
  info: 2,
  success: 3,
}

/** Most severe first; equal ones keep their order. */
export const bySeverity = (items: BannerItem[]): BannerItem[] =>
  items
    .map((item, n) => ({ item, n }))
    .sort((a, b) => SEVERITY[a.item.tone] - SEVERITY[b.item.tone] || a.n - b.n)
    .map(({ item }) => item)

/** How many banners show before the rest collapse. */
export const SHOWN_BANNERS = 2

interface Expanding {
  expanded: boolean
  setExpanded: (change: (was: boolean) => boolean) => void
}

/** Shows the banners past the first two, or hides them again. */
function MoreNotices({
  hidden,
  expanded,
  setExpanded,
}: Expanding & { hidden: number }): JSX.Element {
  const words = expanded
    ? 'Show fewer notices'
    : `+${hidden} more ${hidden === 1 ? 'notice' : 'notices'}`
  return (
    <Button
      variant="plain"
      size="sm"
      className="m-banners__more"
      aria-expanded={expanded}
      onClick={() => setExpanded((was) => !was)}
    >
      <Resize axis="width">
        <span key={words} className="m-arrive">
          {words}
        </span>
      </Resize>
    </Button>
  )
}

/** The banners over a page's content: each comes, goes and is collapsed in a `Reveal`. */
function OverlayBanners({
  items,
  expanded,
  setExpanded,
}: Expanding & { items: BannerItem[] }): JSX.Element | null {
  const sorted = bySeverity(items)
  const rows = useLeaving(sorted, (item) => item.key)
  const hidden = sorted.length - SHOWN_BANNERS
  const shown = new Set(
    (expanded ? sorted : sorted.slice(0, SHOWN_BANNERS)).map(({ key }) => key),
  )
  // The last count stays on the button while it leaves.
  const more = useLeaving(hidden > 0 ? [hidden] : [], () => 'more')
  if (rows.length === 0) return null
  return (
    <section className="m-banners m-banners--overlay" aria-label="Notices">
      {rows.map(({ key, item, present, onClosed }) => (
        <Reveal
          key={key}
          open={present && shown.has(item.key)}
          onClosed={onClosed}
          unclipped
        >
          {item.node}
        </Reveal>
      ))}
      {more.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed} unclipped>
          <MoreNotices
            hidden={item}
            expanded={expanded}
            setExpanded={setExpanded}
          />
        </Reveal>
      ))}
    </section>
  )
}

/**
 * The page's banners: up to two, most severe first; any more collapse into
 * "+N more notices", which shows them. With `overlay` they lie over the
 * page's content, on a surface of their own: each fades in and out in place,
 * what is below it moving by its height.
 */
export function Banners({
  items,
  overlay = false,
}: {
  items: BannerItem[]
  overlay?: boolean
}): JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  if (overlay)
    return (
      <OverlayBanners
        items={items}
        expanded={expanded}
        setExpanded={setExpanded}
      />
    )
  if (items.length === 0) return null
  const sorted = bySeverity(items)
  const hidden = sorted.length - SHOWN_BANNERS
  const shown =
    expanded || hidden <= 0 ? sorted : sorted.slice(0, SHOWN_BANNERS)
  return (
    <section className="m-banners" aria-label="Notices">
      {shown.map((item) => (
        <div key={item.key} style={{ display: 'contents' }}>
          {item.node}
        </div>
      ))}
      {hidden > 0 && (
        <MoreNotices
          hidden={hidden}
          expanded={expanded}
          setExpanded={setExpanded}
        />
      )}
    </section>
  )
}
