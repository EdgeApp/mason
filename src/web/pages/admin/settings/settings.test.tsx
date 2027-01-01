import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { until, where } from '../../../test/render.js'
import {
  apiKey,
  card,
  held,
  KEY_PERMISSIONS,
  keyPermissionsFor,
  KEYS,
  keysFixture,
  openSettings,
  recorder,
  requested,
  sessionWithout,
  SIGNING,
  signedOut,
  signingFixture,
  text,
  toasted,
} from '../../../test/settings.js'
import {
  keyPrefix,
  keyRoles,
  permissionsWord,
  roleAreas,
  roleWord,
} from './keys.js'
import { day, listOf, isHttps } from './parts.js'

afterEach(() => cleanup())

const type = (
  label: string | RegExp,
  value: string,
  within_?: HTMLElement,
): void => {
  const field = (within_ == null ? screen : within(within_)).getByLabelText(
    label,
  )
  fireEvent.change(field, { target: { value } })
}

describe('Settings', () => {
  it('draws the header, related links, the section index and every card for an administrator', async () => {
    openSettings()
    await screen.findByRole('heading', { level: 1, name: 'Settings' })
    screen.getByText(
      'How this master signs people in, reaches GitHub and Apple, keeps its builds and runs its nodes.',
    )
    const related = screen.getByRole('navigation', { name: 'Related pages' })
    assert.deepEqual(
      within(related)
        .getAllByRole('link')
        .map((link) => [text(link), link.getAttribute('href')]),
      [
        ['People', '/people'],
        ['Groups', '/groups'],
        ['Backups', '/backups'],
        ['Nodes', '/nodes'],
      ],
    )
    const index = screen.getByRole('navigation', { name: 'Settings sections' })
    const links = within(index).getAllByRole('link')
    assert.deepEqual(
      links.map((link) => link.getAttribute('href')),
      [
        '#apple-session',
        '#keys',
        '#github',
        '#host',
        '#cluster',
        '#storage',
        '#signIn',
        '#cloud',
        '#deviceFarm',
        '#nodeTypes',
        '#logs',
        '#testDevices',
        '#testSecrets',
      ],
    )
    assert.equal(links[0]!.getAttribute('aria-current'), 'true')
    for (const id of [
      'apple-session',
      'keys',
      'github',
      'host',
      'cluster',
      'storage',
      'signIn',
      'cloud',
      'nodeTypes',
      'logs',
      'testDevices',
      'testSecrets',
    ])
      assert.ok(document.getElementById(id), id)
    // The cards come in the index's order: Cluster right after Host.
    assert.deepEqual(
      [...document.querySelectorAll('.m-settings__card[id]')]
        .map((section) => section.id)
        .filter((id) => ['host', 'cluster', 'storage'].includes(id)),
      ['host', 'cluster', 'storage'],
    )
    // Logs right after Node types, then Test devices, and Screens and AI keys last;
    // there is no Browsers card (each node's editor sets its browsers).
    const cards = [...document.querySelectorAll('.m-settings__card[id]')].map(
      (section) => section.id,
    )
    assert.deepEqual(cards.slice(-4), [
      'nodeTypes',
      'logs',
      'testDevices',
      'testSecrets',
    ])
    assert.equal(document.getElementById('browsers'), null)
    assert.ok(!links.some((link) => link.textContent === 'Browsers'))
    fireEvent.click(links[2]!)
    assert.equal(links[2]!.getAttribute('aria-current'), 'true')
    assert.equal(links[0]!.getAttribute('aria-current'), null)
  })

  it('is refused to developers by the route', async () => {
    const app = openSettings({}, 'developer')
    await until(() => document.querySelector('.m-empty') != null, 'the refusal')
    assert.equal(screen.queryByText('Apple ID for Xcode downloads'), null)
    assert.ok(!app.node.requests.includes(`GET ${SIGNING}`))
  })

  it('shows a viewer without settings.change only the Apple ID and the keys', async () => {
    openSettings(
      {
        '/api/v2/session': sessionWithout('manager', [
          'settings.change',
          'apple.change',
          'keys.revoke',
          'keys.create',
          'testDevices.manage',
        ]),
      },
      'manager',
    )
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Signed in as/)
    assert.equal(
      within(apple).queryByRole('button', { name: 'Sign in again' }),
      null,
    )
    assert.equal(within(apple).queryByRole('button', { name: /Set up/ }), null)
    assert.equal(
      within(apple).queryByRole('button', { name: 'Check signing again' }),
      null,
    )
    const keys = await card(/API keys/)
    await within(keys).findByText('ci-uploads')
    assert.equal(within(keys).queryByRole('button', { name: /Revoke/ }), null)
    assert.equal(
      within(keys).queryByRole('button', { name: 'Create key' }),
      null,
    )
    assert.equal(document.getElementById('github'), null)
    assert.equal(document.getElementById('storage'), null)
    const index = screen.getByRole('navigation', { name: 'Settings sections' })
    assert.equal(within(index).getAllByRole('link').length, 2)
  })
})

describe('Settings → Apple ID', () => {
  it('signed in: the state, the teams’ signing in each state, and the form behind Sign in again', async () => {
    openSettings()
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText('builds@teamstation.app')
    within(apple).getByText('Signed in', { selector: '.m-status *, .m-status' })
    const rows = within(apple).getAllByRole('listitem')
    assert.deepEqual(
      rows.map((row) => row.getAttribute('data-team')),
      ['V4AK4X7A2V', 'G5LQ7MERPK', 'ABCDE12345', 'ZZZZZ99999', 'OLDTEAM000'],
    )
    assert.match(
      text(rows[0]!),
      /Signing is set up for TeamStation Inc \(V4AK4X7A2V\): App Store Connect API key Mason \(ABC123\), Apple Distribution: TeamStation Inc, expires 2099-01-01\./,
    )
    assert.match(text(rows[1]!), /Failed.*reached its limit/)
    within(rows[1]!).getByRole('button', { name: 'Set up Edge Labs' })
    assert.match(
      text(rows[2]!),
      /Setting up.*Setting signing up for Side Project \(ABCDE12345\)…/,
    )
    assert.equal(within(rows[2]!).queryByRole('button'), null)
    assert.match(
      text(rows[3]!),
      /Not set up.*Signing is not set up for New Team/,
    )
    within(rows[3]!).getByRole('button', { name: 'Set up New Team' })
    assert.match(text(rows[4]!), /no distribution certificate yet/)
    // The form waits behind Sign in again, the Apple ID filled in.
    assert.equal(within(apple).queryByLabelText('Password'), null)
    const again = within(apple).getByRole('button', { name: 'Sign in again' })
    assert.equal(again.getAttribute('aria-expanded'), 'false')
    fireEvent.click(again)
    assert.equal(again.getAttribute('aria-expanded'), 'true')
    assert.equal(
      (within(apple).getByLabelText('Apple ID') as HTMLInputElement).value,
      'builds@teamstation.app',
    )
  })

  it('signs in again, and a failure stays in the form', async () => {
    const signIn = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'Apple refused the password' } }
        : n === 2
          ? {
              status: 200,
              body: { state: 'failed', error: 'Apple is unavailable' },
            }
          : {
              status: 200,
              body: { state: 'signedIn', appleId: 'ada@example.test' },
            },
    )
    const app = openSettings({ 'POST /api/v2/apple/session': signIn.reply })
    const apple = await card('Apple ID for Xcode downloads')
    fireEvent.click(
      await within(apple).findByRole('button', { name: 'Sign in again' }),
    )
    // Checked before sending.
    type('Apple ID', 'not-an-email', apple)
    fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
    within(apple).getByText('Enter the Apple ID’s email address.')
    within(apple).getByText('Enter the password.')
    type('Apple ID', 'ada@example.test', apple)
    type('Password', 'hunter2', apple)
    fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
    await within(apple).findByText('Apple refused the password')
    fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
    await within(apple).findByText('Apple is unavailable')
    fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
    await toasted('Signed in as ada@example.test')
    assert.deepEqual(signIn.bodies[2], {
      appleId: 'ada@example.test',
      password: 'hunter2',
    })
    // The form closes and the state is read again.
    await until(
      () => within(apple).queryByLabelText('Password') == null,
      'the form to close',
    )
    assert.equal(
      app.node.requests.filter((request) => request === `GET ${SIGNING}`)
        .length,
      2,
    )
  })

  it('signed out: Apple ID and password, a busy Sign in, then Apple asks for a code', async () => {
    const answer = held(200, {
      state: 'needsCode',
      appleId: 'ada@example.test',
    })
    const app = openSettings({
      [SIGNING]: signedOut({
        notice: 'The Apple ID session expired: sign in again.',
        failures: { G5LQ7MERPK: 'Edge Labs: the Apple ID is not an Admin.' },
      }),
      'POST /api/v2/apple/session': answer.reply,
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText('Not signed in.')
    within(apple).getByText('Not signed in', {
      selector: '.m-status *, .m-status',
    })
    within(apple).getByText('The Apple ID session expired: sign in again.')
    within(apple).getByText('Edge Labs: the Apple ID is not an Admin.')
    const id = within(apple).getByLabelText('Apple ID')
    assert.equal(id.getAttribute('autocomplete'), 'username')
    assert.equal(
      within(apple).getByLabelText('Password').getAttribute('autocomplete'),
      'current-password',
    )
    type('Apple ID', 'ada@example.test', apple)
    type('Password', 'hunter2', apple)
    const button = within(apple).getByRole('button', { name: 'Sign in' })
    fireEvent.click(button)
    await requested(app, 'POST /api/v2/apple/session')
    assert.equal(button.getAttribute('aria-busy'), 'true')
    answer.release()
    await toasted('Apple sent a code')
  })

  it('needs a code: the six-digit field sends the code to the master', async () => {
    const code = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'No sign-in waits for a code' } }
        : n === 2
          ? { status: 200, body: { state: 'expired', notice: 'Expired' } }
          : {
              status: 200,
              body: { state: 'signedIn', appleId: 'ada@example.test' },
            },
    )
    openSettings({
      [SIGNING]: signedOut({ needsCode: true, appleId: 'ada@example.test' }),
      'POST /api/v2/apple/session/code': code.reply,
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Apple sent a six-digit code/)
    within(apple).getByText('Needs a code', {
      selector: '.m-status *, .m-status',
    })
    const field = within(apple).getByLabelText('Two-factor code')
    assert.equal(field.getAttribute('autocomplete'), 'one-time-code')
    assert.equal(field.getAttribute('inputmode'), 'numeric')
    const send = within(apple).getByRole('button', {
      name: 'Send code to the master',
    })
    type('Two-factor code', '12', apple)
    fireEvent.click(send)
    within(apple).getByText('Enter the six-digit code.')
    type('Two-factor code', '123456', apple)
    fireEvent.click(send)
    await within(apple).findByText('No sign-in waits for a code')
    fireEvent.click(send)
    await within(apple).findByText('Expired')
    fireEvent.click(send)
    await toasted('Signed in as ada@example.test')
    assert.deepEqual(code.bodies[2], { code: '123456' })
  })

  it('needs a code: Send a new code asks the master for another, and Sign in again opens the form', async () => {
    const resend = recorder((_body, n) =>
      n === 1
        ? {
            status: 400,
            body: {
              error: 'No Apple ID and password are stored: sign in with them',
            },
          }
        : {
            status: 200,
            body: { state: 'needsCode', appleId: 'ada@example.test' },
          },
    )
    const app = openSettings({
      [SIGNING]: signedOut({ needsCode: true, appleId: 'ada@example.test' }),
      'POST /api/v2/apple/session/resend': resend.reply,
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Apple sent a six-digit code/)
    within(apple).getByText(/A code lasts about ten minutes/)
    // One primary per form: the code's; a new code is secondary, signing in again plain.
    const again = within(apple).getByRole('button', { name: 'Sign in again' })
    assert.equal(again.getAttribute('aria-expanded'), 'false')
    const newCode = within(apple).getByRole('button', {
      name: 'Send a new code',
    })
    assert(newCode.className.includes('m-btn--secondary'), newCode.className)
    assert(again.className.includes('m-btn--plain'), again.className)
    fireEvent.click(newCode)
    await within(apple).findByText(
      'No Apple ID and password are stored: sign in with them',
    )
    // A refusal reads the state again; still waiting for a code, the card keeps the error.
    await until(
      () =>
        app.node.requests.filter((request) => request === `GET ${SIGNING}`)
          .length === 2,
      'the state read again after the refusal',
    )
    within(apple).getByText(
      'No Apple ID and password are stored: sign in with them',
    )
    // The old code is void once Apple sends another, so its field empties.
    type('Two-factor code', '111111', apple)
    fireEvent.click(newCode)
    await toasted('Apple sent a new code')
    assert.equal(resend.bodies.length, 2)
    // The state is read again, and the code field stays for the new code.
    await until(
      () =>
        app.node.requests.filter((request) => request === `GET ${SIGNING}`)
          .length === 3,
      'the state read again',
    )
    assert.equal(
      (within(apple).getByLabelText('Two-factor code') as HTMLInputElement)
        .value,
      '',
    )
    fireEvent.click(
      within(apple).getByRole('button', { name: 'Sign in again' }),
    )
    assert.equal(
      within(apple)
        .getByRole('button', { name: 'Sign in again' })
        .getAttribute('aria-expanded'),
      'true',
    )
    assert.equal(
      (within(apple).getByLabelText('Apple ID') as HTMLInputElement).value,
      'ada@example.test',
    )
    within(apple).getByLabelText('Password')
  })

  it('needs a code: a new code refused because the Apple ID was signed in elsewhere shows it signed in', async () => {
    const app = openSettings({
      [SIGNING]: signedOut({ needsCode: true, appleId: 'ada@example.test' }),
      'POST /api/v2/apple/session/resend': {
        status: 400,
        body: {
          error:
            'The Apple ID ada@example.test is signed in: no code is needed',
        },
      },
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Apple sent a six-digit code/)
    // The code was sent from mason apple sign-in, or another page.
    app.node.set(
      SIGNING,
      signedOut({ signedIn: true, appleId: 'ada@example.test' }),
    )
    fireEvent.click(
      within(apple).getByRole('button', { name: 'Send a new code' }),
    )
    await within(apple).findByText(/Signed in as/)
    assert.equal(within(apple).queryByLabelText('Two-factor code'), null)
    assert.equal(
      within(apple).queryByRole('button', { name: 'Send a new code' }),
      null,
    )
  })

  it('needs a code: a failure takes focus also while another form’s collapses, and after it has', async () => {
    const refusal = (error: string): object => ({
      status: 400,
      body: { error },
    })
    openSettings({
      [SIGNING]: signedOut({ needsCode: true, appleId: 'ada@example.test' }),
      'POST /api/v2/apple/session/code': refusal('Wrong code'),
      'POST /api/v2/apple/session/resend': refusal('No password is stored'),
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Apple sent a six-digit code/)
    // Each failure stays drawn while it collapses, until its transition ends.
    const style = document.createElement('style')
    style.textContent = '.m-grow { transition-duration: 0.2s; }'
    document.head.append(style)
    try {
      const fails = async (button: string, error: string): Promise<Element> => {
        const press = within(apple).getByRole('button', { name: button })
        press.focus()
        fireEvent.click(press)
        await until(
          () =>
            document.activeElement?.getAttribute('role') === 'alert' &&
            document.activeElement.textContent!.includes(error),
          `focus on “${error}”`,
        )
        return document.activeElement!
      }
      type('Two-factor code', '123456', apple)
      const code = await fails('Send code to the master', 'Wrong code')
      const resend = await fails('Send a new code', 'No password is stored')
      assert(code.isConnected, 'the first still collapsing')
      // The first fails again meanwhile, then the other: each has its element still.
      assert.equal(await fails('Send code to the master', 'Wrong code'), code)
      assert.equal(
        await fails('Send a new code', 'No password is stored'),
        resend,
      )
      // The first has collapsed and is gone; the other fails again as it collapses.
      fireEvent.transitionEnd(code.closest('.m-grow')!, {
        propertyName: 'grid-template-rows',
      })
      await until(() => !code.isConnected, 'the first gone')
      assert.equal(
        await fails('Send a new code', 'No password is stored'),
        resend,
      )
    } finally {
      style.remove()
    }
  })

  it('needs a code: when Apple refuses the new sign-in, the card reads its state again and offers the sign-in form', async () => {
    const notice =
      'Apple refused the sign-in for ada@example.test: Wrong password'
    const app = openSettings({
      [SIGNING]: signedOut({ needsCode: true, appleId: 'ada@example.test' }),
      'POST /api/v2/apple/session/resend': {
        status: 200,
        body: {
          state: 'failed',
          appleId: 'ada@example.test',
          error: 'Wrong password',
        },
      },
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Apple sent a six-digit code/)
    // The master saved the refusal and waits for no code any more.
    app.node.set(SIGNING, signedOut({ appleId: 'ada@example.test', notice }))
    fireEvent.click(
      within(apple).getByRole('button', { name: 'Send a new code' }),
    )
    await within(apple).findByText(notice)
    assert.equal(within(apple).queryByLabelText('Two-factor code'), null)
    assert.equal(
      (within(apple).getByLabelText('Apple ID') as HTMLInputElement).value,
      'ada@example.test',
    )
    within(apple).getByRole('button', { name: 'Sign in' })
  })

  it('sets a team up, checks signing again for a chosen team, and keeps a refusal in the card', async () => {
    const setup = recorder((body, n) =>
      n === 2
        ? { status: 400, body: { error: 'Apple allows no more certificates' } }
        : {
            status: 200,
            body: {
              team: {
                id: (body as { team: string }).team,
                name: 'Edge Labs',
              },
              key: 'kept',
              keyId: 'K1',
              certificate: 'created',
            },
          },
    )
    const app = openSettings({ 'POST /api/v2/apple/setup': setup.reply })
    const apple = await card('Apple ID for Xcode downloads')
    fireEvent.click(
      await within(apple).findByRole('button', { name: 'Set up Edge Labs' }),
    )
    await toasted('Signing checked for Edge Labs')
    assert.deepEqual(setup.bodies[0], { team: 'G5LQ7MERPK' })
    fireEvent.change(within(apple).getByLabelText('Team'), {
      target: { value: 'ZZZZZ99999' },
    })
    fireEvent.click(
      within(apple).getByRole('button', { name: 'Check signing again' }),
    )
    const reads = (): number =>
      app.node.requests.filter((request) => request === `GET ${SIGNING}`).length
    const before = reads()
    await within(apple).findByText('Apple allows no more certificates')
    assert.deepEqual(setup.bodies[1], { team: 'ZZZZZ99999' })
    assert.ok(app.node.requests.includes('POST /api/v2/apple/setup'))
    // A failed check reads the Apple ID again too: it may have ended the session.
    await until(() => reads() > before, 'the read after the failed check')
  })

  it('disconnects a team this master uses and connects a disconnected one again', async () => {
    const connection = recorder((body) => ({
      status: 200,
      body: { team: 'V4AK4X7A2V', ...(body as object) },
    }))
    const app = openSettings({
      [SIGNING]: signingFixture({ disconnected: ['V4AK4X7A2V'] }),
      'POST /api/v2/apple/teams/V4AK4X7A2V/connection': connection.reply,
      'POST /api/v2/apple/teams/OLDTEAM000/connection': connection.reply,
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText('builds@teamstation.app')
    const rows = within(apple).getAllByRole('listitem')
    assert.match(
      text(rows[0]!),
      /Disconnected.*Mason does not use TeamStation Inc \(V4AK4X7A2V\): no device is registered with it/,
    )
    // A team not set up and not disconnected has nothing to disconnect.
    assert.equal(
      within(rows[3]!).queryByRole('button', { name: /Disconnect/ }),
      null,
    )
    fireEvent.click(
      within(rows[0]!).getByRole('button', { name: 'Connect TeamStation Inc' }),
    )
    await toasted('TeamStation Inc connected')
    fireEvent.click(
      within(apple).getByRole('button', { name: 'Disconnect Old Team' }),
    )
    await toasted('Old Team disconnected')
    assert.deepEqual(connection.bodies, [
      { connected: true },
      { connected: false },
    ])
    assert.ok(
      app.node.requests.includes(
        'POST /api/v2/apple/teams/V4AK4X7A2V/connection',
      ),
    )
  })

  it('connects a disconnected team with the Apple ID signed out, and one the Apple ID no longer lists while signed in', async () => {
    const connection = recorder((body) => ({
      status: 200,
      body: { team: 'GONE000001', ...(body as object) },
    }))
    const app = openSettings({
      [SIGNING]: signedOut({
        disconnected: ['GONE000001'],
        disconnectedLabels: { GONE000001: 'Gone Team (GONE000001)' },
      }),
      'POST /api/v2/apple/teams/GONE000001/connection': connection.reply,
    })
    const apple = await card('Apple ID for Xcode downloads')
    const list = await within(apple).findByRole('list', {
      name: 'Teams disconnected from this master',
    })
    assert.match(
      text(list),
      /Disconnected.*Mason does not use Gone Team \(GONE000001\): no device is registered with it/,
    )
    fireEvent.click(
      within(list).getByRole('button', {
        name: 'Connect Gone Team (GONE000001)',
      }),
    )
    await toasted('Gone Team (GONE000001) connected')
    assert.deepEqual(connection.bodies, [{ connected: true }])
    assert.ok(
      app.node.requests.includes(
        'POST /api/v2/apple/teams/GONE000001/connection',
      ),
    )
    cleanup()
    // Signed in: a team the lists above show is not shown twice.
    openSettings({
      [SIGNING]: signingFixture({
        disconnected: ['V4AK4X7A2V', 'GONE000001'],
        disconnectedLabels: {
          V4AK4X7A2V: 'TeamStation Inc (V4AK4X7A2V)',
          GONE000001: 'Gone Team (GONE000001)',
        },
      }),
    })
    const signedIn = await card('Apple ID for Xcode downloads')
    const others = await within(signedIn).findByRole('list', {
      name: 'Teams disconnected from this master',
    })
    assert.deepEqual(
      within(others)
        .getAllByRole('listitem')
        .map((row) => row.getAttribute('data-team')),
      ['GONE000001'],
    )
  })

  it('a team App Store Connect does not list says so, with no Set up button, and the check defaults to a listed one', async () => {
    openSettings({
      [SIGNING]: signingFixture({
        setup: {
          keyName: 'Mason',
          teams: [
            { id: 'PORTAL0001', name: 'Portal Only', connect: false },
            { id: 'G5LQ7MERPK', name: 'Edge Labs', connect: true },
          ],
          configured: [],
        },
        failures: {},
        settingUp: [],
      }),
    })
    const apple = await card('Apple ID for Xcode downloads')
    const row = await within(apple).findByText(
      /App Store Connect does not list Portal Only \(PORTAL0001\) to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access/,
    )
    assert.ok(row)
    assert.equal(
      within(apple).queryByRole('button', { name: 'Set up Portal Only' }),
      null,
    )
    within(apple).getByRole('button', { name: 'Set up Edge Labs' })
    assert.equal(
      (within(apple).getByLabelText('Team') as HTMLSelectElement).value,
      'G5LQ7MERPK',
    )
  })

  it('reads the Apple ID again every few seconds while a team is set up, and stops after', async function () {
    this.timeout(20_000)
    const app = openSettings()
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(/Setting signing up for Side Project/)
    const reads = (): number =>
      app.node.requests.filter((request) => request === `GET ${SIGNING}`).length
    await until(() => reads() >= 2, 'a second read', 5000)
    app.node.set(SIGNING, signingFixture({ settingUp: [] }))
    const before = reads()
    await until(() => reads() > before, 'the read that ends it', 5000)
    await within(apple).findByText(/Signing is not set up for Side Project/)
    const after = reads()
    await new Promise((resolve) => setTimeout(resolve, 3500))
    assert.equal(reads(), after)
  })

  it('says when the Apple ID belongs to no team, or its teams could not be read, or the read failed', async () => {
    openSettings({
      [SIGNING]: signingFixture({
        setup: { keyName: 'Mason', teams: [], configured: [] },
        failures: { '': 'Apple did not list the teams.' },
        settingUp: [],
      }),
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(
      'This Apple ID belongs to no developer team.',
    )
    within(apple).getByText('Apple did not list the teams.')
    assert.equal(within(apple).queryByLabelText('Team'), null)
    cleanup()
    openSettings({
      [SIGNING]: signingFixture({
        setup: {
          keyName: 'Mason',
          teams: [],
          configured: [],
          error: 'Apple answered 503',
        },
      }),
    })
    const again = await card('Apple ID for Xcode downloads')
    await within(again).findByText('Apple answered 503')
    cleanup()
    const app = openSettings({
      [SIGNING]: { status: 500, body: { error: 'Broken' } },
    })
    const failed = await card('Apple ID for Xcode downloads')
    await within(failed).findByText(/The Apple ID could not be read: Broken/)
    app.node.set(SIGNING, signedOut())
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    await within(failed).findByText('Not signed in.')
  })

  it('U9 follows the session in place: one warning banner, each state’s form, the pill and the signing part', async () => {
    const lapsed = 'The Apple ID session for ada@example.test has lapsed'
    const code = 'Apple asks for a two-factor code for ada@example.test'
    const refused = 'Apple refused the sign-in for ada@example.test'
    const appleId = 'ada@example.test'
    const app = openSettings({
      [SIGNING]: signedOut({
        appleId,
        notice: lapsed,
        failures: { G5LQ7MERPK: 'Edge Labs: the Apple ID is not an Admin.' },
      }),
      'POST /api/v2/apple/session': { state: 'needsCode', appleId },
    })
    const apple = await card('Apple ID for Xcode downloads')
    await within(apple).findByText(lapsed)
    const style = document.createElement('style')
    style.textContent = '.m-grow { transition-duration: 0.2s; }'
    document.head.append(style)
    try {
      const banner = apple.querySelector('.m-banner')!
      assert(banner.classList.contains('m-banner--warning'))
      const grow = banner.closest('.m-grow')!
      const pill = (): string =>
        apple.querySelector(
          '.m-card__header > .m-resize--group > .m-resize--width .m-status',
        )!.textContent!
      const follows = async (
        signing: ReturnType<typeof signedOut>,
        shown: string | RegExp,
      ): Promise<void> => {
        app.node.set(SIGNING, signing)
        type('Apple ID', appleId, apple)
        type('Password', 'hunter2', apple)
        fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
        await within(apple).findByText(shown)
      }
      assert.match(pill(), /Not signed in/)
      const failed = within(apple).getByText(
        'Edge Labs: the Apple ID is not an Admin.',
      )
      await follows(signedOut({ appleId, needsCode: true, notice: code }), code)
      assert(apple.querySelector('.m-banner') === banner, 'the same banner')
      assert.equal(within(apple).queryByText(lapsed), null)
      assert.match(pill(), /Needs a code/)
      within(apple).getByLabelText('Two-factor code')
      assert.equal(within(apple).queryByLabelText('Password'), null)
      assert.equal(
        failed.closest('.m-grow')!.hasAttribute('data-open'),
        false,
        'the signed-out part collapses',
      )

      app.node.set(SIGNING, signedOut({ appleId, notice: refused }))
      app.node.set('POST /api/v2/apple/session/resend', {
        state: 'failed',
        appleId,
        error: 'no',
      })
      fireEvent.click(
        within(apple).getByRole('button', { name: 'Send a new code' }),
      )
      await within(apple).findByText(refused)
      assert(apple.querySelector('.m-banner') === banner, 'the same banner')

      // Signed in: the banner collapses, and the signing part grows in.
      await follows(signingFixture({ appleId }), /Signed in as/)
      assert.match(pill(), /Signed in/)
      assert.equal(grow.hasAttribute('data-open'), false)
      assert.equal(within(apple).queryByLabelText('Two-factor code'), null)
      const team = within(apple).getAllByRole('listitem')[0]!
      const part = team.closest('.m-grow')!
      assert(part.hasAttribute('data-open'))
      assert(part.classList.contains('m-grow--reach'))
      fireEvent.transitionEnd(grow, { propertyName: 'grid-template-rows' })
      assert.equal(apple.querySelector('.m-banner'), null)

      // Sign in again's form opens; its failure takes focus and leaves by itself.
      const again = within(apple).getByRole('button', { name: 'Sign in again' })
      fireEvent.click(again)
      const password = within(apple).getByLabelText('Password')
      assert(password.closest('.m-grow')!.hasAttribute('data-open'))
      app.node.set('POST /api/v2/apple/session', {
        status: 400,
        body: { error: 'Apple refused the password' },
      })
      type('Password', 'hunter2', apple)
      fireEvent.click(within(apple).getByRole('button', { name: 'Sign in' }))
      const error = await within(apple).findByText('Apple refused the password')
      await until(
        () => document.activeElement === error.closest('[role=alert]'),
        'focus on the error',
      )
      assert(error.closest('.m-grow')!.classList.contains('m-grow--reach'))
    } finally {
      style.remove()
    }
  })

  it('U9 the section index starts at the section the address names, else at the first', async () => {
    const current = (): string | null | undefined =>
      document
        .querySelector('.m-sections__index [aria-current]')
        ?.getAttribute('href')
    openSettings({}, 'admin', '/settings#apple-session')
    await screen.findByRole('heading', { level: 1, name: 'Settings' })
    assert.equal(current(), '#apple-session')
    cleanup()
    openSettings({}, 'admin', '/settings#nothing')
    await screen.findByRole('heading', { level: 1, name: 'Settings' })
    assert.equal(
      current(),
      document.querySelector('.m-sections__index a')!.getAttribute('href'),
    )
  })

  it('U9 the section index marks the section a link lands on, and none when Back keeps the browser’s place', async () => {
    const current = (): string | null | undefined =>
      document
        .querySelector('.m-sections__index [aria-current]')
        ?.getAttribute('href')
    const go = async (to: string | number, title: string): Promise<void> => {
      await act(async () => void where.navigate(to as string))
      await screen.findByRole('heading', { level: 1, name: title })
    }
    openSettings({}, 'admin', '/settings#github')
    await screen.findByRole('heading', { level: 1, name: 'Settings' })
    assert.equal(current(), '#github')
    await go('/groups', 'Groups')
    // The page the app opened on is no longer opening.
    await go(-1, 'Settings')
    assert.equal(current(), undefined)
    await go('/groups', 'Groups')
    await go('/settings#nodeTypes', 'Settings')
    assert.equal(current(), '#nodeTypes')
    await go('/groups', 'Groups')
    await go(-1, 'Settings')
    assert.equal(current(), undefined)
    fireEvent.click(
      within(
        screen.getByRole('navigation', { name: 'Settings sections' }),
      ).getByRole('link', { name: 'Cluster' }),
    )
    assert.equal(current(), '#cluster')
    // Back to one that names none starts at the first, as before.
    await go('/settings', 'Settings')
    await go('/groups', 'Groups')
    await go(-1, 'Settings')
    assert.equal(current(), '#apple-session')
  })

  it('shows a skeleton while the Apple ID loads', async () => {
    const answer = held(200, signedOut())
    openSettings({ [SIGNING]: answer.reply })
    const apple = await card('Apple ID for Xcode downloads')
    within(apple).getByRole('status', { name: 'Loading the Apple ID' })
    answer.release()
    await within(apple).findByText('Not signed in.')
  })
})

describe('Settings → API keys', () => {
  it('lists each key with its role, day, state and prefix; Revoke only on active keys', async () => {
    openSettings()
    const keys = await card(/API keys/)
    const table = await within(keys).findByRole('table')
    const rows = within(table).getAllByRole('row').slice(1)
    assert.equal(rows.length, 3)
    assert.match(
      text(rows[0]!),
      /ci-uploads.*Developer.*All of developer.*Active.*mason_v1_ab12c…/,
    )
    assert.deepEqual(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => text(header)),
      ['Name', 'Role', 'Permissions', 'Created', 'State', 'Key', 'Actions'],
    )
    within(rows[0]!).getByRole('button', { name: 'Revoke ci-uploads' })
    assert.match(text(rows[1]!), /eddy-agent.*Tester.*Revoked/)
    assert.equal(within(rows[1]!).queryByRole('button'), null)
    assert.match(text(rows[2]!), /old-builder.*builder key/)
    within(keys).getByText(
      'Create API keys to access Mason from other apps and agents.',
    )
    assert.equal(text(keys.querySelector('.m-count')), '3')
  })

  it('says No keys. when there are none, and Retry after a failed read', async () => {
    const app = openSettings({ [KEYS]: [] })
    const keys = await card(/API keys/)
    await within(keys).findByText('No keys.')
    cleanup()
    const again = openSettings({
      [KEYS]: { status: 500, body: { error: 'Down' } },
    })
    const failed = await card(/API keys/)
    await within(failed).findByText(/The API keys could not be read: Down/)
    again.node.set(KEYS, [])
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    await within(failed).findByText('No keys.')
    assert.ok(app)
  })

  it('creates a key in a sheet with roles up to the viewer’s, and shows its token once with Done', async () => {
    const create = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'A name is too long' } }
        : {
            status: 201,
            body: apiKey({
              id: 'ffff0000ffff0000ffff0000ffff0000',
              name: 'deploys',
              role: 'manager',
              token: 'mason_v1_ffff0000.s3cret',
            }),
          },
    )
    const app = openSettings({ 'POST /api/v2/keys': create.reply }, 'manager')
    const keys = await card(/API keys/)
    await within(keys).findByText('ci-uploads')
    fireEvent.click(within(keys).getByRole('button', { name: 'Create key' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    assert.deepEqual(
      within(sheet)
        .getAllByRole('option')
        .map((option) => option.textContent),
      ['Developer', 'Tester', 'Manager'],
    )
    const limit = within(sheet).getByRole('switch', {
      name: 'Limit permissions',
    })
    assert.equal((limit as HTMLInputElement).checked, false)
    assert.equal(within(sheet).queryByRole('group'), null)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    within(sheet).getByText('Enter a name.')
    type('Name', 'deploys', sheet)
    fireEvent.change(within(sheet).getByLabelText('Role'), {
      target: { value: 'manager' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    await within(sheet).findByText('A name is too long')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    await until(
      () => screen.queryByRole('dialog', { name: 'Create an API key' }) == null,
      'the sheet to close',
    )
    assert.deepEqual(create.bodies[1], { name: 'deploys', role: 'manager' })
    within(keys).getByText('Copy the new key deploys now')
    within(keys).getByText('mason_v1_ffff0000.s3cret')
    assert.equal(document.querySelectorAll('.m-toast').length, 0)
    await until(
      () => app.node.requests.filter((r) => r === `GET ${KEYS}`).length === 2,
      'the keys read again',
    )
    fireEvent.click(within(keys).getByRole('button', { name: 'Done' }))
    assert.equal(within(keys).queryByText('mason_v1_ffff0000.s3cret'), null)
  })

  it('revokes a key after a tier-2 confirm, busy while it runs; a refusal stays in the card', async () => {
    const revoke = held(200, null)
    const app = openSettings({
      'DELETE /api/v2/keys/ab12cd34ef56ab12cd34ef56ab12cd34': revoke.reply,
    })
    const keys = await card(/API keys/)
    fireEvent.click(
      await within(keys).findByRole('button', { name: 'Revoke ci-uploads' }),
    )
    const alert = await screen.findByRole('alertdialog')
    within(alert).getByText('Revoke the key ci-uploads?')
    // Cancel backs out.
    fireEvent.click(within(alert).getByRole('button', { name: 'Keep it' }))
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the alert to close',
    )
    fireEvent.click(
      within(keys).getByRole('button', { name: 'Revoke ci-uploads' }),
    )
    const again = await screen.findByRole('alertdialog')
    const confirm = within(again).getByRole('button', { name: 'Revoke' })
    assert.match(confirm.className, /m-btn--danger-filled/)
    fireEvent.click(confirm)
    await requested(app, 'DELETE /api/v2/keys/ab12cd34ef56ab12cd34ef56ab12cd34')
    assert.equal(confirm.getAttribute('aria-busy'), 'true')
    await act(async () => revoke.release())
    await toasted('ci-uploads revoked')
    cleanup()
    openSettings({
      'DELETE /api/v2/keys/ab12cd34ef56ab12cd34ef56ab12cd34': {
        status: 403,
        body: { error: 'That key’s role is higher than yours' },
      },
    })
    const refused = await card(/API keys/)
    fireEvent.click(
      await within(refused).findByRole('button', { name: 'Revoke ci-uploads' }),
    )
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Revoke',
      }),
    )
    await within(refused).findByText('That key’s role is higher than yours')
  })

  it('says each key’s permissions: all of its role, or how many, with their names in a title', async () => {
    openSettings({
      [KEYS]: [
        apiKey(),
        apiKey({
          id: '11111111111111111111111111111111',
          name: 'one-thing',
          role: 'tester',
          permissions: ['testDevices.read'],
        }),
        apiKey({
          id: '22222222222222222222222222222222',
          name: 'two-things',
          permissions: ['testDevices.read', 'testDevices.lease'],
        }),
      ],
    })
    const keys = await card(/API keys/)
    const table = await within(keys).findByRole('table')
    const cells = [...table.querySelectorAll('td[data-label="Permissions"]')]
    assert.deepEqual(
      cells.map((cell) => [
        text(cell),
        cell.querySelector('span')?.getAttribute('title') ?? null,
      ]),
      [
        ['All of developer', null],
        ['1 permission', 'testDevices.read'],
        ['2 permissions', 'testDevices.read, testDevices.lease'],
      ],
    )
  })

  it('limits a new key to checked permissions of its role, grouped by area', async () => {
    const create = recorder(() => ({
      status: 201,
      body: apiKey({
        id: 'eeee0000eeee0000eeee0000eeee0000',
        name: 'e2-form',
        permissions: ['testDevices.read', 'testDevices.lease'],
        token: 'mason_v1_eeee0000.s3cret',
      }),
    }))
    const app = openSettings({ 'POST /api/v2/keys': create.reply })
    const keys = await card(/API keys/)
    await within(keys).findByText('ci-uploads')
    assert.ok(!app.node.requests.includes(`GET ${KEY_PERMISSIONS}`))
    fireEvent.click(within(keys).getByRole('button', { name: 'Create key' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    await requested(app, `GET ${KEY_PERMISSIONS}`)
    type('Name', 'e2-form', sheet)
    assert.equal(
      (within(sheet).getByLabelText('Role') as HTMLSelectElement).value,
      'developer',
    )
    fireEvent.click(
      within(sheet).getByRole('switch', { name: 'Limit permissions' }),
    )
    const groups = (): Array<[string, string[], boolean[]]> =>
      within(sheet)
        .getAllByRole('group')
        .map((group) => [
          text(group.querySelector('legend')),
          within(group)
            .getAllByRole('checkbox')
            .map((box) => box.getAttribute('name') ?? ''),
          within(group)
            .getAllByRole('checkbox')
            .map((box) => (box as HTMLInputElement).checked),
        ])
    await within(sheet).findByRole('group', { name: 'Test devices' })
    assert.deepEqual(groups(), [
      [
        'Builds and apps',
        ['builds.read', 'devices.register', 'apps.read'],
        [true, true, true],
      ],
      [
        'Projects and runs',
        ['projects.read', 'runs.read', 'runs.request', 'runs.approve'],
        [true, true, true, true],
      ],
      ['API keys', ['keys.create'], [true]],
      [
        'Test devices',
        ['testDevices.read', 'testDevices.lease', 'testDevices.cloud'],
        [true, true, true],
      ],
    ])
    assert.equal(
      within(sheet).queryByRole('group', { name: 'Test machines' }),
      null,
    )
    // Unchecking all and submitting says so, and sends nothing.
    for (const box of within(sheet).getAllByRole('checkbox'))
      fireEvent.click(box)
    assert.ok(groups().every(([, , checked]) => checked.every((on) => !on)))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    // It grows in under the list, rather than appearing at once.
    assert(
      within(sheet)
        .getByText('Pick at least one permission')
        .closest('.m-settings__perms > .m-grow[data-open]') != null,
    )
    assert.equal(create.bodies.length, 0)
    // Changing the role resets the checks to that role's set.
    fireEvent.change(within(sheet).getByLabelText('Role'), {
      target: { value: 'tester' },
    })
    assert.equal(
      within(sheet).queryByText('Pick at least one permission'),
      null,
    )
    assert.deepEqual(groups(), [
      ['Builds and apps', ['builds.read', 'devices.register'], [true, true]],
      ['Test devices', ['testDevices.read'], [true]],
    ])
    fireEvent.change(within(sheet).getByLabelText('Role'), {
      target: { value: 'developer' },
    })
    // Two checked are sent, exactly those.
    for (const box of within(sheet).getAllByRole('checkbox')) {
      const keep = ['testDevices.read', 'testDevices.lease'].includes(
        box.getAttribute('name') ?? '',
      )
      if (!keep) fireEvent.click(box)
    }
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    await until(
      () => screen.queryByRole('dialog', { name: 'Create an API key' }) == null,
      'the sheet to close',
    )
    assert.deepEqual(create.bodies, [
      {
        name: 'e2-form',
        role: 'developer',
        permissions: ['testDevices.read', 'testDevices.lease'],
      },
    ])
    within(keys).getByText('Copy the new key e2-form now')
    // Opened again, the switch is off.
    fireEvent.click(within(keys).getByRole('button', { name: 'Create key' }))
    const again = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    assert.equal(
      (
        within(again).getByRole('switch', {
          name: 'Limit permissions',
        }) as HTMLInputElement
      ).checked,
      false,
    )
  })

  it('offers a Test storage group holding the role’s testStorage permissions', async () => {
    openSettings()
    const keys = await card(/API keys/)
    await within(keys).findByText('ci-uploads')
    fireEvent.click(within(keys).getByRole('button', { name: 'Create key' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    fireEvent.click(
      within(sheet).getByRole('switch', { name: 'Limit permissions' }),
    )
    const group = await within(sheet).findByRole('group', {
      name: 'Test devices',
    })
    // The list grows in under the switch, and one list fades into the next.
    assert(group.closest('.m-resize > .m-swap')?.closest('.m-grow') != null)
    const storage = (): string[] | null => {
      const group = within(sheet).queryByRole('group', {
        name: 'Test storage',
      })
      return group == null
        ? null
        : within(group)
            .getAllByRole('checkbox')
            .map((box) => box.getAttribute('name') ?? '')
    }
    // The default role is developer, which has no test storage.
    assert.equal(storage(), null)
    const role = (value: string): void => {
      fireEvent.change(within(sheet).getByLabelText('Role'), {
        target: { value },
      })
    }
    role('manager')
    assert.deepEqual(storage(), ['testStorage.use'])
    role('admin')
    assert.deepEqual(storage(), ['testStorage.use', 'testStorage.admin'])
    role('developer')
    assert.equal(storage(), null)
  })

  it('shows the permissions loading, and Retry when they could not be read', async () => {
    const offer = held(200, keyPermissionsFor('admin'))
    const create = recorder(() => ({ status: 201, body: apiKey() }))
    const app = openSettings({
      [KEY_PERMISSIONS]: offer.reply,
      'POST /api/v2/keys': create.reply,
    })
    const keys = await card(/API keys/)
    await within(keys).findByText('ci-uploads')
    fireEvent.click(within(keys).getByRole('button', { name: 'Create key' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    type('Name', 'waiting', sheet)
    fireEvent.click(
      within(sheet).getByRole('switch', { name: 'Limit permissions' }),
    )
    within(sheet).getByLabelText('Loading the permissions')
    // Nothing is sent before the permissions are read.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create key' }))
    assert.equal(create.bodies.length, 0)
    await act(async () => offer.release())
    await within(sheet).findByRole('group', { name: 'Test devices' })
    cleanup()
    const failed = openSettings({
      [KEY_PERMISSIONS]: { status: 500, body: { error: 'Down' } },
    })
    const again = await card(/API keys/)
    await within(again).findByText('ci-uploads')
    fireEvent.click(within(again).getByRole('button', { name: 'Create key' }))
    const broken = await screen.findByRole('dialog', {
      name: 'Create an API key',
    })
    fireEvent.click(
      within(broken).getByRole('switch', { name: 'Limit permissions' }),
    )
    await within(broken).findByText(/The permissions could not be read: Down/)
    failed.node.set(KEY_PERMISSIONS, keyPermissionsFor('admin'))
    fireEvent.click(within(broken).getByRole('button', { name: 'Retry' }))
    await within(broken).findByRole('group', { name: 'Test devices' })
    assert.ok(app)
  })

  it('names roles, prefixes and days', () => {
    assert.deepEqual(keyRoles('admin'), [
      'developer',
      'tester',
      'manager',
      'admin',
    ])
    assert.deepEqual(keyRoles('tester'), ['tester'])
    assert.equal(roleWord('manager'), 'Manager')
    assert.equal(keyPrefix(keysFixture()[2]!), undefined)
    assert.equal(permissionsWord(apiKey()), 'All of developer')
    assert.equal(
      permissionsWord(apiKey({ permissions: ['builds.read'] })),
      '1 permission',
    )
    assert.deepEqual(
      roleAreas(keyPermissionsFor('manager'), 'admin').map((area) => area.area),
      roleAreas(keyPermissionsFor('manager'), 'manager').map(
        (area) => area.area,
      ),
    )
    assert.equal(day(Date.now()), 'Today')
    assert.equal(day(Date.UTC(2020, 0, 2, 12)), '2020-01-02')
    assert.deepEqual(listOf(' a, ,b '), ['a', 'b'])
    assert.equal(isHttps('https://x.test'), true)
    assert.equal(isHttps('http://x.test'), false)
  })
})
