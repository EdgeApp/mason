// What the Logs page and Test commands share: paging through a
// /api/v2/logs read with its opaque cursor, and the device-command table
// with each row's detail.
import type { Cleaner } from 'cleaners'
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
} from 'react'
import { Link } from 'react-router'
import {
  asLogPage,
  type DeviceCommandRecord,
} from '../../../shared/api/logs.js'
import { absoluteTime } from '../../../shared/format.js'
import { ApiError } from '../../api/client.js'
import { useApi } from '../../api/context.js'
import { Button } from '../../ui/Button.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { StatusPill } from '../../ui/StatusPill.js'
import { Failed, Loading } from '../projects/project.js'

/** Pages of one read, newest first: the first page and every "Older" one after it. */
export interface LogPages<T> {
  records: T[]
  /** The next page's cursor; none on the last page. */
  next: string | undefined
  /** How many pages are shown. */
  pages: number
  loading: boolean
  error: ApiError | undefined
  /** Appends the next page. */
  older: () => void
  /** Reads the first page again, in place of every page shown. */
  refresh: () => void
}

/** A path with the cursor of the page to read. */
export const withBefore = (path: string, cursor: string): string =>
  `${path}${path.includes('?') ? '&' : '?'}before=${encodeURIComponent(cursor)}`

const asError = (error: unknown): ApiError =>
  error instanceof ApiError
    ? error
    : new ApiError(0, String((error as Error)?.message ?? error))

/**
 * Reads `path` (none: nothing yet) a page at a time. A new path starts over;
 * a refresh keeps the rows shown until the first page answers. Each first
 * page starts a new epoch, and an "Older" page asked for in an earlier one
 * is dropped: its cursor belongs to rows no longer shown.
 */
export function useLogPages<T>(
  path: string | null,
  record: Cleaner<T>,
): LogPages<T> {
  const client = useApi()
  const cleaner = useMemo(() => asLogPage(record), [record])
  const [state, setState] = useState<{
    path: string | null
    records: T[]
    next: string | undefined
    pages: number
    loading: boolean
    error: ApiError | undefined
    epoch: number
  }>({
    path,
    records: [],
    next: undefined,
    pages: 0,
    loading: path != null,
    error: undefined,
    epoch: 0,
  })
  const [generation, setGeneration] = useState(0)
  if (state.path !== path)
    setState({
      path,
      records: [],
      next: undefined,
      pages: 0,
      loading: path != null,
      error: undefined,
      epoch: state.epoch + 1,
    })

  useEffect(() => {
    if (path == null) return undefined
    const abort = new AbortController()
    client.get(path, cleaner, { signal: abort.signal }).then(
      (page) => {
        if (!abort.signal.aborted)
          setState((was) => ({
            path,
            records: page.records,
            next: page.next,
            pages: 1,
            loading: false,
            error: undefined,
            epoch: was.epoch + 1,
          }))
      },
      (error: unknown) => {
        if (!abort.signal.aborted)
          setState((was) => ({
            ...was,
            loading: false,
            error: asError(error),
          }))
      },
    )
    return (): void => abort.abort()
  }, [client, cleaner, path, generation])

  const { next, loading, epoch } = state
  const older = useCallback(() => {
    if (path == null || next == null || loading) return
    setState((was) => ({ ...was, loading: true }))
    client.get(withBefore(path, next), cleaner).then(
      (page) => {
        setState((was) =>
          was.path !== path || was.epoch !== epoch
            ? was
            : {
                ...was,
                records: [...was.records, ...page.records],
                next: page.next,
                pages: was.pages + 1,
                loading: false,
                error: undefined,
              },
        )
      },
      (error: unknown) => {
        setState((was) =>
          was.path !== path || was.epoch !== epoch
            ? was
            : { ...was, loading: false, error: asError(error) },
        )
      },
    )
  }, [client, cleaner, path, next, loading, epoch])
  const refresh = useCallback(() => setGeneration((n) => n + 1), [])
  return {
    records: state.records,
    next: state.next,
    pages: state.pages,
    loading: state.loading,
    error: state.error,
    older,
    refresh,
  }
}

/** Whether a value is a redacted one: `{redacted: <length>}`. */
export const isRedacted = (value: unknown): value is { redacted: number } =>
  typeof value === 'object' &&
  value != null &&
  Object.keys(value).length === 1 &&
  typeof (value as { redacted?: unknown }).redacted === 'number'

/** A redacted value's words: only its length is kept. */
export const redactedWords = (length: number): string =>
  `[redacted, ${length} character${length === 1 ? '' : 's'}]`

/** A record's arguments as text, each redacted value as its length. */
export function argsText(
  args: Record<string, unknown>,
  indent?: number,
): string {
  return JSON.stringify(
    args,
    (_key, value: unknown) =>
      isRedacted(value) ? redactedWords(value.redacted) : value,
    indent,
  )
}

/** A record time, in the app's absolute form; the exact time is its tooltip. */
export function LogTime({ at, now }: { at: string; now: number }): JSX.Element {
  return (
    <time dateTime={at} title={at}>
      {absoluteTime(Date.parse(at), now)}
    </time>
  )
}

/** A result's pill: ok, failed, unsure, or refused by the lease gate. */
export function ResultPill({
  result,
}: {
  result: DeviceCommandRecord['result']
}): JSX.Element {
  switch (result) {
    case 'ok':
      return <StatusPill status="ok" quiet />
    case 'failed':
      return <StatusPill status="failed" quiet />
    case 'unsure':
      return <StatusPill status="unstable" label="Unsure" quiet />
    case 'refused':
      return <StatusPill status="refused_audit" quiet />
  }
}

/** A duration in ms: `340 ms`, `2.4 s`. */
export const durationText = (ms: number): string =>
  ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`

/** Where a flow id leads: the Logs page's device commands filtered by it. */
export const flowHref = (flowId: string): string =>
  `/logs?flow=${encodeURIComponent(flowId)}`

/** A record's every field, for its detail row. */
function CommandDetail({
  record,
  linkFlows,
}: {
  record: DeviceCommandRecord
  linkFlows: boolean
}): JSX.Element {
  const fields: Array<[string, JSX.Element | string]> = [
    ['Id', record.id],
    ['Time', record.at],
    ['Node', record.node],
    ...(record.entryNode == null
      ? []
      : [['Entry node', record.entryNode] as [string, string]]),
    ['Device', record.deviceId],
    ['Model', record.deviceModel === '' ? '—' : record.deviceModel],
    ['Platform', record.platform],
    ['Lease', record.leaseId ?? '—'],
    ['Principal', record.principal],
    ['Label', record.clientLabel ?? '—'],
    ['Address', record.clientAddress ?? '—'],
    ['Kind', record.kind],
    ['Name', record.name],
    [
      'Arguments',
      <pre key="args" className="m-t-mono-sm m-wrap-any">
        {argsText(record.argsRedacted, 2)}
      </pre>,
    ],
    ['Result', record.result],
    ...(record.error == null
      ? []
      : [['Error', record.error] as [string, string]]),
    ['Duration', durationText(record.durationMs)],
    ...(record.flowId == null
      ? []
      : [
          [
            'Flow',
            linkFlows ? (
              <Link key="flow" to={flowHref(record.flowId)}>
                {record.flowId}
              </Link>
            ) : (
              record.flowId
            ),
          ] as [string, JSX.Element | string],
        ]),
    ...(record.costUsd == null
      ? []
      : [['Cost', `$${record.costUsd.toFixed(4)}`] as [string, string]]),
    ...(record.spoolDropped == null
      ? []
      : [
          ['Dropped before it', `${record.spoolDropped} records`] as [
            string,
            string,
          ],
        ]),
  ]
  return (
    <dl className="m-kv" aria-label={`Record ${record.id}`}>
      {fields.map(([label, value]) => (
        <Fragment key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

const COLUMNS = [
  'Time',
  'Node',
  'Device',
  'Principal',
  'Kind',
  'Name',
  'Arguments',
  'Result',
  'Duration',
]

/**
 * Device commands, newest first: time, node, device and model, principal
 * and label, kind, name, arguments, result and duration. A row opens its
 * detail; a flow id leads to the flow's records when `linkFlows`.
 */
export function CommandTable({
  pages,
  linkFlows,
  label,
  empty,
}: {
  pages: LogPages<DeviceCommandRecord>
  linkFlows: boolean
  label: string
  empty: string
}): JSX.Element {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const now = Date.now()
  if (pages.pages === 0 && pages.error != null)
    return (
      <Failed
        what="Device commands"
        message={pages.error.message}
        retry={pages.refresh}
      />
    )
  if (pages.pages === 0) return <Loading label="Loading device commands" />
  const toggle = (id: string): void =>
    setOpen((was) => {
      const next = new Set(was)
      if (!next.delete(id)) next.add(id)
      return next
    })
  return (
    <section className="m-card" aria-label={label}>
      {pages.records.length === 0 ? (
        <EmptyState icon="receipt_long" title={empty} />
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead>
              <tr>
                {COLUMNS.map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pages.records.map((record) => (
                <Fragment key={record.id}>
                  <tr data-record={record.id}>
                    <td data-primary data-label="Time">
                      <button
                        type="button"
                        className="m-btn m-btn--plain m-btn--sm"
                        style={{ whiteSpace: 'nowrap' }}
                        aria-expanded={open.has(record.id)}
                        aria-label={`Details of ${record.name} at ${record.at}`}
                        onClick={() => toggle(record.id)}
                      >
                        <LogTime at={record.at} now={now} />
                      </button>
                    </td>
                    <td data-label="Node" className="m-t-mono-sm">
                      {record.node}
                    </td>
                    <td data-label="Device">
                      <span className="m-stack m-stack--tight">
                        <span
                          className="m-t-mono-sm"
                          style={{ whiteSpace: 'nowrap' }}
                        >
                          {record.deviceId}
                        </span>
                        {record.deviceModel !== '' && (
                          <span className="m-t-subhead m-secondary">
                            {record.deviceModel}
                          </span>
                        )}
                      </span>
                    </td>
                    <td data-label="Principal">
                      <span className="m-stack m-stack--tight">
                        <span className="m-t-mono-sm">{record.principal}</span>
                        {record.clientLabel != null && (
                          <span className="m-t-subhead m-secondary">
                            {record.clientLabel}
                          </span>
                        )}
                      </span>
                    </td>
                    <td data-label="Kind">{record.kind}</td>
                    <td data-label="Name" className="m-t-mono-sm">
                      {record.name}
                      {record.flowId != null && linkFlows && (
                        <>
                          {' '}
                          <Link
                            to={flowHref(record.flowId)}
                            aria-label={`Flow ${record.flowId}`}
                            className="m-t-subhead"
                          >
                            flow
                          </Link>
                        </>
                      )}
                    </td>
                    <td
                      data-label="Arguments"
                      className="m-t-mono-sm m-wrap-any"
                    >
                      {argsText(record.argsRedacted)}
                    </td>
                    <td data-label="Result">
                      <ResultPill result={record.result} />
                    </td>
                    <td data-label="Duration" className="m-num">
                      {durationText(record.durationMs)}
                    </td>
                  </tr>
                  {open.has(record.id) && (
                    <tr data-detail={record.id}>
                      <td colSpan={COLUMNS.length} data-wide>
                        <CommandDetail record={record} linkFlows={linkFlows} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <MoreRow pages={pages} />
    </section>
  )
}

/** "Older" under a table while there is a next page, and a failed page's words. */
export function MoreRow<T>({
  pages,
}: {
  pages: LogPages<T>
}): JSX.Element | null {
  if (pages.next == null && pages.error == null) return null
  return (
    <div className="m-card__footer m-row m-row--between">
      <span className="m-t-subhead m-danger-text" role="alert">
        {pages.error?.message}
      </span>
      {pages.next != null && (
        <Button
          variant="secondary"
          size="sm"
          icon="expand_more"
          busy={pages.loading}
          onClick={pages.older}
        >
          Older
        </Button>
      )}
    </div>
  )
}
