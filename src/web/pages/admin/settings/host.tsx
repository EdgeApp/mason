// Settings → Host and Cloud budget (screen-10b-settings-more,
// screen-10-settings): inline forms in their cards. The host's address
// decides where invitation links open, so only an administrator changes it
// (signIn.change); managers read it as a sentence. How long it serves
// without the master is the Cluster card's. The budget caps what cloud
// pools, test machines, test storage and Device Farm spend together in a
// month, and says Device Farm's share while an account serves it.
import { useState, type FormEvent, type JSX } from 'react'
import { Link } from 'react-router'
import {
  asCloudBudget,
  CLOUD_BUDGET_PATH,
  type CloudBudget,
} from '../../../../shared/api/admin.js'
import {
  asCloudSetting,
  asHostSetting,
  CLOUD_BUDGET_SETTING_PATH,
  settingsPath,
  type HostSetting,
} from '../../../../shared/api/settings.js'
import type { Resource } from '../../../hooks/useResource.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { useInvalidations } from '../../../live/LiveProvider.js'
import { Button } from '../../../ui/Button.js'
import { TextInput } from '../../../ui/Field.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, isHttps, Read, SettingsCard, useActions } from './parts.js'

/** What a manager reads of the host. */
export function hostSentence(host: HostSetting): string {
  return `Host address: ${host.origin ?? 'not set'}${
    host.workerOrigin == null
      ? ''
      : `; workers reach it at ${host.workerOrigin}`
  }. Invitation links open there, so only an administrator changes it.`
}

/** An administrator's form: the addresses. */
function HostForm({
  host,
  done,
}: {
  host: HostSetting
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [origin, setOrigin] = useState(host.origin ?? '')
  const [workerOrigin, setWorkerOrigin] = useState(host.workerOrigin ?? '')
  const [errors, setErrors] = useState<{
    origin?: string
    workerOrigin?: string
  }>({})
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const wrong = {
      ...(isHttps(origin) ? {} : { origin: 'Enter an https address.' }),
      ...(workerOrigin.trim() === '' || isHttps(workerOrigin)
        ? {}
        : { workerOrigin: 'Enter an https address, or leave it empty.' }),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    const ok = await actions.run('host', async () => {
      await client.put(settingsPath('host'), asHostSetting, {
        body: {
          origin: origin.trim(),
          ...(workerOrigin.trim() === ''
            ? {}
            : { workerOrigin: workerOrigin.trim() }),
        },
      })
    })
    if (!ok) return
    toast({ text: 'Host saved', icon: 'check_circle' })
    done()
  }
  return (
    <form
      className="m-card__body m-stack"
      aria-label="Host"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-formsection__grid">
        <TextInput
          label="Host address"
          value={origin}
          onChange={setOrigin}
          error={errors.origin}
          placeholder="https://builds.example.com"
          help="The https address people, devices and webhooks use. Invitation links open here."
          inputMode="url"
          autoComplete="url"
          mono
          verbatim
          required
        />
        <TextInput
          label="Worker address"
          optional
          value={workerOrigin}
          onChange={setWorkerOrigin}
          error={errors.workerOrigin}
          placeholder="https://10.0.0.5:9310"
          help="Only when cloud machines reach the host at another address; empty uses the host address."
          inputMode="url"
          autoComplete="off"
          mono
          verbatim
        />
      </div>
      <Failure actions={actions} name="host" />
      <div className="m-form__actions">
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'host'}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

/** Settings → Host; the page reads the area, which Sign-in uses too. */
export function HostCard({
  read,
  admin,
}: {
  read: Resource<HostSetting>
  /** An administrator (signIn.change): the form, else the sentence. */
  admin: boolean
}): JSX.Element {
  return (
    <SettingsCard
      id="host"
      icon="cloud"
      title="Host"
      actions={
        !admin && (
          <span className="m-t-subhead m-tertiary">
            Administrators change this
          </span>
        )
      }
    >
      <Read read={read} what="The host">
        {(host) => (
          <>
            <div className="m-card__body">
              <p className="m-t-callout m-secondary">
                Where the host is served. A host the master makes on
                DigitalOcean fills this in.
              </p>
            </div>
            {admin ? (
              <HostForm host={host} done={read.reload} />
            ) : (
              <div className="m-card__body">
                <p className="m-t-callout m-settings__readonly">
                  {hostSentence(host)}
                </p>
              </div>
            )}
          </>
        )}
      </Read>
    </SettingsCard>
  )
}

/** The monthly budget's form. */
function BudgetForm({
  budget,
  done,
}: {
  budget: number | undefined
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [text, setText] = useState(String(budget ?? 200))
  const [error, setError] = useState<string | undefined>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const dollars = Number(text.trim())
    if (text.trim() === '' || !Number.isFinite(dollars) || dollars < 0) {
      setError('Enter dollars, 0 or more.')
      return
    }
    setError(undefined)
    const ok = await actions.run('budget', async () => {
      await client.put(CLOUD_BUDGET_SETTING_PATH, asCloudSetting, {
        body: { monthlyBudget: dollars },
      })
    })
    if (!ok) return
    toast({ text: `Monthly budget is $${dollars}`, icon: 'check_circle' })
    done()
  }
  return (
    <form
      className="m-stack"
      aria-label="Cloud budget"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-row m-settings__budgetform">
        <TextInput
          label="Monthly budget (dollars)"
          value={text}
          onChange={setText}
          error={error}
          help="One budget for cloud pools, test machines, test storage and Device Farm: once this month’s spend reaches it, pools stop making machines, Device Farm launches no new phones, and test machine and test Space creates are refused."
          inputMode="decimal"
          autoComplete="off"
          mono
          required
        />
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'budget'}
        >
          Save
        </Button>
      </div>
      <Failure actions={actions} name="budget" />
    </form>
  )
}

/**
 * This month's spend against the budget, and Device Farm's share of it, in
 * words: "This month: $14.50 of $200.00, Device Farm $2.04 (…)".
 */
export function deviceFarmLine(budget: CloudBudget): string | undefined {
  const share = budget.deviceFarm
  if (share == null) return undefined
  const rounded = Math.round(share.minutes * 10) / 10
  return `This month: $${(budget.spent ?? share.dollars).toFixed(2)} of $${budget.monthly.toFixed(
    2,
  )}, Device Farm $${share.dollars.toFixed(2)} (${rounded} ${
    rounded === 1 ? 'minute' : 'minutes'
  } in ${share.sessions} ${share.sessions === 1 ? 'session' : 'sessions'}${
    share.running > 0 ? `, ${share.running} running` : ''
  }).`
}

/** Settings → Cloud budget. */
export function BudgetCard(): JSX.Element {
  const invalidations = useInvalidations()
  // Both reads follow either card's save: the budget's here, and Device
  // Farm turned on or off on its own card.
  const read = useResource(settingsPath('cloud'), asCloudSetting, {
    invalidatedBy: ['cloudSettings'],
  })
  // Device Farm's line only while an account serves it.
  const on = read.data?.deviceFarm?.account != null
  const budget = useResource(on ? CLOUD_BUDGET_PATH : null, asCloudBudget, {
    invalidatedBy: ['cloudSettings'],
  })
  const line = budget.data == null ? undefined : deviceFarmLine(budget.data)
  return (
    <SettingsCard id="cloud" icon="cloud" title="Cloud budget">
      <Read read={read} what="The cloud budget">
        {(cloud) => (
          <div className="m-card__body m-stack">
            <p className="m-t-callout m-secondary">
              Pools are edited on the <Link to="/nodes">Nodes</Link> page and
              cloud accounts on the <Link to="/cloud">Cloud</Link> page; Device
              Farm’s phones count too.
            </p>
            <BudgetForm
              budget={cloud.monthlyBudget}
              done={() => invalidations.invalidate('cloudSettings')}
            />
            {on && line != null && (
              <p className="m-t-callout m-settings__readonly">{line}</p>
            )}
          </div>
        )}
      </Read>
    </SettingsCard>
  )
}
