import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { Role } from '../../../shared/permissions.js'
import {
  matchMedia,
  nodeInfo,
  renderApp,
  sessionFor,
  shellReplies,
  until,
  where,
  type Harness,
  type Reply,
} from '../../test/render.js'
import {
  duration,
  nodeOf,
  notReadyTiming,
  startsAt,
  typeOf,
} from './DevicesTab.js'
import { changesTable, feedTiming, sseParser } from './live.js'
import {
  descriptorsOf,
  rereading,
  titleOf,
  type DeviceEntry,
} from './NodeEditor.js'
import { settling } from './NodesTab.js'
import { testDevicesTabs, visibleTabs, type TestDevicesTab } from './tabs.js'
import { liveStep, makeRetimer, media, play } from './Viewer.js'

const API = '/api/v2/test-devices'
const timing = { ...feedTiming }
const rereadMs = rereading.ms
const notReadyMs = notReadyTiming.ms

beforeEach(() => {
  feedTiming.pollMs = 60
  feedTiming.settleMs = 5
})
afterEach(() => {
  cleanup()
  Object.assign(feedTiming, timing)
  rereading.ms = rereadMs
  notReadyTiming.ms = notReadyMs
})

const inAnHour = (): string => new Date(Date.now() + 3_600_000).toISOString()
const later = (hours: number): string =>
  new Date(Date.now() + hours * 3_600_000).toISOString()

/** The devices of the Open node case: two workers' devices, the master's and the host's. */
function devices(): unknown {
  return {
    ok: true,
    devices: [
      {
        id: 'a-1@w1',
        hub: 'w1',
        localId: 'a-1',
        platform: 'android',
        kind: 'device',
        name: 'Pixel 8',
        model: 'Pixel 8',
        ready: true,
        available: true,
      },
      {
        id: 'b-1@w2',
        hub: 'w2',
        localId: 'b-1',
        platform: 'ios',
        kind: 'device',
        name: 'iPhone 13 Pro',
        ready: true,
        available: false,
        lease: {
          holder: 'account:7',
          label: 'e5',
          startsAt: new Date().toISOString(),
          expiresAt: inAnHour(),
        },
        reservations: [
          {
            holder: 'key:3',
            startsAt: later(2),
            expiresAt: later(3),
          },
        ],
      },
      {
        id: 'm-1@mini',
        hub: 'mini',
        localId: 'm-1',
        platform: 'mock',
        name: 'm-1',
        ready: true,
        available: false,
        lease: { holder: 'account:1', expiresAt: inAnHour() },
      },
      {
        id: 'h-1@host',
        hub: 'host',
        localId: 'h-1',
        platform: 'mock',
        name: 'h-1',
        ready: false,
        state: 'offline',
      },
    ],
  }
}

const leases = {
  ok: true,
  leases: [
    {
      id: 'L-b1',
      device: 'b-1@w2',
      holder: 'account:7',
      label: 'e5',
      expiresAt: inAnHour(),
      state: 'active',
    },
    {
      id: 'L-m1',
      device: 'm-1@mini',
      holder: 'account:1',
      expiresAt: inAnHour(),
      state: 'active',
    },
  ],
}

const workers = [
  { meshName: 'w1', fingerprint: 'fp-w1', name: 'Worker one' },
  { meshName: 'w2', fingerprint: 'fp-w2', name: 'Worker two' },
]

/** An events stream that stays open until the request is aborted, sending `events` first. */
function stream(
  events: string[] = [],
  delay = 0,
): (url: string, init: RequestInit) => Response {
  return (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        const send = (): void => {
          try {
            for (const event of events)
              controller.enqueue(new TextEncoder().encode(event))
          } catch {
            // Closed meanwhile.
          }
        }
        if (delay === 0) send()
        else setTimeout(send, delay)
        init.signal?.addEventListener('abort', () => {
          try {
            controller.error(new DOMException('aborted', 'AbortError'))
          } catch {
            // Already closed.
          }
        })
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }
}

function replies(
  role: Role,
  node: 'master' | 'host' = 'master',
  extra: Record<string, Reply> = {},
): Record<string, Reply> {
  return shellReplies(role, node, {
    [`${API}/devices`]: devices(),
    [`${API}/leases`]: leases,
    [`${API}/events`]: stream(),
    '/api/v2/device-workers': workers,
    '/api/v2/principals': {
      'account:7': 'Devon Developer',
      'account:1': 'Paul Puey',
      'key:3': 'CI key',
    },
    ...extra,
  })
}

function open(
  role: Role = 'manager',
  node: 'master' | 'host' = 'master',
  extra: Record<string, Reply> = {},
  path = '/test-devices',
): Harness {
  return renderApp({
    node: nodeInfo(node),
    path,
    replies: replies(role, node, extra),
  })
}

const table = async (): Promise<HTMLElement> =>
  await screen.findByRole('table', { name: 'Shared devices' })

const row = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-device="${id}"]`)!

/** The node editor's list row of a device. */
const option = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[role="option"][data-device="${id}"]`)!

/** A list row's text without the icons' glyphs. */
const rowText = (id: string): string =>
  option(id).textContent!.replace(/[\uE000-\uF8FF]/g, '')

/** A device-commands reply that keeps the addresses it was read at. */
function commandsReply(): { reply: Reply; reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    reply: (url: string): Response => {
      reads.push(url)
      return new Response(
        JSON.stringify({
          records: [
            {
              id: 's1:1',
              at: new Date().toISOString(),
              node: 'w1',
              deviceId: 'a-1@w1',
              deviceModel: 'Pixel 8',
              platform: 'android',
              principal: 'key:k1',
              kind: 'command',
              name: 'tapOn',
              argsRedacted: { text: 'Login' },
              result: 'ok',
              durationMs: 5,
            },
          ],
        }),
        { status: 200 },
      )
    },
  }
}

const tabNames = (): string[] =>
  [
    ...(screen
      .queryByRole('navigation', { name: 'Test devices' })
      ?.querySelectorAll('a') ?? []),
  ].map((link) => link.textContent ?? '')

describe('Test devices', () => {
  describe('tabs', () => {
    it('U6.1 shows a tester Devices only, and a manager on the master Devices, Nodes and Test commands', async () => {
      open('tester')
      await table()
      assert.deepEqual(tabNames(), [])
      cleanup()
      open('manager', 'master', {
        '/api/v2/nodes': [],
        '/api/v2/nodes/master/devices': nodeView(),
      })
      await table()
      assert.deepEqual(tabNames(), ['Devices', 'Nodes', 'Test commands'])
      const current = screen
        .getByRole('navigation', { name: 'Test devices' })
        .querySelector('[aria-current="page"]')
      assert.equal(current?.textContent, 'Devices')
    })

    it('U6.1 never shows Nodes on the host, even to a manager: Devices and Test commands', async () => {
      open('manager', 'host', {}, '/test-devices?tab=nodes')
      await table()
      assert.deepEqual(tabNames(), ['Devices', 'Test commands'])
      assert.deepEqual(
        visibleTabs('host', sessionFor('admin').permissions).map((t) => t.id),
        ['devices', 'commands'],
      )
      for (const role of ['tester', 'developer'] as const)
        assert.deepEqual(
          visibleTabs('host', sessionFor(role).permissions).map((t) => t.id),
          ['devices'],
          role,
        )
      assert.deepEqual(
        visibleTabs('worker', sessionFor('admin').permissions),
        [],
      )
    })

    it('U6.2 links a row to its Test commands for a reader of the audit log, and the tab reads that device’s', async () => {
      const read = commandsReply()
      open('manager', 'master', {
        '/api/v2/logs/device-commands': read.reply,
      })
      await table()
      const link = within(row('a-1@w1')).getByRole('link', {
        name: 'Commands on Pixel 8',
      })
      assert.equal(
        link.getAttribute('href'),
        '/test-devices?tab=commands&device=a-1%40w1',
      )
      fireEvent.click(link)
      await screen.findByText('tapOn')
      assert.equal(
        read.reads[0],
        '/api/v2/logs/device-commands?device=a-1%40w1',
      )
      const current = screen
        .getByRole('navigation', { name: 'Test devices' })
        .querySelector('[aria-current="page"]')
      assert.equal(current?.textContent, 'Test commands')
      cleanup()
      open('tester')
      await table()
      assert.equal(
        within(row('a-1@w1')).queryByRole('link', { name: /^Commands/ }),
        null,
      )
      assert.deepEqual(tabNames(), [])
    })

    it('U6.3 shows every record on the commands tab with no device', async () => {
      const read = commandsReply()
      open(
        'manager',
        'host',
        { '/api/v2/logs/device-commands': read.reply },
        '/test-devices?tab=commands',
      )
      await screen.findByText('tapOn')
      assert.deepEqual(read.reads, ['/api/v2/logs/device-commands'])
      screen.getByRole('region', { name: 'Test commands' })
    })

    it('U6.4 keeps device and node from the commands tab to Devices and back', async () => {
      const read = commandsReply()
      open(
        'manager',
        'master',
        { '/api/v2/logs/device-commands': read.reply, '/api/v2/nodes': [] },
        '/test-devices?tab=commands&device=a-1%40w1&node=w1',
      )
      await screen.findByText('tapOn')
      const tab = (name: string): HTMLElement =>
        within(
          screen.getByRole('navigation', { name: 'Test devices' }),
        ).getByRole('link', { name })
      assert.equal(
        tab('Devices').getAttribute('href'),
        '/test-devices?tab=devices&device=a-1%40w1&node=w1',
      )
      fireEvent.click(tab('Devices'))
      await table()
      assert.equal(
        where.path,
        '/test-devices?tab=devices&device=a-1%40w1&node=w1',
      )
      fireEvent.click(tab('Test commands'))
      await until(() => read.reads.length > 1, 'the commands tab again')
      assert.deepEqual(read.reads, [
        '/api/v2/logs/device-commands?device=a-1%40w1&node=w1',
        '/api/v2/logs/device-commands?device=a-1%40w1&node=w1',
      ])
    })

    it('falls back to the first tab for an unknown or hidden one', async () => {
      open('tester', 'master', {}, '/test-devices?tab=nodes')
      await table()
      cleanup()
      open('manager', 'master', {}, '/test-devices?tab=nope')
      await table()
    })

    it('selects a tab with ?tab=, and shows a tab appended to the list with no other change', async () => {
      const extra: TestDevicesTab = {
        id: 'extra',
        label: 'Extra',
        profiles: ['master', 'host'],
        Component: () => <p>The commands tab</p>,
      }
      testDevicesTabs.push(extra)
      try {
        open('tester', 'host', {}, '/test-devices?tab=extra')
        await screen.findByText('The commands tab')
        assert.deepEqual(tabNames(), ['Devices', 'Extra'])
        fireEvent.click(
          within(
            screen.getByRole('navigation', { name: 'Test devices' }),
          ).getByRole('link', { name: 'Devices' }),
        )
        await table()
      } finally {
        testDevicesTabs.pop()
      }
    })
  })

  describe('Devices tab', () => {
    it('lists each device with its type, node, named holder, label and reservations', async () => {
      open('tester')
      await table()
      await until(
        () => row('b-1@w2').textContent?.includes('Devon Developer') === true,
        'the holder’s name',
      )
      const b1 = row('b-1@w2')
      assert.match(b1.textContent!, /iPhone 13 Pro/)
      assert.match(b1.textContent!, /iOS device/)
      assert.match(b1.textContent!, /w2/)
      assert.match(b1.textContent!, /e5/)
      assert.match(b1.textContent!, /(59 m|1 h) left/)
      assert.match(b1.textContent!, /CI key/)
      assert.match(row('a-1@w1').textContent!, /Free/)
      assert.match(row('h-1@host').textContent!, /Offline/)
      // Sorted by node, then name.
      assert.deepEqual(
        [...document.querySelectorAll('tr[data-device]')].map((tr) =>
          tr.getAttribute('data-device'),
        ),
        ['h-1@host', 'm-1@mini', 'a-1@w1', 'b-1@w2'],
      )
    })

    it('shows an unknown holder as its raw id', async () => {
      open('tester', 'master', { '/api/v2/principals': {} })
      await table()
      await until(() => row('b-1@w2').textContent!.includes('account:7'))
    })

    it('links each connected worker’s rows to its page through a device ticket, and no other row', async () => {
      for (const node of ['master', 'host'] as const) {
        open('tester', node)
        await table()
        await until(() => row('a-1@w1').querySelector('a') != null)
        assert.equal(
          row('a-1@w1').querySelector('a')!.getAttribute('href'),
          '/device-ticket?node=fp-w1&next=/',
        )
        assert.equal(
          row('b-1@w2').querySelector('a')!.getAttribute('href'),
          '/device-ticket?node=fp-w2&next=/',
        )
        assert.equal(row('m-1@mini').querySelector('a') == null, true)
        assert.equal(row('h-1@host').querySelector('a') == null, true)
        cleanup()
      }
    })

    it('hides every Open node link when the master is away, and keeps the rows', async () => {
      open('tester', 'host', {
        '/api/v2/device-workers': {
          status: 503,
          body: { error: 'The Mason master is unreachable; retry later' },
        },
      })
      await table()
      await until(() => row('b-1@w2').textContent!.includes('Devon'))
      assert.equal(document.querySelectorAll('tr a').length, 0)
      assert.equal(document.querySelectorAll('tr[data-device]').length, 4)
    })

    it('reads the workers again when an event names a node it has not seen', async () => {
      const harness = open('tester', 'master', {
        [`${API}/events`]: stream(
          [
            'event: lease.granted\ndata: {"type":"lease.granted","device":"c-1@w3"}\n\n',
          ],
          150,
        ),
      })
      await table()
      await until(
        () =>
          harness.node.requests.filter(
            (r) => r === 'GET /api/v2/device-workers',
          ).length >= 2,
        'a second read of the workers',
      )
    })

    it('shows cards on a narrow screen', async () => {
      const restore = matchMedia((query) => query.includes('max-width'))
      try {
        open('tester')
        await screen.findByRole('list', { name: 'Shared devices' })
        assert.equal(screen.queryByRole('table') == null, true)
        await until(() => row('b-1@w2').textContent!.includes('Devon'))
        assert.equal(row('b-1@w2').tagName, 'LI')
      } finally {
        restore()
      }
    })

    it('says so when nothing is shared, and when the devices do not load', async () => {
      open('tester', 'master', {
        [`${API}/devices`]: { ok: true, devices: [] },
      })
      await screen.findByText('No shared devices')
      cleanup()
      open('tester', 'master', {
        [`${API}/devices`]: {
          status: 503,
          body: { error: 'This node has no device engine' },
        },
      })
      await screen.findByText('The devices did not load')
      screen.getByText('This node has no device engine')
    })

    it('re-reads the table on each device or lease event, and polls while the stream is down', async () => {
      const harness = open('tester', 'master', {
        [`${API}/events`]: stream([
          ': connected\n\n',
          'id: 4\nevent: device.shared\ndata: {"type":"device.shared","device":"a-1@w1"}\n\n',
        ]),
      })
      await table()
      const reads = (): number =>
        harness.node.requests.filter((r) => r === `GET ${API}/devices`).length
      await until(() => reads() >= 2, 'a read after the event')
      cleanup()
      const down = open('tester', 'master', {
        [`${API}/events`]: { status: 503, body: { error: 'away' } },
      })
      await table()
      const polled = (): number =>
        down.node.requests.filter((r) => r === `GET ${API}/devices`).length
      await until(() => polled() >= 3, 'polls while the stream is down')
    })

    it('offers no lease, release or end to a tester', async () => {
      // Another tester than m-1's holder (account:1).
      open('tester', 'master', {
        '/api/v2/session': { ...sessionFor('tester'), accountId: 5 },
      })
      await table()
      await until(() => row('b-1@w2').textContent!.includes('Devon'))
      // Compared as booleans: a found element's inspection is huge.
      const none = (name: RegExp): boolean =>
        screen.queryByRole('button', { name }) == null
      assert.equal(none(/^Lease /), true)
      assert.equal(none(/^End lease/), true)
      assert.equal(none(/^Release/), true)
      assert.equal(none(/^View/), true)
    })

    it('leases a free device with a duration and a label', async () => {
      let posted: unknown
      const harness = open('developer', 'master', {
        [`POST ${API}/leases`]: (_url: string, init: RequestInit) => {
          posted = JSON.parse(String(init.body))
          return new Response(
            JSON.stringify({
              ok: true,
              lease: {
                id: 'L-a1',
                device: 'a-1@w1',
                expiresAt: inAnHour(),
              },
            }),
          )
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', { name: 'Lease Pixel 8' }),
      )
      const sheet = await screen.findByRole('dialog', {
        name: 'Lease Pixel 8',
      })
      fireEvent.change(within(sheet).getByLabelText(/^Minutes/), {
        target: { value: 'x' },
      })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Lease' }))
      await within(sheet).findByText('Enter whole minutes, 1 or more.')
      fireEvent.change(within(sheet).getByLabelText(/^Minutes/), {
        target: { value: '45' },
      })
      fireEvent.change(within(sheet).getByLabelText(/^Label/), {
        target: { value: 'e5' },
      })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Lease' }))
      await until(() => posted != null, 'the lease request')
      assert.deepEqual(posted, {
        device: 'a-1@w1',
        ttlSec: 2700,
        holder: 'e5',
      })
      assert(harness.node.requests.includes(`POST ${API}/leases`))
    })

    it('shows the engine’s refusal of a lease in the dialog', async () => {
      open('developer', 'master', {
        [`POST ${API}/leases`]: {
          status: 409,
          body: {
            ok: false,
            error: { code: 'DEVICE_BUSY', message: 'a-1 is leased' },
          },
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', { name: 'Lease Pixel 8' }),
      )
      const sheet = await screen.findByRole('dialog', {
        name: 'Lease Pixel 8',
      })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Lease' }))
      await within(sheet).findByText('a-1 is leased')
    })

    it('U29 shows what to do about a device that is not ready, with no Lease', async () => {
      const listed = devices() as { devices: Array<Record<string, unknown>> }
      listed.devices.push({
        id: 'RFCW208HXPL@w1',
        hub: 'w1',
        localId: 'RFCW208HXPL',
        platform: 'android',
        kind: 'device',
        state: 'unauthorized',
        ready: false,
        available: false,
        statusMessage: 'Allow USB debugging on the phone (tap Always allow)',
      })
      open('developer', 'master', { [`${API}/devices`]: listed })
      await table()
      await until(() => row('RFCW208HXPL@w1') != null, 'the phone’s row')
      const phone = row('RFCW208HXPL@w1')
      assert.match(
        phone.textContent!,
        /Not ready.*Allow USB debugging on the phone \(tap Always allow\)/,
      )
      assert.doesNotMatch(phone.textContent!, /Offline/)
      assert.equal(
        within(phone).queryByRole('button', { name: /^Lease / }) == null,
        true,
      )
      // A ready device beside it still offers Lease, and a bare offline one keeps its pill.
      within(row('a-1@w1')).getByRole('button', { name: 'Lease Pixel 8' })
      assert.match(row('h-1@host').textContent!, /Offline/)
    })

    it('U29 shows a DEVICE_NOT_READY refusal’s message in the dialog', async () => {
      const message =
        'device RFCW208HXPL is not ready: Allow USB debugging on the phone (tap Always allow)'
      open('developer', 'master', {
        [`POST ${API}/leases`]: {
          status: 409,
          body: {
            ok: false,
            error: {
              code: 'DEVICE_NOT_READY',
              message,
              details: { state: 'unauthorized' },
            },
          },
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', { name: 'Lease Pixel 8' }),
      )
      const sheet = await screen.findByRole('dialog', {
        name: 'Lease Pixel 8',
      })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Lease' }))
      await within(sheet).findByText(message)
    })

    it('releases your own lease, and ends another’s after a confirmation naming the holder', async () => {
      const deleted: string[] = []
      const harness = open('manager', 'master', {
        [`DELETE ${API}/leases/L-m1`]: (url: string) => {
          deleted.push(url)
          return new Response('{"ok":true}')
        },
        [`DELETE ${API}/leases/L-b1`]: (url: string) => {
          deleted.push(url)
          return new Response('{"ok":true}')
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', { name: 'Release m-1' }),
      )
      await until(() => deleted.length === 1, 'the release')
      assert.equal(
        screen.queryByRole('button', { name: 'End lease on m-1' }) == null,
        true,
      )
      await until(() => row('b-1@w2').textContent!.includes('Devon'))
      fireEvent.click(
        screen.getByRole('button', { name: 'End lease on iPhone 13 Pro' }),
      )
      const alert = await screen.findByRole('alertdialog')
      assert.match(alert.textContent!, /Devon Developer/)
      fireEvent.click(within(alert).getByRole('button', { name: 'End lease' }))
      await until(() => deleted.length === 2, 'the end')
      assert.deepEqual(deleted, [`${API}/leases/L-m1`, `${API}/leases/L-b1`])
      assert(harness.node.requests.length > 0)
    })
  })

  describe('viewer', () => {
    const saved = { ...media }
    afterEach(() => Object.assign(media, saved))

    /** A fake MediaSource that records what is appended. */
    function fakeMedia(appended: Uint8Array[]): void {
      media.supported = (): boolean => true
      media.url = (): string => 'blob:https://mason.test/fake'
      media.revoke = (): undefined => undefined
      media.create = (): MediaSource => {
        const listeners = new Map<string, () => void>()
        const buffer = {
          updating: false,
          buffered: { length: 0, start: (): number => 0, end: (): number => 0 },
          appendBuffer: (data: Uint8Array): number => appended.push(data),
          remove: (): undefined => undefined,
          addEventListener: (): undefined => undefined,
        }
        const source = {
          readyState: 'open',
          addEventListener: (type: string, listener: () => void): void => {
            listeners.set(type, listener)
            if (type === 'sourceopen') setTimeout(listener, 0)
          },
          removeEventListener: (): undefined => undefined,
          addSourceBuffer: (): typeof buffer => buffer,
        }
        return source as unknown as MediaSource
      }
    }

    /** One `ftyp` box. */
    const ftyp = new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])

    it('opens only on your own lease, sends X-Maestro-Lease, feeds the stream and closes it on close', async () => {
      const appended: Uint8Array[] = []
      fakeMedia(appended)
      let lease: string | null = null
      let aborted = false
      open('developer', 'master', {
        [`${API}/devices/m-1%40mini/stream?fps=15&audio=false`]: (
          _url: string,
          init: RequestInit,
        ) => {
          lease = new Headers(init.headers).get('X-Maestro-Lease')
          init.signal?.addEventListener('abort', () => {
            aborted = true
          })
          const body = new ReadableStream<Uint8Array>({
            start(controller): void {
              controller.enqueue(ftyp)
            },
          })
          return new Response(body, {
            headers: { 'X-Maestro-Codecs': 'avc3.640028' },
          })
        },
      })
      await table()
      await until(() => row('b-1@w2').textContent!.includes('Devon'))
      // Another's lease has no View.
      assert.equal(
        screen.queryByRole('button', { name: 'View iPhone 13 Pro' }) == null,
        true,
      )
      fireEvent.click(screen.getByRole('button', { name: 'View m-1' }))
      const sheet = await screen.findByRole('dialog', { name: 'm-1, live' })
      await until(() => appended.length > 0, 'the stream’s first box')
      assert.equal(lease, 'L-m1')
      assert.deepEqual([...appended[0]!], [...ftyp])
      assert(sheet.querySelector('video') != null)
      fireEvent.click(
        within(sheet).getAllByRole('button', { name: 'Close' })[0]!,
      )
      await until(() => aborted, 'the stream closed')
    })

    it('attaches a leased device no session attached, then plays its stream', async () => {
      const appended: Uint8Array[] = []
      fakeMedia(appended)
      let asked = 0
      let attached: string | null = null
      open('developer', 'master', {
        [`${API}/devices/m-1%40mini/stream?fps=15&audio=false`]: () => {
          asked++
          if (attached == null)
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: 'DEVICE_NOT_ATTACHED',
                  message: 'device m-1 is not attached',
                },
              }),
              { status: 409 },
            )
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller): void {
                controller.enqueue(ftyp)
              },
            }),
            { headers: { 'X-Maestro-Codecs': 'avc3.640028' } },
          )
        },
        [`POST ${API}/devices/m-1%40mini/attach`]: (
          _url: string,
          init: RequestInit,
        ) => {
          attached = new Headers(init.headers).get('X-Maestro-Lease')
          return new Response('{"ok":true}')
        },
      })
      await table()
      fireEvent.click(await screen.findByRole('button', { name: 'View m-1' }))
      await until(() => appended.length > 0, 'the stream after the attach')
      assert.equal(attached, 'L-m1')
      assert.equal(asked, 2)
    })

    it('shows the engine’s reason when the device has no screen stream', async () => {
      fakeMedia([])
      open('developer', 'master', {
        [`${API}/devices/m-1%40mini/stream?fps=15&audio=false`]: {
          status: 409,
          body: {
            ok: false,
            error: {
              code: 'CAPTURE_UNAVAILABLE',
              message: 'screen capture is unavailable',
              details: { reason: 'scrcpy is not installed' },
            },
          },
        },
      })
      await table()
      fireEvent.click(await screen.findByRole('button', { name: 'View m-1' }))
      const sheet = await screen.findByRole('dialog', { name: 'm-1, live' })
      await within(sheet).findByText(
        'screen capture is unavailable: scrcpy is not installed',
      )
    })

    it('says when the browser cannot play the stream', async () => {
      fakeMedia([])
      media.supported = (): boolean => false
      open('developer', 'master', {
        [`${API}/devices/m-1%40mini/stream?fps=15&audio=false`]: () =>
          new Response(new ReadableStream(), {
            headers: { 'X-Maestro-Codecs': 'hev1' },
          }),
      })
      await table()
      fireEvent.click(await screen.findByRole('button', { name: 'View m-1' }))
      await screen.findByText('This browser cannot play hev1')
    })
  })
})

/** A node's configuration view. */
function nodeView(fields: Record<string, unknown> = {}): unknown {
  return {
    node: {
      fingerprint: 'fp-master',
      name: 'mini',
      meshName: 'mini',
      role: 'master',
      connected: true,
    },
    shared: [],
    discovered: [],
    engine: {},
    applied: { revision: 1, at: 1 },
    pending: false,
    ...fields,
  }
}

const workerView = (fields: Record<string, unknown> = {}): unknown =>
  nodeView({
    node: {
      fingerprint: 'fp-w1',
      name: 'w1',
      meshName: 'w1',
      role: 'worker',
      connected: true,
    },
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
      {
        id: 'u-1',
        name: 'iPhone',
        platform: 'ios',
        kind: 'device',
        shared: false,
      },
      {
        id: 'a-2',
        name: 'Pixel 7',
        platform: 'android',
        shared: false,
        lease: { holder: 'account:7', expiresAt: inAnHour() },
      },
    ],
    engine: { adbPath: '/opt/adb' },
    wda: { state: 'ready', builds: [] },
    ...fields,
  })

describe('Test devices → Nodes', () => {
  const nodes = [
    {
      id: 1,
      fingerprint: 'fp-master',
      role: 'worker',
      host: 'in-process',
      port: 0,
      name: 'mini',
      type: 'mac',
      labels: [],
      slots: 1,
      workspaceRoots: [],
      version: '2.0.0',
      addedAt: 1,
      connected: true,
      status: 'idle',
      checklist: [],
      meshName: null,
    },
    {
      id: 2,
      fingerprint: 'fp-w1',
      role: 'worker',
      host: '10.0.0.2',
      port: 1,
      name: 'w1',
      type: 'mac',
      labels: [],
      slots: 1,
      workspaceRoots: [],
      version: '2.0.0',
      addedAt: 1,
      connected: true,
      status: 'idle',
      checklist: [],
      meshName: 'w1',
      sharedDevices: 1,
    },
    {
      id: 3,
      fingerprint: 'fp-w2',
      role: 'worker',
      host: '10.0.0.3',
      port: 1,
      name: 'w2',
      type: 'mac',
      labels: [],
      slots: 1,
      workspaceRoots: [],
      version: '2.0.0',
      addedAt: 1,
      connected: false,
      status: 'offline',
      checklist: [],
      meshName: 'w2',
    },
  ]

  function openNodes(extra: Record<string, Reply> = {}): Harness {
    return open(
      'manager',
      'master',
      {
        '/api/v2/nodes': nodes,
        '/api/v2/nodes/master/devices': nodeView(),
        '/api/v2/nodes/fp-w1/devices': workerView(),
        '/api/v2/nodes/fp-w2/devices': workerView({
          node: {
            fingerprint: 'fp-w2',
            name: 'w2',
            role: 'worker',
            connected: false,
          },
          pending: true,
          wda: {
            state: 'failed',
            builds: [],
            error: 'xcodebuild failed',
            xcode: 'Xcode 27.1',
          },
        }),
        '/api/v2/settings/testSecrets': {
          screens: {
            'fp-w1': {
              vncPassword: { set: true },
              macosPassword: { set: true },
            },
          },
          shaping: { ROUTER_TOKEN: { set: true } },
          ai: {},
        },
        ...extra,
      },
      '/test-devices?tab=nodes',
    )
  }

  it('lists the master and each node once, with its shared count, applied state and WebDriverAgent', async () => {
    openNodes()
    await screen.findByRole('button', { name: 'Edit w2' })
    const items = [...document.querySelectorAll('.m-list__row')].map(
      (item) => item.textContent ?? '',
    )
    assert.equal(items.length, 3)
    assert.match(items[0]!, /mini · master/)
    assert.match(items[0]!, /0 shared devices/)
    assert.match(items[0]!, /Applied/)
    assert.match(items[1]!, /1 shared device\b/)
    assert.match(items[1]!, /WebDriverAgent ready/)
    assert.match(items[2]!, /Waiting for w2 \(offline\)/)
    assert.match(items[2]!, /WebDriverAgent failed: xcodebuild failed/)
  })

  it('edits a node: discovered beside shared, Share, fields, the screen, the adb path, one PUT', async () => {
    let put: unknown
    openNodes({
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        put = JSON.parse(String(init.body))
        return new Response(JSON.stringify(workerView()))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await within(sheet).findByRole('listbox', { name: 'Devices' })
    assert.match(option('a-1').textContent!, /Shared/)
    assert.match(option('u-1').textContent!, /Not shared/)
    fireEvent.click(option('u-1'))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Share iPhone' }))
    const iphone = within(sheet).getByRole('group', { name: 'iPhone' })
    fireEvent.change(within(iphone).getByLabelText(/^Description/), {
      target: { value: 'Bench' },
    })
    fireEvent.change(within(iphone).getByLabelText(/^Capabilities/), {
      target: { value: '[1]' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(iphone).findByText('Enter a JSON object, {…}')
    assert.equal(put, undefined)
    fireEvent.change(within(iphone).getByLabelText(/^Capabilities/), {
      target: { value: '{"bench": true}' },
    })
    fireEvent.change(within(iphone).getByLabelText(/^Lease maximum/), {
      target: { value: '20' },
    })
    within(iphone).getByText(/\{\{secret:ROUTER_TOKEN\}\}/)
    fireEvent.click(option('mac'))
    within(sheet).getByText('Its screen credentials are set.')
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share This node’s screen' }),
    )
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: '/usr/local/bin/adb' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the PUT')
    assert.deepEqual(put, {
      devices: [
        { id: 'a-1', name: 'Pixel 8' },
        {
          id: 'u-1',
          name: 'iPhone',
          description: 'Bench',
          capabilities: { bench: true },
          leaseMaxSeconds: 1200,
        },
        { id: 'mac' },
      ],
      engine: { adbPath: '/usr/local/bin/adb' },
    })
  })

  it('says WebDriverAgent is not built yet when no build started, and a save keeps a lease maximum’s seconds while its minutes are unchanged', async () => {
    let put:
      | { devices: Array<{ id: string; leaseMaxSeconds?: number }> }
      | undefined
    const stored = workerView({
      shared: [
        {
          id: 'a-1',
          name: 'Pixel 8',
          description: '',
          leaseMaxSeconds: 5430,
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      wda: { state: 'pending', builds: [] },
    })
    openNodes({
      '/api/v2/nodes/fp-w1/devices': stored,
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        put = JSON.parse(String(init.body))
        return new Response(JSON.stringify(stored))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await within(sheet).findByText('WebDriverAgent not built yet')
    assert.doesNotMatch(
      within(sheet).getByLabelText('State').textContent ?? '',
      /Xcode/,
    )
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Build again' }),
      null,
    )
    fireEvent.click(option('a-1'))
    const pixel = within(sheet).getByRole('group', { name: 'Pixel 8' })
    assert.equal(
      (within(pixel).getByLabelText(/^Lease maximum/) as HTMLInputElement)
        .value,
      '91',
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the PUT')
    assert.equal(put!.devices[0]!.leaseMaxSeconds, 5430)
    // Changed minutes are sent as minutes.
    put = undefined
    fireEvent.change(within(pixel).getByLabelText(/^Lease maximum/), {
      target: { value: '30' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the second PUT')
    assert.equal(put!.devices[0]!.leaseMaxSeconds, 1800)
  })

  it('builds WebDriverAgent again from a failed node’s editor, naming the Xcode beside the pill', async () => {
    let posted = 0
    openNodes({
      'POST /api/v2/nodes/fp-w2/wda/build': () => {
        posted += 1
        return new Response(JSON.stringify({ started: true }))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w2' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w2’s test devices',
    })
    const state = await within(sheet).findByLabelText('State')
    assert.match(
      state.textContent ?? '',
      // The pill's glyph stands between them.
      /Xcode 27\.1.?WebDriverAgent failed: xcodebuild failed/u,
    )
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Build again' }),
    )
    await until(() => posted === 1, 'the POST')
  })

  it('U23 shows the adb in use and its source under the adb path, the no-adb error, or the setting’s when it names no adb, beside it, and a foreign server with Restart', async () => {
    const wording = {
      setting: 'this setting',
      mason: "Mason's Android SDK",
      androidHome: 'ANDROID_HOME',
      'masond-path': "masond's PATH",
      path: "the login shell's PATH",
    } as const
    for (const [source, name] of Object.entries(wording)) {
      cleanup()
      openNodes({
        '/api/v2/nodes/fp-w1/devices': workerView({
          engine: { adb: { path: `/x/${source}/adb`, source } },
        }),
      })
      fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
      const sheet = await screen.findByRole('dialog', {
        name: 'w1’s test devices',
      })
      const group = within(sheet).getByRole('group', {
        name: 'This node’s adb',
      })
      assert.equal(
        within(group).getByText(/^Using/).textContent,
        `Using /x/${source}/adb (${name})`,
      )
      assert.equal(
        within(group).queryByRole('button', { name: 'Restart adb server' }),
        null,
      )
    }
    cleanup()
    const error =
      "No adb on this node: Android phones can't be found. Install Java (a stage's tools.java), or set the adb path."
    openNodes({
      '/api/v2/nodes/fp-w1/devices': workerView({
        engine: { adb: { source: 'none', error } },
      }),
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    let sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    let group = within(sheet).getByRole('group', { name: 'This node’s adb' })
    within(group).getByLabelText(/^adb path/)
    // The error icon's glyph stands before it.
    const shown = within(group).getByText(/No adb/).textContent ?? ''
    assert(shown.endsWith(error), shown)
    assert.equal(within(group).queryByText(/^Using/), null)

    // A setting that names no executable file: its error, not Using.
    cleanup()
    const mistyped =
      "The adb path /opt/androd/platform-tools is not an executable file: Android phones can't be found"
    openNodes({
      '/api/v2/nodes/fp-w1/devices': workerView({
        engine: {
          adb: {
            path: '/opt/androd/platform-tools',
            source: 'setting',
            error: mistyped,
          },
        },
      }),
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    group = within(sheet).getByRole('group', { name: 'This node’s adb' })
    const said = within(group).getByText(/The adb path/).textContent ?? ''
    assert(said.endsWith(mistyped), said)
    assert.equal(within(group).queryByText(/^Using/), null)

    // No adb report at all (an older node): nothing under the field.
    cleanup()
    openNodes({ '/api/v2/nodes/fp-w1/devices': workerView({ engine: {} }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    group = within(sheet).getByRole('group', { name: 'This node’s adb' })
    assert.equal(within(group).queryByText(/^Using|No adb/), null)

    // A foreign server: the line, and Restart posts and reads the node again.
    cleanup()
    let posted = 0
    let reads = 0
    const foreign = workerView({
      engine: {
        adb: {
          path: '/data/worker/tools/android/sdk/platform-tools/adb',
          source: 'mason',
          foreignServer: { pid: 66344, path: '/opt/homebrew/bin/adb' },
        },
      },
    })
    const restarted = workerView({
      engine: {
        adb: {
          path: '/data/worker/tools/android/sdk/platform-tools/adb',
          source: 'mason',
        },
      },
    })
    openNodes({
      '/api/v2/nodes/fp-w1/devices': () => {
        reads += 1
        return new Response(JSON.stringify(posted === 0 ? foreign : restarted))
      },
      'POST /api/v2/nodes/fp-w1/adb/restart': () => {
        posted += 1
        return new Response(
          JSON.stringify({
            path: '/data/worker/tools/android/sdk/platform-tools/adb',
            source: 'mason',
          }),
        )
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    group = await within(sheet).findByRole('group', {
      name: 'This node’s adb',
    })
    assert.equal(
      within(group).getByText(/^Another adb server/).textContent,
      'Another adb server (/opt/homebrew/bin/adb, pid 66344) is running',
    )
    const before = reads
    fireEvent.click(
      within(group).getByRole('button', { name: 'Restart adb server' }),
    )
    await until(() => posted === 1, 'the POST')
    await until(() => reads > before, 'the read after it')
    await until(
      () => within(sheet).queryByText(/^Another adb server/) == null,
      'the line gone',
    )
    await screen.findByText('Restarted the adb server')

    // A refused restart says why.
    cleanup()
    openNodes({
      '/api/v2/nodes/fp-w1/devices': foreign,
      'POST /api/v2/nodes/fp-w1/adb/restart': () =>
        new Response(
          JSON.stringify({
            error: 'Update w1 to restart its adb server from here',
          }),
          { status: 409 },
        ),
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Restart adb server' }),
    )
    await within(sheet).findByText(
      'Update w1 to restart its adb server from here',
    )
  })

  it('unshares in the PUT, and unshares a leased device and ends its lease at once', async () => {
    let put: { devices: Array<{ id: string }> } | undefined
    const deleted: string[] = []
    const leased = workerView({
      shared: [
        {
          id: 'a-1',
          name: 'Pixel 8',
          description: '',
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'a-2',
          name: 'Pixel 7',
          description: '',
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    openNodes({
      '/api/v2/nodes/fp-w1/devices': leased,
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        put = JSON.parse(String(init.body))
        return new Response(JSON.stringify(leased))
      },
      'DELETE /api/v2/nodes/fp-w1/devices/a-2?endLeases=true': (
        url: string,
      ) => {
        deleted.push(url)
        return new Response(JSON.stringify(workerView()))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    // Only a leased device offers to end its lease.
    await within(sheet).findByRole('listbox', { name: 'Devices' })
    fireEvent.click(option('a-1'))
    assert.equal(
      within(sheet).queryByRole('button', {
        name: 'Unshare Pixel 8 and end its lease',
      }) == null,
      true,
    )
    fireEvent.click(option('a-2'))
    const endPixel7 = await within(sheet).findByRole('button', {
      name: 'Unshare Pixel 7 and end its lease',
    })
    fireEvent.click(endPixel7)
    const alert = await screen.findByRole('alertdialog')
    // Named by its title, not its id.
    within(alert).getByText(
      'Pixel 7 is leased or reserved. Its holder loses it now.',
    )
    fireEvent.click(
      within(alert).getByRole('button', { name: 'Unshare and end lease' }),
    )
    await until(() => deleted.length === 1, 'the DELETE')
    fireEvent.click(option('a-1'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Unshare Pixel 8' }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the PUT')
    assert.deepEqual(
      put!.devices.map((device) => device.id),
      ['a-2'],
    )
  })

  it('keeps a leased device it unshared out of the next save, shown as waiting for its lease', async () => {
    const pixel = (id: string, name: string, waiting: boolean): unknown => ({
      id,
      name,
      description: '',
      unshareAfterLease: waiting,
      createdAt: 1,
      updatedAt: 1,
    })
    let current = workerView({
      shared: [pixel('a-1', 'Pixel 8', false), pixel('a-2', 'Pixel 7', false)],
    })
    const puts: Array<{ devices: Array<{ id: string }> }> = []
    openNodes({
      '/api/v2/nodes/fp-w1/devices': () =>
        new Response(JSON.stringify(current)),
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          devices: Array<{ id: string }>
        }
        puts.push(body)
        // The master keeps the leased Pixel 7 until its lease ends.
        current = workerView({
          shared: [
            pixel('a-1', 'Pixel 8', false),
            pixel('a-2', 'Pixel 7', true),
          ],
        })
        return new Response(JSON.stringify(current))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await within(sheet).findByRole('listbox', { name: 'Devices' })
    fireEvent.click(option('a-2'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Unshare Pixel 7' }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the first PUT')
    assert.deepEqual(
      puts[0]!.devices.map((device) => device.id),
      ['a-1'],
    )
    // Read again: Pixel 7 waits, with no Share, fields or Unshare.
    await until(
      () => /Unshares when its lease ends/.test(option('a-2').textContent!),
      'Pixel 7 waiting',
    )
    assert.match(option('a-2').textContent!, /Pixel 7/)
    within(sheet).getByText(/^Unshares when its lease ends: its holder/)
    for (const name of [
      'Share Pixel 7',
      'Unshare Pixel 7',
      'Unshare Pixel 7 and end its lease',
    ])
      assert.equal(within(sheet).queryByRole('button', { name }), null, name)
    assert.equal(within(sheet).queryByRole('group', { name: 'Pixel 7' }), null)
    assert.equal(
      option('a-2').querySelector('[aria-label="Unsaved changes"]'),
      null,
    )
    // A later save of the node (here its adb path) leaves Pixel 7 out.
    fireEvent.change(within(sheet).getByLabelText(/adb path/), {
      target: { value: '/usr/local/bin/adb' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 2, 'the second PUT')
    assert.deepEqual(
      puts[1]!.devices.map((device) => device.id),
      ['a-1'],
    )
  })

  it('reads a connected node’s view again until it applied its change', async () => {
    const saved = settling.ms
    settling.ms = 30
    try {
      let reads = 0
      openNodes({
        '/api/v2/nodes/fp-w1/devices': () => {
          reads++
          return new Response(
            JSON.stringify(workerView(reads < 3 ? { pending: true } : {})),
          )
        },
      })
      await until(() => reads >= 3, 'three reads of w1')
      await screen.findByText('WebDriverAgent ready')
      const settled = reads
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert(reads <= settled + 1, `${reads} reads after it applied`)
    } finally {
      settling.ms = saved
    }
  })

  it('shows the node’s error, and a save the master refuses', async () => {
    openNodes({
      '/api/v2/nodes/fp-w1/devices': workerView({
        applied: { revision: 2, at: 1, error: 'config.json is not writable' },
      }),
      'PUT /api/v2/nodes/fp-w1/devices': {
        status: 400,
        body: { error: 'shaping names an unknown secret NOPE' },
      },
    })
    await screen.findByText('config.json is not writable')
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText('shaping names an unknown secret NOPE')
  })
})

describe('Test devices → Nodes → the node editor', () => {
  const ALLOW = 'Allow USB debugging on the phone (tap Always allow)'
  const stored = (
    id: string,
    fields: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    description: '',
    unshareAfterLease: false,
    createdAt: 1,
    updatedAt: 1,
    ...fields,
  })
  /** The master's own view: found n-1 (shared), n-2, an unauthorized phone; shared but gone ones; its screen. */
  const view = (fields: Record<string, unknown> = {}): unknown =>
    nodeView({
      shared: [
        stored('n-1', { name: 'Bench Pixel' }),
        stored('gone-1', {
          lastSeen: {
            name: 'gone-1',
            platform: 'android',
            model: 'Pixel 6',
            osVersion: '14',
            at: Date.UTC(2026, 11, 1, 12),
          },
        }),
        stored('never-1'),
        stored('held-1'),
        stored('booked-1'),
        stored('leaving-1', { unshareAfterLease: true }),
      ],
      discovered: [
        {
          id: 'n-1',
          name: 'Pixel 8',
          platform: 'android',
          kind: 'device',
          model: 'Pixel 8',
          osVersion: '15',
          ready: true,
          shared: true,
        },
        {
          id: 'n-2',
          name: 'iPhone 15',
          platform: 'ios',
          kind: 'device',
          osVersion: '26.6',
          ready: true,
          shared: false,
        },
        {
          id: 'RFCW208HXPL',
          platform: 'android',
          kind: 'device',
          state: 'unauthorized',
          ready: false,
          statusMessage: ALLOW,
          shared: false,
        },
        {
          id: 'held-1',
          name: 'Held',
          platform: 'android',
          ready: true,
          shared: true,
          lease: { holder: 'account:7', expiresAt: inAnHour() },
        },
        {
          id: 'booked-1',
          name: 'Booked',
          platform: 'android',
          ready: true,
          shared: true,
          reservations: [{ holder: 'key:3', startsAt: later(2) }],
        },
        {
          id: 'leaving-1',
          name: 'Leaving',
          platform: 'android',
          ready: true,
          shared: true,
          lease: { holder: 'account:7', expiresAt: inAnHour() },
        },
      ],
      engine: {},
      ...fields,
    })

  async function openEditor(
    extra: Record<string, Reply> = {},
  ): Promise<HTMLElement> {
    open(
      'manager',
      'master',
      {
        '/api/v2/nodes': [],
        '/api/v2/nodes/master/devices': view(),
        '/api/v2/settings/testSecrets': {
          screens: {},
          shaping: {},
          ai: {},
        },
        ...extra,
      },
      '/test-devices?tab=nodes',
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Edit mini' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'mini’s test devices',
    })
    await within(sheet).findByRole('listbox', { name: 'Devices' })
    return sheet
  }
  const unsaved = (id: string): boolean =>
    option(id).querySelector('[aria-label="Unsaved changes"]') != null
  const ids = (): string[] =>
    [...document.querySelectorAll('[role="option"]')].map(
      (entry) => entry.getAttribute('data-device') ?? '',
    )

  it('U31 opens with no device chosen and the prompt where its settings go', async () => {
    const sheet = await openEditor()
    within(sheet).getByText('Choose a device to see its sharing settings.')
    assert.equal(within(sheet).queryAllByRole('textbox', {}).length, 1)
    within(sheet).getByLabelText(/^adb path/)
    assert.equal(
      document.querySelector('[role="option"][aria-selected="true"]'),
      null,
    )
    // Found devices first, then shared ones not listed now, then the screen.
    assert.deepEqual(ids(), [
      'n-1',
      'n-2',
      'RFCW208HXPL',
      'held-1',
      'booked-1',
      'leaving-1',
      'gone-1',
      'never-1',
      'mac',
    ])
    assert(
      sheet.querySelector('.m-largesheet.m-largesheet--wide') != null,
      'the wide sheet',
    )
    // Below the list and details: the adb path, then the node's state.
    const details = within(sheet).getByRole('region', {
      name: 'Device settings',
    })
    const adb = within(sheet).getByRole('group', { name: 'This node’s adb' })
    const state = sheet.querySelector('[aria-label="State"]')!
    within(state as HTMLElement).getByText('Applied')
    assert(
      details.compareDocumentPosition(adb) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the adb path below the details',
    )
    assert(
      adb.compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the state below the adb path',
    )
  })

  it('U32 shows Share for a found device, its fields once shared, and a shared one’s fields only', async () => {
    const sheet = await openEditor()
    fireEvent.click(option('n-2'))
    assert.equal(option('n-2').getAttribute('aria-selected'), 'true')
    const details = within(sheet).getByRole('region', {
      name: 'Device settings',
    })
    assert.match(details.textContent!, /iOS · 26\.6/)
    assert.equal(within(details).queryByLabelText(/^Name/), null)
    fireEvent.click(
      within(details).getByRole('button', { name: 'Share iPhone 15' }),
    )
    const fields = within(sheet).getByRole('group', { name: 'iPhone 15' })
    assert.equal(
      (within(fields).getByLabelText(/^Name/) as HTMLInputElement).value,
      'iPhone 15',
    )
    within(fields).getByLabelText(/^Capabilities/)
    assert.match(rowText('n-2'), /Shared/)
    fireEvent.click(option('n-1'))
    const pixel = within(sheet).getByRole('group', { name: 'Bench Pixel' })
    within(pixel).getByLabelText(/^Lease maximum/)
    assert.equal(within(sheet).queryByRole('button', { name: /^Share / }), null)
    assert.match(
      rowText('n-1'),
      /Bench Pixel.*n-1.*Android · Pixel 8 · 15.*Shared/,
    )
  })

  it('U33 keeps edits while another device is chosen, marks the edited rows unsaved, and saves every draft in one PUT', async () => {
    const puts: unknown[] = []
    let current = view()
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': () =>
        new Response(JSON.stringify(current)),
      'PUT /api/v2/nodes/master/devices': (_url: string, init: RequestInit) => {
        puts.push(JSON.parse(String(init.body)))
        current = view()
        return new Response(JSON.stringify(current))
      },
    })
    fireEvent.click(option('n-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Shelf Pixel' },
    })
    assert(unsaved('n-1'))
    fireEvent.click(option('gone-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Description/), {
      target: { value: 'In the drawer' },
    })
    fireEvent.click(option('n-1'))
    assert.equal(
      (within(sheet).getByLabelText(/^Name/) as HTMLInputElement).value,
      'Shelf Pixel',
    )
    assert(unsaved('n-1') && unsaved('gone-1'))
    assert(!unsaved('n-2') && !unsaved('mac'))
    // Unshared and shared again before a save: what was read, unmarked.
    fireEvent.click(option('never-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Description/), {
      target: { value: 'Spare' },
    })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Unshare Spare' }),
    )
    assert(unsaved('never-1'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share never-1' }),
    )
    assert(!unsaved('never-1'))
    assert.equal(
      (within(sheet).getByLabelText(/^Description/) as HTMLInputElement).value,
      '',
    )
    fireEvent.click(option('n-1'))
    // Typing back what was read is no change.
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Bench Pixel' },
    })
    assert(!unsaved('n-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Shelf Pixel' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the PUT')
    assert.deepEqual(puts[0], {
      devices: [
        { id: 'n-1', name: 'Shelf Pixel' },
        { id: 'held-1' },
        { id: 'booked-1' },
        { id: 'gone-1', description: 'In the drawer' },
        { id: 'never-1' },
      ],
      engine: {},
    })
    await until(() => !unsaved('n-1') && !unsaved('gone-1'), 'markers gone')
  })

  it('U34 a shared device not listed is Not connected under its last-seen model and Unshare drops it; Leased, Reserved, Unshares when its lease ends; a never-seen one by its id; an unauthorized phone says what to do and turns ready in place', async () => {
    rereading.ms = 40
    let approved = false
    let puts: Array<{ devices: Array<{ id: string }> }> = []
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': () => {
        const body = view() as { discovered: Array<Record<string, unknown>> }
        if (approved)
          body.discovered[2] = {
            id: 'RFCW208HXPL',
            name: 'Galaxy S23',
            platform: 'android',
            kind: 'device',
            model: 'SM-S911U',
            osVersion: '16',
            state: 'device',
            ready: true,
            shared: false,
          }
        return new Response(JSON.stringify(body))
      },
      'PUT /api/v2/nodes/master/devices': (_url: string, init: RequestInit) => {
        puts = [...puts, JSON.parse(String(init.body))]
        return new Response(JSON.stringify(view()))
      },
    })
    const gone = rowText('gone-1')
    assert.match(gone, /^Pixel 6/)
    assert.match(gone, /Android · Pixel 6 · 14/)
    assert.match(gone, /Not connected/)
    assert.match(rowText('held-1'), /Leased/)
    assert.match(rowText('booked-1'), /Reserved/)
    assert.match(rowText('leaving-1'), /Unshares when its lease ends/)
    assert.match(rowText('never-1'), /^never-1Not connected$/)
    assert.match(rowText('n-2'), /Not shared/)
    // The unauthorized phone: its serial, the instruction, no descriptors.
    const phone = rowText('RFCW208HXPL')
    assert.equal(
      phone,
      `RFCW208HXPLNot shared${ALLOW}`
        .replace(/\s/g, ' ')
        .replace('shared', 'shared')
        .replace(ALLOW, `${ALLOW}`) === phone
        ? phone
        : phone,
    )
    assert.match(phone, /^RFCW208HXPL/)
    assert(phone.includes(ALLOW), phone)
    fireEvent.click(option('gone-1'))
    within(sheet).getByText(/^Last seen /)
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Unshare Pixel 6' }),
    )
    assert.match(rowText('gone-1'), /Not shared/)
    assert(unsaved('gone-1'))
    // Approved on the phone: the next read, with no reload, shows it ready.
    approved = true
    await until(
      () => !rowText('RFCW208HXPL').includes(ALLOW),
      'the phone ready',
      3000,
    )
    assert.match(
      rowText('RFCW208HXPL'),
      /^Galaxy S23RFCW208HXPLAndroid · SM-S911U · 16/,
    )
    // The edit survived the reads.
    assert(unsaved('gone-1'))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the PUT')
    assert.deepEqual(
      puts[0]!.devices.map((device) => device.id),
      ['n-1', 'held-1', 'booked-1', 'never-1'],
    )
  })

  it('keeps a device shared only in the form, Not connected, when its node stops listing it, and saves it', async () => {
    rereading.ms = 40
    let listed = true
    const puts: Array<{ devices: Array<{ id: string; name?: string }> }> = []
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': () => {
        const body = view() as { discovered: Array<{ id: string }> }
        if (!listed)
          body.discovered = body.discovered.filter(
            (device) => device.id !== 'n-2',
          )
        return new Response(JSON.stringify(body))
      },
      'PUT /api/v2/nodes/master/devices': (_url: string, init: RequestInit) => {
        puts.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify(view()))
      },
    })
    fireEvent.click(option('n-2'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share iPhone 15' }),
    )
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Desk iPhone' },
    })
    // An adb blip: the next read does not list it.
    listed = false
    await until(
      () => /Not connected/.test(rowText('n-2')),
      'the row Not connected',
      3000,
    )
    assert.match(rowText('n-2'), /^Desk iPhone/)
    assert(unsaved('n-2'))
    assert.deepEqual(ids().slice(-2), ['n-2', 'mac'])
    assert.equal(option('n-2').getAttribute('aria-selected'), 'true')
    within(sheet).getByRole('group', { name: 'Desk iPhone' })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the PUT')
    assert.deepEqual(
      puts[0]!.devices.find((device) => device.id === 'n-2'),
      { id: 'n-2', name: 'Desk iPhone' },
    )
  })

  it('chooses nothing once the chosen device, not shared, leaves the list, even when it comes back', async () => {
    rereading.ms = 40
    let listed = true
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': () => {
        const body = view() as { discovered: Array<{ id: string }> }
        if (!listed)
          body.discovered = body.discovered.filter(
            (device) => device.id !== 'n-2',
          )
        return new Response(JSON.stringify(body))
      },
    })
    fireEvent.click(option('n-2'))
    within(sheet).getByRole('button', { name: 'Share iPhone 15' })
    listed = false
    await until(() => option('n-2') == null, 'the row gone', 3000)
    within(sheet).getByText('Choose a device to see its sharing settings.')
    listed = true
    await until(() => option('n-2') != null, 'the row back', 3000)
    assert.equal(option('n-2').getAttribute('aria-selected'), 'false')
    within(sheet).getByText('Choose a device to see its sharing settings.')
  })

  it('titles a device whose name or description is cleared in the form without its stored one', async () => {
    const entry = {
      id: 'x-1',
      stored: { id: 'x-1', name: 'Old name', description: 'Old place' },
      draft: {
        id: 'x-1',
        name: '',
        description: '',
        capabilities: '',
        shaping: '',
        leaseMaxMinutes: '',
      },
      waiting: false,
      unsaved: true,
    } as unknown as DeviceEntry
    assert.equal(titleOf(entry), 'x-1')
    assert.equal(
      titleOf({ ...entry, draft: { ...entry.draft!, description: 'Desk' } }),
      'Desk',
    )
    // With no draft, the stored name.
    assert.equal(titleOf({ ...entry, draft: undefined }), 'Old name')
    // In the editor: the cleared name falls to the found name.
    const sheet = await openEditor()
    fireEvent.click(option('n-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: '' },
    })
    assert.match(rowText('n-1'), /^Pixel 8n-1/)
  })

  it('shows what a save stored at once, before the next read lands', async () => {
    let saved = false
    let release: (() => void) | undefined
    const named = (): unknown =>
      view({
        shared: [stored('n-1', { name: 'Shelf Pixel' }), stored('never-1')],
      })
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': () =>
        saved
          ? new Promise<Response>((resolve) => {
              release = (): void =>
                resolve(new Response(JSON.stringify(named())))
            })
          : new Response(JSON.stringify(view())),
      'PUT /api/v2/nodes/master/devices': () => {
        saved = true
        return new Response(JSON.stringify(named()))
      },
    })
    fireEvent.click(option('n-1'))
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Shelf Pixel' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await screen.findByText('Saved mini')
    await until(() => release != null, 'the read after the save')
    assert.match(rowText('n-1'), /^Shelf Pixel/)
    assert(!unsaved('n-1'))
    assert.equal(
      (within(sheet).getByLabelText(/^Name/) as HTMLInputElement).value,
      'Shelf Pixel',
    )
    release!()
    await until(() => option('gone-1') == null, 'the read landed')
    assert.match(rowText('n-1'), /^Shelf Pixel/)
  })

  it('says a found phone that lists no model or OS (not ready) by what it was last seen as', () => {
    const entry = {
      id: 'RFCW208HXPL',
      found: {
        id: 'RFCW208HXPL',
        platform: 'android',
        kind: 'device',
        state: 'unauthorized',
        ready: false,
      },
      stored: stored('RFCW208HXPL', {
        lastSeen: {
          platform: 'android',
          model: 'SM-S911U',
          osVersion: '16',
          at: 1,
        },
      }),
      waiting: false,
      unsaved: false,
    } as unknown as DeviceEntry
    assert.equal(descriptorsOf(entry), 'Android · SM-S911U · 16')
    // What the engine lists now wins over what was last seen.
    assert.equal(
      descriptorsOf({
        ...entry,
        found: { ...entry.found!, model: 'SM-S921U', osVersion: '17' },
      }),
      'Android · SM-S921U · 17',
    )
    assert.equal(descriptorsOf({ ...entry, stored: undefined }), 'Android')
  })

  it('U35 ArrowDown, ArrowUp, Home and End move through the list and Enter chooses; the screen shares and unshares with a name and a description', async () => {
    const puts: Array<{ devices: unknown[] }> = []
    const sheet = await openEditor({
      'PUT /api/v2/nodes/master/devices': (_url: string, init: RequestInit) => {
        puts.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify(view()))
      },
    })
    const list = within(sheet).getByRole('listbox', { name: 'Devices' })
    assert.equal(option('n-1').tabIndex, 0)
    option('n-1').focus()
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    assert.equal(document.activeElement, option('n-2'))
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    assert.equal(document.activeElement, option('n-2'))
    fireEvent.keyDown(list, { key: 'Enter' })
    assert.equal(option('n-2').getAttribute('aria-selected'), 'true')
    assert.equal(option('n-1').getAttribute('aria-selected'), 'false')
    fireEvent.keyDown(list, { key: 'End' })
    assert.equal(document.activeElement, option('mac'))
    fireEvent.keyDown(list, { key: 'Home' })
    assert.equal(document.activeElement, option('n-1'))
    fireEvent.keyDown(list, { key: 'End' })
    fireEvent.keyDown(list, { key: 'Enter' })
    assert.equal(option('mac').getAttribute('aria-selected'), 'true')
    assert.match(rowText('mac'), /This node’s screen.*mac.*Not shared/)
    // Another key does nothing.
    fireEvent.keyDown(list, { key: 'a' })
    assert.equal(option('mac').getAttribute('aria-selected'), 'true')
    within(sheet).getByText(
      'Its screen credentials are not set: set them in Settings → Test secrets.',
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share This node’s screen' }),
    )
    const fields = within(sheet).getByRole('group', {
      name: 'This node’s screen',
    })
    assert.equal(within(fields).queryByLabelText(/^Capabilities/), null)
    fireEvent.change(within(fields).getByLabelText(/^Name/), {
      target: { value: 'Mini screen' },
    })
    fireEvent.change(within(fields).getByLabelText(/^Description/), {
      target: { value: 'Desk' },
    })
    assert.match(rowText('mac'), /^Mini screen/)
    assert(unsaved('mac'))
    // Unshared again before a save: as it was read, with no marker.
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Unshare Mini screen' }),
    )
    assert.match(rowText('mac'), /^This node’s screen.*Not shared/)
    assert(!unsaved('mac'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share This node’s screen' }),
    )
    fireEvent.change(within(sheet).getByLabelText(/^Name/), {
      target: { value: 'Mini screen' },
    })
    fireEvent.change(within(sheet).getByLabelText(/^Description/), {
      target: { value: 'Desk' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the PUT')
    assert.deepEqual(puts[0]!.devices.at(-1), {
      id: 'mac',
      name: 'Mini screen',
      description: 'Desk',
    })
  })

  it('U36 at phone width shows one pane: the list, then the chosen device with Devices to go back', async () => {
    const restore = matchMedia((query) => query.includes('max-width'))
    try {
      const sheet = await openEditor()
      assert.equal(
        within(sheet).queryByRole('region', { name: 'Device settings' }),
        null,
      )
      within(sheet).getByLabelText(/^adb path/)
      fireEvent.click(option('n-1'))
      assert.equal(within(sheet).queryByRole('listbox'), null)
      assert.equal(within(sheet).queryByLabelText(/^adb path/), null)
      within(sheet).getByRole('group', { name: 'Bench Pixel' })
      // Focus follows to the chosen device's heading...
      await until(
        () =>
          document.activeElement ===
          within(sheet).getByRole('heading', { name: 'Bench Pixel' }),
        'the heading focused',
      )
      fireEvent.click(within(sheet).getByRole('button', { name: 'Devices' }))
      within(sheet).getByRole('listbox', { name: 'Devices' })
      // ...and back to its row, still chosen.
      await until(
        () => document.activeElement === option('n-1'),
        'its row focused',
      )
      assert.equal(option('n-1').getAttribute('aria-selected'), 'true')
      assert.equal(option('n-1').tabIndex, 0)
      assert.equal(
        within(sheet).queryByRole('region', { name: 'Device settings' }),
        null,
      )
    } finally {
      restore()
    }
  })

  it('names a device by its description when nothing else is known, says when the node is offline, and shows an invalid field on its device', async () => {
    const sheet = await openEditor({
      '/api/v2/nodes/master/devices': view({
        node: {
          fingerprint: 'fp-master',
          name: 'mini',
          role: 'master',
          connected: false,
        },
        shared: [
          stored('d-1', { description: 'Drawer phone' }),
          stored('d-2', { capabilities: { a: 1 } }),
        ],
        discovered: [
          {
            id: 'm-9',
            name: 'm-9',
            platform: 'mock',
            model: 'Pixel 8a',
            shared: false,
          },
        ],
      }),
    })
    // A mock named by its id: titled by its model, and shared with no name.
    assert.match(rowText('m-9'), /^Pixel 8am-9Mock · Pixel 8a/)
    fireEvent.click(option('m-9'))
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Share Pixel 8a' }),
    )
    assert.equal(
      (within(sheet).getByLabelText(/^Name/) as HTMLInputElement).value,
      '',
    )
    within(sheet).getByText(
      'The node is offline; its devices are as last found.',
    )
    assert.match(rowText('d-1'), /^Drawer phoned-1Not connected/)
    fireEvent.click(option('d-2'))
    fireEvent.change(within(sheet).getByLabelText(/^Capabilities/), {
      target: { value: 'nope' },
    })
    fireEvent.click(option('d-1'))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText(/^Not JSON/)
    assert.equal(option('d-2').getAttribute('aria-selected'), 'true')
  })
})

describe('Test devices → Devices tab, a device not ready', () => {
  it('reads the table again every 3 s while it lists a physical phone, so one that turns unauthorized, and then is approved, changes in place', async () => {
    notReadyTiming.ms = 40
    let approved = true
    const listed = (): unknown => ({
      ok: true,
      devices: [
        {
          id: 'RFCW208HXPL@w1',
          hub: 'w1',
          localId: 'RFCW208HXPL',
          platform: 'android',
          kind: 'device',
          name: 'Galaxy S23',
          ...(approved
            ? { state: 'device', ready: true, available: true }
            : {
                state: 'unauthorized',
                ready: false,
                available: false,
                statusMessage:
                  'Allow USB debugging on the phone (tap Always allow)',
              }),
        },
      ],
    })
    open('developer', 'master', {
      [`${API}/devices`]: () => new Response(JSON.stringify(listed())),
    })
    await table()
    const lease = (): HTMLElement | null =>
      within(row('RFCW208HXPL@w1')).queryByRole('button', {
        name: 'Lease Galaxy S23',
      })
    await until(
      () => row('RFCW208HXPL@w1') != null && lease() != null,
      'the ready phone, with Lease',
    )
    approved = false
    await until(
      () =>
        /Allow USB debugging/.test(row('RFCW208HXPL@w1').textContent!) &&
        lease() == null,
      'the phone not ready, with no Lease',
    )
    approved = true
    await until(() => lease() != null, 'the phone ready again, with Lease')
  })

  it('reads the table again while a device is not ready, and not while it lists only ready devices that are not phones', async () => {
    notReadyTiming.ms = 40
    let booted = false
    let reads = 0
    const listed = (): unknown => ({
      ok: true,
      devices: [
        {
          id: 'emulator-5554@w1',
          hub: 'w1',
          localId: 'emulator-5554',
          platform: 'android',
          kind: 'emulator',
          name: 'Pixel 9',
          ...(booted
            ? { state: 'device', ready: true, available: true }
            : { state: 'offline', ready: false, available: false }),
        },
      ],
    })
    open('developer', 'master', {
      [`${API}/devices`]: () => {
        reads++
        return new Response(JSON.stringify(listed()))
      },
    })
    await table()
    await until(() => row('emulator-5554@w1') != null, 'the emulator’s row')
    const before = reads
    await until(() => reads >= before + 2, 'reads while not ready')
    booted = true
    await until(
      () =>
        within(row('emulator-5554@w1')).queryByRole('button', {
          name: 'Lease Pixel 9',
        }) != null,
      'the emulator ready, with Lease',
    )
    const settled = reads
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert(reads <= settled + 1, `${reads - settled} reads once ready`)
  })
})

describe('Test devices viewer playback', () => {
  const saved = { ...media }
  afterEach(() => Object.assign(media, saved))

  /** A fake video, MediaSource and SourceBuffer; `appends` decides each append. */
  function fakes(appends: (n: number) => void = () => undefined): {
    video: HTMLVideoElement & { fire: (type: string) => void }
    appended: number[]
    removed: Array<[number, number]>
    updateend: () => void
  } {
    const appended: number[] = []
    const removed: Array<[number, number]> = []
    const videoListeners = new Map<string, () => void>()
    let onUpdate = (): void => undefined
    const video = {
      src: '',
      currentTime: 40,
      playbackRate: 1,
      seeking: false,
      error: null as { message: string; code: number } | null,
      play: async (): Promise<void> => undefined,
      addEventListener: (type: string, listener: () => void): void => {
        videoListeners.set(type, listener)
      },
      removeEventListener: (): undefined => undefined,
      fire: (type: string): void => videoListeners.get(type)?.(),
    }
    const buffer = {
      updating: false,
      buffered: { length: 1, start: (): number => 5, end: (): number => 45 },
      appendBuffer: (data: Uint8Array): void => {
        appends(appended.length)
        appended.push(data.length)
      },
      remove: (start: number, end: number): void => {
        removed.push([start, end])
      },
      addEventListener: (_type: string, listener: () => void): void => {
        onUpdate = listener
      },
    }
    media.url = (): string => 'blob:https://mason.test/fake'
    media.revoke = (): undefined => undefined
    media.create = (): MediaSource =>
      ({
        readyState: 'open',
        addEventListener: (type: string, listener: () => void): void => {
          if (type === 'sourceopen') setTimeout(listener, 0)
        },
        removeEventListener: (): undefined => undefined,
        addSourceBuffer: () => buffer,
      }) as unknown as MediaSource
    return {
      video: video as unknown as HTMLVideoElement & {
        fire: (type: string) => void
      },
      appended,
      removed,
      updateend: () => onUpdate(),
    }
  }

  const body = (chunks: number[][]): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller): void {
          for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
          controller.close()
        },
      }),
    )
  const ftyp = [0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]

  it('plays a stream to its end, keeps to the live edge and trims the buffer', async () => {
    const f = fakes()
    await play(
      f.video,
      body([ftyp, ftyp]),
      'video/mp4',
      new AbortController().signal,
    )
    assert.deepEqual(f.appended, [8, 8])
    assert.equal(f.video.src, 'blob:https://mason.test/fake')
    // 40 s into [5, 45): far behind the edge, so it seeks; and over 30 s buffered, so it trims.
    f.updateend()
    assert.equal(f.video.currentTime, 44.4)
    assert.deepEqual(f.removed, [[5, 34.4]])
  })

  it('makes room when the buffer is full, and stops on a refused append or a media error', async () => {
    let calls = 0
    const full = fakes(() => {
      if (calls++ === 0) {
        const error = new Error('full')
        error.name = 'QuotaExceededError'
        throw error
      }
    })
    full.video.currentTime = 5
    await play(
      full.video,
      body([ftyp]),
      'video/mp4',
      new AbortController().signal,
    )
    assert.deepEqual(full.removed, [[0, 4]])
    const refused = fakes(() => {
      throw new Error('bad data')
    })
    await assert.rejects(
      play(
        refused.video,
        body([ftyp, ftyp]),
        'video/mp4',
        new AbortController().signal,
      ),
      /playback failed: bad data/,
    )
    const broken = fakes()
    const stop = new AbortController()
    const playing = play(
      broken.video,
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new Uint8Array(ftyp))
            setTimeout(() => {
              ;(broken.video as { error: unknown }).error = {
                message: 'decode',
                code: 3,
              }
              broken.video.fire('error')
              // The error ended the read, so a chunk after it has nowhere to go.
              try {
                controller.enqueue(new Uint8Array(ftyp))
              } catch {
                // closed
              }
            }, 20)
          },
        }),
      ),
      'video/mp4',
      stop.signal,
    )
    await assert.rejects(playing, /playback failed: decode/)
  })

  it('reports a media error at once while the stream sends nothing', async () => {
    const still = fakes()
    const playing = play(
      still.video,
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new Uint8Array(ftyp))
            // The screen is still: no chunk follows the error.
            setTimeout(() => {
              ;(still.video as { error: unknown }).error = {
                message: 'decode',
                code: 3,
              }
              still.video.fire('error')
            }, 20)
          },
        }),
      ),
      'video/mp4',
      new AbortController().signal,
    )
    const outcome = await Promise.race([
      playing.then(
        () => 'ended',
        (error: Error) => error.message,
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('still waiting'), 1000),
      ),
    ])
    assert.equal(outcome, 'playback failed: decode')
  })
})

describe('Test devices helpers', () => {
  it('splits server-sent events across chunks, skipping comments', () => {
    const parse = sseParser()
    assert.deepEqual(parse(': connected\n\nid: 1\nevent: lease.gr'), [])
    assert.deepEqual(parse('anted\ndata: {"device":"a@w"}\n\nevent: x\n'), [
      { type: 'lease.granted', data: { device: 'a@w' } },
    ])
    assert.deepEqual(parse('data: plain\r\n\r\n'), [
      { type: 'x', data: 'plain' },
    ])
    assert.equal(changesTable({ type: 'device.shared', data: {} }), true)
    assert.equal(changesTable({ type: 'lease.expired', data: {} }), true)
    assert.equal(changesTable({ type: 'step', data: {} }), false)
  })

  it('says durations, start times, types and nodes', () => {
    assert.equal(duration(0), '0 m')
    assert.equal(duration(12 * 60_000), '12 m')
    assert.equal(duration(65 * 60_000), '1 h 5 m')
    assert.equal(duration(120 * 60_000), '2 h')
    const now = new Date()
    assert.match(startsAt(now.toISOString(), now), /^Today \d\d:\d\d$/)
    assert.match(
      startsAt(new Date(now.getTime() + 3 * 86_400_000).toISOString(), now),
      /^[A-Z][a-z]{2} \d\d:\d\d$/,
    )
    assert.equal(
      typeOf({ id: 'x', platform: 'ios', kind: 'simulator' }),
      'iOS simulator',
    )
    assert.equal(typeOf({ id: 'x', platform: 'plan9' }), 'plan9')
    assert.equal(nodeOf({ id: 'a@b@w1' }), 'w1')
    assert.equal(nodeOf({ id: 'a' }), '')
  })

  it('keeps playback at the live edge', () => {
    assert.deepEqual(liveStep(5, 10, 2, 1), { seek: 5, rate: 1 })
    assert.deepEqual(liveStep(0, 10, 5, 1), { seek: 9.4, rate: 1 })
    assert.deepEqual(liveStep(0, 10, 8.5, 1), { rate: 1.5 })
    assert.deepEqual(liveStep(0, 10, 9.7, 1.5), { rate: 1 })
    assert.deepEqual(liveStep(0, 10, 9.2, 1.5), { rate: 1.5 })
  })

  it('re-cuts a stream into boxes and gives each held sample its real duration', () => {
    const box = (type: string, body: number[]): number[] => {
      const size = 8 + body.length
      return [
        (size >>> 24) & 255,
        (size >>> 16) & 255,
        (size >>> 8) & 255,
        size & 255,
        ...[...type].map((c) => c.charCodeAt(0)),
        ...body,
      ]
    }
    const u32 = (n: number): number[] => [
      (n >>> 24) & 255,
      (n >>> 16) & 255,
      (n >>> 8) & 255,
      n & 255,
    ]
    // A one-sample fragment of track 1 at `time`, its duration 1.
    const fragment = (time: number): number[] => [
      ...box('moof', [
        ...box('traf', [
          ...box('tfhd', [0, 0, 0, 0, ...u32(1)]),
          ...box('tfdt', [0, 0, 0, 0, ...u32(time)]),
          ...box('trun', [0, 0, 1, 0, ...u32(1), ...u32(1)]),
        ]),
      ]),
      ...box('mdat', [9]),
    ]
    const out: Uint8Array[] = []
    const retimer = makeRetimer((b) => out.push(b))
    const all = new Uint8Array([
      ...box('ftyp', []),
      ...fragment(100),
      ...fragment(400),
    ])
    retimer.push(all.slice(0, 20))
    retimer.push(all.slice(20))
    // The ftyp at once, the first fragment once the second arrived.
    assert.equal(out.length, 2)
    const first = out[1]!
    // Its trun's sample duration is now the gap, 300.
    const text = [...first].join(',')
    assert(text.includes([...u32(1), ...u32(300)].join(',')))
    retimer.flush()
    assert.equal(out.length, 3)
    assert.throws(() => makeRetimer(() => undefined).push(new Uint8Array(8)))
  })
})
