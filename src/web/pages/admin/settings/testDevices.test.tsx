import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { until } from '../../../test/render.js'
import {
  card,
  openSettings,
  recorder,
  TEST_DEVICES,
  TEST_DEVICES_CONTEXT,
  TEST_SECRETS,
  toasted,
} from '../../../test/settings.js'
import { keptSecrets } from './testSecrets.js'

afterEach(() => cleanup())

const type = (scope: HTMLElement, label: RegExp, value: string): void => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } })
}

/** A field's value, or undefined before it is drawn. */
const value = (scope: HTMLElement, label: RegExp): string | undefined =>
  (within(scope).queryByLabelText(label) as HTMLInputElement | null)?.value

/** The Apple team picker's options as they read, none before it is drawn. */
const optionNames = (scope: HTMLElement): string[] => {
  const select = within(scope).queryByLabelText(
    /^Apple team/,
  ) as HTMLSelectElement | null
  return [...(select?.options ?? [])].map((option) => option.textContent ?? '')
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
  it('shows every value ready to edit, with Save and Cancel only once one changes', async () => {
    const write = recorder((body) => ({ status: 200, body }))
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          aiChecks: true,
          aiMaxBudgetUsdPerCall: 2,
          installAppHosts: ['a.example'],
        },
        [`PUT ${TEST_DEVICES}`]: write.reply,
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await within(section).findByDisplayValue('480')
    assert.equal(within(section).queryByRole('button', { name: 'Edit' }), null)
    assert.equal(value(section, /^Reservation lead/), '24')
    assert.equal(value(section, /^AI budget/), '2')
    assert.equal(
      value(section, /^Other hosts installApp may download from/),
      'a.example',
    )
    assert.equal(
      (
        within(section).getByRole('checkbox', {
          name: 'AI checks on',
        }) as HTMLInputElement
      ).checked,
      true,
    )
    await until(
      () =>
        value(section, /^Apple team/) === '' &&
        optionNames(section)[0] === 'Automatic (Edge)',
      'the teams',
    )
    assert.equal(section.textContent!.includes('bundle prefix'), false)
    assert.equal(within(section).queryByRole('button', { name: 'Save' }), null)
    assert.equal(
      within(section).queryByRole('button', { name: 'Cancel' }),
      null,
    )
    // A change shows Save and Cancel; Cancel puts the stored value back.
    type(section, /^Lease maximum/, '60')
    within(section).getByRole('button', { name: 'Save' })
    fireEvent.click(within(section).getByRole('button', { name: 'Cancel' }))
    assert.equal(value(section, /^Lease maximum/), '480')
    assert.equal(within(section).queryByRole('button', { name: 'Save' }), null)
    // Back to the stored value by hand: nothing to save.
    type(section, /^Lease maximum/, '60')
    type(section, /^Lease maximum/, '480')
    assert.equal(within(section).queryByRole('button', { name: 'Save' }), null)
    // Errors are said by field; nothing is sent.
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
    type(section, /^AI budget/, '0.5')
    type(
      section,
      /^Other hosts installApp may download from/,
      'example.com, cdn.example.com',
    )
    fireEvent.change(within(section).getByLabelText(/^Apple team/), {
      target: { value: 'EDGE123456' },
    })
    fireEvent.click(
      within(section).getByRole('checkbox', { name: 'AI checks on' }),
    )
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await toasted('Test devices saved')
    // The whole setting, with no bundle prefix.
    assert.deepEqual(write.bodies, [
      {
        leaseMaxMinutes: 120,
        reservationLeadHours: 48,
        appleTeam: 'EDGE123456',
        aiChecks: false,
        aiMaxBudgetUsdPerCall: 0.5,
        installAppHosts: ['example.com', 'cdn.example.com'],
      },
    ])
  })

  it("lists the cluster's Mason hosts read-only above the other hosts installApp may download from", async () => {
    openSettings({}, 'manager')
    const section = await card(/^Test devices/)
    const hosts = await within(section).findByRole('group', {
      name: 'This cluster’s Mason hosts',
    })
    // One list item per host, so a long address wraps under its own bullet.
    await within(hosts).findByRole('list')
    assert.deepEqual(
      within(hosts)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
      ['kefir', 'mason.example.test'],
    )
    within(hosts).getByText(
      'Always allowed: the master, the host and the cloud hosts.',
    )
    // Not a field: nothing to type in, nothing sent.
    assert.equal(within(hosts).queryByRole('textbox'), null)
    const field = within(section).getByLabelText(
      /^Other hosts installApp may download from/,
    ) as HTMLInputElement
    assert.equal(field.value, '')
    within(section).getByText(
      'A test can install a build from a URL. Nodes download only from this cluster’s Mason hosts and the hosts listed here.',
    )
    assert(
      hosts.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the Mason hosts come first',
    )
  })

  it('says when there are no Mason hosts, or they cannot be read', async () => {
    openSettings(
      {
        [TEST_DEVICES_CONTEXT]: {
          teams: [],
          signedIn: false,
          masonHosts: [],
        },
      },
      'manager',
    )
    let section = await card(/^Test devices/)
    let hosts = await within(section).findByRole('group', {
      name: 'This cluster’s Mason hosts',
    })
    await within(hosts).findByText('None')
    cleanup()
    openSettings(
      {
        [TEST_DEVICES_CONTEXT]: { status: 500, body: { error: 'boom' } },
      },
      'manager',
    )
    section = await card(/^Test devices/)
    hosts = await within(section).findByRole('group', {
      name: 'This cluster’s Mason hosts',
    })
    await within(hosts).findByText(/^They could not be read: /)
  })

  it('picks the Apple team: stored-key teams, keyless teams disabled, a gone team kept and marked', async () => {
    const stored = {
      leaseMaxMinutes: 480,
      reservationLeadHours: 24,
      appleTeam: 'GONE000000',
      aiChecks: false,
      installAppHosts: [],
    }
    let current: Record<string, unknown> = stored
    const write = recorder((body) => {
      current = body as Record<string, unknown>
      return { status: 200, body }
    })
    const context = {
      teams: [
        { id: 'EDGE123456', name: 'Edge', state: 'ready' },
        { id: 'LAB0000001', name: 'Lab', state: 'noKey' },
        { id: 'GONE000000', name: 'GONE000000', state: 'gone' },
      ],
      goneFallback: { id: 'EDGE123456', name: 'Edge' },
      signedIn: true,
    }
    openSettings(
      {
        [TEST_DEVICES]: () => new Response(JSON.stringify(current)),
        [TEST_DEVICES_CONTEXT]: context,
        [`PUT ${TEST_DEVICES}`]: write.reply,
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await until(() => optionNames(section).length === 4, 'the teams')
    assert.deepEqual(optionNames(section), [
      'None',
      'Edge — EDGE123456',
      'Lab — LAB0000001 (set up in Settings → Apple)',
      'GONE000000 — no longer available (WebDriverAgent uses Edge — EDGE123456)',
    ])
    assert.equal(value(section, /^Apple team/), 'GONE000000')
    // The closed select cuts the mark short; the help says it in full.
    within(section).getByText(
      'GONE000000 is no longer available: WebDriverAgent uses Edge — EDGE123456.',
    )
    const lab = within(section).getByRole('option', {
      name: /^Lab/,
    }) as HTMLOptionElement
    assert.equal(lab.disabled, true)
    // Another field saved with the gone team selected sends it unchanged.
    type(section, /^Lease maximum/, '90')
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await until(() => write.bodies.length === 1, 'the save')
    assert.deepEqual(write.bodies[0], {
      ...stored,
      leaseMaxMinutes: 90,
    })
    await until(
      () =>
        value(section, /^Lease maximum/) === '90' &&
        within(section).queryByRole('button', { name: 'Save' }) == null,
      'the saved value read again',
    )
    assert.equal(value(section, /^Apple team/), 'GONE000000')
    // Choosing a team saves its id.
    fireEvent.change(within(section).getByLabelText(/^Apple team/), {
      target: { value: 'EDGE123456' },
    })
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await until(() => write.bodies.length === 2, 'the second save')
    assert.equal(
      (write.bodies[1] as { appleTeam: string }).appleTeam,
      'EDGE123456',
    )
  })

  it('says when a gone team leaves WebDriverAgent with no team, and links to Settings → Apple when no team has a key', async () => {
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          appleTeam: 'GONE000000',
          aiChecks: false,
          installAppHosts: [],
        },
        [TEST_DEVICES_CONTEXT]: {
          teams: [
            { id: 'LAB0000001', name: 'Lab', state: 'noKey' },
            { id: 'GONE000000', name: 'GONE000000', state: 'gone' },
          ],
          signedIn: true,
        },
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    const link = await within(section).findByRole('link', {
      name: 'Set up a team in Settings → Apple',
    })
    assert.equal(link.getAttribute('href'), '/settings#apple-session')
    assert.match(
      link.parentElement!.textContent!,
      /^GONE000000 is no longer available: WebDriverAgent has no team\. Set up a team in Settings → Apple$/,
    )
    assert.equal(
      (within(section).getByLabelText(/^Apple team/) as HTMLSelectElement)
        .disabled,
      true,
    )
    assert.deepEqual(optionNames(section), [
      'None',
      'Lab — LAB0000001 (set up in Settings → Apple)',
      'GONE000000 — no longer available (WebDriverAgent has no team)',
    ])
  })

  it('names a team with no name by its ID alone, and offers Automatic for the only stored team even when it is the one chosen', async () => {
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          appleTeam: 'ABCDE12345',
          aiChecks: false,
          installAppHosts: [],
        },
        [TEST_DEVICES_CONTEXT]: {
          teams: [{ id: 'ABCDE12345', name: 'Edge', state: 'ready' }],
          automatic: { id: 'ABCDE12345', name: 'Edge' },
          signedIn: true,
        },
      },
      'manager',
    )
    let section = await card(/^Test devices/)
    await until(() => optionNames(section).length === 2, 'the teams')
    assert.deepEqual(optionNames(section), [
      'Automatic (Edge)',
      'Edge — ABCDE12345',
    ])
    assert.equal(value(section, /^Apple team/), 'ABCDE12345')
    cleanup()
    // The master names a stored team with no name by its ID: not `ID — ID`.
    openSettings(
      {
        [TEST_DEVICES_CONTEXT]: {
          teams: [
            { id: 'SOLO000001', name: 'SOLO000001', state: 'ready' },
            { id: 'LAB0000001', name: 'LAB0000001', state: 'noKey' },
          ],
          automatic: { id: 'SOLO000001', name: 'SOLO000001' },
          signedIn: true,
        },
      },
      'manager',
    )
    section = await card(/^Test devices/)
    await until(() => optionNames(section).length === 3, 'the teams')
    assert.deepEqual(optionNames(section), [
      'Automatic (SOLO000001)',
      'SOLO000001',
      'LAB0000001 (set up in Settings → Apple)',
    ])
  })

  it('shows a save the master normalizes to the stored value as saved, with no Save or Cancel', async () => {
    const write = recorder((body) => ({
      status: 200,
      body: {
        ...(body as Record<string, unknown>),
        installAppHosts: (
          body as { installAppHosts: string[] }
        ).installAppHosts.map((host) => host.toLowerCase()),
      },
    }))
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          aiChecks: false,
          installAppHosts: ['a.example'],
        },
        [`PUT ${TEST_DEVICES}`]: write.reply,
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await within(section).findByDisplayValue('a.example')
    type(section, /^Other hosts installApp may download from/, 'A.Example')
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await toasted('Test devices saved')
    assert.deepEqual(write.bodies, [
      {
        leaseMaxMinutes: 480,
        reservationLeadHours: 24,
        aiChecks: false,
        installAppHosts: ['A.Example'],
      },
    ])
    await until(
      () =>
        value(section, /^Other hosts installApp may download from/) ===
          'a.example' &&
        within(section).queryByRole('button', { name: 'Save' }) == null &&
        within(section).queryByRole('button', { name: 'Cancel' }) == null,
      'the saved value, with nothing to save',
    )
  })

  it('keeps the stored team when the teams cannot be read', async () => {
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          appleTeam: 'EDGE123456',
          aiChecks: false,
          installAppHosts: [],
        },
        [TEST_DEVICES_CONTEXT]: { status: 500, body: { error: 'Boom' } },
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await within(section).findByText(/The Apple teams could not be read/)
    assert.deepEqual(optionNames(section), ['None', 'EDGE123456'])
    assert.equal(value(section, /^Apple team/), 'EDGE123456')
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
