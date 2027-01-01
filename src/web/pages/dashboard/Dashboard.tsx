// Projects & apps (DESIGN-LANGUAGE.md §14, screen-01-dashboard): the tiles,
// the platform pills and the app-ID filter, each project's card with its
// latest commit and app IDs with their builds (or, for a project with no
// app IDs, its latest runs), and the aside (the queue, the master's
// workers, the latest builds), each row opening its run. The queue and the
// run chips stay current from /live. While the Apple ID for Xcode downloads
// needs a sign-in, an administrator has a warning above the tiles. What
// changes while the page is open moves: rows, cards and chips grow in and
// collapse, and a value fades into the next.
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  asDashboardData,
  asQueue,
  DASHBOARD_PATH,
  platformNames,
  type DashboardData,
  type ProjectCard,
  type QueueEntry,
} from '../../../shared/api/index.js'
import {
  bytes,
  duration,
  relativeTime,
  shortAge,
} from '../../../shared/format.js'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { useResource } from '../../hooks/useResource.js'
import { useInvalidations, useLive } from '../../live/LiveProvider.js'
import { useRunStatuses } from '../../live/useRunStatuses.js'
import { useProfile } from '../../profile/NodeProfile.js'
import { Banner } from '../../ui/Banner.js'
import { Count } from '../../ui/Badge.js'
import { cx } from '../../ui/cx.js'
import { Button, ButtonLink } from '../../ui/Button.js'
import { Chip } from '../../ui/Chip.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { FilterPills } from '../../ui/FilterPills.js'
import { Resize, Reveal, showsEmpty } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import { platformLook } from '../../ui/platform.js'
import { Stale } from '../../ui/Stale.js'
import { MoreChip, PlatformChip, RunChip } from '../../ui/RunChip.js'
import { Skeleton } from '../../ui/Skeleton.js'
import { StatTile, Gauge, Meter } from '../../ui/StatTile.js'
import {
  readState,
  Shifting,
  StatePill,
  SwapText,
} from '../admin/nodes/parts.js'
import { useRows } from './rows.js'

/** How many chips an app ID's row, or a project's latest runs, stack before "+N more". */
export const BUILD_CHIPS = 3

/** The latest status /live sent for each run it has spoken of. */
type Statuses = Readonly<Record<string, string>>

/** A run a chip shows, with its status as of the answer. */
interface WatchedRun {
  id: string
  status?: string | undefined
}

const runHref = (id: string): string => `/runs/${encodeURIComponent(id)}`
const projectHref = (slug: string): string =>
  `/projects/${encodeURIComponent(slug)}`
const appHref = (project: string, app: string): string =>
  `${projectHref(project)}/apps/${encodeURIComponent(app)}`

/**
 * The pressed platform pill: the address's, so a choice shows at once while
 * its answer loads. None is All; one the pills do not offer presses none,
 * since the read still filters on it.
 */
function chosenPlatform(params: URLSearchParams): string {
  const asked = params.get('platform')
  return asked == null || asked === '' ? 'all' : asked
}

/** The dashboard's read for the page's filter. */
export function dashboardPath(params: URLSearchParams): string {
  const query = new URLSearchParams()
  const platform = params.get('platform')
  const project = params.get('project')
  if (project != null && project !== '') query.set('project', project)
  if (platform != null && platform !== '') query.set('platform', platform)
  const text = query.toString()
  return text === '' ? DASHBOARD_PATH : `${DASHBOARD_PATH}?${text}`
}

/**
 * The run chips a project's card shows: a run the queue names that the
 * card has no chip for takes the front, in place of its branch's chip.
 */
export function withQueued(
  card: ProjectCard,
  queue: readonly QueueEntry[],
): ProjectCard['runs'] {
  let runs = [...card.runs]
  for (const entry of queue) {
    if (entry.project !== card.slug) continue
    if (runs.some((run) => run.id === entry.job)) continue
    runs = [
      {
        id: entry.job,
        branch: entry.branch,
        number: entry.number,
        status: entry.status === 'queued' ? 'queued' : 'running',
        workflow: entry.workflow,
      },
      ...runs.filter((run) => run.branch !== entry.branch),
    ]
  }
  return runs
}

/**
 * Whether an app ID matches the filter field's text, by its ID or name;
 * every app of a project whose name matches does.
 */
export function filterApps(
  card: ProjectCard,
  text: string,
): ProjectCard['apps'] | undefined {
  const needle = text.trim().toLowerCase()
  if (needle === '') return card.apps
  if (
    card.name.toLowerCase().includes(needle) ||
    card.slug.toLowerCase().includes(needle)
  )
    return card.apps
  const apps = card.apps.filter(
    (app) =>
      app.slug.toLowerCase().includes(needle) ||
      app.name.toLowerCase().includes(needle),
  )
  return apps.length === 0 ? undefined : apps
}

/** The runs whose chips an app ID's row shows, as the answer has them. */
const runsOfApp = (app: ProjectCard['apps'][number]): WatchedRun[] =>
  app.builds
    .slice(0, BUILD_CHIPS)
    .flatMap((build) =>
      build.run == null ? [] : [{ id: build.run, status: build.status }],
    )

/** The runs whose chips a project's card shows. */
const runsOfCard = (
  card: ProjectCard,
  queue: readonly QueueEntry[],
): WatchedRun[] =>
  card.apps.length === 0
    ? withQueued(card, queue).slice(0, BUILD_CHIPS)
    : card.apps.flatMap(runsOfApp)

/** Whether these runs' chips show the same with either of two sets of live statuses. */
const sameStatuses = (
  runs: readonly WatchedRun[],
  was: Statuses,
  now: Statuses,
): boolean =>
  was === now ||
  runs.every(({ id, status }) => (was[id] ?? status) === (now[id] ?? status))

/** The four tiles. */
const Tiles = memo(function Tiles({
  data,
}: {
  data: DashboardData
}): JSX.Element {
  const { tiles, counts } = data
  const rate = tiles.successRate == null ? undefined : tiles.successRate * 100
  const [storage, unit] = bytes(tiles.storage).split(' ')
  const filtered = data.filter.platform != null || data.filter.project != null
  const names = data.projects.map((card) => card.slug)
  return (
    <section className="m-tiles" aria-label="Summary">
      <StatTile
        label="Projects"
        icon="folder"
        value={<Shifting value={tiles.projects} />}
        foot={
          !filtered && names.length > 0 ? (
            <SwapText
              text={`${names.slice(0, 3).join(', ')}${
                names.length > 3 ? ` +${names.length - 3}` : ''
              }`}
              className="m-t-mono-sm m-wrap-any"
            />
          ) : undefined
        }
      />
      <StatTile
        label="App IDs"
        icon="apps"
        value={<Shifting value={tiles.apps} />}
      >
        <Meter
          parts={platformNames.map((key) => ({
            label: platformLook(key).name,
            value: counts[key],
            series: platformLook(key).series,
          }))}
        />
      </StatTile>
      <StatTile
        label="Success rate"
        value={<Shifting value={rate == null ? '—' : `${rate.toFixed(1)}%`} />}
        foot={
          <SwapText
            text={
              tiles.finished === 0
                ? 'No finished runs in 30 days'
                : `${tiles.finished} ${tiles.finished === 1 ? 'run' : 'runs'} in 30 days`
            }
          />
        }
        gauge={
          <Resize>
            <div key={rate?.toFixed(1) ?? ''} className="m-arrive">
              {rate == null ? (
                <Icon name="speed" className="m-stat__icon" />
              ) : (
                <Gauge
                  percent={rate}
                  label={`${rate.toFixed(1)} percent of finished runs succeeded`}
                />
              )}
            </div>
          </Resize>
        }
      />
      <StatTile
        label="Artifact storage"
        icon="storage"
        value={<Shifting value={storage!} />}
        unit={<Shifting value={unit!} />}
        foot={<span>Builds and run artifacts</span>}
      />
    </section>
  )
})

/**
 * An app ID's builds or a project's runs as a stack of chips, each growing
 * in and collapsing, with the words for none and "+N more" after the last.
 */
function ChipStack<T>({
  items,
  keyOf,
  chip,
  none,
  more,
}: {
  items: readonly T[]
  keyOf: (item: T) => string
  chip: (item: T) => JSX.Element
  /** What stands for no chips. */
  none: string
  /** The rest, when there are more than the stack shows. */
  more: { count: number; to: string; name: string } | undefined
}): JSX.Element {
  const { list, rows } = useRows(items, keyOf)
  return (
    <div className="m-runchips m-runchips--stack" ref={list}>
      <Reveal open={showsEmpty(rows, items.length)}>
        <span className="m-t-callout m-secondary">{none}</span>
      </Reveal>
      {rows.map(({ key, item, present, onClosed, name }) => (
        <Reveal key={key} open={present} onClosed={onClosed} reach>
          <div data-row={name}>{chip(item)}</div>
        </Reveal>
      ))}
      <Reveal open={more != null} reach>
        {more != null && <MoreChip {...more} />}
      </Reveal>
    </div>
  )
}

/** A panel's row, a link when it opens a run: one that gains or loses its link cross-fades whole. */
function PanelRow({
  to,
  compact = false,
  children,
}: {
  to: string | undefined
  compact?: boolean
  children: ReactNode
}): JSX.Element {
  const className = cx('m-list__row', compact && 'm-list__row--compact')
  return (
    <Resize>
      <div key={to == null ? 'plain' : 'link'} className="m-arrive">
        {to == null ? (
          <div className={className}>{children}</div>
        ) : (
          <Link to={to} className={className}>
            {children}
          </Link>
        )}
      </div>
    </Resize>
  )
}

/** A panel's rows, each growing in and collapsing, or the line for none. */
function PanelRows<T>({
  items,
  keyOf,
  row,
  none,
}: {
  items: readonly T[]
  keyOf: (item: T) => string | number
  row: (item: T) => JSX.Element
  none: string
}): JSX.Element {
  const { list, rows } = useRows(items, keyOf)
  return (
    <>
      <Reveal open={showsEmpty(rows, items.length)}>
        <div className="m-card__body">
          <p className="m-t-callout m-secondary">{none}</p>
        </div>
      </Reveal>
      {rows.length > 0 && (
        <ul className="m-list m-nodes__rows" ref={list}>
          {rows.map(({ key, item, present, onClosed, name }) => (
            <li key={key} data-row={name}>
              <Reveal open={present} onClosed={onClosed} reach>
                {row(item)}
              </Reveal>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

interface AppRowProps {
  project: string
  app: ProjectCard['apps'][number]
  now: number
  statuses: Statuses
}

/**
 * One app ID's row: its ID, name and platforms, and each branch's latest
 * build. A run's new status draws again only the rows that show that run.
 */
const AppRow = memo(function AppRow({
  project,
  app,
  now,
  statuses,
}: AppRowProps): JSX.Element {
  const href = appHref(project, app.slug)
  const more = Math.max(app.builds.length, app.branches) - BUILD_CHIPS
  const first = app.platforms[0]
  const icon = first == null ? 'apps' : platformLook(first).icon
  return (
    <div className="m-approw">
      <span className="m-glyphbox">
        <Resize axis="width">
          <Icon key={icon} name={icon} className="m-arrive" />
        </Resize>
      </span>
      <span className="m-list__main">
        <Link to={href} className="m-t-mono m-approw__id">
          {app.slug}
        </Link>
        <SwapText text={app.name} className="m-list__sub" />
        <Resize className="m-list__extra">
          <div
            key={app.platforms.join()}
            className="m-row m-approw__platforms m-arrive"
          >
            {app.platforms.map((platform) => (
              <PlatformChip key={platform} platform={platform} />
            ))}
          </div>
        </Resize>
      </span>
      <ChipStack
        items={app.builds.slice(0, BUILD_CHIPS)}
        keyOf={(build) => build.branch}
        chip={(build) => {
          const status =
            build.run == null
              ? build.status
              : (statuses[build.run] ?? build.status)
          return (
            <RunChip
              build
              branch={build.branch}
              number={build.buildNumber}
              age={shortAge(build.at, now)}
              {...(status == null ? {} : { status })}
              {...(build.run == null ? {} : { to: runHref(build.run) })}
            />
          )
        }}
        none="No builds yet"
        more={
          more > 0
            ? {
                count: more,
                to: href,
                name: `${more} more branches of ${app.slug}`,
              }
            : undefined
        }
      />
    </div>
  )
}, sameAppRow)

function sameAppRow(was: AppRowProps, now: AppRowProps): boolean {
  return (
    was.project === now.project &&
    was.app === now.app &&
    was.now === now.now &&
    sameStatuses(runsOfApp(now.app), was.statuses, now.statuses)
  )
}

interface ProjectCardProps {
  card: ProjectCard
  /** Those of its app IDs that the filter leaves. */
  apps: ProjectCard['apps']
  queue: readonly QueueEntry[]
  now: number
  statuses: Statuses
}

/** A project's card, drawn again only for what it shows. */
const ProjectCardView = memo(function ProjectCardView({
  card,
  apps,
  queue,
  now,
  statuses,
}: ProjectCardProps): JSX.Element {
  const runs = withQueued(card, queue)
  const moreRuns = runs.length - BUILD_CHIPS
  const appRows = useRows(apps, (app) => app.id)
  const latest = card.latest
  const message =
    latest == null || latest.description === ''
      ? 'No description'
      : latest.description
  const runsPath = `${projectHref(card.slug)}/runs`
  const runsLink = (
    <Link to={runsPath} className="m-t-subhead">
      Runs and builds
    </Link>
  )
  return (
    <article
      className="m-card"
      id={`project-${card.slug}`}
      aria-labelledby={`project-${card.slug}-title`}
    >
      <header className="m-card__header m-card__header--top">
        <span className="m-glyphbox m-glyphbox--accent">
          <Icon name="folder" />
        </span>
        <div className="m-list__main">
          <Link to={projectHref(card.slug)} className="m-project__link">
            <Resize>
              <div
                key={JSON.stringify([card.name, card.defaultBranch])}
                className="m-row m-arrive"
              >
                <h2 className="m-t-title2" id={`project-${card.slug}-title`}>
                  {card.name}
                </h2>
                {card.defaultBranch != null && (
                  <Chip kind="mono" title="Default branch">
                    <span className="m-sr">Default branch</span>{' '}
                    {card.defaultBranch}
                  </Chip>
                )}
              </div>
            </Resize>
          </Link>
          <Resize className="m-list__extra">
            <div
              key={card.repository ?? ''}
              className="m-t-mono-sm m-secondary m-wrap-any m-arrive"
            >
              {card.repository}
            </div>
          </Resize>
        </div>
        {card.webhook != null && (
          // Its words take a second line where a phone's large text needs one.
          <Resize className="m-project__hook">
            <StatePill
              quiet
              status={card.webhook ? 'active' : 'not_set_up'}
              label={card.webhook ? 'Webhook active' : 'Webhook not set up'}
            />
          </Resize>
        )}
      </header>
      <Reveal open={latest != null}>
        {latest != null && (
          <div
            className={cx(
              'm-card__body',
              card.apps.length === 0 && 'm-card__body--before',
            )}
          >
            <Resize>
              <div
                key={`${latest.commit} ${message}`}
                className="m-well m-commit m-arrive"
              >
                <span className="m-commit__sha" title={latest.commit}>
                  {latest.commit.slice(0, 8)}
                </span>
                <span className="m-commit__msg">{message}</span>
                <span className="m-commit__time">
                  <Shifting value={relativeTime(latest.at, now)} />
                </span>
              </div>
            </Resize>
          </div>
        )}
      </Reveal>
      <Resize>
        {card.apps.length === 0 ? (
          // A project that builds no app ID shows its latest runs instead.
          <div
            key="runs"
            className="m-card__body m-stack m-stack--tight m-arrive"
          >
            <div className="m-row m-row--between">
              <h3 className="m-t-eyebrow">Latest runs</h3>
              {runsLink}
            </div>
            <ChipStack
              items={runs.slice(0, BUILD_CHIPS)}
              keyOf={(run) => run.id}
              chip={(run) => (
                <RunChip
                  branch={run.branch}
                  number={run.number}
                  status={statuses[run.id] ?? run.status}
                  to={runHref(run.id)}
                />
              )}
              none="No runs yet."
              more={
                moreRuns > 0
                  ? {
                      count: moreRuns,
                      to: runsPath,
                      name: `${moreRuns} more runs of ${card.name}`,
                    }
                  : undefined
              }
            />
          </div>
        ) : (
          <div key="apps" className="m-arrive">
            <div className="m-card__section m-row m-row--between">
              <h3 className="m-t-eyebrow">
                App IDs <Count count={apps.length} live />
              </h3>
              {runsLink}
            </div>
            <ul
              className="m-list"
              aria-label={`${card.name} app IDs`}
              ref={appRows.list}
            >
              {appRows.rows.map(({ key, item, present, onClosed, name }) => (
                <li key={key} data-row={name}>
                  <Reveal open={present} onClosed={onClosed} reach>
                    <AppRow
                      project={card.slug}
                      app={item}
                      now={now}
                      statuses={statuses}
                    />
                  </Reveal>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Resize>
    </article>
  )
}, sameProjectCard)

function sameProjectCard(
  was: ProjectCardProps,
  now: ProjectCardProps,
): boolean {
  return (
    was.card === now.card &&
    was.now === now.now &&
    // Only a card with no app IDs shows runs, which the queue adds to.
    (was.queue === now.queue || now.card.apps.length > 0) &&
    was.apps.length === now.apps.length &&
    was.apps.every((app, at) => app === now.apps[at]) &&
    sameStatuses(runsOfCard(now.card, now.queue), was.statuses, now.statuses)
  )
}

/** The projects' cards, each growing in and collapsing as the filter or a read brings or takes it, or that none match. */
function ProjectCards({
  shown,
  none,
  queue,
  now,
  statuses,
}: {
  shown: ReadonlyArray<{ card: ProjectCard; apps: ProjectCard['apps'] }>
  /** What to do about there being none, when something can be done. */
  none: string | undefined
  queue: readonly QueueEntry[]
  now: number
  statuses: Statuses
}): JSX.Element {
  const { list, rows } = useRows(shown, ({ card }) => card.id)
  return (
    <div className="m-stack m-stack--lg" ref={list}>
      <Reveal open={showsEmpty(rows, shown.length)} unclipped>
        <section className="m-card">
          <EmptyState icon="folder" title="No projects match.">
            {none}
          </EmptyState>
        </section>
      </Reveal>
      {rows.map(({ key, item, present, onClosed, name }) => (
        <Reveal key={key} open={present} onClosed={onClosed} unclipped>
          <div data-row={name}>
            <ProjectCardView
              card={item.card}
              apps={item.apps}
              queue={queue}
              now={now}
              statuses={statuses}
            />
          </div>
        </Reveal>
      ))}
    </div>
  )
}

/** A panel of the aside, with its title and what it holds. */
function Panel({
  icon,
  title,
  end,
  children,
}: {
  icon: Parameters<typeof Icon>[0]['name']
  title: string
  end?: JSX.Element
  children: JSX.Element
}): JSX.Element {
  return (
    <section className="m-card" aria-label={title}>
      <header className="m-card__header">
        <div className="m-card__title">
          <Icon name={icon} />
          <h2 className="m-t-title3">{title}</h2>
        </div>
        {end}
      </header>
      {children}
    </section>
  )
}

/** One stage of the queue: its run, how long it has run and how far it is. */
function QueueRow({ entry }: { entry: QueueEntry }): JSX.Element {
  const percent =
    entry.progress == null ? undefined : Math.round(entry.progress * 100)
  return (
    <Link to={runHref(entry.job)} className="m-list__row m-queue__entry">
      <div className="m-row m-row--between">
        <span className="m-t-mono m-queue__name">
          {entry.project} · {entry.stage}
        </span>
        <StatePill quiet status={entry.status} />
      </div>
      <span className="m-t-subhead m-secondary">
        Run {entry.number}
        {entry.workflow === 'build' ? '' : ` · ${entry.workflow}`} ·{' '}
        <span className="m-t-mono-sm">{entry.branch}</span>
        {/* A no-break space: a plain one at its start would not be drawn. */}
        <Shifting
          value={
            entry.elapsed == null ? '' : `\u00a0· ${duration(entry.elapsed)}`
          }
        />
      </span>
      <Resize>
        <div
          key={percent == null ? 'none' : 'bar'}
          className="m-queue__bar m-arrive"
        >
          {percent != null && (
            <div
              className="m-progress"
              role="progressbar"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`${entry.stage}, about ${percent}% of its usual time`}
            >
              <span
                className="m-progress__running"
                style={{ transform: `translateX(${percent - 100}%)` }}
              />
            </div>
          )}
        </div>
      </Resize>
    </Link>
  )
}

/** The queue: running stages, then queued ones, with their progress. */
export const QueuePanel = memo(function QueuePanel({
  queue,
}: {
  queue: readonly QueueEntry[]
}): JSX.Element {
  const running = queue.filter((entry) => entry.status === 'running').length
  return (
    <Panel
      icon="hourglass_top"
      title="Queue"
      end={
        <span className="m-count">
          <Shifting value={running} /> running
        </span>
      }
    >
      <PanelRows
        items={queue}
        keyOf={(entry) => `${entry.job}-${entry.stage}`}
        row={(entry) => <QueueRow entry={entry} />}
        none="Nothing is running."
      />
    </Panel>
  )
})

/** The master's workers. */
const WorkersPanel = memo(function WorkersPanel({
  nodes,
  link,
}: {
  nodes: NonNullable<DashboardData['nodes']>
  link: boolean
}): JSX.Element {
  return (
    <Panel
      icon="dns"
      title="Worker nodes"
      {...(link
        ? {
            end: (
              <Link className="m-t-subhead" to="/nodes">
                Nodes
              </Link>
            ),
          }
        : {})}
    >
      <PanelRows
        items={nodes}
        keyOf={(node) => node.name}
        row={(node) => (
          // A busy node opens the run it is working on.
          <PanelRow
            compact
            to={node.run == null ? undefined : runHref(node.run)}
          >
            <span className="m-list__main">
              <span className="m-t-mono m-queue__name">{node.name}</span>
              <SwapText
                text={node.detail}
                className="m-list__sub m-t-mono-sm"
              />
            </span>
            <StatePill quiet status={node.status} />
          </PanelRow>
        )}
        none="No nodes are linked."
      />
    </Panel>
  )
})

/** The latest published builds. */
const BuildsPanel = memo(function BuildsPanel({
  builds,
  now,
}: {
  builds: DashboardData['builds']
  now: number
}): JSX.Element {
  return (
    <Panel icon="deployed_code" title="Recent builds">
      <PanelRows
        items={builds}
        keyOf={(build) => build.id}
        row={(build) => (
          // A build opens the run that published it, while that run is kept.
          <PanelRow to={build.run == null ? undefined : runHref(build.run)}>
            <span className="m-list__main">
              <span className="m-t-mono m-queue__name">
                {build.app} {build.version}{' '}
                <span className="m-tertiary">({build.buildNumber})</span>
              </span>
              <span className="m-row m-t-subhead m-secondary">
                <PlatformChip platform={build.platform} />
                <span className="m-t-mono-sm">{build.branch}</span>
                <span className="m-builds__age">
                  · {bytes(build.size)} ·{' '}
                  <Shifting value={relativeTime(build.at, now)} />
                </span>
              </span>
            </span>
          </PanelRow>
        )}
        none="No builds yet."
      />
    </Panel>
  )
})

/** The page while its first read is under way: shaped like the page. */
function Loading(): JSX.Element {
  return (
    <div className="m-stack" role="status" aria-label="Loading projects">
      <div className="m-tiles">
        {[0, 1, 2, 3].map((n) => (
          <div key={n} className="m-card m-stat">
            <Skeleton width="40%" height="0.75rem" />
            <Skeleton width="30%" height="2rem" />
          </div>
        ))}
      </div>
      <Skeleton width="min(20rem, 100%)" height="2.5rem" pill />
      <div className="m-card m-card__body m-stack">
        <Skeleton width="50%" height="1.5rem" />
        <Skeleton height="2.5rem" />
        <Skeleton width="70%" />
      </div>
    </div>
  )
}

/** Projects & apps. */
export function DashboardPage({
  crumbs,
}: {
  crumbs?: Array<{ label: string; to?: string }>
}): JSX.Element {
  const { session, nav, status } = useShell()
  const profile = useProfile()
  const [params, setParams] = useSearchParams()
  const path = dashboardPath(params)
  const read = useResource(path, asDashboardData, {
    invalidatedBy: ['queue'],
    keepAcrossQuery: true,
  })
  const invalidations = useInvalidations()
  const [text, setText] = useState('')
  const [live, setLive] = useState<QueueEntry[] | undefined>()
  const [announcement, setAnnouncement] = useState('')
  const first = useRef(true)
  const data = read.data
  // From the shell's status, which /live keeps current: the queue need not change.
  const appleNotice = status?.appleNotice

  // A new answer has the queue as of its read.
  useEffect(() => setLive(undefined), [data])

  const onQueue = useCallback(
    (frame: { event: string; data?: unknown }) => {
      if (frame.event !== 'queue') return
      let entries: QueueEntry[]
      try {
        entries = asQueue(frame.data)
      } catch {
        return
      }
      setLive(entries)
      // The first frame is the queue as the page subscribed; later ones change it.
      if (first.current) {
        first.current = false
        return
      }
      const running = entries.filter((entry) => entry.status === 'running')
      setAnnouncement(
        entries.length === 0
          ? 'Nothing is running'
          : `${running.length} running, ${entries.length - running.length} queued`,
      )
      invalidations.invalidate('queue')
    },
    [invalidations],
  )
  useLive('dashboard-queue', { subscribe: 'queue' }, onQueue)

  const queue = live ?? data?.queue ?? []
  const statuses = useRunStatuses(
    useMemo(
      () => (data?.projects ?? []).flatMap((card) => runsOfCard(card, queue)),
      [data, queue],
    ),
  )

  const setFilter = (name: 'platform' | 'project', value?: string): void => {
    const next = new URLSearchParams(params)
    if (value == null || value === '') next.delete(name)
    else next.set(name, value)
    setParams(next)
  }

  const canAdd =
    profile.role === 'master' && session.permissions.includes('projects.change')
  // Ages are as of the latest answer, which every change of the queue asks for
  // anew, so neither a live event nor typing in the filter draws again a row
  // it does not change.
  const now = useMemo(() => Date.now(), [data])
  const shown =
    data?.projects.flatMap((card) => {
      const apps = filterApps(card, text)
      return apps == null ? [] : [{ card, apps }]
    }) ?? []
  const project = data?.filter.project

  return (
    <Page
      crumbs={crumbs ?? [{ label: 'Projects & apps' }]}
      title="Projects & apps"
      description="Every project’s app IDs, their latest builds and runs."
      {...(canAdd
        ? {
            actions: (
              <ButtonLink variant="primary" icon="add" to="/projects/new">
                Add project
              </ButtonLink>
            ),
          }
        : {})}
    >
      <p className="m-sr" role="status" aria-live="polite">
        {announcement}
      </p>
      <Resize>
        <div key={readState(read)} className="m-swap">
          {data != null ? (
            <>
              <Reveal open={appleNotice != null} reach>
                {appleNotice != null && (
                  <Banner
                    tone="warning"
                    title="Apple ID for Xcode downloads"
                    actions={
                      <ButtonLink
                        variant="secondary"
                        size="sm"
                        to="/settings#apple-session"
                      >
                        Open Settings
                      </ButtonLink>
                    }
                  >
                    <SwapText text={appleNotice} />
                  </Banner>
                )}
              </Reveal>
              <Stale stale={read.stale}>
                <Tiles data={data} />
              </Stale>
              <Resize>
                <div className="m-row m-row--between">
                  <div className="m-row">
                    <FilterPills
                      label="Platform"
                      value={chosenPlatform(params)}
                      onChange={(key) =>
                        setFilter('platform', key === 'all' ? undefined : key)
                      }
                      options={(['all', ...platformNames] as const)
                        .filter((key) => key === 'all' || data.counts[key] > 0)
                        .map((key) => ({
                          key,
                          label: key === 'all' ? 'All' : platformLook(key).name,
                          count: data.counts[key],
                        }))}
                    />
                    <span
                      className="m-dashboard__project"
                      data-open={project == null ? undefined : ''}
                    >
                      <Resize axis="width">
                        <span key={project ?? ''} className="m-arrive">
                          {project != null && (
                            <button
                              type="button"
                              className="m-chip m-chip--accent m-chip--remove"
                              onClick={() => setFilter('project')}
                              aria-label={`Show every project, not only ${project}`}
                            >
                              <Icon name="folder" />
                              {data.projects[0]?.name ?? project}
                              <Icon name="close" />
                            </button>
                          )}
                        </span>
                      </Resize>
                    </span>
                  </div>
                  <div className="m-affix m-dashboard__filter">
                    <Icon name="search" />
                    <input
                      className="m-input"
                      type="search"
                      placeholder="Filter app IDs"
                      aria-label="Filter app IDs"
                      value={text}
                      onChange={(event) => setText(event.target.value)}
                    />
                  </div>
                </div>
              </Resize>
              <Stale stale={read.stale}>
                <div className="m-split">
                  <ProjectCards
                    shown={shown}
                    none={
                      data.projects.length === 0 && text === ''
                        ? undefined
                        : 'Clear the filter or choose another platform.'
                    }
                    queue={queue}
                    now={now}
                    statuses={statuses}
                  />
                  <aside className="m-stack" aria-label="Cluster activity">
                    <QueuePanel queue={queue} />
                    {data.nodes != null && (
                      <WorkersPanel
                        nodes={data.nodes}
                        link={nav.some((entry) => entry.key === 'nodes')}
                      />
                    )}
                    <BuildsPanel builds={data.builds} now={now} />
                  </aside>
                </div>
              </Stale>
            </>
          ) : read.error != null ? (
            <section className="m-card">
              <EmptyState
                icon="error"
                tone="danger"
                title="Projects & apps could not be read"
                actions={
                  <Button
                    variant="secondary"
                    icon="refresh"
                    onClick={read.reload}
                  >
                    Retry
                  </Button>
                }
                detail={
                  <SwapText text={read.error.message}>
                    <p>{read.error.message}</p>
                  </SwapText>
                }
              />
            </section>
          ) : (
            <Loading />
          )}
        </div>
      </Resize>
    </Page>
  )
}
