// Settings → Test devices, for testDevices.manage: the engine settings every
// node gets with its configuration — the lease maximum, the reservation
// lead, the Apple team WebDriverAgent is signed with and its bundle prefix,
// AI checks and their budget, and the hosts a url installApp may download
// from.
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
import { useToast } from '../../../ui/Toast.js'
import { Failure, listOf, Read, SettingsCard, useActions } from './parts.js'

/** The settings as the card says them, one line each. */
export function testDevicesLines(setting: TestDevicesSetting): string[] {
  return [
    `Lease maximum: ${setting.leaseMaxMinutes} minutes`,
    `Reservation lead: ${setting.reservationLeadHours} hours`,
    `Apple team for test devices: ${setting.appleTeam ?? 'none'}`,
    `WebDriverAgent bundle prefix: ${setting.wdaBundlePrefix ?? 'the team’s'}`,
    `AI checks: ${setting.aiChecks ? 'on' : 'off'}${
      setting.aiMaxBudgetUsdPerCall == null
        ? ''
        : `, up to $${setting.aiMaxBudgetUsdPerCall} a call`
    }`,
    `installApp hosts: ${
      setting.installAppHosts.length === 0
        ? 'none'
        : setting.installAppHosts.join(', ')
    }`,
  ]
}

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

function TestDevicesForm({
  setting,
  done,
  cancel,
}: {
  setting: TestDevicesSetting
  done: () => void
  cancel: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const actions = useActions()
  const [leaseMax, setLeaseMax] = useState(String(setting.leaseMaxMinutes))
  const [lead, setLead] = useState(String(setting.reservationLeadHours))
  const [team, setTeam] = useState(setting.appleTeam ?? '')
  const [prefix, setPrefix] = useState(setting.wdaBundlePrefix ?? '')
  const [ai, setAi] = useState(setting.aiChecks)
  const [budget, setBudget] = useState(
    setting.aiMaxBudgetUsdPerCall == null
      ? ''
      : String(setting.aiMaxBudgetUsdPerCall),
  )
  const [hosts, setHosts] = useState(setting.installAppHosts.join(', '))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const input = testDevicesInput({
      leaseMax,
      lead,
      team,
      prefix,
      ai,
      budget,
      hosts,
    })
    setErrors(input.errors)
    if (input.value == null) return
    const ok = await actions.run('testDevices', async () => {
      await client.put(TEST_DEVICES_SETTINGS_PATH, asTestDevicesSetting, {
        body: input.value,
      })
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
          value={leaseMax}
          onChange={setLeaseMax}
          error={errors.leaseMax}
          help="The longest lease any device takes. 1–10080."
          inputMode="numeric"
          autoComplete="off"
          mono
          required
        />
        <TextInput
          label="Reservation lead (hours)"
          value={lead}
          onChange={setLead}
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
          value={team}
          onChange={setTeam}
          help="One of Settings → Apple ID’s teams: WebDriverAgent is signed with it for every shared iPhone."
          autoComplete="off"
          mono
          verbatim
        />
        <TextInput
          label="WebDriverAgent bundle prefix"
          optional
          value={prefix}
          onChange={setPrefix}
          help="Empty: the team, lowercased."
          autoComplete="off"
          mono
          verbatim
        />
        <CheckboxInput
          label="AI checks on"
          checked={ai}
          onChange={setAi}
          help="Nodes get the AI keys from Test secrets."
        />
        <TextInput
          label="AI budget per call (USD)"
          optional
          value={budget}
          onChange={setBudget}
          error={errors.budget}
          inputMode="decimal"
          autoComplete="off"
          mono
        />
        <TextInput
          label="installApp hosts"
          optional
          value={hosts}
          onChange={setHosts}
          help="Hosts a url installApp may download from, comma-separated."
          autoComplete="off"
          mono
          verbatim
        />
      </div>
      <Failure actions={actions} name="testDevices" />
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
    </form>
  )
}

/** Settings → Test devices. */
export function TestDevicesCard(): JSX.Element {
  const read = useResource(TEST_DEVICES_SETTINGS_PATH, asTestDevicesSetting)
  const [editing, setEditing] = useState(false)
  return (
    <SettingsCard
      id="testDevices"
      icon="monitoring"
      title="Test devices"
      actions={
        !editing &&
        read.data != null && (
          <Button
            variant="tinted"
            size="sm"
            icon="edit"
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )
      }
    >
      <Read read={read} what="The test devices settings">
        {(setting) =>
          editing ? (
            <TestDevicesForm
              setting={setting}
              cancel={() => setEditing(false)}
              done={() => {
                setEditing(false)
                read.reload()
              }}
            />
          ) : (
            <div className="m-card__body m-stack">
              <p className="m-t-callout m-secondary">
                What every node’s engine gets with its configuration.
              </p>
              <ul className="m-settings__readonly m-t-callout">
                {testDevicesLines(setting).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          )
        }
      </Read>
    </SettingsCard>
  )
}
