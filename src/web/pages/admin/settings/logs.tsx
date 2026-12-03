// Settings → Logs: where the master keeps its device-command, SSH and system
// records. The local store keeps 30 days; OpenSearch, once connected, keeps
// them for its retention, and the master copies the local store's last 30
// days in as it switches. Everyone with settings.change reads the store, its
// health, the queue and the last write; only an administrator (signIn.change)
// tests and connects a cluster, disconnects it, sets the retention, creates
// one on DigitalOcean and deletes a cluster Mason created.
import {
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
} from 'cleaners'
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react'
import {
  CLOUD_ACCOUNTS_PATH,
  asCloudAccountViews,
} from '../../../../shared/api/cloud.js'
import {
  asOpenSearchCheckResult,
  asOpenSearchOptions,
  asOpenSearchStatus,
  asProvisionedCluster,
  asProvisionStatus,
  LOG_SHIPPING_SETTING_PATH,
  OPENSEARCH_CHECK_PATH,
  OPENSEARCH_OPTIONS_PATH,
  OPENSEARCH_PROVISION_PATH,
  OPENSEARCH_PROVISIONED_PATH,
  OPENSEARCH_STATUS_PATH,
  type ClusterHealth,
  type OpenSearchCheckResult,
  type OpenSearchStatus,
  type ProvisionedCluster,
} from '../../../../shared/api/logShipping.js'
import { count, relativeTime } from '../../../../shared/format.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Alert } from '../../../ui/Alert.js'
import { Button, ButtonLink } from '../../../ui/Button.js'
import {
  FormError,
  PasswordInput,
  SelectInput,
  TextAreaInput,
  TextInput,
} from '../../../ui/Field.js'
import { Sheet } from '../../../ui/Sheet.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, isHttps, Read, SettingsCard, useActions } from './parts.js'

/** OpenSearch's retention bounds, in days; the local store keeps 30. */
export const RETENTION_MIN = 30
export const RETENTION_MAX = 365
/** How often the card reads the status while a switch or a create runs. */
export const LOGS_REFRESH_MS = 2000
/** How long the card keeps reading after a change it made. */
export const LOGS_SETTLE_MS = 30_000

/** The `logShipping` area as an administrator reads it: the password only as set. */
export interface LogShippingView {
  store: 'local' | 'opensearch'
  url?: string
  username?: string
  password?: { set: boolean }
  caCertificate?: string
  retentionDays?: number
  provisioned?: ProvisionedCluster
}

export const asLogShippingView = asObject<LogShippingView>({
  store: asValue('local', 'opensearch'),
  url: asOptional(asString),
  username: asOptional(asString),
  password: asOptional(asObject({ set: asBoolean })),
  caCertificate: asOptional(asString),
  retentionDays: asOptional(asNumber),
  provisioned: asOptional(asProvisionedCluster),
})

/** The form starts again from what is stored whenever that changes. */
export const formKey = (setting: LogShippingView): string =>
  JSON.stringify([
    setting.store,
    setting.url,
    setting.username,
    setting.password?.set,
    setting.caCertificate,
    setting.retentionDays,
  ])

/** The store as the card says it. */
export function storeSentence(status: OpenSearchStatus): string {
  if (status.store === 'local') return 'Local store, 30 days'
  const connection = status.connection
  return [
    `OpenSearch ${connection?.host ?? ''}`.trim(),
    connection?.version,
    connection?.health == null ? undefined : `health ${connection.health}`,
    `${status.retentionDays} days`,
    status.retention === 'ism' ? 'retention by ISM' : 'retention by the master',
  ]
    .filter((part) => part != null)
    .join(', ')
}

/**
 * Queue bytes in powers of 1,024, the unit `logShipping.queueMb` and the
 * bound notice count in: `0 B`, `2.4 MB`, `64 MB`, `1 GB`.
 */
export function queueBytes(size: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const shown =
    unit === 0 ? String(value) : value.toFixed(1).replace(/\.0$/, '')
  return `${shown} ${units[unit]}`
}

/** The queue as the card says it. */
export const queueSentence = (queue: OpenSearchStatus['queue']): string =>
  `Queue: ${count(queue.rows)} ${queue.rows === 1 ? 'row' : 'rows'}, ${queueBytes(
    queue.bytes,
  )} of ${queueBytes(queue.boundBytes)}${
    queue.droppedSystem > 0
      ? `, ${count(queue.droppedSystem)} system ${
          queue.droppedSystem === 1 ? 'line' : 'lines'
        } dropped`
      : ''
  }`

/** Typed days, when they are whole days within OpenSearch's bounds. */
export function retentionDays(text: string): number | undefined {
  if (!/^[0-9]+$/.test(text.trim())) return undefined
  const days = Number(text.trim())
  return days >= RETENTION_MIN && days <= RETENTION_MAX ? days : undefined
}

/** A switch's percentage, 0 to 100. */
export const switchPercent = (copied: number, total: number): number =>
  total <= 0 ? 0 : Math.min(100, Math.round((copied / total) * 100))

/** Whether the card reads its status again every LOGS_REFRESH_MS. */
export const logsPending = (status: OpenSearchStatus | undefined): boolean =>
  status != null &&
  ((status.switch != null && status.switch.phase !== 'done') ||
    status.provisioned?.state === 'creating')

const HEALTH: Record<ClusterHealth, string> = {
  green: 'healthy',
  yellow: 'degraded',
  red: 'error',
}

const CLUSTER_STATE: Record<ProvisionedCluster['state'], string> = {
  creating: 'creating',
  online: 'ready',
  failed: 'failed',
}

/** The store, its health, the switch, the queue, the last write, the cluster Mason created. */
function StoreStatus({ status }: { status: OpenSearchStatus }): JSX.Element {
  const now = Date.now()
  const running = status.switch != null && status.switch.phase !== 'done'
  const percent =
    status.switch == null
      ? 0
      : switchPercent(status.switch.copied, status.switch.total)
  const cluster = status.provisioned
  return (
    <div className="m-card__body m-stack">
      <p className="m-t-callout m-secondary">
        Device commands, SSH sessions and every node’s system lines. The local
        store keeps 30 days; OpenSearch keeps them for its retention and
        replaces the local store while it is connected.
      </p>
      <div className="m-row">
        <p className="m-t-callout m-settings__readonly" data-logs="store">
          {storeSentence(status)}
        </p>
        {status.store === 'opensearch' && status.connection?.health != null && (
          <StatusPill
            status={HEALTH[status.connection.health]}
            label={`Health ${status.connection.health}`}
          />
        )}
      </div>
      {status.retentionMessage != null && (
        <p className="m-t-subhead m-secondary">{status.retentionMessage}</p>
      )}
      {status.switch != null && (running || status.switch.error != null) && (
        <div className="m-stack" data-logs="switch">
          <p className="m-t-subhead">
            Switching to OpenSearch: {status.switch.phase},{' '}
            {count(status.switch.copied)} of {count(status.switch.total)}{' '}
            records copied
          </p>
          <div
            className="m-progress"
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`Switching to OpenSearch, ${percent}%`}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
          {status.switch.error != null && (
            <FormError>{status.switch.error}</FormError>
          )}
        </div>
      )}
      <p className="m-t-subhead m-secondary" data-logs="queue">
        {queueSentence(status.queue)}
      </p>
      {status.lastWrite != null && (
        <p className="m-t-subhead m-secondary" data-logs="last-write">
          Last write {relativeTime(status.lastWrite.at, now)}
          {status.lastWrite.ok
            ? ''
            : ` failed: ${status.lastWrite.error ?? ''}`}
        </p>
      )}
      {status.unreachableSince != null && (
        <FormError>
          OpenSearch unreachable since{' '}
          {relativeTime(status.unreachableSince, now)}
          {status.lastProbe?.error == null ? '' : `: ${status.lastProbe.error}`}
        </FormError>
      )}
      {status.rejected > 0 && (
        <p className="m-t-subhead m-secondary" data-logs="rejected">
          {count(status.rejected)} malformed{' '}
          {status.rejected === 1 ? 'row' : 'rows'} kept aside in the rejected
          index
        </p>
      )}
      {cluster != null && (
        <div className="m-row" data-logs="cluster">
          <p className="m-t-subhead">
            DigitalOcean cluster {cluster.name} in {cluster.region}
            {cluster.state === 'creating'
              ? `, creating since ${relativeTime(cluster.createdAt, now)}`
              : ''}
            {cluster.state === 'failed' && cluster.error != null
              ? `: ${cluster.error}`
              : ''}
          </p>
          <StatusPill
            status={CLUSTER_STATE[cluster.state]}
            label={cluster.state}
          />
        </div>
      )}
    </div>
  )
}

/** Whether two URLs name the same origin; an unreadable one names none. */
function sameOrigin(a: string, b: string | undefined): boolean {
  try {
    return b != null && new URL(a.trim()).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** An administrator's connection form: test it, connect, or save the retention. */
function ConnectionForm({
  setting,
  connected,
  done,
}: {
  setting: LogShippingView
  connected: boolean
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [url, setUrl] = useState(setting.url ?? '')
  const [username, setUsername] = useState(setting.username ?? '')
  const [password, setPassword] = useState('')
  const [ca, setCa] = useState(setting.caCertificate ?? '')
  const [days, setDays] = useState(
    String(setting.retentionDays ?? RETENTION_MIN),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [checked, setChecked] = useState<OpenSearchCheckResult | undefined>()
  const stored = setting.password?.set === true
  /** The fields, checked; undefined when one is wrong. */
  const fields = ():
    | {
        url: string
        username: string
        password: string | { keep: true }
        caCertificate?: string
        retentionDays: number
      }
    | undefined => {
    const found: Record<string, string> = {}
    if (!isHttps(url)) found.url = 'Enter the cluster’s https address.'
    if (username.trim() === '') found.username = 'Enter the username.'
    if (password === '' && !stored) found.password = 'Enter the password.'
    // The master keeps its stored password only for its URL and username.
    else if (password === '' && !sameOrigin(url, setting.url))
      found.password = 'Enter the password for the new URL.'
    else if (password === '' && username.trim() !== setting.username)
      found.password = 'Enter the password for the new username.'
    const retention = retentionDays(days)
    if (retention == null)
      found.days = `Enter whole days from ${RETENTION_MIN} to ${RETENTION_MAX}.`
    setErrors(found)
    if (Object.keys(found).length > 0 || retention == null) return undefined
    return {
      url: url.trim(),
      username: username.trim(),
      password: password === '' ? { keep: true } : password,
      ...(ca.trim() === '' ? {} : { caCertificate: ca.trim() }),
      retentionDays: retention,
    }
  }
  const test = async (): Promise<void> => {
    const body = fields()
    if (body == null) return
    setChecked(undefined)
    await actions.run('check', async () => {
      setChecked(
        await client.post(OPENSEARCH_CHECK_PATH, asOpenSearchCheckResult, {
          body: {
            url: body.url,
            username: body.username,
            password: body.password,
            ...(body.caCertificate == null
              ? {}
              : { caCertificate: body.caCertificate }),
          },
        }),
      )
    })
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const body = fields()
    if (body == null) return
    const ok = await actions.run('connect', async () => {
      await client.put(LOG_SHIPPING_SETTING_PATH, asUnknown, {
        body: {
          ...body,
          store: 'opensearch',
          // An emptied field clears a stored certificate.
          ...(body.caCertificate == null && setting.caCertificate != null
            ? { caCertificate: '' }
            : {}),
        },
      })
    })
    if (!ok) return
    setPassword('')
    toast({
      text: connected ? 'OpenSearch saved' : 'Connecting OpenSearch',
      icon: 'check_circle',
    })
    done()
  }
  return (
    <form
      className="m-card__body m-stack"
      aria-label="OpenSearch connection"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-formsection__grid">
        <TextInput
          label="URL"
          name="url"
          value={url}
          onChange={setUrl}
          error={errors.url}
          placeholder="https://logs.example.com:9200"
          autoComplete="off"
          mono
          verbatim
          required
        />
        <TextInput
          label="Username"
          name="username"
          value={username}
          onChange={setUsername}
          error={errors.username}
          autoComplete="off"
          mono
          verbatim
          required
        />
        <PasswordInput
          label="Password"
          name="password"
          value={password}
          onChange={setPassword}
          error={errors.password}
          placeholder={stored ? 'Set — leave empty to keep it' : undefined}
          help={stored ? 'Set' : undefined}
          autoComplete="new-password"
          required={!stored}
        />
        <TextInput
          label="Retention days"
          name="retentionDays"
          value={days}
          onChange={setDays}
          error={errors.days}
          help={`How long OpenSearch keeps records: ${RETENTION_MIN}–${RETENTION_MAX}. The local store keeps 30.`}
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
      </div>
      <TextAreaInput
        label="CA certificate"
        name="caCertificate"
        optional
        value={ca}
        onChange={setCa}
        help="A PEM certificate, for a cluster with a private CA."
        rows={4}
        mono
      />
      {checked != null && (
        <p className="m-t-subhead" data-logs="check" role="status">
          Reached OpenSearch {checked.version}, cluster {checked.clusterName},
          health {checked.health}
          {checked.ism ? ', with ISM' : ', without ISM'}
        </p>
      )}
      <Failure actions={actions} name="check" />
      <Failure actions={actions} name="connect" />
      <div className="m-form__actions">
        <Button
          variant="secondary"
          icon="sync"
          busy={actions.busy === 'check'}
          onClick={() => void test()}
        >
          Test connection
        </Button>
        <Button
          variant="primary"
          type="submit"
          icon={connected ? 'check' : 'link'}
          busy={actions.busy === 'connect'}
        >
          {connected ? 'Save' : 'Connect'}
        </Button>
      </div>
    </form>
  )
}

/** Create on DigitalOcean: an account, a region, a size and a version, then a confirmation. */
function CreateClusterSheet({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: () => void
}): JSX.Element {
  const id = useId()
  const client = useApi()
  const actions = useActions()
  const accounts = useResource(
    open ? CLOUD_ACCOUNTS_PATH : null,
    asCloudAccountViews,
  )
  const digitalOcean = (accounts.data ?? []).filter(
    (account) => account.provider === 'digitalocean',
  )
  // Whoever holds the account holds the cluster and every record in it: only
  // a key an administrator entered is offered.
  const ocean = digitalOcean.filter((account) => account.adminKeyed)
  const [chosen, setChosen] = useState<string | undefined>()
  const account = chosen ?? ocean[0]?.id
  const options = useResource(
    open && account != null
      ? `${OPENSEARCH_OPTIONS_PATH}?account=${encodeURIComponent(account)}`
      : null,
    asOpenSearchOptions,
  )
  const [region, setRegion] = useState('')
  const [size, setSize] = useState('')
  const [version, setVersion] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [confirming, setConfirming] = useState(false)
  const accountName =
    ocean.find((entry) => entry.id === account)?.name ?? account ?? ''
  const close = (): void => {
    setChosen(undefined)
    setRegion('')
    setSize('')
    setVersion('')
    setErrors({})
    setConfirming(false)
    actions.clear()
    onClose()
  }
  const review = (event: FormEvent): void => {
    event.preventDefault()
    const found: Record<string, string> = {}
    if (region === '') found.region = 'Choose a region.'
    if (size === '') found.size = 'Choose a size.'
    setErrors(found)
    if (Object.keys(found).length === 0) setConfirming(true)
  }
  const create = async (): Promise<void> => {
    if (account == null) return
    const ok = await actions.run('provision', async () => {
      await client.post(OPENSEARCH_PROVISION_PATH, asProvisionStatus, {
        body: {
          account,
          region,
          size,
          ...(version === '' ? {} : { version }),
        },
      })
    })
    setConfirming(false)
    if (!ok) return
    onCreated()
    close()
  }
  const formId = `${id}-form`
  const choose = (label: string): { value: string; label: string } => ({
    value: '',
    label,
  })
  let content: ReactNode
  if (accounts.data != null && ocean.length === 0 && digitalOcean.length > 0)
    content = (
      <div className="m-stack" data-logs="no-vouched-account">
        <p className="m-t-callout">
          An administrator must re-enter a DigitalOcean account’s key under
          Cloud before Mason creates the cluster in it: whoever holds the
          account holds the cluster and every record in it.
        </p>
        <ButtonLink to="/cloud" variant="tinted" size="sm" icon="cloud">
          Cloud accounts
        </ButtonLink>
      </div>
    )
  else if (accounts.data != null && ocean.length === 0)
    content = (
      <div className="m-stack" data-logs="no-account">
        <p className="m-t-callout">
          Add a DigitalOcean account under Cloud first: Mason creates the
          cluster with its key.
        </p>
        <ButtonLink to="/cloud" variant="tinted" size="sm" icon="cloud">
          Cloud accounts
        </ButtonLink>
      </div>
    )
  else
    content = (
      <form
        id={formId}
        className="m-stack"
        name="opensearch-create"
        noValidate
        onSubmit={review}
      >
        <SelectInput
          label="Account"
          name="account"
          value={account ?? ''}
          onChange={(value) => {
            setChosen(value)
            setRegion('')
            setSize('')
            setVersion('')
          }}
          options={ocean.map((entry) => ({
            value: entry.id,
            label: entry.name,
          }))}
          help={
            ocean.length < digitalOcean.length
              ? 'Only accounts whose key an administrator entered.'
              : undefined
          }
        />
        {options.error != null && (
          <FormError>
            DigitalOcean’s options could not be read: {options.error.message}
          </FormError>
        )}
        <SelectInput
          label="Region"
          name="region"
          value={region}
          onChange={setRegion}
          error={errors.region}
          disabled={options.data == null}
          options={[
            choose('Choose a region'),
            ...(options.data?.regions ?? []),
          ]}
        />
        <SelectInput
          label="Size"
          name="size"
          value={size}
          onChange={setSize}
          error={errors.size}
          disabled={options.data == null}
          help="One node; billed by DigitalOcean, outside the cloud budget."
          options={[choose('Choose a size'), ...(options.data?.sizes ?? [])]}
        />
        <SelectInput
          label="Version"
          name="version"
          value={version}
          onChange={setVersion}
          disabled={options.data == null}
          options={[
            choose('The newest'),
            ...[...(options.data?.versions ?? [])].reverse(),
          ]}
        />
        <Failure actions={actions} name="provision" />
      </form>
    )
  return (
    <>
      <Sheet
        open={open}
        onClose={close}
        dirty={region !== '' || size !== ''}
        title="Create on DigitalOcean"
        footer={(requestClose) => (
          <>
            <Button variant="secondary" onClick={requestClose}>
              Cancel
            </Button>
            {ocean.length > 0 && (
              <Button
                variant="primary"
                type="submit"
                form={formId}
                icon="add"
                busy={actions.busy === 'provision'}
              >
                Create cluster
              </Button>
            )}
          </>
        )}
      >
        {content}
      </Sheet>
      <Alert
        open={confirming}
        title="Create a billed cluster?"
        message={`This creates a billed Managed OpenSearch cluster in ${accountName}.`}
        confirm="Create cluster"
        busy={actions.busy === 'provision'}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void create()}
      />
    </>
  )
}

/** Settings → Logs: the store's status for everyone here, its controls for administrators. */
export function LogsCard({
  admin,
}: {
  /** An administrator (signIn.change): connect, disconnect, create, delete. */
  admin: boolean
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const status = useResource(OPENSEARCH_STATUS_PATH, asOpenSearchStatus)
  const setting = useResource(
    admin ? LOG_SHIPPING_SETTING_PATH : null,
    asLogShippingView,
  )
  const [creating, setCreating] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // After a change of its own the card reads again for a while: the master
  // starts the switch, and learns the cluster's version and health, just after.
  const [settleUntil, setSettleUntil] = useState(0)
  const pending = logsPending(status.data) || Date.now() < settleUntil
  const reloadStatus = status.reload
  const reloadSetting = setting.reload
  useEffect(() => {
    if (!pending) return undefined
    const timer = setInterval(reloadStatus, LOGS_REFRESH_MS)
    return (): void => clearInterval(timer)
  }, [pending, reloadStatus])
  // The stored setting follows the store and the cluster Mason created; a
  // change of either (a cluster come online and connected) reads on a while.
  const shape = `${status.data?.store}/${status.data?.provisioned?.name}/${status.data?.provisioned?.state}`
  const seen = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (status.data == null) return
    if (seen.current != null && seen.current !== shape) {
      reloadSetting()
      setSettleUntil(Date.now() + LOGS_SETTLE_MS)
    }
    seen.current = shape
  }, [shape, status.data, reloadSetting])
  const changed = (): void => {
    reloadStatus()
    reloadSetting()
    setSettleUntil(Date.now() + LOGS_SETTLE_MS)
  }
  const store = status.data?.store
  const cluster = status.data?.provisioned
  const accounts = useResource(
    admin && cluster != null ? CLOUD_ACCOUNTS_PATH : null,
    asCloudAccountViews,
  )
  const accountName =
    accounts.data?.find((entry) => entry.id === cluster?.account)?.name ??
    cluster?.account
  const disconnect = async (): Promise<void> => {
    const ok = await actions.run('disconnect', async () => {
      await client.put(LOG_SHIPPING_SETTING_PATH, asUnknown, {
        body: { store: 'local' },
      })
    })
    setDisconnecting(false)
    if (!ok) return
    toast({ text: 'Logs kept on this master', icon: 'check_circle' })
    changed()
  }
  const remove = async (name: string): Promise<void> => {
    const ok = await actions.run('delete', async () => {
      await client.delete(OPENSEARCH_PROVISIONED_PATH, asUnknown, {
        body: { confirm: name },
      })
    })
    setDeleting(false)
    if (!ok) return
    toast({ text: `${name} deleted`, icon: 'delete' })
    changed()
  }
  const header = admin ? (
    <div className="m-row">
      {store === 'opensearch' && (
        <Button
          variant="danger"
          size="sm"
          icon="do_not_disturb_on"
          onClick={() => setDisconnecting(true)}
        >
          Disconnect
        </Button>
      )}
      {store === 'local' && cluster != null && (
        <Button
          variant="danger"
          size="sm"
          icon="delete"
          onClick={() => setDeleting(true)}
        >
          Delete cluster
        </Button>
      )}
      {store === 'local' &&
        // A failed cluster that was created is deleted before another create.
        (cluster == null ||
          (cluster.state === 'failed' && cluster.databaseId === '')) && (
          <Button
            variant="tinted"
            size="sm"
            icon="add"
            onClick={() => setCreating(true)}
          >
            Create on DigitalOcean
          </Button>
        )}
    </div>
  ) : (
    <span className="m-t-subhead m-tertiary">Administrators change this</span>
  )
  return (
    <SettingsCard id="logs" icon="description" title="Logs" actions={header}>
      <Read read={status} what="The log store">
        {(data) => (
          <>
            <StoreStatus status={data} />
            {(['disconnect', 'delete'] as const).map((name) =>
              actions.failed(name) == null ? null : (
                <div className="m-card__body" key={name}>
                  <Failure actions={actions} name={name} />
                </div>
              ),
            )}
            {data.provisioned?.state === 'creating' &&
            data.store !== 'opensearch'
              ? // The master connects the cluster once it is online, and
                // refuses another meanwhile.
                admin && (
                  <div className="m-card__body m-t-subhead m-secondary">
                    {data.provisioned.name} is connected once it is online. To
                    connect another cluster, delete it first.
                  </div>
                )
              : admin &&
                setting.data != null && (
                  <ConnectionForm
                    key={formKey(setting.data)}
                    setting={setting.data}
                    connected={data.store === 'opensearch'}
                    done={changed}
                  />
                )}
          </>
        )}
      </Read>
      {admin && (
        <>
          <CreateClusterSheet
            open={creating}
            onClose={() => setCreating(false)}
            onCreated={() => {
              toast({ text: 'Creating the cluster', icon: 'cloud' })
              changed()
            }}
          />
          <Alert
            open={disconnecting}
            title="Disconnect OpenSearch?"
            message="New records will be kept on this master. OpenSearch keeps its history."
            confirm="Disconnect"
            tone="danger"
            busy={actions.busy === 'disconnect'}
            onCancel={() => setDisconnecting(false)}
            onConfirm={() => void disconnect()}
          />
          {cluster != null && (
            <Alert
              open={deleting}
              title={`Delete the cluster ${cluster.name}?`}
              message={`This deletes ${cluster.name} and every record in it from ${accountName}.`}
              confirm="Delete cluster"
              tone="danger"
              typeToConfirm={cluster.name}
              busy={actions.busy === 'delete'}
              onCancel={() => setDeleting(false)}
              onConfirm={() => void remove(cluster.name)}
            />
          )}
        </>
      )}
    </SettingsCard>
  )
}
