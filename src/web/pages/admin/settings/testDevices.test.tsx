import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { until } from '../../../test/render.js'
import {
  card,
  held,
  openSettings,
  recorder,
  requested,
  TEST_DEVICES,
  TEST_SECRETS,
  toasted,
} from '../../../test/settings.js'
import { keptSecrets } from './testSecrets.js'
import { testDevicesInput } from './testDevices.js'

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
  ai: { anthropic: { set: true } },
}

describe('Settings → Test devices', () => {
  it('shows every setting in its field at once, and writes them for testDevices.manage', async () => {
    // The master stores a host in lower case.
    const write = recorder((body) => ({
      status: 200,
      body: { ...(body as object), installAppHosts: ['example.com'] },
    }))
    openSettings(
      {
        [TEST_DEVICES]: {
          leaseMaxMinutes: 480,
          reservationLeadHours: 24,
          appleTeam: 'TEAM000000',
          wdaBundlePrefix: 'com.example',
          aiChecks: false,
          aiMaxBudgetUsdPerCall: 2,
          installAppHosts: ['a.example', 'b.example'],
        },
        [`PUT ${TEST_DEVICES}`]: write.reply,
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await within(section).findByLabelText(/^Lease maximum/)
    const values = (): string[] =>
      [...section.querySelectorAll('input')].map((input) =>
        input.type === 'checkbox' ? String(input.checked) : input.value,
      )
    assert.deepEqual(values(), [
      '480',
      '24',
      'TEAM000000',
      'com.example',
      'false',
      '2',
      'a.example, b.example',
    ])
    assert.deepEqual(
      within(section)
        .getAllByRole('button')
        .map((button) => button.textContent?.trim())
        .filter((name) => /Edit|Cancel/.test(name ?? '')),
      [],
    )
    within(section).getByText('Nodes get the keys set in Screens and AI keys.')
    const button = within(section).getByRole('button', { name: 'Save' })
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
    type(section, /^WebDriverAgent bundle prefix/, '')
    type(section, /^AI budget/, '0.5')
    type(section, /^installApp hosts/, 'Example.com')
    fireEvent.click(
      within(section).getByRole('checkbox', { name: 'AI checks on' }),
    )
    button.focus()
    fireEvent.click(button)
    await toasted('Test devices saved')
    assert.deepEqual(write.bodies, [
      {
        leaseMaxMinutes: 120,
        reservationLeadHours: 48,
        appleTeam: 'TEAM123456',
        aiChecks: true,
        aiMaxBudgetUsdPerCall: 0.5,
        installAppHosts: ['Example.com'],
      },
    ])
    // What is stored, in the same form, with the focus where it was.
    assert.equal(values().at(-1), 'example.com')
    assert.equal(document.activeElement, button)
  })

  it('keeps what is typed while a save runs', async () => {
    const save = held(200, {
      leaseMaxMinutes: 111,
      reservationLeadHours: 12,
      aiChecks: false,
      installAppHosts: ['example.com'],
    })
    const app = openSettings({ [`PUT ${TEST_DEVICES}`]: save.reply }, 'manager')
    const section = await card(/^Test devices/)
    await within(section).findByLabelText(/^Lease maximum/)
    type(section, /^Lease maximum/, '111')
    type(section, /^installApp hosts/, 'Example.com')
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    await requested(app, `PUT ${TEST_DEVICES}`)
    type(section, /^Reservation lead/, '33')
    await act(async () => save.release())
    await toasted('Test devices saved')
    const value = (label: RegExp): string =>
      (within(section).getByLabelText(label) as HTMLInputElement).value
    assert.equal(value(/^Reservation lead/), '33')
    assert.equal(value(/^Lease maximum/), '111')
    assert.equal(value(/^installApp hosts/), 'example.com')
  })

  it('keeps what was typed when a save is refused, and its error grows in above Save', async () => {
    openSettings(
      {
        [`PUT ${TEST_DEVICES}`]: {
          status: 400,
          body: { error: 'TEAM123456 is not one of the Apple teams' },
        },
      },
      'manager',
    )
    const section = await card(/^Test devices/)
    await within(section).findByLabelText(/^Apple team/)
    type(section, /^Apple team/, 'TEAM123456')
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }))
    const refusal = await within(section).findByText(
      'TEAM123456 is not one of the Apple teams',
    )
    assert.ok(refusal.closest('.m-grow')!.hasAttribute('data-open'))
    assert.equal(
      (within(section).getByLabelText(/^Apple team/) as HTMLInputElement).value,
      'TEAM123456',
    )
  })

  it('is shown only with testDevices.manage', async () => {
    openSettings({}, 'admin')
    await card(/^Test devices/)
    await card(/^Screens and AI keys/)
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

  it('takes a WebDriverAgent bundle prefix', () => {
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

describe('Settings → Screens and AI keys', () => {
  it('shows only whether each secret is set, never a value', async () => {
    openSettings({ [TEST_SECRETS]: stored }, 'manager')
    const section = await card(/^Screens and AI keys/)
    await within(section).findByText('VNC and macOS passwords, as tester')
    assert.doesNotMatch(section.textContent!, /shaping/i)
    within(section).getByRole('button', { name: 'Clear Anthropic API key' })
    within(section).getByLabelText(/^Jev API key/)
    assert.equal(section.textContent!.includes('true'), false)
    for (const input of section.querySelectorAll('input'))
      assert.equal((input as HTMLInputElement).value, '')
  })

  it('clears a screen’s credentials and an AI key, keeping every other value', async () => {
    const write = recorder(() => ({ status: 200, body: stored }))
    openSettings(
      { [TEST_SECRETS]: stored, [`PUT ${TEST_SECRETS}`]: write.reply },
      'manager',
    )
    const section = await card(/^Screens and AI keys/)
    fireEvent.click(
      await within(section).findByRole('button', { name: 'Clear fp-w1' }),
    )
    await until(() => write.bodies.length === 1, 'the screen cleared')
    fireEvent.click(
      within(section).getByRole('button', { name: 'Clear Anthropic API key' }),
    )
    await until(() => write.bodies.length === 2, 'the key cleared')
    assert.deepEqual(write.bodies, [
      { screens: {}, ai: { anthropic: { keep: true } } },
      {
        screens: {
          'fp-w1': {
            vncPassword: { keep: true },
            macosPassword: { keep: true },
            macosUser: 'tester',
          },
        },
        ai: {},
      },
    ])
  })

  it('names the card where its read loads and fails, and is the index’s last entry', async () => {
    openSettings(
      { [TEST_SECRETS]: { status: 500, body: { error: 'Down' } } },
      'manager',
    )
    const section = await card(/^Screens and AI keys/)
    await within(section).findByText(
      /The screens and AI keys could not be read: Down/,
    )
    const index = screen.getByRole('navigation', { name: 'Settings sections' })
    const last = within(index).getAllByRole('link').at(-1)!
    assert.match(last.textContent!, /Screens and AI keys$/)
    assert.equal(last.getAttribute('href'), '#testSecrets')
  })

  it('grows a saved screen’s row in, collapses a cleared one, and trades places with None yet', async () => {
    const empty = { screens: {}, ai: {} }
    const write = recorder(() => ({ status: 200, body: empty }))
    const app = openSettings(
      { [TEST_SECRETS]: stored, [`PUT ${TEST_SECRETS}`]: write.reply },
      'manager',
    )
    const section = await card(/^Screens and AI keys/)
    const row = (await within(section).findByText('fp-w1')).closest(
      'li > .m-grow',
    )!
    assert.ok(row.hasAttribute('data-open'))
    assert.equal(row.closest('[inert]'), null)
    assert.equal(within(section).queryByText('None yet.'), null)
    app.node.set(TEST_SECRETS, empty)
    fireEvent.click(
      within(section).getByRole('button', { name: 'Clear fp-w1' }),
    )
    const none = await within(section).findByText('None yet.')
    assert.ok(none.closest('.m-grow')!.hasAttribute('data-open'))
    await until(
      () => within(section).queryByText('fp-w1') == null,
      'the row gone once it closed',
    )
    // The AI key's row went back to its form, in the same list item.
    const jev = within(section).getByRole('form', {
      name: 'Set the Jev API key',
    })
    assert.ok(jev.closest('li > .m-resize'))
    app.node.set(TEST_SECRETS, stored)
    type(jev, /^Jev API key/, 'j')
    fireEvent.click(within(jev).getByRole('button', { name: 'Save' }))
    const again = await within(section).findByText('fp-w1')
    await until(
      () => again.closest('li > .m-grow')!.hasAttribute('data-open'),
      'the row grown in',
    )
    await until(
      () => within(section).queryByText('None yet.') == null,
      'None yet gone',
    )
  })

  it('a cleared screen’s row is out of reach while it collapses: the last one, and one of two', async () => {
    const one = { screens: stored.screens, ai: {} }
    const two = {
      screens: { ...stored.screens, 'fp-w2': stored.screens['fp-w1'] },
      ai: {},
    }
    for (const { before, after, name, closes } of [
      {
        before: one,
        after: { screens: {}, ai: {} },
        name: 'fp-w1',
        closes: 'section > .m-grow',
      },
      { before: two, after: one, name: 'fp-w2', closes: 'li > .m-grow' },
    ]) {
      const write = recorder(() => ({ status: 200, body: after }))
      const app = openSettings(
        { [TEST_SECRETS]: before, [`PUT ${TEST_SECRETS}`]: write.reply },
        'manager',
      )
      const section = await card(/^Screens and AI keys/)
      const clear = await within(section).findByRole('button', {
        name: `Clear ${name}`,
      })
      const grow = clear.closest<HTMLElement>(closes)!
      grow.style.transitionDuration = '220ms'
      app.node.set(TEST_SECRETS, after)
      assert.equal(clear.closest('[inert]'), null)
      fireEvent.click(clear)
      await until(() => grow.hasAttribute('data-leaving'), 'it collapsing')
      assert.ok(section.contains(clear) && clear.closest('[inert]'))
      for (const row of section.querySelectorAll('[data-open] li'))
        if (!row.contains(clear)) assert.equal(row.closest('[inert]'), null)
      fireEvent.transitionEnd(grow, { propertyName: 'grid-template-rows' })
      await until(() => !section.contains(clear), 'the row gone')
      assert.equal(write.bodies.length, 1)
      cleanup()
    }
  })

  it('says why a Clear was refused, under its list', async () => {
    openSettings(
      {
        [TEST_SECRETS]: stored,
        [`PUT ${TEST_SECRETS}`]: { status: 403, body: { error: 'Not now' } },
      },
      'manager',
    )
    const section = await card(/^Screens and AI keys/)
    for (const [region, name] of [
      ['Screen credentials', 'Clear fp-w1'],
      ['AI keys', 'Clear Anthropic API key'],
    ] as const) {
      const part = await within(section).findByRole('region', { name: region })
      fireEvent.click(within(part).getByRole('button', { name }))
      const why = await within(part).findByText('Not now')
      assert.ok(why.closest('.m-grow')!.hasAttribute('data-open'))
      assert.equal(why.closest('ul'), null)
    }
  })

  it('sets a node’s screen credentials and an AI key', async () => {
    const write = recorder(() => ({ status: 200, body: stored }))
    openSettings(
      {
        [TEST_SECRETS]: { screens: {}, ai: {} },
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
    const section = await card(/^Screens and AI keys/)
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
    assert.deepEqual(keptSecrets({ screens: {}, ai: {} }), {
      screens: {},
      ai: {},
    })
  })
})
