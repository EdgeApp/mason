// Cloud, on the master: the month's budget, then a card per provider account
// and per VM host with its pools and what it spent (`CloudProviders`). An
// account's card has its last check as the master stored it (the page never
// asks the provider on load), and whether an administrator keyed a
// DigitalOcean account, which a host needs; an AWS account shows its access
// key id's last four characters, its region and its Device Farm project.
// Check asks again and shows what it found; managers replace a key or add
// an account in a form sheet, and remove an account after a confirm (tier
// 2). A key is write-only once stored.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useState,
  type FormEvent,
  type JSX,
} from 'react'
import { asUnknown } from 'cleaners'
import {
  asCloudAccountView,
  asCloudAccountViews,
  cloudAccountCheckPath,
  cloudAccountKeyPath,
  cloudAccountPath,
  CLOUD_ACCOUNTS_PATH,
  type CloudAccountCheck,
  type CloudAccountView,
  type CloudProviderName,
} from '../../../../shared/api/cloud.js'
import { relativeTime } from '../../../../shared/format.js'
import type { Permission } from '../../../../shared/permissions.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Page } from '../../../layout/Page.js'
import { useShell } from '../../../layout/ShellContext.js'
import { Alert } from '../../../ui/Alert.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import { FormError, SelectInput, TextInput } from '../../../ui/Field.js'
import { Resize, Reveal, SteadyGroup } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { Sheet } from '../../../ui/Sheet.js'
import { useToast } from '../../../ui/Toast.js'
import {
  RevealedSubmitError,
  Shifting,
  StatePill,
  useSubmit,
} from '../nodes/parts.js'
import { CloudProviders } from '../nodes/pools.js'

export const PROVIDERS: Record<CloudProviderName, string> = {
  digitalocean: 'DigitalOcean',
  nomac: 'NoMac',
  aws: 'Amazon Web Services',
}

/** An AWS account's region and Device Farm project when none is entered. */
const AWS_DEFAULTS = { region: 'us-west-2', project: 'mason' }

/** An access key id as the page shows it: its last four characters. */
export const lastFour = (id: string): string => `…${id.slice(-4)}`

/** A check that is not ok, in words: its pill's key and the line's start. */
const FAILURES: Record<
  Exclude<CloudAccountCheck['state'], 'ok'>,
  { status: string; words: string }
> = {
  refused: { status: 'refused', words: 'Key refused' },
  timeout: { status: 'noanswer', words: 'No answer' },
  unavailable: { status: 'unavailable', words: 'Unavailable' },
  error: { status: 'error', words: 'Check failed' },
}

/** The status pill of an account's last check. */
export const checkStatus = (check: CloudAccountCheck | undefined): string =>
  check == null
    ? 'unchecked'
    : check.state === 'ok'
      ? 'ok'
      : FAILURES[check.state].status

/** A check's outcome in words, for the toast after Check. */
export const checkWords = (check: CloudAccountCheck | undefined): string =>
  check == null
    ? 'not checked'
    : check.state === 'ok'
      ? 'OK'
      : FAILURES[check.state].words

/** NoMac's credit: `$42.50 (12.3 hours)`. */
export const credit = (dollars: number, seconds: number): string =>
  `$${dollars.toFixed(2)} (${(seconds / 3600).toFixed(1)} hours)`

/** The most Macs an account runs at once: as the master last read it, else as the check did; 0 when NoMac has not said. */
const mostOf = (
  check: CloudAccountView['check'],
  mostMacs: number | undefined,
): number => mostMacs ?? check?.nomac?.concurrency ?? 0

/** What the last check found: the provider's facts, or why it failed. */
function CheckState({
  check,
  mostMacs,
}: {
  check: CloudAccountCheck | undefined
  /** A NoMac account's most Macs at once, which the master reads between checks too. */
  mostMacs: number | undefined
}): JSX.Element {
  const limit = (most: number): JSX.Element => (
    <>
      <dt>Macs at a time</dt>
      <dd className="m-num">
        <Shifting value={most} />
      </dd>
    </>
  )
  const most = mostOf(check, mostMacs)
  // Known without a check, and beside one that failed.
  const known = mostMacs != null && <dl className="m-kv">{limit(mostMacs)}</dl>
  if (check == null)
    return (
      <>
        {known}
        <p className="m-t-callout m-cloud__line">Not checked yet.</p>
      </>
    )
  const when = (
    <span className="m-t-subhead m-tertiary">
      Checked{' '}
      <time dateTime={new Date(check.checkedAt).toISOString()}>
        <Shifting value={relativeTime(check.checkedAt, Date.now())} />
      </time>
    </span>
  )
  if (check.state !== 'ok')
    return (
      <>
        <Banner tone="danger" title={FAILURES[check.state].words}>
          {check.message ?? ''}
        </Banner>
        {known}
        {when}
      </>
    )
  return (
    <>
      {check.digitalocean != null && (
        <dl className="m-kv">
          <dt>Account</dt>
          <dd>{check.digitalocean.email}</dd>
          <dt>Droplet limit</dt>
          <dd className="m-num">
            <Shifting value={check.digitalocean.dropletLimit} />
          </dd>
          <dt>Status</dt>
          <dd>{check.digitalocean.status}</dd>
        </dl>
      )}
      {check.aws != null && (
        <dl className="m-kv">
          {check.aws.trialMinutes != null && (
            <>
              <dt>Trial minutes</dt>
              <dd className="m-num">
                <Shifting value={check.aws.trialMinutes.remaining} /> of{' '}
                <Shifting value={check.aws.trialMinutes.total} /> left
              </dd>
            </>
          )}
          <dt>Unmetered devices</dt>
          <dd className="m-num">{unmetered(check.aws.unmeteredDevices)}</dd>
          <dt>Project</dt>
          <dd>
            {'missing' in check.aws.project
              ? `${check.aws.project.name} (made on first use)`
              : check.aws.project.name}
          </dd>
        </dl>
      )}
      {check.nomac != null && (
        <dl className="m-kv">
          <dt>Credit</dt>
          <dd className="m-num">
            <Shifting
              value={credit(check.nomac.credit, check.nomac.spendableSeconds)}
            />
          </dd>
          {most >= 1 && limit(most)}
          {check.nomac.spendingBlocked && (
            <>
              <dt>Spending</dt>
              <dd>Paused for the account</dd>
            </>
          )}
        </dl>
      )}
      {when}
    </>
  )
}

/** AWS's unmetered devices: `2 android, 1 ios`. */
const unmetered = (devices: Record<string, number>): string =>
  Object.entries(devices)
    .map(([platform, count]) => `${count} ${platform.toLowerCase()}`)
    .join(', ') || 'none'

/**
 * Which facts an account's card shows, and those that are words: a change of
 * these cross-fades the facts, where a changed figure fades in its place.
 */
const factsShown = ({
  adminKeyed,
  check,
  mostMacs,
}: CloudAccountView): string =>
  JSON.stringify([
    adminKeyed,
    check?.state,
    check?.state === 'ok' ? undefined : check?.message,
    check?.digitalocean?.email,
    check?.digitalocean?.status,
    check?.aws?.trialMinutes != null,
    check?.aws?.project,
    check?.aws == null ? undefined : unmetered(check.aws.unmeteredDevices),
    check?.nomac?.spendingBlocked,
    mostOf(check, mostMacs) >= 1,
  ])

/**
 * The top of an account's card: its name, provider and id, status and
 * actions, then the keying notice and its last check. It renders again only
 * for its own account, not for each answer about the pools below it.
 */
const AccountCard = memo(function AccountCard({
  account,
  check,
  change,
  removeError,
  onChanged,
  onReplace,
  onRemove,
}: {
  account: CloudAccountView
  /** Why the last Remove was refused. */
  removeError: string | undefined
  /** May ask the provider again (settings.read). */
  check: boolean
  /** May replace the key and remove the account (settings.change). */
  change: boolean
  onChanged: (account: CloudAccountView) => void
  onReplace: (account: CloudAccountView) => void
  onRemove: (account: CloudAccountView) => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | undefined>()
  const ask = async (): Promise<void> => {
    setBusy(true)
    setFailed(undefined)
    try {
      const checked = await client.post(
        cloudAccountCheckPath(account.id),
        asCloudAccountView,
      )
      onChanged(checked)
      toast({
        text: `${checked.name} checked: ${checkWords(checked.check)}`,
        icon: 'refresh',
      })
    } catch (reason) {
      setFailed((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <header
        className="m-card__header m-nodes__nodehead m-nodes__statushead"
        data-account={account.id}
      >
        <span className="m-glyphbox">
          <Icon name="cloud" />
        </span>
        <div className="m-list__main">
          <h2 className="m-t-title3 m-wrap-any">{account.name}</h2>
          <span className="m-t-subhead m-secondary">
            {PROVIDERS[account.provider]} ·{' '}
            <span className="m-t-mono-sm">{account.id}</span>
          </span>
        </div>
        <StatePill status={checkStatus(account.check)} />
        {(check || change) && (
          <div className="m-btngroup">
            {check && (
              <Button
                variant="secondary"
                size="sm"
                icon="refresh"
                busy={busy}
                aria-label={`Check ${account.name}`}
                onClick={() => void ask()}
              >
                Check
              </Button>
            )}
            {change && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon="key"
                  aria-haspopup="dialog"
                  aria-label={`Replace the key of ${account.name}`}
                  onClick={() => onReplace(account)}
                >
                  Replace key
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  icon="delete"
                  aria-haspopup="dialog"
                  aria-label={`Remove ${account.name}`}
                  onClick={() => onRemove(account)}
                >
                  Remove
                </Button>
              </>
            )}
          </div>
        )}
      </header>
      <div className="m-card__body m-stack">
        <Resize>
          <div className="m-swap" key={factsShown(account)}>
            {account.provider === 'digitalocean' &&
              (account.adminKeyed ? (
                <p className="m-t-subhead m-secondary m-cloud__line">
                  Its key was entered by an administrator, so a host may be made
                  in it.
                </p>
              ) : (
                <Banner tone="warning" title="Not keyed by an administrator">
                  No administrator entered this key, so no host is made in it
                  until one replaces it.
                </Banner>
              ))}
            {account.provider === 'aws' && (
              <dl className="m-kv">
                <dt>Access key</dt>
                <dd className="m-t-mono-sm">
                  <Shifting value={lastFour(account.accessKeyId ?? '')} />
                </dd>
                <dt>Region</dt>
                <dd>{account.region ?? AWS_DEFAULTS.region}</dd>
                <dt>Device Farm project</dt>
                <dd className="m-cloud__project">
                  {account.deviceFarmProject ?? AWS_DEFAULTS.project}
                </dd>
              </dl>
            )}
            <CheckState check={account.check} mostMacs={account.mostMacs} />
          </div>
        </Resize>
        <Reveal open={failed != null}>
          {failed != null && <FormError>{failed}</FormError>}
        </Reveal>
        <Reveal open={removeError != null}>
          {removeError != null && <FormError>{removeError}</FormError>}
        </Reveal>
      </div>
    </>
  )
})

/** The help under each provider's key. */
export const KEY_HELP: Record<CloudProviderName, string> = {
  digitalocean:
    'A DigitalOcean personal access token with read and write scope. It is kept in this master’s database and never shown again.',
  nomac:
    'A NoMac API key (nmk_…). It is kept in this master’s database and never shown again.',
  aws: 'The secret access key of an IAM user allowed devicefarm:* on the project, devicefarm:ListDevices and devicefarm:GetAccountSettings. It is kept in this master’s database and never shown again.',
}

/** Add account: the provider, a name and the API key. */
function AddAccountSheet({
  open,
  onClose,
  onAdded,
}: {
  open: boolean
  onClose: () => void
  onAdded: (account: CloudAccountView) => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const formId = useId()
  const [provider, setProvider] = useState<CloudProviderName>('digitalocean')
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [region, setRegion] = useState('')
  const [project, setProject] = useState('')
  const [errors, setErrors] = useState<{
    name?: string
    key?: string
    accessKeyId?: string
  }>({})
  const submit = useSubmit()
  const aws = provider === 'aws'
  const close = (): void => {
    setProvider('digitalocean')
    setName('')
    setKey('')
    setAccessKeyId('')
    setRegion('')
    setProject('')
    setErrors({})
    submit.clear()
    onClose()
  }
  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const wrong = {
      ...(name.trim() === '' ? { name: 'Enter a name.' } : {}),
      ...(key.trim() === ''
        ? { key: aws ? 'Enter the secret access key.' : 'Enter the API key.' }
        : {}),
      ...(aws && accessKeyId.trim() === ''
        ? { accessKeyId: 'Enter the access key ID.' }
        : {}),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    await submit.run(async () => {
      const added = await client.post(CLOUD_ACCOUNTS_PATH, asCloudAccountView, {
        body: {
          provider,
          name: name.trim(),
          key: key.trim(),
          // Only AWS takes these; a blank region or project is the default.
          ...(aws
            ? {
                accessKeyId: accessKeyId.trim(),
                ...(region.trim() === '' ? {} : { region: region.trim() }),
                ...(project.trim() === ''
                  ? {}
                  : { deviceFarmProject: project.trim() }),
              }
            : {}),
        },
      })
      toast({ text: `${added.name} added`, icon: 'cloud' })
      onAdded(added)
      close()
    })
  }
  return (
    <Sheet
      open={open}
      onClose={close}
      dirty={
        name !== '' ||
        key !== '' ||
        accessKeyId !== '' ||
        region !== '' ||
        project !== '' ||
        provider !== 'digitalocean'
      }
      title="Add a cloud account"
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={submit.busy}
          >
            Add account
          </Button>
        </>
      )}
    >
      <form
        id={formId}
        name="cloud-account"
        className="m-stack"
        noValidate
        onSubmit={(event) => void send(event)}
      >
        <SelectInput
          label="Provider"
          name="provider"
          value={provider}
          onChange={(value) => setProvider(value as CloudProviderName)}
          options={[
            { value: 'digitalocean', label: 'DigitalOcean' },
            { value: 'nomac', label: 'NoMac' },
            { value: 'aws', label: 'Amazon Web Services' },
          ]}
        />
        {/* What the provider asks changes as one; the fields it keeps keep their text. */}
        <SteadyGroup id={provider} className="m-swap">
          <TextInput
            label="Name"
            name="name"
            value={name}
            onChange={setName}
            error={errors.name}
            placeholder={PROVIDERS[provider]}
            maxLength={80}
            autoComplete="off"
            required
          />
          {aws && (
            <TextInput
              label="Access key ID"
              name="accessKeyId"
              value={accessKeyId}
              onChange={setAccessKeyId}
              error={errors.accessKeyId}
              placeholder="AKIA…"
              maxLength={20}
              autoComplete="off"
              mono
              verbatim
              required
            />
          )}
          <TextInput
            label={aws ? 'Secret access key' : 'API key'}
            name="key"
            type="password"
            value={key}
            onChange={setKey}
            error={errors.key}
            help={KEY_HELP[provider]}
            autoComplete="off"
            mono
            verbatim
            required
          />
          {aws && (
            <>
              <TextInput
                label="Region"
                name="region"
                value={region}
                onChange={setRegion}
                placeholder={AWS_DEFAULTS.region}
                help="Stored for EC2 later; Device Farm runs in us-west-2."
                maxLength={30}
                autoComplete="off"
                verbatim
              />
              <TextInput
                label="Device Farm project"
                name="deviceFarmProject"
                value={project}
                onChange={setProject}
                placeholder={AWS_DEFAULTS.project}
                help="A project name, made on first use, or a project ARN."
                maxLength={256}
                autoComplete="off"
                verbatim
              />
            </>
          )}
        </SteadyGroup>
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
}

/** Replace key: the new key, write-only, and an AWS account's new key id. */
function ReplaceKeySheet({
  account,
  onClose,
  onReplaced,
}: {
  account: CloudAccountView | undefined
  onClose: () => void
  onReplaced: (account: CloudAccountView) => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const formId = useId()
  const [key, setKey] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [wrong, setWrong] = useState<string | undefined>()
  const submit = useSubmit()
  const aws = account?.provider === 'aws'
  const close = (): void => {
    setKey('')
    setAccessKeyId('')
    setWrong(undefined)
    submit.clear()
    onClose()
  }
  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (account == null) return
    if (key.trim() === '') {
      setWrong('Enter the new API key.')
      return
    }
    setWrong(undefined)
    await submit.run(async () => {
      const replaced = await client.put(
        cloudAccountKeyPath(account.id),
        asCloudAccountView,
        {
          body: {
            key: key.trim(),
            ...(aws && accessKeyId.trim() !== ''
              ? { accessKeyId: accessKeyId.trim() }
              : {}),
          },
        },
      )
      toast({ text: `The key of ${replaced.name} is replaced`, icon: 'key' })
      onReplaced(replaced)
      close()
    })
  }
  return (
    <Sheet
      open={account != null}
      onClose={close}
      dirty={key !== '' || accessKeyId !== ''}
      title={`Replace the key of ${account?.name ?? ''}`}
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={submit.busy}
          >
            Replace key
          </Button>
        </>
      )}
    >
      <form
        id={formId}
        name="cloud-key"
        className="m-stack"
        noValidate
        onSubmit={(event) => void send(event)}
      >
        {aws && (
          <TextInput
            label="New access key ID"
            name="accessKeyId"
            value={accessKeyId}
            onChange={setAccessKeyId}
            help={`AWS gives a new key ID with each new secret. Leave it empty to keep ${account?.accessKeyId == null ? 'the current one' : `the one ending ${lastFour(account.accessKeyId)}`}.`}
            placeholder="AKIA…"
            maxLength={20}
            autoComplete="off"
            mono
            verbatim
          />
        )}
        <TextInput
          label={aws ? 'New secret access key' : 'New API key'}
          name="key"
          type="password"
          value={key}
          onChange={setKey}
          error={wrong}
          help="Kept in this master’s database and never shown again. Entered by an administrator, a host may be made in the account."
          autoComplete="off"
          mono
          verbatim
          required
        />
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
}

/** `/cloud`, the master only. */
export function CloudPage(): JSX.Element {
  const { session } = useShell()
  const client = useApi()
  const toast = useToast()
  const may = (permission: Permission): boolean =>
    session.permissions.includes(permission)
  const check = may('settings.read')
  const change = may('settings.change')
  const read = useResource(CLOUD_ACCOUNTS_PATH, asCloudAccountViews)
  // The list as the actions since its read left it.
  const [list, setList] = useState<CloudAccountView[] | undefined>()
  useEffect(() => {
    if (read.data != null) setList(read.data)
  }, [read.data])
  const accounts = list ?? read.data
  const [adding, setAdding] = useState(false)
  const [replacing, setReplacing] = useState<CloudAccountView | undefined>()
  const [removing, setRemoving] = useState<CloudAccountView | undefined>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<Record<string, string>>({})
  const update = useCallback(
    (account: CloudAccountView): void =>
      setList((was) =>
        was?.map((one) => (one.id === account.id ? account : one)),
      ),
    [],
  )
  const askRemove = useCallback((account: CloudAccountView): void => {
    setFailed(({ [account.id]: _, ...rest }) => rest)
    setRemoving(account)
  }, [])
  const remove = async (account: CloudAccountView): Promise<void> => {
    setBusy(true)
    try {
      await client.delete(cloudAccountPath(account.id), asUnknown)
      setList((was) => was?.filter((one) => one.id !== account.id))
      toast({ text: `${account.name} removed`, icon: 'delete' })
    } catch (reason) {
      setFailed((was) => ({
        ...was,
        [account.id]: (reason as Error).message,
      }))
    } finally {
      setBusy(false)
      setRemoving(undefined)
    }
  }
  const drawAccount = useCallback(
    (account: CloudAccountView): JSX.Element => (
      <AccountCard
        account={account}
        check={check}
        change={change}
        removeError={failed[account.id]}
        onChanged={update}
        onReplace={setReplacing}
        onRemove={askRemove}
      />
    ),
    [check, change, failed, update, askRemove],
  )
  return (
    <Page
      crumbs={[{ label: 'Cloud' }]}
      title="Cloud"
      description="The accounts Mason runs machines in, the pools it makes in each, and what they cost."
      actions={
        change ? (
          <Button
            variant="primary"
            icon="add"
            aria-haspopup="dialog"
            onClick={() => setAdding(true)}
          >
            Add account
          </Button>
        ) : undefined
      }
    >
      <CloudProviders
        accounts={accounts}
        error={read.error?.message}
        reload={read.reload}
        canChange={change}
        canSetUp={may('nodes.change')}
        // Test devices opens with the first; its VMs tab with the second.
        seesTests={may('testDevices.read') && may('testMachines.lease')}
      >
        {drawAccount}
      </CloudProviders>
      {change && (
        <>
          <AddAccountSheet
            open={adding}
            onClose={() => setAdding(false)}
            onAdded={(account) =>
              setList((was) => [...(was ?? read.data ?? []), account])
            }
          />
          <ReplaceKeySheet
            account={replacing}
            onClose={() => setReplacing(undefined)}
            onReplaced={update}
          />
          <Alert
            open={removing != null}
            title={`Remove ${removing?.name ?? ''}?`}
            message="Mason forgets its key: no pool or host can be made in it any more. An account a pool or the host still uses cannot be removed."
            cancel="Keep it"
            confirm="Remove"
            tone="danger"
            busy={busy}
            onCancel={() => setRemoving(undefined)}
            onConfirm={() => {
              if (removing != null) void remove(removing)
            }}
          />
        </>
      )}
    </Page>
  )
}
