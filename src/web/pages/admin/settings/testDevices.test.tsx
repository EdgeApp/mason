import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { until } from '../../../test/render.js'
import {
  card,
  openSettings,
  recorder,
  TEST_DEVICES,
  TEST_SECRETS,
  toasted,
} from '../../../test/settings.js'
import { keptSecrets } from './testSecrets.js'
import { testDevicesInput, testDevicesLines } from './testDevices.js'

afterEach(() => cleanup())

const type = (scope: HTMLElement, label: RegExp, value: string): void => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } })
}

const stored = {
  screens: {
    'fp-w1': {
      vncPassword: { set: true },
      macosPassword: { set: true },
      macosUser: 'tester',
    },
  },
  shaping: { ROUTER_TOKEN: { set: true } },
  ai: { anthropic: { set: true } },
}

describe('Settings → Test devices', () => {
  it('reads the engine settings and writes them for testDevices.manage', async () => {
    const write = recorder((body) => ({ status: 200, body }))
    openSettings({ [`PUT ${TEST_DEVICES}`]: write.reply }, 'manager')
    const section = await card(/^Test devices/)
    await within(section).findByText('Lease maximum: 480 minutes')
    within(section).getByText('Apple team for test devices: none')
    fireEvent.click(within(section).getByRole('button', { name: 'Edit' }))
    type(section, /^Lease maximum/, '0')
    type(section, /^Reservation lead/, '721')
    type(section, /^AI budget/, '-1')
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await within(section).findByText('Enter whole minutes from 1 to 10080.')
    within(section).getByText('Enter whole hours from 1 to 720.')
    within(section).getByText('Enter dollars, 0 or more, or leave it empty.')
    assert.equal(write.bodies.length, 0)
    type(section, /^Lease maximum/, '120')
    type(section, /^Reservation lead/, '48')
    type(section, /^Apple team/, 'TEAM123456')
    type(section, /^AI budget/, '0.5')
    type(section, /^installApp hosts/, 'example.com, cdn.example.com')
    fireEvent.click(
      within(section).getByRole('checkbox', { name: 'AI checks on' }),
    )
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await toasted('Test devices saved')
    assert.deepEqual(write.bodies, [
      {
        leaseMaxMinutes: 120,
        reservationLeadHours: 48,
        appleTeam: 'TEAM123456',
        aiChecks: true,
        aiMaxBudgetUsdPerCall: 0.5,
        installAppHosts: ['example.com', 'cdn.example.com'],
      },
    ])
  })

  it('is shown only with testDevices.manage', async () => {
    openSettings({}, 'admin')
    await card(/^Test devices/)
    await card(/^Test secrets/)
    cleanup()
    const { sessionWithout } = await import('../../../test/settings.js')
    const { shellReplies, renderApp, nodeInfo } = await import(
      '../../../test/render.js'
    )
    renderApp({
      node: nodeInfo('master'),
      path: '/settings',
      replies: shellReplies('manager', 'master', {
        '/api/v2/session': sessionWithout('manager', ['testDevices.manage']),
      }),
    })
    await screen.findByRole('navigation', { name: 'Settings sections' })
    assert.equal(document.getElementById('testDevices') == null, true)
    assert.equal(document.getElementById('testSecrets') == null, true)
  })

  it('says each setting as a line', () => {
    assert.deepEqual(
      testDevicesLines({
        leaseMaxMinutes: 60,
        reservationLeadHours: 1,
        appleTeam: 'T',
        wdaBundlePrefix: 'com.example',
        aiChecks: true,
        aiMaxBudgetUsdPerCall: 2,
        installAppHosts: ['a.example'],
      }),
      [
        'Lease maximum: 60 minutes',
        'Reservation lead: 1 hours',
        'Apple team for test devices: T',
        'WebDriverAgent bundle prefix: com.example',
        'AI checks: on, up to $2 a call',
        'installApp hosts: a.example',
      ],
    )
    assert.equal(
      testDevicesInput({
        leaseMax: '1',
        lead: '1',
        team: '',
        prefix: 'p',
        ai: false,
        budget: '',
        hosts: '',
      }).value?.wdaBundlePrefix,
      'p',
    )
  })
})

describe('Settings → Test secrets', () => {
  it('shows only whether each secret is set, never a value', async () => {
    openSettings({ [TEST_SECRETS]: stored }, 'manager')
    const section = await card(/^Test secrets/)
    await within(section).findByText('ROUTER_TOKEN')
    within(section).getByText('{{secret:ROUTER_TOKEN}}')
    within(section).getByText('VNC and macOS passwords, as tester')
    within(section).getByRole('button', { name: 'Clear Anthropic API key' })
    within(section).getByLabelText(/^Jev API key/)
    assert.equal(section.textContent!.includes('true'), false)
    for (const input of section.querySelectorAll('input'))
      assert.equal((input as HTMLInputElement).value, '')
  })

  it('sets and clears a shaping secret, keeping every other value', async () => {
    const write = recorder(() => ({ status: 200, body: stored }))
    openSettings(
      { [TEST_SECRETS]: stored, [`PUT ${TEST_SECRETS}`]: write.reply },
      'manager',
    )
    const section = await card(/^Test secrets/)
    await within(section).findByText('ROUTER_TOKEN')
    const add = within(section).getByRole('form', {
      name: 'Add a shaping secret',
    })
    type(add, /^Secret name/, 'bad name')
    fireEvent.click(within(add).getByRole('button', { name: 'Save secret' }))
    await within(add).findByText('A–Z, 0–9 and _, starting with a letter.')
    type(add, /^Secret name/, 'SWITCH_KEY')
    type(add, /^Value/, 's3cret')
    fireEvent.click(within(add).getByRole('button', { name: 'Save secret' }))
    await until(() => write.bodies.length === 1, 'the write')
    assert.deepEqual(write.bodies[0], {
      screens: {
        'fp-w1': {
          vncPassword: { keep: true },
          macosPassword: { keep: true },
          macosUser: 'tester',
        },
      },
      shaping: { ROUTER_TOKEN: { keep: true }, SWITCH_KEY: 's3cret' },
      ai: { anthropic: { keep: true } },
    })
    fireEvent.click(
      within(section).getByRole('button', { name: 'Clear ROUTER_TOKEN' }),
    )
    await until(() => write.bodies.length === 2, 'the clear')
    assert.deepEqual((write.bodies[1] as { shaping: unknown }).shaping, {})
  })

  it('sets a node’s screen credentials and an AI key', async () => {
    const write = recorder(() => ({ status: 200, body: stored }))
    openSettings(
      {
        [TEST_SECRETS]: { screens: {}, shaping: {}, ai: {} },
        [`PUT ${TEST_SECRETS}`]: write.reply,
        '/api/v2/nodes': [
          {
            id: 2,
            fingerprint: 'fp-w1',
            role: 'worker',
            host: 'h',
            port: 1,
            name: 'w1',
            type: 'mac',
            labels: [],
            slots: 1,
            workspaceRoots: [],
            version: '2',
            addedAt: 1,
            connected: true,
            status: 'idle',
            checklist: [],
          },
        ],
        '/api/v2/nodes/master/devices': {
          node: {
            fingerprint: 'fp-m',
            name: 'mini',
            role: 'master',
            connected: true,
          },
          shared: [],
          discovered: [],
          engine: {},
          applied: null,
          pending: false,
          browsers: 0,
        },
      },
      'manager',
    )
    const section = await card(/^Test secrets/)
    const screenForm = await within(section).findByRole('form', {
      name: 'Set a node’s screen credentials',
    })
    await within(screenForm).findByRole('option', { name: 'mini (master)' })
    fireEvent.change(within(screenForm).getByLabelText(/^Node/), {
      target: { value: 'fp-w1' },
    })
    type(screenForm, /^VNC password/, 'v')
    type(screenForm, /^macOS password/, 'm')
    fireEvent.click(
      within(screenForm).getByRole('button', { name: 'Save credentials' }),
    )
    await until(() => write.bodies.length === 1, 'the write')
    assert.deepEqual((write.bodies[0] as { screens: unknown }).screens, {
      'fp-w1': { vncPassword: 'v', macosPassword: 'm' },
    })
    const jev = within(section).getByRole('form', {
      name: 'Set the Jev API key',
    })
    type(jev, /^Jev API key/, 'j')
    fireEvent.click(within(jev).getByRole('button', { name: 'Save' }))
    await until(() => write.bodies.length === 2, 'the AI key')
    assert.deepEqual((write.bodies[1] as { ai: unknown }).ai, { jev: 'j' })
  })

  it('keeps every stored value in a write', () => {
    assert.deepEqual(keptSecrets({ screens: {}, shaping: {}, ai: {} }), {
      screens: {},
      shaping: {},
      ai: {},
    })
  })
})
