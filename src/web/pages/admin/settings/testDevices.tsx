// Settings → Test devices, for testDevices.manage: the engine settings every
// node gets with its configuration — the lease maximum, the reservation
// lead, the Apple team WebDriverAgent is signed with and its bundle prefix,
// AI checks and their budget, and the hosts a url installApp may download
// from. Its fields are always shown, with Save.
import { useState, type FormEvent, type JSX } from 'react'
import {
  asTestDevicesSetting,
  TEST_DEVICES_SETTINGS_PATH,
  type TestDevicesSetting,
} from '../../../../shared/api/testDevices.js'
import { useApi } from '../../../api/context.js'
import { useResource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { CheckboxInput, TextInput } from '../../../ui/Field.js'
import { Resize } from '../../../ui/Grow.js'
import { useToast } from '../../../ui/Toast.js'
import { readState } from '../nodes/parts.js'
import {
  listOf,
  Read,
  RevealedFailure,
  SettingsCard,
  useActions,
} from './parts.js'

/** Whole numbers from `low` to `high`, or undefined. */
const whole = (text: string, low: number, high: number): number | undefined => {
  if (!/^[0-9]+$/.test(text.trim())) return undefined
  const value = Number(text.trim())
  return value >= low && value <= high ? value : undefined
}

/** The form's value, or its errors by field. */
export function testDevicesInput(fields: {
  leaseMax: string
  lead: string
  team: string
  prefix: string
  ai: boolean
  budget: string
  hosts: string
}): { value?: TestDevicesSetting; errors: Record<string, string> } {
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
      ...(fields.team.trim() === '' ? {} : { appleTeam: fields.team.trim() }),
      ...(fields.prefix.trim() === ''
        ? {}
        : { wdaBundlePrefix: fields.prefix.trim() }),
      aiChecks: fields.ai,
      ...(budget == null ? {} : { aiMaxBudgetUsdPerCall: budget }),
      installAppHosts: listOf(fields.hosts),
    },
  }
}

/** The settings as the form holds them: text fields as typed. */
const fieldsOf = (
  setting: TestDevicesSetting,
): Parameters<typeof testDevicesInput>[0] => ({
  leaseMax: String(setting.leaseMaxMinutes),
  lead: String(setting.reservationLeadHours),
  team: setting.appleTeam ?? '',
  prefix: setting.wdaBundlePrefix ?? '',
  ai: setting.aiChecks,
  budget:
    setting.aiMaxBudgetUsdPerCall == null
      ? ''
      : String(setting.aiMaxBudgetUsdPerCall),
  hosts: setting.installAppHosts.join(', '),
})

function TestDevicesForm({
  setting,
  done,
}: {
  setting: TestDevicesSetting
  done: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [fields, setFields] = useState(() => fieldsOf(setting))
  const set =
    (name: Exclude<keyof typeof fields, 'ai'>) =>
    (value: string): void =>
      setFields((now) => ({ ...now, [name]: value }))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const input = testDevicesInput(fields)
    setErrors(input.errors)
    if (input.value == null) return
    const ok = await actions.run('testDevices', async () => {
      const stored = fieldsOf(
        await client.put(TEST_DEVICES_SETTINGS_PATH, asTestDevicesSetting, {
          body: input.value,
        }),
      )
      // As it is stored, a host typed in capitals in lower case; a field
      // changed since the save began keeps what it holds.
      setFields((now) => ({
        ...now,
        ...Object.fromEntries(
          Object.entries(stored).filter(
            ([name]) =>
              now[name as keyof typeof now] ===
              fields[name as keyof typeof now],
          ),
        ),
      }))
    })
    if (!ok) return
    toast({ text: 'Test devices saved', icon: 'check_circle' })
    done()
  }
  return (
    <form
      className="m-card__body m-stack"
      aria-label="Test devices"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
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
        <TextInput
          label="Apple team for test devices"
          optional
          value={fields.team}
          onChange={set('team')}
          help="One of Settings → Apple ID’s teams: WebDriverAgent is signed with it for every shared iPhone."
          autoComplete="off"
          mono
          verbatim
        />
        <TextInput
          label="WebDriverAgent bundle prefix"
          optional
          value={fields.prefix}
          onChange={set('prefix')}
          help="Empty: the team, lowercased."
          autoComplete="off"
          mono
          verbatim
        />
        <CheckboxInput
          label="AI checks on"
          checked={fields.ai}
          onChange={(ai) => setFields((now) => ({ ...now, ai }))}
          help="Nodes get the keys set in Screens and AI keys."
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
        <TextInput
          label="installApp hosts"
          optional
          value={fields.hosts}
          onChange={set('hosts')}
          help="Hosts a url installApp may download from, comma-separated."
          autoComplete="off"
          mono
          verbatim
        />
      </div>
      <RevealedFailure actions={actions} name="testDevices" />
      <div className="m-form__actions">
        <Button
          variant="primary"
          type="submit"
          icon="check"
          busy={actions.busy === 'testDevices'}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

/** Settings → Test devices. */
export function TestDevicesCard(): JSX.Element {
  const read = useResource(TEST_DEVICES_SETTINGS_PATH, asTestDevicesSetting)
  return (
    <SettingsCard id="testDevices" icon="monitoring" title="Test devices">
      <Resize>
        <div className="m-swap" key={readState(read)}>
          <Read read={read} what="The test devices settings">
            {(setting) => (
              <div>
                <div className="m-card__body">
                  <p className="m-t-callout m-secondary">
                    What every node’s engine gets with its configuration.
                  </p>
                </div>
                <TestDevicesForm setting={setting} done={read.reload} />
              </div>
            )}
          </Read>
        </div>
      </Resize>
    </SettingsCard>
  )
}
