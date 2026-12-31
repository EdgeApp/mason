import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { until } from '../../../test/render.js'
import {
  card,
  DEVICE_FARM,
  deviceFarmCatalog,
  deviceFarmFixture,
  DF_CATALOG,
  openSettings,
  recorder,
  requested,
  sessionWithout,
  text,
  toasted,
} from '../../../test/settings.js'
import {
  catalogSentence,
  engineSentence,
  limitsFrom,
  limitsText,
  monthSentence,
  totalSentence,
} from './deviceFarm.js'

afterEach(() => cleanup())

const type = (scope: HTMLElement, label: string, value: string): void => {
  fireEvent.change(within(scope).getByLabelText(label, { exact: false }), {
    target: { value },
  })
}

const row = (scope: HTMLElement, name: string): HTMLElement =>
  within(scope).getByRole('form', { name: `${name} limits` })

describe('Settings → Device Farm', () => {
  it('lists the aws accounts in its select and a limits row each, the defaults marked, with each month, the engine, the models and the total', async () => {
    openSettings()
    const farm = await card('Device Farm')
    const select = (await within(farm).findByLabelText(
      'Account',
    )) as HTMLSelectElement
    assert.equal(select.value, 'df')
    assert.deepEqual(
      [...select.options].map((option) => [option.value, option.text]),
      [
        ['', 'Off'],
        ['df', 'Device Farm (df)'],
        ['df2', 'Second farm (df2)'],
      ],
    )
    const df = row(farm, 'Device Farm')
    const df2 = row(farm, 'Second farm')
    assert.match(text(df), /Active/)
    assert.doesNotMatch(text(df), /Defaults/)
    assert.match(text(df2), /Defaults/)
    within(df).getByText(
      'This month: 12 minutes, $2.04 of its $50.00 cap, 1 running.',
    )
    within(df2).getByText('This month: 0 minutes, $0.00.')
    assert.equal(
      (within(df).getByLabelText('Maximum devices') as HTMLInputElement).value,
      '3',
    )
    assert.equal(
      (
        within(df2).getByLabelText('Monthly cap (dollars)', {
          exact: false,
        }) as HTMLInputElement
      ).value,
      '',
    )
    within(df).getByRole('button', { name: 'Reset to defaults' })
    assert.equal(
      within(df2).queryByRole('button', { name: 'Reset to defaults' }),
      null,
    )
    within(farm).getByText(
      'Running on the master’s engine, 2 of 3 devices free.',
    )
    await within(farm).findByText('Models: 2 Android, 1 iOS.')
    within(farm).getByText(
      'All accounts this month: 2 sessions, 12 minutes, $2.04.',
    )
  })

  it('checks a row’s bounds, saves it on its own, and resets an account to the defaults', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'deviceFarm.limits.df is refused' } }
        : { status: 200, body: deviceFarmFixture() },
    )
    const app = openSettings({ [`PUT ${DEVICE_FARM}`]: save.reply })
    const farm = await card('Device Farm')
    await within(farm).findByLabelText('Account')
    const df = row(farm, 'Device Farm')
    type(df, 'Maximum devices', '21')
    type(df, 'Idle release minutes', '0')
    type(df, 'Session minutes', '4.5')
    type(df, 'Price per minute (dollars)', '11')
    type(df, 'Monthly cap (dollars)', '-1')
    fireEvent.click(within(df).getByRole('button', { name: 'Save' }))
    within(df).getByText('Enter whole devices from 0 to 20.')
    within(df).getByText('Enter whole minutes from 1 to 150.')
    within(df).getByText('Enter whole minutes from 5 to 150.')
    within(df).getByText('Enter dollars from 0 to 10.')
    within(df).getByText('Enter dollars from 0 to 100000, or leave it empty.')
    assert.equal(save.bodies.length, 0)
    type(df, 'Maximum devices', '4')
    type(df, 'Idle release minutes', '2')
    type(df, 'Session minutes', '10')
    type(df, 'Price per minute (dollars)', '0.2')
    type(df, 'Monthly cap (dollars)', '')
    fireEvent.click(within(df).getByRole('button', { name: 'Save' }))
    await within(df).findByText('deviceFarm.limits.df is refused')
    fireEvent.click(within(df).getByRole('button', { name: 'Save' }))
    await toasted('Device Farm’s limits saved')
    const df2 = row(farm, 'Second farm')
    type(df2, 'Maximum devices', '1')
    fireEvent.click(within(df2).getByRole('button', { name: 'Save' }))
    await toasted('Second farm’s limits saved')
    fireEvent.click(
      within(row(farm, 'Device Farm')).getByRole('button', {
        name: 'Reset to defaults',
      }),
    )
    await toasted('Device Farm uses the defaults')
    const changed = {
      maxDevices: 4,
      idleReleaseMinutes: 2,
      sessionMinutes: 10,
      pricePerMinute: 0.2,
      monthlyBudget: null,
    }
    assert.deepEqual(save.bodies, [
      { limits: { df: changed } },
      { limits: { df: changed } },
      {
        limits: {
          df2: {
            maxDevices: 1,
            idleReleaseMinutes: 10,
            sessionMinutes: 150,
            pricePerMinute: 0.17,
            monthlyBudget: null,
          },
        },
      },
      { limits: { df: null } },
    ])
    await until(
      () =>
        app.node.requests.filter((request) => request === `GET ${DEVICE_FARM}`)
          .length >= 4,
      'a read after each save',
    )
  })

  it('saves the select as the account, or Off as null, and keeps a refusal under it', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? { status: 409, body: { error: 'No aws account named df2' } }
        : { status: 200, body: deviceFarmFixture() },
    )
    const app = openSettings({ [`PUT ${DEVICE_FARM}`]: save.reply })
    const farm = await card('Device Farm')
    const form = await within(farm).findByRole('form', {
      name: 'Device Farm account',
    })
    fireEvent.change(within(form).getByLabelText('Account'), {
      target: { value: 'df2' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await within(form).findByText('No aws account named df2')
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await toasted('Device Farm uses Second farm')
    fireEvent.change(within(form).getByLabelText('Account'), {
      target: { value: '' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await toasted('Device Farm is off')
    await requested(app, `PUT ${DEVICE_FARM}`)
    assert.deepEqual(save.bodies, [
      { account: 'df2' },
      { account: 'df2' },
      { account: null },
    ])
  })

  it('shows the engine’s error, a closed budget, Off, no aws account, and a failed read', async () => {
    const app = openSettings({
      [DEVICE_FARM]: deviceFarmFixture({
        engine: { error: 'The master’s engine is not running' },
      }),
      [DF_CATALOG]: { status: 500, body: { error: 'engine away' } },
    })
    const farm = await card('Device Farm')
    await within(farm).findByText('The master’s engine is not running')
    await within(farm).findByText('Models could not be read: engine away')
    assert.ok(app.node.requests.includes(`GET ${DF_CATALOG}`))
    cleanup()
    const offApp = openSettings({
      [DEVICE_FARM]: deviceFarmFixture({
        setting: { account: null, limits: {} },
        accounts: [],
        engine: { configured: false, held: 0, budget: { open: true } },
        month: { dollars: 0, minutes: 0, sessions: 0, running: 0 },
      }),
    })
    const off = await card('Device Farm')
    await within(off).findByText(
      'Add an AWS account on the Cloud page to use Device Farm.',
    )
    within(off).getByText('Device Farm is off: no phones are offered.')
    assert.equal(within(off).queryByLabelText('Account'), null)
    assert.ok(!offApp.node.requests.includes(`GET ${DF_CATALOG}`))
    cleanup()
    const failed = openSettings({
      [DEVICE_FARM]: { status: 500, body: { error: 'X' } },
    })
    const broken = await card('Device Farm')
    await within(broken).findByText(/Device Farm could not be read: X/)
    failed.node.set(DEVICE_FARM, deviceFarmFixture())
    fireEvent.click(within(broken).getByRole('button', { name: 'Retry' }))
    await within(broken).findByLabelText('Account')
  })

  it('is not shown without settings.change', async () => {
    openSettings(
      {
        '/api/v2/session': sessionWithout('manager', ['settings.change']),
      },
      'manager',
    )
    await card(/API keys/)
    assert.equal(document.getElementById('deviceFarm'), null)
    assert.equal(screen.queryByRole('region', { name: 'Device Farm' }), null)
  })
})

describe('Device Farm’s words', () => {
  it('checks typed limits against the master’s bounds', () => {
    const typed = limitsText({
      maxDevices: 0,
      idleReleaseMinutes: 150,
      sessionMinutes: 5,
      pricePerMinute: 10,
      monthlyBudget: 100_000,
    })
    assert.deepEqual(limitsFrom(typed), {
      limits: {
        maxDevices: 0,
        idleReleaseMinutes: 150,
        sessionMinutes: 5,
        pricePerMinute: 10,
        monthlyBudget: 100_000,
      },
    })
    assert.deepEqual(
      limitsFrom({ ...typed, maxDevices: '1.5', monthlyBudget: ' ' }),
      { errors: { maxDevices: 'Enter whole devices from 0 to 20.' } },
    )
    assert.deepEqual(limitsFrom({ ...typed, pricePerMinute: 'x' }), {
      errors: { pricePerMinute: 'Enter dollars from 0 to 10.' },
    })
    assert.deepEqual(limitsFrom({ ...typed, monthlyBudget: '' }), {
      limits: {
        maxDevices: 0,
        idleReleaseMinutes: 150,
        sessionMinutes: 5,
        pricePerMinute: 10,
        monthlyBudget: null,
      },
    })
  })

  it('says the engine, the month, the models and the total', () => {
    const configured = {
      configured: true,
      maxDevices: 1,
      held: 0,
      budget: { open: true },
    }
    assert.equal(
      engineSentence(configured, true),
      'Running on the master’s engine, 1 of 1 device free.',
    )
    assert.equal(
      engineSentence(
        {
          ...configured,
          held: 2,
          budget: {
            open: false,
            reason:
              'The monthly cloud budget of $200 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
          },
        },
        true,
      ),
      'Running on the master’s engine, 0 of 1 device free. New phones wait: The monthly cloud budget of $200 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget.',
    )
    assert.equal(
      engineSentence(
        { configured: true, held: 0, budget: { open: false } },
        true,
      ),
      'Running on the master’s engine, 0 of 0 devices free. New phones wait: the budget is spent.',
    )
    assert.equal(
      engineSentence({ ...configured, configured: false }, true),
      'The master’s engine has no Device Farm credentials yet.',
    )
    assert.equal(
      monthSentence({ dollars: 0.17, minutes: 1, sessions: 1, running: 0 }),
      'This month: 1 minute, $0.17.',
    )
    assert.equal(
      monthSentence(
        { dollars: 1, minutes: 2.04, sessions: 1, running: 0 },
        null,
      ),
      'This month: 2 minutes, $1.00.',
    )
    assert.equal(catalogSentence({ models: [] }), 'Models: none.')
    assert.equal(
      catalogSentence({
        models: [
          ...deviceFarmCatalog().models,
          { ...deviceFarmCatalog().models[0]!, platform: 'fireos' },
        ],
      }),
      'Models: 2 Android, 1 fireos, 1 iOS.',
    )
    assert.equal(
      totalSentence({ dollars: 0.17, minutes: 1, sessions: 1, running: 0 }),
      'All accounts this month: 1 session, 1 minute, $0.17.',
    )
  })
})
