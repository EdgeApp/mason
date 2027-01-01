// What the Topology page reads, kept current: the topology every ten
// seconds and after a status frame, the engine's devices as its events say,
// the month's spend while an account is on the map, a holder's name the first
// time it is there, and the picked object's load every half minute. Nothing is
// read while the page is hidden; each is read once as it shows again.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  asCloudBudget,
  asTopology,
  asTopologyLoad,
  CLOUD_BUDGET_PATH,
  TOPOLOGY_PATH,
  type CloudBudget,
  type Topology,
  type TopologyLoad,
} from '../../../shared/api/index.js'
import {
  asEngineDevices,
  asPrincipalNames,
  PRINCIPALS_PATH,
  TEST_DEVICES_API,
  type EngineDevice,
} from '../../../shared/api/testDevices.js'
import type { ApiError } from '../../api/client.js'
import { usePageHidden, usePolled } from '../../hooks/usePolled.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { useInvalidations } from '../../live/LiveProvider.js'
import { prepPollMs } from '../testDevices/DevicesTab.js'
import { useDeviceFeed } from '../testDevices/live.js'
import { browserHolders } from './model.js'
import { holdsOf, loadPathOf, subjectOf, type Subject } from './subject.js'

/**
 * How long after an answer the topology is read again, how close two reads
 * that events ask for may start, how often the month's spend is read, and how
 * long after an answer a load is, or names that could not be. A test shortens
 * them.
 */
export const topologyTiming = {
  pollMs: 10_000,
  settleMs: 2_000,
  budgetMs: 300_000,
  loadMs: 30_000,
}

/**
 * Asks for a read when something says it is stale: at once, unless one is
 * under way, which is left to end, or one started less than `gapMs` ago;
 * then once more after it, however often it was asked. While `hidden` it
 * asks for nothing.
 */
function useAsked(
  read: Pick<Resource<unknown>, 'loading' | 'reload'>,
  hidden: boolean,
  gapMs: number,
): () => void {
  const { loading, reload } = read
  const [wanted, setWanted] = useState(false)
  const started = useRef(-Infinity)
  // Every read counts, whoever asked for it.
  useEffect(() => {
    if (loading) started.current = performance.now()
  }, [loading])
  const start = useCallback(() => {
    started.current = performance.now()
    setWanted(false)
    reload()
  }, [reload])
  const now = useRef({ loading, hidden, gapMs })
  now.current = { loading, hidden, gapMs }
  const ask = useCallback(() => {
    const { loading, hidden, gapMs } = now.current
    if (hidden) return
    if (loading || performance.now() - started.current < gapMs) setWanted(true)
    else start()
  }, [start])
  useEffect(() => {
    if (!wanted || loading || hidden) return undefined
    const timer = setTimeout(
      start,
      Math.max(0, started.current + gapMs - performance.now()),
    )
    return (): void => clearTimeout(timer)
  }, [wanted, loading, hidden, gapMs, start])
  return ask
}

/** Reads again `everyMs` after each answer, while the page shows; never without it. */
function useAgain(
  read: Pick<Resource<unknown>, 'loading' | 'reload'>,
  hidden: boolean,
  everyMs: number | undefined,
): void {
  const { loading, reload } = read
  const [reads, setReads] = useState(0)
  useEffect(() => {
    if (everyMs == null || loading || hidden) return undefined
    const timer = setTimeout(() => {
      reload()
      setReads((n) => n + 1)
    }, everyMs)
    return (): void => clearTimeout(timer)
  }, [everyMs, loading, hidden, reload, reads])
}

/** Reads once more as the page shows again. */
function useShown(hidden: boolean, reload: () => void): void {
  const was = useRef(hidden)
  useEffect(() => {
    if (was.current && !hidden) reload()
    was.current = hidden
  }, [hidden, reload])
}

/** The engine's devices, followed by its events, and by time while a phone is prepared, which raises none. */
function useDevices(hidden: boolean): Resource<{ devices: EngineDevice[] }> {
  const read = useResource(`${TEST_DEVICES_API}/devices`, asEngineDevices)
  useShown(hidden, read.reload)
  useDeviceFeed(useAsked(read, hidden, 0))
  useAgain(read, hidden, prepPollMs(read.data?.devices ?? []))
  return read
}

/** The holders' names, as far as they have been read. */
export interface Names {
  known: Readonly<Record<string, string>>
  /** Those asked for: one the master has no name for is here alone. */
  asked: ReadonlySet<string>
  /** The latest read failed, of those not asked for yet. */
  failed: boolean
}

/** The names of these holders, each asked for once, and again only after a failure. */
function useNames(holders: readonly string[], hidden: boolean): Names {
  const [names, setNames] = useState<Record<string, string>>({})
  /** Those already asked for: one the master has no name for stays without. */
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())
  const query = holders
    .filter((holder) => !asked.has(holder))
    .map(encodeURIComponent)
    .join(',')
  const read = useResource(
    query === '' ? null : `${PRINCIPALS_PATH}?sub=${query}`,
    asPrincipalNames,
  )
  const { data, stale } = read
  const failed = read.error != null
  useAgain(read, hidden, failed ? topologyTiming.loadMs : undefined)
  useEffect(() => {
    if (data == null || stale) return
    setNames((was) => ({ ...was, ...data }))
    setAsked(
      (was) => new Set([...was, ...query.split(',').map(decodeURIComponent)]),
    )
    // `query` is the one `data` answers: a new one drops the answer first.
  }, [data, stale])
  return useMemo(
    () => ({ known: names, asked, failed }),
    [names, asked, failed],
  )
}

/** How busy the picked object is, while it has a load to read. */
function useLoad(
  path: string | undefined,
  hidden: boolean,
): Resource<TopologyLoad> {
  const read = useResource(path ?? null, asTopologyLoad)
  useShown(hidden, read.reload)
  useAgain(read, hidden, path == null ? undefined : topologyTiming.loadMs)
  return read
}

/** What the map is drawn from. */
export interface TopologyRead {
  topology: Topology | undefined
  devices: EngineDevice[] | undefined
  budget: CloudBudget | undefined
  /** The month's spend could not be read, and never was. */
  budgetFailed: boolean
  names: Names
  /** What stands behind the picked object; none once it has left. */
  subject: Subject | undefined
  /** Its load; absent for one that has none. */
  load: Resource<TopologyLoad> | undefined
  /** The first answers are in: the topology, and the devices or why not. */
  ready: boolean
  /** Why the latest read of each failed, until one succeeds. */
  topologyError: ApiError | undefined
  devicesError: ApiError | undefined
  reloadTopology: () => void
  reloadDevices: () => void
}

/** What the page shows, and what the details of the `picked` object need beyond it. */
export function useTopology(picked: string | undefined): TopologyRead {
  const hidden = usePageHidden()
  const topology = usePolled(TOPOLOGY_PATH, asTopology, {
    everyMs: topologyTiming.pollMs,
  })
  const invalidations = useInvalidations()
  const ask = useAsked(topology, hidden, topologyTiming.settleMs)
  useEffect(() => invalidations.on('status', ask), [invalidations, ask])
  const devices = useDevices(hidden)
  const accounts = (topology.data?.accounts ?? []).length > 0
  const budget = useResource(accounts ? CLOUD_BUDGET_PATH : null, asCloudBudget)
  useAgain(budget, hidden, accounts ? topologyTiming.budgetMs : undefined)
  const list = devices.data?.devices
  const subject = useMemo(
    () =>
      picked == null
        ? undefined
        : subjectOf(picked, { topology: topology.data, devices: list }),
    [picked, topology.data, list],
  )
  const holders = useMemo(() => {
    const { lease, next } = holdsOf(subject)
    const all = [...browserHolders(list), lease?.holder, next?.holder]
    return [...new Set(all.filter((holder) => holder != null))]
  }, [list, subject])
  const names = useNames(holders, hidden)
  const loadPath = loadPathOf(subject)
  const load = useLoad(loadPath, hidden)
  return {
    topology: topology.data,
    devices: list,
    budget: budget.data,
    budgetFailed: budget.data == null && budget.error != null,
    names,
    subject,
    load: loadPath == null ? undefined : load,
    ready:
      topology.data != null && (devices.data != null || devices.error != null),
    topologyError: topology.error,
    devicesError: devices.error,
    reloadTopology: topology.reload,
    reloadDevices: devices.reload,
  }
}
