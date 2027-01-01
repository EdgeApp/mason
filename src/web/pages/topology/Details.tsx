// One object's details, in a pane beside the map, or a sheet under it on a
// narrow window: what it needs, its lease, its load and its facts, what is
// under it, and the page that has more. They read nothing of their own, and
// stay, saying so, when the object leaves the cluster.
import {
  Fragment,
  memo,
  useMemo,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react'
import type { CloudBudget, Topology } from '../../../shared/api/index.js'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import type { Permission } from '../../../shared/permissions.js'
import { navItem } from '../../profile/navigation.js'
import { ButtonLink } from '../../ui/Button.js'
import { Resize, Reveal, useLeaving } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import { LoadGraph, LoadKeys } from '../../ui/LoadGraph.js'
import { PlatformMark } from '../../ui/PlatformMark.js'
import { SidePane } from '../../ui/SidePane.js'
import { Skeleton } from '../../ui/Skeleton.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { Cpu, Memory, monitorFigures, Network } from '../admin/nodes/monitor.js'
import { SwapText } from '../admin/nodes/parts.js'
import { BudgetBar } from '../admin/nodes/poolProviders.js'
import { reservedFor, timeLeft } from '../testDevices/DevicesTab.js'
import { KINDS, type Kind, type MapObject } from './model.js'
import { Picture } from './pictures.js'
import {
  factsOf,
  holdsOf,
  isComingUp,
  placeOf,
  spentBy,
  titleOf,
  warningOf,
  type Fact,
  type Place,
  type Subject,
} from './subject.js'
import type { Names, TopologyRead } from './useTopology.js'

/** What is under an object, by kind, in the order it is listed. */
const GROUPS: ReadonlyArray<{ title: string; kinds: readonly Kind[] }> = [
  { title: 'Nodes', kinds: ['node'] },
  { title: 'Hosts', kinds: ['host'] },
  { title: 'Cloud accounts', kinds: ['account'] },
  { title: 'Devices', kinds: ['device'] },
  { title: 'Browser pools', kinds: ['browserPool', 'browsers'] },
  { title: 'VM pools', kinds: ['vmPool'] },
  { title: 'Pool machines', kinds: ['machine'] },
  { title: 'Temporary VMs', kinds: ['vm'] },
  { title: 'Browsers in use', kinds: ['browser'] },
]

const NO_READ = 'Could not be read'

/** An object's picture on its plate, with its system's mark. */
function Plate({
  object,
  size,
}: {
  object: MapObject
  size: number
}): JSX.Element {
  return (
    <Resize axis="width">
      <span
        key={`${object.picture} ${object.mark ?? ''}`}
        className="m-arrive m-details__plate"
        style={{ width: size, height: size }}
      >
        <Picture name={object.picture} size={Math.round(size * 0.72)} />
        {object.mark != null && (
          <span className="m-topology__system">
            <PlatformMark name={object.mark} />
          </span>
        )}
      </span>
    </Resize>
  )
}

const State = ({
  object: { state },
  quiet = false,
  gone = false,
}: {
  object: MapObject
  quiet?: boolean
  gone?: boolean
}): JSX.Element => {
  const shown = gone ? undefined : state
  return (
    // None is drawn too, so that the last one fades out as its room closes.
    <Resize axis="width">
      <span key={shown?.word ?? ''} className="m-arrive">
        {shown != null && (
          <StatusPill
            status={shown.status}
            label={shown.word}
            icon={shown.icon}
            quiet={quiet}
          />
        )}
      </span>
    </Resize>
  )
}

/** A part of the details: it grows in with something to say and collapses without. */
function Part({
  open,
  title,
  children,
}: {
  open: boolean
  title?: ReactNode
  children?: ReactNode
}): JSX.Element {
  return (
    <Reveal open={open} reach>
      <section className="m-details__part">
        {title != null && <h3 className="m-t-subhead">{title}</h3>}
        {children}
      </section>
    </Reveal>
  )
}

/** Terms and what they say; another set of terms cross-fades in as the height eases. */
function Terms({
  rows,
}: {
  rows: ReadonlyArray<{ term: string; text: ReactNode }>
}): JSX.Element {
  return (
    <Resize>
      <div className="m-swap" key={rows.map(({ term }) => term).join('\n')}>
        <dl className="m-kv">
          {rows.map(({ term, text }) => (
            <Fragment key={term}>
              <dt>{term}</dt>
              <dd>{text}</dd>
            </Fragment>
          ))}
        </dl>
      </div>
    </Resize>
  )
}

/** A value: another fades in over it. */
function Value({
  value,
  mono = false,
  to,
  onSelect,
}: Omit<Fact, 'term'> & { onSelect: (id: string) => void }): JSX.Element {
  return (
    <SwapText text={value} {...(mono && { className: 'm-t-mono-sm' })}>
      {to == null ? (
        value
      ) : (
        <button
          type="button"
          className="m-details__link"
          onClick={() => onSelect(to)}
        >
          {value}
        </button>
      )}
    </SwapText>
  )
}

/** A line that stands for what is being read, then it, or that it could not be. */
function Awaited({
  value,
  failed,
  label,
}: {
  value: string | undefined
  failed: boolean
  label: string
}): JSX.Element {
  return (
    <Resize>
      <div className="m-swap" key={value ?? (failed ? 'failed' : 'loading')}>
        {value != null ? (
          <span>{value}</span>
        ) : failed ? (
          <span className="m-secondary">{NO_READ}</span>
        ) : (
          <span role="status" aria-label={label}>
            <Skeleton width="8rem" height="1.25rem" />
          </span>
        )}
      </div>
    </Resize>
  )
}

/** Who holds a lease or a reservation. */
function Holder({
  holder,
  names,
}: {
  holder: string
  names: Names
}): JSX.Element {
  return (
    <Awaited
      // The master has no name for some: those are called what they are.
      value={
        Object.hasOwn(names.known, holder)
          ? names.known[holder]
          : names.asked.has(holder)
            ? holder
            : undefined
      }
      failed={names.failed}
      label="Loading the holder’s name"
    />
  )
}

/** A hold in the Devices tab's words: whose, what for, and when. */
const holdRows = (
  { holder, label }: { holder?: string; label?: string },
  names: Names,
  when: { term: string; text: string },
): Array<{ term: string; text: ReactNode }> => [
  ...(holder == null
    ? []
    : [{ term: 'Held by', text: <Holder holder={holder} names={names} /> }]),
  ...(label == null || label === ''
    ? []
    : [{ term: 'For', text: <SwapText text={label} /> }]),
  ...(when.text === ''
    ? []
    : [{ term: when.term, text: <SwapText text={when.text} /> }]),
]

/** The month's spend: the account's own, over every account's against the budget. */
function Budget({
  account,
  budget,
  failed,
}: {
  account: string
  budget: CloudBudget | undefined
  failed: boolean
}): JSX.Element {
  const own = spentBy(account, budget)
  return (
    <>
      <Awaited
        value={
          budget == null
            ? undefined
            : own == null
              ? `$${budget.monthly} a month for all accounts`
              : `${own} spent here this month`
        }
        failed={failed}
        label="Loading the month’s spend"
      />
      <Reveal open={budget?.spent != null}>
        {budget?.spent != null && (
          <div className="m-details__bar">
            <span className="m-t-subhead m-secondary">All accounts</span>
            <BudgetBar money={budget} spent={budget.spent} />
          </div>
        )}
      </Reveal>
    </>
  )
}

/** How busy it is now, and was over the last hour. */
function Load({
  name,
  load,
  offline,
}: {
  name: string
  load: NonNullable<TopologyRead['load']>
  offline: boolean
}): JSX.Element {
  const { data, error, reload } = load
  // The last reading may be from before it went offline.
  const figures =
    offline || error != null || data?.monitor == null
      ? {}
      : monitorFigures(data.monitor)
  return (
    <>
      <dl className="m-details__figures">
        <div>
          <dt>CPU</dt>
          <dd>
            <Cpu figures={figures} />
          </dd>
        </div>
        <div>
          <dt>Memory</dt>
          <dd>
            <Memory figures={figures} />
          </dd>
        </div>
        <div>
          <dt>Network</dt>
          <dd>
            <Network figures={figures} />
          </dd>
        </div>
      </dl>
      <LoadKeys label="Show in the graph" />
      <LoadGraph
        name={name}
        history={data?.history ?? []}
        at={data?.monitor?.at}
        offline={offline}
        loading={data == null && error == null}
        failed={
          error == null ? undefined : { message: error.message, retry: reload }
        }
      />
    </>
  )
}

/** One object under this one, which its row selects. */
const Row = memo(function Row({
  object,
  onSelect,
}: {
  object: MapObject
  onSelect: (id: string) => void
}): JSX.Element {
  return (
    <button
      type="button"
      className="m-list__row m-list__row--compact"
      onClick={() => onSelect(object.id)}
    >
      <Plate object={object} size={32} />
      <span className="m-list__main">
        <SwapText text={object.name} className="m-wrap-any" />
      </span>
      <span className="m-list__end">
        {object.state == null ? (
          <SwapText text={object.detail ?? ''} />
        ) : (
          <State object={object} quiet />
        )}
      </span>
    </button>
  )
})

/** The objects of one sort under this one, with how many there are. */
const Group = memo(function Group({
  title,
  under,
  onSelect,
}: {
  title: string
  under: readonly MapObject[]
  onSelect: (id: string) => void
}): JSX.Element {
  const rows = useLeaving(under, ({ id }) => id)
  const count = useRef(under.length)
  // The last to go leaves with the count it had.
  if (under.length > 0) count.current = under.length
  return (
    <Reveal
      open={under.length > 0}
      reach
      // The list settled closed: the rows that left with it are gone.
      onClosed={() => {
        for (const row of rows) if (!row.present) row.onClosed()
      }}
    >
      <section className="m-details__part">
        <h3 className="m-t-subhead">
          <SwapText text={`${title} (${count.current})`} />
        </h3>
        <ul className="m-list m-details__under">
          {rows.map(({ key, item, present, onClosed }) => (
            <li key={key}>
              <Reveal open={present} onClosed={onClosed} reach>
                <Row object={item} onSelect={onSelect} />
              </Reveal>
            </li>
          ))}
        </ul>
      </section>
    </Reveal>
  )
})

/** Everything the details draw of one object, kept as it last was for one that leaves. */
interface Shown {
  object: MapObject
  subject: Subject
  title: string
  facts: Fact[]
  place: Place | undefined
}

export interface DetailsProps {
  /** The object whose details are open, whether or not it is still there. */
  picked: string | undefined
  objects: readonly MapObject[]
  topology: Topology | undefined
  devices: EngineDevice[] | undefined
  read: Pick<
    TopologyRead,
    'budget' | 'budgetFailed' | 'names' | 'subject' | 'load'
  >
  permissions: readonly Permission[]
  onSelect: (id: string) => void
  onClose: () => void
  /** Where focus goes as they close. */
  returnTo: () => HTMLElement | null | undefined
  surface: RefObject<HTMLElement | null>
}

export function Details({
  picked,
  objects,
  topology,
  devices,
  read,
  permissions,
  onSelect,
  onClose,
  returnTo,
  surface,
}: DetailsProps): JSX.Element {
  const { subject, budget, budgetFailed, names, load } = read
  const now = new Date()
  const object =
    picked == null ? undefined : objects.find(({ id }) => id === picked)
  const last = useRef<Shown | undefined>(undefined)
  const gone = object == null || subject == null
  if (!gone)
    last.current = {
      object,
      subject,
      title: titleOf(
        object,
        objects.find(({ id }) => id === object.parent),
      ),
      facts: factsOf({
        object,
        subject,
        objects,
        topology,
        devices,
        budget,
        now,
      }),
      place: placeOf(subject),
    }
  const shown = last.current
  // Each list as it was while nothing in it can have changed: one may be of hundreds.
  const under = useMemo(() => {
    const all = gone ? [] : objects.filter(({ parent }) => parent === picked)
    return GROUPS.map(({ title, kinds }) => ({
      title,
      objects: all.filter(({ kind }) => kinds.includes(kind)),
    }))
  }, [objects, picked, gone])
  // Another object starts at its top, its old one fading where it was scrolled to.
  useLayoutEffect(() => {
    const body = surface.current?.querySelector('.m-sidepane__body')
    if (body == null || body.scrollTop === 0) return
    const ghost = body.querySelector<HTMLElement>(
      ':scope > .m-resize > [data-ghost]',
    )
    if (ghost != null) ghost.style.top = `${-body.scrollTop}px`
    body.scrollTop = 0
  }, [picked, surface])
  const open = picked != null && shown != null
  const needed = open && !gone ? warningOf(subject, now) : undefined
  const warning = gone
    ? { icon: 'info' as const, text: 'This is no longer in the cluster.' }
    : needed
  const { lease, next } = gone ? {} : holdsOf(subject)
  const page = shown?.place == null ? undefined : navItem(shown.place.page)
  const link =
    !gone && page != null && permissions.includes(page.permission)
      ? shown?.place
      : undefined
  return (
    <SidePane
      open={open}
      onClose={onClose}
      side="right"
      surface={surface}
      returnTo={returnTo}
      lead={shown && <Plate object={shown.object} size={44} />}
      title={shown && <SwapText text={shown.title} />}
      detail={
        shown && (
          <SwapText
            text={KINDS[shown.object.kind]}
            className="m-t-subhead m-secondary"
          />
        )
      }
      aside={shown && <State object={shown.object} gone={gone} />}
    >
      {shown != null && (
        <Resize>
          <div key={picked} className="m-swap m-details">
            <Part open={warning != null}>
              {warning != null && (
                <div className="m-callout" role={gone ? 'status' : undefined}>
                  <Resize axis="width">
                    <span key={warning.icon} className="m-arrive">
                      <Icon name={warning.icon} />
                    </span>
                  </Resize>
                  <div className="m-details__said">
                    <SwapText text={warning.text} />
                  </div>
                </div>
              )}
            </Part>
            <Part open={lease != null} title="Current lease">
              {lease != null && (
                <Terms
                  rows={holdRows(lease, names, {
                    term: 'Time left',
                    text: timeLeft(lease, now),
                  })}
                />
              )}
            </Part>
            {shown.subject.kind === 'account' && (
              <Part open={!gone} title="Budget">
                <Budget
                  account={shown.subject.account.id}
                  budget={budget}
                  failed={budgetFailed}
                />
              </Part>
            )}
            <Part open={!gone && load != null}>
              {load != null && (
                <Load
                  name={shown.title}
                  load={load}
                  offline={shown.object.state?.group === 'offline'}
                />
              )}
            </Part>
            <Part open={!gone && isComingUp(shown.subject)}>
              <p className="m-t-subhead m-secondary">
                No load figures: the machine is not up yet.
              </p>
            </Part>
            <Part open title="Details">
              <Terms
                rows={shown.facts.map(({ term, to, ...fact }) => ({
                  term,
                  text: (
                    <Value
                      {...fact}
                      // What it hung under may have gone with it.
                      {...(objects.some(({ id }) => id === to) && { to })}
                      onSelect={onSelect}
                    />
                  ),
                }))}
              />
            </Part>
            <Part open={next != null} title="Upcoming reservation">
              {next != null && (
                <Terms
                  rows={holdRows(next, names, {
                    term: 'When',
                    text: reservedFor(next, now),
                  })}
                />
              )}
            </Part>
            {under.map(({ title, objects }) => (
              <Group
                key={title}
                title={title}
                under={objects}
                onSelect={onSelect}
              />
            ))}
            <Part open={link != null}>
              {link != null && (
                <div>
                  <ButtonLink to={link.to} variant="secondary" size="sm">
                    {link.label}
                  </ButtonLink>
                </div>
              )}
            </Part>
          </div>
        </Resize>
      )}
    </SidePane>
  )
}
