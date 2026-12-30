/** Readings further apart than this say nothing of the time between them. */
export const GAP_MS = 5 * 60_000
/**
 * The shortest time bandwidth is taken over: the master's own visit sends
 * about 6 KB, which over less would look like use.
 */
const RATE_SECONDS = 100

/** What is kept of each reading. */
export interface MonitorSample {
  /** When the machine wrote it, by the master's clock. */
  at: number
  uptime: number
  busySeconds: number
  receivedBytes: number
  sentBytes: number
}

/** Percent of the whole machine used between two readings. */
export const cpuBetween = (
  from: Pick<MonitorSample, 'uptime' | 'busySeconds'>,
  to: Pick<MonitorSample, 'uptime' | 'busySeconds'>,
  cores: number,
): number =>
  Math.min(
    100,
    ((to.busySeconds - from.busySeconds) / (to.uptime - from.uptime) / cores) *
      100,
  )

/** Kilobits a second between two readings. */
export const kbpsBetween = (
  from: Pick<MonitorSample, 'uptime' | 'receivedBytes' | 'sentBytes'>,
  to: Pick<MonitorSample, 'uptime' | 'receivedBytes' | 'sentBytes'>,
  name: 'receivedBytes' | 'sentBytes',
): number => ((to[name] - from[name]) * 8) / 1000 / (to.uptime - from.uptime)

/**
 * The index of the reading a reading's bandwidth is taken from: the latest
 * at least 100 seconds before it, looked for from `from` on; -1 when there
 * is none.
 */
export function rateBase(
  samples: readonly MonitorSample[],
  index: number,
  from = -1,
): number {
  let base = from
  while (
    base + 1 < index &&
    samples[index]!.uptime - samples[base + 1]!.uptime >= RATE_SECONDS
  )
    base++
  return base
}

/** When a pool takes a machine for idle. */
export interface IdleLimits {
  minutes: number
  /** CPU is below this, on average over the idle time, in percent of the whole machine. */
  cpuPercent: number
  /** Every interval sends less than this, in kilobits a second. */
  sentKbps: number
}

export interface IdleInput {
  now: number
  /** The readings since the machine booted, or a hold ended, oldest first. */
  samples: readonly MonitorSample[]
  cores: number
  /** The last thing that starts the idle time again: SSH traffic, a `keep`, a snapshot. */
  event?: number
  limits: IdleLimits
  /** The start the monitor's last pass answered. */
  last?: number
}

/**
 * Since when a machine is idle, and whether that is for its pool's whole
 * idle time; undefined while it is not idle, or not known to be: its latest
 * reading is over 5 minutes old.
 *
 * CPU is averaged, since a system timer takes an idle machine far over any
 * useful limit for a minute. Bandwidth must be below its limit in every
 * interval, since one at the limit can be a phone or a browser starting to
 * use the machine; the machine's own update jobs can send as much, and then
 * they too start the idle time again. So the start is the earliest reading,
 * after the last event and no further back than the idle time, from which
 * the average to now is below the limit.
 */
export function idleStart(
  input: IdleInput,
): { since: number; due: boolean } | undefined {
  const { now, samples, limits } = input
  const latest = samples.at(-1)
  if (latest == null || now - latest.at > GAP_MS) return undefined
  const idleMs = limits.minutes * 60_000
  let event = input.event ?? 0
  let first = 0
  let base = -1
  samples.forEach((sample, index) => {
    if (sample.at <= now - idleMs) first = index
    if (index > 0 && sample.at - samples[index - 1]!.at > GAP_MS)
      event = Math.max(event, sample.at)
    base = rateBase(samples, index, base)
    if (
      base >= 0 &&
      kbpsBetween(samples[base]!, sample, 'sentBytes') >= limits.sentKbps
    )
      event = Math.max(event, sample.at)
  })
  const start = samples
    .slice(first, -1)
    .find(
      (sample) =>
        sample.at >= event &&
        cpuBetween(sample, latest, input.cores) < limits.cpuPercent,
    )
  if (start == null) return undefined
  const due = now >= start.at + idleMs
  const { last } = input
  const since =
    due && last != null && last < start.at && last >= event ? last : start.at
  return { since, due }
}
