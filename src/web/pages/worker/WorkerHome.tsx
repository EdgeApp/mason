// A worker's own page, read-only: its own devices with their lease state,
// the master it is paired to with the link's state and last contact, and
// the stages it runs and ran (for those who may read runs). It reads them
// at load and every 10 s, and the node answer with them: a read answering
// 503 may mean the worker is past its offline grace, which replaces the
// page with why.
import { useCallback, useEffect, useState, type JSX } from 'react'
import { asObject, asString, type Cleaner } from 'cleaners'
import {
  asEngineDevices,
  asWorkerMaster,
  asWorkerNodeInfo,
  asWorkerRuns,
  NODE_PATH,
  TEST_DEVICES_API,
  WORKER_MASTER_PATH,
  WORKER_RUNS_PATH,
  type EngineDevice,
  type WorkerMaster,
  type WorkerNodeInfo,
  type WorkerRun,
} from '../../../shared/api/index.js'
import { absoluteTime, relativeTime } from '../../../shared/format.js'
import { ApiError } from '../../api/client.js'
import { useApi } from '../../api/context.js'
import { Card } from '../../ui/Card.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { PageHeader } from '../../ui/PageHeader.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { nodeOf, typeOf } from '../testDevices/DevicesTab.js'

/** How often the page reads again; a test shortens it. */
export const workerPageTiming = { refreshMs: 10_000 }

/** The sentence that replaces the page once the worker is past its offline grace. */
export const GRACE_OVER =
  'Master unreachable for longer than the offline grace; this worker refuses sign-ins until its master answers'

/** The engine's `GET /v1/hub` answer: the hub's status under `hub`, its name among it. */
const asHubName = asObject({ hub: asObject({ name: asString }) })

/** One read's answer, or why it failed. */
type Read<T> = { data: T } | { error: ApiError } | undefined

const failed = (error: unknown): { error: ApiError } => ({
  error:
    error instanceof ApiError
      ? error
      : new ApiError(0, String((error as Error)?.message ?? error)),
})

/** The worker's own devices: none without an engine, the engine's state until it runs, else the list. */
function Devices({
  node,
  devices,
}: {
  node: WorkerNodeInfo
  devices: Read<EngineDevice[]>
}): JSX.Element {
  let body: JSX.Element
  if (node.engine == null)
    body = <p className="m-secondary">This worker runs no device engine</p>
  else if (node.engine.state !== 'running')
    body = (
      <p className="m-secondary">The device engine is {node.engine.state}</p>
    )
  else if (devices == null) body = <p className="m-secondary">Loading…</p>
  else if ('error' in devices)
    body = <p className="m-secondary">{devices.error.message}</p>
  else if (devices.data.length === 0)
    body = <p className="m-secondary">This worker shares no devices</p>
  else
    body = (
      <ul className="m-list" aria-label="Devices">
        {devices.data.map((device) => {
          const local = device.localId ?? device.id.replace(/@[^@]*$/, '')
          const leased = device.lease != null && device.lease.startsAt == null
          return (
            <li className="m-list__row" key={device.id} data-device={device.id}>
              <span className="m-list__main">
                <span className="m-list__title">{device.name ?? local}</span>
                <span className="m-list__sub">
                  {[typeOf(device), device.model, device.osVersion]
                    .filter((part) => part != null && part !== '')
                    .join(' · ')}
                </span>
              </span>
              <span className="m-list__end">
                {leased ? (
                  <StatusPill
                    status="busy"
                    label={
                      device.lease?.label != null
                        ? `Leased: ${device.lease.label}`
                        : 'Leased'
                    }
                  />
                ) : (
                  <StatusPill status="idle" label="Free" />
                )}
              </span>
            </li>
          )
        })}
      </ul>
    )
  return (
    <Card title="Devices" titleAs="h2">
      {body}
    </Card>
  )
}

/** The master: its name and address, the link's state and the last contact. */
function Master({
  master,
  now,
}: {
  master: Read<WorkerMaster>
  now: number
}): JSX.Element {
  let body: JSX.Element
  if (master == null) body = <p className="m-secondary">Loading…</p>
  else if ('error' in master)
    body = <p className="m-secondary">{master.error.message}</p>
  else {
    const { name, address, connected, lastSeen } = master.data
    body = (
      <div className="m-stack m-stack--tight">
        {connected ? (
          <StatusPill
            status="ok"
            label="Connected"
            className="m-worker__link"
          />
        ) : (
          <StatusPill
            className="m-worker__link"
            status="unreachable"
            label={
              lastSeen == null
                ? 'Master unreachable'
                : `Master unreachable since ${absoluteTime(lastSeen, now)}`
            }
          />
        )}
        <dl className="m-kv">
          <dt>Name</dt>
          <dd>{name ?? 'Not set yet'}</dd>
          <dt>Address</dt>
          <dd className="m-t-mono-sm">{address ?? 'Not set yet'}</dd>
          <dt>Last seen</dt>
          <dd>
            {lastSeen == null
              ? 'Never'
              : connected
                ? relativeTime(lastSeen, now)
                : absoluteTime(lastSeen, now)}
          </dd>
        </dl>
      </div>
    )
  }
  return (
    <Card title="Master" titleAs="h2">
      {body}
    </Card>
  )
}

function RunRows({
  runs,
  label,
  now,
}: {
  runs: WorkerRun[]
  label: string
  now: number
}): JSX.Element {
  return (
    <ul className="m-list" aria-label={label}>
      {runs.map((run) => (
        <li className="m-list__row" key={run.key} data-run={run.key}>
          <span className="m-list__main">
            <span className="m-list__title">
              {run.project} · {run.stage}
            </span>
            <span className="m-list__sub">
              {run.branch} · {relativeTime(run.finished ?? run.started, now)}
            </span>
          </span>
          <span className="m-list__end">
            <StatusPill status={run.result ?? 'running'} quiet />
          </span>
        </li>
      ))}
    </ul>
  )
}

/** The stages running now and the newest 20 reported; none shown without `runs.read`. */
function Runs({
  runs,
  now,
}: {
  runs: Read<{ current: WorkerRun[]; recent: WorkerRun[] }>
  now: number
}): JSX.Element | null {
  if (runs != null && 'error' in runs && runs.error.status === 403) return null
  let body: JSX.Element
  if (runs == null) body = <p className="m-secondary">Loading…</p>
  else if ('error' in runs)
    body = <p className="m-secondary">{runs.error.message}</p>
  else if (runs.data.current.length === 0 && runs.data.recent.length === 0)
    body = <p className="m-secondary">No runs on this worker yet</p>
  else
    body = (
      <div className="m-stack">
        {runs.data.current.length > 0 && (
          <section className="m-stack m-stack--tight">
            <h3 className="m-t-subhead">Current</h3>
            <RunRows runs={runs.data.current} label="Current runs" now={now} />
          </section>
        )}
        {runs.data.recent.length > 0 && (
          <section className="m-stack m-stack--tight">
            <h3 className="m-t-subhead">Recent</h3>
            <RunRows runs={runs.data.recent} label="Recent runs" now={now} />
          </section>
        )}
      </div>
    )
  return (
    <Card title="Runs" titleAs="h2">
      {body}
    </Card>
  )
}

/** The worker's page, starting from the node answer the app was handed. */
export function WorkerHome({
  node: first,
  now = Date.now,
}: {
  node: WorkerNodeInfo
  now?: () => number
}): JSX.Element {
  const client = useApi()
  const [node, setNode] = useState(first)
  const [master, setMaster] = useState<Read<WorkerMaster>>()
  const [runs, setRuns] =
    useState<Read<{ current: WorkerRun[]; recent: WorkerRun[] }>>()
  const [devices, setDevices] = useState<Read<EngineDevice[]>>()
  const [tick, setTick] = useState(0)

  useEffect(() => {
    document.title = 'Worker · Mason'
    const timer = setInterval(
      () => setTick((n) => n + 1),
      workerPageTiming.refreshMs,
    )
    return (): void => clearInterval(timer)
  }, [])

  /** Reads the node again, after a 503 or on each refresh; answers it. */
  const reread = useCallback(async (): Promise<WorkerNodeInfo | undefined> => {
    try {
      const info = await client.get(NODE_PATH, asWorkerNodeInfo, {
        redirect: false,
      })
      setNode(info)
      return info
    } catch {
      return undefined
    }
  }, [client])

  useEffect(() => {
    let live = true
    const read = async <T,>(
      path: string,
      cleaner: Cleaner<T>,
      set: (value: Read<T>) => void,
    ): Promise<boolean> => {
      try {
        const data = await client.get(path, cleaner)
        if (live) set({ data })
        return true
      } catch (error) {
        if (live) set(failed(error))
        return !(error instanceof ApiError && error.status === 503)
      }
    }
    const load = async (): Promise<void> => {
      const info = tick === 0 ? node : ((await reread()) ?? node)
      if (!live || info.state === 'offlineGraceOver') return
      const fine = await Promise.all([
        read(WORKER_MASTER_PATH, asWorkerMaster, setMaster),
        read(WORKER_RUNS_PATH, asWorkerRuns, setRuns),
        (async (): Promise<boolean> => {
          if (info.engine?.state !== 'running') return true
          try {
            const [hub, listed] = await Promise.all([
              client.get(`${TEST_DEVICES_API}/hub`, asHubName),
              client.get(`${TEST_DEVICES_API}/devices`, asEngineDevices),
            ])
            if (live)
              setDevices({
                data: listed.devices.filter(
                  (device) => nodeOf(device) === hub.hub.name,
                ),
              })
            return true
          } catch (error) {
            if (live) setDevices(failed(error))
            return !(error instanceof ApiError && error.status === 503)
          }
        })(),
      ])
      if (live && fine.includes(false)) await reread()
    }
    void load()
    return (): void => {
      live = false
    }
    // The node answer is read here, not watched: a re-read must not loop.
  }, [client, tick, reread])

  const at = now()
  const header = (
    <PageHeader
      title="This worker"
      description="Its own devices, the master it is paired to, and the stages it runs."
    />
  )
  if (node.state === 'offlineGraceOver')
    return (
      <>
        {header}
        <section className="m-card">
          <EmptyState icon="warning" tone="warning" title="Master unreachable">
            {GRACE_OVER}
          </EmptyState>
        </section>
      </>
    )
  return (
    <>
      {header}
      <Master master={master} now={at} />
      <Devices node={node} devices={devices} />
      <Runs runs={runs} now={at} />
    </>
  )
}
