// Settings → Device Farm (screen-10b-settings-more): the `aws` account that
// serves AWS Device Farm's cloud phones on the master's engine, or Off, and
// each `aws` account's own limits — how many phones at once, the idle
// release, the longest session, the price a minute and an optional monthly
// cap — each row saved on its own, an account with no entry on the
// defaults. Under the form: what the master's engine says, the catalog's
// models by platform, and this month's minutes and dollars. Device Farm's
// spend counts against the one cloud budget (the Cloud budget card).
import { useState, type FormEvent, type JSX } from 'react'
import {
  asDeviceFarmCatalog,
  cloudCatalogPath,
  type DeviceFarmCatalog,
} from '../../../../shared/api/cloud.js'
import {
  asDeviceFarmView,
  DEVICE_FARM_BOUNDS,
  DEVICE_FARM_SETTING_PATH,
  type DeviceFarmChange,
  type DeviceFarmEngineView,
  type DeviceFarmLimits,
  type DeviceFarmMonthView,
  type DeviceFarmView,
} from '../../../../shared/api/settings.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { useInvalidations } from '../../../live/LiveProvider.js'
import { Button } from '../../../ui/Button.js'
import { SelectInput, TextInput } from '../../../ui/Field.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, Read, SettingsCard, useActions } from './parts.js'

/** What each limit's field holds, in its refusal's words. */
const UNITS: Record<keyof DeviceFarmLimits, string> = {
  maxDevices: 'whole devices',
  idleReleaseMinutes: 'whole minutes',
  sessionMinutes: 'whole minutes',
  pricePerMinute: 'dollars',
  monthlyBudget: 'dollars',
}

/** Each limit's bounds, the master's own, with the words that refuse a value outside them. */
const BOUNDS = Object.fromEntries(
  (Object.keys(DEVICE_FARM_BOUNDS) as Array<keyof DeviceFarmLimits>).map(
    (field) => {
      const { min, max, whole } = DEVICE_FARM_BOUNDS[field]
      return [
        field,
        {
          min,
          max,
          whole,
          words: `Enter ${UNITS[field]} from ${min} to ${max}${
            field === 'monthlyBudget' ? ', or leave it empty' : ''
          }.`,
        },
      ]
    },
  ),
) as Record<
  keyof DeviceFarmLimits,
  { min: number; max: number; whole: boolean; words: string }
>

/** A row's fields as typed. */
export type LimitsText = Record<keyof DeviceFarmLimits, string>

/** Limits as a row's fields show them; no cap is empty. */
export const limitsText = (limits: DeviceFarmLimits): LimitsText => ({
  maxDevices: String(limits.maxDevices),
  idleReleaseMinutes: String(limits.idleReleaseMinutes),
  sessionMinutes: String(limits.sessionMinutes),
  pricePerMinute: String(limits.pricePerMinute),
  monthlyBudget:
    limits.monthlyBudget == null ? '' : String(limits.monthlyBudget),
})

/** Typed limits, checked: the limits, or each wrong field's words. */
export function limitsFrom(
  text: LimitsText,
):
  | { limits: DeviceFarmLimits }
  | { errors: Partial<Record<keyof DeviceFarmLimits, string>> } {
  const errors: Partial<Record<keyof DeviceFarmLimits, string>> = {}
  const out: Partial<Record<keyof DeviceFarmLimits, number | null>> = {}
  for (const field of Object.keys(BOUNDS) as Array<keyof DeviceFarmLimits>) {
    const typed = text[field].trim()
    if (field === 'monthlyBudget' && typed === '') {
      out[field] = null
      continue
    }
    const { min, max, whole, words } = BOUNDS[field]
    const value = Number(typed)
    if (
      typed === '' ||
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (whole && !Number.isInteger(value))
    )
      errors[field] = words
    else out[field] = value
  }
  return Object.keys(errors).length > 0
    ? { errors }
    : { limits: out as DeviceFarmLimits }
}

/** Dollars with cents. */
const dollars = (amount: number): string => `$${amount.toFixed(2)}`

/** Minutes, rounded to a tenth. */
const minutes = (count: number): string => {
  const rounded = Math.round(count * 10) / 10
  return `${rounded} ${rounded === 1 ? 'minute' : 'minutes'}`
}

/** A month's use: "12 minutes, $2.04", with "of its $50 cap" when it has one. */
export function monthSentence(
  month: DeviceFarmMonthView,
  cap?: number | null,
): string {
  return `This month: ${minutes(month.minutes)}, ${dollars(month.dollars)}${
    cap == null ? '' : ` of its ${dollars(cap)} cap`
  }${month.running > 0 ? `, ${month.running} running` : ''}.`
}

/** What the master's engine says of Device Farm. */
export function engineSentence(
  engine: DeviceFarmEngineView,
  on: boolean,
): string {
  if ('error' in engine) return engine.error
  if (!engine.configured)
    return on
      ? 'The master’s engine has no Device Farm credentials yet.'
      : 'Device Farm is off: no phones are offered.'
  const max = engine.maxDevices ?? 0
  const free = Math.max(0, max - engine.held)
  return `Running on the master’s engine, ${free} of ${max} ${
    max === 1 ? 'device' : 'devices'
  } free${engine.budget.open ? '' : `. New phones wait: ${engine.budget.reason ?? 'the budget is spent'}`}.`
}

/** The catalog's models by platform: "Models: 1 Android, 1 iOS". */
export function catalogSentence(catalog: DeviceFarmCatalog): string {
  const counts = new Map<string, number>()
  for (const model of catalog.models)
    counts.set(model.platform, (counts.get(model.platform) ?? 0) + 1)
  if (counts.size === 0) return 'Models: none.'
  const word = (platform: string): string =>
    platform === 'android' ? 'Android' : platform === 'ios' ? 'iOS' : platform
  return `Models: ${[...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([platform, count]) => `${count} ${word(platform)}`)
    .join(', ')}.`
}

/** The month, all accounts. */
export const totalSentence = (month: DeviceFarmMonthView): string =>
  `All accounts this month: ${month.sessions} ${
    month.sessions === 1 ? 'session' : 'sessions'
  }, ${minutes(month.minutes)}, ${dollars(month.dollars)}.`

const FIELDS: ReadonlyArray<{
  field: keyof DeviceFarmLimits
  label: string
  help: string
  optional?: boolean
}> = [
  { field: 'maxDevices', label: 'Maximum devices', help: '0–20 at once.' },
  {
    field: 'idleReleaseMinutes',
    label: 'Idle release minutes',
    help: 'A lease’s idle release, 1–150.',
  },
  {
    field: 'sessionMinutes',
    label: 'Session minutes',
    help: 'The longest session, 5–150.',
  },
  {
    field: 'pricePerMinute',
    label: 'Price per minute (dollars)',
    help: 'Metered remote access is 0.17.',
  },
  {
    field: 'monthlyBudget',
    label: 'Monthly cap (dollars)',
    help: 'Empty: only the cloud budget.',
    optional: true,
  },
]

/** One `aws` account's limits, saved on its own. */
function LimitsRow({
  account,
  save,
}: {
  account: DeviceFarmView['accounts'][number]
  save: (change: DeviceFarmChange, words: string) => Promise<void>
}): JSX.Element {
  const actions = useActions()
  const [text, setText] = useState(limitsText(account.limits))
  const [errors, setErrors] = useState<
    Partial<Record<keyof DeviceFarmLimits, string>>
  >({})
  const key = `limits-${account.id}`
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const checked = limitsFrom(text)
    if ('errors' in checked) {
      setErrors(checked.errors)
      return
    }
    setErrors({})
    await actions.run(key, async () => {
      await save(
        { limits: { [account.id]: checked.limits } },
        `${account.name}’s limits saved`,
      )
    })
  }
  const reset = async (): Promise<void> => {
    const ok = await actions.run(`${key}-reset`, async () => {
      await save(
        { limits: { [account.id]: null } },
        `${account.name} uses the defaults`,
      )
    })
    if (ok) setErrors({})
  }
  return (
    <form
      className="m-stack m-settings__devicefarm-row"
      aria-label={`${account.name} limits`}
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-row">
        <h3 className="m-t-headline">{account.name}</h3>
        <span className="m-t-subhead m-tertiary m-mono">{account.id}</span>
        {account.active && (
          <span className="m-t-subhead m-secondary">Active</span>
        )}
        {account.defaults && (
          <span className="m-t-subhead m-tertiary">Defaults</span>
        )}
      </div>
      <p className="m-t-callout m-secondary">
        {monthSentence(account.month, account.limits.monthlyBudget)}
      </p>
      <div className="m-formsection__grid">
        {FIELDS.map((entry) => (
          <TextInput
            key={entry.field}
            label={entry.label}
            optional={entry.optional}
            value={text[entry.field]}
            onChange={(value) =>
              setText((now) => ({ ...now, [entry.field]: value }))
            }
            error={errors[entry.field]}
            help={entry.help}
            inputMode={
              BOUNDS[entry.field].whole ? 'numeric' : ('decimal' as const)
            }
            autoComplete="off"
            mono
          />
        ))}
      </div>
      <Failure actions={actions} name={key} />
      <Failure actions={actions} name={`${key}-reset`} />
      <div className="m-form__actions">
        {!account.defaults && (
          <Button
            variant="secondary"
            icon="replay"
            busy={actions.busy === `${key}-reset`}
            onClick={() => void reset()}
          >
            Reset to defaults
          </Button>
        )}
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === key}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

/** The active account's select: an `aws` account, or Off. */
function AccountForm({
  view,
  save,
}: {
  view: DeviceFarmView
  save: (change: DeviceFarmChange, words: string) => Promise<void>
}): JSX.Element {
  const actions = useActions()
  const [account, setAccount] = useState(view.setting.account ?? '')
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const name = view.accounts.find((entry) => entry.id === account)?.name
    await actions.run('account', async () => {
      await save(
        { account: account === '' ? null : account },
        name == null ? 'Device Farm is off' : `Device Farm uses ${name}`,
      )
    })
  }
  return (
    <form
      className="m-stack"
      aria-label="Device Farm account"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="m-row m-settings__budgetform">
        <SelectInput
          label="Account"
          value={account}
          onChange={setAccount}
          help="The AWS account whose phones the master’s engine offers. One at a time."
          options={[
            { value: '', label: 'Off' },
            ...view.accounts.map((entry) => ({
              value: entry.id,
              label: `${entry.name} (${entry.id})`,
            })),
          ]}
        />
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'account'}
        >
          Save
        </Button>
      </div>
      <Failure actions={actions} name="account" />
    </form>
  )
}

/** The models the active account's engine can launch, by platform. */
function CatalogLine({ account }: { account: string }): JSX.Element {
  const catalog = useResource(cloudCatalogPath(account), asDeviceFarmCatalog)
  return (
    <p className="m-t-callout m-secondary">
      {catalog.data != null
        ? catalogSentence(catalog.data)
        : catalog.error != null
          ? `Models could not be read: ${catalog.error.message}`
          : 'Reading the models…'}
    </p>
  )
}

/** Settings → Device Farm. */
export function DeviceFarmCard(): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const invalidations = useInvalidations()
  const read = useResource(DEVICE_FARM_SETTING_PATH, asDeviceFarmView, {
    invalidatedBy: ['cloudSettings'],
  })
  /** Saves one change; a refusal is thrown to the form that made it. */
  const save = async (
    change: DeviceFarmChange,
    words: string,
  ): Promise<void> => {
    await client.put(DEVICE_FARM_SETTING_PATH, asDeviceFarmView, {
      body: change,
    })
    toast({ text: words, icon: 'check_circle' })
    // This card's read, and the Cloud budget card's.
    invalidations.invalidate('cloudSettings')
  }
  return (
    <SettingsCard id="deviceFarm" icon="mobile" title="Device Farm">
      <Read read={read} what="Device Farm">
        {(view) => (
          <div className="m-card__body m-stack">
            <p className="m-t-callout m-secondary">
              Real phones in AWS Device Farm, leased like any device and served
              by the master’s engine. Their minutes count against the cloud
              budget.
            </p>
            {view.accounts.length === 0 ? (
              <p className="m-t-callout m-settings__readonly">
                Add an AWS account on the Cloud page to use Device Farm.
              </p>
            ) : (
              <>
                <AccountForm
                  key={view.setting.account ?? ''}
                  view={view}
                  save={save}
                />
                {view.accounts.map((account) => (
                  <LimitsRow
                    key={`${account.id}:${JSON.stringify(account.limits)}`}
                    account={account}
                    save={save}
                  />
                ))}
              </>
            )}
            <div className="m-stack m-settings__devicefarm-state">
              <p className="m-t-callout m-settings__readonly">
                {engineSentence(view.engine, view.setting.account != null)}
              </p>
              {view.setting.account != null && (
                <CatalogLine account={view.setting.account} />
              )}
              <p className="m-t-callout m-secondary">
                {totalSentence(view.month)}
              </p>
            </div>
          </div>
        )}
      </Read>
    </SettingsCard>
  )
}
