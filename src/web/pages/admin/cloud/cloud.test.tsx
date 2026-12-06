import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type { CloudAccountView } from '../../../../shared/api/cloud.js'
import {
  awsAccount,
  crumbs,
  doAccount,
  heading,
  held,
  nomacAccount,
  NOW,
  openAdmin,
  recorder,
  requested,
  sessionWithout,
  text,
} from '../../../test/admin.js'
import { until } from '../../../test/render.js'
import { checkStatus, checkWords, credit, KEY_HELP, lastFour } from './Cloud.js'

afterEach(() => cleanup())

const ACCOUNTS = '/api/v2/cloud/accounts'

const failing = (
  id: string,
  state: 'refused' | 'timeout' | 'unavailable' | 'error',
  message: string,
): CloudAccountView =>
  doAccount({
    id,
    name: `Account ${id}`,
    adminKeyed: false,
    check: { state, checkedAt: NOW - 3 * 3_600_000, message },
  })

const card = (name: string): HTMLElement => screen.getByRole('region', { name })

describe('Cloud', () => {
  it('shows each account’s provider, id, keying and stored check, without asking the providers again', async () => {
    const app = openAdmin('/cloud', {
      [ACCOUNTS]: [
        doAccount(),
        nomacAccount(),
        doAccount({ id: 'do-new', name: 'Fresh', check: undefined }),
        failing('do-staging', 'refused', 'Unable to authenticate you.'),
        failing('do-slow', 'timeout', 'No answer in 10 s'),
        failing('do-down', 'unavailable', 'DigitalOcean answered 503'),
        failing('do-odd', 'error', 'Unexpected answer'),
      ],
    })
    await heading('Cloud')
    assert.equal(crumbs().at(-1), 'Cloud')
    screen.getByText(
      'The provider accounts cloud pools, hosts and Device Farm phones run in.',
    )
    const main = await screen.findByRole('region', { name: 'DigitalOcean' })
    assert.match(text(main), /DigitalOcean · do-main/)
    within(main).getByText(
      'Its key was entered by an administrator, so a host may be made in it.',
    )
    within(main).getByText('OK')
    const facts = [...main.querySelectorAll('dt, dd')].map(text)
    assert.deepEqual(facts, [
      'Account',
      'ops@example.test',
      'Droplet limit',
      '10',
      'Status',
      'active',
    ])
    within(main).getByText(/Checked/)
    assert.match(text(within(main).getByText(/Checked/)), /Checked 5m ago/)
    const nomac = card('NoMac')
    assert.deepEqual([...nomac.querySelectorAll('dt, dd')].map(text), [
      'Credit',
      '$42.50 (12.3 hours)',
      'Macs at a time',
      '1',
      'Spending',
      'Paused for the account',
    ])
    // NoMac accounts carry no keying notice.
    assert.equal(within(nomac).queryByText(/administrator/), null)
    const fresh = card('Fresh')
    within(fresh).getByText('Not checked yet.')
    within(fresh).getByText('Not checked yet', { selector: '.m-status' })
    const refused = card('Account do-staging')
    within(refused).getByText(
      'No administrator entered this key, so no host is made in it until one replaces it.',
    )
    within(refused).getByText('Key refused', { selector: '.m-banner__title' })
    within(refused).getByText('Unable to authenticate you.')
    assert.match(text(refused), /Checked 3h ago/)
    within(card('Account do-slow')).getByText('No answer', {
      selector: '.m-banner__title',
    })
    within(card('Account do-slow')).getByText('No answer in 10 s')
    within(card('Account do-down')).getByText('Unavailable', {
      selector: '.m-banner__title',
    })
    within(card('Account do-odd')).getByText('Check failed', {
      selector: '.m-banner__title',
    })
    within(card('Account do-odd')).getByText('Unexpected answer')
    // A manager has every action.
    within(main).getByRole('button', { name: 'Check DigitalOcean' })
    within(main).getByRole('button', {
      name: 'Replace the key of DigitalOcean',
    })
    within(main).getByRole('button', { name: 'Remove DigitalOcean' })
    screen.getByRole('button', { name: 'Add account' })
    assert.ok(app.node.requests.every((request) => !request.includes('/check')))
  })

  it('names states and credit in words', () => {
    assert.equal(checkStatus(undefined), 'unchecked')
    assert.equal(checkStatus(doAccount().check), 'ok')
    assert.equal(checkStatus(failing('x', 'timeout', '').check), 'noanswer')
    assert.equal(checkWords(undefined), 'not checked')
    assert.equal(checkWords(doAccount().check), 'OK')
    assert.equal(checkWords(failing('x', 'error', '').check), 'Check failed')
    assert.equal(credit(3, 1800), '$3.00 (0.5 hours)')
  })

  it('says when there are no accounts', async () => {
    openAdmin('/cloud', { [ACCOUNTS]: [] })
    await screen.findByRole('heading', { name: 'No cloud accounts yet.' })
    screen.getByText(
      'Add a DigitalOcean or NoMac account to make pools and a host in, or an AWS account for Device Farm.',
    )
  })

  it('shows a skeleton while loading, and a failed read with Retry', async () => {
    const slow = held(200, [doAccount()])
    const app = openAdmin('/cloud', { [ACCOUNTS]: slow.reply })
    await heading('Cloud')
    screen.getByLabelText('Loading the cloud accounts')
    slow.release()
    await screen.findByRole('region', { name: 'DigitalOcean' })
    cleanup()
    const failed = openAdmin('/cloud', {
      [ACCOUNTS]: { status: 500, body: { error: 'Database locked' } },
    })
    await screen.findByText('The cloud accounts could not be read')
    screen.getByText('Database locked')
    failed.node.set(ACCOUNTS, [doAccount()])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('region', { name: 'DigitalOcean' })
    assert.ok(app.node.requests.includes(`GET ${ACCOUNTS}`))
  })

  it('hides the key and remove actions without settings.change, keeping Check', async () => {
    openAdmin(
      '/cloud',
      { [ACCOUNTS]: [doAccount()] },
      'manager',
      sessionWithout('manager', ['settings.change']),
    )
    const main = await screen.findByRole('region', { name: 'DigitalOcean' })
    within(main).getByRole('button', { name: 'Check DigitalOcean' })
    assert.equal(within(main).queryByRole('button', { name: /Replace/ }), null)
    assert.equal(within(main).queryByRole('button', { name: /Remove/ }), null)
    assert.equal(screen.queryByRole('button', { name: 'Add account' }), null)
    cleanup()
    // Without settings.read there are no actions at all (and no page).
    openAdmin('/cloud', { [ACCOUNTS]: [doAccount()] }, 'developer')
    await screen.findByText(/Cloud is for/)
  })

  it('checks an account again and shows what the provider said; a failure stays in the card', async () => {
    const answer = held(200, failing('do-main', 'refused', 'Token revoked'))
    const app = openAdmin('/cloud', {
      [ACCOUNTS]: [doAccount()],
      'POST /api/v2/cloud/accounts/do-main/check': answer.reply,
    })
    const main = await screen.findByRole('region', { name: 'DigitalOcean' })
    const button = within(main).getByRole('button', {
      name: 'Check DigitalOcean',
    })
    fireEvent.click(button)
    await requested(app, 'POST /api/v2/cloud/accounts/do-main/check')
    assert.equal(button.getAttribute('aria-busy'), 'true')
    answer.release()
    const updated = await screen.findByRole('region', {
      name: 'Account do-main',
    })
    within(updated).getByText('Token revoked')
    await screen.findByText('Account do-main checked: Key refused')
    app.node.set('POST /api/v2/cloud/accounts/do-main/check', {
      status: 404,
      body: { error: 'No such cloud account' },
    })
    fireEvent.click(
      within(updated).getByRole('button', { name: 'Check Account do-main' }),
    )
    await within(updated).findByText('No such cloud account')
  })

  it('replaces a key in a form sheet: required, a refusal kept in the sheet, then the card updated', async () => {
    const put = recorder((_body, n) =>
      n === 1
        ? {
            status: 403,
            body: { error: 'Changing the host’s account needs hosts.change' },
          }
        : {
            status: 200,
            body: doAccount({
              id: 'do-staging',
              name: 'Staging',
              adminKeyed: true,
            }),
          },
    )
    openAdmin('/cloud', {
      [ACCOUNTS]: [
        doAccount({ id: 'do-staging', name: 'Staging', adminKeyed: false }),
      ],
      'PUT /api/v2/cloud/accounts/do-staging/key': put.reply,
    })
    const staging = await screen.findByRole('region', { name: 'Staging' })
    within(staging).getByText(/No administrator entered this key/)
    fireEvent.click(
      within(staging).getByRole('button', {
        name: 'Replace the key of Staging',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Replace the key of Staging',
    })
    within(sheet).getByText(/never shown again/)
    assert.equal(within(sheet).queryByLabelText('New access key ID'), null)
    const field = within(sheet).getByLabelText(
      'New API key',
    ) as HTMLInputElement
    assert.equal(field.type, 'password')
    assert.equal(field.getAttribute('autocomplete'), 'off')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Replace key' }))
    await within(sheet).findByText('Enter the new API key.')
    assert.equal(put.bodies.length, 0)
    fireEvent.change(field, { target: { value: ' dop_v1_new ' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Replace key' }))
    await within(sheet).findByText(
      'Changing the host’s account needs hosts.change',
    )
    assert.deepEqual(put.bodies, [{ key: 'dop_v1_new' }])
    assert.equal(field.value, ' dop_v1_new ')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Replace key' }))
    await screen.findByText('The key of Staging is replaced')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closes')
    within(card('Staging')).getByText(
      'Its key was entered by an administrator, so a host may be made in it.',
    )
  })

  it('removes an account after a tier-2 confirm; Keep it backs out; a refusal shows in its card', async () => {
    const answer = held(200, null)
    const app = openAdmin('/cloud', {
      [ACCOUNTS]: [doAccount(), nomacAccount()],
      'DELETE /api/v2/cloud/accounts/do-main': answer.reply,
      'DELETE /api/v2/cloud/accounts/nomac-1': {
        status: 400,
        body: { error: 'The pool mac-pool uses this account' },
      },
    })
    const main = await screen.findByRole('region', { name: 'DigitalOcean' })
    fireEvent.click(
      within(main).getByRole('button', { name: 'Remove DigitalOcean' }),
    )
    let alert = await screen.findByRole('alertdialog', {
      name: 'Remove DigitalOcean?',
    })
    within(alert).getByText(/Mason forgets its key/)
    fireEvent.click(within(alert).getByRole('button', { name: 'Keep it' }))
    await until(() => screen.queryByRole('alertdialog') == null)
    assert.ok(
      !app.node.requests.includes('DELETE /api/v2/cloud/accounts/do-main'),
    )
    fireEvent.click(
      within(main).getByRole('button', { name: 'Remove DigitalOcean' }),
    )
    alert = await screen.findByRole('alertdialog', {
      name: 'Remove DigitalOcean?',
    })
    const confirm = within(alert).getByRole('button', { name: 'Remove' })
    assert.ok(confirm.className.includes('m-btn--danger-filled'))
    fireEvent.click(confirm)
    await requested(app, 'DELETE /api/v2/cloud/accounts/do-main')
    assert.equal(confirm.getAttribute('aria-busy'), 'true')
    answer.release()
    await screen.findByText('DigitalOcean removed')
    await until(
      () => screen.queryByRole('region', { name: 'DigitalOcean' }) == null,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove NoMac' }))
    alert = await screen.findByRole('alertdialog', { name: 'Remove NoMac?' })
    fireEvent.click(within(alert).getByRole('button', { name: 'Remove' }))
    await within(card('NoMac')).findByText(
      'The pool mac-pool uses this account',
    )
    // Asking again clears the old refusal.
    fireEvent.click(screen.getByRole('button', { name: 'Remove NoMac' }))
    await screen.findByRole('alertdialog', { name: 'Remove NoMac?' })
    assert.equal(
      within(card('NoMac')).queryByText('The pool mac-pool uses this account'),
      null,
    )
  })

  it('adds an account in a form sheet: provider, name and key, checked first; a refusal stays', async () => {
    const post = recorder((_body, n) =>
      n === 1
        ? { status: 400, body: { error: 'NoMac refused the key' } }
        : {
            status: 201,
            body: nomacAccount({
              id: 'mac-2',
              name: 'Mac farm',
              check: undefined,
            }),
          },
    )
    openAdmin('/cloud', {
      [ACCOUNTS]: [],
      'POST /api/v2/cloud/accounts': post.reply,
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a cloud account',
    })
    within(sheet).getByText(/personal access token/)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await within(sheet).findByText('Enter a name.')
    within(sheet).getByText('Enter the API key.')
    const provider = within(sheet).getByLabelText(
      'Provider',
    ) as HTMLSelectElement
    assert.deepEqual(
      [...provider.options].map((option) => option.text),
      ['DigitalOcean', 'NoMac', 'Amazon Web Services'],
    )
    const name = within(sheet).getByLabelText('Name') as HTMLInputElement
    assert.equal(name.placeholder, 'DigitalOcean')
    fireEvent.change(provider, { target: { value: 'nomac' } })
    assert.equal(name.placeholder, 'NoMac')
    within(sheet).getByText(/nmk_…/)
    fireEvent.change(name, { target: { value: ' Mac farm ' } })
    const key = within(sheet).getByLabelText('API key') as HTMLInputElement
    assert.equal(key.type, 'password')
    fireEvent.change(key, { target: { value: 'nmk_secret' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await within(sheet).findByText('NoMac refused the key')
    assert.deepEqual(post.bodies, [
      { provider: 'nomac', name: 'Mac farm', key: 'nmk_secret' },
    ])
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await screen.findByText('Mac farm added')
    const added = await screen.findByRole('region', { name: 'Mac farm' })
    within(added).getByText('Not checked yet.')
    assert.equal(screen.queryByText('No cloud accounts yet.'), null)
  })

  it('asks before closing an add sheet with changes', async () => {
    openAdmin('/cloud', { [ACCOUNTS]: [] })
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a cloud account',
    })
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'Half typed' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const discard = await screen.findByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))
    await until(() => screen.queryByRole('dialog') == null)
    // Opened again, it starts empty.
    fireEvent.click(screen.getByRole('button', { name: 'Add account' }))
    const again = await screen.findByRole('dialog', {
      name: 'Add a cloud account',
    })
    assert.equal(
      (within(again).getByLabelText('Name') as HTMLInputElement).value,
      '',
    )
  })

  it('shows an AWS account’s key id’s last four, region, project and its check, never a secret', async () => {
    const arn =
      'arn:aws:devicefarm:us-west-2:111122223333:project:00000000-0000-4000-8000-000000000001'
    openAdmin('/cloud', {
      [ACCOUNTS]: [
        awsAccount(),
        awsAccount({
          id: 'df2',
          name: 'Farm two',
          accessKeyId: 'AKIAIOSFODNN7EXAMPL2',
          region: undefined,
          deviceFarmProject: arn,
          check: {
            state: 'ok',
            checkedAt: NOW - 60_000,
            aws: { unmeteredDevices: {}, project: { name: 'farm', arn } },
          },
        }),
        awsAccount({
          id: 'df3',
          name: 'Farm three',
          deviceFarmProject: undefined,
          check: {
            state: 'refused',
            checkedAt: NOW - 60_000,
            message: 'Device Farm refused the key',
          },
        }),
      ],
    })
    const farm = await screen.findByRole('region', { name: 'Device Farm' })
    assert.match(text(farm), /Amazon Web Services · df/)
    assert.deepEqual([...farm.querySelectorAll('dt, dd')].map(text), [
      'Access key',
      '…MPLE',
      'Region',
      'us-west-2',
      'Device Farm project',
      'mason',
      'Trial minutes',
      '600 of 1000 left',
      'Unmetered devices',
      '0 android, 1 ios',
      'Project',
      'mason (made on first use)',
    ])
    // AWS accounts make no host, so they carry no keying notice.
    assert.equal(within(farm).queryByText(/administrator/), null)
    within(farm).getByRole('button', { name: 'Check Device Farm' })
    assert.deepEqual(
      [...card('Farm two').querySelectorAll('dt, dd')].map(text),
      [
        'Access key',
        '…MPL2',
        'Region',
        'us-west-2',
        'Device Farm project',
        arn,
        'Unmetered devices',
        'none',
        'Project',
        'farm',
      ],
    )
    const three = card('Farm three')
    within(three).getByText('mason', { selector: 'dd' })
    within(three).getByText('Key refused', { selector: '.m-banner__title' })
    within(three).getByText('Device Farm refused the key')
    // The full key id and the secret are never on the page.
    assert(!document.body.textContent!.includes('AKIAIOSFODNN7EXAMPLE'))
    assert.equal(lastFour('AKIAIOSFODNN7EXAMPLE'), '…MPLE')
    assert.match(KEY_HELP.aws, /devicefarm:GetAccountSettings/)
  })

  it('adds an AWS account: its fields only for AWS, sent with the secret; Replace key asks for the secret access key and takes a new key id', async () => {
    const post = recorder((body) => ({
      status: 201,
      body: awsAccount({
        id: (body as { name: string }).name.toLowerCase().replace(/ /g, '-'),
        name: (body as { name: string }).name,
        check: undefined,
      }),
    }))
    const put = recorder((body) => ({
      status: 200,
      body: awsAccount({
        id: 'farm',
        name: 'Farm',
        accessKeyId:
          (body as { accessKeyId?: string }).accessKeyId ??
          'AKIAIOSFODNN7EXAMPLE',
        check: undefined,
      }),
    }))
    openAdmin('/cloud', {
      [ACCOUNTS]: [],
      'POST /api/v2/cloud/accounts': post.reply,
      'PUT /api/v2/cloud/accounts/farm/key': put.reply,
    })
    const open = async (): Promise<HTMLElement> => {
      fireEvent.click(
        await screen.findByRole('button', { name: 'Add account' }),
      )
      return await screen.findByRole('dialog', { name: 'Add a cloud account' })
    }
    let sheet = await open()
    assert.equal(within(sheet).queryByLabelText('Access key ID'), null)
    assert.equal(within(sheet).queryByLabelText('Region'), null)
    fireEvent.change(within(sheet).getByLabelText('Provider'), {
      target: { value: 'aws' },
    })
    within(sheet).getByText(/devicefarm:\*/)
    const name = within(sheet).getByLabelText('Name') as HTMLInputElement
    assert.equal(name.placeholder, 'Amazon Web Services')
    const id = within(sheet).getByLabelText('Access key ID') as HTMLInputElement
    const secret = within(sheet).getByLabelText(
      'Secret access key',
    ) as HTMLInputElement
    assert.equal(secret.type, 'password')
    const region = within(sheet).getByLabelText('Region') as HTMLInputElement
    assert.equal(region.placeholder, 'us-west-2')
    const project = within(sheet).getByLabelText(
      'Device Farm project',
    ) as HTMLInputElement
    assert.equal(project.placeholder, 'mason')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await within(sheet).findByText('Enter the access key ID.')
    within(sheet).getByText('Enter the secret access key.')
    assert.deepEqual(post.bodies, [])
    fireEvent.change(name, { target: { value: 'Farm' } })
    fireEvent.change(id, { target: { value: ' AKIAIOSFODNN7EXAMPLE ' } })
    fireEvent.change(secret, { target: { value: 'the-secret' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await screen.findByText('Farm added')
    // Blank region and project are the master's defaults.
    assert.deepEqual(post.bodies, [
      {
        provider: 'aws',
        name: 'Farm',
        key: 'the-secret',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      },
    ])
    const added = await screen.findByRole('region', { name: 'Farm' })
    assert.equal(
      within(added).getByText('Device Farm project').nextSibling!.textContent,
      'mason',
    )
    sheet = await open()
    fireEvent.change(within(sheet).getByLabelText('Provider'), {
      target: { value: 'aws' },
    })
    for (const [label, value] of [
      ['Name', 'Farm 2'],
      ['Access key ID', 'AKIAIOSFODNN7EXAMPLE'],
      ['Secret access key', 'another'],
      ['Region', 'eu-central-1'],
      ['Device Farm project', 'mason-e2e'],
    ] as const)
      fireEvent.change(within(sheet).getByLabelText(label), {
        target: { value },
      })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await screen.findByText('Farm 2 added')
    assert.deepEqual(post.bodies[1], {
      provider: 'aws',
      name: 'Farm 2',
      key: 'another',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      region: 'eu-central-1',
      deviceFarmProject: 'mason-e2e',
    })
    // Back to DigitalOcean, the AWS fields go and are not sent.
    sheet = await open()
    fireEvent.change(within(sheet).getByLabelText('Provider'), {
      target: { value: 'aws' },
    })
    fireEvent.change(within(sheet).getByLabelText('Access key ID'), {
      target: { value: 'AKIAIOSFODNN7EXAMPLE' },
    })
    fireEvent.change(within(sheet).getByLabelText('Provider'), {
      target: { value: 'digitalocean' },
    })
    assert.equal(within(sheet).queryByLabelText('Access key ID'), null)
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'Ocean' },
    })
    fireEvent.change(within(sheet).getByLabelText('API key'), {
      target: { value: 'dop_v1_x' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add account' }))
    await until(() => post.bodies.length === 3)
    assert.deepEqual(post.bodies[2], {
      provider: 'digitalocean',
      name: 'Ocean',
      key: 'dop_v1_x',
    })
    await until(() => screen.queryByRole('dialog') == null)
    // Replacing an AWS account's key asks for its secret access key.
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Replace the key of Farm' })[0]!,
    )
    const replace = await screen.findByRole('dialog', {
      name: 'Replace the key of Farm',
    })
    within(replace).getByText(/Leave it empty to keep the one ending …MPLE/)
    // AWS gives a new key id with each new secret: both are sent.
    fireEvent.change(within(replace).getByLabelText('New access key ID'), {
      target: { value: ' AKIAI44QH8DHBEXAMPLE ' },
    })
    fireEvent.change(within(replace).getByLabelText('New secret access key'), {
      target: { value: 'the-new-secret' },
    })
    fireEvent.click(
      within(replace).getByRole('button', { name: 'Replace key' }),
    )
    await screen.findByText('The key of Farm is replaced')
    assert.deepEqual(put.bodies, [
      { key: 'the-new-secret', accessKeyId: 'AKIAI44QH8DHBEXAMPLE' },
    ])
    // No secret is ever rendered.
    assert(!document.body.textContent!.includes('the-secret'))
    assert(!document.body.textContent!.includes('the-new-secret'))
  })
})
