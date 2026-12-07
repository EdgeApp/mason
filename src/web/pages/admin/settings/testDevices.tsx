// Settings → Test devices, for testDevices.manage: the engine settings every
// node gets with its configuration — the lease maximum, the reservation
// lead, the Apple team WebDriverAgent is signed with, AI checks and their
// budget, and the hosts a url installApp may download from besides this
// cluster's own Mason hosts, which it shows read-only. Every value is
// shown ready to edit; Save and Cancel appear once one changes.
import {
  useId,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react'
import { Link } from 'react-router'
import {
  asTestDevicesContext,
  asTestDevicesSetting,
  TEST_DEVICES_CONTEXT_PATH,
  TEST_DEVICES_SETTINGS_PATH,
  type TestDevicesContext,
  type TestDevicesSetting,
} from '../../../../shared/api/testDevices.js'
import { useApi } from '../../../api/context.js'
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { CheckboxInput, SelectInput, TextInput } from '../../../ui/Field.js'
import { useToast } from '../../../ui/Toast.js'
import { Failure, listOf, Read, SettingsCard, useActions } from './parts.js'

/** Whole numbers from `low` to `high`, or undefined. */
const whole = (text: string, low: number, high: number): number | undefined => {
  if (!/^[0-9]+$/.test(text.trim())) return undefined
  const value = Number(text.trim())
  return value >= low && value <= high ? value : undefined
}

/** The form's fields as text, from a stored value. */
export interface Fields {
  leaseMax: string
  lead: string
  team: string
  ai: boolean
  budget: string
  hosts: string
}

const fieldsOf = (setting: TestDevicesSetting): Fields => ({
  leaseMax: String(setting.leaseMaxMinutes),
  lead: String(setting.reservationLeadHours),
  team: setting.appleTeam ?? '',
  ai: setting.aiChecks,
  budget:
    setting.aiMaxBudgetUsdPerCall == null
      ? ''
      : String(setting.aiMaxBudgetUsdPerCall),
  hosts: setting.installAppHosts.join(', '),
})

/** The form's value, or its errors by field. */
export function testDevicesInput(fields: Fields): {
  value?: TestDevicesSetting
  errors: Record<string, string>
} {
  const errors: Record<string, string> = {}
  const leaseMaxMinutes = whole(fields.leaseMax, 1, 10080)
  if (leaseMaxMinutes == null)
    errors.leaseMax = 'Enter whole minutes from 1 to 10080.'
  const reservationLeadHours = whole(fields.lead, 1, 720)
  if (reservationLeadHours == null)
    errors.lead = 'Enter whole hours from 1 to 720.'
  let budget: number | undefined
  if (fields.budget.trim() !== '') {
    budget = Number(fields.budget.trim())
    if (!Number.isFinite(budget) || budget < 0)
      errors.budget = 'Enter dollars, 0 or more, or leave it empty.'
  }
  if (Object.keys(errors).length > 0) return { errors }
  return {
    errors,
    value: {
      leaseMaxMinutes: leaseMaxMinutes!,
      reservationLeadHours: reservationLeadHours!,
      ...(fields.team === '' ? {} : { appleTeam: fields.team }),
      aiChecks: fields.ai,
      ...(budget == null ? {} : { aiMaxBudgetUsdPerCall: budget }),
      installAppHosts: listOf(fields.hosts),
    },
  }
}

/**
 * A team as the picker says it: its name and ID, or its ID alone for a
 * team with no name (the master names it by its ID).
 */
const named = (team: { id: string; name: string }): string =>
  team.name === team.id ? team.id : `${team.name} — ${team.id}`

/** What WebDriverAgent signs with while the chosen team is gone. */
const instead = (context: TestDevicesContext | undefined): string =>
  context?.goneFallback == null
    ? 'WebDriverAgent has no team'
    : `WebDriverAgent uses ${named(context.goneFallback)}`

/**
 * The Apple team picker's choices: Automatic (the only stored team) or
 * None, the teams with a stored key, the Apple ID's teams without one
 * (disabled), and a chosen team that is gone, marked. With the teams not
 * read, the stored choice alone.
 */
export function teamOptions(
  context: TestDevicesContext | undefined,
  chosen: string,
): Array<{ value: string; label: string; disabled?: boolean }> {
  const out: Array<{ value: string; label: string; disabled?: boolean }> = [
    {
      value: '',
      label:
        context?.automatic == null
          ? 'None'
          : `Automatic (${context.automatic.name})`,
    },
  ]
  for (const team of context?.teams ?? [])
    if (team.state === 'ready') out.push({ value: team.id, label: named(team) })
    else if (team.state === 'noKey')
      out.push({
        value: team.id,
        label: `${named(team)} (set up in Settings → Apple)`,
        disabled: true,
      })
    else
      out.push({
        value: team.id,
        label: `${team.id} — no longer available (${instead(context)})`,
      })
  if (chosen !== '' && !out.some((option) => option.value === chosen))
    out.push({ value: chosen, label: chosen })
  return out
}

const TEAM_HELP =
  'WebDriverAgent is signed with it for every shared iPhone. Teams with an App Store Connect key in Settings → Apple.'

function TeamField({
  context,
  value,
  onChange,
}: {
  context: Resource<TestDevicesContext>
  value: string
  onChange: (value: string) => void
}): JSX.Element {
  const read = context.data
  const ready = read?.teams.some((team) => team.state === 'ready') ?? false
  let help: ReactNode = TEAM_HELP
  if (read == null)
    help =
      context.error == null
        ? 'Reading the Apple teams…'
        : `The Apple teams could not be read: ${context.error.message}`
  else if (!ready)
    help = (
      <Link to="/settings#apple-session">
        Set up a team in Settings → Apple
      </Link>
    )
  // The closed select cuts a gone team's mark short: say it in full below.
  const gone = read?.teams.some(
    (team) => team.id === value && team.state === 'gone',
  )
  if (gone) {
    const mark = `${value} is no longer available: ${instead(read)}.`
    help = ready ? (
      mark
    ) : (
      <>
        {mark} {help}
      </>
    )
  }
  return (
    <SelectInput
      label="Apple team for test devices"
      value={value}
      onChange={onChange}
      options={teamOptions(read, value)}
      help={help}
      disabled={!ready}
      mono
    />
  )
}

/** The hosts every node allows whatever the setting lists, read-only. */
function MasonHosts({
  context,
}: {
  context: Resource<TestDevicesContext>
}): JSX.Element {
  const id = useId()
  const hosts = context.data?.masonHosts
  return (
    <div
      className="m-field"
      role="group"
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-help`}
    >
      <span className="m-field__label" id={`${id}-label`}>
        This cluster’s Mason hosts
      </span>
      {hosts != null && hosts.length > 0 ? (
        <ul className="m-settings__hosts">
          {hosts.map((host) => (
            <li key={host} className="m-t-mono">
              {host}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-t-mono">
          {hosts == null
            ? context.error == null
              ? 'Reading…'
              : `They could not be read: ${context.error.message}`
            : 'None'}
        </p>
      )}
      <p className="m-field__help" id={`${id}-help`}>
        Always allowed: the master, the host and the cloud hosts.
      </p>
    </div>
  )
}

function TestDevicesForm({
  setting,
  context,
  saved,
}: {
  setting: TestDevicesSetting
  context: Resource<TestDevicesContext>
  saved: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  // The stored value; a save sets it from the master's answer, so a value
  // it normalizes to the one already stored (no new read) shows saved.
  const [stored, setStored] = useState(() => fieldsOf(setting))
  const [fields, setFields] = useState(stored)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set =
    <K extends keyof Fields>(field: K) =>
    (value: Fields[K]): void =>
      setFields((current) => ({ ...current, [field]: value }))
  const changed = (Object.keys(stored) as Array<keyof Fields>).some(
    (field) => fields[field] !== stored[field],
  )
  const cancel = (): void => {
    setFields(stored)
    setErrors({})
    actions.clear()
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const input = testDevicesInput(fields)
    setErrors(input.errors)
    if (input.value == null) return
    const ok = await actions.run('testDevices', async () => {
      const answer = await client.put(
        TEST_DEVICES_SETTINGS_PATH,
        asTestDevicesSetting,
        { body: input.value },
      )
      const now = fieldsOf(answer)
      setStored(now)
      setFields(now)
    })
    if (!ok) return
    toast({ text: 'Test devices saved', icon: 'check_circle' })
    saved()
  }
  return (
    <form
      className="m-card__body m-stack"
      aria-label="Test devices"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <p className="m-t-callout m-secondary">
        What every node’s engine gets with its configuration.
      </p>
      <div className="m-formsection__grid">
        <TextInput
          label="Lease maximum (minutes)"
          value={fields.leaseMax}
          onChange={set('leaseMax')}
          error={errors.leaseMax}
          help="The longest lease any device takes. 1–10080."
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
        <TextInput
          label="Reservation lead (hours)"
          value={fields.lead}
          onChange={set('lead')}
          error={errors.lead}
          help="How far ahead a device may be reserved. 1–720."
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
        <TeamField
          context={context}
          value={fields.team}
          onChange={set('team')}
        />
        <CheckboxInput
          label="AI checks on"
          checked={fields.ai}
          onChange={set('ai')}
          help="Nodes get the AI keys from Test secrets."
        />
        <TextInput
          label="AI budget per call (USD)"
          optional
          value={fields.budget}
          onChange={set('budget')}
          error={errors.budget}
          inputMode="decimal"
          autoComplete="off"
          mono
        />
      </div>
      <div className="m-stack">
        <MasonHosts context={context} />
        <TextInput
          label="Other hosts installApp may download from"
          optional
          value={fields.hosts}
          onChange={set('hosts')}
          help="A test can install a build from a URL. Nodes download only from this cluster’s Mason hosts and the hosts listed here."
          autoComplete="off"
          mono
          verbatim
        />
      </div>
      <Failure actions={actions} name="testDevices" />
      {changed && (
        <div className="m-form__actions">
          <Button variant="secondary" onClick={cancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            icon="check"
            busy={actions.busy === 'testDevices'}
          >
            Save
          </Button>
        </div>
      )}
    </form>
  )
}

/** Settings → Test devices. */
export function TestDevicesCard(): JSX.Element {
  const read = useResource(TEST_DEVICES_SETTINGS_PATH, asTestDevicesSetting)
  const context = useResource(TEST_DEVICES_CONTEXT_PATH, asTestDevicesContext)
  return (
    <SettingsCard id="testDevices" icon="monitoring" title="Test devices">
      <Read read={read} what="The test devices settings">
        {(setting) => (
          <TestDevicesForm
            // A new stored value starts the form again from it.
            key={JSON.stringify(setting)}
            setting={setting}
            context={context}
            saved={() => {
              read.reload()
              context.reload()
            }}
          />
        )}
      </Read>
    </SettingsCard>
  )
}
