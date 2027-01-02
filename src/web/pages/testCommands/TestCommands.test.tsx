import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, it } from 'mocha'
import type { DeviceCommandRecord } from '../../../shared/api/logs.js'
import { ShellContext } from '../../layout/ShellContext.js'
import {
  hidePage,
  nodeInfo,
  renderApp,
  sessionFor,
  shellReplies,
  until,
  type Reply,
} from '../../test/render.js'
import { REFRESH_MS, TestCommands } from './TestCommands.js'

afterEach(() => cleanup())

const record = (n: number, deviceId = 'w1-1@w1'): DeviceCommandRecord => ({
  id: `s1:${n}`,
  at: new Date(Date.now() - n * 1000).toISOString(),
  node: 'w1',
  deviceId,
  deviceModel: 'Pixel 8',
  platform: 'android',
  principal: 'key:k1',
  kind: 'step',
  name: `tap${n}`,
  argsRedacted: {},
  result: 'ok',
  durationMs: 5,
  flowId: 'f1',
})

/** A device-commands reply that counts its reads and answers what `records` holds then. */
function counting(
  records: () => DeviceCommandRecord[],
  next?: string,
): {
  reply: Reply
  reads: string[]
} {
  const reads: string[] = []
  return {
    reads,
    reply: (url: string): Response => {
      reads.push(url)
      const older = new URL(url, 'https://mason.test').searchParams.has(
        'before',
      )
      return new Response(
        JSON.stringify(
          older
            ? { records: [record(99)] }
            : { records: records(), ...(next == null ? {} : { next }) },
        ),
        { status: 200 },
      )
    },
  }
}

/** The component alone, in a shell whose session is `role`'s. */
function mount(
  element: JSX.Element,
  role: 'manager' | 'developer',
  reply: Reply,
): ReturnType<typeof renderApp> {
  return renderApp({
    replies: shellReplies(role, 'master', {
      '/api/v2/logs/device-commands': reply,
    }),
    element: (
      <ShellContext.Provider
        value={{
          session: sessionFor(role),
          status: undefined,
          reloadStatus: () => undefined,
          nav: [],
          openPalette: () => undefined,
          setMeta: () => undefined,
          startsAtHash: () => false,
        }}
      >
        {element}
      </ShellContext.Provider>
    ),
  })
}

const scrollTo = (y: number): void => {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true })
}

describe('Test commands', () => {
  afterEach(() => scrollTo(0))

  it('M4 filters by its device and node props, and refreshes every 5 s at the top only', async () => {
    assert.equal(REFRESH_MS, 5000)
    let rows = [record(1)]
    const read = counting(() => rows)
    scrollTo(0)
    mount(
      <TestCommands device="w1-1@w1" node="w1" every={60} />,
      'manager',
      read.reply,
    )
    const table = await screen.findByRole('region', { name: 'Test commands' })
    await within(table).findByText('tap1')
    assert.equal(
      read.reads[0],
      '/api/v2/logs/device-commands?device=w1-1%40w1&node=w1',
    )
    // Not a link here: Test commands has no Logs page on the host.
    assert.equal(within(table).queryByRole('link'), null)
    // At the top: a new record appears on the next refresh.
    rows = [record(0), record(1)]
    await within(table).findByText('tap0', undefined, { timeout: 2000 })
    // Scrolled down: no more reads.
    scrollTo(400)
    await until(() => true)
    const count = read.reads.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(read.reads.length, count)
    // Back at the top: reads again.
    scrollTo(0)
    await until(() => read.reads.length > count, 'a refresh at the top')
  })

  it('reads nothing while the page is hidden, and at once when it shows again', async () => {
    const read = counting(() => [record(1)])
    scrollTo(0)
    const props = { device: 'w1-1@w1' }
    const { unmount } = mount(
      <TestCommands {...props} every={60} />,
      'manager',
      read.reply,
    )
    try {
      await until(() => read.reads.length >= 3, 'refreshes')
      await hidePage(true)
      const before = read.reads.length
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.equal(read.reads.length, before)
      await hidePage(false)
      assert(read.reads.length > before)
      unmount()
      // Scrolled down it is not read on return either.
      const down = counting(() => [record(1)])
      mount(<TestCommands {...props} every={60_000} />, 'manager', down.reply)
      await screen.findByText('tap1')
      await hidePage(true)
      await hidePage(false)
      assert.equal(down.reads.length, 2)
      scrollTo(400)
      await hidePage(true)
      await hidePage(false)
      assert.equal(down.reads.length, 2)
    } finally {
      await hidePage(false)
    }
  })

  it('U13 shows typed text as its length, in the table and in the detail', async () => {
    const typed = {
      ...record(1),
      name: 'inputText',
      argsRedacted: { text: { redacted: 12 } },
    }
    mount(
      <TestCommands device="w1-1@w1" every={60_000} />,
      'manager',
      counting(() => [typed]).reply,
    )
    const table = await screen.findByRole('region', { name: 'Test commands' })
    await within(table).findByText('{"text":"[redacted, 12 characters]"}')
    fireEvent.click(
      within(table).getByRole('button', {
        name: `Details of inputText at ${typed.at}`,
      }),
    )
    within(within(table).getByLabelText(`Record ${typed.id}`)).getByText(
      /"text": "\[redacted, 12 characters\]"/,
    )
  })

  it('M4 keeps older pages while they are shown, and says when a device has none', async () => {
    const read = counting(() => [record(1)], 'p2')
    scrollTo(0)
    mount(<TestCommands every={60} />, 'manager', read.reply)
    const table = await screen.findByRole('region', { name: 'Test commands' })
    await within(table).findByText('tap1')
    assert.equal(read.reads[0], '/api/v2/logs/device-commands')
    fireEvent.click(within(table).getByRole('button', { name: 'Older' }))
    await within(table).findByText('tap99')
    const count = read.reads.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(read.reads.length, count, 'no refresh over two pages')
    within(table).getByText('tap1')
    cleanup()
    mount(
      <TestCommands device="w9@w1" every={60_000} />,
      'manager',
      counting(() => []).reply,
    )
    await screen.findByText('No commands on w9@w1 in the last 30 days.')
    cleanup()
    mount(<TestCommands every={60_000} />, 'manager', counting(() => []).reply)
    await screen.findByText('No device commands in the last 30 days.')
  })

  it('M4 drops an Older page asked for before a refresh replaced the first page', async () => {
    let rows = [record(1), record(2)]
    const held: { first?: () => void; older?: () => void } = {}
    let holdFirst = false
    let olderReads = 0
    const release = (which: 'first' | 'older'): void => held[which]?.()
    const hold = (which: 'first' | 'older'): Promise<void> =>
      new Promise<void>((resolve) => {
        held[which] = resolve
      })
    const reply = async (url: string): Promise<Response> => {
      const older = new URL(url, 'https://mason.test').searchParams.has(
        'before',
      )
      if (older) {
        olderReads++
        await hold('older')
        return new Response(JSON.stringify({ records: [record(3)] }), {
          status: 200,
        })
      }
      const answer = rows
      if (holdFirst) {
        holdFirst = false
        await hold('first')
      }
      return new Response(JSON.stringify({ records: answer, next: 'p2' }), {
        status: 200,
      })
    }
    scrollTo(0)
    mount(<TestCommands every={60} />, 'manager', reply)
    const table = await screen.findByRole('region', { name: 'Test commands' })
    await within(table).findByText('tap2')
    // A refresh is in flight when Older is pressed; it answers first, with
    // two new records that push tap1 and tap2 off the first page.
    rows = [record(4), record(5)]
    holdFirst = true
    await until(() => held.first != null, 'a refresh in flight')
    fireEvent.click(within(table).getByRole('button', { name: 'Older' }))
    await until(() => held.older != null, 'the Older read')
    release('first')
    await within(table).findByText('tap4')
    release('older')
    await new Promise((resolve) => setTimeout(resolve, 200))
    // The stale page is not appended under the new first page, where tap3
    // would follow tap5 with tap1 and tap2 missing between them.
    assert.equal(within(table).queryByText('tap3'), null)
    assert.equal(within(table).queryByText('tap1'), null)
    assert.equal(olderReads, 1)
    // Older now reads from the new first page. Scrolled down, so no
    // refresh can be in flight when it is pressed.
    scrollTo(400)
    await new Promise((resolve) => setTimeout(resolve, 200))
    held.older = undefined
    fireEvent.click(within(table).getByRole('button', { name: 'Older' }))
    await until(() => held.older != null, 'the second Older read')
    await new Promise((resolve) => setTimeout(resolve, 200))
    release('older')
    await within(table).findByText('tap3')
    within(table).getByText('tap4')
    assert.equal(olderReads, 2)
  })

  it('M4 shows the forbidden state without audit.read, and reads nothing', async () => {
    const read = counting(() => [record(1)])
    mount(<TestCommands device="w1-1@w1" every={60} />, 'developer', read.reply)
    await screen.findByText('Test commands are for managers and admins')
    screen.getByText(/needs audit.read/)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.deepEqual(read.reads, [])
  })

  it('M4 serves /test-devices/commands on the master and the host, filtered from the address', async () => {
    for (const node of ['master', 'host'] as const) {
      const read = counting(() => [record(1)])
      renderApp({
        node: nodeInfo(node),
        path: '/test-devices/commands?device=w1-1%40w1&node=w1',
        replies: shellReplies('manager', node, {
          '/api/v2/logs/device-commands': read.reply,
        }),
      })
      await screen.findByRole('heading', { level: 1, name: 'Test commands' })
      screen.getByText('Every command w1-1@w1 ran, newest first.')
      await screen.findByText('tap1')
      assert.equal(
        read.reads[0],
        '/api/v2/logs/device-commands?device=w1-1%40w1&node=w1',
        node,
      )
      cleanup()
    }
    renderApp({
      path: '/test-devices/commands',
      replies: shellReplies('developer', 'master'),
    })
    await screen.findByRole('heading', {
      name: 'Test commands is for managers and administrators',
    })
    cleanup()
    renderApp({
      path: '/test-devices/commands',
      replies: shellReplies('manager', 'master', {
        '/api/v2/logs/device-commands': {
          status: 403,
          body: { error: 'Forbidden: audit.read' },
        },
      }),
    })
    await screen.findByText('Every command a test device ran, newest first.')
    await screen.findByText('Device commands could not be read')
    screen.getByText('Forbidden: audit.read')
  })
})
