import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type {
  NodeBrowsersView,
  NodeDevicesView,
} from '../../../shared/api/testDevices.js'
import { hidePage, until, type Harness, type Reply } from '../../test/render.js'
import {
  browsersView,
  HOST_BROWSERS,
  linuxProbe,
  macProbe,
  MASTER_BROWSERS,
  openSettings,
  recorder,
  text,
  toasted,
  WORKER_BROWSERS,
} from '../../test/settings.js'
import { glyph } from '../../ui/icons.js'
import {
  browsersFormInput,
  browsersPollDelay,
  countsChanged,
  withdrawnNotice,
} from './NodeBrowsers.js'
import { settling } from './NodesTab.js'

afterEach(() => cleanup())

/** Clicks a device's row in a node editor's list, so the right column shows it. */
const choose = async (sheet: HTMLElement, name: string): Promise<void> => {
  const list = await within(sheet).findByRole('listbox')
  const row = within(list)
    .getAllByRole('option')
    .find((option) => option.querySelector('strong')?.textContent === name)
  assert.ok(row, `no row ${name}`)
  fireEvent.click(row)
}

const WORKER_DEVICES = '/api/v2/nodes/fp-studio/devices'
const HOST_DEVICES = '/api/v2/nodes/fp-linux/devices'

/** A node's devices view: nothing shared or found, applied. */
const devicesView = (
  node: NodeDevicesView['node'],
  fields: Partial<NodeDevicesView> = {},
): NodeDevicesView => ({
  node,
  shared: [],
  discovered: [],
  engine: {},
  applied: { revision: 1, at: 1 },
  pending: false,
  browsers: 0,
  ...fields,
})

const studio = devicesView(
  {
    fingerprint: 'fp-studio',
    name: 'studio',
    meshName: 'studio',
    role: 'worker',
    connected: true,
  },
  {
    browsers: 4,
    shared: [
      {
        id: 'a-1',
        name: 'Pixel 8',
        description: '',
        unshareAfterLease: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    discovered: [
      { id: 'a-1', name: 'Pixel 8', platform: 'android', shared: true },
    ],
    engine: { adbPath: '/opt/adb' },
  },
)

const linux = devicesView({
  fingerprint: 'fp-linux',
  name: 'linux',
  role: 'host',
  connected: true,
})

/** The Nodes tab of Test devices, as a manager, with the fixtures' browsers. */
const openNodes = (extra: Record<string, Reply> = {}): Harness =>
  openSettings(
    {
      [WORKER_DEVICES]: studio,
      [HOST_DEVICES]: linux,
      '/api/v2/settings/testSecrets': { screens: {}, shaping: {}, ai: {} },
      ...extra,
    },
    'manager',
    '/test-devices?tab=nodes',
  )

/** Opens a node's editor and answers its sheet. */
const editor = async (name: string): Promise<HTMLElement> => {
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }))
  return await screen.findByRole('dialog', { name: `${name}’s test devices` })
}

/** The Browsers block of a node's editor, once its view is drawn. */
const block = async (name: string): Promise<HTMLElement> => {
  const sheet = await editor(name)
  const found = await within(sheet).findByRole('region', { name: 'Browsers' })
  await within(found).findByText(/^Total:|^No browser reported yet/)
  return found
}

/** A set's row in a block, by its title. */
const row = (form: HTMLElement, title: string): HTMLElement => {
  const rows = [...form.querySelectorAll<HTMLElement>('.m-list__row')].filter(
    (item) => item.querySelector('.m-list__title')?.textContent === title,
  )
  assert.equal(rows.length, 1, `one row titled ${title}`)
  return rows[0]!
}

/** The titles of the set rows drawn in a block. */
const titles = (form: HTMLElement): Array<string | null | undefined> =>
  [...form.querySelectorAll('.m-browsers__set .m-list__title')].map(
    (title) => title.textContent,
  )

/** The editor's Save. */
const saveOf = (sheet: HTMLElement): HTMLButtonElement =>
  within(sheet).getByRole('button', { name: 'Save' }) as HTMLButtonElement

/** Closes an editor with its footer's Close, and waits for it to leave. */
const close = async (sheet: HTMLElement): Promise<void> => {
  fireEvent.click(
    within(sheet.querySelector<HTMLElement>('footer')!).getByRole('button', {
      name: 'Close',
    }),
  )
  await until(() => screen.queryByRole('dialog') == null, 'the editor closed')
}

/** The sheet of the block. */
const sheetOf = (form: HTMLElement): HTMLElement =>
  form.closest<HTMLElement>('dialog')!

/** The `Reveal` an element is drawn in. */
const revealOf = (element: Element): HTMLElement =>
  element.closest<HTMLElement>('.m-grow')!

describe('Test devices → Nodes → a node’s browsers', () => {
  it('U39 a set row: title and features on the left, a 0–16 stepper on the right, no other control; 0 takes the set out of the total', async () => {
    openNodes()
    const form = await block('studio')
    const gpu = row(form, 'GPU')
    assert.equal(
      gpu.querySelector('.m-list__main .m-list__sub')?.textContent,
      'GPU',
    )
    assert.equal(
      row(form, 'GPU + video decode + HEVC').querySelector('.m-list__sub')
        ?.textContent,
      'GPU, Video decode, HEVC',
    )
    assert.equal(
      row(form, 'Generic').querySelector('.m-list__sub')?.textContent,
      'GPU off',
    )
    // No on/off control: a count only, 0 is off.
    assert.equal(within(form).queryByRole('checkbox'), null)
    assert.equal(within(form).queryByRole('switch'), null)
    const count = within(gpu).getByRole('textbox', {
      name: 'Browsers for GPU',
    }) as HTMLInputElement
    assert.ok(count.closest('.m-list__end--field'))
    assert.equal(
      document.getElementById(
        count.getAttribute('aria-describedby')?.split(' ')[0] ?? '',
      )?.textContent,
      '0–16. With 0 this set is off.',
    )
    assert.equal(count.value, '2')
    within(form).getByText('Total: 4 browsers')
    const fewer = within(gpu).getByRole('button', { name: 'Fewer browsers' })
    const more = within(gpu).getByRole('button', { name: 'More browsers' })
    fireEvent.click(fewer)
    fireEvent.click(fewer)
    assert.equal(count.value, '0')
    assert.equal((fewer as HTMLButtonElement).disabled, true)
    within(form).getByText('Total: 2 browsers')
    fireEvent.change(count, { target: { value: '17' } })
    fireEvent.blur(count)
    assert.equal(count.value, '16')
    assert.equal((more as HTMLButtonElement).disabled, true)
    for (const typed of ['-1', '1.5']) {
      fireEvent.change(count, { target: { value: typed } })
      fireEvent.blur(count)
      assert.equal(count.value, '16')
    }
    within(form).getByText('Total: 18 browsers')
  })

  it('U39a a count erased by keyboard shows empty, takes the retyped count, and Save sends it alone', async () => {
    const write = recorder(() => ({ status: 200, body: browsersView() }))
    const devices = recorder(() => ({ status: 200, body: studio }))
    openNodes({
      [`PUT ${WORKER_BROWSERS}`]: write.reply,
      [`PUT ${WORKER_DEVICES}`]: devices.reply,
    })
    const form = await block('studio')
    const count = within(row(form, 'GPU')).getByRole('textbox', {
      name: 'Browsers for GPU',
    }) as HTMLInputElement
    fireEvent.change(count, { target: { value: '1' } })
    fireEvent.change(count, { target: { value: '' } })
    assert.equal(count.value, '')
    fireEvent.change(count, { target: { value: '5' } })
    fireEvent.blur(count)
    assert.equal(count.value, '5')
    within(form).getByText('Total: 7 browsers')
    fireEvent.click(saveOf(sheetOf(form)))
    await toasted('Saved studio')
    assert.deepEqual(write.bodies, [
      { sets: { generic: 0, gpu: 5, videoDecode: 1, hevc: 1 } },
    ])
    // Only the counts changed: the devices are not sent.
    assert.deepEqual(devices.bodies, [])
  })

  it('U40 browsersFormInput sends every set, keeps the withdrawn sets as stored, and totals the supported sets; countsChanged reads the shown sets', () => {
    const view = {
      sets: { generic: 2, gpu: 3, videoDecode: 4, hevc: 5 },
      supported: ['generic', 'gpu'] as NodeBrowsersView['supported'],
    }
    const form = { generic: 0, gpu: 16, videoDecode: 0, hevc: 9 }
    assert.deepEqual(browsersFormInput(form, view), {
      body: { sets: { generic: 0, gpu: 16, videoDecode: 4, hevc: 5 } },
      total: 16,
    })
    assert.equal(countsChanged(form, view), true)
    // A withdrawn set's count is not shown, so it changes nothing.
    assert.equal(
      countsChanged({ ...view.sets, videoDecode: 0, hevc: 0 }, view),
      false,
    )
    assert.equal(
      withdrawnNotice({
        set: 'videoDecode',
        count: 2,
        missing: ['videoDecode'],
      }),
      'GPU + video decode: 2 browsers withdrawn — video decode is no longer detected. The count is kept.',
    )
    assert.equal(
      withdrawnNotice({
        set: 'hevc',
        count: 1,
        missing: ['gpu', 'videoDecode', 'hevc'],
      }),
      'GPU + video decode + HEVC: 1 browser withdrawn — GPU, video decode and HEVC are no longer detected. The count is kept.',
    )
    assert.equal(
      withdrawnNotice({ set: 'generic', count: 2, missing: [] }),
      'Generic: 2 browsers withdrawn — no browser is detected. The count is kept.',
    )
    const saved = settling.ms
    settling.ms = 2_000
    try {
      assert.deepEqual(
        [0, 1, 2, 3, 4, 10].map(browsersPollDelay),
        [2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
      )
    } finally {
      settling.ms = saved
    }
  })

  it('U41 the block: Browsers and a tinted Re-check, no Edit, Cancel or Save of its own; badges, the checked time, the LAN help; in a Resize, each set row in its own Reveal', async () => {
    openNodes()
    const form = await block('studio')
    assert.equal(
      form.closest('.m-testdevices__editor > .m-stack'),
      form.parentElement,
    )
    assert.equal(
      form.parentElement!.firstElementChild,
      form,
      'Browsers is first in the left column',
    )
    const heading = form.querySelector(':scope > .m-row.m-row--between')!
    assert.equal(
      heading.querySelector('h3.m-t-headline')?.textContent,
      'Browsers',
    )
    const buttons = within(heading as HTMLElement).getAllByRole('button')
    assert.deepEqual(
      buttons.map((button) => text(button).trim()),
      ['Re-check'],
    )
    assert.ok(
      buttons[0]!.matches('.m-btn--tinted.m-btn--sm'),
      buttons[0]!.className,
    )
    for (const name of ['Edit', 'Cancel', 'Save'])
      assert.equal(within(form).queryByRole('button', { name }), null, name)
    const chips = [...form.querySelectorAll('.m-chip')]
    assert.deepEqual(
      chips
        .filter((chip) => chip.className === 'm-chip')
        .map((chip) => chip.textContent),
      ['GPU', 'Video decode', 'HEVC'],
    )
    const checked = within(form).getByText(/^Checked 5m ago/)
    assert.ok(checked.matches('p.m-t-callout.m-secondary'))
    assert.ok(revealOf(checked).hasAttribute('data-open'))
    assert.equal(
      checked.querySelector('.m-chip--mono')?.textContent,
      'Chrome/131.0.6778.86',
    )
    const said = within(form).getByText(
      /can open the web services on the rest of this node’s network \(its LAN\)/,
    ).textContent!
    assert.match(
      said,
      /but nothing on the node itself \(its loopback, its own addresses or its files\)/,
    )
    assert.match(said, /nor a link-local or cloud metadata address/)
    // The content sits in a Resize; each set row in its own li and Reveal.
    assert.ok(form.querySelector(':scope > .m-resize > .m-stack'))
    const sets = [...form.querySelectorAll('li.m-browsers__set')]
    assert.equal(sets.length, 4)
    for (const set of sets) {
      const grow = set.querySelector(':scope > .m-grow')!
      assert.ok(grow.hasAttribute('data-open'))
      assert.ok(
        grow.querySelector(
          ':scope > .m-grow__clip > .m-grow__pad > .m-resize > .m-swap > div.m-list__row:first-child',
        ),
      )
    }
    within(form).getByText('Total: 4 browsers')
  })

  it('U41 the probe’s states: No browser and a bare Failed as pills, the error, withdrawn sets and the older-node notice, each in a Reveal', async () => {
    openNodes({
      [WORKER_BROWSERS]: browsersView({
        probe: linuxProbe({ state: 'noBrowser', browser: undefined }),
        supported: [],
      }),
      [HOST_BROWSERS]: browsersView({
        node: {
          fingerprint: 'fp-linux',
          name: 'linux',
          role: 'host',
          connected: false,
        },
        probe: macProbe({
          state: 'failed',
          gpu: false,
          videoDecode: false,
          hevc: false,
          error: 'Chrome exited before its page loaded',
        }),
        supported: ['generic'],
        notice: 'linux runs an older Mason: update it to check its browser.',
      }),
      [MASTER_BROWSERS]: browsersView({
        node: {
          fingerprint: 'fp-master',
          name: 'mini',
          role: 'master',
          connected: true,
        },
        probe: macProbe({ hevc: false, videoDecode: false }),
        sets: { generic: 0, gpu: 1, videoDecode: 2, hevc: 0 },
        supported: ['generic', 'gpu'],
        withdrawn: [{ set: 'videoDecode', count: 2, missing: ['videoDecode'] }],
        total: 1,
      }),
    })
    const worker = await block('studio')
    const none = within(worker).getByText('No browser')
    assert.ok(none.closest('.m-status'))
    assert.equal(worker.querySelector('.m-chip:not(.m-chip--mono)'), null)
    assert.deepEqual(titles(worker), [])
    await close(sheetOf(worker))
    const host = await block('linux')
    assert.deepEqual(
      [...host.querySelectorAll('.m-status')].map((pill) => text(pill).trim()),
      ['Failed'],
    )
    const failed = within(host).getByText(
      'The check failed: Chrome exited before its page loaded',
    )
    assert.ok(revealOf(failed).hasAttribute('data-open'))
    const older = within(host).getByText(/runs an older Mason/)
    assert.ok(older.closest('.m-callout.m-settings__notice'))
    assert.ok(revealOf(older).hasAttribute('data-open'))
    await close(sheetOf(host))
    const master = await block('mini')
    const notice = within(master).getByText(
      'GPU + video decode: 2 browsers withdrawn — video decode is no longer detected. The count is kept.',
    )
    const callout = notice.closest('.m-callout.m-settings__notice')!
    assert.equal(
      callout.querySelector('.m-icon')?.textContent,
      glyph('warning'),
    )
    assert.ok(revealOf(callout).hasAttribute('data-open'))
    assert.deepEqual(titles(master), ['Generic', 'GPU'])
    within(master).getByText('Total: 1 browser')
  })

  it('U41 the block’s own loading and error views, with Retry, inside its Resize', async () => {
    const app = openNodes({
      [WORKER_BROWSERS]: () => new Promise<Response>(() => undefined),
      [HOST_BROWSERS]: { status: 500, body: { error: 'the link dropped' } },
    })
    const sheet = await editor('studio')
    const worker = await within(sheet).findByRole('region', {
      name: 'Browsers',
    })
    const loading = await within(worker).findByRole('status', {
      name: 'Loading studio’s browsers',
    })
    assert.ok(loading.closest('.m-resize'))
    assert.equal(
      (
        within(worker).getByRole('button', {
          name: 'Re-check',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    await close(sheet)
    const host = within(await editor('linux')).getByRole('region', {
      name: 'Browsers',
    })
    const failed = await within(host).findByText(
      'linux’s browsers could not be read: the link dropped',
    )
    assert.ok(failed.closest('.m-resize'))
    app.node.set(
      HOST_BROWSERS,
      browsersView({ probe: linuxProbe(), supported: ['generic'] }),
    )
    fireEvent.click(within(host).getByRole('button', { name: 'Retry' }))
    await within(host).findByText('Total: 0 browsers')
  })

  it('U42 one Save: devices and browsers together, the browsers only where a count changed, a refused browsers PUT kept under the block after the devices saved', async () => {
    const devices = recorder(() => ({ status: 200, body: studio }))
    const write = recorder((_body, n) =>
      n === 1
        ? { status: 200, body: browsersView() }
        : {
            status: 400,
            body: {
              error:
                'studio does not detect HEVC; Re-check if that has changed',
            },
          },
    )
    openNodes({
      [`PUT ${WORKER_DEVICES}`]: devices.reply,
      [`PUT ${WORKER_BROWSERS}`]: write.reply,
      [WORKER_BROWSERS]: browsersView({
        probe: macProbe({ hevc: false }),
        sets: { generic: 0, gpu: 2, videoDecode: 1, hevc: 3 },
        supported: ['generic', 'gpu', 'videoDecode'],
        withdrawn: [{ set: 'hevc', count: 3, missing: ['hevc'] }],
        total: 3,
      }),
    })
    const form = await block('studio')
    const sheet = sheetOf(form)
    assert.deepEqual(titles(form), ['Generic', 'GPU', 'GPU + video decode'])
    within(form).getByText('Total: 3 browsers')
    fireEvent.click(
      within(row(form, 'GPU + video decode')).getByRole('button', {
        name: 'Fewer browsers',
      }),
    )
    fireEvent.click(
      within(row(form, 'Generic')).getByRole('button', {
        name: 'More browsers',
      }),
    )
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: '/usr/bin/adb' },
    })
    fireEvent.click(saveOf(sheet))
    await toasted('Saved studio')
    assert.deepEqual(devices.bodies, [
      {
        devices: [{ id: 'a-1', name: 'Pixel 8' }],
        engine: { adbPath: '/usr/bin/adb' },
      },
    ])
    // Withdrawn sets go back as stored.
    assert.deepEqual(write.bodies, [
      { sets: { generic: 1, gpu: 2, videoDecode: 0, hevc: 3 } },
    ])
    await until(
      () => saveOf(sheet).getAttribute('aria-busy') == null,
      'the save read back',
    )
    // A device change and a count again: the devices save, the counts are refused.
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: '/opt/bin/adb' },
    })
    fireEvent.click(
      within(row(form, 'GPU')).getByRole('button', { name: 'More browsers' }),
    )
    fireEvent.click(saveOf(sheet))
    const refused = await within(form).findByText(
      /studio’s browsers were not saved: studio does not detect HEVC/,
    )
    assert.ok(revealOf(refused).hasAttribute('data-open'))
    // The toast names the part that was saved, never the whole node.
    await toasted('Saved studio’s devices')
    assert.equal(devices.bodies.length, 2)
    assert.equal(write.bodies.length, 2)
    // The counts' part of the draft is kept, so Save can send it again.
    assert.equal(
      (
        within(row(form, 'GPU')).getByRole('textbox', {
          name: 'Browsers for GPU',
        }) as HTMLInputElement
      ).value,
      '3',
    )
    await until(() => !saveOf(sheet).disabled, 'Save enabled for the counts')
  })

  it('U42b Save is greyed out until something differs from what was read, again once undone, and after a save', async () => {
    openNodes({
      [`PUT ${WORKER_DEVICES}`]: recorder(() => ({ status: 200, body: studio }))
        .reply,
    })
    const form = await block('studio')
    const sheet = sheetOf(form)
    const save = saveOf(sheet)
    assert.equal(save.disabled, true, 'disabled on open')
    // A count.
    const more = within(row(form, 'GPU')).getByRole('button', {
      name: 'More browsers',
    })
    const fewer = within(row(form, 'GPU')).getByRole('button', {
      name: 'Fewer browsers',
    })
    fireEvent.click(more)
    assert.equal(save.disabled, false, 'a count')
    fireEvent.click(fewer)
    assert.equal(save.disabled, true, 'the count undone')
    // A device's field.
    await choose(sheet, 'Pixel 8')
    const pixel = within(sheet).getByRole('group', { name: 'Pixel 8' })
    const description = within(pixel).getByLabelText(/^Description/)
    fireEvent.change(description, { target: { value: 'Bench' } })
    assert.equal(save.disabled, false, 'a field')
    fireEvent.change(description, { target: { value: '' } })
    assert.equal(save.disabled, true, 'the field undone')
    // The adb path.
    const adb = within(sheet).getByLabelText(/^adb path/)
    fireEvent.change(adb, { target: { value: '/usr/bin/adb' } })
    assert.equal(save.disabled, false, 'the adb path')
    fireEvent.change(adb, { target: { value: '/opt/adb' } })
    assert.equal(save.disabled, true, 'the adb path undone')
    // The screen checkbox.
    const screenBox = within(sheet).getByRole('checkbox', {
      name: 'Share this node’s screen',
    })
    fireEvent.click(screenBox)
    assert.equal(save.disabled, false, 'the screen')
    fireEvent.click(screenBox)
    assert.equal(save.disabled, true, 'the screen undone')
    // Saved: greyed out again once the node is read back.
    fireEvent.change(description, { target: { value: 'Bench' } })
    fireEvent.click(save)
    await toasted('Saved studio')
    await until(() => save.disabled, 'Save greyed out after the save')
    assert.equal(save.getAttribute('aria-busy'), null)
  })

  it('U42c a refused devices PUT shows above the columns in a Reveal and sends no browsers', async () => {
    const write = recorder(() => ({ status: 200, body: browsersView() }))
    openNodes({
      [`PUT ${WORKER_DEVICES}`]: {
        status: 400,
        body: { error: 'adb path must be absolute' },
      },
      [`PUT ${WORKER_BROWSERS}`]: write.reply,
    })
    const form = await block('studio')
    const sheet = sheetOf(form)
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: 'adb' },
    })
    fireEvent.click(
      within(row(form, 'GPU')).getByRole('button', { name: 'More browsers' }),
    )
    fireEvent.click(saveOf(sheet))
    const line = await within(sheet).findByText('adb path must be absolute')
    assert.ok(line.matches('p.m-field__error'))
    assert.ok(revealOf(line).hasAttribute('data-open'))
    assert.deepEqual(write.bodies, [])
    assert.equal(saveOf(sheet).disabled, false)
  })

  it('U43 Re-check posts the check, shows busy, and reads again until the probe is ok; a refused check shows in a Reveal', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let reads = 0
      let release = (): void => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const checking = browsersView({ probe: macProbe({ state: 'checking' }) })
      let refuse = false
      const app = openNodes({
        [`POST ${WORKER_BROWSERS}/check`]: async () => {
          if (refuse)
            return new Response(JSON.stringify({ error: 'studio is away' }), {
              status: 409,
            })
          await gate
          return new Response(JSON.stringify(checking))
        },
        [WORKER_BROWSERS]: () => {
          reads += 1
          const view =
            reads === 1
              ? browsersView()
              : reads < 4
                ? checking
                : browsersView({
                    probe: macProbe({ checkedAt: new Date().toISOString() }),
                  })
          return new Response(JSON.stringify(view))
        },
      })
      const form = await block('studio')
      within(form).getByText(/^Checked 5m ago/)
      const recheck = within(form).getByRole('button', { name: 'Re-check' })
      fireEvent.click(recheck)
      await until(
        () => app.node.requests.includes(`POST ${WORKER_BROWSERS}/check`),
        'the check',
      )
      assert.equal(recheck.getAttribute('aria-busy'), 'true')
      release()
      await within(form).findByText('Checking')
      within(form).getByText('HEVC')
      await until(() => reads >= 4, 'reads until ok')
      await within(form).findByText(/^Checked now/)
      assert.equal(within(form).queryByText('Checking'), null)
      await until(
        () => recheck.getAttribute('aria-busy') == null,
        'Re-check no longer busy',
      )
      const settled = reads
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads, settled, 'no reads once the probe is ok')
      refuse = true
      fireEvent.click(recheck)
      const error = await within(form).findByText('studio is away')
      assert.ok(revealOf(error).hasAttribute('data-open'))
    } finally {
      settling.ms = saved
    }
  })

  it('U43b Re-check on a never-probed node shows Checking in place of Not checked yet, and its first probe grows the set rows in', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let checking = false
      let done = false
      const fresh = (): NodeBrowsersView =>
        browsersView({
          probe: done
            ? linuxProbe()
            : checking
              ? {
                  state: 'checking',
                  gpu: false,
                  videoDecode: false,
                  hevc: false,
                }
              : null,
          supported: checking ? ['generic'] : [],
        })
      openNodes({
        [`POST ${WORKER_BROWSERS}/check`]: () => {
          checking = true
          return new Response(JSON.stringify(fresh()))
        },
        [WORKER_BROWSERS]: () => new Response(JSON.stringify(fresh())),
      })
      const form = await block('studio')
      within(form).getByText('Not checked yet')
      assert.equal(form.querySelector('li.m-browsers__set'), null)
      fireEvent.click(within(form).getByRole('button', { name: 'Re-check' }))
      await within(form).findByText('Checking')
      assert.equal(within(form).queryByText('Not checked yet'), null)
      done = true
      await within(form).findByText('Total: 0 browsers')
      const set = form.querySelector('li.m-browsers__set')!
      assert.ok(set.querySelector(':scope > .m-grow[data-open]'))
      assert.deepEqual(titles(form), ['Generic'])
    } finally {
      settling.ms = saved
    }
  })

  it('reads no browsers while the page is hidden, and at once when it shows again', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let status = 200
      let reads = 0
      openNodes({
        [WORKER_BROWSERS]: () => {
          reads += 1
          return new Response(
            JSON.stringify(
              status === 200
                ? browsersView({ pending: true })
                : { error: 'No' },
            ),
            { status },
          )
        },
      })
      await block('studio')
      await until(() => reads >= 3, 'polling')
      const wait = async (ms: number): Promise<void> => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms))
        })
      }
      await hidePage(true)
      await wait(50)
      const before = reads
      await wait(300)
      assert.equal(reads, before)
      settling.ms = 60_000
      await hidePage(false)
      assert.equal(reads, before + 1)
      // One a 4xx stopped is not read on return.
      settling.ms = 30
      status = 404
      await hidePage(true)
      await hidePage(false)
      await wait(100)
      const stopped = reads
      await hidePage(true)
      await hidePage(false)
      await wait(100)
      assert.equal(reads, stopped)
    } finally {
      await hidePage(false)
      settling.ms = saved
    }
  })

  it('U43c a slow read is never aborted by the next poll: the next read starts only after it lands', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      let open = 0
      let overlapped = false
      openNodes({
        [WORKER_BROWSERS]: async () => {
          reads += 1
          open += 1
          if (open > 1) overlapped = true
          await new Promise((resolve) => setTimeout(resolve, 80))
          open -= 1
          const view =
            reads < 3
              ? browsersView({ probe: macProbe({ state: 'checking' }) })
              : browsersView({
                  probe: macProbe({ checkedAt: new Date().toISOString() }),
                })
          return new Response(JSON.stringify(view))
        },
      })
      const form = await block('studio')
      await within(form).findByText(/^Checked now/)
      assert.equal(overlapped, false, 'two reads of one block at once')
      assert.equal(reads, 3)
      const settled = reads
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.equal(reads, settled, 'no reads once the probe is ok')
    } finally {
      settling.ms = saved
    }
  })

  it('U43d a node that went away is not polled while its view reads checking or pending', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      openNodes({
        [WORKER_BROWSERS]: () => {
          reads += 1
          return new Response(
            JSON.stringify(
              browsersView({
                node: {
                  fingerprint: 'fp-studio',
                  name: 'studio',
                  meshName: 'studio',
                  role: 'worker',
                  connected: false,
                },
                probe: macProbe({ state: 'checking' }),
                pending: true,
              }),
            ),
          )
        },
      })
      await block('studio')
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads, 1, 'a node that is away was polled')
    } finally {
      settling.ms = saved
    }
  })

  it('U43g a busy block stops polling on a 4xx and shows the error with Retry in a Reveal; on a 5xx it backs off and recovers', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      let answer: 'checking' | 'gone' | 'down' | 'ok' = 'checking'
      openNodes({
        [WORKER_BROWSERS]: () => {
          reads += 1
          if (answer === 'gone')
            return new Response(JSON.stringify({ error: 'no such node' }), {
              status: 404,
            })
          if (answer === 'down')
            return new Response(
              JSON.stringify({ error: 'the master is restarting' }),
              { status: 503 },
            )
          return new Response(
            JSON.stringify(
              answer === 'ok'
                ? browsersView({
                    probe: macProbe({ checkedAt: new Date().toISOString() }),
                  })
                : browsersView({ probe: macProbe({ state: 'checking' }) }),
            ),
          )
        },
      })
      const form = await block('studio')
      await within(form).findByText('Checking')
      answer = 'gone'
      const again = await within(form).findByText(
        'studio’s browsers could not be read again: no such node',
      )
      assert.ok(revealOf(again).hasAttribute('data-open'))
      const stopped = reads
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(reads, stopped, 'a 404 was polled again')
      within(form).getByText('Checking')
      answer = 'down'
      fireEvent.click(within(form).getByRole('button', { name: 'Retry' }))
      await until(() => reads > stopped, 'the retry')
      const retried = reads
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.ok(
        reads - retried <= 3,
        `a failing read was polled ${reads - retried} times in 200 ms`,
      )
      assert.ok(reads > retried, 'a 503 stopped the polling')
      answer = 'ok'
      await within(form).findByText(/^Checked now/)
      assert.equal(within(form).queryByText(/could not be read again/), null)
    } finally {
      settling.ms = saved
    }
  })

  it('U43e a node that has reported no probe says so instead of offering its counts', async () => {
    openNodes({
      [WORKER_BROWSERS]: browsersView({
        probe: null,
        sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
        supported: ['generic'],
        total: 2,
      }),
    })
    const form = await block('studio')
    const line = within(form).getByText(
      'No browser reported yet: 2 browsers set, offered once this node’s engine reports one',
    )
    // Keyed by its count in a Resize, as the total is.
    assert.ok(line.parentElement!.matches('.m-resize > .m-swap'))
    assert.equal(within(form).queryByText(/^Total:/), null)
  })

  it('U43h read again with the GPU withdrawn, the GPU row’s Reveal closes and holds nothing while Generic stays; its notice grows in', async () => {
    const app = openNodes({
      [WORKER_BROWSERS]: browsersView({
        sets: { generic: 1, gpu: 2, videoDecode: 0, hevc: 0 },
        total: 3,
      }),
      [`POST ${WORKER_BROWSERS}/check`]: () =>
        new Response(JSON.stringify(browsersView())),
    })
    const form = await block('studio')
    assert.deepEqual(titles(form), [
      'Generic',
      'GPU',
      'GPU + video decode',
      'GPU + video decode + HEVC',
    ])
    app.node.set(
      WORKER_BROWSERS,
      browsersView({
        probe: macProbe({ gpu: false, videoDecode: false, hevc: false }),
        sets: { generic: 1, gpu: 2, videoDecode: 0, hevc: 0 },
        supported: ['generic'],
        withdrawn: [{ set: 'gpu', count: 2, missing: ['gpu'] }],
        total: 1,
      }),
    )
    fireEvent.click(within(form).getByRole('button', { name: 'Re-check' }))
    const notice = await within(form).findByText(
      'GPU: 2 browsers withdrawn — GPU is no longer detected. The count is kept.',
    )
    assert.ok(revealOf(notice).hasAttribute('data-open'))
    const sets = [...form.querySelectorAll('li.m-browsers__set')]
    assert.equal(sets.length, 4, 'a withdrawn set keeps its li')
    const [generic, gpu] = sets
    assert.ok(generic!.querySelector(':scope > .m-grow[data-open]'))
    const closed = gpu!.querySelector(':scope > .m-grow')!
    assert.equal(closed.hasAttribute('data-open'), false)
    assert.equal(closed.querySelector('.m-grow__pad')!.children.length, 0)
    assert.equal(
      within(form).queryByRole('textbox', { name: 'Browsers for GPU' }),
      null,
    )
    assert.deepEqual(titles(form), ['Generic'])
    within(form).getByText('Total: 1 browser')
  })

  it('U44a a pool machine’s node: its pool’s counts read-only, the notice with its link to the Cloud page, and Save sends no browsers', async () => {
    const devices = recorder(() => ({ status: 200, body: studio }))
    const write = recorder(() => ({ status: 200, body: browsersView() }))
    openNodes({
      [`PUT ${WORKER_DEVICES}`]: devices.reply,
      [`PUT ${WORKER_BROWSERS}`]: write.reply,
      [WORKER_BROWSERS]: browsersView({
        pool: 'pve-browsers',
        sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
        total: 2,
      }),
    })
    const form = await block('studio')
    const sheet = sheetOf(form)
    // No stepper: each row ends with its count as text.
    assert.equal(within(form).queryAllByRole('textbox').length, 0)
    assert.equal(
      within(form).queryAllByRole('button', { name: /browsers$/ }).length,
      0,
    )
    const generic = row(form, 'Generic')
    assert.equal(
      text(generic.querySelector('.m-list__end')),
      '2 browsers',
      'the count as text',
    )
    assert.ok(
      generic.querySelector(
        '.m-list__end:not(.m-list__end--field) > .m-list__sub',
      ),
    )
    assert.equal(
      text(row(form, 'GPU').querySelector('.m-list__end')),
      '0 browsers',
    )
    within(form).getByText('Total: 2 browsers')
    const notice = within(form).getByText(
      (_, element) =>
        element?.matches('.m-callout > span') === true &&
        element.textContent ===
          'Set by the pve-browsers pool. Change it on the Cloud page.',
    )
    assert.ok(revealOf(notice).hasAttribute('data-open'))
    const link = within(notice).getByRole('link', { name: 'Cloud' })
    assert.equal(link.getAttribute('href'), '/cloud')
    // Re-check stays.
    within(form).getByRole('button', { name: 'Re-check' })
    // A device change saves the devices alone.
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: '/usr/bin/adb' },
    })
    fireEvent.click(saveOf(sheet))
    await toasted('Saved studio')
    assert.equal(devices.bodies.length, 1)
    assert.equal(write.bodies.length, 0)
    assert.equal(
      countsChanged(
        { generic: 5, gpu: 1, videoDecode: 0, hevc: 0 },
        {
          pool: 'pve-browsers',
          sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
          supported: ['generic', 'gpu'],
        },
      ),
      false,
    )
  })

  it('U44b a re-read that gains the pool swaps each whole row to its text and grows the notice in; one that loses it swaps them back', async () => {
    const own = browsersView({
      sets: { generic: 1, gpu: 0, videoDecode: 0, hevc: 0 },
      total: 1,
    })
    const pooled = browsersView({
      pool: 'pve-browsers',
      sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
      total: 2,
    })
    const app = openNodes({
      [WORKER_BROWSERS]: own,
      [`POST ${WORKER_BROWSERS}/check`]: () =>
        new Response(JSON.stringify(own)),
    })
    const form = await block('studio')
    const sheet = sheetOf(form)
    const generic = form.querySelector<HTMLElement>('li.m-browsers__set')!
    const resize = generic.querySelector<HTMLElement>('.m-resize')!
    const stepperRow = resize.querySelector<HTMLElement>(':scope > .m-swap')!
    // The whole row is the swap's child, not only its end.
    assert.ok(stepperRow.querySelector(':scope > .m-list__row .m-list__title'))
    within(stepperRow).getByRole('textbox', { name: 'Browsers for Generic' })
    const notice = (): HTMLElement | null =>
      within(form).queryByText(/^Set by the/, { selector: '.m-callout > span' })
    assert.equal(notice(), null)
    // A draft count, then the pool: the draft is no longer Save's.
    fireEvent.click(
      within(row(form, 'GPU')).getByRole('button', { name: 'More browsers' }),
    )
    assert.equal(saveOf(sheet).disabled, false)
    app.node.set(WORKER_BROWSERS, pooled)
    fireEvent.click(within(form).getByRole('button', { name: 'Re-check' }))
    await until(() => notice() != null, 'the notice')
    assert.ok(revealOf(notice()!).hasAttribute('data-open'))
    // The same Resize, a new keyed row: the text one; the stepper's is gone.
    assert.ok(resize.isConnected)
    const textRow = resize.querySelector<HTMLElement>(':scope > .m-swap')!
    assert.notEqual(textRow, stepperRow)
    assert.equal(stepperRow.isConnected, false)
    assert.equal(text(textRow.querySelector('.m-list__end')), '2 browsers')
    assert.equal(within(form).queryAllByRole('textbox').length, 0)
    within(form).getByText('Total: 2 browsers')
    assert.equal(saveOf(sheet).disabled, true)
    // Losing the pool: the notice collapses and the steppers swap back.
    app.node.set(WORKER_BROWSERS, own)
    fireEvent.click(within(form).getByRole('button', { name: 'Re-check' }))
    await until(
      () => within(form).queryAllByRole('textbox').length > 0,
      'the steppers back',
    )
    assert.equal(notice(), null)
    const back = resize.querySelector<HTMLElement>(':scope > .m-swap')!
    assert.notEqual(back, textRow)
    assert.equal(textRow.isConnected, false)
    within(back).getByRole('textbox', { name: 'Browsers for Generic' })
  })
})
