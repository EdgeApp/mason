import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { masterStatus, until } from '../../../test/render.js'
import { text } from '../../../test/projects.js'
import {
  browserMachine,
  browserPool,
  catalog,
  cloudNode,
  collapses,
  counts,
  doAccount,
  held,
  isBusy,
  localPool,
  macHost,
  labelsShown,
  macPool,
  nomacAccount,
  openCloud,
  openCloudWithout,
  openNodes,
  openNodesWithout,
  PATHS,
  pending,
  pool,
  proxmoxFacts,
  proxmoxHost,
  proxmoxPool,
  revealOf,
  setLabels,
  spendAnswer,
  tartFacts,
} from '../../../test/nodes.js'
import type {
  ProxmoxWanFacts,
  VmHostView,
} from '../../../../shared/api/vmHosts.js'
import { fitsAtOnce, hostLimits, localPoolSummary } from './hostPools.js'
import { glyph } from '../../../ui/icons.js'
import type { Pool, PoolMachine } from '../../../../shared/api/nodes.js'
import type {
  AccountSpend,
  CategorySpend,
  CloudBudget,
} from '../../../../shared/api/admin.js'
import type { StatusInfo } from '../../../../shared/api/shell.js'
import type { TestMachineSpend } from '../../../../shared/api/testMachines.js'
import {
  browsersPerMachine,
  poolPrice,
  poolsPoll,
  poolSummary,
  retirement,
} from './pools.js'

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
})

const reads = (app: ReturnType<typeof openNodes>, path: string): number =>
  app.node.requests.filter((r) => r === `GET ${path}`).length

const cloudCard = async (): Promise<HTMLElement> =>
  await screen.findByRole('region', { name: 'Cloud nodes' })

/** The Cloud page's column of cards. */
const poolsCard = async (): Promise<HTMLElement> =>
  (await screen.findByRole('region', { name: 'Monthly budget' })).parentElement!

/** A pool's or a cloud node's row by its name. */
const row = (scope: HTMLElement, name: string): HTMLElement =>
  within(scope).getByText(name, { selector: '.m-nodes__name' }).closest('li')!

/** A row's line (`.m-list__sub`) whose whole text, its children's included, is `content`. */
const sub = (scope: HTMLElement, content: string): HTMLElement =>
  within(scope).getByText(
    (_, element) =>
      element?.matches('.m-list__sub') === true &&
      // The dot before a price is held to its line by a no-break space.
      element.textContent.replaceAll('\u00a0', ' ') === content,
  )

const discard = async (): Promise<void> => {
  fireEvent.click(
    within(
      await screen.findByRole('alertdialog', { name: 'Discard your changes?' }),
    ).getByRole('button', { name: 'Discard' }),
  )
  await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
}

describe('Cloud nodes', () => {
  it('lists each cloud node with its state, type, labels and place', async () => {
    openNodes({
      [PATHS.cloudNodes]: [
        cloudNode(),
        cloudNode({
          name: 'mac-builder',
          state: 'updating',
          version: '0.6.1',
          node_type: undefined,
          labels: [],
          address: undefined,
          error: 'The droplet did not answer within 10 minutes.',
        }),
      ],
    })
    const card = await cloudCard()
    await within(card).findByText('android-builder')
    const android = row(card, 'android-builder')
    within(android).getByText('Ready', { selector: '.m-status' })
    within(android).getByText(
      'linux-x64 · android · sfo3 · s-4vcpu-8gb · 164.92.4.77 · Mason 0.6.0',
    )
    const mac = row(card, 'mac-builder')
    within(mac).getByText('sfo3 · s-4vcpu-8gb')
    within(mac).getByText(
      'Updating to Mason 0.6.1, as the master asked over its link; it reconnects on its own.',
    )
    within(mac).getByText('The droplet did not answer within 10 minutes.')
    within(card).getByRole('button', { name: 'Create a node on DigitalOcean' })
    assert.equal(
      within(card).queryByRole('button', { name: 'Create a node on NoMac' }),
      null,
    )
  })

  it('reconciles a node, busy until it answers, and keeps a refusal inline', async () => {
    const reconcile = held()
    const app = openNodes({
      [`POST ${PATHS.cloudNodes}/android-builder/reconcile`]: reconcile.reply,
    })
    const card = await cloudCard()
    const button = await within(card).findByRole('button', {
      name: 'Reconcile android-builder',
    })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    const before = reads(app, PATHS.cloudNodes)
    reconcile.answer(200, cloudNode())
    await screen.findByText('android-builder checked again')
    await until(() => reads(app, PATHS.cloudNodes) > before, 'read again')
    cleanup()
    openNodes({
      [`POST ${PATHS.cloudNodes}/android-builder/reconcile`]: {
        status: 404,
        body: { error: 'No node named android-builder' },
      },
    })
    fireEvent.click(
      await within(await cloudCard()).findByRole('button', {
        name: 'Reconcile android-builder',
      }),
    )
    await screen.findByText('No node named android-builder')
  })

  it('removes a node only once its name is typed (tier 3)', async () => {
    const remove = held()
    const app = openNodes({
      [`DELETE ${PATHS.cloudNodes}/android-builder`]: remove.reply,
    })
    const card = await cloudCard()
    fireEvent.click(
      await within(card).findByRole('button', {
        name: 'Remove android-builder',
      }),
    )
    const alert = await screen.findByRole('alertdialog', {
      name: 'Remove the node android-builder?',
    })
    within(alert).getByText(/Its droplet is destroyed and it is unpaired/)
    const confirm = within(alert).getByRole('button', {
      name: 'Remove node',
    }) as HTMLButtonElement
    assert.equal(confirm.disabled, true)
    assert.ok(confirm.className.includes('m-btn--danger-filled'))
    fireEvent.change(within(alert).getByLabelText(/to confirm/), {
      target: { value: 'android-builder' },
    })
    assert.equal(confirm.disabled, false)
    fireEvent.click(confirm)
    await until(() => remove.body() != null, 'the request')
    assert.deepEqual(remove.body(), { confirm: 'android-builder' })
    await until(() => isBusy(confirm), 'the busy button')
    const before = reads(app, PATHS.cloudNodes)
    app.node.set(PATHS.cloudNodes, [])
    remove.answer(200, null)
    await screen.findByText('android-builder removed')
    await until(() => reads(app, PATHS.cloudNodes) > before, 'read again')
    await within(card).findByText('None yet.')
    cleanup()
    openNodes({
      [`DELETE ${PATHS.cloudNodes}/android-builder`]: {
        status: 400,
        body: { error: 'DigitalOcean refused' },
      },
    })
    const again = await cloudCard()
    fireEvent.click(
      await within(again).findByRole('button', {
        name: 'Remove android-builder',
      }),
    )
    const second = await screen.findByRole('alertdialog')
    fireEvent.change(within(second).getByLabelText(/to confirm/), {
      target: { value: 'android-builder' },
    })
    fireEvent.click(within(second).getByRole('button', { name: 'Remove node' }))
    await within(again).findByText('DigitalOcean refused')
    await until(() => screen.queryByRole('alertdialog') == null, 'closed')
    fireEvent.click(
      within(again).getByRole('button', { name: 'Remove android-builder' }),
    )
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel',
      }),
    )
    await until(() => screen.queryByRole('alertdialog') == null, 'cancelled')
  })

  it('creates a node on an account from its catalog', async () => {
    const create = held()
    const app = openNodes({ [`POST ${PATHS.cloudNodes}`]: create.reply })
    const card = await cloudCard()
    fireEvent.click(
      await within(card).findByRole('button', {
        name: 'Create a node on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create a node on DigitalOcean',
    })
    within(sheet).getByText(/stays a worker until you remove it/)
    await within(sheet).findByRole('combobox', { name: 'Region' })
    // A permanent node on a cloud account is the cloud's, and builds.
    assert.equal(
      (within(sheet).getByLabelText('Node type') as HTMLInputElement).value,
      'cloud',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder'], ''])
    }
    within(sheet).getByText('Builder takes builds. Setup runs setup stages.')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create node' }))
    assert.equal(
      (
        await within(sheet).findAllByText(
          'Lowercase letters, digits and dashes, up to 40.',
        )
      ).length,
      1,
    )
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-2' },
    })
    fireEvent.change(within(sheet).getByLabelText('Node type'), {
      target: { value: 'linux-x64' },
    })
    setLabels(sheet, [], 'android')
    fireEvent.change(within(sheet).getByRole('combobox', { name: 'Size' }), {
      target: { value: 's-2vcpu-4gb' },
    })
    const button = within(sheet).getByRole('button', { name: 'Create node' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(create.body(), {
      account: 'do-main',
      name: 'linux-2',
      type: 'linux-x64',
      labels: ['android'],
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64',
    })
    const before = reads(app, PATHS.cloudNodes)
    create.answer(201, cloudNode({ name: 'linux-2' }))
    await screen.findByText('Making the node linux-2')
    await until(() => reads(app, PATHS.cloudNodes) > before, 'read again')
    await until(() => screen.queryByRole('dialog') == null, 'closed')
  })

  it('M9 grows the catalog’s failure in on the permanent node sheet, swaps its fields inside a Resize, and grows a failed save’s error in', async () => {
    const app = openNodes({
      [PATHS.catalog]: { status: 502, body: { error: 'DigitalOcean is down' } },
      [`POST ${PATHS.cloudNodes}`]: {
        status: 400,
        body: { error: 'The name is taken' },
      },
    })
    fireEvent.click(
      await within(await cloudCard()).findByRole('button', {
        name: 'Create a node on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create a node on DigitalOcean',
    })
    const warning = await within(sheet).findByText(
      'Could not list DigitalOcean’s regions and sizes: DigitalOcean is down',
    )
    const reveal = warning.closest('.m-grow') as HTMLElement
    assert(reveal.hasAttribute('data-open'))
    const form = sheet.querySelector('form.m-stack')!
    assert.equal(reveal.parentElement, form)
    const resize = reveal.nextElementSibling as HTMLElement
    assert(resize.matches('.m-resize'))
    assert(resize.firstElementChild!.matches('div.m-stack'))
    assert(resize.contains(within(sheet).getByLabelText('Region')))
    app.node.set(PATHS.catalog, catalog)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }))
    const region = await within(sheet).findByRole('combobox', {
      name: 'Region',
    })
    assert(resize.isConnected && resize.contains(region))
    await until(() => !reveal.hasAttribute('data-open'), 'the warning closed')
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-2' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create node' }))
    const error = await within(sheet).findByText('The name is taken')
    assert(error.closest('.m-grow[data-open]'))
  })

  it('keeps a refusal in the create sheet and asks before discarding', async () => {
    openNodes({
      [`POST ${PATHS.cloudNodes}`]: {
        status: 400,
        body: { error: 'The name is taken' },
      },
    })
    fireEvent.click(
      await within(await cloudCard()).findByRole('button', {
        name: 'Create a node on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Create a node on DigitalOcean',
    })
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'android-builder' },
    })
    fireEvent.change(within(sheet).getByLabelText('Node type'), {
      target: { value: 'linux-x64' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create node' }))
    await within(sheet).findByText('The name is taken')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await discard()
  })

  it('loads, fails with Retry, says none yet, and hides when none may be made', async () => {
    openNodes({ [PATHS.cloudNodes]: pending })
    await within(await cloudCard()).findByLabelText('Loading the cloud nodes')
    cleanup()
    const app = openNodes({
      [PATHS.cloudNodes]: { status: 500, body: { error: 'Down' } },
    })
    const card = await cloudCard()
    await within(card).findByText(/The cloud nodes could not be read: Down/)
    app.node.set(PATHS.cloudNodes, [])
    fireEvent.click(within(card).getByRole('button', { name: 'Retry' }))
    await within(card).findByText('None yet.')
    cleanup()
    openNodes({ [PATHS.cloudNodes]: [], [PATHS.accounts]: [nomacAccount()] })
    await screen.findByRole('article', { name: 'bern' })
    await until(
      () => screen.queryByRole('region', { name: 'Cloud nodes' }) == null,
      'no card',
    )
  })

  it('U14 a cloud node’s row grows in and collapses, with its update notice and error; the card closes whole with its last way to make one', async () => {
    const app = openNodes({
      [PATHS.cloudNodes]: [cloudNode(), cloudNode({ name: 'second' })],
      [`POST ${PATHS.cloudNodes}/android-builder/reconcile`]: {
        status: 200,
        body: cloudNode(),
      },
    })
    const card = await cloudCard()
    await within(card).findByText('second')
    const reconcile = (nodes: unknown[]) => (): void => {
      app.node.set(PATHS.cloudNodes, nodes)
      fireEvent.click(
        within(card).getByRole('button', {
          name: 'Reconcile android-builder',
        }),
      )
    }
    await collapses(
      row(card, 'second').querySelector<HTMLElement>('.m-grow')!,
      reconcile([
        cloudNode({
          state: 'updating',
          version: '0.6.1',
          error: 'The droplet did not answer.',
        }),
      ]),
      () => within(card).queryByText('second') == null,
    )
    const error = await within(card).findByText('The droplet did not answer.')
    const notice = within(card).getByText(/Updating to Mason 0\.6\.1/)
    for (const line of [error, notice])
      assert(revealOf(line).hasAttribute('data-open'))
    await collapses(
      revealOf(error),
      reconcile([cloudNode()]),
      () => within(card).queryByText('The droplet did not answer.') == null,
    )
    assert.equal(within(card).queryByText(/Updating to Mason/), null)
    // With no account to make one in, the last row takes the card with it.
    cleanup()
    const only = openNodes({
      [PATHS.accounts]: [nomacAccount()],
      [`POST ${PATHS.cloudNodes}/android-builder/reconcile`]: {
        status: 200,
        body: cloudNode(),
      },
    })
    const last = await cloudCard()
    const button = await within(last).findByRole('button', {
      name: 'Reconcile android-builder',
    })
    await collapses(
      last.closest<HTMLElement>('.m-grow--unclipped')!,
      () => {
        only.node.set(PATHS.cloudNodes, [])
        fireEvent.click(button)
      },
      () => screen.queryByRole('region', { name: 'Cloud nodes' }) == null,
    )
  })

  it('is read-only without settings.change', async () => {
    openNodesWithout(['settings.change'])
    const card = await cloudCard()
    await within(card).findByText('android-builder')
    assert.equal(within(card).queryAllByRole('button').length, 0)
    assert.equal(
      screen.queryByRole('button', {
        name: 'Store builds in a new DigitalOcean Space',
      }),
      null,
    )
    assert.equal(screen.queryByRole('region', { name: 'Host storage' }), null)
    cleanup()
    openNodesWithout(['settings.change', 'nodes.change'], {
      [PATHS.cloudNodes]: [],
    })
    await screen.findByRole('article', { name: 'bern' })
    assert.equal(screen.queryByRole('button', { name: 'Pair a node' }), null)
    assert.equal(screen.queryByRole('button', { name: 'Edit bern' }), null)
    await until(
      () => screen.queryByRole('region', { name: 'Cloud nodes' }) == null,
      'no card',
    )
  })
})

describe('Cloud pools', () => {
  it('lists each pool, its capacity and machines, and the budget', async () => {
    openCloud()
    const card = await poolsCard()
    await within(card).findByText('linux-cloud')
    within(card).getByText('Monthly budget: $200.')
    const linux = row(card, 'linux-cloud')
    within(linux).getByText('linux-x86 · sfo3 · s-2vcpu-4gb · setup')
    sub(linux, '1 of at most 3 machines · 1 stage at a time')
    sub(linux, 'retire builders after 60 idle minutes or 24 hours')
    const machines = within(linux).getByRole('list', {
      name: 'linux-cloud’s machines',
    })
    assert.equal(text(machines.querySelector('li')), '48213Ready164.92.1.18')
    const mac = row(card, 'macos-cloud')
    within(mac).getByText('macos-arm64 · setup')
    sub(mac, '1 of at most 1 machine · 1 stage at a time')
    sub(mac, 'retire builders after 60 idle minutes or 8 hours')
    within(mac).getByText('Pairing', { selector: '.m-status' })
    within(card).getByRole('button', { name: 'Add a pool on DigitalOcean' })
    within(card).getByRole('button', { name: 'Add a pool on NoMac' })
    assert.equal(
      poolSummary(pool({ labels: [], provider: 'nomac' }), undefined),
      'linux-x86',
    )
  })

  it('U14 the capacity line counts test machines of a pool that serves them, and ends with the price', async () => {
    const named = (name: string, fields: Partial<Pool>): Pool =>
      pool({ name, machines: [], ...fields })
    openCloud({
      [PATHS.pools]: [
        named('builds', { labels: ['builder'], priceHourly: 0.5 }),
        named('both', {
          labels: ['builder', 'tester'],
          testMachines: 2,
          priceHourly: 0.07143,
          machines: [{ id: 9, state: 'ready' }],
        }),
        named('tests', { labels: ['tester'], testMachines: 0, priceHourly: 0 }),
        // Its label was removed while a test machine runs.
        named('was-tests', { labels: [], testMachines: 1, maxNodes: 1 }),
        named('was-both', { labels: ['builder'], testMachines: 1 }),
        // Saved with the label before it was refused there: it does nothing.
        named('macs', {
          labels: ['builder', 'tester'],
          provider: 'nomac',
          testMachines: 0,
          priceHourly: 0.5,
        }),
      ],
    })
    const card = await poolsCard()
    await within(card).findByText('builds')
    const work = '1 stage at a time'
    for (const [name, line] of [
      ['builds', `0 of at most 3 machines · ${work} · $0.50 an hour each`],
      [
        'both',
        `1 build and 2 test of at most 3 machines · ${work} · $0.0714 an hour each`,
      ],
      ['tests', '0 build and 0 test of at most 3 machines · Free'],
      ['was-tests', '0 build and 1 test of at most 1 machine'],
      ['was-both', `0 build and 1 test of at most 3 machines · ${work}`],
      ['macs', `0 of at most 3 machines · ${work} · $0.50 an hour each`],
    ] as const)
      sub(row(card, name), line)
  })

  it('U14 poolPrice reads Free, dollars to a hundredth of a cent, or nothing until it is known', () => {
    assert.deepEqual(
      [undefined, 0, 0.5, 0.07, 0.01786, 1.2].map((priceHourly) =>
        poolPrice(pool(priceHourly == null ? {} : { priceHourly })),
      ),
      [
        undefined,
        'Free',
        '$0.50 an hour each',
        '$0.07 an hour each',
        '$0.0179 an hour each',
        '$1.20 an hour each',
      ],
    )
  })

  it('U14 a count that arrives fades in within its line, and a price that comes or goes, or a label that changes what is counted, swaps the line whole', async () => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      const both = (fields: Partial<Pool>): Pool =>
        pool({ labels: ['builder', 'tester'], machines: [], ...fields })
      const app = openCloud({ [PATHS.pools]: [both({ testMachines: 0 })] })
      const card = await poolsCard()
      await within(card).findByText('linux-cloud')
      const line = (): HTMLElement =>
        [
          ...row(card, 'linux-cloud').querySelectorAll<HTMLElement>(
            '.m-resize > .m-swap > .m-list__sub',
          ),
        ].at(-1)!
      const first = line()
      const parts = (): Element[] => [
        ...line().querySelectorAll(':scope > .m-resize--width > .m-arrive'),
      ]
      assert.deepEqual(parts().map(text), ['0', '0'])
      const [builds, tests] = parts()
      // Read again by itself: a test machine's start raises no status event.
      app.node.set(PATHS.pools, [both({ testMachines: 1 })])
      await until(() => text(parts()[1]!) === '1', 'the count')
      assert.equal(line(), first, 'the same line')
      assert.equal(parts()[0], builds, 'an unchanged count stays')
      assert.notEqual(parts()[1], tests, 'a new one is keyed by its number')
      app.node.set(PATHS.pools, [both({ testMachines: 1, priceHourly: 0.5 })])
      await until(() => parts().length === 3, 'the price')
      const priced = line()
      assert.notEqual(priced, first, 'another line, for the price that came')
      app.node.set(PATHS.pools, [both({ testMachines: 1, priceHourly: 0 })])
      await until(() => text(parts()[2]!) === 'Free', 'the new price')
      assert.equal(line(), priced, 'a changed price stays in its line')
      app.node.set(PATHS.pools, [both({ testMachines: 1 })])
      await until(() => parts().length === 2, 'the price gone')
      assert.notEqual(line(), priced, 'another line, for the price that went')
      app.node.set(PATHS.pools, [pool({ machines: [], priceHourly: 0 })])
      await until(() => !text(line()).includes('test'), 'the label gone')
      assert.notEqual(line(), first, 'another line, keyed by what it counts')
      // No pool serves test machines now, so it is not read again.
      await new Promise((resolve) => setTimeout(resolve, 60))
      const settled = reads(app, PATHS.pools)
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads(app, PATHS.pools), settled)
    } finally {
      poolsPoll.ms = saved
    }
  })

  it('U14 the pools are not read again while the page is hidden, though one serves test machines', async () => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      const app = openCloud({ [PATHS.pools]: [pool({ labels: ['tester'] })] })
      await within(await poolsCard()).findByText('linux-cloud')
      await until(() => reads(app, PATHS.pools) >= 3, 'read again')
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      })
      try {
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
        await new Promise((resolve) => setTimeout(resolve, 60))
        const before = reads(app, PATHS.pools)
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(reads(app, PATHS.pools), before)
      } finally {
        delete (document as { hidden?: boolean }).hidden
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
      }
    } finally {
      poolsPoll.ms = saved
    }
  })

  it('shows the budget notice, and a pool whose account is gone', async () => {
    openCloud({
      [PATHS.budget]: {
        monthly: 200,
        notice: 'Cloud spend this month is $172.40 of the $200 budget.',
      },
      [PATHS.pools]: [pool({ account: 'gone', machines: [] })],
    })
    const card = await poolsCard()
    await within(card).findByText(
      'Cloud spend this month is $172.40 of the $200 budget.',
    )
    await within(card).findByText('linux-cloud')
    const gone = row(card, 'linux-cloud')
    within(gone).getByText('linux-x86 · sfo3 · s-2vcpu-4gb · setup')
    const edit = within(gone).getByRole('button', {
      name: 'Edit linux-cloud',
    }) as HTMLButtonElement
    assert.equal(edit.disabled, true)
    assert.equal(edit.title, 'Its cloud account is gone')
    fireEvent.click(
      within(card).getByRole('button', { name: 'Add a pool on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    within(sheet).getByText(
      'Cloud spend this month is $172.40 of the $200 budget.',
    )
  })

  it('U3 reads the budget again when the status’s threshold changes, not when its workers do', async () => {
    const app = openCloud({ [PATHS.budget]: { monthly: 200, spent: 90 } })
    await poolsCard()
    const budgetReads = (): number => reads(app, PATHS.budget)
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    const status = async (fields: Partial<StatusInfo>): Promise<void> => {
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: { ...masterStatus, ...fields },
        }),
      )
    }
    const before = budgetReads()
    const busy = { cluster: { idle: 1, total: 3, healthy: true } }
    await status(busy)
    assert.equal(budgetReads(), before)
    app.node.set(PATHS.budget, {
      monthly: 200,
      spent: 165,
      notice: 'Past 80%',
    })
    await status({ cloudBudget: 80 })
    await screen.findByText('Past 80%')
    assert.equal(budgetReads(), before + 1)
    await status({ ...busy, cloudBudget: 80 })
    assert.equal(budgetReads(), before + 1)
    await status({ cloudBudget: 95 })
    await until(() => budgetReads() === before + 2, 'the read at 95%')
    // The month turned, or the budget was raised.
    await status({})
    await until(() => budgetReads() === before + 3, 'the read at none')
  })

  it('U3 a new notice’s text swaps inside its Resize, on the card and in the pool sheet; a failed read opens over the kept figures and closes on the next good one', async () => {
    const at = (spent: number, notice?: string): unknown => ({
      monthly: 200,
      spent,
      ...(notice == null ? {} : { notice }),
    })
    const app = openCloud({ [PATHS.budget]: at(90) })
    const card = await screen.findByRole('region', { name: 'Monthly budget' })
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    const level = async (
      cloudBudget: StatusInfo['cloudBudget'],
      answer: unknown,
    ): Promise<void> => {
      app.node.set(PATHS.budget, answer)
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: { ...masterStatus, cloudBudget },
        }),
      )
    }
    await level(undefined, at(90))
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Add a pool on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    /** The keyed content holding `words`, and the Resize it is in. */
    const swapOf = (scope: HTMLElement, words: RegExp): Element[] => {
      const swap = within(scope).getByText(words).closest('.m-swap')!
      assert(swap.parentElement!.matches('.m-resize'))
      return [swap, swap.parentElement!]
    }
    const [line, box] = swapOf(sheet, /^Monthly budget across pools/)
    await level(80, at(165, 'Past 80%'))
    await within(card).findByText('Past 80%')
    const shown = swapOf(sheet, /^Past 80%$/)
    assert.equal(shown[1], box)
    assert.notEqual(shown[0], line)
    const [old, cardBox] = swapOf(card, /^Past 80%$/)
    const notice = cardBox!.closest('.m-grow')!
    assert(notice.hasAttribute('data-open'))

    await level(95, at(191, 'Past 95%'))
    await within(card).findByText('Past 95%')
    const [now, sameBox] = swapOf(card, /^Past 95%$/)
    assert.equal(sameBox, cardBox)
    assert.notEqual(now, old)
    assert.equal(swapOf(sheet, /^Past 95%$/)[1], box)

    await level(100, { status: 500, body: { error: 'The master is busy' } })
    const failed = await within(card).findByText(
      'The budget could not be read: The master is busy',
    )
    const reveal = failed.closest<HTMLElement>('.m-grow')!
    assert(reveal.hasAttribute('data-open'))
    within(card).getByText('Past 95%')
    app.node.set(PATHS.budget, at(200, 'All spent'))
    reveal.style.transitionDuration = '220ms'
    fireEvent.click(within(reveal).getByRole('button', { name: 'Retry' }))
    await within(card).findByText('All spent')
    assert(reveal.hasAttribute('data-leaving'))
    fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
    await until(() => !failed.isConnected, 'the error gone')
  })

  it('reads this month’s spend and the test machines’ share when the master answers them', async () => {
    openCloud({
      [PATHS.budget]: {
        monthly: 200,
        spent: 12.5,
        testMachines: 2.25,
        // The address pool is reported beside the budget, not in spent.
        addressPairs: 3.75,
      },
    })
    const card = await poolsCard()
    await within(card).findByText(
      (_, element) =>
        element?.className === 'm-nodes__sums' &&
        element.textContent === '$12.50 of $200 this month$187.50 left',
    )
    assert.equal(within(card).queryByText(/Monthly budget: /), null)
    fireEvent.click(
      within(card).getByRole('button', { name: 'Add a pool on DigitalOcean' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    within(sheet).getByText(
      'Monthly budget across pools, test machines, test storage and Device Farm: $200.',
    )
  })

  /** A category of these items; its dollars are their sum. */
  const spends = (
    ...items: Array<[name: string, dollars: number]>
  ): CategorySpend => ({
    dollars: items.reduce((sum, [, amount]) => sum + amount, 0),
    items: items.map(([name, amount]) => ({ name, dollars: amount })),
  })
  const accountSpend = (
    categories: AccountSpend['categories'],
  ): AccountSpend => ({
    total: Object.values(categories).reduce(
      (sum, category) => sum + (category?.dollars ?? 0),
      0,
    ),
    categories,
  })
  const aws = doAccount({ id: 'df', name: 'Amazon', provider: 'aws' })
  /** Spend of every type over a DigitalOcean, a NoMac and an AWS account. */
  const everyType = (fields: Partial<CloudBudget> = {}): CloudBudget => ({
    monthly: 200,
    spent: 132.04,
    byAccount: {
      df: accountSpend({ deviceFarm: spends(['Phone sessions', 12.04]) }),
      'do-main': accountSpend({
        deviceFarm: undefined,
        testStorage: spends(['e2e-fixtures', 1.35]),
        testMachines: {
          ...spends(['Ada · key "runner"', 15.25], ['VM snapshots', 7.4]),
          dollars: 22.65,
        },
        browserPools: spends(['browsers-cloud', 6.4]),
        buildPools: {
          ...spends(['android-cloud', 30], ['linux-cloud', 30]),
          dollars: 61.2,
          more: { count: 3, dollars: 1.2 },
        },
      }),
      nomac: accountSpend({ buildPools: spends(['macos-cloud', 28.4]) }),
    },
    ...fields,
  })
  const provider = async (name: string): Promise<HTMLElement> =>
    await within(await poolsCard()).findByRole('region', { name })
  /** The cards after the budget, in order: each one's name, and what it is. */
  const sections = (card: HTMLElement): string[] =>
    [...card.querySelectorAll('[data-provider]')].map((section) =>
      [
        section.querySelector('h2'),
        section.querySelector('header .m-secondary'),
      ]
        .map((part) => text(part))
        .join(' ')
        .trim(),
    )
  const sums = (scope: Element): string =>
    text(scope.querySelector('.m-nodes__sums'))
  const toggles = (scope: HTMLElement): HTMLElement[] =>
    within(scope)
      .queryAllByRole('button')
      .filter((button) => button.matches('.m-sharetoggle'))

  it('U17 the budget: spent, left or over, what is held, and a bar that warns from 80%', async () => {
    for (const [fields, says, label, warns] of [
      [
        { spent: 132.04, pending: 0.5 },
        '$132.04 of $200 this month$67.96 left\u00a0· $0.50 held for new machines',
        '66% of the monthly budget spent',
        false,
      ],
      [
        { spent: 159.99 },
        '$159.99 of $200 this month$40.01 left',
        '79% of the monthly budget spent',
        false,
      ],
      [
        { spent: 160 },
        '$160.00 of $200 this month$40.00 left',
        '80% of the monthly budget spent',
        true,
      ],
      [
        { spent: 200 },
        '$200.00 of $200 this month$0.00 left',
        '100% of the monthly budget spent',
        true,
      ],
      [
        { spent: 212.4 },
        '$212.40 of $200 this month$12.40 over budget',
        '106% of the monthly budget spent',
        true,
      ],
      [
        { monthly: 0, spent: 0 },
        '$0.00 of $0 this month$0.00 left',
        '100% of the monthly budget spent',
        true,
      ],
      // Under a cent, minutes of a machine never read as none.
      [
        { spent: 0.000383 },
        '$0.0004 of $200 this month$200.00 left',
        '0% of the monthly budget spent',
        false,
      ],
    ] as const) {
      openCloud({ [PATHS.budget]: { monthly: 200, ...fields } })
      const card = await poolsCard()
      const bar = await within(card).findByRole('img', { name: label })
      assert.equal(sums(card), says)
      assert.equal(bar.matches('.m-progress--warning'), warns, says)
      assert(within(card).queryByText(/Monthly budget: /) == null)
      cleanup()
    }
    openCloud({ [PATHS.budget]: { monthly: 200 } })
    const card = await poolsCard()
    await within(card).findByText(/Monthly budget: \$200\./)
    assert(within(card).queryByRole('img', { name: /budget spent/ }) == null)
  })

  it('U17 a card per provider: accounts, hosts, then those gone, each with its pools', async () => {
    openCloud({
      [PATHS.accounts]: [aws, doAccount(), nomacAccount()],
      [PATHS.vmHosts]: [macHost(), proxmoxHost()],
      [PATHS.pools]: [
        pool(),
        localPool(),
        pool({ name: 'lost', account: 'left' }),
        pool({ name: 'stray', account: 'old' }),
      ],
      [PATHS.budget]: everyType({
        byAccount: {
          ...everyType().byAccount,
          old: accountSpend({ testMachines: spends(['key 012345', 2]) }),
        },
      }),
    })
    const card = await poolsCard()
    await provider('left')
    assert.deepEqual(sections(card), [
      'Amazon Amazon Web Services · df',
      'DigitalOcean DigitalOcean · do-main',
      'NoMac NoMac · nomac',
      'macmini Tart VM host',
      'lanpve2 Proxmox host',
      'old (removed)',
      'left',
    ])
    const names = async (name: string): Promise<string[]> =>
      [...(await provider(name)).querySelectorAll('[data-pool]')].map(
        (entry) => (entry as HTMLElement).dataset.pool!,
      )
    assert.deepEqual(await names('DigitalOcean'), ['linux-cloud'])
    assert.deepEqual(await names('macmini'), ['linux-local'])
    assert.deepEqual(await names('old (removed)'), ['stray'])
    assert.deepEqual(await names('left'), ['lost'])
    // A long name wraps beside its glyph, both from the header's top.
    for (const name of ['lanpve2', 'old (removed)', 'left'])
      assert((await provider(name)).querySelector('.m-nodes__nodehead') != null)
    within(await provider('NoMac')).getByText('No pools yet.')
    for (const name of ['DigitalOcean', 'Amazon', 'left'])
      assert(within(await provider(name)).queryByText('No pools yet.') == null)
    // Only a place that can have a pool offers one.
    for (const [name, offers] of [
      ['NoMac', true],
      ['lanpve2', true],
      ['Amazon', false],
      ['old (removed)', false],
      ['left', false],
    ] as const)
      assert.equal(
        within(await provider(name)).queryByRole('button', {
          name: `Add a pool on ${name}`,
        }) != null,
        offers,
        name,
      )
    fireEvent.click(
      within(await provider('NoMac')).getByRole('button', {
        name: 'Add a pool on NoMac',
      }),
    )
    await screen.findByRole('dialog', { name: 'Add a pool on NoMac' })
  })

  it('U17 an idle AWS account shows no spend until Device Farm uses it, and a viewer who changes no settings is offered no pool', async () => {
    const month = { dollars: 0, minutes: 0, sessions: 0, running: 0 }
    const budget = { monthly: 200, spent: 0, byAccount: {} }
    openCloud({
      [PATHS.accounts]: [doAccount(), aws],
      [PATHS.pools]: [pool()],
      [PATHS.budget]: { ...budget, deviceFarm: { ...month, byAccount: {} } },
    })
    const idle = await poolsCard()
    await within(await provider('DigitalOcean')).findByText(
      'Cloud spend this month',
    )
    assert.equal(sections(idle).length, 2)
    const amazon = within(await provider('Amazon'))
    assert(amazon.queryByText('Cloud spend this month') == null)
    assert(amazon.queryByRole('heading', { name: 'Pools' }) == null)
    cleanup()
    openCloudWithout(['settings.change'], {
      [PATHS.accounts]: [doAccount(), aws],
      [PATHS.pools]: [pool()],
      [PATHS.budget]: {
        ...budget,
        deviceFarm: { ...month, account: 'df', byAccount: {} },
      },
    })
    const used = await provider('Amazon')
    await within(used).findByText('Cloud spend this month')
    assert.equal(sums(used), 'Cloud spend this month$0.00')
    assert(
      within(await poolsCard()).queryByRole('button', {
        name: /^Add a pool/,
      }) == null,
    )
  })

  it('U17 an older master’s answer without the split draws the pools and no spend; with the accounts unread nothing is called removed', async () => {
    openCloud({
      [PATHS.vmHosts]: [macHost()],
      [PATHS.budget]: { monthly: 200, spent: 20 },
    })
    const card = await poolsCard()
    await within(card).findByText('linux-cloud')
    await within(card).findByRole('img', { name: /budget spent/ })
    assert(within(card).queryByText('Cloud spend this month') == null)
    cleanup()
    openCloud({
      [PATHS.accounts]: { status: 500, body: { error: 'No accounts' } },
      [PATHS.budget]: everyType(),
    })
    const unread = await poolsCard()
    await within(unread).findByText('macos-cloud')
    await within(unread).findAllByText('Cloud spend this month')
    assert.deepEqual(sections(unread).sort(), ['df', 'do-main', 'nomac'])
  })

  it('U17 a pool that arrives grows in and one that leaves collapses, each in its section', async () => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      const tester = pool({ labels: ['tester'] })
      const app = openCloud({ [PATHS.pools]: [tester] })
      const digital = await provider('DigitalOcean')
      const nomac = await provider('NoMac')
      within(nomac).getByText('No pools yet.')
      assert(digital.closest('.m-grow') != null, 'its section in a Reveal')
      app.node.set(PATHS.pools, [tester, macPool()])
      const mac = await within(nomac).findByText('macos-cloud')
      const reveal = mac.closest('li')!.firstElementChild!
      assert(reveal.matches('.m-grow'), 'the row alone in its Reveal')
      await until(() => reveal.hasAttribute('data-open'), 'the row open')
      assert(within(nomac).queryByText('No pools yet.') == null)
      // The last row collapses with its list, whose own space goes too.
      const leaving = row(digital, 'linux-cloud')
        .closest('ul')!
        .closest<HTMLElement>('.m-grow')!
      leaving.style.transitionDuration = '220ms'
      app.node.set(PATHS.pools, [macPool({ labels: ['tester'] })])
      await until(() => leaving.hasAttribute('data-leaving'), 'the row leaving')
      within(digital).getByText('linux-cloud')
      within(digital).getByText('No pools yet.')
      fireEvent.transitionEnd(leaving, { propertyName: 'grid-template-rows' })
      await until(
        () => within(digital).queryByText('linux-cloud') == null,
        'the row gone',
      )
    } finally {
      poolsPoll.ms = saved
    }
  })

  it('U18 each type’s amount in the table’s order and its colour, and a host’s sentence', async () => {
    openCloud({
      [PATHS.accounts]: [doAccount(), nomacAccount(), aws],
      [PATHS.vmHosts]: [macHost()],
      [PATHS.budget]: everyType(),
    })
    const digital = await provider('DigitalOcean')
    await until(() => toggles(digital).length === 4, 'the types')
    assert.deepEqual(
      toggles(digital).map((button) => [
        text(button.querySelector('.m-sharetoggle__label')),
        text(button.querySelector('.m-sharetoggle__amount')),
        button
          .querySelector<HTMLElement>('.m-sharetoggle__swatch')!
          .style.getPropertyValue('--c'),
      ]),
      [
        ['Build pools', '$61.20', 'var(--m-cat-1)'],
        ['Browser pools', '$6.40', 'var(--m-cat-4)'],
        ['Test VMs', '$22.65', 'var(--m-cat-2)'],
        ['Test storage', '$1.35', 'var(--m-cat-3)'],
      ],
    )
    within(digital).getByRole('img', {
      name: 'Build pools $61.20, Browser pools $6.40, Test VMs $22.65, Test storage $1.35',
    })
    assert.equal(sums(digital), 'Cloud spend this month$91.60')
    const farm = toggles(await provider('Amazon'))
    assert.deepEqual(farm.map(text).length, 1)
    assert.equal(
      text(farm[0]!.querySelector('.m-sharetoggle__label')),
      'Device Farm',
    )
    const mac = await provider('macmini')
    within(mac).getByText(
      'No cloud spend. Machines here run on your own hardware.',
    )
    assert.equal(within(mac).queryByText('Cloud spend this month'), null)
  })

  it('U18 the types, the budget and a pool’s labels are drawn to ease when they change', async () => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      const app = openCloud({
        [PATHS.pools]: [pool({ labels: ['tester'] })],
        [PATHS.budget]: everyType({ pending: 0.5 }),
      })
      const digital = await provider('DigitalOcean')
      await until(() => toggles(digital).length === 4, 'the types')
      const types = digital.querySelector('.m-nodes__shares')!.parentElement!
      assert(types.matches('.m-resize > .m-swap'), 'keyed inside a Resize')
      const card = await poolsCard()
      const budget = card.querySelector('.m-nodes__sums')!
      assert(
        budget.parentElement!.matches('.m-resize > .m-swap'),
        'the budget’s line keyed inside a Resize',
      )
      // Its words wrap: only the amounts hold their own width.
      assert.deepEqual(
        [...budget.querySelectorAll('.m-resize--width')].map(text),
        ['$132.04', '$67.96', '$0.50'],
      )
      // The label names are keyed by their text too.
      const line = (): Element =>
        row(digital, 'linux-cloud').querySelector('.m-swap > .m-t-mono-sm')!
      const before = line()
      app.node.set(PATHS.pools, [pool({ labels: ['builder'] })])
      await until(() => line() !== before, 'the summary swapped')
      assert(line().parentElement!.matches('.m-resize > .m-swap'))
    } finally {
      poolsPoll.ms = saved
    }
  })

  it('U18 a type opens what makes it up, one at a time on the card, and closes again', async () => {
    openCloud({ [PATHS.budget]: everyType() })
    const digital = await provider('DigitalOcean')
    const nomac = await provider('NoMac')
    await until(() => toggles(digital).length === 4, 'the types')
    const open = (): string[] =>
      toggles(document.body)
        .filter((button) => button.getAttribute('aria-expanded') === 'true')
        .map((button) => text(button.querySelector('.m-sharetoggle__label')))
    const lines = (scope: HTMLElement): string[] =>
      [...scope.querySelectorAll('.m-nodes__details > li')].map(text)
    assert.deepEqual(open(), [])
    const [builds, , vms] = toggles(digital)
    fireEvent.click(vms!)
    assert.deepEqual(open(), ['Test VMs'])
    assert.deepEqual(lines(digital), [
      'Ada · key "runner"$15.25',
      'VM snapshots$7.40',
    ])
    const list = digital.querySelector('.m-nodes__details')!
    assert(
      list.closest('.m-grow .m-resize > .m-swap') != null,
      'keyed inside a Resize, in a Reveal',
    )
    fireEvent.click(builds!)
    assert.deepEqual(open(), ['Build pools'])
    assert.deepEqual(lines(digital), [
      'android-cloud$30.00',
      'linux-cloud$30.00',
      '3 more$1.20',
    ])
    assert.notEqual(digital.querySelector('.m-nodes__details'), list)
    // Another provider's closes this one's.
    fireEvent.click(toggles(nomac)[0]!)
    assert.deepEqual(open(), ['Build pools'])
    assert.deepEqual(lines(digital), [])
    assert.deepEqual(lines(nomac), ['macos-cloud$28.40'])
    fireEvent.click(toggles(nomac)[0]!)
    assert.deepEqual(open(), [])
    assert.deepEqual(lines(nomac), [])
  })

  it('U18 a paid provider with no spend shows $0.00 over an empty bar, and amounts under a cent show', async () => {
    openCloud({
      [PATHS.budget]: {
        monthly: 200,
        spent: 0.00402,
        byAccount: {
          nomac: accountSpend({
            buildPools: spends(['macos-cloud', 0.004]),
            testMachines: spends(['Ada', 0.00002]),
          }),
        },
      },
    })
    const digital = await provider('DigitalOcean')
    await within(digital).findByText('Cloud spend this month')
    assert.equal(sums(digital), 'Cloud spend this month$0.00')
    assert.deepEqual(toggles(digital), [])
    const bar = digital.querySelector('.m-meter--track[data-empty]')
    assert(bar != null)
    assert.equal(bar.children.length, 0)
    assert.equal(bar.getAttribute('aria-hidden'), 'true')
    const nomac = await provider('NoMac')
    within(nomac).getByRole('img', {
      name: 'Build pools $0.0040, Test VMs under $0.0001',
    })
  })

  const spendPath = (by: string): string => `${PATHS.spend}?by=${by}&limit=8`
  const budgetCard = async (): Promise<HTMLElement> =>
    await screen.findByRole('region', { name: 'Monthly budget' })
  const callers = async (): Promise<HTMLElement> =>
    await within(await budgetCard()).findByRole('group', {
      name: 'Who spent it this month',
    })
  const choose = (block: HTMLElement, choice: string): void => {
    fireEvent.click(within(block).getByRole('button', { name: choice }))
  }
  /** The listed names and amounts, the rest's line included. */
  const listed = (block: HTMLElement): string[][] =>
    [
      ...block.querySelectorAll(
        '.m-swap:not([data-ghost]) > .m-nodes__details > li',
      ),
    ].map((line) => [...line.children].map(text))
  /** The open line under the list that says `words`. */
  const line = (block: HTMLElement, words: string): HTMLElement | null =>
    within(block).queryByText(words)
  const SEVERAL = 'Something with several labels counts under each.'
  const labelRow = (
    label: string,
    amount: number,
  ): TestMachineSpend['rows'][number] => ({
    label,
    machines: 1,
    hours: 1,
    dollars: amount,
  })
  const money = { monthly: 200, spent: 90 }

  it('U10 who spent it: the largest keys by name, then a request for each choice, the old list kept stale until its answer', async () => {
    const label = held()
    const app = openCloud({
      [PATHS.budget]: money,
      [spendPath('key')]: spendAnswer({
        rows: Array.from({ length: 8 }, (_, n) => ({
          key: `key:k${n}`,
          ...(n === 7 ? {} : { name: `Ada · key "ci-${n}"` }),
          machines: 1,
          hours: 2,
          dollars: 20 - n,
        })),
        more: { count: 3, dollars: 1.5 },
        total: 90,
      }),
      [spendPath('label')]: label.reply,
      [spendPath('project')]: spendAnswer({
        by: 'project',
        rows: [{ project: 'web', machines: 2, hours: 4, dollars: 90 }],
        total: 90,
      }),
    })
    const block = await callers()
    await until(() => listed(block).length === 9, 'the keys')
    assert.deepEqual(listed(block)[0], ['Ada · key "ci-0"', '$20.00'])
    // A key without a name goes by its id.
    assert.deepEqual(listed(block)[7], ['key:k7', '$13.00'])
    assert.deepEqual(listed(block)[8], ['3 more', '$1.50'])
    // Under the notice's place, in the content that fades in with the budget.
    assert(
      block.matches(
        '.m-card > .m-resize > .m-swap > .m-card__body > .m-grow + .m-nodes__callers',
      ),
    )
    const slider = within(block).getByRole('group', { name: 'Spend by' })
    const pressed = (): string[] =>
      within(slider)
        .getAllByRole('button')
        .filter((button) => button.getAttribute('aria-pressed') === 'true')
        .map(text)
    assert.deepEqual(within(slider).getAllByRole('button').map(text), [
      'Key',
      'Label',
      'Project',
    ])
    assert.deepEqual(pressed(), ['Key'])
    assert.equal(line(block, SEVERAL), null)

    const stale = block.querySelector<HTMLElement>('.m-stale')!
    const swap = block.querySelector('.m-swap')!
    assert(swap.parentElement!.matches('.m-stale > .m-stack > .m-resize'))
    assert(!stale.contains(slider))
    choose(block, 'Label')
    assert.deepEqual(pressed(), ['Label'])
    assert.equal(stale.dataset.stale, '')
    assert.equal(stale.getAttribute('aria-busy'), 'true')
    assert.equal(listed(block).length, 9)
    await until(() => reads(app, spendPath('label')) === 1, 'the label read')
    await act(async () =>
      label.answer(
        200,
        spendAnswer({
          by: 'label',
          rows: [labelRow('sweep', 60), labelRow('none', 40)],
          total: 90,
        }),
      ),
    )
    await until(() => listed(block).length === 2, 'the labels')
    assert.deepEqual(listed(block), [
      ['sweep', '$60.00'],
      ['none', '$40.00'],
    ])
    assert.equal(stale.dataset.stale, undefined)
    assert.notEqual(
      block.querySelector('.m-resize > .m-swap:not([data-ghost])'),
      swap,
    )
    const several = line(block, SEVERAL)!.closest<HTMLElement>('.m-grow')!
    assert(several.hasAttribute('data-open'))
    several.style.transitionDuration = '220ms'

    choose(block, 'Project')
    await until(() => listed(block)[0]?.[0] === 'web', 'the project')
    assert(several.hasAttribute('data-leaving'))
    fireEvent.transitionEnd(several, { propertyName: 'grid-template-rows' })
    await until(() => line(block, SEVERAL) == null, 'the line gone')
    assert.deepEqual(
      app.node.requests.filter((request) => request.includes(PATHS.spend)),
      ['key', 'label', 'project'].map((by) => `GET ${spendPath(by)}`),
    )
  })

  it('U10 who spent it: loading, nobody, a failed read with Retry, and the kinds not read', async () => {
    const first = held()
    const app = openCloud({
      [PATHS.budget]: money,
      [spendPath('key')]: first.reply,
      [spendPath('label')]: { status: 500, body: { error: 'Busy' } },
      [spendPath('project')]: spendAnswer({ by: 'project' }),
    })
    const block = await callers()
    within(block).getByRole('status', { name: 'Loading who spent it' })
    // A month of $0 charges alone is answered without a row.
    await act(async () =>
      first.answer(
        200,
        spendAnswer({ unread: ['pools', 'testSnapshots', 'later'] }),
      ),
    )
    const none = await within(block).findByText('Nothing spent this month.')
    assert(none.matches('.m-swap > .m-t-subhead.m-secondary.m-nodes__flush'))
    const unread = within(block).getByText(
      'Not counted, because it could not be read: pool machines, VM snapshots, later.',
    )
    assert(unread.closest('.m-grow')!.hasAttribute('data-open'))

    choose(block, 'Label')
    const failed = await within(block).findByText(
      'Who spent it could not be read: Busy',
    )
    // The block has the card's inset already.
    assert.equal(failed.closest('.m-card__body')!.contains(block), true)
    assert.deepEqual(listed(block), [])
    assert.equal(line(block, SEVERAL), null)
    app.node.set(
      spendPath('label'),
      spendAnswer({ by: 'label', rows: [labelRow('gate', 90)] }),
    )
    fireEvent.click(within(block).getByRole('button', { name: 'Retry' }))
    await until(() => listed(block)[0]?.[0] === 'gate', 'the label')
    assert(line(block, SEVERAL) != null)
    assert.equal(reads(app, spendPath('label')), 2)

    choose(block, 'Project')
    await within(block).findByText('Nothing spent this month.')
  })

  it('U10 who spent it starts its first read with the budget’s and reads once, but again when the budget was asked for anew before it answered', async () => {
    for (const anew of [false, true]) {
      const first = held()
      const app = openCloud({
        [PATHS.budget]: first.reply,
        [spendPath('key')]: spendAnswer({
          rows: [{ key: 'key:k1', machines: 1, hours: 1, dollars: 90 }],
          total: 90,
        }),
      })
      await until(() => reads(app, spendPath('key')) === 1, 'the list’s read')
      assert.equal(reads(app, PATHS.budget), 1)
      assert.equal(
        screen.queryByRole('group', { name: 'Who spent it this month' }),
        null,
      )
      await until(() => app.live.sockets.length > 0, 'the live socket')
      await act(async () => app.live.socket.accept())
      app.node.set(PATHS.budget, { monthly: 200, spent: 165 })
      if (anew)
        for (const cloudBudget of [undefined, 80] as const)
          await act(async () =>
            app.live.socket.frame({
              key: 'shell-status',
              event: 'status',
              data: { ...masterStatus, cloudBudget },
            }),
          )
      else await act(async () => first.answer(200, money))
      const block = await callers()
      await until(() => listed(block)[0]?.[1] === '$90.00', 'the list')
      await until(
        () => reads(app, spendPath('key')) === (anew ? 2 : 1),
        'its reads',
      )
      assert.equal(reads(app, PATHS.budget), anew ? 2 : 1)
      cleanup()
    }
  })

  it('U3 a dropped socket reads neither the budget nor who spent it again at an unchanged threshold, and once at a new one', async () => {
    const app = openCloud({
      [PATHS.budget]: { monthly: 200, spent: 165 },
      [spendPath('key')]: spendAnswer({}),
    })
    await callers()
    await until(() => app.live.sockets.length > 0, 'the live socket')
    const status = async (
      cloudBudget: StatusInfo['cloudBudget'],
    ): Promise<void> => {
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: { ...masterStatus, cloudBudget },
        }),
      )
    }
    const count = (): number[] => [
      reads(app, PATHS.budget),
      reads(app, spendPath('key')),
    ]
    const settle = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    }
    // The page was loaded before any threshold; the socket told of 80%.
    await act(async () => app.live.socket.accept())
    await status(undefined)
    assert.deepEqual(count(), [1, 1])
    await status(80)
    await until(() => count().join() === '2,2', 'the reads at 80%')
    // A drop whose status read fails, as when the master restarts.
    const shell = '/api/v2/status'
    const asked = (): number => reads(app, shell)
    let before = asked()
    app.node.set(shell, { status: 503, body: { error: 'Starting' } })
    await act(async () => app.live.socket.drop(1006))
    await until(() => asked() > before, 'the status read')
    await settle()
    assert.deepEqual(count(), [2, 2])
    await act(async () => void app.live.tick())
    await act(async () => app.live.socket.accept())
    await settle()
    assert.deepEqual(count(), [2, 2])
    await status(80)
    // One whose status read answers with a new threshold.
    before = asked()
    app.node.set(shell, { ...masterStatus, cloudBudget: 95 })
    await act(async () => app.live.socket.drop(1006))
    await until(() => asked() > before, 'the status read')
    await until(() => count().join() === '3,3', 'the reads at 95%')
    // Back on the socket, the old frame does not lead again.
    await act(async () => void app.live.tick())
    await act(async () => app.live.socket.accept())
    await settle()
    await status(95)
    await settle()
    assert.deepEqual(count(), [3, 3])
  })

  it('U3 a master that restarts reads neither again while it has yet to read the spend, and once when the threshold really changed', async () => {
    const shell = '/api/v2/status'
    for (const first of ['level', 'pending'] as const) {
      const app = openCloud({
        ...(first === 'pending'
          ? { [shell]: { ...masterStatus, cloudBudgetPending: true } }
          : {}),
        [PATHS.budget]: { monthly: 200, spent: 165 },
        [spendPath('key')]: spendAnswer({}),
      })
      await callers()
      await until(() => app.live.sockets.length > 0, 'the live socket')
      const status = async (fields: Partial<StatusInfo>): Promise<void> => {
        await act(async () =>
          app.live.socket.frame({
            key: 'shell-status',
            event: 'status',
            data: { ...masterStatus, ...fields },
          }),
        )
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
      }
      const count = (): number[] => [
        reads(app, PATHS.budget),
        reads(app, spendPath('key')),
      ]
      let was = 1
      if (first === 'level') {
        await act(async () => app.live.socket.accept())
        await status({ cloudBudget: 80 })
        was = 2
        await until(() => count().join() === '2,2', 'the reads at 80%')
        // The restart: the socket drops, and the status cannot be read.
        app.node.set(shell, { status: 503, body: { error: 'Starting' } })
        const asked = reads(app, shell)
        await act(async () => app.live.socket.drop(1006))
        await until(() => reads(app, shell) > asked, 'the status read')
        await act(async () => void app.live.tick())
        await act(async () => app.live.socket.accept())
        await status({ cloudBudgetPending: true })
        await status({ cloudBudget: 80 })
        assert.deepEqual(count(), [was, was])
        await status({ cloudBudgetPending: true })
        assert.deepEqual(count(), [was, was])
      } else {
        // Opened on a master that has just started: its budget has no notice yet.
        await act(async () => app.live.socket.accept())
        await status({ cloudBudgetPending: true })
        assert.deepEqual(count(), [1, 1])
      }
      await status({ cloudBudget: 95 })
      await until(
        () => count().join() === `${was + 1},${was + 1}`,
        'the reads at 95%',
      )
      await status({ cloudBudget: 95 })
      assert.deepEqual(count(), [was + 1, was + 1])
      cleanup()
    }
  })

  it('U10 who spent it is read again with the budget, dimmed meanwhile, and keeps its list when that fails', async () => {
    const app = openCloud({
      [PATHS.budget]: money,
      [spendPath('key')]: spendAnswer({
        rows: [{ key: 'key:k1', machines: 1, hours: 1, dollars: 90 }],
        total: 90,
      }),
    })
    const block = await callers()
    await until(() => listed(block)[0]?.[1] === '$90.00', 'the first list')
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    const status = async (
      cloudBudget: StatusInfo['cloudBudget'],
    ): Promise<void> => {
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: { ...masterStatus, cloudBudget },
        }),
      )
    }
    await status(undefined)
    assert.equal(reads(app, spendPath('key')), 1)

    const again = held()
    app.node.set(PATHS.budget, { monthly: 200, spent: 165 })
    app.node.set(spendPath('key'), again.reply)
    await status(80)
    await until(() => reads(app, spendPath('key')) === 2, 'the read at 80%')
    const stale = block.querySelector<HTMLElement>('.m-stale')!
    assert.equal(stale.dataset.stale, '')
    assert.deepEqual(listed(block), [['key:k1', '$90.00']])
    const old = block.querySelector('.m-resize > .m-swap:not([data-ghost])')
    await act(async () =>
      again.answer(
        200,
        spendAnswer({
          rows: [{ key: 'key:k1', machines: 1, hours: 2, dollars: 165 }],
          total: 165,
        }),
      ),
    )
    await until(() => listed(block)[0]?.[1] === '$165.00', 'the new list')
    assert.equal(stale.dataset.stale, undefined)
    assert.notEqual(
      block.querySelector('.m-resize > .m-swap:not([data-ghost])'),
      old,
    )

    app.node.set(PATHS.budget, { monthly: 200, spent: 191 })
    app.node.set(spendPath('key'), { status: 500, body: { error: 'Busy' } })
    await status(95)
    const failed = await within(block).findByText(
      'Who spent it could not be read: Busy',
    )
    assert(failed.closest('.m-nodes__callers > .m-grow[data-open]') != null)
    // In the block, which has the card's inset already.
    assert.equal(failed.closest('.m-card__body')!.contains(block), true)
    assert.deepEqual(listed(block), [['key:k1', '$165.00']])
    app.node.set(
      spendPath('key'),
      spendAnswer({
        rows: [{ key: 'key:k1', machines: 1, hours: 3, dollars: 191 }],
        total: 191,
      }),
    )
    fireEvent.click(within(block).getByRole('button', { name: 'Retry' }))
    await until(() => listed(block)[0]?.[1] === '$191.00', 'the last list')
    await until(() => !failed.isConnected, 'the error gone')
  })

  it('U10 who spent it is neither shown nor read for a viewer who does not see every caller, and not shown while the master does not say what is spent', async () => {
    const asked = (app: ReturnType<typeof openNodes>): string[] =>
      app.node.requests.filter((request) => request.includes(PATHS.spend))
    const block = (): HTMLElement | null =>
      screen.queryByRole('group', { name: 'Who spent it this month' })
    const manager = openCloud({ [PATHS.budget]: money }, 'manager')
    await within(await budgetCard()).findByRole('img', {
      name: /budget spent/,
    })
    assert.equal(block(), null)
    assert.deepEqual(asked(manager), [])
    cleanup()
    const older = openCloud({ [PATHS.budget]: { monthly: 200 } })
    await within(await budgetCard()).findByText(/Monthly budget: \$200\./)
    await until(() => asked(older).length === 1, 'the read beside the budget’s')
    assert.equal(block(), null)
  })

  it('adds a DigitalOcean pool from the large sheet', async () => {
    const add = held()
    const app = openCloud({ [`POST ${PATHS.pools}`]: add.reply })
    const card = await poolsCard()
    fireEvent.click(
      await within(card).findByRole('button', {
        name: 'Add a pool on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    within(sheet).getByText(
      'Monthly budget across pools, test machines, test storage and Device Farm: $200.',
    )
    assert.deepEqual([...sheet.querySelectorAll('legend')].map(text), [
      'Machine',
      'Browsers per machine',
      'Capacity and retirement',
    ])
    await within(sheet).findByRole('combobox', { name: 'Base image' })
    assert.equal(
      (
        within(sheet).getByRole('combobox', {
          name: 'Size',
        }) as HTMLSelectElement
      ).value,
      's-2vcpu-4gb',
    )
    // A cloud-account pool is the cloud's, and builds.
    assert.equal(
      (within(sheet).getByLabelText('Node type') as HTMLInputElement).value,
      'cloud',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder'], ''])
    }
    within(sheet).getByText(
      'Builder takes builds. Tester serves test VMs. Setup runs setup stages.',
    )
    fireEvent.change(
      within(sheet).getByLabelText('Retire builder VM after idle minutes'),
      {
        target: { value: '0' },
      },
    )
    fireEvent.change(
      within(sheet).getByLabelText('Retire builder VM after hours up'),
      {
        target: { value: '721' },
      },
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    assert.equal(
      (
        await within(sheet).findAllByText(
          'Lowercase letters, digits and dashes, up to 40.',
        )
      ).length,
      1,
    )
    within(sheet).getByText('A whole number from 1 to 1440.')
    within(sheet).getByText('A whole number from 1 to 720.')
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-big' },
    })
    fireEvent.change(within(sheet).getByLabelText('Node type'), {
      target: { value: 'linux-x86' },
    })
    setLabels(sheet, ['Setup'], 'big')
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More machines' }),
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More machines' }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'More stages' }))
    fireEvent.change(
      within(sheet).getByLabelText('Retire builder VM after idle minutes'),
      {
        target: { value: '30' },
      },
    )
    fireEvent.change(
      within(sheet).getByLabelText('Retire builder VM after hours up'),
      {
        target: { value: '48' },
      },
    )
    assert.ok(
      window.sessionStorage.getItem('mason-draft:poolLabelled:do-main:') !=
        null,
      'a draft is kept',
    )
    const button = within(sheet).getByRole('button', { name: 'Add pool' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(add.body(), {
      account: 'do-main',
      name: 'linux-big',
      type: 'linux-x86',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64',
      labels: ['setup', 'big'],
      maxNodes: 3,
      slots: 2,
      ttlMinutes: 30,
      maxHoursPerNode: 48,
    })
    const before = reads(app, PATHS.pools)
    add.answer(201, pool({ name: 'linux-big' }))
    await screen.findByText('linux-big added')
    await until(() => reads(app, PATHS.pools) > before, 'read again')
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    assert.equal(
      window.sessionStorage.getItem('mason-draft:poolLabelled:do-main:'),
      null,
      'the draft is forgotten',
    )
  })

  it('adds a NoMac pool: as many Macs as its account runs at once, for up to eight hours, no region, size or image', async () => {
    const add = held()
    openCloud({ [`POST ${PATHS.pools}`]: add.reply })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Add a pool on NoMac',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on NoMac',
    })
    within(sheet).getByText(
      'NoMac runs an Apple silicon Mac with Xcode for up to eight hours.',
    )
    assert.equal(within(sheet).queryByLabelText('Region'), null)
    assert.equal(within(sheet).queryByLabelText('Size'), null)
    assert.equal(within(sheet).queryByLabelText('Base image'), null)
    assert.equal(
      (within(sheet).getByLabelText('Name') as HTMLInputElement).value,
      'macos-cloud',
    )
    assert.equal(
      (within(sheet).getByLabelText('Node type') as HTMLInputElement).value,
      'cloud',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder'], ''])
    }
    const max = within(sheet).getByLabelText('Max machines') as HTMLInputElement
    assert.equal(max.value, '1')
    const more = within(sheet).getByRole('button', { name: 'More machines' })
    for (let i = 0; i < 9; i++) fireEvent.click(more)
    assert.equal(max.value, '10')
    assert.equal((more as HTMLButtonElement).disabled, true)
    within(sheet).getByText(
      '1–10. NoMac runs up to 10 Macs at once for this account, and its pools share them.',
    )
    const hours = within(sheet).getByLabelText(
      'Retire builder VM after hours up',
    ) as HTMLInputElement
    assert.equal(hours.value, '8')
    fireEvent.change(hours, { target: { value: '9' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await within(sheet).findByText('A whole number from 1 to 8.')
    fireEvent.change(hours, { target: { value: '6' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.deepEqual(add.body(), {
      account: 'nomac',
      name: 'macos-cloud',
      type: 'cloud',
      labels: ['builder'],
      maxNodes: 10,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 6,
    })
    add.answer(409, { error: 'A pool named macos-cloud already exists' })
    await within(sheet).findByText('A pool named macos-cloud already exists')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await discard()
  })

  it('edits a NoMac pool: one set to two stays at two until it is raised, and one above a limit that fell keeps its own', async () => {
    const edit = async (
      maxNodes: number,
      mostMacs: number | undefined,
    ): Promise<{
      sheet: HTMLElement
      max: HTMLInputElement
      more: HTMLButtonElement
      saved: () => Promise<unknown>
    }> => {
      cleanup()
      window.sessionStorage.clear()
      const put = held()
      openCloud({
        [PATHS.accounts]: [nomacAccount({ mostMacs })],
        [PATHS.pools]: [macPool({ maxNodes })],
        [`PUT ${PATHS.pools}/macos-cloud`]: put.reply,
      })
      fireEvent.click(
        await within(await poolsCard()).findByRole('button', {
          name: 'Edit macos-cloud',
        }),
      )
      const sheet = await screen.findByRole('dialog', {
        name: 'Edit macos-cloud',
      })
      const max = within(sheet).getByLabelText<HTMLInputElement>('Max machines')
      assert.equal(max.value, String(maxNodes))
      return {
        sheet,
        max,
        more: within(sheet).getByRole('button', { name: 'More machines' }),
        saved: async (): Promise<unknown> => {
          fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
          await until(() => put.body() != null, 'the saved pool')
          return (put.body() as { maxNodes: number }).maxNodes
        },
      }
    }

    const two = await edit(2, 10)
    fireEvent.click(two.more)
    assert.equal(two.max.value, '3')
    assert.equal(await two.saved(), 3)

    const above = await edit(6, 4)
    within(above.sheet).getByText(
      'NoMac now runs up to 4 Macs at once for this account, and its pools share them. This pool keeps its 6 until you lower it.',
    )
    assert.equal(above.more.disabled, true)
    fireEvent.click(
      within(above.sheet).getByRole('button', { name: 'More stages' }),
    )
    assert.equal(await above.saved(), 6)

    within((await edit(2, 1)).sheet).getByText(
      'NoMac now runs 1 Mac at a time for this account, and its pools share it. This pool keeps its 2 until you lower it.',
    )
    within((await edit(1, 1)).sheet).getByText(
      'NoMac runs 1 Mac at a time for this account, and its pools share it.',
    )
    const unknown = await edit(6, undefined)
    within(unknown.sheet).getByText(
      'NoMac has not said how many Macs this account may run at once. Mason starts no more than NoMac allows.',
    )
    fireEvent.click(unknown.more)
    assert.equal(unknown.max.value, '7')
  })

  it('swaps the help and the maximum of an open NoMac sheet when a check reads another limit', async () => {
    const check = held()
    const app = openCloud({
      [PATHS.accounts]: [nomacAccount({ mostMacs: 1 })],
      [`POST ${PATHS.accounts}/nomac/check`]: check.reply,
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Check NoMac' }))
    await until(
      () => app.node.requests.some((request) => request.endsWith('/check')),
      'the check',
    )
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Add a pool on NoMac',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on NoMac',
    })
    const more = within(sheet).getByRole<HTMLButtonElement>('button', {
      name: 'More machines',
    })
    assert.equal(more.disabled, true)
    const old = within(sheet)
      .getByText(/^NoMac runs 1 Mac/)
      .closest('.m-swap')!
    const box = old.parentElement!
    assert(box.matches('.m-resize'))
    check.answer(200, nomacAccount({ mostMacs: 10 }))
    const shown = (await within(sheet).findByText(/^1–10\. /)).closest(
      '.m-swap',
    )!
    assert.notEqual(shown, old, 'keyed by its text')
    assert.equal(shown.parentElement, box, 'in the Resize that was there')
    assert.equal(more.disabled, false)
  })

  it('M9 grows the catalog’s failure in above the Machine section, outside its grid, and the text fields become selects inside a Resize when it lands, one in use once it is left', async () => {
    const app = openCloud({
      [PATHS.catalog]: { status: 502, body: { error: 'DigitalOcean is down' } },
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Add a pool on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    const warning = await within(sheet).findByText(
      'Could not list DigitalOcean’s regions and sizes: DigitalOcean is down',
    )
    const reveal = warning.closest('.m-grow') as HTMLElement
    assert(reveal.hasAttribute('data-open'))
    const form = sheet.querySelector('form.m-stack')!
    assert.equal(reveal.parentElement, form)
    assert.equal(reveal.closest('.m-formsection__grid'), null)
    // The Machine section swaps whole inside its Resize (a keyed .m-swap).
    const swap = within(sheet)
      .getByText('Machine', { selector: 'legend' })
      .closest('.m-formsection')!.parentElement!
    assert(swap.matches('.m-swap'))
    const resize = swap.parentElement!
    assert(resize.matches('.m-resize'))
    assert.equal(reveal.nextElementSibling, resize)
    // Each field that becomes a select swaps in its own place in the grid.
    const typed = within(sheet).getByLabelText('Region')
    assert.equal(typed.tagName, 'INPUT')
    for (const label of ['Region', 'Size', 'Base image'])
      assert.equal(
        within(sheet).getByLabelText(label).closest('.m-swap')!.parentElement!
          .parentElement!.className,
        'm-formsection__grid',
      )
    app.node.set(PATHS.catalog, catalog)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Retry' }))
    act(() => typed.focus())
    fireEvent.change(typed, { target: { value: 'ny3' } })
    ;(typed as HTMLInputElement).setSelectionRange(2, 2)
    await within(sheet).findByRole('combobox', { name: 'Size' })
    within(sheet).getByRole('combobox', { name: 'Base image' })
    // The field being typed in is left alone, until it is left.
    assert.equal(document.activeElement, typed)
    assert.equal((typed as HTMLInputElement).selectionStart, 2)
    // So is one whose window is left: it is still the field in use.
    fireEvent.blur(typed)
    assert(typed.isConnected)
    fireEvent.change(typed, { target: { value: 'nyc3' } })
    act(() => within(sheet).getByLabelText('Size').focus())
    const region = within(sheet).getByRole('combobox', {
      name: 'Region',
    }) as HTMLSelectElement
    assert.equal(region.value, 'nyc3')
    // A select stays one when it is used.
    act(() => region.focus())
    assert(region.isConnected)
    assert(resize.isConnected && resize.contains(region))
    await until(() => !reveal.hasAttribute('data-open'), 'the warning closed')
    assert.equal(within(sheet).queryByText(/Could not list/), null)
  })

  it('M9 grows a failed pool save’s error in', async () => {
    openCloud({
      [`POST ${PATHS.pools}`]: {
        status: 409,
        body: { error: 'A pool named linux-big already exists' },
      },
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Add a pool on DigitalOcean',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on DigitalOcean',
    })
    await within(sheet).findByRole('combobox', { name: 'Base image' })
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-big' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    const error = await within(sheet).findByText(
      'A pool named linux-big already exists',
    )
    assert(error.closest('.m-grow[data-open]'))
  })

  it('edits a pool, which keeps its name', async () => {
    const save = held()
    const app = openCloud({ [`PUT ${PATHS.pools}/linux-cloud`]: save.reply })
    const card = await poolsCard()
    fireEvent.click(
      await within(card).findByRole('button', { name: 'Edit linux-cloud' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-cloud',
    })
    assert.equal(within(sheet).queryByLabelText('Name'), null)
    assert.equal(
      (within(sheet).getByLabelText('Max machines') as HTMLInputElement).value,
      '3',
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Fewer machines' }),
    )
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(save.body(), {
      account: 'do-main',
      name: 'linux-cloud',
      type: 'linux-x86',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64',
      labels: ['setup'],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
    })
    const before = reads(app, PATHS.pools)
    save.answer(200, pool({ maxNodes: 2 }))
    await screen.findByText('linux-cloud saved')
    await until(() => reads(app, PATHS.pools) > before, 'read again')
  })

  it('takes up its own draft after a reload, and none an older version left with other fields', async () => {
    const older = 'mason-draft:pool:do-main:linux-cloud'
    const host = 'mason-draft:host:do-main'
    window.sessionStorage.setItem(
      older,
      JSON.stringify({ labels: 'setup gpu', maxNodes: 5 }),
    )
    window.sessionStorage.setItem(host, JSON.stringify({ name: 'mason' }))
    const edit = async (): Promise<HTMLElement> => {
      openCloud({})
      fireEvent.click(
        await within(await poolsCard()).findByRole('button', {
          name: 'Edit linux-cloud',
        }),
      )
      return await screen.findByRole('dialog', { name: 'Edit linux-cloud' })
    }
    const shown = (sheet: HTMLElement): unknown => {
      const { on, other } = labelsShown(sheet)
      const max = within(sheet).getByLabelText('Max machines')
      return [on, other, (max as HTMLInputElement).value]
    }
    const first = await edit()
    assert.deepEqual(shown(first), [['Setup'], '', '3'])
    setLabels(first, ['Setup'], 'gpu')
    fireEvent.click(
      within(first).getByRole('button', { name: 'More machines' }),
    )
    cleanup()
    const again = await edit()
    assert.deepEqual(shown(again), [['Setup'], 'gpu', '4'])
    // Put back, nothing is left to discard: Cancel closes at once.
    setLabels(again, ['Setup'], '')
    fireEvent.click(
      within(again).getByRole('button', { name: 'Fewer machines' }),
    )
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    assert.equal(
      window.sessionStorage.getItem(host),
      JSON.stringify({ name: 'mason' }),
      'another sheet’s draft stays',
    )
  })

  it('removes a pool after a tier-2 confirm, and keeps a refusal inline', async () => {
    const remove = held()
    const app = openCloud({
      [`DELETE ${PATHS.pools}/linux-cloud`]: remove.reply,
    })
    const card = await poolsCard()
    fireEvent.click(
      await within(card).findByRole('button', { name: 'Remove linux-cloud' }),
    )
    const alert = await screen.findByRole('alertdialog', {
      name: 'Remove the pool linux-cloud?',
    })
    within(alert).getByText(
      'Its 1 machine retire: each finishes its current stage and is destroyed. Stages that ask for linux-x86 wait for another node.',
    )
    assert.equal(within(alert).queryByRole('textbox'), null, 'no typing')
    const confirm = within(alert).getByRole('button', { name: 'Remove' })
    assert.ok(confirm.className.includes('m-btn--danger-filled'))
    fireEvent.click(confirm)
    await until(
      () => app.node.requests.includes(`DELETE ${PATHS.pools}/linux-cloud`),
      'the request',
    )
    const before = reads(app, PATHS.pools)
    remove.answer(200, null)
    await screen.findByText('linux-cloud removed')
    await until(() => reads(app, PATHS.pools) > before, 'read again')
    cleanup()
    openCloud({
      [`DELETE ${PATHS.pools}/linux-cloud`]: {
        status: 404,
        body: { error: 'No pool named linux-cloud' },
      },
    })
    const again = await poolsCard()
    fireEvent.click(
      await within(again).findByRole('button', { name: 'Remove linux-cloud' }),
    )
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove',
      }),
    )
    await within(again).findByText('No pool named linux-cloud')
    fireEvent.click(
      within(again).getByRole('button', { name: 'Remove linux-cloud' }),
    )
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel',
      }),
    )
    await until(() => screen.queryByRole('alertdialog') == null, 'cancelled')
  })

  it('shows the accounts’ cards while the VM hosts are still read, and the hosts’ once they land', async () => {
    const hosts = held()
    openCloud({
      [PATHS.pools]: [
        pool(),
        pool({ name: 'own', account: 'host:fp-macmini' }),
      ],
      [PATHS.vmHosts]: hosts.reply,
    })
    const card = await poolsCard()
    await within(card).findByText('linux-cloud')
    within(card).getByLabelText('Loading the VM hosts')
    assert.equal(within(card).queryByText('own'), null)
    assert.equal(within(card).queryByText(/host:fp-macmini/), null)
    await act(async () => {
      hosts.answer(200, [macHost()])
      await Promise.resolve()
    })
    await within(card).findByText('own')
    assert.equal(within(card).queryByText(/host:fp-macmini/), null)
  })

  it('says there is no account, loads and fails with Retry, each read in its own place', async () => {
    openCloud({ [PATHS.pools]: [], [PATHS.accounts]: [] })
    const card = await poolsCard()
    await within(card).findByText('No cloud accounts yet.')
    assert.deepEqual(sections(card), [])
    cleanup()
    openCloud({ [PATHS.pools]: pending })
    const waiting = await provider('DigitalOcean')
    within(waiting).getByText('Its key was entered', { exact: false })
    within(waiting).getByLabelText('Loading the pools')
    cleanup()
    const app = openCloud({
      [PATHS.pools]: { status: 500, body: { error: 'Down' } },
      [PATHS.budget]: { status: 500, body: { error: 'No budget' } },
      [PATHS.accounts]: [doAccount()],
    })
    const failed = await poolsCard()
    // The account's own facts show all the same.
    within(await provider('DigitalOcean')).getByText('Not checked yet.')
    await within(failed).findByText(/The pools could not be read: Down/)
    await within(failed).findByText(/The budget could not be read: No budget/)
    app.node.set(PATHS.pools, [pool()])
    app.node.set(PATHS.budget, { monthly: 300 })
    for (const retry of within(failed).getAllByRole('button', {
      name: 'Retry',
    }))
      fireEvent.click(retry)
    await within(failed).findByText('linux-cloud')
    await within(failed).findByText('Monthly budget: $300.')
    await within(failed).findByRole('button', {
      name: 'Add a pool on DigitalOcean',
    })
  })

  it('offers no pool on an AWS account', async () => {
    const aws = doAccount({
      id: 'df',
      name: 'Device Farm',
      provider: 'aws',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      region: 'us-west-2',
      deviceFarmProject: 'mason',
    })
    const app = openCloud({
      [PATHS.accounts]: [doAccount(), nomacAccount(), aws],
    })
    const card = await poolsCard()
    await within(card).findByRole('button', {
      name: 'Add a pool on DigitalOcean',
    })
    within(card).getByRole('button', { name: 'Add a pool on NoMac' })
    assert.equal(
      within(card).queryByRole('button', { name: 'Add a pool on Device Farm' }),
      null,
    )
    assert(
      app.node.requests.every((request) => !request.includes('/accounts/df/')),
      app.node.requests.join('\n'),
    )
    cleanup()
    const only = openCloud({ [PATHS.accounts]: [aws] })
    const alone = await poolsCard()
    await within(alone).findByText('Device Farm')
    assert.equal(
      within(alone).queryByRole('button', { name: /Add a pool on/ }),
      null,
    )
    assert(only.node.requests.every((request) => !request.includes('/df/')))
  })

  it('keeps a stored pool value the catalog no longer lists', async () => {
    openCloud({ [PATHS.pools]: [pool({ size: 's-old' }), macPool()] })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Edit linux-cloud',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-cloud',
    })
    const size = (await within(sheet).findByRole('combobox', {
      name: 'Size',
    })) as HTMLSelectElement
    assert.equal(size.value, 's-old')
    assert.equal(size.options[0]!.text, 's-old')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
  })
})

describe('Pools on VM hosts', () => {
  const hosts = { [PATHS.vmHosts]: [macHost(), proxmoxHost()] }

  /** The sheet Add a pool on a host opens. */
  const openSheet = async (name: string): Promise<HTMLElement> => {
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: `Add a pool on ${name}`,
      }),
    )
    return await screen.findByRole('dialog', { name: `Add a pool on ${name}` })
  }

  const field = (sheet: HTMLElement, label: string): HTMLInputElement =>
    within(sheet).getByRole('textbox', { name: label }) as HTMLInputElement

  /**
   * A host being set up from the sheet: its setup's output in one Resize
   * holding a stack, a child of the form's stack, and the Machine and the
   * Capacity and retirement sections each in a Resize.
   */
  const hostSheetResizes = (
    sheet: HTMLElement,
    setupTitle: string,
  ): HTMLElement[] => {
    const form = sheet.querySelector('form.m-stack')!
    const setup = within(sheet).getByText(setupTitle).closest('.m-resize')!
    assert.equal(setup.parentElement, form)
    assert(setup.firstElementChild!.matches('div.m-stack'))
    const sections = ['Machine', 'Capacity and retirement'].map((legend) => {
      // The Machine section sits in its Resize's keyed .m-swap.
      const resize = within(sheet)
        .getByText(legend, { selector: 'legend' })
        .closest('.m-formsection')!
        .closest<HTMLElement>('.m-resize')!
      assert(resize.matches('.m-resize'), legend)
      assert.equal(resize.parentElement, form, legend)
      return resize
    })
    assert.equal(within(sheet).queryByLabelText('Max machines'), null)
    return [setup as HTMLElement, ...sections]
  }

  /** The same Resizes, now holding the ready host's fields. */
  const keptResizes = (
    sheet: HTMLElement,
    resizes: HTMLElement[],
    note: string,
  ): void => {
    for (const resize of resizes) assert(resize.isConnected)
    const [, machine, capacity] = resizes
    assert.equal(within(sheet).queryByText(new RegExp(`^${note}`)), null)
    assert(machine!.contains(field(sheet, 'vCPUs')))
    assert(capacity!.contains(within(sheet).getByLabelText('Max machines')))
  }

  const helpOf = (input: HTMLElement): string =>
    (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim()

  it('U7.1 offers Add a pool on each Mac and Proxmox node after the accounts, and summarizes their pools', async () => {
    openCloud({
      ...hosts,
      [PATHS.pools]: [pool(), localPool(), proxmoxPool()],
    })
    const card = await poolsCard()
    await within(card).findByRole('button', { name: 'Add a pool on macmini' })
    assert.deepEqual(
      within(card)
        .getAllByRole('button', { name: /^Add a pool on / })
        .map((button) => button.getAttribute('aria-label')),
      [
        'Add a pool on DigitalOcean',
        'Add a pool on NoMac',
        'Add a pool on macmini',
        'Add a pool on lanpve2',
      ],
    )
    const local = row(card, 'linux-local')
    within(local).getByText(
      'linux-arm64 · 2 vCPU · 2 GB · 20 GB · Ubuntu · setup',
    )
    // A VM's address is the master's way to it, not an address to use.
    assert.equal(within(local).queryByText(/^vm:/), null)
    within(local).getByRole('button', { name: 'Screen sharing 4' })
    // A machine still being made has no screen to share yet.
    assert.equal(
      within(local).queryByRole('button', { name: 'Screen sharing 5' }),
      null,
    )
    within(row(card, 'pve-local')).getByText(
      'linux-x64 · 2 vCPU · 4 GB · 30 GB · Ubuntu 24.04 · setup',
    )
    // A cloud pool's machines show their addresses and offer no Screen sharing.
    const cloud = row(card, 'linux-cloud')
    within(cloud).getByText('164.92.1.18')
    assert.equal(
      within(cloud).queryByRole('button', { name: /Screen sharing/ }),
      null,
    )
  })

  it('U7.2 marks a pool whose host is offline, and one whose host is gone cannot be edited', async () => {
    openCloud({
      [PATHS.vmHosts]: [macHost({ online: false })],
      [PATHS.pools]: [localPool(), proxmoxPool()],
    })
    const card = await poolsCard()
    const offline = await within(card).findByText('macmini offline')
    assert(offline.closest('.m-row')!.matches('.m-resize > .m-arrive'))
    await within(card).findByText('pve-local')
    const gone = row(card, 'pve-local')
    within(gone).getByText('linux-x64 · 2 vCPU · 4 GB · 30 GB · 109 · setup')
    const edit = within(gone).getByRole('button', {
      name: 'Edit pve-local',
    }) as HTMLButtonElement
    assert.equal(edit.disabled, true)
    assert.equal(edit.title, 'Its VM host is gone')
    fireEvent.click(
      within(card).getByRole('button', { name: 'Edit linux-local' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-local',
    })
    within(sheet).getByText(
      'macmini is offline: this is what it last reported, and its pools make no machines until it is back.',
    )
  })

  it('U7.3 adds a Linux pool on a Mac: no region, steppers to its cores and memory, storage in tens', async () => {
    const add = held()
    const app = openCloud({ ...hosts, [`POST ${PATHS.pools}`]: add.reply })
    const sheet = await openSheet('macmini')
    within(sheet).getByText(
      'Machines in this pool are VMs on this Mac: they cost nothing and count toward no budget.',
    )
    assert.equal(within(sheet).queryByText(/Monthly budget/), null)
    assert.equal(within(sheet).queryByLabelText('Region'), null)
    assert.equal(within(sheet).queryByLabelText('Size'), null)
    // A VM host's pool is the cluster's own hardware: it builds and runs setup.
    assert.equal(field(sheet, 'Node type').value, 'on-prem')
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder', 'Setup'], ''])
    }
    assert.deepEqual([...sheet.querySelectorAll('legend')].map(text), [
      'Machine',
      'Browsers per machine',
      'Capacity and retirement',
    ])
    const image = within(sheet).getByRole('combobox', {
      name: 'Base image',
    }) as HTMLSelectElement
    assert.equal(image.value, 'ubuntu')
    assert.deepEqual(
      [...image.querySelectorAll('optgroup')].map((group) => [
        group.label,
        [...group.querySelectorAll('option')].map(text),
      ]),
      [
        ['Linux ARM64', ['Ubuntu']],
        ['macOS', ['macOS Tahoe', 'macOS Sequoia (downloads when first used)']],
      ],
    )
    const cpus = field(sheet, 'vCPUs')
    assert.equal(cpus.value, '2')
    assert.equal(helpOf(cpus), '1–10, the Mac’s cores.')
    fireEvent.change(cpus, { target: { value: '99' } })
    fireEvent.blur(cpus)
    assert.equal(cpus.value, '10')
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'More vCPUs',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    fireEvent.change(cpus, { target: { value: '4' } })
    fireEvent.blur(cpus)
    const memory = field(sheet, 'Memory (GB)')
    assert.equal(memory.value, '2')
    assert.equal(
      helpOf(memory),
      'Up to 58 GB: 6 GB is kept for the host, Mason and the VMs already running.',
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More GB of memory' }),
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More GB of memory' }),
    )
    assert.equal(memory.value, '4')
    const disk = field(sheet, 'Storage (GB)')
    assert.equal(disk.value, '20')
    assert.equal(helpOf(disk), '20–210, in tens: 212 GB is free.')
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'Fewer GB of storage',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More GB of storage' }),
    )
    assert.equal(disk.value, '30')
    fireEvent.change(disk, { target: { value: '35' } })
    fireEvent.blur(disk)
    assert.equal(disk.value, '40')
    const max = field(sheet, 'Max machines')
    assert.equal(
      helpOf(max),
      'Spin up no more than this many at once. This host has room for 2 of these at once.',
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'More machines' }),
    )
    fireEvent.change(field(sheet, 'Name'), {
      target: { value: 'linux-local' },
    })
    fireEvent.change(field(sheet, 'Node type'), {
      target: { value: 'linux-arm64' },
    })
    const button = within(sheet).getByRole('button', { name: 'Add pool' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(add.body(), {
      account: 'host:fp-macmini',
      name: 'linux-local',
      type: 'linux-arm64',
      image: 'ubuntu',
      cpus: 4,
      memoryGb: 4,
      diskGb: 40,
      labels: ['builder', 'setup'],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
    })
    const before = reads(app, PATHS.pools)
    add.answer(201, localPool())
    await screen.findByText('linux-local added')
    await until(() => reads(app, PATHS.pools) > before, 'read again')
  })

  it('U1 both sheets save a maximum of 200, and neither says a most', async () => {
    const add = held()
    openCloud({ ...hosts, [`POST ${PATHS.pools}`]: add.reply })
    const sheet = await openSheet('macmini')
    const max = field(sheet, 'Max machines')
    fireEvent.change(max, { target: { value: '200' } })
    fireEvent.blur(max)
    assert.equal(max.value, '200')
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'More machines',
        }) as HTMLButtonElement
      ).disabled,
      false,
    )
    fireEvent.change(field(sheet, 'Name'), { target: { value: 'many' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.equal((add.body() as { maxNodes: number }).maxNodes, 200)
    add.answer(201, localPool({ name: 'many', maxNodes: 200 }))
    await screen.findByText('many added')
    cleanup()

    const paid = held()
    openCloud({ [`POST ${PATHS.pools}`]: paid.reply })
    const droplets = await openSheet('DigitalOcean')
    const most = field(droplets, 'Max machines')
    assert.equal(helpOf(most), 'Spin up no more than this many at once.')
    fireEvent.change(most, { target: { value: '200' } })
    fireEvent.change(field(droplets, 'Name'), { target: { value: 'many' } })
    fireEvent.click(within(droplets).getByRole('button', { name: 'Add pool' }))
    await until(() => paid.body() != null, 'the request')
    assert.equal((paid.body() as { maxNodes: number }).maxNodes, 200)
    paid.answer(201, pool({ name: 'many', maxNodes: 200 }))
    await screen.findByText('many added')
  })

  it('U7.4 a macOS image raises storage to its own, vCPUs and memory to the 2 and 4 GB Tart runs it with, and caps Max machines at two', async () => {
    const add = held()
    openCloud({ ...hosts, [`POST ${PATHS.pools}`]: add.reply })
    const sheet = await openSheet('macmini')
    for (let n = 0; n < 4; n++)
      fireEvent.click(
        within(sheet).getByRole('button', { name: 'More machines' }),
      )
    assert.equal(field(sheet, 'Max machines').value, '5')
    // Each help is keyed by its text in a Resize, so another image's fades in over it.
    const helps = (): Element[] =>
      ['vCPUs', 'Memory (GB)', 'Storage (GB)', 'Max machines'].map((name) => {
        const swap = document
          .getElementById(
            field(sheet, name).getAttribute('aria-describedby') ?? '',
          )!
          .querySelector(':scope > .m-resize > .m-swap')
        assert(swap != null, name)
        return swap
      })
    const linux = helps()
    fireEvent.change(
      within(sheet).getByRole('combobox', { name: 'Base image' }),
      {
        target: { value: 'macos-tahoe-base' },
      },
    )
    helps().forEach((swap, n) => assert.notEqual(swap, linux[n]))
    const disk = field(sheet, 'Storage (GB)')
    assert.equal(disk.value, '50')
    assert.equal(helpOf(disk), '50–210, in tens: 212 GB is free.')
    const memory = field(sheet, 'Memory (GB)')
    assert.equal(memory.value, '4')
    assert.match(helpOf(memory), /^4–\d+ GB, macOS needing 4 at the least: /)
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'Fewer GB of memory',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    const cpus = field(sheet, 'vCPUs')
    assert.equal(cpus.value, '2')
    assert.match(
      helpOf(cpus),
      /^2–\d+, the Mac’s cores; macOS runs on 2 at the least\.$/,
    )
    const max = field(sheet, 'Max machines')
    assert.equal(max.value, '2')
    assert.equal(
      helpOf(max),
      '1–2. This host runs 2 of these at once; a Mac runs at most two macOS VMs.',
    )
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'More machines',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    fireEvent.change(field(sheet, 'Name'), { target: { value: 'mac-local' } })
    fireEvent.change(field(sheet, 'Node type'), {
      target: { value: 'macos-arm64' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.deepEqual(add.body(), {
      account: 'host:fp-macmini',
      name: 'mac-local',
      type: 'macos-arm64',
      image: 'macos-tahoe-base',
      cpus: 2,
      memoryGb: 4,
      diskGb: 50,
      labels: ['builder', 'setup'],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
    })
    add.answer(201, localPool({ name: 'mac-local' }))
    await screen.findByText('mac-local added')
  })

  it('U7.4b an 8 GB Mac offers no macOS image, and says why', async () => {
    openCloud({
      [PATHS.vmHosts]: [macHost({ facts: tartFacts({ subscribableGb: 2 }) })],
    })
    const sheet = await openSheet('macmini')
    const picker = within(sheet).getByRole('combobox', {
      name: 'Base image',
    }) as HTMLSelectElement
    assert.equal(picker.value, 'ubuntu')
    const macos = [...picker.options].filter(
      (option) => option.parentElement?.getAttribute('label') === 'macOS',
    )
    assert.ok(macos.length > 0)
    for (const option of macos) {
      assert.equal(option.disabled, true)
      assert.match(
        option.textContent ?? '',
        / \(this Mac has 2 GB for VMs; macOS needs 4\)$/,
      )
    }
    const memory = field(sheet, 'Memory (GB)')
    assert.match(helpOf(memory), /^Up to 2 GB: /)
  })

  it('U7.5 installs Tart, Homebrew first, from the banner, then offers the Mac’s images', async () => {
    const install = held()
    const bare = macHost({
      facts: tartFacts({ tartVersion: null, brew: false, images: [] }),
    })
    const app = openCloud({
      [PATHS.vmHosts]: [bare],
      [`POST ${PATHS.vmHosts}/fp-macmini/tart`]: install.reply,
    })
    const sheet = await openSheet('macmini')
    within(sheet).getByText('Install Tart on macmini')
    within(sheet).getByText(
      'Pools on this Mac run as Tart VMs. Mason installs Homebrew first, then Tart; it takes a few minutes.',
    )
    const resizes = hostSheetResizes(sheet, 'Install Tart on macmini')
    within(sheet).getByText(
      'Install Tart above to choose this pool’s image and size.',
    )
    assert.equal(within(sheet).queryByLabelText('Base image'), null)
    assert.equal(within(sheet).queryByLabelText('vCPUs'), null)
    assert.equal(within(sheet).queryByLabelText('Max machines'), null)
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'Add pool',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    const button = within(sheet).getByRole('button', { name: 'Install Tart' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    const before = reads(app, PATHS.vmHosts)
    const banner = within(sheet)
      .getByText('Install Tart on macmini')
      .closest('.m-grow')!
    assert(banner.hasAttribute('data-open'))
    // Typing goes on in the Name field while the section swaps.
    const name = field(sheet, 'Name')
    name.focus()
    const stages = field(sheet, 'Stages per machine')
    install.answer(200, {
      ok: true,
      log: '==> Installing tart',
      facts: tartFacts(),
    })
    await screen.findByText('Tart installed on macmini')
    await until(() => reads(app, PATHS.vmHosts) > before, 'read again')
    assert.equal(within(sheet).queryByText('Install Tart on macmini'), null)
    assert(banner.isConnected && !banner.hasAttribute('data-open'))
    assert.equal(document.activeElement, name)
    assert.equal(field(sheet, 'Name'), name)
    assert.equal(field(sheet, 'Stages per machine'), stages)
    keptResizes(sheet, resizes, 'Install Tart above')
    assert.equal(
      (
        within(sheet).getByRole('combobox', {
          name: 'Base image',
        }) as HTMLSelectElement
      ).value,
      'ubuntu',
    )
    assert.equal(field(sheet, 'Storage (GB)').value, '20')
    assert.equal(
      (
        within(sheet).getByRole('button', {
          name: 'Add pool',
        }) as HTMLButtonElement
      ).disabled,
      false,
    )
  })

  it('U7.6 keeps a failed Tart install’s error and log, and offers no install offline or without nodes.change', async () => {
    const bare = macHost({ facts: tartFacts({ tartVersion: null }) })
    openCloud({
      [PATHS.vmHosts]: [bare],
      [`POST ${PATHS.vmHosts}/fp-macmini/tart`]: {
        ok: false,
        error: 'brew install tart failed (exit 1)',
        log: '==> Fetching tart\nError: no network',
      },
    })
    let sheet = await openSheet('macmini')
    within(sheet).getByText(
      'Pools on this Mac run as Tart VMs. Mason installs Tart with Homebrew; it takes a minute or two.',
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Install Tart' }))
    await within(sheet).findByText('brew install tart failed (exit 1)')
    assert.match(
      text(within(sheet).getByLabelText('The install log')),
      /Error: no network/,
    )
    cleanup()
    openCloud({ [PATHS.vmHosts]: [{ ...bare, online: false }] })
    sheet = await openSheet('macmini')
    const install = within(sheet).getByRole('button', {
      name: 'Install Tart',
    }) as HTMLButtonElement
    assert.equal(install.disabled, true)
    assert.equal(install.title, 'macmini is offline')
    cleanup()
    openCloudWithout(['nodes.change'], { [PATHS.vmHosts]: [bare] })
    sheet = await openSheet('macmini')
    within(sheet).getByText(/A manager who can change nodes installs it\./)
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Install Tart' }),
      null,
    )
  })

  it('U7.7 sets up Proxmox on the storage and bridge chosen, and shows what it did', async () => {
    const setUp = held()
    const fresh = proxmoxHost({
      facts: proxmoxFacts({
        setUp: false,
        storage: null,
        bridge: null,
        images: [],
      }),
    })
    openCloud({
      [PATHS.vmHosts]: [fresh],
      [`POST ${PATHS.vmHosts}/fp-lanpve2/proxmox`]: setUp.reply,
    })
    const sheet = await openSheet('lanpve2')
    within(sheet).getByText('Set up Proxmox on lanpve2')
    const resizes = hostSheetResizes(sheet, 'Set up Proxmox on lanpve2')
    within(sheet).getByText(
      'Set up Proxmox above to choose this pool’s template and size.',
    )
    // Its fields are a section of the sheet's grid, like Machine's.
    const setup = within(sheet).getByRole('group', { name: 'Proxmox setup' })
    assert(setup.querySelector('.m-formsection__grid') != null)
    const storage = within(setup).getByRole('combobox', {
      name: 'VM storage',
    }) as HTMLSelectElement
    // Only storages that hold VM disks.
    assert.deepEqual([...storage.options].map(text), [
      'local-zfs (zfspool, 512 GB free)',
      'tank (zfspool, 3000 GB free)',
    ])
    const bridge = within(sheet).getByRole('combobox', {
      name: 'Network bridge',
    }) as HTMLSelectElement
    assert.deepEqual([...bridge.options].map(text), ['vmbr0', 'vmbr1'])
    fireEvent.change(storage, { target: { value: 'tank' } })
    fireEvent.change(bridge, { target: { value: 'vmbr1' } })
    const button = within(sheet).getByRole('button', {
      name: 'Set up Proxmox',
    })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(setUp.body(), { storage: 'tank', bridge: 'vmbr1' })
    setUp.answer(200, {
      ok: true,
      steps: ['Made the user mason@pve', 'Made the pool mason'],
      facts: proxmoxFacts({ storage: 'tank', bridge: 'vmbr1', images: [] }),
    })
    await screen.findByText('lanpve2 is set up')
    assert.deepEqual(
      [
        ...within(sheet)
          .getByLabelText('What setup did')
          .querySelectorAll('li'),
      ].map(text),
      ['Made the user mason@pve', 'Made the pool mason'],
    )
    within(sheet).getByText('lanpve2 has no Mason template yet: add one below.')
    keptResizes(sheet, resizes, 'Set up Proxmox above')
    fireEvent.change(field(sheet, 'Name'), { target: { value: 'pve-local' } })
    fireEvent.change(field(sheet, 'Node type'), {
      target: { value: 'linux-x64' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    const missing = await within(sheet).findByText('Choose a base image.')
    // It grows in under what says there is none, as a field's error does.
    const grown = missing.closest('.m-grow')
    assert(grown?.hasAttribute('data-open') === true)
    assert.match(
      text(grown.previousElementSibling!),
      /^lanpve2 has no Mason template yet/,
    )
  })

  it('U7.8 keeps a failed setup’s steps and error', async () => {
    openCloud({
      [PATHS.vmHosts]: [
        proxmoxHost({ facts: proxmoxFacts({ setUp: false, images: [] }) }),
      ],
      [`POST ${PATHS.vmHosts}/fp-lanpve2/proxmox`]: {
        ok: false,
        error: 'The token was refused',
        steps: ['Made the user mason@pve'],
      },
    })
    const sheet = await openSheet('lanpve2')
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Set up Proxmox' }),
    )
    await within(sheet).findByText('The token was refused')
    within(sheet).getByText('Made the user mason@pve')
    within(sheet).getByText('Set up Proxmox on lanpve2')
  })

  it('U7.9 a Proxmox node’s sheet: templates, Add template with its progress, steppers to its free capacity', async () => {
    const make = held()
    const add = held()
    openCloud({
      ...hosts,
      [`POST ${PATHS.vmHosts}/fp-lanpve2/templates`]: make.reply,
      [`POST ${PATHS.pools}`]: add.reply,
    })
    const sheet = await openSheet('lanpve2')
    assert.equal(within(sheet).queryByText(/Set up Proxmox/), null)
    const image = within(sheet).getByRole('combobox', {
      name: 'Base image',
    }) as HTMLSelectElement
    assert.deepEqual([...image.options].map(text), ['Ubuntu 24.04'])
    assert.equal(image.querySelector('optgroup'), null)
    const cpus = field(sheet, 'vCPUs')
    assert.equal(
      helpOf(cpus),
      '1–10: the node’s 16 cores less what its other VMs hold.',
    )
    fireEvent.change(cpus, { target: { value: '12' } })
    fireEvent.blur(cpus)
    assert.equal(cpus.value, '10')
    assert.equal(
      helpOf(field(sheet, 'Memory (GB)')),
      'Up to 30 GB: 34 GB is kept for the host, Mason, the ZFS cache and the VMs already running.',
    )
    const disk = field(sheet, 'Storage (GB)')
    assert.equal(disk.value, '10')
    assert.equal(helpOf(disk), '10–510, in tens: 512 GB is free on local-zfs.')
    fireEvent.change(disk, { target: { value: '999' } })
    fireEvent.blur(disk)
    assert.equal(disk.value, '510')
    assert.equal(
      helpOf(field(sheet, 'Max machines')),
      'Spin up no more than this many at once. This host has room for 1 of these at once.',
    )
    const distro = within(sheet).getByRole('combobox', {
      name: 'Add template',
    }) as HTMLSelectElement
    // Only what the node lacks.
    assert.deepEqual([...distro.options].map(text), ['Debian 13'])
    const button = within(sheet).getByRole('button', { name: 'Add template' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(make.body(), { distro: 'debian-13' })
    const making = within(sheet)
      .getByText(
        'Making the Debian 13 template on lanpve2: downloading its cloud image can take a few minutes.',
      )
      .closest('.m-formsection__grid > .m-grow')!
    assert(making.hasAttribute('data-open'))
    assert(making.parentElement!.matches('.m-formsection__grid--rows'))
    const made = proxmoxFacts()
    make.answer(200, {
      ok: true,
      steps: ['Downloaded trixie', 'Made template 110'],
      facts: proxmoxFacts({
        images: [
          ...made.images,
          {
            id: '110',
            label: 'Debian 13',
            os: 'linux',
            ref: 'mason-debian-13',
            minDiskGb: 3,
            pulled: true,
          },
        ],
        distros: made.distros.map((entry) => ({ ...entry, made: true })),
      }),
    })
    await screen.findByText('Debian 13 template made on lanpve2')
    // The section no longer offers Add template; its other fields stayed.
    assert.equal(within(sheet).getByLabelText('Base image'), image)
    const images = image
    assert.deepEqual([...images.options].map(text), [
      'Ubuntu 24.04',
      'Debian 13',
    ])
    within(sheet).getByText('Made template 110')
    assert.equal(
      within(sheet).queryByRole('combobox', { name: 'Add template' }),
      null,
    )
    fireEvent.change(images, { target: { value: '110' } })
    fireEvent.change(field(sheet, 'Name'), { target: { value: 'pve-local' } })
    fireEvent.change(field(sheet, 'Node type'), {
      target: { value: 'linux-x64' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.deepEqual(add.body(), {
      account: 'host:fp-lanpve2',
      name: 'pve-local',
      type: 'linux-x64',
      image: '110',
      cpus: 10,
      memoryGb: 2,
      diskGb: 510,
      labels: ['builder', 'setup'],
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
    })
  })

  it('U7.10 a failed Add template keeps its error; without nodes.change there is none', async () => {
    openCloud({
      ...hosts,
      [`POST ${PATHS.vmHosts}/fp-lanpve2/templates`]: {
        ok: false,
        error: 'The download failed',
        steps: [],
      },
    })
    let sheet = await openSheet('lanpve2')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add template' }))
    await within(sheet).findByText('The download failed')
    cleanup()
    openCloudWithout(['nodes.change'], hosts)
    sheet = await openSheet('lanpve2')
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Add template' }),
      null,
    )
  })

  it('U7.10 a template made, first, last or neither, leaves what is typed in each field, and focus, where it was', async () => {
    const all = proxmoxFacts()
    const distros = (made: boolean): typeof all.distros =>
      all.distros.map((distro) => ({ ...distro, made }))
    const none = proxmoxFacts({ images: [], distros: distros(false) })
    const every = proxmoxFacts({ distros: distros(true) })
    for (const [start, end] of [
      [none, all],
      [all, every],
    ] as const)
      for (const label of [
        'Name',
        'Node type',
        'vCPUs',
        'Memory (GB)',
        'Storage (GB)',
        'Stages per machine',
      ]) {
        const make = held()
        openCloud({
          [PATHS.vmHosts]: [proxmoxHost({ facts: start })],
          [`POST ${PATHS.vmHosts}/fp-lanpve2/templates`]: make.reply,
        })
        const sheet = await openSheet('lanpve2')
        const button = within(sheet).getByRole('button', {
          name: 'Add template',
        })
        fireEvent.click(button)
        await until(() => isBusy(button), 'the busy button')
        const typed = field(sheet, label)
        act(() => typed.focus())
        fireEvent.change(typed, { target: { value: '5' } })
        typed.setSelectionRange(0, 0)
        make.answer(200, { ok: true, steps: ['Made it'], facts: end })
        await within(sheet).findByText('Made it')
        assert.equal(document.activeElement, typed, label)
        assert.equal(field(sheet, label), typed, label)
        assert.deepEqual([typed.value, typed.selectionStart], ['5', 0], label)
        cleanup()
        window.sessionStorage.clear()
      }
  })

  it('U7.10 what Add template did, or why it failed, is not kept for the next opening when it comes after the sheet closed', async () => {
    for (const answer of [
      { ok: false, error: 'The download failed', steps: ['Asked'] },
      { ok: true, steps: ['Asked'], facts: proxmoxFacts() },
    ]) {
      const make = held()
      openCloud({
        ...hosts,
        [`POST ${PATHS.vmHosts}/fp-lanpve2/templates`]: make.reply,
      })
      const sheet = await openSheet('lanpve2')
      const button = within(sheet).getByRole('button', {
        name: 'Add template',
      })
      fireEvent.click(button)
      await until(() => isBusy(button), 'the busy button')
      fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
      await until(() => screen.queryByRole('dialog') == null, 'closed')
      await act(async () => {
        make.answer(200, answer)
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      const again = await openSheet('lanpve2')
      assert.equal(within(again).queryByText('Asked'), null)
      assert.equal(within(again).queryByText('The download failed'), null)
      cleanup()
    }
  })

  it('U7.11 edits a host pool with its size, which keeps its name', async () => {
    const save = held()
    openCloud({
      ...hosts,
      [PATHS.pools]: [localPool()],
      [`PUT ${PATHS.pools}/linux-local`]: save.reply,
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Edit linux-local',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-local',
    })
    assert.equal(within(sheet).queryByLabelText('Name'), null)
    assert.equal(field(sheet, 'Max machines').value, '2')
    fireEvent.click(within(sheet).getByRole('button', { name: 'More vCPUs' }))
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(save.body(), {
      account: 'host:fp-macmini',
      name: 'linux-local',
      type: 'linux-arm64',
      image: 'ubuntu',
      cpus: 3,
      memoryGb: 2,
      diskGb: 20,
      labels: ['setup'],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
    })
    save.answer(200, localPool({ cpus: 3 }))
    await screen.findByText('linux-local saved')
  })

  it('U7.15 saves a host pool bigger than its host now has free with the size it has', async () => {
    const save = held()
    const big = localPool({ cpus: 12, memoryGb: 4, diskGb: 300 })
    openCloud({
      ...hosts,
      [PATHS.pools]: [big],
      [`PUT ${PATHS.pools}/linux-local`]: save.reply,
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Edit linux-local',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-local',
    })
    // macmini has 10 cores and 212 GB free; the pool keeps its 12 and 300.
    assert.equal(field(sheet, 'vCPUs').value, '12')
    assert.equal(field(sheet, 'Storage (GB)').value, '300')
    fireEvent.change(field(sheet, 'Retire builder VM after idle minutes'), {
      target: { value: '30' },
    })
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    const body = save.body() as Record<string, unknown>
    assert.deepEqual(
      [body.cpus, body.memoryGb, body.diskGb, body.ttlMinutes],
      [12, 4, 300, 30],
    )
    save.answer(200, big)
    await screen.findByText('linux-local saved')
  })

  it('U7.12 Screen sharing shows the command that opens a pool machine’s screen; only for managers who change nodes', async () => {
    openCloud({ ...hosts, [PATHS.pools]: [localPool()] })
    const card = await poolsCard()
    const share = await within(card).findByRole('button', {
      name: 'Screen sharing 4',
    })
    // Its icon alone, named and titled by the machine, as on a public
    // pool's rows (U5.7), so every machine row has the same button.
    assert(share.matches('.m-btn--icon'))
    assert.equal(share.getAttribute('title'), 'Screen sharing 4')
    assert(!share.textContent!.includes('Screen sharing'))
    fireEvent.click(share)
    const sheet = await screen.findByRole('dialog', {
      name: 'Screen sharing 4',
    })
    within(sheet).getByText('mason pools vnc linux-local 4')
    within(sheet).getByRole('button', {
      name: 'Copy: the Screen sharing command',
    })
    within(sheet).getByText(
      /Screen Sharing shows the mason-pool-ab-linux-local-4 screen/,
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    cleanup()
    openCloudWithout(['nodes.change'], {
      ...hosts,
      [PATHS.pools]: [localPool()],
    })
    const without = await poolsCard()
    await within(without).findByText('linux-local')
    assert.equal(
      within(without).queryByRole('button', { name: /Screen sharing/ }),
      null,
    )
  })

  it('U7.13 says when the VM hosts cannot be read, with Retry, and offers no host then', async () => {
    openCloud({
      [PATHS.vmHosts]: { status: 500, body: { error: 'The master failed' } },
    })
    const card = await poolsCard()
    await within(card).findByText(/The VM hosts/)
    assert.equal(
      within(card).queryByRole('button', { name: 'Add a pool on macmini' }),
      null,
    )
    within(card).getByRole('button', { name: /Retry/ })
  })

  it('U7.14 counts what fits at once and the limits as the master does', () => {
    const facts = tartFacts()
    assert.equal(fitsAtOnce(facts, 2, 2, false), 5)
    assert.equal(fitsAtOnce(facts, 1, 8, false), 7)
    assert.equal(fitsAtOnce(facts, 2, 4, true), 2)
    assert.equal(fitsAtOnce(tartFacts({ subscribableGb: 0 }), 1, 1, false), 0)
    // A VM's whole disk must fit the Mac's free disk (212.4 GB).
    assert.deepEqual(hostLimits(facts, undefined), {
      minCpus: 1,
      cpus: 10,
      minMemoryGb: 1,
      memoryGb: 58,
      minDiskGb: 10,
      maxDiskGb: 210,
      maxNodes: undefined,
    })
    // A macOS image runs on 2 vCPUs and 4 GB at the least.
    const macos = facts.images.find((image) => image.os === 'darwin')!
    assert.deepEqual(
      [hostLimits(facts, macos).minCpus, hostLimits(facts, macos).minMemoryGb],
      [2, 4],
    )
    // A stored pool of the same image keeps its own shape on a fuller host.
    const ubuntu = facts.images.find((image) => image.os === 'linux')!
    const stored = { image: ubuntu.id, cpus: 12, memoryGb: 4, diskGb: 300 }
    assert.deepEqual(
      [
        hostLimits(facts, ubuntu, stored).cpus,
        hostLimits(facts, ubuntu, stored).memoryGb,
        hostLimits(facts, ubuntu, stored).maxDiskGb,
      ],
      [12, 58, 300],
    )
    assert.equal(
      hostLimits(facts, ubuntu, { ...stored, image: 'other' }).maxDiskGb,
      210,
    )
    assert.equal(
      localPoolSummary(
        localPool({
          cpus: undefined,
          memoryGb: undefined,
          diskGb: undefined,
          labels: [],
        }),
        undefined,
      ),
      'linux-arm64 · ubuntu',
    )
  })
})

describe('Public addresses on a Proxmox node', () => {
  /** lanpve2's public bridge with these addresses. */
  const wan = (
    addresses: Array<{ ip: string; mac: string }>,
    gateway: string | null = '198.51.100.129',
  ): ProxmoxWanFacts => ({
    bridge: 'vmbr0',
    cidr: gateway == null ? null : '198.51.100.143/26',
    gateway,
    addresses,
  })
  const FREE = { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' }
  const TEST = { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' }
  const POOL = { ip: '198.51.100.140', mac: '02:50:56:01:0c:70' }
  const PAIR = { ip: '198.51.100.150', mac: '02:50:56:01:0c:80' }
  const OUTSIDE = { ip: '198.51.100.173', mac: '02:50:56:01:0c:84' }
  /** lanpve2 with five addresses, each held otherwise. */
  const heldHost = (extra: Partial<VmHostView> = {}): VmHostView =>
    proxmoxHost({
      facts: proxmoxFacts({ wan: wan([FREE, TEST, POOL, PAIR, OUTSIDE]) }),
      addresses: [
        { ...FREE, holder: { kind: 'free' } },
        { ...TEST, holder: { kind: 'test', id: 'tm-abc' } },
        { ...POOL, holder: { kind: 'pool', pool: 'pve-public', id: '7' } },
        {
          ...PAIR,
          holder: { kind: 'pair', name: 'sample1.example-ip.test' },
        },
        { ...OUTSIDE, holder: { kind: 'outside', vmid: 101 } },
      ],
      ...extra,
    })
  const putPath = (ip: string): string =>
    `${PATHS.vmHosts}/fp-lanpve2/wan/${ip}`

  const openSheet = async (name = 'lanpve2'): Promise<HTMLElement> => {
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: `Add a pool on ${name}`,
      }),
    )
    return await screen.findByRole('dialog', { name: `Add a pool on ${name}` })
  }
  const section = (sheet: HTMLElement): HTMLElement =>
    within(sheet).getByRole('group', { name: 'Public addresses' })
  const field = (scope: HTMLElement, label: string): HTMLInputElement =>
    within(scope).getByRole('textbox', { name: label }) as HTMLInputElement
  const errorOf = (input: HTMLElement): string | undefined => {
    const error = input.closest('.m-field')?.querySelector('.m-field__error')
    return error == null ? undefined : text(error)
  }
  const helpOf = (input: HTMLElement): string =>
    (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim()
  const statusLine = (scope: HTMLElement): string | undefined => {
    const line = scope.querySelector('p.m-t-subhead.m-secondary')
    return line?.textContent ?? undefined
  }
  const rowOf = (scope: HTMLElement, ip: string): HTMLElement =>
    scope.querySelector<HTMLElement>(`li[data-address="${ip}"]`)!
  const sent = (app: ReturnType<typeof openCloud>, method: string): string[] =>
    app.node.requests.filter((r) => r.startsWith(`${method} `))

  it('U5.6 adds an address with its MAC, from the button or Enter, checking both fields first', async () => {
    const put = held()
    const app = openCloud({
      [PATHS.vmHosts]: [proxmoxHost()],
      [`PUT ${putPath(FREE.ip)}`]: put.reply,
    })
    const sheet = await openSheet()
    const part = section(sheet)
    assert.equal(
      statusLine(part),
      'lanpve2 has no public addresses: add each additional IPv4 address with its virtual MAC below.',
    )
    // The section follows the VM line and comes before Machine.
    const legends = [...sheet.querySelectorAll('legend')].map(text)
    assert(legends.indexOf('Public addresses') < legends.indexOf('Machine'))
    const address = field(part, 'Address')
    const mac = field(part, 'Virtual MAC')
    assert.equal(address.placeholder, '203.0.113.10')
    assert.equal(mac.placeholder, '00:50:56:00:00:01')
    assert.equal(
      helpOf(mac),
      'The MAC your provider assigned to this address (Hetzner Robot: IPs → the address → virtual MAC).',
    )
    // Both fields are one grid's cells in the tight stack; the button
    // follows the grid in its own bare div.
    const grid = address.closest('.m-formsection__grid')!
    assert.equal(mac.closest('.m-formsection__grid'), grid)
    const stack = grid.parentElement!
    assert(stack.matches('div.m-stack.m-nodes__tight.m-nodes__wide'))
    const button = within(part).getByRole('button', { name: 'Add address' })
    assert.equal(button.parentElement!.tagName, 'DIV')
    assert.equal(button.parentElement!.className, '')
    assert.equal(button.parentElement!.previousElementSibling, grid)
    // Empty, then not an IPv4 address: each check is the field's own error.
    fireEvent.click(button)
    assert.equal(errorOf(address), 'An IPv4 address, such as 203.0.113.10.')
    assert.equal(
      errorOf(mac),
      'The virtual MAC your provider assigned to this address.',
    )
    for (const bad of ['203.0.113', '203.0.113.256', '1.2.3.4.5']) {
      fireEvent.change(address, { target: { value: bad } })
      fireEvent.keyDown(address, { key: 'Enter' })
      assert.equal(errorOf(address), 'An IPv4 address, such as 203.0.113.10.')
    }
    fireEvent.change(address, { target: { value: FREE.ip } })
    fireEvent.keyDown(mac, { key: 'Enter' })
    assert.equal(errorOf(address), undefined)
    assert.equal(
      errorOf(mac),
      'The virtual MAC your provider assigned to this address.',
    )
    // A key other than Enter does nothing.
    fireEvent.keyDown(mac, { key: 'a' })
    assert.deepEqual(sent(app, 'PUT'), [])
    assert.deepEqual(sent(app, 'POST'), [])
    // Filled: Enter in the MAC field adds it, and never submits the pool.
    fireEvent.change(mac, { target: { value: '02:50:56:01:0C:F3' } })
    fireEvent.keyDown(mac, { key: 'Enter' })
    await until(() => isBusy(button), 'the busy button')
    assert.equal(errorOf(mac), undefined)
    assert.deepEqual(put.body(), { mac: '02:50:56:01:0C:F3' })
    put.answer(200, {
      ok: true,
      steps: [
        `Added ${FREE.ip} with the virtual MAC ${FREE.mac}`,
        'Granted PVESDNUser on /sdn/zones/localnetwork/vmbr0',
      ],
      facts: proxmoxFacts({ wan: wan([FREE]) }),
    })
    await screen.findByText(`${FREE.ip} added to lanpve2`)
    assert.deepEqual(sent(app, 'POST'), [])
    assert.equal(address.value, '')
    assert.equal(mac.value, '')
    assert.deepEqual(
      [...within(part).getByLabelText('What Add address did').children].map(
        text,
      ),
      [
        `Added ${FREE.ip} with the virtual MAC ${FREE.mac}`,
        'Granted PVESDNUser on /sdn/zones/localnetwork/vmbr0',
      ],
    )
    // The facts it answered redraw the sheet: the address is listed, free.
    assert.equal(
      statusLine(part),
      '1 public address on vmbr0, gateway 198.51.100.129',
    )
    const listed = rowOf(part, FREE.ip)
    await within(listed).findByText('Free')
    within(listed).getByText(FREE.mac)
    assert(listed.firstElementChild!.matches('.m-grow[data-open]'))
    // The pool sheet's checkbox now offers it.
    within(sheet).getByRole('checkbox', { name: 'Public address' })
    // The add button sends the same request.
    fireEvent.change(address, { target: { value: FREE.ip } })
    fireEvent.change(mac, { target: { value: FREE.mac } })
    fireEvent.click(button)
    await until(() => sent(app, 'PUT').length === 2, 'the second PUT')
    assert.deepEqual(put.body(), { mac: FREE.mac })
  })

  it('U5.6 an answer that comes after the sheet closed reloads the hosts, and the next opening shows theirs', async () => {
    const put = held()
    const app = openCloud({
      [PATHS.vmHosts]: [proxmoxHost()],
      [`PUT ${putPath(FREE.ip)}`]: put.reply,
    })
    const sheet = await openSheet()
    const part = section(sheet)
    fireEvent.change(field(part, 'Address'), { target: { value: FREE.ip } })
    fireEvent.change(field(part, 'Virtual MAC'), {
      target: { value: FREE.mac },
    })
    const button = within(part).getByRole('button', { name: 'Add address' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    // Nothing in the draft changed, so Cancel closes at once.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await until(
      () => screen.queryByRole('dialog') == null,
      'the sheet to close',
    )
    const reads = (): number =>
      sent(app, 'GET').filter((line) => line.includes(PATHS.vmHosts)).length
    const before = reads()
    // The answer, and the reload it starts, land outside the closed sheet.
    await act(async () => {
      put.answer(200, {
        ok: true,
        steps: [`Added ${FREE.ip} with the virtual MAC ${FREE.mac}`],
        facts: proxmoxFacts({ wan: wan([FREE]) }),
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await until(() => reads() > before, 'the hosts reloaded')
    // The reloaded listing has no address: the answer is not shown.
    const again = section(await openSheet())
    assert.equal(
      statusLine(again),
      'lanpve2 has no public addresses: add each additional IPv4 address with its virtual MAC below.',
    )
    assert.equal(rowOf(again, FREE.ip), null)
  })

  it('U5.6 lists each address with its MAC and holder, and removes a free one or a pool pair’s after a confirm', async () => {
    const remove = held()
    const app = openCloud({
      [PATHS.vmHosts]: [heldHost()],
      [`DELETE ${putPath(FREE.ip)}`]: remove.reply,
      [`DELETE ${putPath(PAIR.ip)}`]: {
        ok: true,
        steps: [`Removed ${PAIR.ip}`],
        facts: proxmoxFacts({ wan: wan([TEST, POOL, OUTSIDE]) }),
      },
    })
    const sheet = await openSheet()
    const part = section(sheet)
    assert.equal(
      statusLine(part),
      '5 public addresses on vmbr0, gateway 198.51.100.129',
    )
    const list = within(part).getByRole('list', {
      name: 'lanpve2’s public addresses',
    })
    assert(
      list.matches(
        'ul.m-nodes__machines.m-nodes__machines--reveal.m-nodes__flush',
      ),
    )
    const expected = [
      [FREE, 'Free', 'm-status--success'],
      [TEST, 'Test machine tm-abc', 'm-status--running'],
      [POOL, 'pve-public · 7', 'm-status--running'],
      [PAIR, 'Pair sample1.example-ip.test', 'm-status--success'],
      [OUTSIDE, 'VM 101 outside Mason', 'm-status--neutral'],
    ] as const
    for (const [entry, label, tone] of expected) {
      const item = rowOf(list, entry.ip)
      const line = item.querySelector(':scope > .m-grow .m-row')!
      const [chip, state, mac, button] = [...line.children] as HTMLElement[]
      const pill = state!.querySelector('.m-status')
      assert(chip!.matches('span.m-chip.m-chip--mono'))
      assert.equal(text(chip!), entry.ip)
      assert(pill!.matches(`.m-status.m-status--quiet.${tone}`))
      assert.equal(text(pill!), label)
      assert(mac!.matches('span.m-t-mono-sm.m-tertiary'))
      assert.equal(text(mac!), entry.mac)
      assert.equal(button!.getAttribute('aria-label'), `Remove ${entry.ip}`)
      const held = !['Free', 'Pair'].some((word) => label.startsWith(word))
      assert.equal((button as HTMLButtonElement).disabled, held)
      assert.equal(button!.title, held ? `${entry.ip} is held by ${label}` : '')
    }
    // A free address: confirmed, removed, toasted.
    fireEvent.click(
      within(list).getByRole('button', { name: `Remove ${FREE.ip}` }),
    )
    let alert = await screen.findByRole('alertdialog', {
      name: `Remove ${FREE.ip} from lanpve2?`,
    })
    within(alert).getByText(`No VM on lanpve2 gets ${FREE.ip} any more.`)
    const confirm = within(alert).getByRole('button', { name: 'Remove' })
    fireEvent.click(confirm)
    await until(() => isBusy(confirm), 'the busy confirm')
    remove.answer(200, {
      ok: true,
      steps: [`Removed ${FREE.ip}`],
      facts: proxmoxFacts({ wan: wan([TEST, POOL, PAIR, OUTSIDE]) }),
    })
    await screen.findByText(`${FREE.ip} removed from lanpve2`)
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the alert closed',
    )
    assert.deepEqual(
      [...within(part).getByLabelText('What Remove did').children].map(text),
      [`Removed ${FREE.ip}`],
    )
    assert.equal(rowOf(part, FREE.ip), null)
    assert.equal(
      statusLine(part),
      '4 public addresses on vmbr0, gateway 198.51.100.129',
    )
    // A pool pair's address: the confirm says the pair turns invalid.
    fireEvent.click(
      within(part).getByRole('button', { name: `Remove ${PAIR.ip}` }),
    )
    alert = await screen.findByRole('alertdialog', {
      name: `Remove ${PAIR.ip} from lanpve2?`,
    })
    within(alert).getByText(
      `No VM on lanpve2 gets ${PAIR.ip} any more. The address pair sample1.example-ip.test turns invalid until ${PAIR.ip} is added back.`,
    )
    fireEvent.click(within(alert).getByRole('button', { name: 'Remove' }))
    await screen.findByText(`${PAIR.ip} removed from lanpve2`)
    assert.deepEqual(sent(app, 'DELETE'), [
      `DELETE ${putPath(FREE.ip)}`,
      `DELETE ${putPath(PAIR.ip)}`,
    ])
    // Cancel backs out with no request.
    cleanup()
    const again = openCloud({ [PATHS.vmHosts]: [heldHost()] })
    const other = section(await openSheet())
    fireEvent.click(
      within(other).getByRole('button', { name: `Remove ${FREE.ip}` }),
    )
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: `Remove ${FREE.ip} from lanpve2?`,
        }),
      ).getByRole('button', { name: 'Cancel' }),
    )
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the alert closed',
    )
    assert.deepEqual(sent(again, 'DELETE'), [])
  })

  it('U5.6 shows a node’s refusal with its facts, and a master’s 409', async () => {
    const put = held()
    openCloud({
      [PATHS.vmHosts]: [heldHost()],
      [`PUT ${putPath('203.0.113.5')}`]: put.reply,
      [`DELETE ${putPath(FREE.ip)}`]: {
        status: 409,
        body: {
          error: `${FREE.ip} of lanpve2 is leased to test machine tm-x`,
        },
      },
    })
    const sheet = await openSheet()
    const part = section(sheet)
    fireEvent.change(field(part, 'Address'), {
      target: { value: '203.0.113.5' },
    })
    fireEvent.change(field(part, 'Virtual MAC'), {
      target: { value: '02:50:56:00:00:09' },
    })
    fireEvent.click(within(part).getByRole('button', { name: 'Add address' }))
    await until(() => put.body() != null, 'the PUT')
    const refusal =
      "203.0.113.5 is not an address for VMs in vmbr0's network 198.51.100.143/26"
    put.answer(200, {
      ok: false,
      error: refusal,
      steps: [],
      // What the node reports now: one address fewer than the listing.
      facts: proxmoxFacts({ wan: wan([TEST, POOL, PAIR, OUTSIDE]) }),
    })
    await within(part).findByText(refusal)
    // Its facts still redraw the sheet; the fields keep what was typed.
    assert.equal(rowOf(part, FREE.ip), null)
    assert.equal(field(part, 'Address').value, '203.0.113.5')
    assert.equal(within(part).queryByLabelText('What Add address did'), null)
    // A master's 409 shows the same way.
    cleanup()
    openCloud({
      [PATHS.vmHosts]: [heldHost()],
      [`DELETE ${putPath(FREE.ip)}`]: {
        status: 409,
        body: {
          error: `${FREE.ip} of lanpve2 is leased to test machine tm-x`,
        },
      },
    })
    const next = section(await openSheet())
    fireEvent.click(
      within(next).getByRole('button', { name: `Remove ${FREE.ip}` }),
    )
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: `Remove ${FREE.ip} from lanpve2?`,
        }),
      ).getByRole('button', { name: 'Remove' }),
    )
    await within(next).findByText(
      `${FREE.ip} of lanpve2 is leased to test machine tm-x`,
    )
    // A refusal with no sentence still says which change failed.
    cleanup()
    openCloud({
      [PATHS.vmHosts]: [heldHost()],
      [`DELETE ${putPath(FREE.ip)}`]: { ok: false, steps: [] },
      [`PUT ${putPath('203.0.113.5')}`]: { ok: false, steps: [] },
    })
    const last = section(await openSheet())
    fireEvent.change(field(last, 'Address'), {
      target: { value: '203.0.113.5' },
    })
    fireEvent.change(field(last, 'Virtual MAC'), {
      target: { value: '02:50:56:00:00:09' },
    })
    fireEvent.click(within(last).getByRole('button', { name: 'Add address' }))
    await within(last).findByText('The address was not added')
    fireEvent.click(
      within(last).getByRole('button', { name: `Remove ${FREE.ip}` }),
    )
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: `Remove ${FREE.ip} from lanpve2?`,
        }),
      ).getByRole('button', { name: 'Remove' }),
    )
    await within(last).findByText('The address was not removed')
  })

  it('U5.6 without nodes.change shows the list and no changes; offline disables them; a lost default route is a warning', async () => {
    openCloudWithout(['nodes.change'], { [PATHS.vmHosts]: [heldHost()] })
    let part = section(await openSheet())
    within(part).getByRole('list', { name: 'lanpve2’s public addresses' })
    assert.equal(
      within(part).queryByRole('button', { name: 'Add address' }),
      null,
    )
    assert.equal(within(part).queryByRole('button', { name: /^Remove/ }), null)
    assert.equal(within(part).queryByRole('textbox'), null)
    cleanup()
    openCloudWithout(['nodes.change'], { [PATHS.vmHosts]: [proxmoxHost()] })
    part = section(await openSheet())
    assert.equal(
      statusLine(part),
      'lanpve2 has no public addresses. A manager who can change nodes adds them.',
    )
    cleanup()
    openCloud({ [PATHS.vmHosts]: [heldHost({ online: false })] })
    part = section(await openSheet())
    const add = within(part).getByRole('button', {
      name: 'Add address',
    }) as HTMLButtonElement
    assert.equal(add.disabled, true)
    assert.equal(add.title, 'lanpve2 is offline')
    const free = within(part).getByRole('button', {
      name: `Remove ${FREE.ip}`,
    }) as HTMLButtonElement
    assert.equal(free.disabled, true)
    assert.equal(free.title, 'lanpve2 is offline')
    // Enter adds nothing while the node is offline.
    fireEvent.change(field(part, 'Address'), { target: { value: FREE.ip } })
    fireEvent.change(field(part, 'Virtual MAC'), {
      target: { value: FREE.mac },
    })
    fireEvent.keyDown(field(part, 'Address'), { key: 'Enter' })
    assert.equal(errorOf(field(part, 'Address')), undefined)
    cleanup()
    openCloud({
      [PATHS.vmHosts]: [
        proxmoxHost({
          facts: proxmoxFacts({ wan: wan([FREE, TEST], null) }),
          addresses: [
            { ...FREE, holder: { kind: 'free' } },
            { ...TEST, holder: { kind: 'outside' } },
          ],
        }),
      ],
    })
    part = section(await openSheet())
    const banner = within(part).getByText(
      'vmbr0 no longer holds lanpve2’s default route, so no VM gets a public address.',
    )
    assert(banner.closest('.m-nodes__wide') != null)
    assert.equal(statusLine(part), undefined)
    within(rowOf(part, TEST.ip)).getByText('A VM outside Mason')
    // The facts' own refusal, the firewall off, is named under the banner.
    cleanup()
    const off =
      'The datacenter firewall is off, so lanpve2 cannot keep VMs to their own addresses.'
    openCloud({
      [PATHS.vmHosts]: [
        proxmoxHost({
          facts: proxmoxFacts({
            wan: { ...wan([FREE], null), refusal: off },
          }),
          addresses: [{ ...FREE, holder: { kind: 'free' } }],
        }),
      ],
    })
    part = section(await openSheet())
    const refused = within(part)
      .getByText('No VM on lanpve2 gets a public address.')
      .closest<HTMLElement>('.m-banner')!
    assert(refused.closest('.m-nodes__wide') != null)
    within(refused).getByText(off)
    assert.equal(statusLine(part), undefined)
    // Only a set-up Proxmox node has the section.
    cleanup()
    openCloud({ [PATHS.vmHosts]: [macHost()] })
    assert.equal(
      within(await openSheet('macmini')).queryByRole('group', {
        name: 'Public addresses',
      }),
      null,
    )
  })

  it('U5.7 the pool sheet’s Public address checkbox, the summary and the machine rows', async () => {
    const add = held()
    const withAddresses = proxmoxHost({
      facts: proxmoxFacts({ wan: wan([FREE, TEST, OUTSIDE]) }),
    })
    openCloud({
      [PATHS.vmHosts]: [macHost(), withAddresses],
      [PATHS.pools]: [
        proxmoxPool({
          name: 'pve-public',
          publicIp: true,
          machines: [
            {
              id: 7,
              state: 'ready',
              address: 'vm:mason-pool-ab-pve-public-7',
              name: 'mason-pool-ab-pve-public-7',
              publicAddress: TEST.ip,
            },
            {
              id: 8,
              state: 'pairing',
              address: 'vm:mason-pool-ab-pve-public-8',
            },
          ],
        }),
      ],
      [`POST ${PATHS.pools}`]: add.reply,
    })
    const card = await poolsCard()
    await within(card).findByText('pve-public', { selector: '.m-nodes__name' })
    const listed = row(card, 'pve-public')
    within(listed).getByText(
      'linux-x64 · 2 vCPU · 4 GB · 30 GB · Ubuntu 24.04 · public IP · setup',
    )
    within(listed).getByText(TEST.ip)
    assert.equal(within(listed).queryByText(/^vm:/), null)
    // Screen sharing is its icon alone beside the address, as on every
    // pool's machine rows (U7.12), so the row keeps one line.
    const share = within(listed).getByRole('button', {
      name: 'Screen sharing 7',
    })
    assert(share.matches('.m-btn--icon'))
    assert.equal(share.getAttribute('title'), 'Screen sharing 7')
    assert(!share.textContent!.includes('Screen sharing'))
    // The Mac's sheet has no checkbox.
    let sheet = await openSheet('macmini')
    assert.equal(
      within(sheet).queryByRole('checkbox', { name: 'Public address' }),
      null,
    )
    cleanup()
    openCloud({
      [PATHS.vmHosts]: [withAddresses],
      [`POST ${PATHS.pools}`]: add.reply,
    })
    sheet = await openSheet()
    const box = within(sheet).getByRole('checkbox', {
      name: 'Public address',
    }) as HTMLInputElement
    assert.equal(box.checked, false)
    assert.equal(
      helpOf(box),
      'Each machine gets one of lanpve2’s 3 public addresses for its life.',
    )
    // The Machine section's last field, after Labels.
    const machine = within(sheet).getByRole('group', { name: 'Machine' })
    const grid = machine.querySelector('.m-formsection__grid')!
    const last = grid.lastElementChild!
    assert(last.contains(box))
    assert(
      last.previousElementSibling!.contains(
        within(machine).getByRole('textbox', { name: /^Other labels/ }),
      ),
    )
    fireEvent.click(box)
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'pve-public' },
    })
    fireEvent.change(
      within(sheet).getByRole('textbox', { name: 'Node type' }),
      { target: { value: 'linux-x64' } },
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.equal((add.body() as Record<string, unknown>).publicIp, true)
    // A node without addresses offers none.
    cleanup()
    openCloud({ [PATHS.vmHosts]: [proxmoxHost()] })
    sheet = await openSheet()
    assert.equal(
      within(sheet).queryByRole('checkbox', { name: 'Public address' }),
      null,
    )
  })

  it('U5.7 and U5.9 a stored public pool whose node lost its addresses opens checked, through the cleaners, and turns off', async () => {
    const save = held()
    openCloud({
      [PATHS.vmHosts]: [proxmoxHost()],
      [PATHS.pools]: [proxmoxPool({ name: 'pve-public', publicIp: true })],
      [`PUT ${PATHS.pools}/pve-public`]: save.reply,
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Edit pve-public',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit pve-public',
    })
    const box = within(sheet).getByRole('checkbox', {
      name: 'Public address',
    }) as HTMLInputElement
    assert.equal(box.checked, true)
    assert.equal(
      helpOf(box),
      'lanpve2 has no public addresses now: this pool makes no machines until this is off or an address is added.',
    )
    fireEvent.click(box)
    assert.equal(box.checked, false)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => save.body() != null, 'the request')
    assert.equal('publicIp' in (save.body() as object), false)
    save.answer(200, proxmoxPool({ name: 'pve-public' }))
    await screen.findByText('pve-public saved')
    // Kept on, it is sent on.
    cleanup()
    const keep = held()
    openCloud({
      [PATHS.vmHosts]: [proxmoxHost()],
      [PATHS.pools]: [proxmoxPool({ name: 'pve-public', publicIp: true })],
      [`PUT ${PATHS.pools}/pve-public`]: keep.reply,
    })
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: 'Edit pve-public',
      }),
    )
    const again = await screen.findByRole('dialog', {
      name: 'Edit pve-public',
    })
    fireEvent.click(within(again).getByRole('button', { name: 'Save' }))
    await until(() => keep.body() != null, 'the request')
    assert.equal((keep.body() as Record<string, unknown>).publicIp, true)
  })

  it('U5.7 the summary adds public IP after the image', () => {
    assert.equal(
      localPoolSummary(
        proxmoxPool({ publicIp: true }),
        proxmoxHost({ facts: proxmoxFacts({ wan: wan([FREE]) }) }),
      ),
      'linux-x64 · 2 vCPU · 4 GB · 30 GB · Ubuntu 24.04 · public IP · setup',
    )
  })
})

describe('Browser pools', () => {
  const hosts = { [PATHS.vmHosts]: [proxmoxHost()] }

  /** Runs a test with the pools re-read every 30 ms. */
  const polling = async (run: () => Promise<void>): Promise<void> => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      await run()
    } finally {
      poolsPoll.ms = saved
    }
  }

  /** Opens a pool's Edit sheet. */
  const editSheet = async (name: string): Promise<HTMLElement> => {
    fireEvent.click(
      await within(await poolsCard()).findByRole('button', {
        name: `Edit ${name}`,
      }),
    )
    return await screen.findByRole('dialog', { name: `Edit ${name}` })
  }

  /** The sheet's Browsers per machine section. */
  const section = (sheet: HTMLElement): HTMLElement =>
    within(sheet)
      .getByText('Browsers per machine', { selector: 'legend' })
      .closest<HTMLElement>('fieldset')!

  /** A set's row in a section, by its title. */
  const setRow = (scope: HTMLElement, title: string): HTMLElement =>
    within(scope)
      .getByText(title, { selector: '.m-list__title' })
      .closest<HTMLElement>('.m-list__row')!

  /** The Machine section's keyed swap. */
  const machineSwap = (sheet: HTMLElement): HTMLElement =>
    within(sheet)
      .getByText('Machine', { selector: 'legend' })
      .closest('.m-formsection')!.parentElement!

  /** The Capacity and retirement section's keyed swap, inside its Resize. */
  const capacitySwap = (sheet: HTMLElement): HTMLElement =>
    within(sheet)
      .getByText('Capacity and retirement', { selector: 'legend' })
      .closest('.m-formsection')!.parentElement!

  const BUILD_IDLE =
    '1–1440. A machine with no stage to run for this long is shut down and deleted.'
  const BROWSER_IDLE =
    '1–1440. A machine with no browser leased for this long is shut down and deleted.'
  const BUILD_HOURS =
    /^1–\d+\. A machine is replaced after this many hours, even if it keeps getting work; its current stage finishes first\.$/
  const BROWSER_HOURS =
    /^1–\d+\. A machine is replaced after this many hours, even if it keeps getting work; it takes no new browser lease in its last 10 minutes, and no lease outlives it\.$/

  /** A pool's machine rows: each `<li>`. */
  const machineItems = (scope: HTMLElement): HTMLElement[] => [
    ...scope.querySelectorAll<HTMLElement>('.m-nodes__machines > li'),
  ]

  it('U10.1 the sheet’s Browsers per machine section: the four set rows, the total and the probe line, between Machine and Capacity', async () => {
    openCloud({ ...hosts, [PATHS.pools]: [browserPool()] })
    const sheet = await editSheet('pve-browsers')
    // After the Proxmox node's own Public addresses.
    assert.deepEqual([...sheet.querySelectorAll('legend')].map(text), [
      'Public addresses',
      'Machine',
      'Browsers per machine',
      'Capacity and retirement',
    ])
    const browsers = section(sheet)
    // No grid: one stack, the rows first, then a closed Reveal per set, the total and the probe line.
    assert.equal(browsers.querySelector('.m-formsection__grid'), null)
    const stack = browsers.querySelector(':scope > .m-stack')!
    const children = [...stack.children]
    assert(children[0]!.matches('ul.m-list'))
    assert.deepEqual(
      [...children[0]!.querySelectorAll('.m-list__title')].map(text),
      ['Generic', 'GPU', 'GPU + video decode', 'GPU + video decode + HEVC'],
    )
    for (const reveal of children.slice(1, 6)) {
      assert(reveal.matches('.m-grow'))
      assert.equal(reveal.hasAttribute('data-open'), false)
    }
    // The total keyed in its own Resize, so a new one cross-fades in over the old.
    assert(children[6]!.matches('.m-resize'))
    const total = children[6]!.querySelector(':scope > .m-swap')!
    assert.equal(text(total), 'Total: 2 browsers per machine')
    assert(children[7]!.matches('.m-resize'))
    assert.equal(
      text(children[7] ?? null),
      'Not probed yet: the first machine’s engine checks its browser',
    )
    assert.equal(
      (
        within(setRow(browsers, 'Generic')).getByRole('textbox', {
          name: 'Browsers for Generic',
        }) as HTMLInputElement
      ).value,
      '2',
    )
    fireEvent.click(
      within(setRow(browsers, 'GPU')).getByRole('button', {
        name: 'More browsers',
      }),
    )
    const next = children[6]!.querySelector(':scope > .m-swap')!
    assert.equal(text(next), 'Total: 3 browsers per machine')
    assert.notEqual(next, total, 'a new total, keyed by its number')
  })

  it('U10.2 a count above 0 leaves out Node type and Labels for the note, as the Machine section fades in again, and Stages per machine, in Capacity’s, whose idle and hours-up help speak of browser leases; the request sends every count and no type or labels, with a bad Type left over', async () => {
    const save = held()
    openCloud({
      ...hosts,
      [PATHS.pools]: [proxmoxPool()],
      [`PUT ${PATHS.pools}/pve-local`]: save.reply,
    })
    const sheet = await editSheet('pve-local')
    const note =
      'A browser pool runs no builds: it takes the browsers type and no labels.'
    const build = machineSwap(sheet)
    assert(build.matches('.m-swap'))
    const resize = build.parentElement!
    assert(resize.matches('.m-resize'))
    within(build).getByRole('textbox', { name: 'Node type' })
    within(build).getByRole('group', { name: 'Labels' })
    assert.equal(within(sheet).queryByText(note), null)
    const cpus = within(sheet).getByRole('textbox', { name: 'vCPUs' })
    const buildCapacity = capacitySwap(sheet)
    assert(buildCapacity.matches('.m-swap'))
    const capacityResize = buildCapacity.parentElement!
    assert(capacityResize.matches('.m-resize'))
    within(buildCapacity).getByLabelText('Stages per machine')
    within(buildCapacity).getByText(BUILD_IDLE)
    within(buildCapacity).getByText(BUILD_HOURS)
    fireEvent.change(
      within(build).getByRole('textbox', { name: 'Node type' }),
      {
        target: { value: 'Not A Slug!' },
      },
    )
    fireEvent.click(
      within(setRow(section(sheet), 'Generic')).getByRole('button', {
        name: 'More browsers',
      }),
    )
    const browsers = machineSwap(sheet)
    // It fades in again, its fields that stay the same ones.
    assert(browsers === build, 'the same group')
    assert(browsers.hasAttribute('data-redrawn'))
    assert(cpus.isConnected)
    assert(browsers.parentElement === resize, 'the same Resize')
    const said = within(browsers).getByText(note)
    assert(
      said.matches('p.m-t-subhead.m-secondary.m-nodes__wide.m-nodes__flush'),
    )
    assert.equal(
      within(sheet).queryByRole('textbox', { name: 'Node type' }),
      null,
    )
    assert.equal(within(sheet).queryByRole('group', { name: 'Labels' }), null)
    // Its machines run no stage: Capacity swaps whole too, with no Stages
    // per machine and the idle and hours-up help speaking of browser leases.
    const browserCapacity = capacitySwap(sheet)
    assert.notEqual(browserCapacity, buildCapacity, 'a new keyed swap')
    assert.equal(buildCapacity.isConnected, false)
    assert(browserCapacity.matches('.m-swap'))
    assert(browserCapacity.parentElement === capacityResize, 'the same Resize')
    assert.equal(within(sheet).queryByLabelText('Stages per machine'), null)
    within(browserCapacity).getByText(BROWSER_IDLE)
    assert.equal(within(sheet).queryByText(BUILD_IDLE), null)
    within(browserCapacity).getByText(BROWSER_HOURS)
    assert.equal(within(sheet).queryByText(BUILD_HOURS), null)
    within(browserCapacity).getByLabelText('Max machines')
    // They are no builder VMs, so these say only when a machine retires.
    within(browserCapacity).getByLabelText('Retire after idle minutes')
    within(browserCapacity).getByLabelText('Retire after hours up')
    // The machine fields stay, with their values.
    assert.equal(
      (
        within(browsers).getByRole('textbox', {
          name: 'vCPUs',
        }) as HTMLInputElement
      ).value,
      '2',
    )
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(save.body(), {
      account: 'host:fp-lanpve2',
      name: 'pve-local',
      image: '109',
      cpus: 2,
      memoryGb: 4,
      diskGb: 30,
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
      browsers: { generic: 1, gpu: 0, videoDecode: 0, hevc: 0 },
    })
    save.answer(
      200,
      proxmoxPool({
        type: 'browsers',
        labels: [],
        browsers: counts({ generic: 1 }),
      }),
    )
    await screen.findByText('pve-local saved')
    assert.equal(
      document.querySelector('.m-toast')!.getAttribute('data-tone'),
      'success',
    )
  })

  it('U10.3 every count back to 0 swaps Node type, Labels and Stages per machine back, filled as a new pool’s, and a browser pool made a build pool sends its zeros', async () => {
    const save = held()
    openCloud({
      ...hosts,
      [PATHS.pools]: [browserPool()],
      [`PUT ${PATHS.pools}/pve-browsers`]: save.reply,
    })
    const sheet = await editSheet('pve-browsers')
    const browsers = machineSwap(sheet)
    assert.equal(
      within(sheet).queryByRole('textbox', { name: 'Node type' }),
      null,
    )
    const fewer = within(setRow(section(sheet), 'Generic')).getByRole(
      'button',
      {
        name: 'Fewer browsers',
      },
    )
    const browserCapacity = capacitySwap(sheet)
    assert.equal(
      within(browserCapacity).queryByLabelText('Stages per machine'),
      null,
    )
    within(browserCapacity).getByText(BROWSER_IDLE)
    fireEvent.click(fewer)
    fireEvent.click(fewer)
    const build = machineSwap(sheet)
    assert(build === browsers)
    const buildCapacity = capacitySwap(sheet)
    assert.notEqual(buildCapacity, browserCapacity)
    within(buildCapacity).getByLabelText('Stages per machine')
    within(buildCapacity).getByText(BUILD_IDLE)
    within(buildCapacity).getByText(BUILD_HOURS)
    assert.equal(within(sheet).queryByText(BROWSER_HOURS), null)
    assert.equal(
      (
        within(build).getByRole('textbox', {
          name: 'Node type',
        }) as HTMLInputElement
      ).value,
      'on-prem',
    )
    {
      const { on, other } = labelsShown(build)
      assert.deepEqual([on, other], [['Builder', 'Setup'], ''])
    }
    fireEvent.change(
      within(build).getByRole('textbox', { name: 'Node type' }),
      {
        target: { value: 'linux-x64' },
      },
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => save.body() != null, 'the request')
    const body = save.body() as Record<string, unknown>
    assert.equal(body.type, 'linux-x64')
    assert.deepEqual(body.labels, ['builder', 'setup'])
    assert.deepEqual(body.browsers, counts())
  })

  it('U10.4 a bad Type is refused while every count is 0', async () => {
    const app = openCloud({ ...hosts, [PATHS.pools]: [proxmoxPool()] })
    const sheet = await editSheet('pve-local')
    fireEvent.change(
      within(sheet).getByRole('textbox', { name: 'Node type' }),
      {
        target: { value: 'Not A Slug!' },
      },
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText(
      'Lowercase letters, digits and dashes, up to 40.',
    )
    assert(!app.node.requests.some((request) => request.startsWith('PUT ')))
  })

  it('U10.5 a save’s warnings show in a warning toast', async () => {
    openCloud({
      ...hosts,
      [PATHS.pools]: [browserPool()],
      [`PUT ${PATHS.pools}/pve-browsers`]: {
        ...browserPool(),
        warnings: [
          'The pve-browsers pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered',
        ],
      },
    })
    const sheet = await editSheet('pve-browsers')
    fireEvent.click(
      within(setRow(section(sheet), 'GPU')).getByRole('button', {
        name: 'More browsers',
      }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await screen.findByText(
      'pve-browsers saved. The pve-browsers pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered.',
    )
    const toast = document.querySelector('.m-toast')!
    assert.equal(toast.getAttribute('data-tone'), 'warning')
    assert.equal(toast.querySelector('.m-icon')!.textContent, glyph('warning'))
  })

  it('U10.6 a re-read brings the first probe record: the probe line swaps from none to probed, a set asked for that it lacks grows its notice in, and the draft is kept', async () => {
    await polling(async () => {
      const app = openCloud({ ...hosts, [PATHS.pools]: [browserPool()] })
      const sheet = await editSheet('pve-browsers')
      const browsers = section(sheet)
      const stack = browsers.querySelector<HTMLElement>(':scope > .m-stack')!
      const probe = (): HTMLElement =>
        [
          ...stack.querySelectorAll<HTMLElement>(
            ':scope > .m-resize > .m-swap',
          ),
        ].at(-1)!
      const none = probe()
      assert.equal(
        text(none),
        'Not probed yet: the first machine’s engine checks its browser',
      )
      const gpuNotice = stack.querySelectorAll(':scope > .m-grow')[1]!
      fireEvent.click(
        within(setRow(browsers, 'GPU')).getByRole('button', {
          name: 'More browsers',
        }),
      )
      // No record: nothing is ruled out.
      assert.equal(gpuNotice.hasAttribute('data-open'), false)
      app.node.set(PATHS.pools, [
        browserPool({
          browserProbe: {
            supported: ['generic'],
            browser: 'Chrome/131.0.6778.86',
            at: Date.now() - 5 * 60_000,
          },
        }),
      ])
      await until(() => probe() !== none, 'the probed line')
      assert.equal(none.isConnected, false)
      const probed = probe()
      assert.equal(
        text(probed),
        'Last probed 5m ago: Generic Chrome/131.0.6778.86',
      )
      assert(probed.querySelector('.m-chip.m-chip--mono'))
      assert(gpuNotice.hasAttribute('data-open'))
      assert.equal(
        text(gpuNotice),
        'The pve-browsers pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered.',
      )
      // The draft's GPU count is kept across the re-read.
      assert.equal(
        (
          within(setRow(browsers, 'GPU')).getByRole('textbox', {
            name: 'Browsers for GPU',
          }) as HTMLInputElement
        ).value,
        '1',
      )
      // A later record of the same pool changes the line in place.
      app.node.set(PATHS.pools, [
        browserPool({
          browserProbe: { supported: ['generic', 'gpu'], at: Date.now() },
        }),
      ])
      await until(
        () => text(probe()) === 'Last probed now: Generic and GPU',
        'the later record',
      )
      assert.equal(probe(), probed, 'changed in place')
      assert.equal(gpuNotice.hasAttribute('data-open'), false)
      // Its count back to 0 and up again, against a record without it.
      app.node.set(PATHS.pools, [
        browserPool({ browserProbe: { supported: [], at: Date.now() } }),
      ])
      await until(() => gpuNotice.hasAttribute('data-open'), 'ruled out again')
      assert.equal(
        text(gpuNotice),
        'The pve-browsers pool’s machines last found no browser, so its GPU browsers will not be offered.',
      )
      const fewer = within(setRow(browsers, 'GPU')).getByRole('button', {
        name: 'Fewer browsers',
      })
      fireEvent.click(fewer)
      assert.equal(gpuNotice.hasAttribute('data-open'), false)
      fireEvent.click(
        within(setRow(browsers, 'GPU')).getByRole('button', {
          name: 'More browsers',
        }),
      )
      assert(gpuNotice.hasAttribute('data-open'))
      assert.equal(text(probe()), 'Last probed now: no browser')
    })
  })

  it('U10.7 the row’s summary line and a chip per set of the pool’s counts, leased then offered', async () => {
    await polling(async () => {
      const pve = browserPool({
        browsers: counts({ generic: 2, gpu: 1 }),
        machines: [browserMachine({ generic: 2, gpu: 1 }, { generic: 1 })],
      })
      const app = openCloud({
        ...hosts,
        [PATHS.pools]: [
          pve,
          proxmoxPool({ machines: [{ id: 9, state: 'ready' }] }),
        ],
      })
      const card = await poolsCard()
      await within(card).findByText('pve-browsers')
      const pool = row(card, 'pve-browsers')
      const summary = sub(pool, 'Browsers per machine: 2 Generic, 1 GPU')
      const summaryReveal = summary.closest('.m-grow')!
      assert(summaryReveal.hasAttribute('data-open'))
      assert(
        summaryReveal.parentElement!.matches(
          '.m-stack.m-nodes__tight.m-nodes__pool',
        ),
      )
      const chips = (): HTMLElement[] => [
        ...pool.querySelectorAll<HTMLElement>(
          '.m-nodes__machines .m-chip:not(.m-chip--mono)',
        ),
      ]
      assert.deepEqual(chips().map(text), [
        'Generic 1/2 leased',
        'GPU 0/1 leased',
      ])
      for (const chip of chips()) {
        assert(chip.matches('.m-arrive'))
        // The label is the chip's one child, a span, with the two numbers nested in it.
        assert.equal(chip.children.length, 1)
        const label = chip.children[0]!
        assert.equal(label.tagName, 'SPAN')
        // Each number keyed in a Resize that eases the line to its width.
        assert.equal(
          label.querySelectorAll(':scope > .m-resize--width > span.m-arrive')
            .length,
          2,
        )
      }
      const chipLine = chips()[0]!.closest('.m-grow')!
      assert(chipLine.hasAttribute('data-open'))
      assert(chipLine.parentElement!.matches('.m-stack.m-nodes__pool'))
      const offered = chips()[0]!.querySelectorAll('span.m-arrive')[1]!
      const leased = chips()[0]!.querySelectorAll('span.m-arrive')[0]!
      // A drain: offered 0, a lease running out; every chip stays.
      app.node.set(PATHS.pools, [
        {
          ...pve,
          machines: [browserMachine({}, { generic: 1 })],
        },
        proxmoxPool(),
      ])
      await until(
        () => text(chips()[0] ?? null) === 'Generic 1/0 leased',
        'the drain',
      )
      assert.deepEqual(chips().map(text), [
        'Generic 1/0 leased',
        'GPU 0/0 leased',
      ])
      const now = chips()[0]!.querySelectorAll('span.m-arrive')
      assert.equal(now[0], leased, 'the same leased count, in place')
      assert.notEqual(now[1], offered, 'a new offered count, keyed by it')
      assert.equal(offered.isConnected, false)
      // Retiring: the listing drops its browsers and the chip line closes.
      app.node.set(PATHS.pools, [
        {
          ...pve,
          machines: [
            { ...browserMachine({}), state: 'retiring', browsers: undefined },
          ],
        },
        proxmoxPool(),
      ])
      await until(
        () => !chipLine.hasAttribute('data-open'),
        'the chip line closed',
      )
      // A save that sets every count to 0: the summary line closes.
      app.node.set(PATHS.pools, [
        { ...pve, browsers: undefined, type: 'linux-x64', machines: [] },
        proxmoxPool(),
      ])
      await until(
        () => !summaryReveal.hasAttribute('data-open'),
        'the summary closed',
      )
      // The build pool has neither.
      const build = row(card, 'pve-local')
      assert.equal(within(build).queryByText(/^Browsers per machine/), null)
      assert.equal(
        build.querySelectorAll('.m-nodes__machines .m-chip:not(.m-chip--mono)')
          .length,
        0,
      )
    })
  })

  it('U10.8 the first line: the state pill keyed and fading in, the count, the address and Screen sharing fading in', async () => {
    await polling(async () => {
      const app = openCloud({
        ...hosts,
        [PATHS.pools]: [
          browserPool({ machines: [{ id: 7, state: 'creating' }] }),
          pool({
            name: 'do-browsers',
            browsers: counts({ generic: 1 }),
            machines: [{ id: 3, state: 'creating' }],
          }),
        ],
      })
      const card = await poolsCard()
      await within(card).findByText('pve-browsers')
      const pve = row(card, 'pve-browsers')
      const pill = (): HTMLElement =>
        pve.querySelector<HTMLElement>('.m-nodes__machines .m-status')!
      const creating = pill()
      assert(creating.matches('.m-arrive'))
      // In a Resize that eases the line to the new pill's width.
      assert(creating.parentElement!.matches('.m-resize.m-resize--width'))
      assert.equal(text(creating), 'Creating')
      assert.equal(
        within(pve).queryByRole('button', { name: /Screen sharing/ }),
        null,
      )
      const count = sub(pve, '1 of at most 2 machines')
      sub(pve, 'retire after 60 idle minutes or 24 hours')
      const number = count.querySelector(
        ':scope > .m-resize--width > span.m-arrive',
      )!
      assert.equal(text(number), '1')
      const doRow = row(card, 'do-browsers')
      assert.equal(doRow.querySelector('.m-nodes__machines .m-t-mono-sm'), null)
      app.node.set(PATHS.pools, [
        browserPool({
          machines: [
            {
              id: 7,
              state: 'pairing',
              address: 'vm:mason-pool-ab-pve-browsers-7',
              name: 'mason-pool-ab-pve-browsers-7',
            },
            { id: 8, state: 'creating' },
          ],
        }),
        pool({
          name: 'do-browsers',
          browsers: counts({ generic: 1 }),
          machines: [{ id: 3, state: 'pairing', address: '164.92.1.30' }],
        }),
      ])
      await until(() => text(pill()) === 'Pairing', 'pairing')
      assert.notEqual(pill(), creating, 'a new pill, keyed by its state')
      assert(pill().matches('.m-arrive'))
      const share = within(pve).getByRole('button', {
        name: 'Screen sharing 7',
      })
      assert(share.matches('.m-arrive'))
      // A VM host machine's vm:<name> address never shows; a droplet's fades in.
      assert.equal(pve.querySelector('.m-nodes__machines .m-t-mono-sm'), null)
      const address = doRow.querySelector('.m-nodes__machines .m-t-mono-sm')!
      assert.equal(text(address), '164.92.1.30')
      assert(address.matches('.m-arrive'))
      const counted = count.querySelector(
        ':scope > .m-resize--width > span.m-arrive',
      )!
      assert.equal(text(counted), '2')
      assert.notEqual(counted, number, 'the count keyed by its number')
      assert.equal(text(count), '2 of at most 2 machines')
    })
  })

  it('U10.9 machine rows grow in, a leaving one is kept closing in its place until its Reveal settles, every row’s pad in its own Reveal, and the list closes with the last', async () => {
    await polling(async () => {
      const a = browserMachine({ generic: 2 }, {}, { id: 1 })
      const b = { id: 2, state: 'creating' }
      const app = openCloud({
        ...hosts,
        [PATHS.pools]: [browserPool({ machines: [] })],
      })
      const card = await poolsCard()
      await within(card).findByText('pve-browsers')
      const pve = row(card, 'pve-browsers').querySelector<HTMLElement>(
        '[data-pool]',
      )!
      // The list's Reveal sits in the row's stack, after the capacity line and
      // before the test VMs' link and a failed Remove, closed with no machine.
      const listReveal = [
        ...pve.querySelectorAll(':scope > .m-list__main > .m-grow'),
      ].at(-3)!
      assert.equal(listReveal.hasAttribute('data-open'), false)
      assert.equal(pve.querySelector('ul'), null)
      app.node.set(PATHS.pools, [browserPool({ machines: [a] })])
      await until(() => machineItems(pve).length === 1, 'A')
      assert(listReveal.hasAttribute('data-open'))
      const ul = pve.querySelector('ul')!
      assert(ul.matches('.m-nodes__machines.m-nodes__machines--reveal'))
      // A arrives closed, then opens on the next frame.
      await until(
        () =>
          machineItems(pve)[0]!
            .querySelector(':scope > .m-grow')!
            .hasAttribute('data-open'),
        'A open',
      )
      app.node.set(PATHS.pools, [browserPool({ machines: [a, b] })])
      await until(() => machineItems(pve).length === 2, 'B below A')
      await until(
        () =>
          machineItems(pve)[1]!
            .querySelector(':scope > .m-grow')!
            .hasAttribute('data-open'),
        'B open',
      )
      // Every li, the first included, is its Reveal alone, the machine's stack in its pad.
      for (const li of machineItems(pve)) {
        assert.equal(li.className, '')
        assert.equal(li.children.length, 1)
        assert(
          li.querySelector(
            ':scope > .m-grow > .m-grow__clip > .m-grow__pad > .m-stack.m-nodes__pool > .m-row',
          ),
        )
      }
      // A leaves while B stays: A's row is kept, closing, until its own transitionend.
      const aReveal =
        machineItems(pve)[0]!.querySelector<HTMLElement>(':scope > .m-grow')!
      aReveal.style.transitionDuration = '220ms'
      app.node.set(PATHS.pools, [browserPool({ machines: [b] })])
      await until(() => aReveal.hasAttribute('data-leaving'), 'A leaving')
      assert.equal(machineItems(pve).length, 2)
      assert.equal(
        text(machineItems(pve)[0]!.querySelector('.m-chip--mono')),
        '1',
      )
      fireEvent.transitionEnd(aReveal, { propertyName: 'grid-template-rows' })
      await until(() => machineItems(pve).length === 1, 'A gone')
      assert.equal(
        text(machineItems(pve)[0]!.querySelector('.m-chip--mono')),
        '2',
      )
      // B leaves: the list closes with it, keeping it until the list settles.
      ;(listReveal as HTMLElement).style.transitionDuration = '220ms'
      app.node.set(PATHS.pools, [browserPool({ machines: [] })])
      await until(
        () => listReveal.hasAttribute('data-leaving'),
        'the list leaving',
      )
      assert.equal(machineItems(pve).length, 1)
      fireEvent.transitionEnd(listReveal, {
        propertyName: 'grid-template-rows',
      })
      await until(() => pve.querySelector('ul') == null, 'the list gone')
      // A new machine later: only it, growing in; B was forgotten with the list.
      ;(listReveal as HTMLElement).style.transitionDuration = ''
      app.node.set(PATHS.pools, [
        browserPool({ machines: [{ id: 3, state: 'creating' }] }),
      ])
      await until(
        () =>
          machineItems(pve)[0]
            ?.querySelector(':scope > .m-grow')
            ?.hasAttribute('data-open') === true,
        'C open',
      )
      assert.equal(machineItems(pve).length, 1)
      assert.equal(
        text(machineItems(pve)[0]!.querySelector('.m-chip--mono')),
        '3',
      )
    })
  })

  it('U10.10 the pools are read again while a browser pool exists, and not otherwise; a 4xx stops it, and nothing is read while the page is hidden, not even on a status change', async () => {
    await polling(async () => {
      const app = openCloud({ ...hosts, [PATHS.pools]: [proxmoxPool()] })
      await within(await poolsCard()).findByText('pve-local')
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads(app, PATHS.pools), 1, 'no browser pool: read once')
      // A status change reads them again while the page shows ...
      act(() => app.invalidations.invalidate('status'))
      await until(() => reads(app, PATHS.pools) === 2, 'read on status')
      // ... and not while it is hidden; it reads them once it shows again.
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      })
      try {
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
        act(() => app.invalidations.invalidate('status'))
        await new Promise((resolve) => setTimeout(resolve, 60))
        assert.equal(reads(app, PATHS.pools), 2, 'no read on status hidden')
      } finally {
        delete (document as { hidden?: boolean }).hidden
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
      }
      await until(() => reads(app, PATHS.pools) === 3, 'read once shown')
      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(reads(app, PATHS.pools), 3, 'read once')
      cleanup()
      const polled = openCloud({ ...hosts, [PATHS.pools]: [browserPool()] })
      await within(await poolsCard()).findByText('pve-browsers')
      await until(() => reads(polled, PATHS.pools) >= 3, 'read again')
      // Hidden: no read.
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      })
      try {
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
        await new Promise((resolve) => setTimeout(resolve, 60))
        const before = reads(polled, PATHS.pools)
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(reads(polled, PATHS.pools), before, 'none while hidden')
      } finally {
        delete (document as { hidden?: boolean }).hidden
        act(() => {
          document.dispatchEvent(new window.Event('visibilitychange'))
        })
      }
      const shown = reads(polled, PATHS.pools)
      await until(
        () => reads(polled, PATHS.pools) > shown,
        'read again once shown',
      )
      // A 4xx stops it; the page keeps the pools it last read.
      polled.node.set(
        PATHS.pools,
        () => new Response(JSON.stringify({ error: 'no' }), { status: 403 }),
      )
      const refused = reads(polled, PATHS.pools)
      await until(() => reads(polled, PATHS.pools) > refused, 'the 403')
      await new Promise((resolve) => setTimeout(resolve, 60))
      within(await poolsCard()).getByText('pve-browsers')
      const stopped = reads(polled, PATHS.pools)
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads(polled, PATHS.pools), stopped, 'stopped on a 4xx')
    })
  })

  it('a browser machine keeps its chips, and the page its re-reads, once its pool offers no browsers', async () => {
    await polling(async () => {
      const old = browserMachine(
        { generic: 2 },
        { generic: 1 },
        { madeFor: 'browsers' },
      )
      const pool = browserPool({ machines: [old] })
      const app = openCloud({ ...hosts, [PATHS.pools]: [pool] })
      const card = await poolsCard()
      await within(card).findByText('pve-browsers')
      const chips = (): Array<string | undefined> =>
        [
          ...row(card, 'pve-browsers').querySelectorAll<HTMLElement>(
            '.m-nodes__machines .m-chip:not(.m-chip--mono)',
          ),
        ].map(text)
      const capacity = (): Element =>
        within(row(card, 'pve-browsers'))
          .getByText(/of at most/)
          .closest('.m-swap')!
      await until(() => chips()[0] === 'Generic 1/2 leased', 'the chip')
      const before = capacity()
      const builds = { ...pool, browsers: undefined, type: 'linux-x64' }
      app.node.set(PATHS.pools, [builds])
      await until(
        () => /1 stage at a time/.test(text(capacity()) ?? ''),
        'the build pool',
      )
      assert.notEqual(capacity(), before, 'the line fades, it does not snap')
      assert.deepEqual(chips(), ['Generic 1/2 leased'])
      // Still read again: its lease ends.
      app.node.set(PATHS.pools, [
        {
          ...builds,
          machines: [
            browserMachine({ generic: 2 }, {}, { madeFor: 'browsers' }),
          ],
        },
      ])
      await until(() => chips()[0] === 'Generic 0/2 leased', 'the lease’s end')
      // Drained, it offers none: the line closes before the machine is gone.
      const open = (): number =>
        row(card, 'pve-browsers').querySelectorAll(
          '.m-nodes__machines .m-stack > .m-grow[data-open]',
        ).length
      assert.equal(open(), 1)
      app.node.set(PATHS.pools, [
        {
          ...builds,
          machines: [browserMachine({}, {}, { madeFor: 'browsers' })],
        },
      ])
      await until(() => open() === 0, 'the chip line closed')
      // A changed maximum, and changed stages, fade the line too.
      for (const change of [{ maxNodes: 7 }, { maxNodes: 7, slots: 2 }]) {
        const shown = capacity()
        app.node.set(PATHS.pools, [{ ...builds, ...change }])
        await until(() => capacity() !== shown, 'the capacity line’s swap')
      }
    })
  })

  it('the sheet says which running machines keep the other use, as the counts cross 0, and nothing when none does', async () => {
    await polling(async () => {
      const builds = (id: number, state = 'ready'): PoolMachine => ({
        id,
        state,
        madeFor: 'builds',
      })
      const web = browserMachine({ generic: 2 }, {}, { madeFor: 'browsers' })
      const stored = browserPool({
        machines: [
          builds(1),
          builds(2, 'creating'),
          builds(3, 'retiring'),
          web,
        ],
      })
      const app = openCloud({ ...hosts, [PATHS.pools]: [stored] })
      const sheet = await editSheet('pve-browsers')
      const browsers = section(sheet)
      const reveal = [
        ...browsers.querySelectorAll(':scope > .m-stack > .m-grow'),
      ].at(-1)!
      const line = (): string | undefined =>
        reveal.hasAttribute('data-open') ? text(reveal) : undefined
      const generic = (name: string): void => {
        fireEvent.click(
          within(setRow(browsers, 'Generic')).getByRole('button', { name }),
        )
      }
      assert.match(
        line() ?? '',
        /2 running machines keep taking builds until they retire\.$/,
      )
      const swap = reveal.querySelector('.m-resize > .m-swap')
      assert.notEqual(swap, null)
      // To no browsers: the whole line swaps to the browser machine's.
      generic('Fewer browsers')
      generic('Fewer browsers')
      assert.match(
        line() ?? '',
        /1 running machine keeps offering browsers until it retires\.$/,
      )
      assert.notEqual(reveal.querySelector('.m-resize > .m-swap'), swap)
      // The browser machine goes: the line closes, and opens for builds again.
      app.node.set(PATHS.pools, [
        { ...stored, machines: [builds(1), builds(3, 'snapshotting')] },
      ])
      await until(() => line() == null, 'the line closed')
      generic('More browsers')
      assert.match(
        line() ?? '',
        /1 running machine keeps taking builds until it retires\.$/,
      )
    })
  })

  it('U10.11 browsersPerMachine names each set asked for, with its count', () => {
    assert.equal(
      browsersPerMachine(counts({ generic: 2, gpu: 1 })),
      '2 Generic, 1 GPU',
    )
    assert.equal(
      browsersPerMachine(counts({ hevc: 3 })),
      '3 GPU + video decode + HEVC',
    )
    const typed: Pool = browserPool()
    assert.equal(typed.type, 'browsers')
  })
})

describe('A pool’s labels', () => {
  /** The one request a sheet's button makes, or none while it is refused. */
  const press = async (sheet: HTMLElement, name: string): Promise<void> => {
    fireEvent.click(within(sheet).getByRole('button', { name }))
    await act(async () => await Promise.resolve())
  }
  const say = (sheet: HTMLElement, words: string): HTMLElement =>
    revealOf(within(sheet).getByText(words))
  const addSheet = async (name: string): Promise<HTMLElement> => {
    fireEvent.click(
      await screen.findByRole('button', { name: `Add a pool on ${name}` }),
    )
    return await screen.findByRole('dialog', { name: `Add a pool on ${name}` })
  }

  it('U15 offers Builder, Tester and Setup with what each does; NoMac has no Tester, and refuses one typed', async () => {
    const add = held()
    openCloud({ [`POST ${PATHS.pools}`]: add.reply })
    const ocean = await addSheet('DigitalOcean')
    assert.deepEqual(labelsShown(ocean), {
      offered: ['Builder', 'Tester', 'Setup'],
      on: ['Builder'],
      other: '',
    })
    within(ocean).getByText(
      'Builder takes builds. Tester serves test VMs. Setup runs setup stages.',
    )
    fireEvent.click(within(ocean).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    const mac = await addSheet('NoMac')
    assert.deepEqual(labelsShown(mac), {
      offered: ['Builder', 'Setup'],
      on: ['Builder'],
      other: '',
    })
    const refuses = 'NoMac Macs cannot serve test VMs.'
    within(mac).getByText(
      `Builder takes builds. Setup runs setup stages. ${refuses}`,
    )
    setLabels(mac, ['Builder'], 'big, tester')
    await press(mac, 'Add pool')
    const field = within(mac).getByLabelText(/^Other labels/)
    const error = within(mac).getByRole('alert')
    assert.match(text(error), new RegExp(refuses))
    assert(revealOf(error).hasAttribute('data-open'))
    assert.equal(field.getAttribute('aria-invalid'), 'true')
    assert.equal(document.activeElement, field)
    assert.equal(add.body(), undefined)
    // Put right, the error collapses, and the pool is saved.
    await collapses(
      revealOf(error),
      () => fireEvent.change(field, { target: { value: 'big' } }),
      () => !error.isConnected,
    )
    await press(mac, 'Add pool')
    await until(() => add.body() != null, 'the request')
    assert.deepEqual((add.body() as { labels: string[] }).labels, [
      'builder',
      'big',
    ])
  })

  it('U15 shows a stored pool’s labels by button and in the field, follows a name typed there, and sends them in their order', async () => {
    const save = held()
    openCloud({
      [PATHS.pools]: [pool({ labels: ['big', 'builder'], machines: [] })],
      [`PUT ${PATHS.pools}/linux-cloud`]: save.reply,
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit linux-cloud' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Edit linux-cloud',
    })
    const shows = (on: string[], other: string): void => {
      const { on: pressed, other: typed } = labelsShown(sheet)
      assert.deepEqual([pressed, typed], [on, other])
    }
    shows(['Builder'], 'big')
    const field = within(sheet).getByLabelText(/^Other labels/)
    within(sheet).getByText('Separate them with commas, such as signing, gpu.')
    const type = (value: string): void =>
      void fireEvent.change(field, { target: { value } })
    type('big, setup')
    shows(['Builder', 'Setup'], 'big, setup')
    // Off, its name leaves the field; what else is there stays.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Setup' }))
    shows(['Builder'], 'big')
    // A blank, a repeat, another order: the same labels, so nothing to lose.
    type(' big,, builder , big ')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed, unasked')
    fireEvent.click(screen.getByRole('button', { name: 'Edit linux-cloud' }))
    const again = await screen.findByRole('dialog', {
      name: 'Edit linux-cloud',
    })
    setLabels(again, ['Tester', 'Builder'], 'gpu, setup,, big, gpu')
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel' }))
    const asked = await screen.findByRole('alertdialog')
    fireEvent.click(within(asked).getByRole('button', { name: 'Keep editing' }))
    // Setup is typed, so it is on.
    if (!labelsShown(again).on.includes('Setup'))
      fireEvent.click(within(again).getByRole('button', { name: 'Setup' }))
    await press(again, 'Save')
    await until(() => save.body() != null, 'the request')
    assert.deepEqual((save.body() as { labels: string[] }).labels, [
      'builder',
      'tester',
      'setup',
      'gpu',
      'big',
    ])
  })

  it('U15 refuses a label that is not one, named under the field, and none at all, under the buttons', async () => {
    const add = held()
    openCloud({ [`POST ${PATHS.pools}`]: add.reply })
    const sheet = await addSheet('DigitalOcean')
    setLabels(sheet, [], '')
    // The name is wrong too: the labels' error shows without taking the focus.
    await press(sheet, 'Add pool')
    const none = 'Choose or enter at least one.'
    const reveal = say(sheet, none)
    assert(reveal.hasAttribute('data-open'))
    const builder = within(sheet).getByRole('button', { name: 'Builder' })
    assert.notEqual(document.activeElement, builder)
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-2' },
    })
    await press(sheet, 'Add pool')
    assert.equal(document.activeElement, builder)
    const group = within(sheet).getByRole('group', { name: 'Labels' })
    assert.match(
      group
        .getAttribute('aria-describedby')!
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent)
        .join(' '),
      /Setup runs setup stages\. .*Choose or enter at least one\./,
    )
    await collapses(
      reveal,
      () => fireEvent.click(builder),
      () => within(sheet).queryByText(none) == null,
    )
    const field = within(sheet).getByLabelText(/^Other labels/)
    fireEvent.change(field, { target: { value: 'big, Big Box' } })
    await press(sheet, 'Add pool')
    const bad =
      'Big Box is not a label: lowercase letters, digits and dashes, up to 40.'
    assert(say(sheet, bad).hasAttribute('data-open'))
    assert.equal(document.activeElement, field)
    assert.equal(add.body(), undefined)
  })
})

describe('A stored pool’s labels', () => {
  const NONE = 'Choose or enter at least one.'
  const NOMAC = 'NoMac Macs cannot serve test VMs.'
  const save = async (sheet: HTMLElement): Promise<void> => {
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await act(async () => await Promise.resolve())
  }
  /** Opens a stored pool's sheet; `sent` answers the labels of the save, once there is one. */
  const edit = async (
    stored: Pool,
  ): Promise<{ sheet: HTMLElement; sent: () => string[] | undefined }> => {
    const put = held()
    openCloud({
      [PATHS.pools]: [stored],
      [`PUT ${PATHS.pools}/${stored.name}`]: put.reply,
    })
    const name = `Edit ${stored.name}`
    fireEvent.click(await screen.findByRole('button', { name }))
    return {
      sheet: await screen.findByRole('dialog', { name }),
      sent: () => (put.body() as { labels: string[] } | undefined)?.labels,
    }
  }

  it('U15 saves a pool stored with none, and one of NoMac’s stored with tester, as they are', async () => {
    const none = await edit(pool({ labels: [], machines: [] }))
    await save(none.sheet)
    await until(() => none.sent() != null, 'the pool with none')
    assert.deepEqual(none.sent(), [])
    cleanup()
    const mac = await edit(
      pool({
        name: 'macos-cloud',
        account: 'nomac',
        provider: 'nomac',
        labels: ['tester', 'builder'],
        maxHoursPerNode: 8,
        machines: [],
      }),
    )
    await save(mac.sheet)
    await until(() => mac.sent() != null, 'the NoMac pool')
    assert.deepEqual(mac.sent(), ['builder', 'tester'])
  })

  it('U15 refuses the same once they are chosen in the sheet, until the stored ones are back', async () => {
    const mac = await edit(
      pool({
        name: 'macos-cloud',
        account: 'nomac',
        provider: 'nomac',
        labels: ['tester'],
        maxHoursPerNode: 8,
        machines: [],
      }),
    )
    setLabels(mac.sheet, ['Builder'], 'tester')
    await save(mac.sheet)
    assert(
      revealOf(within(mac.sheet).getByRole('alert')).matches('[data-open]'),
    )
    assert.match(text(within(mac.sheet).getByRole('alert')), new RegExp(NOMAC))
    setLabels(mac.sheet, [], '')
    await save(mac.sheet)
    within(mac.sheet).getByText(NONE)
    assert.equal(mac.sent(), undefined)
    setLabels(mac.sheet, [], 'tester')
    await until(
      () => within(mac.sheet).queryByRole('alert') == null,
      'the error gone',
    )
    await save(mac.sheet)
    await until(() => mac.sent() != null, 'the request')
    assert.deepEqual(mac.sent(), ['tester'])
    cleanup()
    // A browser pool has none of a build pool's to keep.
    const browsers = await edit(
      pool({
        type: 'browsers',
        labels: [],
        browsers: counts({ generic: 1 }),
        machines: [],
      }),
    )
    fireEvent.click(
      within(browsers.sheet).getAllByRole('button', {
        name: 'Fewer browsers',
      })[0]!,
    )
    setLabels(browsers.sheet, [], '')
    await save(browsers.sheet)
    within(browsers.sheet).getByText(NONE)
    assert.equal(browsers.sent(), undefined)
  })
})

describe('A pool’s retirement', () => {
  const HOURS = 'Retire tester VM after hours up'
  const IDLE = 'Retire tester VM after idle minutes'
  const CPU = 'CPU below (%)'
  const SENT = 'Outbound bandwidth below (kbps)'
  const BUILDER_IDLE = 'Retire builder VM after idle minutes'
  const BUILDER_HOURS = 'Retire builder VM after hours up'

  const field = (sheet: HTMLElement, label: string): HTMLInputElement =>
    within(sheet).getByLabelText<HTMLInputElement>(label)
  const type = (sheet: HTMLElement, label: string, value: string): void =>
    void fireEvent.change(field(sheet, label), { target: { value } })
  /** What each tester field on screen holds, in its order. */
  const shown = (sheet: HTMLElement): Record<string, string> =>
    Object.fromEntries(
      [HOURS, IDLE, CPU, SENT].flatMap((label) =>
        within(sheet)
          .queryAllByLabelText<HTMLInputElement>(label)
          .map((input) => [label, input.value]),
      ),
    )
  const DEFAULTS = { [HOURS]: '8', [IDLE]: '30', [CPU]: '0.5', [SENT]: '2' }
  const toggle = (sheet: HTMLElement, label: string): void =>
    void fireEvent.click(within(sheet).getByRole('button', { name: label }))
  const edit = async (name: string): Promise<HTMLElement> => {
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }))
    return await screen.findByRole('dialog', { name: `Edit ${name}` })
  }
  const save = async (sheet: HTMLElement): Promise<void> => {
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await act(async () => await Promise.resolve())
  }

  it('U13 Tester grows its four fields in and collapses them; a pool that is only a tester has no builder ones', async () => {
    openCloud({ [PATHS.pools]: [pool({ labels: ['builder'], machines: [] })] })
    const sheet = await edit('linux-cloud')
    assert.equal(field(sheet, BUILDER_IDLE).value, '60')
    assert.equal(field(sheet, BUILDER_HOURS).value, '24')
    assert.deepEqual(shown(sheet), {})
    toggle(sheet, 'Tester')
    assert.deepEqual(shown(sheet), DEFAULTS)
    const testers = revealOf(field(sheet, HOURS))
    assert(testers.hasAttribute('data-open'))
    // The idle fields are in a Reveal of their own, inside the testers' one.
    assert.equal(revealOf(revealOf(field(sheet, IDLE)).parentElement!), testers)
    assert.equal(field(sheet, CPU).inputMode, 'decimal')
    for (const label of [HOURS, IDLE, SENT])
      assert.equal(field(sheet, label).inputMode, 'numeric')
    // Only a tester: the builders' fields collapse, and grow back for Setup.
    await collapses(
      revealOf(field(sheet, BUILDER_IDLE)),
      () => toggle(sheet, 'Builder'),
      () => within(sheet).queryByLabelText(BUILDER_IDLE) == null,
    )
    toggle(sheet, 'Setup')
    assert(revealOf(field(sheet, BUILDER_HOURS)).hasAttribute('data-open'))
    await collapses(
      testers,
      () => toggle(sheet, 'Tester'),
      () => within(sheet).queryByLabelText(HOURS) == null,
    )
    assert.deepEqual(shown(sheet), {})
  })

  it('U13 checks each tester field, and saves the four for a tester pool; one that is only a tester sends its stored builder values', async () => {
    const put = held()
    openCloud({
      [PATHS.pools]: [
        pool({
          labels: ['builder', 'tester'],
          machines: [],
          testerMaxHours: 12,
          testerIdleMinutes: 45,
          testerCpuPercent: 1.5,
          testerSentKbps: 9,
        }),
      ],
      [`PUT ${PATHS.pools}/linux-cloud`]: put.reply,
    })
    const sheet = await edit('linux-cloud')
    assert.deepEqual(shown(sheet), {
      [HOURS]: '12',
      [IDLE]: '45',
      [CPU]: '1.5',
      [SENT]: '9',
    })
    const says = (label: string): string | undefined => {
      const input = field(sheet, label)
      return input.getAttribute('aria-invalid') === 'true'
        ? (input.getAttribute('aria-describedby') ?? '')
            .split(' ')
            .map((id) => document.getElementById(id)?.textContent ?? '')
            .join(' ')
        : undefined
    }
    const whole = (range: string): string => `A whole number from ${range}.`
    const cpu = 'A number from 0.1 to 100, with at most one decimal.'
    for (const [label, value, error] of [
      [HOURS, '0', whole('1 to 720')],
      [HOURS, '0.5', whole('1 to 720')],
      [HOURS, '721', whole('1 to 720')],
      [IDLE, '9', whole('10 to 1440')],
      [IDLE, '0.5', whole('10 to 1440')],
      [IDLE, '1441', whole('10 to 1440')],
      [CPU, '0', cpu],
      [CPU, '0.55', cpu],
      [CPU, '100.1', cpu],
      [CPU, '', cpu],
      [SENT, '1', whole('2 to 100000')],
      [SENT, '0.5', whole('2 to 100000')],
      [SENT, '100001', whole('2 to 100000')],
    ] as const) {
      const was = field(sheet, label).value
      type(sheet, label, value)
      await save(sheet)
      assert(says(label)?.includes(error), `${label} ${value}: ${says(label)}`)
      for (const other of [HOURS, IDLE, CPU, SENT])
        if (other !== label) assert.equal(says(other), undefined, other)
      type(sheet, label, was)
    }
    assert.equal(put.body(), undefined)
    // What is left in a field that went is not checked or sent.
    type(sheet, BUILDER_IDLE, 'soon')
    toggle(sheet, 'Builder')
    type(sheet, IDLE, '20')
    type(sheet, CPU, '0.5')
    await save(sheet)
    await until(() => put.body() != null, 'the request')
    const body = put.body() as Record<string, unknown>
    assert.deepEqual(
      [body.labels, body.ttlMinutes, body.maxHoursPerNode],
      [['tester'], 60, 24],
    )
    assert.deepEqual(
      [
        body.testerMaxHours,
        body.testerIdleMinutes,
        body.testerCpuPercent,
        body.testerSentKbps,
      ],
      [12, 20, 0.5, 9],
    )
  })

  it('U13 sends no tester value once Tester is off, whatever was typed', async () => {
    const put = held()
    openCloud({
      [PATHS.pools]: [
        pool({
          labels: ['builder', 'tester'],
          machines: [],
          testerMaxHours: 8,
          testerIdleMinutes: 30,
          testerCpuPercent: 0.5,
          testerSentKbps: 2,
        }),
      ],
      [`PUT ${PATHS.pools}/linux-cloud`]: put.reply,
    })
    const sheet = await edit('linux-cloud')
    type(sheet, IDLE, 'never')
    toggle(sheet, 'Tester')
    await save(sheet)
    await until(() => put.body() != null, 'the request')
    assert.deepEqual(
      Object.keys(put.body() as object).filter((key) =>
        key.startsWith('tester'),
      ),
      [],
    )
  })

  it('U13 a macOS image collapses all but the hours, which are all it sends', async () => {
    const add = held()
    openCloud({
      [PATHS.vmHosts]: [macHost()],
      [`POST ${PATHS.pools}`]: add.reply,
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Add a pool on macmini' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Add a pool on macmini',
    })
    type(sheet, 'Name', 'mac-tests')
    toggle(sheet, 'Tester')
    assert.deepEqual(shown(sheet), DEFAULTS)
    type(sheet, IDLE, 'never')
    await collapses(
      revealOf(field(sheet, IDLE)),
      () =>
        void fireEvent.change(
          within(sheet).getByRole('combobox', { name: 'Base image' }),
          { target: { value: 'macos-tahoe-base' } },
        ),
      () => within(sheet).queryByLabelText(IDLE) == null,
    )
    assert.deepEqual(shown(sheet), { [HOURS]: '8' })
    type(sheet, HOURS, '6')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add pool' }))
    await until(() => add.body() != null, 'the request')
    assert.deepEqual(
      Object.entries(add.body() as object).filter(([key]) =>
        key.startsWith('tester'),
      ),
      [['testerMaxHours', 6]],
    )
  })

  it('U13 the row says when builders and testers retire, each for a pool that has them', () => {
    const tester = {
      testerMaxHours: 8,
      testerIdleMinutes: 30,
      testerCpuPercent: 0.5,
      testerSentKbps: 2,
    }
    const builders = 'retire builders after 60 idle minutes or 24 hours'
    const testers = 'retire testers after 30 idle minutes or 8 hours'
    for (const [fields, line] of [
      [{ labels: ['builder'] }, builders],
      [{ labels: ['big'] }, builders],
      [{ labels: ['tester', 'big'], ...tester }, testers],
      [
        { labels: ['builder', 'tester'], ...tester },
        `${builders} · ${testers}`,
      ],
      [{ labels: ['tester', 'setup'], ...tester }, `${builders} · ${testers}`],
      [
        { labels: ['tester'], testerMaxHours: 8 },
        'retire testers after 8 hours',
      ],
      [
        { labels: ['tester'], testerMaxHours: 1, testerIdleMinutes: 10 },
        'retire testers after 10 idle minutes or 1 hour',
      ],
      // The label does nothing on NoMac.
      [{ labels: ['tester'], provider: 'nomac' }, builders],
      [
        { labels: [], browsers: counts({ generic: 1 }) },
        'retire after 60 idle minutes or 24 hours',
      ],
    ] as Array<[Partial<Pool>, string]>)
      assert.equal(retirement(pool(fields)), line)
  })

  it('U13 the retirement line swaps when what it says changes, and not with a machine count', async () => {
    const saved = poolsPoll.ms
    poolsPoll.ms = 30
    try {
      const tester = (fields: Partial<Pool>): Pool =>
        pool({
          labels: ['tester'],
          machines: [],
          testMachines: 0,
          testerMaxHours: 8,
          testerIdleMinutes: 30,
          ...fields,
        })
      const app = openCloud({ [PATHS.pools]: [tester({})] })
      const card = await poolsCard()
      await within(card).findByText('linux-cloud')
      const line = (minutes: number): HTMLElement =>
        sub(
          row(card, 'linux-cloud'),
          `retire testers after ${minutes} idle minutes or 8 hours`,
        )
      const first = line(30)
      assert(first.matches('.m-resize > .m-swap'))
      app.node.set(PATHS.pools, [tester({ testMachines: 1 })])
      await until(
        () => text(row(card, 'linux-cloud')).includes('and 1 test'),
        'the count',
      )
      assert.equal(line(30), first, 'the same line')
      app.node.set(PATHS.pools, [tester({ testerIdleMinutes: 20 })])
      await until(() => !first.isConnected, 'the new line')
      assert(line(20).matches('.m-resize > .m-swap'))
    } finally {
      poolsPoll.ms = saved
    }
  })
})

describe('A permanent cloud node’s labels', () => {
  it('U15 offers Builder and Setup, takes a label of another form or none, and asks before losing a real change only', async () => {
    const create = held()
    openNodes({ [`POST ${PATHS.cloudNodes}`]: create.reply })
    const open = async (): Promise<HTMLElement> => {
      fireEvent.click(
        await within(await cloudCard()).findByRole('button', {
          name: 'Create a node on DigitalOcean',
        }),
      )
      return await screen.findByRole('dialog', {
        name: 'Create a node on DigitalOcean',
      })
    }
    let sheet = await open()
    assert.deepEqual(labelsShown(sheet), {
      offered: ['Builder', 'Setup'],
      on: ['Builder'],
      other: '',
    })
    // The same label another way is no change.
    setLabels(sheet, ['Builder'], 'builder')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed, unasked')
    sheet = await open()
    setLabels(sheet, [], '')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const asked = await screen.findByRole('alertdialog')
    fireEvent.click(within(asked).getByRole('button', { name: 'Keep editing' }))
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'linux-2' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create node' }))
    await until(() => create.body() != null, 'the request')
    assert.deepEqual((create.body() as { labels: string[] }).labels, [])
  })
})
