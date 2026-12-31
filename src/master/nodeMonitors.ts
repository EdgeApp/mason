import type { Link, MethodTable } from '../link/link.js'
import { NODE_MONITOR, type NodeReading } from '../node/nodeMonitor.js'
import type {
  LoadPoint,
  TestMachineMonitor,
} from '../shared/api/testMachines.js'
import { LoadHistory } from './loadHistory.js'
import { GAP_MS } from './machines/idle.js'
import type { NodeRegistry } from './nodes.js'

const REQUIRED = [
  'cpuPeakPercent',
  'memoryUsedBytes',
  'memoryTotalBytes',
  'diskUsedBytes',
  'diskTotalBytes',
] as const
/** Absent on a reading with nothing to measure from. */
const OPTIONAL = ['cpuPercent', 'receivedKbps', 'sentKbps'] as const

const isFigure = (name: string, value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  (!name.endsWith('Percent') || value <= 100)

/** A node's event as a reading, only its known fields; undefined when any is wrong. */
function parseEvent(
  params: unknown,
  now: number,
): TestMachineMonitor | undefined {
  const given = (params ?? {}) as Record<string, unknown>
  const { ageMs, load } = given
  if (!isFigure('ageMs', ageMs)) return undefined
  if (
    !Array.isArray(load) ||
    load.length !== 3 ||
    !load.every((value) => isFigure('load', value))
  )
    return undefined
  const figures: Record<string, number> = {}
  for (const name of [...REQUIRED, ...OPTIONAL]) {
    const value = given[name]
    if (value === undefined && OPTIONAL.some((known) => known === name))
      continue
    if (!isFigure(name, value)) return undefined
    figures[name] = value
  }
  return {
    ...(figures as Record<(typeof REQUIRED)[number], number>),
    load,
    at: now - ageMs,
  }
}

/** The master's own readings' key: no fingerprint is empty. */
const OWN = ''

/**
 * How busy each worker and host is, as it last said over its link
 * (`src/node/nodeMonitor.ts`), and the master itself. Kept in memory alone.
 * The latest is dropped when the node's link closes or it is removed: it
 * sends it again on the next link. The last hour stays until the node is
 * removed, so a brief outage leaves only a gap in it.
 */
export class NodeMonitors {
  /** The latest reading of each node, by fingerprint, and the master's own. */
  private readonly latest = new Map<string, TestMachineMonitor>()
  private readonly hours: LoadHistory

  constructor(
    private readonly options: {
      registry: Pick<NodeRegistry, 'link' | 'on'>
      now: () => number
    },
  ) {
    const drop = (fingerprint: string): void => {
      this.latest.delete(fingerprint)
    }
    options.registry.on('disconnected', drop)
    this.hours = new LoadHistory(options.now)
    options.registry.on('removed', (fingerprint) => {
      drop(fingerprint)
      this.hours.delete(fingerprint)
    })
  }

  methods(): MethodTable {
    return {
      events: {
        [NODE_MONITOR]: (params, link: Link): void => {
          const fingerprint = link.peer?.fingerprint
          if (
            fingerprint == null ||
            this.options.registry.link(fingerprint) !== link
          )
            return
          this.accept(fingerprint, params)
        },
      },
    }
  }

  /** Keeps a reading; one with any wrong field is dropped whole. */
  private accept(key: string, params: unknown): void {
    const reading = parseEvent(params, this.options.now())
    if (reading == null) return
    this.latest.set(key, reading)
    this.hours.add(key, reading)
  }

  /** The master's reading of its own computer, checked as a node's is. */
  setOwn(reading: NodeReading): void {
    this.accept(OWN, reading)
  }

  /** The master's own latest reading; none once it is over 5 minutes old. */
  own(): TestMachineMonitor | undefined {
    return this.view(OWN)
  }

  /** The master's own last hour, as `history` answers a node's. */
  ownHistory(): LoadPoint[] {
    return this.history(OWN)
  }

  /** A node's readings of the last hour, oldest first, offline or not. */
  history(fingerprint: string): LoadPoint[] {
    return this.hours.points(fingerprint)
  }

  /** A node's latest reading; none while it is offline, or once it is over 5 minutes old. */
  view(fingerprint: string): TestMachineMonitor | undefined {
    const reading = this.latest.get(fingerprint)
    return reading == null || this.options.now() - reading.at > GAP_MS
      ? undefined
      : reading
  }
}
