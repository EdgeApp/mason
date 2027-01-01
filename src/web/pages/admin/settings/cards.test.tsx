import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { swaps } from '../../../test/nodes.js'
import { until } from '../../../test/render.js'
import {
  BUDGET,
  budgetFixture,
  card,
  CLOUD,
  CLUSTER,
  DEVICE_FARM,
  deviceFarmFixture,
  GITHUB,
  held,
  HOST,
  openSettings,
  recorder,
  requested,
  text,
  toasted,
} from '../../../test/settings.js'
import {
  certHours,
  certSentence,
  graceHours,
  graceSentence,
} from './cluster.js'
import { nowText } from './github.js'
import { deviceFarmLine, hostSentence } from './host.js'

afterEach(() => cleanup())

const type = (
  scope: HTMLElement,
  label: string | RegExp,
  value: string,
): void => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } })
}

describe('Settings → GitHub', () => {
  it('opens on the connection in use and saves a GitHub App, keeping the stored key when left empty', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? {
            status: 400,
            body: { error: 'GitHub refused the app installation' },
          }
        : { status: 200, body: { kind: 'app', appId: 7, installationId: 9 } },
    )
    const app = openSettings({ [`PUT ${GITHUB}`]: save.reply })
    const github = await card('GitHub')
    await within(github).findByLabelText('App ID')
    assert.equal(
      text(github.querySelector('.m-card__header')),
      'GitHubNow: a GitHub App.',
    )
    const radios = within(github).getAllByRole('radio') as HTMLInputElement[]
    assert.deepEqual(
      radios.map((radio) => radio.checked),
      [false, true, false],
    )
    assert.equal(
      (within(github).getByLabelText('App ID') as HTMLInputElement).value,
      '1048213',
    )
    assert.equal(
      within(github).getByLabelText('Private key').getAttribute('placeholder'),
      'Leave empty to keep the stored key',
    )
    type(github, 'App ID', 'x')
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    within(github).getByText('Enter the App ID.')
    type(github, 'App ID', '7')
    type(github, 'Installation ID', '9')
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    await within(github).findByText('GitHub refused the app installation')
    type(github, 'Private key', '-----BEGIN KEY-----')
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    await toasted('GitHub App saved')
    assert.deepEqual(save.bodies, [
      { kind: 'app', appId: 7, installationId: 9, privateKey: { keep: true } },
      {
        kind: 'app',
        appId: 7,
        installationId: 9,
        privateKey: '-----BEGIN KEY-----',
      },
    ])
    await until(
      () => app.node.requests.filter((r) => r === `GET ${GITHUB}`).length === 2,
      'GitHub read again',
    )
  })

  it('needs a token, an App’s ids and key when none is stored; a token is write-only', async () => {
    const save = held(200, { kind: 'token', token: { set: true } })
    const app = openSettings({ [GITHUB]: {}, [`PUT ${GITHUB}`]: save.reply })
    const github = await card('GitHub')
    await within(github).findByText(/Not set up yet\./, {
      selector: '.m-card__body p',
    })
    const token = within(github).getByLabelText('Token')
    assert.equal(token.getAttribute('type'), 'password')
    assert.equal(token.getAttribute('autocomplete'), 'off')
    assert.ok(!token.getAttribute('placeholder'))
    const saveButton = within(github).getByRole('button', { name: 'Save' })
    fireEvent.click(saveButton)
    within(github).getByText('Enter the token.')
    type(github, 'Token', 'ghp_abc')
    fireEvent.click(saveButton)
    await requested(app, `PUT ${GITHUB}`)
    assert.equal(saveButton.getAttribute('aria-busy'), 'true')
    await act(async () => save.release())
    await toasted('GitHub token saved')
    assert.deepEqual(save.bodies[0], { kind: 'token', token: 'ghp_abc' })
    // A GitHub App without a stored key asks for every field.
    fireEvent.click(within(github).getByRole('radio', { name: /GitHub App/ }))
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    within(github).getByText('Enter the App ID.')
    within(github).getByText('Enter the installation ID.')
    within(github).getByText('Paste the private key.')
  })

  it('keeps a stored token when left empty', async () => {
    const save = recorder(() => ({ status: 200, body: { kind: 'token' } }))
    openSettings({
      [GITHUB]: { kind: 'token', token: { set: true } },
      [`PUT ${GITHUB}`]: save.reply,
    })
    const github = await card('GitHub')
    const token = await within(github).findByLabelText('Token')
    assert.equal(
      token.getAttribute('placeholder'),
      'Leave empty to keep the stored token',
    )
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    await toasted('GitHub token saved')
    assert.deepEqual(save.bodies[0], { kind: 'token', token: { keep: true } })
  })

  it('uses a deploy key, then shows it to copy and makes a new one after a confirm', async () => {
    const save = recorder((_body, n) =>
      n === 3
        ? { status: 400, body: { error: 'Could not make a key' } }
        : { status: 200, body: { kind: 'ssh' } },
    )
    const app = openSettings({ [`PUT ${GITHUB}`]: save.reply })
    const github = await card('GitHub')
    await within(github).findByLabelText('App ID')
    fireEvent.click(
      within(github).getByRole('radio', { name: /SSH deploy key/ }),
    )
    within(github).getByText(/Mason makes a key pair/)
    app.node.set(GITHUB, {
      kind: 'ssh',
      privateKey: { set: true },
      publicKey: 'ssh-ed25519 AAAAC3Nza mason@bern',
    })
    fireEvent.click(
      within(github).getByRole('button', { name: 'Use a deploy key' }),
    )
    await toasted('Mason uses a deploy key now')
    assert.deepEqual(save.bodies[0], { kind: 'ssh' })
    await within(github).findByText('ssh-ed25519 AAAAC3Nza mason@bern')
    within(github).getByText(/· in use/)
    fireEvent.click(within(github).getByRole('button', { name: 'Save' }))
    await toasted('Deploy key saved')
    assert.deepEqual(save.bodies[1], {
      kind: 'ssh',
      privateKey: { keep: true },
    })
    fireEvent.click(
      within(github).getByRole('button', { name: 'Make a new deploy key' }),
    )
    const alert = await screen.findByRole('alertdialog')
    within(alert).getByText('Make a new deploy key?')
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('alertdialog') == null, 'closed')
    fireEvent.click(
      within(github).getByRole('button', { name: 'Make a new deploy key' }),
    )
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Make a new deploy key',
      }),
    )
    await within(github).findByText('Could not make a key')
    assert.deepEqual(save.bodies[2], { kind: 'ssh' })
  })

  it('shows Retry when GitHub could not be read', async () => {
    const app = openSettings({
      [GITHUB]: { status: 500, body: { error: 'Nope' } },
    })
    const github = await card('GitHub')
    const reason = await within(github).findByText(
      'The GitHub connection could not be read: Nope',
    )
    const retry = within(github).getByRole('button', { name: 'Retry' })
    retry.focus()
    const reads = (): number =>
      app.node.requests.filter((request) => request === `GET ${GITHUB}`).length
    const failed = reads()
    fireEvent.click(retry)
    await until(() => reads() > failed, 'read again')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    assert(reason.isConnected, 'the same reason is not drawn again')
    app.node.set(GITHUB, { status: 500, body: { error: 'Locked' } })
    fireEvent.click(retry)
    const next = await within(github).findByText(
      'The GitHub connection could not be read: Locked',
    )
    assert(!reason.isConnected, 'another reason is drawn anew')
    assert(swaps(next), 'to cross-fade while the height eases')
    assert.equal(within(github).getAllByRole('alert').length, 1, 'told once')
    assert(document.activeElement === retry, 'Retry stays, and keeps focus')
    app.node.set(GITHUB, {})
    fireEvent.click(retry)
    await within(github).findByLabelText('Token')
    assert.equal(nowText('ssh'), 'Now: an SSH deploy key.')
    assert.equal(nowText('token'), 'Now: a personal access token.')
  })
})

describe('Settings → Host', () => {
  it('an administrator saves the addresses, each checked first, with no grace field', async () => {
    const save = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'The host address is not https' } }
        : { status: 200, body: { origin: 'https://b.example.com' } },
    )
    openSettings({ [`PUT ${HOST}`]: save.reply })
    const host = await card('Host')
    const origin = await within(host).findByLabelText('Host address')
    assert.equal(
      (origin as HTMLInputElement).value,
      'https://builds.example.com',
    )
    assert.equal(within(host).queryByLabelText(/Offline grace/), null)
    assert.doesNotMatch(text(host), /grace|hours/i)
    type(host, 'Host address', 'http://nope')
    type(host, /Worker address/, 'ftp://x')
    fireEvent.click(within(host).getByRole('button', { name: 'Save' }))
    within(host).getByText('Enter an https address.')
    within(host).getByText('Enter an https address, or leave it empty.')
    type(host, 'Host address', 'https://b.example.com')
    type(host, /Worker address/, '')
    fireEvent.click(within(host).getByRole('button', { name: 'Save' }))
    await within(host).findByText('The host address is not https')
    type(host, /Worker address/, 'https://10.0.0.5:9310')
    fireEvent.click(within(host).getByRole('button', { name: 'Save' }))
    await toasted('Host saved')
    assert.deepEqual(save.bodies, [
      { origin: 'https://b.example.com' },
      {
        origin: 'https://b.example.com',
        workerOrigin: 'https://10.0.0.5:9310',
      },
    ])
  })

  it('a manager reads the host as a sentence, without a form', async () => {
    openSettings(
      {
        [HOST]: {
          origin: 'https://b.example.com',
          workerOrigin: 'https://w.example.com',
        },
      },
      'manager',
    )
    const host = await card('Host')
    await within(host).findByText(
      'Host address: https://b.example.com; workers reach it at https://w.example.com. Invitation links open there, so only an administrator changes it.',
    )
    within(host).getByText('Administrators change this')
    assert.equal(within(host).queryByRole('button', { name: 'Save' }), null)
    assert.equal(
      hostSentence({}),
      'Host address: not set. Invitation links open there, so only an administrator changes it.',
    )
  })

  it('shows Retry when the host could not be read', async () => {
    const app = openSettings({
      [HOST]: { status: 500, body: { error: 'Gone' } },
    })
    const host = await card('Host')
    await within(host).findByText(/The host could not be read: Gone/)
    app.node.set(HOST, {})
    fireEvent.click(within(host).getByRole('button', { name: 'Retry' }))
    const origin = await within(host).findByLabelText('Host address')
    assert.equal((origin as HTMLInputElement).value, '')
  })
})

/** A card's Edit and Cancel buttons: none on a card whose fields are always shown. */
const folds = (scope: HTMLElement): HTMLElement[] =>
  within(scope).queryAllByRole('button', { name: /^(Edit|Cancel)$/ })

describe('Settings → Cluster', () => {
  it('shows an administrator the grace and the certificates’ hours in their fields at once, and saves whole hours from 1 to 720', async () => {
    const save = held(200, { offlineGraceHours: 24 })
    const app = openSettings({ [`PUT ${CLUSTER}`]: save.reply })
    const cluster = await card('Cluster')
    const field = (await within(cluster).findByLabelText(
      /Offline grace hours/,
    )) as HTMLInputElement
    assert.equal(field.value, '72')
    const certificates = within(cluster).getByLabelText(
      /SSH certificate hours/,
    ) as HTMLInputElement
    assert.equal(certificates.value, '24')
    assert.deepEqual(folds(cluster), [])
    assert.equal(within(cluster).queryByText('Offline grace: 72 hours'), null)
    assert.equal(
      within(cluster).queryByText('Administrators change this'),
      null,
    )
    const button = within(cluster).getByRole('button', { name: 'Save' })
    for (const wrong of ['0', '721', '1.5', '', 'x']) {
      type(cluster, /Offline grace hours/, wrong)
      fireEvent.click(button)
      within(cluster).getByText('Enter whole hours from 1 to 720.')
    }
    assert.equal(save.bodies.length, 0)
    assert.ok(!app.node.requests.includes(`PUT ${CLUSTER}`))
    type(cluster, /Offline grace hours/, ' 24 ')
    button.focus()
    fireEvent.click(button)
    await requested(app, `PUT ${CLUSTER}`)
    assert.equal(button.getAttribute('aria-busy'), 'true')
    app.node.set(CLUSTER, { offlineGraceHours: 24 })
    await act(async () => save.release())
    await toasted('Cluster saved')
    assert.deepEqual(save.bodies, [{ offlineGraceHours: 24 }])
    // The same fields, with what is stored; the focus stays on Save.
    assert.equal(within(cluster).getByLabelText(/Offline grace hours/), field)
    assert.equal(field.value, '24')
    assert.equal(document.activeElement, button)
  })

  it('keeps a refusal in the form, and shows Retry after a failed read', async () => {
    openSettings({
      [`PUT ${CLUSTER}`]: {
        status: 403,
        body: { error: 'Only an administrator changes the cluster' },
      },
    })
    const cluster = await card('Cluster')
    await within(cluster).findByLabelText(/Offline grace hours/)
    type(cluster, /Offline grace hours/, '12')
    fireEvent.click(within(cluster).getByRole('button', { name: 'Save' }))
    const refusal = await within(cluster).findByText(
      'Only an administrator changes the cluster',
    )
    assert.ok(refusal.closest('.m-grow')!.hasAttribute('data-open'))
    assert.equal(
      (
        within(cluster).getByLabelText(
          /Offline grace hours/,
        ) as HTMLInputElement
      ).value,
      '12',
    )
    cleanup()
    const app = openSettings({
      [CLUSTER]: { status: 500, body: { error: 'Down' } },
    })
    const failed = await card('Cluster')
    await within(failed).findByText(/The cluster could not be read: Down/)
    assert.equal(within(failed).queryByRole('form'), null)
    app.node.set(CLUSTER, { offlineGraceHours: 1 })
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    assert.equal(
      (
        (await within(failed).findByLabelText(
          /Offline grace hours/,
        )) as HTMLInputElement
      ).value,
      '1',
    )
  })

  it('keeps what is typed while a save runs', async () => {
    const save = held(200, { offlineGraceHours: 24, sshCertHours: 30 })
    const app = openSettings({ [`PUT ${CLUSTER}`]: save.reply })
    const cluster = await card('Cluster')
    await within(cluster).findByLabelText(/Offline grace hours/)
    type(cluster, /Offline grace hours/, '24')
    type(cluster, /SSH certificate hours/, '30')
    const button = within(cluster).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await requested(app, `PUT ${CLUSTER}`)
    type(cluster, /SSH certificate hours/, '44')
    await act(async () => save.release())
    await toasted('Cluster saved')
    const value = (label: RegExp): string =>
      (within(cluster).getByLabelText(label) as HTMLInputElement).value
    assert.equal(value(/SSH certificate hours/), '44')
    assert.equal(value(/Offline grace hours/), '24')
  })

  it('sends certificate hours set back to 24 after a save, also when the read after it fails', async () => {
    const save = recorder((body) => ({ status: 200, body }))
    const app = openSettings({
      [CLUSTER]: { offlineGraceHours: 72 },
      [`PUT ${CLUSTER}`]: save.reply,
    })
    const cluster = await card('Cluster')
    await within(cluster).findByLabelText(/SSH certificate hours/)
    app.node.set(CLUSTER, () => ({ status: 500, body: { error: 'down' } }))
    for (const hours of ['48', '24']) {
      type(cluster, /SSH certificate hours/, hours)
      fireEvent.click(within(cluster).getByRole('button', { name: 'Save' }))
      await until(
        () =>
          save.bodies.some(
            (body) =>
              (body as { sshCertHours?: number }).sshCertHours ===
              Number(hours),
          ),
        `${hours} sent`,
      )
      await within(cluster).findByRole('button', { name: 'Save' })
    }
    assert.deepEqual(save.bodies, [
      { offlineGraceHours: 72, sshCertHours: 48 },
      { offlineGraceHours: 72, sshCertHours: 24 },
    ])
  })

  it('a manager reads the grace and the certificates’ hours, with no form', async () => {
    openSettings({ [CLUSTER]: { offlineGraceHours: 48 } }, 'manager')
    const cluster = await card('Cluster')
    await within(cluster).findByText('Offline grace: 48 hours')
    within(cluster).getByText('SSH certificates last 24 hours')
    within(cluster).getByText('Administrators change this')
    assert.deepEqual(folds(cluster), [])
    assert.equal(within(cluster).queryByRole('form'), null)
  })

  it('sets how long SSH certificates last, from 24 hours to 720', async () => {
    const save = held(200, { offlineGraceHours: 72, sshCertHours: 48 })
    const app = openSettings({ [`PUT ${CLUSTER}`]: save.reply })
    const cluster = await card('Cluster')
    await within(cluster).findByLabelText(/SSH certificate hours/)
    for (const wrong of ['23', '721', '30.5', '']) {
      type(cluster, /SSH certificate hours/, wrong)
      fireEvent.click(within(cluster).getByRole('button', { name: 'Save' }))
      within(cluster).getByText('Enter whole hours from 24 to 720.')
    }
    assert.equal(save.bodies.length, 0)
    type(cluster, /SSH certificate hours/, '48')
    fireEvent.click(within(cluster).getByRole('button', { name: 'Save' }))
    await requested(app, `PUT ${CLUSTER}`)
    app.node.set(CLUSTER, { offlineGraceHours: 72, sshCertHours: 48 })
    await act(async () => save.release())
    await toasted('Cluster saved')
    assert.deepEqual(save.bodies, [{ offlineGraceHours: 72, sshCertHours: 48 }])
  })

  it('sends stored certificate hours back with the grace', async () => {
    const save = held(200, { offlineGraceHours: 5, sshCertHours: 96 })
    const app = openSettings({
      [CLUSTER]: { offlineGraceHours: 72, sshCertHours: 96 },
      [`PUT ${CLUSTER}`]: save.reply,
    })
    const cluster = await card('Cluster')
    const certificates = (await within(cluster).findByLabelText(
      /SSH certificate hours/,
    )) as HTMLInputElement
    assert.equal(certificates.value, '96')
    type(cluster, /Offline grace hours/, '5')
    fireEvent.click(within(cluster).getByRole('button', { name: 'Save' }))
    await requested(app, `PUT ${CLUSTER}`)
    await act(async () => save.release())
    assert.deepEqual(save.bodies, [{ offlineGraceHours: 5, sshCertHours: 96 }])
  })

  it('says the grace and checks typed hours', () => {
    assert.equal(
      graceSentence({ offlineGraceHours: 72 }),
      'Offline grace: 72 hours',
    )
    assert.equal(
      graceSentence({ offlineGraceHours: 1 }),
      'Offline grace: 1 hour',
    )
    assert.equal(
      certSentence({ offlineGraceHours: 72 }),
      'SSH certificates last 24 hours',
    )
    assert.equal(certHours('24'), 24)
    assert.equal(certHours(' 720 '), 720)
    assert.equal(certHours('23'), undefined)
    assert.equal(certHours('x'), undefined)
    assert.equal(graceHours(' 720 '), 720)
    assert.equal(graceHours('1'), 1)
    assert.equal(graceHours('0'), undefined)
    assert.equal(graceHours('721'), undefined)
    assert.equal(graceHours('1.5'), undefined)
    assert.equal(graceHours('-3'), undefined)
  })
})

describe('Settings → Cloud budget', () => {
  it('saves the monthly budget, checked first, busy while it saves', async () => {
    const save = held(200, { monthlyBudget: 300 })
    const app = openSettings({
      'PUT /api/v2/settings/cloud/budget': save.reply,
    })
    const budget = await card('Cloud budget')
    const field = await within(budget).findByLabelText(
      'Monthly budget (dollars)',
    )
    assert.equal((field as HTMLInputElement).value, '200')
    const cloud = within(budget).getByRole('link', { name: 'Cloud' })
    assert.equal(cloud.getAttribute('href'), '/cloud')
    assert.equal(
      text(cloud.parentElement),
      'Pools and cloud accounts are edited on the Cloud page; Device Farm’s phones count too.',
    )
    type(budget, 'Monthly budget (dollars)', '-1')
    fireEvent.click(within(budget).getByRole('button', { name: 'Save' }))
    within(budget).getByText('Enter dollars, 0 or more.')
    type(budget, 'Monthly budget (dollars)', '300')
    const button = within(budget).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await requested(app, 'PUT /api/v2/settings/cloud/budget')
    assert.equal(button.getAttribute('aria-busy'), 'true')
    await act(async () => save.release())
    await toasted('Monthly budget is $300')
    assert.deepEqual(save.bodies[0], { monthlyBudget: 300 })
  })

  it('defaults to 200, keeps a refusal in the card, and shows Retry after a failed read', async () => {
    openSettings({
      [CLOUD]: {},
      'PUT /api/v2/settings/cloud/budget': {
        status: 400,
        body: { error: 'monthlyBudget is a number of dollars' },
      },
    })
    const budget = await card('Cloud budget')
    const field = await within(budget).findByLabelText(
      'Monthly budget (dollars)',
    )
    assert.equal((field as HTMLInputElement).value, '200')
    fireEvent.click(within(budget).getByRole('button', { name: 'Save' }))
    await within(budget).findByText('monthlyBudget is a number of dollars')
    cleanup()
    const app = openSettings({
      [CLOUD]: { status: 500, body: { error: 'X' } },
    })
    const failed = await card('Cloud budget')
    await within(failed).findByText(/The cloud budget could not be read: X/)
    app.node.set(CLOUD, { monthlyBudget: 50 })
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    const again = await within(failed).findByLabelText(
      'Monthly budget (dollars)',
    )
    assert.equal((again as HTMLInputElement).value, '50')
  })

  it('says Device Farm’s share while an account serves it, and nothing when it is off', async () => {
    const app = openSettings({
      [CLOUD]: { monthlyBudget: 200, deviceFarm: { account: 'df' } },
    })
    const budget = await card('Cloud budget')
    await within(budget).findByText(
      'This month: $14.50 of $200.00, Device Farm $2.04 (12 minutes in 2 sessions, 1 running).',
    )
    await requested(app, `GET ${BUDGET}`)
    cleanup()
    const off = openSettings({
      [CLOUD]: { monthlyBudget: 200, deviceFarm: { account: null } },
    })
    const quiet = await card('Cloud budget')
    await within(quiet).findByLabelText('Monthly budget (dollars)')
    assert.doesNotMatch(text(quiet), /Device Farm \$/)
    assert.ok(!off.node.requests.includes(`GET ${BUDGET}`))
  })

  it('reads Device Farm’s line again after a budget save, and drops it when the Device Farm card turns it off', async () => {
    // The replies change what the reads answer next.
    const opened: { app?: ReturnType<typeof openSettings> } = {}
    const json = (body: unknown): Response =>
      new Response(JSON.stringify(body), { status: 200 })
    opened.app = openSettings({
      [CLOUD]: { monthlyBudget: 200, deviceFarm: { account: 'df' } },
      'PUT /api/v2/settings/cloud/budget': (): Response => {
        opened.app!.node.set(CLOUD, {
          monthlyBudget: 300,
          deviceFarm: { account: 'df' },
        })
        opened.app!.node.set(BUDGET, { ...budgetFixture(), monthly: 300 })
        return json({ monthlyBudget: 300 })
      },
      [`PUT ${DEVICE_FARM}`]: (): Response => {
        opened.app!.node.set(CLOUD, {
          monthlyBudget: 300,
          deviceFarm: { account: null },
        })
        return json(deviceFarmFixture())
      },
    })
    const budget = await card('Cloud budget')
    await within(budget).findByText(/^This month: \$14\.50 of \$200\.00,/)
    type(budget, 'Monthly budget (dollars)', '300')
    fireEvent.click(within(budget).getByRole('button', { name: 'Save' }))
    await within(budget).findByText(/^This month: \$14\.50 of \$300\.00,/)
    const farm = await card('Device Farm')
    const form = await within(farm).findByRole('form', {
      name: 'Device Farm account',
    })
    fireEvent.change(within(form).getByLabelText('Account'), {
      target: { value: '' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await until(
      () => !/Device Farm \$/.test(text(budget)),
      'the line gone once Device Farm is off',
    )
  })

  it('words Device Farm’s share', () => {
    assert.equal(deviceFarmLine({ monthly: 200 }), undefined)
    assert.equal(
      deviceFarmLine({
        monthly: 200,
        deviceFarm: {
          dollars: 0.17,
          minutes: 1,
          sessions: 1,
          running: 0,
          byAccount: {},
        },
      }),
      'This month: $0.17 of $200.00, Device Farm $0.17 (1 minute in 1 session).',
    )
  })
})
