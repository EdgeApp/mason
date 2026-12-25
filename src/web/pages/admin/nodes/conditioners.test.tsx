import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import {
  asConditionerView,
  conditionerInterfaces,
} from '../../../../shared/api/conditioners.js'
import { until } from '../../../test/render.js'
import { text } from '../../../test/projects.js'
import {
  conditionerView,
  held,
  isBusy,
  NOW,
  openNodes,
  openNodesWithout,
  PATHS,
} from '../../../test/nodes.js'
import {
  conditionerAt,
  conditionerStatus,
  CONDITIONER_STALE_MS,
  interfaceLine,
} from './conditioners.js'

afterEach(() => cleanup())

/** A conditioner's card by its name. */
const card = (name: string): HTMLElement =>
  screen.getByRole('article', { name })

/** The value beside a term in a card. */
const fact = (within_: HTMLElement, term: string): string =>
  text(within(within_).getByText(term, { selector: 'dt' }).nextElementSibling)

describe('UDM conditioners', () => {
  it('shows each conditioner’s address, version, slots, last read and test networks', async () => {
    openNodes({
      [PATHS.conditioners]: [
        conditionerView(),
        conditionerView({
          id: 2,
          name: 'UDM 10.10.1.17',
          host: '10.10.1.17',
          version: null,
          interfaces: [
            { name: 'br5', present: true, hooked: false },
            { name: 'br7', ssid: '', present: false, hooked: false },
            'not an interface',
          ],
          activeCount: null,
          maxSlots: null,
          lastSeen: null,
        }),
      ],
    })
    const section = await screen.findByRole('region', {
      name: 'UDM conditioners',
    })
    const lab = within(section).getByRole('article', { name: 'UDM lab' })
    within(lab).getByText('UDM conditioner · 10.10.7.1:10443')
    within(lab).getByText('OK', { selector: '.m-status' })
    assert.equal(fact(lab, 'Version'), '2.0.0')
    assert.equal(fact(lab, 'Shaping'), '1 of 64 slots in use')
    assert.equal(fact(lab, 'Last seen'), 'now')
    within(lab).getByRole('heading', { name: 'Test networks' })
    within(lab).getByText('br5 (test1): hooked')
    within(lab).getByText('br6 (test2): hooked')
    assert.equal(within(lab).getAllByRole('img', { name: 'Hooked' }).length, 2)
    within(lab).getByRole('button', { name: 'Edit UDM lab' })
    const fresh = card('UDM 10.10.1.17')
    assert.equal(fact(fresh, 'Version'), 'Not reported yet')
    assert.equal(within(fresh).queryByText('Shaping'), null)
    assert.equal(fact(fresh, 'Last seen'), 'Never')
    within(fresh).getByText('Offline', { selector: '.m-status' })
    within(fresh).getByText('br5: present, not hooked')
    within(fresh).getByText('br7: missing on the gateway')
    assert.equal(
      within(fresh).getAllByRole('img', { name: 'Not hooked' }).length,
      2,
    )
    // The section sits in the main column, after the nodes.
    const main = document.querySelector('.m-split > .m-stack')!
    assert.ok(main.contains(section))
  })

  it('shows a stale last read and the error of one that does not answer', async () => {
    openNodes({
      [PATHS.conditioners]: [
        conditionerView({ lastSeen: NOW - 2 * 3_600_000 }),
        conditionerView({
          id: 2,
          name: 'gone',
          interfaces: [],
          lastSeen: NOW - 5 * 60_000,
          lastError: 'connect ECONNREFUSED 10.10.7.1:10443',
        }),
      ],
    })
    await screen.findByRole('article', { name: 'UDM lab' })
    const stale = card('UDM lab')
    within(stale).getByText('Offline', { selector: '.m-status' })
    assert.equal(
      fact(stale, 'Last seen'),
      '2h ago · stale: the master reads it every minute',
    )
    const gone = card('gone')
    within(gone).getByText('No answer', { selector: '.m-status' })
    within(gone).getByText(
      'Unreachable — connect ECONNREFUSED 10.10.7.1:10443. If the gateway was updated or reinstalled, rerun the install command on it.',
    )
    assert.equal(within(gone).queryByText('Test networks'), null)
  })

  it('words its status, address and interfaces, and reads a view loosely', () => {
    const view = conditionerView()
    assert.equal(conditionerStatus(view, view.lastSeen! + 20_000), 'ok')
    assert.equal(
      conditionerStatus(view, view.lastSeen! + CONDITIONER_STALE_MS + 1),
      'offline',
    )
    const failing = conditionerView({ lastError: 'x' })
    assert.equal(
      conditionerStatus(failing, failing.lastSeen! + 20_000),
      'noanswer',
    )
    assert.equal(conditionerAt(view), '10.10.7.1:10443')
    assert.equal(
      conditionerAt(conditionerView({ host: 'fd00::1' })),
      '[fd00::1]:10443',
    )
    assert.equal(
      interfaceLine({ name: 'br5', ssid: null, present: true, hooked: true }),
      'br5: hooked',
    )
    // An older master's view has no slots.
    const older: Record<string, unknown> = { ...view }
    delete older.activeCount
    delete older.maxSlots
    const read = asConditionerView(older)
    assert.equal(read.activeCount, null)
    assert.equal(read.maxSlots, null)
    assert.deepEqual(conditionerInterfaces({ interfaces: null }), [])
  })

  it('hides the section while none is paired or the node pairs none, and shows a failed read with Retry', async () => {
    openNodes({ [PATHS.conditioners]: [] })
    await screen.findByRole('article', { name: 'bern' })
    assert.equal(screen.queryByText('UDM conditioners'), null)
    cleanup()
    // No route: a node that pairs no conditioners.
    openNodes()
    await screen.findByRole('article', { name: 'bern' })
    assert.equal(screen.queryByText('UDM conditioners'), null)
    cleanup()
    let fail = true
    const app = openNodes({
      [PATHS.conditioners]: () =>
        fail
          ? new Response(JSON.stringify({ error: 'The database is locked' }), {
              status: 500,
            })
          : new Response(JSON.stringify([conditionerView()])),
    })
    await screen.findByText(
      'The UDM conditioners could not be read: The database is locked',
    )
    fail = false
    // The section's own Retry: the Storage card's read, which has no reply
    // here, may have failed by now and shows one too.
    const section = screen.getByRole('region', { name: 'UDM conditioners' })
    fireEvent.click(within(section).getByRole('button', { name: 'Retry' }))
    await screen.findByRole('article', { name: 'UDM lab' })
    assert.ok(app.node.requests.includes(`GET ${PATHS.conditioners}`))
  })

  it('hides Edit from those who may not change nodes', async () => {
    openNodesWithout(['nodes.change'], {
      [PATHS.conditioners]: [conditionerView()],
    })
    await screen.findByRole('article', { name: 'UDM lab' })
    assert.equal(screen.queryByRole('button', { name: 'Edit UDM lab' }), null)
  })
})

describe('Edit a conditioner', () => {
  it('renames it, and asks for a name', async () => {
    const save = held()
    const app = openNodes({
      [PATHS.conditioners]: [conditionerView()],
      [`PATCH ${PATHS.conditioners}/1`]: save.reply,
    })
    await screen.findByRole('article', { name: 'UDM lab' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit UDM lab' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit UDM lab' })
    assert.match(
      text(sheet),
      /At 10\.10\.7\.1:10443, certificate q0lW0iT9wJ3S8x9Pq2X8m5bQe1a6dVjzK4yR7uN2c0E\./,
    )
    assert.deepEqual(
      [...sheet.querySelectorAll('.m-formsheet__foot button')].map((button) =>
        text(button),
      ),
      ['Remove', 'Cancel', 'Save'],
    )
    const name = within(sheet).getByLabelText('Name') as HTMLInputElement
    assert.equal(name.value, 'UDM lab')
    fireEvent.change(name, { target: { value: '  ' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText('Enter a name.')
    fireEvent.change(name, { target: { value: ' Gateway lab ' } })
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(save.body(), { name: 'Gateway lab' })
    const reads = (): number =>
      app.node.requests.filter((r) => r === `GET ${PATHS.conditioners}`).length
    const before = reads()
    save.answer(200, conditionerView({ name: 'Gateway lab' }))
    await screen.findByText('Gateway lab saved')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    await until(() => reads() > before, 'the conditioners read again')
  })

  it('keeps a refused rename in the sheet, and starts again from the conditioner', async () => {
    openNodes({
      [PATHS.conditioners]: [conditionerView()],
      [`PATCH ${PATHS.conditioners}/1`]: {
        status: 400,
        body: {
          error:
            "A conditioner's name is 1–128 characters, without control characters",
        },
      },
    })
    await screen.findByRole('article', { name: 'UDM lab' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit UDM lab' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit UDM lab' })
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'x' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText(
      "A conditioner's name is 1–128 characters, without control characters",
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const discard = await screen.findByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    fireEvent.click(screen.getByRole('button', { name: 'Edit UDM lab' }))
    const again = await screen.findByRole('dialog', { name: 'Edit UDM lab' })
    assert.equal(
      (within(again).getByLabelText('Name') as HTMLInputElement).value,
      'UDM lab',
    )
    assert.equal(within(again).queryByText(/1–128 characters/), null)
  })

  it('removes it after a confirm, and shows the in-use refusal naming the devices', async () => {
    const key = `DELETE ${PATHS.conditioners}/1`
    const remove = held()
    const app = openNodes({
      [PATHS.conditioners]: [conditionerView()],
      [key]: remove.reply,
    })
    await screen.findByRole('article', { name: 'UDM lab' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit UDM lab' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit UDM lab' })
    const button = within(sheet).getByRole('button', { name: 'Remove' })
    assert.match(button.className, /m-btn--danger/)
    // Cancelled, nothing is sent.
    fireEvent.click(button)
    let confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the conditioner UDM lab?',
    })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the confirm closed',
    )
    assert.equal(app.node.requests.includes(key), false)
    // Refused while devices use it: the message stays in the sheet.
    fireEvent.click(button)
    confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the conditioner UDM lab?',
    })
    within(confirm).getByText(
      'The master unpairs it: the gateway stops taking the master’s and its nodes’ requests, and makes a new pairing key. To pair it again, run mason-udm-conditioner pairing-key on the gateway and pair with the key it prints.',
    )
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'Remove conditioner' }),
    )
    await until(() => app.node.requests.includes(key), 'the request')
    const inUse =
      'conditioner UDM lab is used by 2 devices: kefir/pixel-8, kefir/iphone-13; set their traffic shaping to something else first'
    remove.answer(409, { error: inUse })
    await within(sheet).findByText(inUse)
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the confirm closed',
    )
    within(screen.getByRole('dialog', { name: 'Edit UDM lab' }))
    // Confirmed, it is removed and the list read again.
    const reads = (): number =>
      app.node.requests.filter((r) => r === `GET ${PATHS.conditioners}`).length
    const before = reads()
    fireEvent.click(button)
    confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the conditioner UDM lab?',
    })
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'Remove conditioner' }),
    )
    await until(
      () => app.node.requests.filter((r) => r === key).length === 2,
      'the second request',
    )
    remove.answer(200, null)
    await screen.findByText('UDM lab removed')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    await until(() => reads() > before, 'the conditioners read again')
  })
})
