// Logs, on the master (`audit.read`): the audit log's device commands and
// SSH sessions from the active store, and a node's system log from the
// active system-log source. The tab and its filters live in the address, so
// a flow id's link and Back work.
import { asArray, asObject, asString } from 'cleaners'
import { useState, type JSX } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  asDeviceCommandRecord,
  asLogsStatusView,
  asSshSessionRecord,
  asSystemLogLine,
  logsPath,
  type SshSessionRecord,
  type SystemLogLine,
} from '../../../shared/api/logs.js'
import { MESH_PATH } from '../../../shared/api/mesh.js'
import { bytes } from '../../../shared/format.js'
import { useResource } from '../../hooks/useResource.js'
import { Page } from '../../layout/Page.js'
import { Button } from '../../ui/Button.js'
import { EmptyState } from '../../ui/EmptyState.js'
import { SelectInput, TextInput } from '../../ui/Field.js'
import { Icon } from '../../ui/Icon.js'
import type { IconName } from '../../ui/icons.js'
import { Failed, Loading } from '../projects/project.js'
import {
  CommandTable,
  LogTime,
  MoreRow,
  useLogPages,
  type LogPages,
} from './records.js'

type Tab = 'commands' | 'ssh' | 'system'

const TABS: Array<{ key: Tab; label: string; icon: IconName }> = [
  { key: 'commands', label: 'Device commands', icon: 'receipt_long' },
  { key: 'ssh', label: 'SSH sessions', icon: 'terminal' },
  { key: 'system', label: 'System', icon: 'dns' },
]

/** Each tab's filters, in the order the form shows them. */
const FILTERS: Record<Tab, Array<{ name: string; label: string }>> = {
  commands: [
    { name: 'device', label: 'Device' },
    { name: 'principal', label: 'Principal' },
    { name: 'lease', label: 'Lease' },
    { name: 'node', label: 'Node' },
    { name: 'kind', label: 'Kind' },
    { name: 'flow', label: 'Flow' },
    { name: 'since', label: 'Since' },
  ],
  ssh: [
    { name: 'principal', label: 'Principal' },
    { name: 'machine', label: 'Machine' },
    { name: 'since', label: 'Since' },
  ],
  system: [
    { name: 'node', label: 'Node' },
    { name: 'source', label: 'Source' },
    { name: 'q', label: 'Text' },
  ],
}

const KIND_OPTIONS = [
  { value: '', label: 'Any kind' },
  ...['command', 'step', 'flow', 'install', 'lease'].map((kind) => ({
    value: kind,
    label: kind,
  })),
]

const SOURCE_OPTIONS = [
  { value: '', label: 'masond and engine' },
  { value: 'masond', label: 'masond' },
  { value: 'engine', label: 'engine' },
]

const SINCE_HELP = 'A time, or a span back from now: 30m, 2h, 7d.'

/** The mesh's member names, for the System tab's node picker. */
const asMeshNames = asObject({
  members: asArray(asObject({ name: asString })),
})

/** A tab's filters, as the address holds them. */
const filtersOf = (tab: Tab, params: URLSearchParams): Record<string, string> =>
  Object.fromEntries(
    FILTERS[tab].map(({ name }) => [name, params.get(name) ?? '']),
  )

/** The store's line: where it keeps records, for how long, since when. */
function StatusLine(): JSX.Element | null {
  const status = useResource(logsPath('status'), asLogsStatusView)
  if (status.data == null) return null
  const { store, retentionDays, oldest } = status.data
  return (
    <p className="m-t-subhead m-secondary" aria-label="Log store">
      {store === 'local' ? 'Local store' : 'OpenSearch'}, {retentionDays} days
      {oldest != null && (
        <>
          , oldest record <LogTime at={oldest} now={Date.now()} />
        </>
      )}
    </p>
  )
}

/** A tab's filter form: its fields, Apply and Clear. */
function FilterForm({
  tab,
  applied,
  onApply,
  nodes,
}: {
  tab: Tab
  applied: Record<string, string>
  onApply: (filters: Record<string, string>) => void
  /** The System tab's node choices; undefined for a text field. */
  nodes?: string[] | undefined
}): JSX.Element {
  const [draft, setDraft] = useState(applied)
  const set =
    (name: string) =>
    (value: string): void =>
      setDraft((was) => ({ ...was, [name]: value }))
  return (
    <form
      name={`${tab}-filters`}
      className="m-row"
      style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}
      aria-label="Filters"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        onApply(draft)
      }}
    >
      {FILTERS[tab].map(({ name, label }) =>
        name === 'kind' ? (
          <SelectInput
            key={name}
            label={label}
            name={name}
            value={draft[name] ?? ''}
            options={KIND_OPTIONS}
            onChange={set(name)}
          />
        ) : name === 'source' ? (
          <SelectInput
            key={name}
            label={label}
            name={name}
            value={draft[name] ?? ''}
            options={SOURCE_OPTIONS}
            onChange={set(name)}
          />
        ) : name === 'node' && tab === 'system' && nodes != null ? (
          <SelectInput
            key={name}
            label={label}
            name={name}
            value={draft[name] ?? ''}
            options={[
              { value: '', label: 'Pick a node' },
              ...nodes.map((node) => ({ value: node, label: node })),
            ]}
            onChange={set(name)}
          />
        ) : (
          <TextInput
            key={name}
            label={label}
            name={name}
            value={draft[name] ?? ''}
            onChange={set(name)}
            help={name === 'since' ? SINCE_HELP : undefined}
            optional={!(name === 'node' && tab === 'system')}
            mono={name !== 'q'}
            verbatim
          />
        ),
      )}
      <Button variant="primary" type="submit" icon="search">
        Apply
      </Button>
      <Button
        variant="plain"
        onClick={() => {
          const cleared = Object.fromEntries(
            FILTERS[tab].map(({ name }) => [name, '']),
          )
          setDraft(cleared)
          onApply(cleared)
        }}
      >
        Clear
      </Button>
    </form>
  )
}

/** The SSH sessions tab's table. */
function SessionTable({
  pages,
}: {
  pages: LogPages<SshSessionRecord>
}): JSX.Element {
  const now = Date.now()
  if (pages.pages === 0 && pages.error != null)
    return (
      <Failed
        what="SSH sessions"
        message={pages.error.message}
        retry={pages.refresh}
      />
    )
  if (pages.pages === 0) return <Loading label="Loading SSH sessions" />
  return (
    <section className="m-card" aria-label="SSH sessions">
      {pages.records.length === 0 ? (
        <EmptyState icon="terminal" title="No SSH sessions in these days." />
      ) : (
        <div className="m-table-wrap">
          <table className="m-table">
            <thead>
              <tr>
                {[
                  'Start',
                  'End',
                  'Principal',
                  'Machine',
                  'Transport',
                  'Address',
                  'In',
                  'Out',
                  'Forwards',
                ].map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pages.records.map((session) => (
                <tr key={session.id} data-session={session.id}>
                  <td data-primary data-label="Start">
                    <LogTime at={session.start} now={now} />
                  </td>
                  <td data-label="End">
                    {session.end == null ? (
                      <span className="m-t-subhead">open</span>
                    ) : (
                      <LogTime at={session.end} now={now} />
                    )}
                  </td>
                  <td data-label="Principal" className="m-t-mono-sm">
                    {session.principal}
                  </td>
                  <td data-label="Machine" className="m-t-mono-sm">
                    {session.machine}
                  </td>
                  <td data-label="Transport">{session.transport}</td>
                  <td data-label="Address" className="m-t-mono-sm">
                    {session.address ?? '—'}
                  </td>
                  <td data-label="In" className="m-num">
                    {bytes(session.bytesIn)}
                  </td>
                  <td data-label="Out" className="m-num">
                    {bytes(session.bytesOut)}
                  </td>
                  <td data-label="Forwards" className="m-t-mono-sm">
                    {session.forwards.length === 0
                      ? '—'
                      : session.forwards
                          .map((f) => `${f.host}:${f.port} (${bytes(f.bytes)})`)
                          .join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <MoreRow pages={pages} />
    </section>
  )
}

/** The System tab's lines, or why there are none. */
function SystemLines({
  node,
  pages,
  link,
}: {
  node: string
  pages: LogPages<SystemLogLine>
  link: boolean
}): JSX.Element {
  const now = Date.now()
  const note = link ? (
    <p className="m-t-subhead m-secondary">
      <Icon name="info" /> Lines are read from {node} over its link, as it
      answers now.
    </p>
  ) : null
  if (pages.pages === 0 && pages.error != null)
    return (
      <>
        {note}
        <section className="m-card">
          <EmptyState
            icon="error"
            tone="danger"
            title={
              pages.error.status === 503
                ? `${node} cannot be read now`
                : 'System lines could not be read'
            }
            actions={
              <Button
                variant="secondary"
                icon="refresh"
                onClick={pages.refresh}
              >
                Retry
              </Button>
            }
          >
            {pages.error.message}
          </EmptyState>
        </section>
      </>
    )
  if (pages.pages === 0) return <Loading label="Loading system lines" />
  return (
    <>
      {note}
      <section className="m-card" aria-label={`System log of ${node}`}>
        {pages.records.length === 0 ? (
          <EmptyState icon="dns" title="No lines match." />
        ) : (
          <ol className="m-list m-t-mono-sm">
            {pages.records.map((line) => (
              <li key={line.id} className="m-list__row" data-line={line.id}>
                <span className="m-secondary">
                  <LogTime at={line.at} now={now} />
                </span>{' '}
                <span className="m-tertiary">
                  {line.source}
                  {line.level == null ? '' : ` ${line.level}`}
                </span>{' '}
                <span className="m-wrap-any">{line.text}</span>
              </li>
            ))}
          </ol>
        )}
        <MoreRow pages={pages} />
      </section>
    </>
  )
}

/** The System tab: a node's lines, from the active system-log source. */
function SystemTab({
  filters,
  apply,
}: {
  filters: Record<string, string>
  apply: (filters: Record<string, string>) => void
}): JSX.Element {
  // A viewer who may not read the mesh types the node's name.
  const mesh = useResource(MESH_PATH, asMeshNames)
  const status = useResource(logsPath('status'), asLogsStatusView)
  const node = filters.node ?? ''
  const pages = useLogPages(
    node === '' ? null : logsPath('system', filters),
    asSystemLogLine,
  )
  const nodes = mesh.data?.members.map((member) => member.name)
  const choosing = mesh.data == null && mesh.error == null
  return (
    <>
      {choosing ? (
        <Loading label="Loading the mesh’s nodes" />
      ) : (
        <FilterForm
          key={JSON.stringify(filters)}
          tab="system"
          applied={filters}
          onApply={apply}
          nodes={nodes}
        />
      )}
      {node === '' ? (
        <section className="m-card">
          <EmptyState icon="dns" title="Pick a node to read its system log." />
        </section>
      ) : (
        <SystemLines
          node={node}
          pages={pages}
          link={status.data?.systemSource !== 'opensearch'}
        />
      )}
    </>
  )
}

/** `/logs`, the master only: `audit.read` (and `testDevices.read`). */
export function LogsPage(): JSX.Element {
  const [params, setParams] = useSearchParams()
  const asked = params.get('tab')
  const tab: Tab = asked === 'ssh' || asked === 'system' ? asked : 'commands'
  const filters = filtersOf(tab, params)
  const apply =
    (to: Tab) =>
    (next: Record<string, string>): void => {
      const query = new URLSearchParams()
      if (to !== 'commands') query.set('tab', to)
      for (const [name, value] of Object.entries(next))
        if (value.trim() !== '') query.set(name, value.trim())
      setParams(query)
    }
  const commands = useLogPages(
    tab === 'commands' ? logsPath('device-commands', filters) : null,
    asDeviceCommandRecord,
  )
  const sessions = useLogPages(
    tab === 'ssh' ? logsPath('ssh-sessions', filters) : null,
    asSshSessionRecord,
  )
  return (
    <Page
      crumbs={[{ label: 'Logs' }]}
      title="Logs"
      description="Every device command and SSH session of the last 30 days, and each node’s system log."
      details={<StatusLine />}
    >
      <nav className="m-tabs" aria-label="Logs">
        {TABS.map((entry) => (
          <Link
            key={entry.key}
            className="m-tab"
            to={entry.key === 'commands' ? '/logs' : `/logs?tab=${entry.key}`}
            aria-current={entry.key === tab ? 'page' : undefined}
          >
            <Icon name={entry.icon} />
            {entry.label}
          </Link>
        ))}
      </nav>
      {tab === 'commands' && (
        <>
          <FilterForm
            key={params.toString()}
            tab="commands"
            applied={filters}
            onApply={apply('commands')}
          />
          <CommandTable
            pages={commands}
            linkFlows
            label="Device commands"
            empty="No device commands match."
          />
        </>
      )}
      {tab === 'ssh' && (
        <>
          <FilterForm
            key={params.toString()}
            tab="ssh"
            applied={filters}
            onApply={apply('ssh')}
          />
          <SessionTable pages={sessions} />
        </>
      )}
      {tab === 'system' && (
        <SystemTab filters={filters} apply={apply('system')} />
      )}
    </Page>
  )
}
