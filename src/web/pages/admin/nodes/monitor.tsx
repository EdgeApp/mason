// How busy a machine is, as its monitor last said, for the VMs tab's rows and
// cards and the Nodes page's cards: what a reading's figures say, and the CPU,
// Memory and Network cells that draw them, each a figure with a second line
// under it. A new figure fades in over the old; a second line grows in with
// the first reading and collapses with none. The cells' styles are in
// test-devices.css.
import { Fragment, type JSX, type ReactNode } from 'react'
import type { TestMachineMonitor } from '../../../../shared/api/testMachines.js'
import { bitRate, percent } from '../../../../shared/format.js'
import { cx } from '../../../ui/cx.js'
import { Resize, Reveal } from '../../../ui/Grow.js'
import { LoadStroke } from '../../../ui/LoadGraph.js'
import { Shifting } from './parts.js'

/** A reading's figures, all text, so what shows them renders again only when they change; each is absent while there is none. */
export interface Figures {
  cpu?: string
  cpuName?: string
  /** The load averages over 1, 5 and 15 minutes: `1.9 2.8 2.4`. */
  load?: string
  memory?: string
  memoryName?: string
  disk?: string
  received?: string
  sent?: string
  /** Why the last reading failed. */
  error?: string
}

/** What each load average is over, in the order a reading has them. */
const LOAD_TIMES = ['1 minute', '5 minutes', '15 minutes']

const GB = 2 ** 30

/** Part of a whole as a percentage: `38%`. */
const share = (used: number, total: number): string =>
  `${Math.round(total > 0 ? (used / total) * 100 : 0)}%`

/** What a reading says; `memoryGb` is the machine's memory as it was sold, else the reading's own total. */
export function monitorFigures(
  monitor: TestMachineMonitor,
  memoryGb = Number((monitor.memoryTotalBytes / GB).toFixed(1)),
): Figures {
  const { cpuPercent, receivedKbps, sentKbps } = monitor
  return {
    ...(cpuPercent != null && {
      cpu: percent(cpuPercent),
      cpuName: `CPU ${percent(cpuPercent)}, peak ${percent(monitor.cpuPeakPercent)} in the last 2 minutes`,
    }),
    load: monitor.load.map((value) => value.toFixed(1)).join(' '),
    memory: share(monitor.memoryUsedBytes, monitor.memoryTotalBytes),
    memoryName: `Memory ${(monitor.memoryUsedBytes / GB).toFixed(1)} of ${memoryGb} GB`,
    disk: share(monitor.diskUsedBytes, monitor.diskTotalBytes),
    ...(receivedKbps != null && { received: bitRate(receivedKbps) }),
    ...(sentKbps != null && { sent: bitRate(sentKbps) }),
  }
}

/** A value with a second line under it: a machine's name over its ID, or plain text. */
export function Lines({
  first,
  second,
  name = false,
}: {
  first: ReactNode
  second: ReactNode
  name?: boolean
}): JSX.Element {
  return (
    <span className="m-testdevices__text">
      {name ? (
        <>
          <strong className="m-wrap-any">{first}</strong>
          <code>{second}</code>
        </>
      ) : (
        <>
          <span className="m-wrap-any">{first}</span>
          {second}
        </>
      )}
    </span>
  )
}

/** A second line of `Lines` that comes and goes: it grows in and collapses. */
export function Second({
  shown,
  children,
}: {
  shown: boolean
  children: ReactNode
}): JSX.Element {
  return (
    <Reveal open={shown}>
      <span className="m-list__sub">{children}</span>
    </Reveal>
  )
}

/** A figure, or a dash while there is none: each fades into the next. `name` says it in full. */
export function Figure({
  value,
  name,
  error,
}: {
  value: string | undefined
  name?: string
  /** Why there is none, when the last reading failed. */
  error?: string
}): JSX.Element {
  const label = value == null ? error && 'No reading' : name
  return (
    <Resize axis="width">
      <span
        key={value ?? ''}
        className={cx('m-arrive', value == null && 'm-tertiary')}
        {...(label != null && { role: 'img', 'aria-label': label })}
        title={value == null ? error : undefined}
      >
        {value ?? '—'}
      </span>
    </Resize>
  )
}

/**
 * The load averages on one line, or two where the column is too narrow for
 * them: the height eases from one to the other. Each value fades into its
 * next alone, until one gains or loses a digit: that may wrap the line, so
 * the line is swapped whole, and no value changes lines as it fades.
 */
function Load({ load }: { load: string }): JSX.Element {
  const values = load.split(' ')
  const name = `Load average: ${values
    .map((value, at) => `${value} over ${LOAD_TIMES[at]}`)
    .join(', ')}`
  return (
    <Resize>
      <span
        key={values.map((value) => value.length).join(' ')}
        className="m-testdevices__load"
        role="img"
        aria-label={name}
        title={name}
      >
        {values.map((value, at) => (
          <Fragment key={at}>
            {at > 0 && ' '}
            <Shifting value={value} />
          </Fragment>
        ))}
      </span>
    </Resize>
  )
}

/** The CPU in use, over the load averages. */
export const Cpu = ({ figures }: { figures: Figures }): JSX.Element => (
  <Lines
    first={
      <Figure
        value={figures.cpu}
        name={figures.cpuName}
        error={figures.error}
      />
    }
    second={
      <Second shown={figures.load != null}>
        {figures.load != null && <Load load={figures.load} />}
      </Second>
    }
  />
)

/** The memory in use, over the disk's. */
export const Memory = ({ figures }: { figures: Figures }): JSX.Element => (
  <Lines
    first={
      <Figure
        value={figures.memory}
        name={figures.memoryName}
        error={figures.error}
      />
    }
    second={
      <Second shown={figures.disk != null}>
        Disk <Shifting value={figures.disk ?? ''} />
      </Second>
    }
  />
)

/** What comes in, over what goes out; `strokes` puts each one's line on the load graph beside it. */
export const Network = ({
  figures,
  strokes = false,
}: {
  figures: Figures
  strokes?: boolean
}): JSX.Element => (
  <Lines
    first={
      <>
        {strokes && <LoadStroke line="received" />}
        <Figure
          value={figures.received && `↓ ${figures.received}`}
          name={`Receives ${figures.received}`}
          error={figures.error}
        />
      </>
    }
    second={
      <Second shown={figures.sent != null}>
        {strokes && <LoadStroke line="sent" />}
        <Figure value={`↑ ${figures.sent}`} name={`Sends ${figures.sent}`} />
      </Second>
    }
  />
)
