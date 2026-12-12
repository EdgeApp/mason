import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type { NodeBrowsersView } from '../../../../shared/api/testDevices.js'
import {
  nodeInfo,
  renderApp,
  shellReplies,
  until,
} from '../../../test/render.js'
import {
  browsersView,
  card,
  HOST_BROWSERS,
  linuxProbe,
  macProbe,
  MASTER_BROWSERS,
  openSettings,
  recorder,
  sessionWithout,
  settingsReplies,
  text,
  toasted,
  WORKER_BROWSERS,
} from '../../../test/settings.js'
import { glyph } from '../../../ui/icons.js'
import { settling } from '../../testDevices/NodesTab.js'
import {
  browsersFormInput,
  browsersPollDelay,
  withdrawnNotice,
} from './browsers.js'

afterEach(() => cleanup())

/** A node's block in the Browsers card, once its view is drawn. */
const block = async (name: string): Promise<HTMLElement> => {
  const section = await card(/^Browsers/)
  const found = await within(section).findByRole('region', { name })
  await within(found).findByText(
    /^This node offers|^Total:|^No browser reported yet/,
  )
  return found
}

/** A set's row in a block's form, by its title. */
const row = (form: HTMLElement, title: string): HTMLElement => {
  const rows = within(form)
    .getAllByRole('listitem')
    .filter(
      (item) => item.querySelector('.m-list__title')?.textContent === title,
    )
  assert.equal(rows.length, 1, `one row titled ${title}`)
  return rows[0]!
}

/** Opens a block's form. */
const edit = async (name: string): Promise<HTMLElement> => {
  const found = await block(name)
  fireEvent.click(within(found).getByRole('button', { name: 'Edit' }))
  return within(found).getByRole('form', { name: `${name}’s browsers` })
}

describe('Settings → Browsers', () => {
  it('U39 a set row: title and features on the left, a 0–16 stepper on the right, no other control; 0 takes the set out of the total', async () => {
    openSettings({}, 'manager')
    const form = await edit('studio')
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
    // The range and what 0 does, read with the field.
    assert.equal(
      document.getElementById(
        count.getAttribute('aria-describedby')?.split(' ')[0] ?? '',
      )?.textContent,
      '0–16. With 0 this set is off.',
    )
    assert.equal(count.value, '2')
    const generic = within(row(form, 'Generic')).getByRole('textbox', {
      name: 'Browsers for Generic',
    }) as HTMLInputElement
    assert.equal(generic.value, '0')
    within(form).getByText('Total: 4 browsers')
    const fewer = within(gpu).getByRole('button', { name: 'Fewer browsers' })
    const more = within(gpu).getByRole('button', { name: 'More browsers' })
    fireEvent.click(fewer)
    assert.equal(count.value, '1')
    assert.equal((fewer as HTMLButtonElement).disabled, false)
    fireEvent.click(fewer)
    assert.equal(count.value, '0')
    assert.equal((fewer as HTMLButtonElement).disabled, true)
    within(form).getByText('Total: 2 browsers')
    // Still shown at 0, so it can be raised again.
    assert.ok(within(gpu).getByRole('textbox', { name: 'Browsers for GPU' }))
    fireEvent.change(count, { target: { value: '17' } })
    fireEvent.blur(count)
    assert.equal(count.value, '16')
    assert.equal((more as HTMLButtonElement).disabled, true)
    // Only a whole number is taken: -1 and 1.5 leave the count as it was.
    for (const typed of ['-1', '1.5']) {
      fireEvent.change(count, { target: { value: typed } })
      fireEvent.blur(count)
      assert.equal(count.value, '16')
    }
    fireEvent.change(count, { target: { value: '0' } })
    fireEvent.blur(count)
    assert.equal(count.value, '0')
    within(form).getByText('Total: 2 browsers')
  })

  it('U39a a count erased by keyboard shows empty, takes the retyped count, and Save sends it; erased and left, it shows the count again', async () => {
    const write = recorder(() => ({ status: 200, body: browsersView() }))
    openSettings({ [`PUT ${WORKER_BROWSERS}`]: write.reply }, 'manager')
    const form = await edit('studio')
    const gpu = row(form, 'GPU')
    const count = within(gpu).getByRole('textbox', {
      name: 'Browsers for GPU',
    }) as HTMLInputElement
    fireEvent.change(count, { target: { value: '16' } })
    assert.equal(count.value, '16')
    // Backspace twice, as a keyboard erases it.
    fireEvent.change(count, { target: { value: '1' } })
    fireEvent.change(count, { target: { value: '' } })
    assert.equal(count.value, '')
    fireEvent.change(count, { target: { value: '5' } })
    fireEvent.blur(count)
    assert.equal(count.value, '5')
    within(form).getByText('Total: 7 browsers')
    // Erased and left empty, the field shows the count it holds.
    fireEvent.change(count, { target: { value: '' } })
    fireEvent.blur(count)
    assert.equal(count.value, '5')
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await toasted('Browsers saved')
    assert.deepEqual(write.bodies, [
      {
        sets: {
          generic: 0,
          gpu: 5,
          videoDecode: 1,
          hevc: 1,
        },
      },
    ])
  })

  it('U40 browsersFormInput sends every set, keeps the withdrawn sets as stored, and totals the supported sets', () => {
    const view = {
      sets: { generic: 2, gpu: 3, videoDecode: 4, hevc: 5 },
      supported: ['generic', 'gpu'] as NodeBrowsersView['supported'],
    }
    const form = {
      generic: 0,
      gpu: 16,
      // What the form holds for sets it does not show is ignored.
      videoDecode: 0,
      hevc: 9,
    }
    assert.deepEqual(browsersFormInput(form, view), {
      body: { sets: { generic: 0, gpu: 16, videoDecode: 4, hevc: 5 } },
      total: 16,
    })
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
    // Generic needs no capability: it goes when no browser is detected.
    assert.equal(
      withdrawnNotice({ set: 'generic', count: 2, missing: [] }),
      'Generic: 2 browsers withdrawn — no browser is detected. The count is kept.',
    )
    // The wait between reads of a busy block whose reads fail doubles,
    // up to 30 s.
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

  it('U41 the read view: the master first, then each paired node by name; badges, checked time, the read list and the heading row', async () => {
    openSettings({}, 'manager')
    const section = await card(/^Browsers/)
    await block('studio')
    assert.deepEqual(
      within(section)
        .getAllByRole('region')
        .map((region) => region.getAttribute('aria-label')),
      ['mini (master)', 'linux', 'studio'],
    )
    const studio = await block('studio')
    const chips = [...studio.querySelectorAll('.m-chip')]
    assert.deepEqual(
      chips
        .filter((chip) => chip.className === 'm-chip')
        .map((chip) => chip.textContent),
      ['GPU', 'Video decode', 'HEVC'],
    )
    const checked = within(studio).getByText(/^Checked 5m ago/)
    assert.ok(checked.matches('p.m-t-callout.m-secondary'))
    assert.equal(
      checked.querySelector('.m-chip--mono')?.textContent,
      'Chrome/131.0.6778.86',
    )
    const list = studio.querySelector('ul.m-settings__readonly')!
    assert.deepEqual(
      [...list.querySelectorAll('li')].map((item) => item.textContent),
      [
        'GPU: 2 browsers',
        'GPU + video decode: 1 browser',
        'GPU + video decode + HEVC: 1 browser',
      ],
    )
    within(studio).getByText('This node offers 4 browsers')
    const heading = studio.querySelector(':scope > .m-row.m-row--between')!
    const [title, buttons] = [...heading.children]
    assert.equal(title!.querySelector('h3.m-t-headline')?.textContent, 'studio')
    assert.ok(buttons!.matches('.m-row'))
    assert.deepEqual(
      within(buttons as HTMLElement)
        .getAllByRole('button')
        .map((button) => text(button).trim()),
      ['Re-check', 'Edit'],
    )
    const linux = await block('linux')
    const linuxChips = [...linux.querySelectorAll('.m-chip')]
    assert.deepEqual(
      linuxChips
        .filter((chip) => chip.className === 'm-chip')
        .map((chip) => chip.textContent),
      ['No GPU'],
    )
    within(linux).getByText('This node offers 0 browsers')
    assert.equal(linux.querySelector('ul.m-settings__readonly'), null)
  })

  it('U41 the probe’s states: No browser and a bare Failed as pills, the error under Checked, withdrawn sets and the older-node notice', async () => {
    openSettings(
      {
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
          withdrawn: [
            { set: 'videoDecode', count: 2, missing: ['videoDecode'] },
          ],
          total: 1,
        }),
      },
      'manager',
    )
    const studio = await block('studio')
    const none = within(studio).getByText('No browser')
    assert.ok(none.closest('.m-status'))
    assert.equal(studio.querySelector('.m-chip:not(.m-chip--mono)'), null)
    const linux = await block('linux')
    // Offline after the name in the heading, then the probe's bare Failed.
    const pills = [...linux.querySelectorAll('.m-status')].map((pill) =>
      text(pill).trim(),
    )
    assert.deepEqual(pills, ['Offline', 'Failed'])
    const lines = [...linux.querySelectorAll('p.m-t-callout.m-secondary')].map(
      (line) => line.textContent,
    )
    assert.deepEqual(lines, [
      'Checked 5m ago Chrome/131.0.6778.86',
      'The check failed: Chrome exited before its page loaded',
    ])
    const older = within(linux).getByText(/runs an older Mason/)
    assert.ok(older.closest('.m-callout.m-settings__notice'))
    const master = await block('mini (master)')
    const notice = within(master).getByText(
      'GPU + video decode: 2 browsers withdrawn — video decode is no longer detected. The count is kept.',
    )
    const callout = notice.closest('.m-callout.m-settings__notice')!
    assert.equal(
      callout.querySelector('.m-icon')?.textContent,
      glyph('warning'),
    )
    within(master).getByText('This node offers 1 browser')
  })

  it('U41 a block’s own loading and error views, with Retry', async () => {
    const app = openSettings(
      {
        [WORKER_BROWSERS]: () => new Promise<Response>(() => undefined),
        [HOST_BROWSERS]: { status: 500, body: { error: 'the link dropped' } },
      },
      'manager',
    )
    const section = await card(/^Browsers/)
    const studio = await within(section).findByRole('region', {
      name: 'studio',
    })
    within(studio).getByRole('status', { name: 'Loading studio’s browsers' })
    const linux = within(section).getByRole('region', { name: 'linux' })
    await within(linux).findByText(
      'linux’s browsers could not be read: the link dropped',
    )
    app.node.set(HOST_BROWSERS, settingsReplies()[HOST_BROWSERS])
    fireEvent.click(within(linux).getByRole('button', { name: 'Retry' }))
    await within(linux).findByText('This node offers 0 browsers')
  })

  it('U42 the edit form: only supported sets; a count saved at 0 turns its set off; Save sends withdrawn sets unchanged and toasts; a 400 shows', async () => {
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
    openSettings(
      {
        [`PUT ${WORKER_BROWSERS}`]: write.reply,
        [WORKER_BROWSERS]: browsersView({
          probe: macProbe({ hevc: false }),
          sets: { generic: 0, gpu: 2, videoDecode: 1, hevc: 3 },
          supported: ['generic', 'gpu', 'videoDecode'],
          withdrawn: [{ set: 'hevc', count: 3, missing: ['hevc'] }],
          total: 3,
        }),
      },
      'manager',
    )
    const linuxForm = await edit('linux')
    assert.deepEqual(
      within(linuxForm)
        .getAllByRole('listitem')
        .map((item) => item.querySelector('.m-list__title')?.textContent),
      ['Generic'],
    )
    const form = await edit('studio')
    assert.deepEqual(
      within(form)
        .getAllByRole('listitem')
        .map((item) => item.querySelector('.m-list__title')?.textContent),
      ['Generic', 'GPU', 'GPU + video decode'],
    )
    within(form).getByText('Total: 3 browsers')
    const videoDecode = within(form).getByRole('textbox', {
      name: 'Browsers for GPU + video decode',
    })
    fireEvent.click(
      within(row(form, 'GPU + video decode')).getByRole('button', {
        name: 'Fewer browsers',
      }),
    )
    assert.equal((videoDecode as HTMLInputElement).value, '0')
    within(form).getByText('Total: 2 browsers')
    fireEvent.click(
      within(row(form, 'Generic')).getByRole('button', {
        name: 'More browsers',
      }),
    )
    within(form).getByText('Total: 3 browsers')
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await toasted('Browsers saved')
    assert.deepEqual(write.bodies, [
      { sets: { generic: 1, gpu: 2, videoDecode: 0, hevc: 3 } },
    ])
    const studio = await block('studio')
    assert.equal(within(studio).queryByRole('form'), null)
    const again = await edit('studio')
    fireEvent.click(within(again).getByRole('button', { name: 'Save' }))
    await within(again).findByText(
      'studio does not detect HEVC; Re-check if that has changed',
    )
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel' }))
    assert.equal(within(studio).queryByRole('form'), null)
  })

  it('U43 Re-check posts the check, shows busy, and reads again until the probe is ok', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let reads = 0
      let release = (): void => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const checking = browsersView({
        probe: macProbe({ state: 'checking' }),
      })
      const app = openSettings(
        {
          [`POST ${WORKER_BROWSERS}/check`]: async () => {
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
        },
        'manager',
      )
      const studio = await block('studio')
      within(studio).getByText(/^Checked 5m ago/)
      const recheck = within(studio).getByRole('button', { name: 'Re-check' })
      fireEvent.click(recheck)
      await until(
        () => app.node.requests.includes(`POST ${WORKER_BROWSERS}/check`),
        'the check',
      )
      assert.equal(recheck.getAttribute('aria-busy'), 'true')
      release()
      // While it checks, the block says so beside the last result's chips.
      await within(studio).findByText('Checking')
      within(studio).getByText('HEVC')
      await until(() => reads >= 4, 'reads until ok')
      await within(studio).findByText(/^Checked now/)
      assert.equal(within(studio).queryByText('Checking'), null)
      await until(
        () => recheck.getAttribute('aria-busy') == null,
        'Re-check no longer busy',
      )
      const settled = reads
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads, settled, 'no reads once the probe is ok')
    } finally {
      settling.ms = saved
    }
  })

  it('U43b Re-check on a never-probed node shows Checking in place of Not checked yet', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let checking = false
      const fresh = (): NodeBrowsersView =>
        browsersView({
          probe: checking
            ? {
                state: 'checking',
                gpu: false,
                videoDecode: false,
                hevc: false,
              }
            : null,
          supported: checking ? ['generic'] : [],
        })
      openSettings(
        {
          [`POST ${WORKER_BROWSERS}/check`]: () => {
            checking = true
            return new Response(JSON.stringify(fresh()))
          },
          [WORKER_BROWSERS]: () => new Response(JSON.stringify(fresh())),
        },
        'manager',
      )
      const studio = await block('studio')
      within(studio).getByText('Not checked yet')
      fireEvent.click(within(studio).getByRole('button', { name: 'Re-check' }))
      await within(studio).findByText('Checking')
      assert.equal(within(studio).queryByText('Not checked yet'), null)
    } finally {
      settling.ms = saved
    }
  })

  it('U43c a slow read is never aborted by the next poll: the next read starts only after it lands, and stops once it says the check is done', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      let open = 0
      let overlapped = false
      const app = openSettings(
        {
          [WORKER_BROWSERS]: async () => {
            reads += 1
            open += 1
            if (open > 1) overlapped = true
            // Each read outlasts several polling intervals.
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
        },
        'manager',
      )
      const studio = await block('studio')
      await within(studio).findByText(/^Checked now/)
      assert.equal(overlapped, false, 'two reads of one block at once')
      assert.equal(reads, 3)
      const settled = reads
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.equal(reads, settled, 'no reads once the probe is ok')
      void app
    } finally {
      settling.ms = saved
    }
  })

  it('U43d a node that went away is not polled while its view reads checking or pending', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      openSettings(
        {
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
        },
        'manager',
      )
      await block('studio')
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(reads, 1, 'a node that is away was polled')
    } finally {
      settling.ms = saved
    }
  })

  it('U43g a busy block stops polling on a 4xx and shows the error with Retry; on a 5xx it backs off and recovers', async () => {
    const saved = settling.ms
    settling.ms = 20
    try {
      let reads = 0
      let answer: 'checking' | 'gone' | 'down' | 'ok' = 'checking'
      openSettings(
        {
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
        },
        'manager',
      )
      const studio = await block('studio')
      await within(studio).findByText('Checking')
      // The node is removed while it checks: one 404, then no more reads,
      // and the block says so under its last view, with Retry.
      answer = 'gone'
      await within(studio).findByText(
        'studio’s browsers could not be read again: no such node',
      )
      const stopped = reads
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(reads, stopped, 'a 404 was polled again')
      within(studio).getByText('Checking')
      // Retry reads again; a 503 then backs off (20, 40, 80 ms…) rather
      // than reading every 20 ms, and the block recovers once a read lands.
      answer = 'down'
      fireEvent.click(within(studio).getByRole('button', { name: 'Retry' }))
      await until(() => reads > stopped, 'the retry')
      const retried = reads
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.ok(
        reads - retried <= 3,
        `a failing read was polled ${reads - retried} times in 200 ms`,
      )
      assert.ok(reads > retried, 'a 503 stopped the polling')
      answer = 'ok'
      await within(studio).findByText(/^Checked now/)
      assert.equal(within(studio).queryByText(/could not be read again/), null)
    } finally {
      settling.ms = saved
    }
  })

  it('U43e a node that has reported no probe says so instead of offering its counts', async () => {
    openSettings(
      {
        [WORKER_BROWSERS]: browsersView({
          probe: null,
          sets: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
          supported: ['generic'],
          total: 2,
        }),
      },
      'manager',
    )
    const studio = await block('studio')
    within(studio).getByText(
      'No browser reported yet: 2 browsers set, offered once this node’s engine reports one',
    )
    assert.equal(within(studio).queryByText(/^This node offers/), null)
  })

  it('U43f the card says a browser reaches the rest of its node’s LAN, never the node itself, link-local or metadata addresses', async () => {
    openSettings({}, 'manager')
    const section = await card(/^Browsers/)
    const text = within(section).getByText(
      /can open the web services on the rest of that node’s network \(its LAN\)/,
    )
    const said = text.textContent ?? ''
    assert.match(
      said,
      /but nothing on the node itself \(its loopback, its own addresses or its files\)/,
    )
    assert.match(said, /nor a link-local or cloud metadata address/)
    assert.doesNotMatch(said, /the node’s own LAN address and/)
    assert.doesNotMatch(said, /metadata address\), but/)
  })

  it('U44 the section index lists Browsers between Test devices and Test secrets, its card in the same place, only for testDevices.manage', async () => {
    openSettings({}, 'manager')
    await card(/^Browsers/)
    const index = screen.getByRole('navigation', { name: 'Settings sections' })
    const labels = within(index)
      .getAllByRole('link')
      .map((link) => link.textContent)
    const at = labels.indexOf('Browsers')
    assert.deepEqual(labels.slice(at - 1, at + 2), [
      'Test devices',
      'Browsers',
      'Test secrets',
    ])
    const cards = [
      ...document.querySelectorAll<HTMLElement>('section.m-settings__card'),
    ].map((section) => section.id)
    const placed = cards.indexOf('browsers')
    assert.deepEqual(cards.slice(placed - 1, placed + 2), [
      'testDevices',
      'browsers',
      'testSecrets',
    ])
    cleanup()
    renderApp({
      node: nodeInfo('master'),
      path: '/settings',
      replies: shellReplies('manager', 'master', {
        ...settingsReplies(),
        '/api/v2/session': sessionWithout('manager', ['testDevices.manage']),
      }),
    })
    const without = await screen.findByRole('navigation', {
      name: 'Settings sections',
    })
    assert.equal(document.getElementById('browsers'), null)
    assert.equal(
      within(without)
        .getAllByRole('link')
        .some((link) => link.textContent === 'Browsers'),
      false,
    )
  })
})
