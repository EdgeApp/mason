import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type {
  TestMachine,
  TestMachineMonitor,
} from '../../../shared/api/testMachines.js'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import type { Role } from '../../../shared/permissions.js'
import {
  hidePage,
  matchMedia,
  nodeInfo,
  renderApp,
  sessionFor,
  setClock,
  shellReplies,
  until,
  where,
  type Harness,
  type Reply,
} from '../../test/render.js'
import {
  age,
  duration,
  prepChip,
  prepPollMs,
  prepTiming,
  recoveryLine,
  sameRow,
  startsAt,
} from './DevicesTab.js'
import { leaseState, nodeOf, typeOf } from './device.js'
import { changesTable, feedTiming, sseParser } from './live.js'
import { glyph } from '../../ui/icons.js'
import { revealOf, swaps } from '../../test/nodes.js'
import { holdTimers } from '../../test/push.js'
import { held } from '../../test/settings.js'
import { captureState, settling } from './NodesTab.js'
import { testDevicesTabs, visibleTabs, type TestDevicesTab } from './tabs.js'
import { shownAt, vmsPoll } from './VmsTab.js'
import { liveStep, makeRetimer, media, play, RECONNECT_MS } from './Viewer.js'

const API = '/api/v2/test-devices'

/** Clicks a device's row in a node editor's list, so the right column shows it. */
const choose = async (sheet: HTMLElement, name: string): Promise<void> => {
  const list = await within(sheet).findByRole('listbox')
  const row = within(list)
    .getAllByRole('option')
    .find((option) => option.querySelector('strong')?.textContent === name)
  assert.ok(row, `no row ${name}`)
  fireEvent.click(row)
}
const timing = { ...feedTiming }

beforeEach(() => {
  feedTiming.pollMs = 60
  feedTiming.settleMs = 5
})
afterEach(() => {
  cleanup()
  Object.assign(feedTiming, timing)
})

/** Waits ms with React's updates inside act, as the page's polls land. */
const idle = async (ms: number): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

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
  return paced([[delay, events]])
}

/** An event stream that sends each batch of events after its delay in ms. */
function paced(
  batches: Array<[number, string[]]>,
): (url: string, init: RequestInit) => Response {
  return (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        const send = (events: string[]): void => {
          try {
            for (const event of events)
              controller.enqueue(new TextEncoder().encode(event))
          } catch {
            // Closed meanwhile.
          }
        }
        for (const [delay, events] of batches) {
          if (delay === 0) send(events)
          else setTimeout(() => send(events), delay)
        }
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
    it('U6.1 shows a tester Devices only, and a manager on the master Devices, Nodes, VMs and Test commands', async () => {
      open('tester')
      await table()
      assert.deepEqual(tabNames(), [])
      cleanup()
      open('manager', 'master', {
        '/api/v2/nodes': [],
        '/api/v2/nodes/master/devices': nodeView(),
      })
      await table()
      assert.deepEqual(tabNames(), ['Devices', 'Nodes', 'VMs', 'Test commands'])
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

  describe('U20 VMs tab', () => {
    const MINE = '/api/v2/test-machines?live=1'
    const ALL = `${MINE}&all=1`
    const poll = vmsPoll.ms
    beforeEach(() => {
      vmsPoll.ms = 30
    })
    afterEach(() => {
      vmsPoll.ms = poll
    })
    const vm = (
      id: string,
      fields: Partial<TestMachine> = {},
    ): TestMachine => ({
      id,
      platform: { os: 'ubuntu', version: '24.04', arch: 'x64' },
      cores: 4,
      memoryGb: 8,
      diskGb: 160,
      priceHourly: 0.07143,
      region: 'sfo3',
      size: 's-4vcpu-8gb',
      cpuClass: 'regular',
      provider: 'digitalocean do-test',
      capabilities: { publicIp: true, addressPair: true, snapshot: true },
      state: 'ready',
      purpose: `Preview ${id}`,
      labels: [],
      owner: 'account:1',
      createdAt: Date.now() - 65 * 60_000 + 5_000,
      expiresAt: Date.now() + 30 * 60_000,
      ...fields,
    })
    const openVms = (
      role: Role,
      path: string,
      machines: Reply,
      node: 'master' | 'host' = 'master',
    ): Harness =>
      open(role, node, { [path]: machines }, '/test-devices?tab=vms')
    const vms = async (): Promise<HTMLElement> =>
      await screen.findByRole('table', { name: 'VMs' })
    /** A row's cells, without the pill's icon (a private-use character). */
    const cells = (id: string): string[] =>
      [...document.querySelectorAll(`tr[data-vm="${id}"] > td`)].map((cell) =>
        (cell.textContent ?? '').replace(/[\uE000-\uF8FF]/g, ''),
      )
    const sum = (): HTMLElement =>
      document.querySelector<HTMLElement>('.m-testdevices__sum')!

    it('is shown on the master to those who may make a test machine, and never on the host', async () => {
      const seen = (role: Role, node: 'master' | 'host'): string[] =>
        visibleTabs(node, sessionFor(role).permissions).map((t) => t.id)
      assert.deepEqual(seen('tester', 'master'), ['devices'])
      assert.deepEqual(seen('developer', 'master'), ['devices'])
      for (const role of ['manager', 'admin'] as const) {
        assert.deepEqual(seen(role, 'master'), [
          'devices',
          'nodes',
          'vms',
          'commands',
        ])
        assert.equal(seen(role, 'host').includes('vms'), false)
      }
      openVms('tester', MINE, [])
      await table()
      screen.getByText(/^The phones, tablets, screens and VMs the cluster/)
    })

    it('lists every VM for an admin with its cost, and a manager’s own', async () => {
      openVms('admin', ALL, [
        vm('tm-a', { state: 'creating' }),
        vm('tm-b', {
          provider: 'proxmox host:abc',
          region: 'local-corona',
          size: 'vm-4x18',
          priceHourly: 0,
          expiresAt: Date.now() - 60_000,
        }),
      ])
      const list = await vms()
      assert.deepEqual(
        [...list.querySelectorAll('th')].map((head) => head.textContent),
        [
          'Purpose',
          'Provider',
          'Size',
          'State',
          'Running',
          'CPU',
          'Memory',
          'Network',
          'Ends in',
        ],
      )
      assert.deepEqual(cells('tm-a'), [
        'Preview tm-atm-a',
        'DigitalOceansfo3',
        's-4vcpu-8gb',
        'Creating',
        '1 h 5 m',
        '—',
        '—',
        '—',
        '30 m',
      ])
      assert.equal(
        within(list).getByText('Preview tm-a').tagName,
        'STRONG',
        'the row’s name, bold as a device’s is',
      )
      assert.notEqual(
        within(list).getByText('DigitalOcean').tagName,
        'STRONG',
        'only the name',
      )
      assert(
        within(list).getByText('Creating').closest('.m-status--quiet') != null,
        'the quiet state of the Devices and Nodes tabs',
      )
      assert.deepEqual(cells('tm-b').slice(1, 3), [
        'VM hostlocal-corona',
        'vm-4x18',
      ])
      assert.equal(cells('tm-b')[8], '0 m', 'past its end')
      assert.equal(sum().textContent, '2 running · $0.07 an hour')
      screen.getByText(
        'Currently active Tester VMs from the cloud pools. Each is a temporary VM, which is removed when idle or when its time ends.',
      )
      assert.equal(
        within(list).queryAllByRole('button').length +
          within(list).queryAllByRole('link').length,
        0,
        'read-only',
      )
      cleanup()
      openVms('manager', MINE, [vm('tm-c')])
      await vms()
      screen.getByText(
        'Your active Tester VMs from the cloud pools. Each is a temporary VM, which is removed when idle or when its time ends.',
      )
      assert.equal(sum().textContent, '1 running · $0.07 an hour')
    })

    it('words every state', async () => {
      const words = {
        creating: 'Creating',
        initializing: 'Setting up',
        ready: 'Ready',
        'init-failed': 'Init failed',
        destroying: 'Removing',
        snapshotting: 'Snapshotting',
        restoring: 'Restoring',
      } as const
      const states = Object.keys(words) as Array<keyof typeof words>
      openVms(
        'admin',
        ALL,
        states.map((state) => vm(`tm-${state}`, { state })),
      )
      await vms()
      for (const state of states)
        assert.equal(cells(`tm-${state}`)[3], words[state])
    })

    it('says so when none runs, to an admin and to a manager', async () => {
      openVms('admin', ALL, [])
      await screen.findByRole('heading', { name: 'No VMs are running.' })
      assert.equal(sum().dataset.shown, undefined, 'no sum')
      cleanup()
      openVms('manager', MINE, [])
      await screen.findByRole('heading', { name: 'You have no VMs running.' })
    })

    it('says why the VMs did not load', async () => {
      let error = 'The master is starting'
      let reads = 0
      openVms('admin', ALL, async () => {
        reads++
        return await Promise.resolve(
          new Response(JSON.stringify({ error }), { status: 503 }),
        )
      })
      const title = await screen.findByRole('heading', {
        name: 'The VMs did not load',
      })
      const reason = screen.getByText(error)
      const failed = reads
      await until(() => reads > failed + 1, 'failed the same way, twice')
      assert(reason.isConnected, 'the same reason is not drawn again')
      error = 'The database is locked'
      const next = await screen.findByText(error)
      assert(!reason.isConnected, 'another reason is drawn anew')
      assert(swaps(next), 'to cross-fade while the height eases')
      assert.equal(next.parentElement!.closest('p'), null, 'one paragraph')
      assert(title.isConnected, 'the title stays')
    })

    it('keeps the list when a later read fails, says why, and Retry reads again', async () => {
      let answer: () => Response = () =>
        new Response(JSON.stringify([vm('tm-a')]))
      let reads = 0
      openVms('admin', ALL, async () => {
        reads++
        return await Promise.resolve(answer())
      })
      await vms()
      assert.equal(screen.queryByRole('button', { name: 'Retry' }), null)
      // A role taken away: the reads stop, and the list is no longer current.
      answer = (): Response =>
        new Response(JSON.stringify({ error: 'Not allowed' }), { status: 403 })
      await screen.findByText('The VMs could not be read: Not allowed')
      assert.match(cells('tm-a')[0]!, /^Preview tm-a/)
      const failed = reads
      await idle(vmsPoll.ms * 5)
      assert.equal(reads, failed)
      answer = (): Response => new Response(JSON.stringify([vm('tm-b')]))
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await until(() => cells('tm-b').length > 0, 'the new list')
      await until(
        () => screen.queryByRole('button', { name: 'Retry' }) == null,
        'the failure gone',
      )
    })

    it('shows cards on a narrow screen', async () => {
      const restore = matchMedia((query) => query.includes('max-width'))
      try {
        openVms('admin', ALL, [vm('tm-a'), vm('tm-b')])
        const list = await screen.findByRole('list', { name: 'VMs' })
        assert.equal(list.children.length, 2)
        const card = list.children[0] as HTMLElement
        for (const part of ['Preview tm-a', 'tm-a', 'Ready', '1 h 5 m', '30 m'])
          within(card).getByText(part)
        within(card).getByText('DigitalOcean · sfo3')
        assert(screen.queryByRole('table') == null)
      } finally {
        restore()
      }
    })

    /** A reading of an 8 GB machine: 3.1 GB of memory in use, 61% of its disk. */
    const monitor = (
      fields: Partial<TestMachineMonitor> = {},
    ): TestMachineMonitor => ({
      at: Date.now() - 20_000,
      cpuPercent: 12.4,
      cpuPeakPercent: 48.2,
      load: [0.42, 0.3, 0.2],
      memoryUsedBytes: 3.1 * 2 ** 30,
      memoryTotalBytes: 8 * 2 ** 30,
      diskUsedBytes: 61e9,
      diskTotalBytes: 100e9,
      receivedKbps: 26.2,
      sentKbps: 1700,
      ...fields,
    })
    const minutesAgo = (minutes: number): number =>
      Date.now() - minutes * 60_000 - 5_000
    /** The names of a row's or card's figures. */
    const names = (id: string): Array<string | null> =>
      [...document.querySelectorAll(`[data-vm="${id}"] [role="img"]`)]
        .map((part) => part.getAttribute('aria-label'))
        .filter((name) => name != null)

    it('U12 shows what each VM’s monitor says, how long it has been idle, and a dash for none', async () => {
      const since = minutesAgo(12)
      openVms('admin', ALL, [
        vm('tm-busy', { monitor: monitor() }),
        vm('tm-idle', {
          monitor: monitor({
            cpuPercent: 0.4,
            load: [12.44, 9, 8],
            receivedKbps: 0,
            sentKbps: 0.3,
          }),
          idleSince: since,
          idleEndsAt: since + 30 * 60_000,
        }),
        vm('tm-own', { monitor: monitor(), idleSince: minutesAgo(125) }),
        vm('tm-loaded', { monitor: monitor({ load: [123.4, 9, 8] }) }),
        vm('tm-quiet', { monitor: monitor(), idleSince: minutesAgo(1) }),
        vm('tm-first', {
          monitor: monitor({
            cpuPercent: undefined,
            receivedKbps: undefined,
            sentKbps: undefined,
          }),
        }),
        vm('tm-new'),
        vm('tm-mac', {
          platform: { os: 'macos', version: '26', arch: 'arm64' },
        }),
        vm('tm-failed', {
          monitor: monitor(),
          monitorError: 'The monitor wrote nothing for 5 minutes',
        }),
      ])
      await vms()
      const figures = (id: string): string[] => cells(id).slice(5)
      assert.deepEqual(figures('tm-busy'), [
        '12%0.4 0.3 0.2',
        '39%Disk 61%',
        '↓ 26 kbps↑ 1.7 Mbps',
        '30 m',
      ])
      assert.deepEqual(names('tm-busy'), [
        'CPU 12%, peak 48% in the last 2 minutes',
        'Load average: 0.4 over 1 minute, 0.3 over 5 minutes, 0.2 over 15 minutes',
        'Memory 3.1 of 8 GB',
        'Receives 26 kbps',
        'Sends 1.7 Mbps',
      ])
      assert.deepEqual(figures('tm-idle'), [
        '0.4%12.4 9.0 8.0',
        '39%Disk 61%',
        '↓ 0 kbps↑ 0.3 kbps',
        '30 mIdle 12 m of 30',
      ])
      assert.equal(figures('tm-own')[3], '30 mIdle 2 h 5 m', 'no pool ends it')
      assert.equal(figures('tm-loaded')[0], '12%123.4 9.0 8.0')
      const load = document.querySelector('tr[data-vm="tm-idle"] [title^=Load]')
      assert.equal(
        load?.getAttribute('title'),
        'Load average: 12.4 over 1 minute, 9.0 over 5 minutes, 8.0 over 15 minutes',
      )
      assert.equal(
        load?.getAttribute('aria-label'),
        load?.getAttribute('title'),
      )
      assert(
        ![...document.querySelectorAll('[data-vm]')].some((line) =>
          line.textContent?.includes('Load'),
        ),
        'no cell has the word',
      )
      assert.equal(figures('tm-quiet')[3], '30 m', 'under 2 minutes')
      assert.deepEqual(
        figures('tm-first').slice(0, 3),
        ['—0.4 0.3 0.2', '39%Disk 61%', '—'],
        'the first reading has no averages',
      )
      for (const id of ['tm-new', 'tm-mac', 'tm-failed'])
        assert.deepEqual(figures(id), ['—', '—', '—', '30 m'], id)
      assert.deepEqual(names('tm-new'), [])
      const failed = within(
        document.querySelector<HTMLElement>('tr[data-vm="tm-failed"]')!,
      ).getAllByRole('img', {
        name: 'No reading',
        description: 'The monitor wrote nothing for 5 minutes',
      })
      assert.equal(failed.length, 3)
    })

    it('U12 a new reading changes its own figure alone, and a second line comes and goes with its reading', async () => {
      const app = openVms('admin', ALL, [
        vm('tm-a', { monitor: monitor(), idleSince: minutesAgo(5) }),
      ])
      await vms()
      const part = (text: string): Element | undefined =>
        [...document.querySelectorAll('tr[data-vm="tm-a"] .m-arrive')].findLast(
          (line) => line.textContent === text,
        )
      const memory = part('39%')
      const cpu = part('12%')
      assert(memory != null && cpu != null)
      app.node.set(ALL, [
        vm('tm-a', {
          monitor: monitor({ cpuPercent: 97, cpuPeakPercent: 100 }),
        }),
      ])
      await until(() => part('97%') != null, 'the new CPU')
      assert.notEqual(part('97%'), cpu, 'a new figure is keyed by its text')
      assert.equal(part('39%'), memory, 'an unchanged one stays')
      const averages = (): Element[] => ['0.4', '0.2'].map((v) => part(v)!)
      const [five, others] = [part('0.3'), averages()]
      assert(five != null && others.every((value) => value != null))
      app.node.set(ALL, [
        vm('tm-a', {
          monitor: monitor({
            cpuPercent: 97,
            cpuPeakPercent: 100,
            load: [0.42, 1.3, 0.2],
          }),
        }),
      ])
      await until(() => part('1.3') != null, 'the new 5-minute load')
      assert.equal(part('0.3'), undefined, 'the old one gone')
      assert(
        averages().every((value, at) => value === others[at]),
        'the other two stay',
      )
      app.node.set(ALL, [
        vm('tm-a', { monitor: monitor({ load: [12.4, 1.3, 0.2] }) }),
      ])
      await until(() => part('12.4') != null, 'a load one digit longer')
      assert.notEqual(part('0.2'), others[1], 'the line is swapped whole')
      await until(() => cells('tm-a')[8] === '30 m', 'the idle line gone')
      app.node.set(ALL, [vm('tm-a', { monitorError: 'Timed out' })])
      await until(() => cells('tm-a')[5] === '—', 'no figures')
      assert.deepEqual(cells('tm-a').slice(6), ['—', '—', '30 m'])
      app.node.set(ALL, [vm('tm-a', { monitor: monitor() })])
      await until(() => cells('tm-a')[5] === '12%0.4 0.3 0.2', 'figures again')
    })

    it('U12 has no figures while a snapshot or a restore holds the VM', async () => {
      const app = openVms('admin', ALL, [vm('tm-a', { monitor: monitor() })])
      await vms()
      assert.equal(cells('tm-a')[5], '12%0.4 0.3 0.2')
      const state = async (
        to: TestMachine['state'],
        cpu: string,
      ): Promise<void> => {
        app.node.set(ALL, [vm('tm-a', { state: to, monitor: monitor() })])
        await until(() => cells('tm-a')[5] === cpu, to)
      }
      for (const held of ['snapshotting', 'restoring', 'destroying'] as const) {
        await state(held, '—')
        assert.deepEqual(cells('tm-a').slice(6, 8), ['—', '—'], held)
        await state('init-failed', '12%0.4 0.3 0.2')
      }
    })

    it('U12 has a dash for its time left while it is being removed, which fades in alone', async () => {
      const app = openVms('admin', ALL, [vm('tm-a')])
      await vms()
      const line = (text: string): Element | undefined =>
        [...document.querySelectorAll('tr[data-vm="tm-a"] .m-arrive')].findLast(
          (part) => part.textContent === text,
        )
      const age = cells('tm-a')[4]!
      const [time, running] = [line('30 m'), line(age)]
      assert(time != null && running != null)
      // The master answers the end of its TTL again.
      const going = vm('tm-a', {
        state: 'destroying',
        expiresAt: Date.now() + 16 * 60 * 60_000,
      })
      app.node.set(ALL, [going])
      await until(() => cells('tm-a')[3] === 'Removing', 'Removing')
      assert.equal(cells('tm-a')[8], '—')
      assert.equal(line('30 m'), undefined)
      assert.equal(line(age), running, 'its other text stays')
      assert.equal(shownAt(going, Date.now()).endsIn, undefined)
    })

    it('U12 other idle minutes of its pool fade in, and the time it has been idle stays', async () => {
      const since = minutesAgo(12)
      const idle = (minutes: number): TestMachine =>
        vm('tm-a', {
          monitor: monitor(),
          idleSince: since,
          idleEndsAt: since + minutes * 60_000,
        })
      const app = openVms('admin', ALL, [idle(30)])
      await vms()
      const part = (text: string): Element | undefined =>
        [...document.querySelectorAll('tr[data-vm="tm-a"] .m-arrive')].find(
          (line) => line.textContent === text,
        )
      const [time, of] = [part('12 m'), part('of 30')]
      assert(time != null && of != null)
      app.node.set(ALL, [idle(120)])
      await until(() => part('of 120') != null, 'the new minutes')
      assert.notEqual(part('of 120'), of)
      assert.equal(part('12 m'), time)
    })

    it('U12 what a row is given is text that is the same until what it shows changes', () => {
      const now = Date.now()
      const machine = vm('tm-a', {
        createdAt: now - 60 * 60_000,
        expiresAt: now + 60 * 60_000,
        monitor: monitor(),
        idleSince: now - 12.2 * 60_000,
        idleEndsAt: now + 17.8 * 60_000,
      })
      const shown = shownAt(machine, now)
      assert(Object.values(shown).every((value) => typeof value === 'string'))
      assert.deepEqual(
        shownAt(
          { ...machine, monitor: monitor({ at: now, cpuPercent: 12.1 }) },
          now,
        ),
        shown,
      )
      const none = { ...machine, monitor: monitor({ memoryTotalBytes: 0 }) }
      assert.equal(shownAt(none, now).memory, '0%')
    })

    it('U12 shows the same figures on a card, each under its own label', async () => {
      const restore = matchMedia((query) => query.includes('max-width'))
      try {
        const since = minutesAgo(12)
        openVms('admin', ALL, [
          vm('tm-a', {
            monitor: monitor(),
            idleSince: since,
            idleEndsAt: since + 30 * 60_000,
          }),
          vm('tm-b', { monitorError: 'Timed out' }),
        ])
        await screen.findByRole('list', { name: 'VMs' })
        const facts = (id: string): string[] =>
          [...document.querySelectorAll(`li[data-vm="${id}"] dt`)].map(
            (term) =>
              `${term.textContent}: ${term.nextElementSibling?.textContent}`,
          )
        assert.deepEqual(facts('tm-a').slice(4), [
          'CPU: 12%0.4 0.3 0.2',
          'Memory: 39%',
          'Disk: 61%',
          'Network: ↓ 26 kbps↑ 1.7 Mbps',
          'Ends in: 30 mIdle 12 m of 30',
        ])
        assert.deepEqual(facts('tm-b').slice(4), [
          'CPU: —',
          'Memory: —',
          'Disk: —',
          'Network: —',
          'Ends in: 30 m',
        ])
      } finally {
        restore()
      }
    })

    it('follows a VM on its own: it arrives in its place, changes state in the same row, leaves, and the last one gives way to the empty state', async () => {
      const app = openVms('admin', ALL, [vm('tm-a')])
      await vms()
      const kept = document.querySelector('tr[data-vm="tm-a"]')
      app.node.set(ALL, [vm('tm-b', { state: 'creating' }), vm('tm-a')])
      await until(
        () =>
          document
            .querySelector('tr[data-vm="tm-b"]')
            ?.hasAttribute('data-open') === true,
        'the new row open',
      )
      assert.deepEqual(
        [...document.querySelectorAll('tr[data-vm]')].map(
          (line) => (line as HTMLElement).dataset.vm,
        ),
        ['tm-b', 'tm-a'],
      )
      assert(document.querySelector('tr[data-vm="tm-a"]') === kept)
      assert.equal(sum().textContent, '2 running · $0.14 an hour')
      const line = document.querySelector('tr[data-vm="tm-b"]')
      app.node.set(ALL, [vm('tm-b', { state: 'destroying' }), vm('tm-a')])
      await until(() => cells('tm-b')[3] === 'Removing', 'Removing')
      assert(document.querySelector('tr[data-vm="tm-b"]') === line)
      app.node.set(ALL, [vm('tm-a')])
      await until(
        () => document.querySelector('tr[data-vm="tm-b"]') == null,
        'the row gone',
      )
      app.node.set(ALL, [])
      await screen.findByRole('heading', { name: 'No VMs are running.' })
    })
  })

  describe('Devices tab', () => {
    it('a row re-renders only when its device, lease, actions, or the names and times it shows change', () => {
      const device = { id: 'browser-gpu-1@studio', platform: 'web' }
      const acts = {
        lease: true,
        manage: false,
        commands: false,
        onLease: (): void => undefined,
        onRelease: (): void => undefined,
        onEnd: (): void => undefined,
        onView: (): void => undefined,
        onPrepare: (): void => undefined,
        onRestart: (): void => undefined,
      }
      const names = {}
      const at = new Date('2026-12-01T09:00:10Z')
      const onClosed = (): void => undefined
      const props = {
        row: { device, own: false },
        names,
        now: at,
        acts,
        present: true,
        onClosed,
      }
      // A refresh parses a new but equal device, a few seconds on.
      const same = {
        ...props,
        row: { device: { ...device }, own: false },
        now: new Date('2026-12-01T09:00:50Z'),
      }
      assert.equal(sameRow(props, same), true)
      // A free row shows no holder and no time: a holder joining the
      // names, or a new minute, leaves it alone.
      assert.equal(
        sameRow(props, { ...props, names: { 'account:1': 'Ada' } }),
        true,
      )
      assert.equal(
        sameRow(props, { ...props, now: new Date('2026-12-01T09:01:00Z') }),
        true,
      )
      for (const changed of [
        {
          ...props,
          row: {
            device: {
              ...device,
              lease: { holder: 'account:1', expiresAt: '2026-12-01T10:00:00Z' },
            },
            own: false,
          },
        },
        { ...props, row: { device, own: true } },
        { ...props, acts: { ...acts } },
        // It leaves, or its list forgets it another way.
        { ...props, present: false },
        { ...props, onClosed: (): void => undefined },
      ])
        assert.equal(sameRow(props, changed), false)

      // A leased row: its holder's name, and its time left as shown. The
      // lease ends at 12:00:30, off the minute: "2 m left" at 11:59:05
      // and 11:59:20, "1 m left" at 11:59:45, though the clock minute is
      // the same.
      const leased = {
        ...props,
        row: {
          device: {
            ...device,
            lease: { holder: 'account:1', expiresAt: '2026-12-01T12:00:30Z' },
          },
          own: false,
        },
        now: new Date('2026-12-01T11:59:05Z'),
      }
      assert.equal(
        sameRow(leased, { ...leased, now: new Date('2026-12-01T11:59:20Z') }),
        true,
      )
      assert.equal(
        sameRow(leased, { ...leased, now: new Date('2026-12-01T11:59:45Z') }),
        false,
      )
      assert.equal(
        sameRow(leased, { ...leased, names: { 'account:1': 'Ada' } }),
        false,
      )
      assert.equal(
        sameRow(
          { ...leased, names: { 'account:1': 'Ada' } },
          { ...leased, names: { 'account:1': 'Ada', 'key:2': 'CI' } },
        ),
        true,
      )
      // A reservation's holder and start day count too.
      const reserved = {
        ...props,
        row: {
          device: {
            ...device,
            reservations: [
              {
                holder: 'key:2',
                startsAt: '2026-12-02T09:00:00Z',
                expiresAt: '2026-12-02T10:00:00Z',
              },
            ],
          },
          own: false,
        },
      }
      assert.equal(
        sameRow(reserved, { ...reserved, names: { 'key:2': 'CI' } }),
        false,
      )
      assert.equal(
        sameRow(reserved, {
          ...reserved,
          now: new Date('2026-12-02T08:00:00Z'),
        }),
        false,
      )
      // A prepared phone's address age, as its chip shows it.
      const prepared = {
        ...props,
        row: {
          device: {
            ...device,
            prep: { state: 'ready' },
            address: {
              ipv4: '192.0.2.10',
              source: 'adb',
              readAt: '2026-12-01T09:00:00Z',
            },
          },
          own: false,
        },
      }
      assert.equal(
        sameRow(prepared, {
          ...prepared,
          now: new Date('2026-12-01T09:00:40Z'),
        }),
        true,
      )
      assert.equal(
        sameRow(prepared, {
          ...prepared,
          now: new Date('2026-12-01T09:02:00Z'),
        }),
        false,
      )
      // How long ago a phone that is not ready was restarted, and a ready
      // phone's restart, which its row does not show.
      const restarted = (state: string): Parameters<typeof sameRow>[0] => ({
        ...props,
        row: {
          device: {
            ...prepared.row.device,
            prep: {
              state,
              recovery: {
                restart: {
                  count: 1,
                  lastAt: '2026-12-01T08:50:00Z',
                  by: 'mason' as const,
                  outcome: 'failed' as const,
                },
              },
            },
          },
          own: false,
        },
      })
      for (const [state, second, same] of [
        ['failed', 50, true],
        ['failed', 70, false],
        ['ready', 20, true],
      ] as const)
        assert.equal(
          sameRow(
            { ...restarted(state) },
            {
              ...restarted(state),
              now: new Date(Date.parse('2026-12-01T09:00:00Z') + second * 1000),
            },
          ),
          same,
          `${state} ${second}`,
        )
    })

    it('U45 shows a browser’s feature chips in one row after its model, and none on a phone', async () => {
      const listed = devices() as { ok: boolean; devices: unknown[] }
      open('tester', 'master', {
        [`${API}/devices`]: {
          ...listed,
          devices: [
            ...listed.devices,
            {
              id: 'browser-video-1@w1',
              hub: 'w1',
              localId: 'browser-video-1',
              platform: 'web',
              kind: 'browser',
              name: 'browser-video-1',
              model: 'Chrome 131',
              ready: true,
              available: true,
              features: ['gpu', 'videoDecode'],
            },
          ],
        },
      })
      await table()
      const text = row('browser-video-1@w1').querySelector(
        '.m-testdevices__text',
      )!
      const chips = text.querySelectorAll(':scope > span.m-row > .m-chip')
      assert.deepEqual(
        [...chips].map((chip) => chip.textContent),
        ['GPU', 'Video decode'],
      )
      assert.equal(text.querySelectorAll(':scope > span.m-row').length, 1)
      const model = [...text.children].findIndex(
        (child) => child.textContent === 'Chrome 131',
      )
      assert.equal(text.children[model + 1]?.matches('span.m-row'), true)
      assert.equal(row('a-1@w1').querySelector('.m-chip'), null)
    })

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

    it('U23 lists a stale hub’s devices as ordinary rows: a free one with Lease, a leased one with its holder and time left, your own with no View or Release', async () => {
      const stale = (id: string, name: string, rest: object): object => ({
        id: `${id}@w1`,
        hub: 'w1',
        localId: id,
        platform: 'ios',
        kind: 'device',
        name,
        ready: true,
        available: false,
        stale: true,
        ...rest,
      })
      open('developer', 'master', {
        [`${API}/devices`]: {
          ok: true,
          devices: [
            stale('s-1', 'Free phone', { available: true }),
            stale('s-2', 'Taken phone', {
              lease: { holder: 'account:7', expiresAt: inAnHour() },
            }),
            stale('s-3', 'My phone', {
              lease: { holder: 'account:1', expiresAt: inAnHour() },
            }),
          ],
          stale: [
            {
              hub: 'w1',
              error: 'no answer within 3s',
              listedAt: new Date().toISOString(),
            },
          ],
        },
        // The lease listing takes fresh answers only.
        [`${API}/leases`]: {
          ok: true,
          leases: [],
          unreachable: [{ hub: 'w1', error: 'no answer within 3s' }],
        },
      })
      await table()
      await until(
        () => row('s-2@w1').textContent!.includes('Devon Developer'),
        'the holder’s name',
      )
      const buttons = (id: string): string[] =>
        [...row(id).querySelectorAll('button')].map(
          (button) => button.getAttribute('aria-label') ?? button.textContent!,
        )
      assert.match(row('s-1@w1').textContent!, /Free/)
      assert.deepEqual(buttons('s-1@w1'), ['Lease Free phone'])
      assert.match(row('s-2@w1').textContent!, /(59 m|1 h) left/)
      assert.deepEqual(buttons('s-2@w1'), [])
      assert.match(row('s-3@w1').textContent!, /(59 m|1 h) left/)
      assert.deepEqual(buttons('s-3@w1'), [])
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

    it('reads the workers once per unlisted node, whatever its event rate, and never for a step', async () => {
      const event = (type: string, device: string): string =>
        `event: ${type}\ndata: ${JSON.stringify({ type, device })}\n\n`
      const burst = [
        ...Array.from({ length: 10 }, () => event('step', 'c-1@w9')),
        ...Array.from({ length: 5 }, () => event('lease.granted', 'm-1@mini')),
      ]
      const harness = open('tester', 'master', {
        [`${API}/events`]: paced([
          [150, burst],
          [500, burst],
          [900, [event('device.shared', 'c-1@w9')]],
        ]),
      })
      await table()
      const reads = (): number =>
        harness.node.requests.filter((r) => r === 'GET /api/v2/device-workers')
          .length
      await until(() => reads() >= 2, 'a read for the unlisted master node')
      await new Promise((resolve) => setTimeout(resolve, 650))
      assert.equal(reads(), 2, 'no more reads for the same node or for steps')
      await until(() => reads() >= 3, 'a read for a new node')
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(reads(), 3)
    })

    it('asks about an unlisted node again after 30 s, once per burst', async () => {
      const event = (type: string, device: string): string =>
        `event: ${type}\ndata: ${JSON.stringify({ type, device })}\n\n`
      const burst = Array.from({ length: 10 }, () =>
        event('lease.granted', 'c-1@w9'),
      )
      const harness = open('tester', 'master', {
        [`${API}/events`]: paced([
          [150, burst],
          [500, burst],
          [1000, burst],
        ]),
      })
      const realNow = Date.now
      try {
        await table()
        const reads = (): number =>
          harness.node.requests.filter(
            (r) => r === 'GET /api/v2/device-workers',
          ).length
        await until(() => reads() >= 2, 'a read for the unlisted node')
        await new Promise((resolve) => setTimeout(resolve, 600))
        assert.equal(reads(), 2, 'no read again within 30 s')
        Date.now = (): number => realNow() + 31_000
        await until(() => reads() >= 3, 'a read again after 30 s')
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(reads(), 3, 'one read for the whole burst')
      } finally {
        Date.now = realNow
      }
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

    it('releases your own lease, and ends another’s after a confirmation naming the holder', async () => {
      const deleted: string[] = []
      const harness = open('manager', 'master', {
        [`DELETE ${API}/leases/L-m1`]: (url: string) => {
          deleted.push(url)
          return new Response('{"ok":true,"lease":{"id":"L-m1"}}')
        },
        [`DELETE ${API}/leases/L-b1`]: (url: string) => {
          deleted.push(url)
          return new Response('{"ok":true,"lease":{"id":"L-b1"}}')
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', { name: 'Release m-1' }),
      )
      await until(() => deleted.length === 1, 'the release')
      await screen.findByText('Released m-1')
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
      await screen.findByText('Ended the lease on iPhone 13 Pro')
      assert.equal(screen.queryByRole('alertdialog') == null, true)
      assert.equal(document.querySelector('.m-toast--danger') == null, true)
      assert.deepEqual(deleted, [`${API}/leases/L-m1`, `${API}/leases/L-b1`])
      assert(harness.node.requests.length > 0)
    })
  })

  describe('preparation', () => {
    const minutesAgo = (minutes: number): string =>
      new Date(Date.now() - minutes * 60_000).toISOString()
    /** Five shared phones, one per preparation chip, and a mock with none. */
    const prepared = (): unknown => ({
      ok: true,
      devices: [
        {
          id: 'ip@k',
          hub: 'k',
          localId: 'ip',
          platform: 'ios',
          kind: 'device',
          name: 'iPhone 13 Pro',
          ready: false,
          state: 'connected',
          prep: { state: 'preparing', step: 'webdriveragent' },
        },
        {
          id: 'ip2@k',
          hub: 'k',
          localId: 'ip2',
          platform: 'ios',
          kind: 'device',
          name: 'iPhone 15',
          ready: false,
          state: 'connected',
          available: false,
          prep: { state: 'preparing', step: 'address' },
        },
        {
          id: 'mf@k',
          hub: 'k',
          localId: 'mf',
          platform: 'mock',
          name: 'mock-failed',
          ready: false,
          state: 'device',
          available: true,
          prep: {
            state: 'failed',
            step: 'webdriveragent',
            reason: 'developer profile not trusted',
          },
        },
        {
          id: 'px@k',
          hub: 'k',
          localId: 'px',
          platform: 'android',
          kind: 'device',
          name: 'Pixel 8 Black',
          ready: true,
          available: true,
          prep: {
            state: 'ready',
            reason: 'no Wi-Fi IPv4 address; join the test network',
          },
        },
        {
          id: 'gs@k',
          hub: 'k',
          localId: 'gs',
          platform: 'android',
          kind: 'device',
          name: 'Galaxy S23',
          ready: true,
          available: true,
          prep: { state: 'ready' },
          address: {
            ipv4: '10.10.5.23',
            source: 'adb',
            readAt: minutesAgo(4),
          },
        },
        {
          id: 'm-9@k',
          hub: 'k',
          localId: 'm-9',
          platform: 'mock',
          name: 'm-9',
          ready: true,
          available: true,
        },
      ],
    })

    it('shows each phone’s chip: preparing with its step, not ready, no address, or its address with its age', async () => {
      open('manager', 'master', {
        [`${API}/devices`]: prepared(),
        [`${API}/leases`]: { ok: true, leases: [] },
      })
      await table()
      await until(() => row('gs@k').textContent!.includes('10.10.5.23'))
      assert.match(row('ip@k').textContent!, /Preparing — WebDriverAgent/)
      assert.match(row('ip@k').textContent!, /Preparing(?! —)/)
      assert.match(row('ip2@k').textContent!, /Preparing — address/)
      assert.match(
        row('mf@k').textContent!,
        /Not ready: developer profile not trusted/,
      )
      assert.match(
        row('px@k').textContent!,
        /No address: no Wi-Fi IPv4 address; join the test network/,
      )
      assert.match(row('gs@k').textContent!, /10\.10\.5\.23 · read 4 m ago/)
      assert.equal(row('m-9@k').querySelector('.m-testdevices__prep'), null)
      const has = (name: string): boolean =>
        screen.queryByRole('button', { name }) != null
      // Retry on the not-ready and the no-address chips only.
      assert.equal(has('Retry preparing mock-failed'), true)
      assert.equal(has('Retry preparing Pixel 8 Black'), true)
      assert.equal(has('Retry preparing iPhone 13 Pro'), false)
      assert.equal(has('Retry preparing Galaxy S23'), false)
      // None of them is leasable here, whatever the listing says of them:
      // the phone without an address waits for it too.
      assert.equal(has('Lease Galaxy S23'), true)
      assert.equal(has('Lease Pixel 8 Black'), false)
      assert.match(row('px@k').textContent!, /Unavailable/)
      assert.equal(has('Lease iPhone 13 Pro'), false)
      assert.equal(has('Lease mock-failed'), false)
    })

    it('Retry posts to the device’s prepare route, and shows the engine’s refusal', async () => {
      const posted: string[] = []
      open('manager', 'master', {
        [`${API}/devices`]: prepared(),
        [`${API}/leases`]: { ok: true, leases: [] },
        [`POST ${API}/devices/px%40k/prepare`]: (url: string) => {
          posted.push(url)
          return new Response(
            JSON.stringify({
              ok: true,
              device: {
                id: 'px@k',
                prep: { state: 'preparing', step: 'address' },
              },
            }),
          )
        },
        [`POST ${API}/devices/mf%40k/prepare`]: (url: string) => {
          posted.push(url)
          return new Response(
            JSON.stringify({
              ok: false,
              error: { code: 'USAGE', message: 'device mf is not prepared' },
            }),
            { status: 400 },
          )
        },
      })
      await table()
      fireEvent.click(
        await screen.findByRole('button', {
          name: 'Retry preparing Pixel 8 Black',
        }),
      )
      await screen.findByText('Preparing Pixel 8 Black')
      fireEvent.click(
        screen.getByRole('button', { name: 'Retry preparing mock-failed' }),
      )
      await screen.findByText('device mf is not prepared')
      assert.deepEqual(posted, [
        `${API}/devices/px%40k/prepare`,
        `${API}/devices/mf%40k/prepare`,
      ])
    })

    it('offers Retry only to a manager, on cards too', async () => {
      open('developer', 'master', {
        [`${API}/devices`]: prepared(),
        [`${API}/leases`]: { ok: true, leases: [] },
      })
      await table()
      await until(() => row('mf@k').textContent!.includes('Not ready'))
      assert.equal(
        screen.queryByRole('button', { name: /^Retry preparing/ }) == null,
        true,
      )
      cleanup()
      const restore = matchMedia((query) => query.includes('max-width'))
      try {
        open('manager', 'master', {
          [`${API}/devices`]: prepared(),
          [`${API}/leases`]: { ok: true, leases: [] },
        })
        await screen.findByRole('list', { name: 'Shared devices' })
        await until(() => row('px@k').textContent!.includes('No address'))
        assert.equal(
          screen.queryByRole('button', {
            name: 'Retry preparing Pixel 8 Black',
          }) != null,
          true,
        )
      } finally {
        restore()
      }
    })

    it('lists an Apple TV whose attach failed on its destination as not ready, with Retry for a manager and no Lease', async () => {
      const reason =
        'Timed out waiting for all destinations matching the provided destination specifier to become available (injected test fault)'
      const posted: string[] = []
      open('manager', 'master', {
        [`${API}/devices`]: {
          ok: true,
          devices: [
            {
              id: 'tv@k',
              hub: 'k',
              localId: 'tv',
              platform: 'ios',
              kind: 'tv',
              name: 'Lab TV',
              ready: true,
              available: false,
              prep: {
                state: 'failed',
                step: 'webdriveragent',
                reason,
                since: minutesAgo(1),
              },
            },
          ],
        },
        [`${API}/leases`]: { ok: true, leases: [] },
        [`POST ${API}/devices/tv%40k/prepare`]: (url: string) => {
          posted.push(url)
          return new Response(
            JSON.stringify({ ok: true, device: { id: 'tv@k' } }),
          )
        },
      })
      await table()
      await until(() => row('tv@k').textContent!.includes('Not ready'))
      assert.equal(
        row('tv@k').textContent!.includes(`Not ready: ${reason}`),
        true,
      )
      assert.equal(
        within(row('tv@k')).queryByText('Not ready', { exact: true }) != null,
        true,
      )
      assert.equal(screen.queryByRole('button', { name: 'Lease Lab TV' }), null)
      fireEvent.click(
        screen.getByRole('button', { name: 'Retry preparing Lab TV' }),
      )
      // The answer has no prep: nothing prepares, its mark was cleared.
      await screen.findByText(
        'Lab TV is available again; its next attach decides',
      )
      assert.equal(screen.queryByText('Preparing Lab TV'), null)
      assert.deepEqual(posted, [`${API}/devices/tv%40k/prepare`])
    })

    it('reads the devices again on its own while a phone prepares, and shows each step as it comes', async () => {
      const saved = { ...prepTiming }
      prepTiming.preparingMs = 40
      prepTiming.preparedMs = 60_000
      const steps = [
        { state: 'preparing', step: 'webdriveragent' },
        { state: 'preparing', step: 'address' },
        { state: 'ready' },
      ]
      let reads = 0
      try {
        open('manager', 'master', {
          [`${API}/devices`]: () => {
            const prep = steps[Math.min(reads, steps.length - 1)]!
            reads++
            return new Response(
              JSON.stringify({
                ok: true,
                devices: [
                  {
                    id: 'ip@k',
                    hub: 'k',
                    platform: 'ios',
                    kind: 'device',
                    name: 'iPhone 13 Pro',
                    ready: true,
                    available: prep.state === 'ready',
                    prep,
                    ...(prep.state === 'ready'
                      ? {
                          address: {
                            ipv4: '10.10.6.23',
                            source: 'wda',
                            readAt: new Date().toISOString(),
                          },
                        }
                      : {}),
                  },
                ],
              }),
            )
          },
          [`${API}/leases`]: { ok: true, leases: [] },
        })
        await table()
        await until(() =>
          row('ip@k').textContent!.includes('10.10.6.23 · read just now'),
        )
        const settled = reads
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(reads, settled, 'no quick poll once it is ready')
      } finally {
        Object.assign(prepTiming, saved)
      }
    })

    it('lets each read land before it waits for the next, however slow the listing', async () => {
      const saved = { ...prepTiming }
      prepTiming.preparingMs = 40
      prepTiming.preparedMs = 60_000
      let reads = 0
      try {
        open('manager', 'master', {
          [`${API}/devices`]: async () => {
            const first = reads++ === 0
            // A hub that does not answer holds the listing up for longer
            // than the tab waits between two reads.
            if (!first) await new Promise((resolve) => setTimeout(resolve, 150))
            return new Response(
              JSON.stringify({
                ok: true,
                devices: [
                  {
                    id: 'ip@k',
                    hub: 'k',
                    platform: 'ios',
                    kind: 'device',
                    name: 'iPhone 13 Pro',
                    prep: { state: 'preparing', step: 'webdriveragent' },
                  },
                  ...(first
                    ? []
                    : [
                        {
                          id: 'px@n',
                          hub: 'n',
                          platform: 'android',
                          kind: 'device',
                          name: 'Pixel 8',
                        },
                      ]),
                ],
              }),
            )
          },
          [`${API}/leases`]: { ok: true, leases: [] },
        })
        await table()
        await until(() => row('ip@k').textContent!.includes('Preparing'))
        await until(() => screen.queryByText('Pixel 8') != null)
        const seen = reads
        await until(() => reads > seen)
      } finally {
        Object.assign(prepTiming, saved)
      }
    })

    it('reads the devices again when a read never answers', async () => {
      const saved = { ...prepTiming }
      const was = { ...settling }
      prepTiming.preparingMs = 20
      settling.stalledMs = 100
      let reads = 0
      try {
        open('manager', 'master', {
          [`${API}/devices`]: async () => {
            reads++
            // The second and third reads hang, as on a connection gone dead.
            if (reads === 2 || reads === 3) return await new Promise(() => {})
            return new Response(
              JSON.stringify({
                ok: true,
                devices: [
                  {
                    id: 'ip@k',
                    hub: 'k',
                    platform: 'ios',
                    kind: 'device',
                    name: 'iPhone 13 Pro',
                    prep: { state: reads === 1 ? 'preparing' : 'ready' },
                  },
                ],
              }),
            )
          },
          [`${API}/leases`]: { ok: true, leases: [] },
        })
        await table()
        await until(() => row('ip@k').textContent!.includes('Preparing'))
        await until(
          () => !row('ip@k').textContent!.includes('Preparing'),
          'the answer after two reads that hang',
        )
      } finally {
        Object.assign(prepTiming, saved)
        Object.assign(settling, was)
      }
    })

    it('polls quickly while a phone prepares, slowly while any is prepared, and not at all otherwise', () => {
      assert.equal(prepPollMs([]), undefined)
      assert.equal(prepPollMs([{ id: 'a', platform: 'mock' }]), undefined)
      assert.equal(
        prepPollMs([{ id: 'a', platform: 'ios', prep: { state: 'failed' } }]),
        prepTiming.preparedMs,
      )
      assert.equal(
        prepPollMs([
          { id: 'a', platform: 'ios', prep: { state: 'failed' } },
          { id: 'b', platform: 'ios', prep: { state: 'preparing' } },
        ]),
        prepTiming.preparingMs,
      )
    })

    it('words the chip for each state, and an age', () => {
      const now = new Date('2030-01-01T01:00:00Z')
      assert.equal(prepChip({}, now), undefined)
      assert.equal(
        prepChip({ prep: { state: 'preparing' } }, now)?.label,
        'Preparing — starting',
      )
      assert.equal(
        prepChip({ prep: { state: 'preparing', step: 'other' } }, now)?.label,
        'Preparing — other',
      )
      assert.equal(
        prepChip({ prep: { state: 'failed' } }, now)?.label,
        'Not ready: preparation failed',
      )
      assert.equal(
        prepChip({ prep: { state: 'ready' } }, now)?.label,
        'No address: not read yet',
      )
      assert.equal(
        prepChip(
          {
            prep: { state: 'ready' },
            address: { ipv4: '10.0.0.2', source: 'wda', readAt: 'junk' },
          },
          now,
        )?.label,
        '10.0.0.2',
      )
      assert.equal(age('2030-01-01T00:59:30Z', now), 'just now')
      assert.equal(age('2030-01-01T00:55:00Z', now), '5 m ago')
      assert.equal(age('2029-12-31T23:55:00Z', now), '1 h 5 m ago')
    })
  })

  describe('restart', () => {
    const NOW = new Date('2030-01-01T12:00:00Z')
    const phone = (fields: Record<string, unknown> = {}): EngineDevice =>
      ({
        id: 'px@k',
        hub: 'k',
        localId: 'px',
        platform: 'android',
        kind: 'device',
        name: 'Pixel 8',
        ready: true,
        available: true,
        passcode: 'none',
        prep: { state: 'ready' },
        address: { ipv4: '192.0.2.10', source: 'adb', readAt: 'junk' },
        ...fields,
      }) as EngineDevice
    const lease = (holder: string): Record<string, unknown> => ({
      lease: { holder, expiresAt: inAnHour() },
      available: false,
    })
    /** The page over these devices; each one's lease is in the leases list. */
    const show = (
      role: Role,
      list: EngineDevice[],
      extra: Record<string, Reply> = {},
    ): Harness =>
      open(role, 'master', {
        [`${API}/devices`]: () =>
          new Response(JSON.stringify({ ok: true, devices: list })),
        [`${API}/leases`]: () =>
          new Response(
            JSON.stringify({
              ok: true,
              leases: list.flatMap((device) =>
                device.lease == null
                  ? []
                  : [
                      {
                        id: `L-${device.id}`,
                        device: device.id,
                        state: 'active',
                        ...device.lease,
                      },
                    ],
              ),
            }),
          ),
        ...extra,
      })
    const actionsOf = (id: string): string[] =>
      [...row(id).querySelectorAll('[data-action]')].map(
        (button) => button.getAttribute('data-action')!,
      )
    const restartButton = async (): Promise<HTMLElement> =>
      await screen.findByRole('button', { name: 'Restart Pixel 8' })
    const RESTARTING = { state: 'preparing', step: 'restart' }

    it('U13 offers Restart to the lease’s holder, and to a manager while nobody holds the phone', async () => {
      for (const [role, fields, offered] of [
        ['manager', {}, ['lease', 'restart', 'commands']],
        [
          'manager',
          lease('account:1'),
          ['view', 'release', 'restart', 'commands'],
        ],
        ['manager', lease('account:7'), ['end', 'commands']],
        ['developer', {}, ['lease']],
        ['developer', lease('account:1'), ['view', 'release', 'restart']],
        ['developer', lease('account:7'), []],
        ['tester', {}, []],
        // A phone that is not ready is the main use.
        [
          'manager',
          { ready: false, available: false, prep: { state: 'failed' } },
          ['restart', 'commands'],
        ],
        [
          'manager',
          {
            ready: false,
            available: false,
            prep: undefined,
            fault: 'unreachable',
          },
          ['restart', 'commands'],
        ],
        ['manager', { platform: 'ios' }, ['lease', 'restart', 'commands']],
        // Not while it restarts, for its holder neither.
        [
          'manager',
          { ready: false, state: 'restarting', prep: RESTARTING },
          ['commands'],
        ],
        [
          'manager',
          {
            ...lease('account:1'),
            ready: false,
            state: 'restarting',
            prep: RESTARTING,
          },
          ['view', 'release', 'commands'],
        ],
        // Every other kind.
        [
          'manager',
          { platform: 'ios', kind: 'simulator' },
          ['lease', 'commands'],
        ],
        ['manager', { kind: 'emulator' }, ['lease', 'commands']],
        ['manager', { platform: 'tvos', kind: 'tv' }, ['lease', 'commands']],
        [
          'manager',
          { platform: 'web', kind: 'browser' },
          ['lease', 'commands'],
        ],
        [
          'manager',
          { platform: 'macos', kind: 'device' },
          ['lease', 'commands'],
        ],
        [
          'manager',
          { platform: 'mock', kind: undefined },
          ['lease', 'commands'],
        ],
        ['manager', { provider: 'devicefarm' }, ['lease', 'commands']],
      ] as Array<[Role, Record<string, unknown>, string[]]>) {
        show(role, [phone(fields)])
        await table()
        await until(
          () =>
            row('px@k') != null && actionsOf('px@k').join() === offered.join(),
          `${role} ${JSON.stringify(fields)}: ${offered.join()}`,
        )
        cleanup()
      }
      // On a card, as the run page's Restart.
      const restore = matchMedia((query) => query.includes('max-width'))
      try {
        show('manager', [phone()])
        const button = await restartButton()
        assert(button.classList.contains('m-btn--secondary'))
        assert(button.classList.contains('m-btn--sm'))
        assert.equal(
          button.querySelector('.m-icon')?.textContent,
          glyph('replay'),
        )
      } finally {
        restore()
      }
    })

    it('U13 asks first in the words of the phone’s passcode, sends allowPasscode, and closes when it restarts', async () => {
      for (const [passcode, holder, message, allowPasscode] of [
        [
          'none',
          false,
          'Pixel 8 restarts and is back in a few minutes.',
          false,
        ],
        [
          'set',
          false,
          'Pixel 8 has a passcode. After the restart somebody must enter it on the phone.',
          true,
        ],
        [
          'unknown',
          false,
          'Pixel 8 may have a passcode. After the restart somebody may have to enter it on the phone.',
          true,
        ],
        [
          undefined,
          true,
          'Pixel 8 may have a passcode. After the restart somebody may have to enter it on the phone. Your lease stays; open sessions close.',
          true,
        ],
        [
          'none',
          true,
          'Pixel 8 restarts and is back in a few minutes. Your lease stays; open sessions close.',
          false,
        ],
      ] as const) {
        const answer = held(200, { ok: true, device: phone() })
        const headers: Array<string | null> = []
        show(
          'manager',
          [phone({ passcode, ...(holder ? lease('account:1') : {}) })],
          {
            [`POST ${API}/devices/px%40k/restart`]: async (
              url: string,
              init: RequestInit,
            ) => {
              headers.push(new Headers(init.headers).get('X-Maestro-Lease'))
              return await answer.reply(url, init)
            },
          },
        )
        fireEvent.click(await restartButton())
        const alert = await screen.findByRole('alertdialog', {
          name: 'Restart Pixel 8?',
        })
        assert.equal(alert.querySelector('p')?.textContent, message)
        const confirm = within(alert).getByRole('button', { name: 'Restart' })
        assert.equal(
          confirm.classList.contains('m-btn--danger-filled'),
          passcode !== 'none',
        )
        fireEvent.click(confirm)
        await until(() => confirm.getAttribute('aria-busy') === 'true', 'busy')
        assert.deepEqual(answer.bodies, [{ allowPasscode }])
        assert.deepEqual(headers, [holder ? 'L-px@k' : null])
        answer.release()
        await screen.findByText('Restarting Pixel 8')
        await until(
          () => screen.queryByRole('alertdialog') == null,
          'the confirmation closed',
        )
        cleanup()
      }
    })

    it('U13 Cancel restarts nothing; a refusal says its text and leaves the confirmation open', async () => {
      let posted = 0
      show('manager', [phone()], {
        [`POST ${API}/devices/px%40k/restart`]: () => {
          posted++
          return new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: 'DEVICE_IN_USE',
                message: 'device px is reserved from 12:10',
              },
            }),
            { status: 409 },
          )
        },
      })
      fireEvent.click(await restartButton())
      const alert = await screen.findByRole('alertdialog')
      fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
      await until(() => screen.queryByRole('alertdialog') == null, 'closed')
      assert.equal(posted, 0)
      fireEvent.click(await restartButton())
      fireEvent.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Restart',
        }),
      )
      await screen.findByText('device px is reserved from 12:10')
      assert.equal(posted, 1)
      assert.ok(screen.queryByRole('alertdialog'))
    })

    it('U13 words the chip of a restart and of a phone that needs a hand, with Retry only while it is connected', () => {
      const needsHand = {
        reason: 'passcode',
        message: 'enter the passcode on the phone',
      }
      const chip = (fields: Record<string, unknown>): unknown => {
        const { status, label, retry } = prepChip(phone(fields), NOW)!
        return [status, label, retry]
      }
      assert.deepEqual(chip({ ready: false, prep: RESTARTING }), [
        'setting_up',
        'Preparing — restarting the phone',
        false,
      ])
      const hand = 'Needs a hand: enter the passcode on the phone'
      for (const [listed, connected] of [
        [{ ready: true }, true],
        // How the engine lists a connected phone whose preparation failed.
        [{ ready: false, state: 'device' }, true],
        [{ ready: false, state: 'connected' }, true],
        [{ ready: false, state: 'offline' }, false],
        [{ ready: false }, false],
      ] as const) {
        assert.deepEqual(
          chip({
            ...listed,
            prep: { state: 'failed', step: 'unlock', needsHand },
          }),
          ['attention', hand, connected],
        )
        assert.deepEqual(
          chip({
            ...listed,
            prep: {
              state: 'failed',
              step: 'connection',
              reason: 'it does not answer',
            },
          }),
          ['attention', 'Not ready: it does not answer', connected],
        )
      }
    })

    it('U13 words how the last restart of a phone that is not ready ended', () => {
      const line = (
        restart: Record<string, unknown>,
        fields: Record<string, unknown> = {},
        state = 'failed',
      ): string | undefined =>
        recoveryLine(
          phone({
            prep: {
              state,
              recovery: {
                restart: {
                  count: 1,
                  lastAt: '2030-01-01T11:48:00Z',
                  by: 'mason',
                  ...restart,
                },
              },
            },
            ...fields,
          }),
          NOW,
        )
      const failed = { outcome: 'failed' }
      const words = 'Restarted by Mason 12 m ago, did not help'
      assert.equal(line(failed), words)
      assert.equal(
        line({ outcome: 'ok' }),
        'Restarted by Mason 12 m ago, worked, then failed again',
      )
      assert.equal(
        line({ outcome: 'unsure', by: 'person' }),
        'Restarted by hand 12 m ago, result unknown',
      )
      assert.equal(
        line({ ...failed, nextAt: '2030-01-01T17:00:00Z' }),
        `${words}; next try in 5 h`,
      )
      assert.equal(line({ ...failed, nextAt: '2030-01-01T11:59:00Z' }), words)
      assert.equal(line({ ...failed, nextAt: 'junk' }), words)
      assert.equal(
        line({ ...failed, lastAt: 'junk' }),
        'Restarted by Mason, did not help',
      )
      // None until it has an outcome, and none on a ready phone.
      assert.equal(line({}), undefined)
      assert.equal(line(failed, {}, 'ready'), undefined)
      // None while it is connected and prepared again, which lists it not ready.
      assert.equal(
        line(failed, { ready: false, state: 'device' }, 'preparing'),
        undefined,
      )
      // Not connected, whatever its preparation's state.
      assert.equal(line(failed, { ready: false }, 'ready'), words)
      // None while another runs, whose record still has the earlier outcome.
      assert.equal(
        line(failed, {
          ready: false,
          prep: {
            ...RESTARTING,
            recovery: {
              restart: {
                count: 1,
                lastAt: '2030-01-01T11:48:00Z',
                by: 'mason',
                ...failed,
              },
            },
          },
        }),
        undefined,
      )
      assert.equal(recoveryLine({ ready: false }, NOW), undefined)
    })

    it('U13 a failed restart’s line opens under the chip and closes when another begins, the chip staying open', async () => {
      const saved = { ...prepTiming }
      prepTiming.preparingMs = 40
      prepTiming.preparedMs = 40
      const restart = {
        count: 0,
        lastAt: new Date(Date.now() - 12 * 60_000 - 5000).toISOString(),
        by: 'person',
      }
      const away = { ready: false, available: false }
      const list = [phone()]
      const become = async (fields: Record<string, unknown>): Promise<void> => {
        list[0] = phone(fields)
        await idle(0)
      }
      try {
        show('manager', list)
        await table()
        await until(() => row('px@k')?.textContent!.includes('192.0.2.10'))
        const chip = (): HTMLElement =>
          revealOf(row('px@k').querySelector('[data-prep]')!)
        const shown = (): HTMLElement | null =>
          row('px@k').querySelector('[data-recovery]')
        assert.equal(shown(), null)
        const kept = chip()
        await become({
          ...away,
          prep: {
            state: 'failed',
            step: 'restart',
            reason: 'took the command and did not restart',
            recovery: { restart: { ...restart, outcome: 'failed' } },
          },
        })
        await until(() => shown() != null, 'the line')
        assert.equal(
          shown()!.textContent,
          'Restarted by hand 12 m ago, did not help',
        )
        assert(shown()!.classList.contains('m-testdevices__prepspace'))
        assert.ok(
          shown()!.querySelector(
            '.m-testdevices__prep > .m-t-caption.m-secondary',
          ),
        )
        assert.ok(revealOf(shown()!).hasAttribute('data-open'))
        assert.notEqual(revealOf(shown()!), chip())
        assert.match(row('px@k').textContent!, /Offline/)
        assert.equal(
          screen.queryByRole('button', { name: 'Retry preparing Pixel 8' }),
          null,
        )
        await become({
          ...away,
          state: 'restarting',
          prep: { ...RESTARTING, recovery: { restart } },
        })
        await until(() => shown() == null, 'the line closed')
        assert.equal(chip(), kept)
        assert.ok(kept.hasAttribute('data-open'))
        assert.match(
          row('px@k').textContent!,
          /Preparing — restarting the phone/,
        )
        assert.doesNotMatch(row('px@k').textContent!, /Offline/)
      } finally {
        Object.assign(prepTiming, saved)
      }
    })

    it('U13 a phone that restarts is Preparing, a leased one shows its lease, and an unreachable one is Offline', () => {
      const away = { ready: false, state: 'restarting', prep: RESTARTING }
      assert.equal(leaseState(phone(away)), 'preparing')
      assert.equal(
        leaseState(phone({ ...away, state: 'offline' })),
        'preparing',
      )
      assert.equal(leaseState(phone({ ...away, ...lease('key:3') })), 'taken')
      assert.equal(
        leaseState(
          phone({
            ready: false,
            fault: 'unreachable',
            prep: { state: 'failed', step: 'connection' },
          }),
        ),
        'offline',
      )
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
    browsers: 0,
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
          wda: { state: 'failed', builds: [], error: 'xcodebuild failed' },
        }),
        '/api/v2/settings/testSecrets': {
          screens: {
            'fp-w1': {
              vncPassword: { set: true },
              macosPassword: { set: true },
            },
          },
          ai: {},
        },
        ...extra,
      },
      '/test-devices?tab=nodes',
    )
  }

  /** A node's row in the list. */
  const rowOf = async (name: string): Promise<HTMLElement> =>
    await screen.findByRole('button', { name: `Edit ${name}` })
  /** What a row says of its node's counts, or nothing while it has no line. */
  const countsOf = (name: string): string | undefined =>
    screen
      .queryByRole('button', { name: `Edit ${name}` })
      ?.querySelector('.m-list__main > .m-secondary')?.textContent ?? undefined
  const listed = (): string[] =>
    [
      ...document.querySelectorAll(
        'ul.m-nodes__rows > li .m-list__main strong',
      ),
    ].map((name) => name.textContent ?? '')
  const closeEditor = (sheet: HTMLElement): void => {
    fireEvent.click(
      within(sheet.querySelector<HTMLElement>('footer')!).getByRole('button', {
        name: 'Close',
      }),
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
    const found = within(sheet).getByRole('region', { name: 'Found devices' })
    within(found).getByText('Shared')
    fireEvent.click(within(found).getByRole('button', { name: 'Share iPhone' }))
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
    // Shaped through a conditioner or not at all; None sends no shaping.
    assert.deepEqual(
      [
        ...(
          within(iphone).getByLabelText(/^Traffic shaping/) as HTMLSelectElement
        ).options,
      ].map((option) => option.textContent),
      ['None', 'UDM conditioner'],
    )
    const screenBox = within(sheet).getByRole('checkbox', {
      name: 'Share this node’s screen',
    })
    within(sheet).getByText('Its screen credentials are set.')
    fireEvent.click(screenBox)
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
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Build again' }),
      null,
    )
    await choose(sheet, 'Pixel 8')
    const pixel = within(sheet).getByRole('group', { name: 'Pixel 8' })
    assert.equal(
      (within(pixel).getByLabelText(/^Lease maximum/) as HTMLInputElement)
        .value,
      '91',
    )
    // Another field changes: the unchanged minutes still send their seconds.
    fireEvent.change(within(pixel).getByLabelText(/^Description/), {
      target: { value: 'Bench' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the PUT')
    assert.equal(put!.devices[0]!.leaseMaxSeconds, 5430)
    await until(
      () =>
        within(sheet)
          .getByRole('button', { name: 'Save' })
          .getAttribute('aria-busy') == null,
      'the save read back',
    )
    // Changed minutes are sent as minutes.
    put = undefined
    fireEvent.change(within(pixel).getByLabelText(/^Lease maximum/), {
      target: { value: '30' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => put != null, 'the second PUT')
    assert.equal(put!.devices[0]!.leaseMaxSeconds, 1800)
  })

  for (const failed of [false, true])
    it(`keeps a save’s draft through a poll that lands while its PUT is out, until its own read is back${failed ? ', a poll before it having failed' : ''}`, async () => {
      const was = { ...settling }
      settling.ms = 20
      try {
        const pixel = {
          id: 'a-1',
          name: 'Pixel 8',
          description: '',
          leaseMaxSeconds: 1200,
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        }
        // WebDriverAgent building: the editor polls every settling.ms.
        const wda = { state: 'building', builds: [] }
        const before = workerView({ shared: [pixel], wda })
        const after = workerView({
          shared: [{ ...pixel, description: 'Bench' }],
          wda,
        })
        let reads = 0
        let stored = false
        let failing = false
        let reveal = (): void => undefined
        const readBack = new Promise<void>((resolve) => {
          reveal = resolve
        })
        const put = held(200, after)
        openNodes({
          '/api/v2/nodes/fp-w1/devices': async (): Promise<Response> => {
            reads += 1
            if (!stored)
              return failing
                ? new Response(JSON.stringify({ error: 'Unreachable' }), {
                    status: 502,
                  })
                : new Response(JSON.stringify(before))
            await readBack
            return new Response(JSON.stringify(after))
          },
          'PUT /api/v2/nodes/fp-w1/devices': put.reply,
        })
        fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
        const sheet = await screen.findByRole('dialog', {
          name: 'w1’s test devices',
        })
        await choose(sheet, 'Pixel 8')
        const description = (): HTMLInputElement =>
          within(
            within(sheet).getByRole('group', { name: 'Pixel 8' }),
          ).getByLabelText(/^Description/) as HTMLInputElement
        fireEvent.change(description(), { target: { value: 'Bench' } })
        fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
        await until(() => put.bodies.length === 1, 'the PUT')
        // Polls land while the PUT is out, with the configuration before it.
        const sent = reads
        await until(() => reads >= sent + 2, 'two polls')
        assert.equal(description().value, 'Bench')
        if (failed) {
          // The read now holds an error beside its kept answer.
          failing = true
          const before = reads
          await until(() => reads >= before + 2, 'two failed polls')
          assert.equal(description().value, 'Bench')
        }
        stored = true
        put.release()
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(
          description().value,
          'Bench',
          'the draft waits for its read',
        )
        reveal()
        await until(
          () =>
            within(sheet)
              .getByRole('button', { name: 'Save' })
              .getAttribute('aria-busy') == null,
          'the save read back',
        )
        assert.equal(description().value, 'Bench')
      } finally {
        Object.assign(settling, was)
      }
    })

  it('shows a node’s next answer when it takes longer than the wait between reads', async () => {
    const was = { ...settling }
    settling.ms = 20
    try {
      let reads = 0
      openNodes({
        '/api/v2/nodes/fp-w1/devices': async (): Promise<Response> => {
          reads += 1
          const state = reads === 1 ? 'building' : 'ready'
          if (reads > 1)
            await new Promise((resolve) => setTimeout(resolve, 100))
          return new Response(
            JSON.stringify(workerView({ wda: { state, builds: [] } })),
          )
        },
      })
      await screen.findByText('WebDriverAgent building')
      await until(
        () => screen.queryByText('WebDriverAgent building') == null,
        'the next answer',
      )
    } finally {
      Object.assign(settling, was)
    }
  })

  it('reads a node again when reads never answer', async () => {
    const was = { ...settling }
    Object.assign(settling, { ms: 20, stalledMs: 100 })
    try {
      let reads = 0
      openNodes({
        '/api/v2/nodes/fp-w1/devices': async (): Promise<Response> => {
          reads += 1
          // The second and third reads hang, as on a connection gone dead.
          if (reads === 2 || reads === 3) return await new Promise(() => {})
          const state = reads === 1 ? 'building' : 'ready'
          return new Response(
            JSON.stringify(workerView({ wda: { state, builds: [] } })),
          )
        },
      })
      await screen.findByText('WebDriverAgent building')
      await until(
        () => screen.queryByText('WebDriverAgent building') == null,
        'the answer after two reads that hang',
      )
    } finally {
      Object.assign(settling, was)
    }
  })

  it('builds WebDriverAgent again from a failed node’s editor', async () => {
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
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Build again' }),
    )
    await until(() => posted === 1, 'the POST')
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
    await choose(sheet, 'Pixel 7')
    const endPixel7 = await within(sheet).findByRole('button', {
      name: 'Unshare Pixel 7 and end its lease',
    })
    assert.equal(
      within(sheet).queryByRole('button', {
        name: 'Unshare Pixel 8 and end its lease',
      }) == null,
      true,
    )
    fireEvent.click(endPixel7)
    const alert = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(alert).getByRole('button', { name: 'Unshare and end lease' }),
    )
    await until(() => deleted.length === 1, 'the DELETE')
    await choose(sheet, 'Pixel 8')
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
    await choose(sheet, 'Pixel 7')
    fireEvent.click(
      await within(sheet).findByRole('button', { name: 'Unshare Pixel 7' }),
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the first PUT')
    assert.deepEqual(
      puts[0]!.devices.map((device) => device.id),
      ['a-1'],
    )
    // Read again: Pixel 7 waits, with no Share, fields or Unshare; its row
    // says so, and so does the right column, which still shows it.
    const row = (): HTMLElement | undefined =>
      within(within(sheet).getByRole('listbox'))
        .getAllByRole('option')
        .find(
          (option) => option.querySelector('strong')?.textContent === 'Pixel 7',
        )
    await until(
      () =>
        /Unshared; waits for its lease to end/.test(row()?.textContent ?? ''),
      'Pixel 7 waiting',
    )
    assert.equal(row()!.getAttribute('aria-selected'), 'true')
    within(within(sheet).getByRole('region', { name: 'Device' })).getByText(
      'Unshared; waits for its lease to end.',
    )
    for (const name of [
      'Share Pixel 7',
      'Unshare Pixel 7',
      'Unshare Pixel 7 and end its lease',
    ])
      assert.equal(within(sheet).queryByRole('button', { name }), null, name)
    assert.equal(within(sheet).queryByRole('group', { name: 'Pixel 7' }), null)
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

  describe('iPhone screen capture', () => {
    const CAPTURE = {
      app: 'MaestroDCapture',
      screenSharing: 'credentials-missing',
      checkedAt: '2026-12-07T08:00:00Z',
    }
    // One fixed day, on which U22 sets the clock: the sheet, which reads it,
    // says these times without a date.
    const todayAt = (hour: number, minute: number): Date =>
      new Date(2026, 11, 7, hour, minute)
    const acceptedAt = todayAt(9, 41).toISOString()
    const STATES: Array<{
      capture: Record<string, unknown>
      status: string
      label: string
      sentence: string
    }> = [
      // Not determined, no request in flight: no prompt is on screen, so it
      // never says Click Allow.
      {
        capture: { ...CAPTURE, state: 'not-determined' },
        status: 'unconfirmed',
        label: 'Screen capture: not allowed yet',
        sentence:
          'macOS has not asked on w1 for camera access for “MaestroDCapture” yet. Mason will ask shortly, and the prompt then shows on that Mac.',
      },
      // A request ended unanswered: its prompt closed, and the node asks
      // again after its backoff.
      {
        capture: {
          ...CAPTURE,
          state: 'not-determined',
          promptedAt: todayAt(9, 30).toISOString(),
        },
        status: 'unconfirmed',
        label: 'Screen capture: not allowed yet',
        sentence:
          'The camera prompt for “MaestroDCapture” on w1 closed without an answer. Mason will ask again, and the prompt then shows on that Mac.',
      },
      {
        capture: { ...CAPTURE, state: 'waiting' },
        status: 'unconfirmed',
        label: 'Screen capture: accept on w1',
        sentence:
          'macOS is asking on w1 for camera access for “MaestroDCapture”. Click Allow on that Mac so Mason can stream and record its iPhones.',
      },
      // Screen Sharing turned ready after the prompt went up: no accept
      // runs yet, so it does not say Mason is accepting.
      {
        capture: { ...CAPTURE, state: 'waiting', screenSharing: 'ready' },
        status: 'unconfirmed',
        label: 'Screen capture: accept on w1',
        sentence:
          'macOS is asking on w1 for camera access for “MaestroDCapture”. Click Allow on that Mac so Mason can stream and record its iPhones.',
      },
      {
        capture: {
          ...CAPTURE,
          state: 'waiting',
          screenSharing: 'ready',
          accepting: true,
        },
        status: 'running',
        label: 'Screen capture: Mason is accepting',
        sentence:
          'Mason is accepting the camera prompt on w1 over Screen Sharing.',
      },
      {
        capture: {
          ...CAPTURE,
          state: 'authorized',
          screenSharing: 'ready',
          accept: { by: 'vnc', result: 'accepted', at: acceptedAt },
        },
        status: 'ready',
        label: 'Screen capture: allowed',
        sentence: `Allowed: Mason accepted the camera prompt on w1 over Screen Sharing at 0941 `,
      },
      {
        capture: { ...CAPTURE, state: 'authorized' },
        status: 'ready',
        label: 'Screen capture: allowed',
        sentence: 'Allowed.',
      },
      // A failed accept while its request is in flight: the prompt is
      // still on screen.
      {
        capture: {
          ...CAPTURE,
          state: 'waiting',
          screenSharing: 'ready',
          promptedAt: todayAt(9, 30).toISOString(),
          accept: {
            by: 'vnc',
            result: 'failed',
            error: 'prompt not found',
            at: acceptedAt,
          },
        },
        status: 'unconfirmed',
        label: 'Screen capture: accept on w1',
        sentence:
          'Mason could not accept the prompt over Screen Sharing (prompt not found). Click Allow on w1.',
      },
      // The same once that request ended unanswered: the prompt has closed.
      {
        capture: {
          ...CAPTURE,
          state: 'not-determined',
          screenSharing: 'ready',
          promptedAt: todayAt(9, 30).toISOString(),
          accept: {
            by: 'vnc',
            result: 'failed',
            error: 'prompt not found',
            at: acceptedAt,
          },
        },
        status: 'unconfirmed',
        label: 'Screen capture: not allowed yet',
        sentence:
          'The camera prompt for “MaestroDCapture” on w1 closed without an answer; Mason could not accept it over Screen Sharing (prompt not found). Mason will ask again, and the prompt then shows on that Mac.',
      },
      {
        capture: { ...CAPTURE, state: 'denied' },
        status: 'error',
        label: 'Screen capture: off',
        sentence:
          'Camera access for “MaestroDCapture” is off on w1. Turn it on in System Settings → Privacy & Security → Camera on that Mac; Mason does not change it.',
      },
      {
        capture: { ...CAPTURE, state: 'restricted' },
        status: 'error',
        label: 'Screen capture: off',
        sentence:
          'Camera access for “MaestroDCapture” is off on w1. Turn it on in System Settings → Privacy & Security → Camera on that Mac; Mason does not change it.',
      },
      {
        capture: { ...CAPTURE, state: 'unknown' },
        status: 'unchecked',
        label: 'Screen capture: checking',
        sentence: 'Mason is checking w1’s camera access for “MaestroDCapture”.',
      },
      {
        capture: {
          ...CAPTURE,
          state: 'unknown',
          checkError: 'build the capture helper: xcrun: not found',
        },
        status: 'error',
        label: 'Screen capture: check failed',
        sentence:
          'Mason could not check w1’s camera access for “MaestroDCapture”: build the capture helper: xcrun: not found. It keeps trying.',
      },
    ]

    it('U22 says each state in the Nodes row and the node’s sheet, with its pill', async () => {
      const restoreClock = setClock(todayAt(12, 0))
      try {
        for (const state of STATES) {
          const now = todayAt(12, 0).getTime()
          const said = captureState(
            workerView({ capture: state.capture }) as Parameters<
              typeof captureState
            >[0],
            now,
          )
          assert.equal(said?.status, state.status)
          assert.equal(said?.label, state.label)
          assert(said?.sentence.startsWith(state.sentence), said?.sentence)
          openNodes({
            '/api/v2/nodes/fp-w1/devices': workerView({
              capture: state.capture,
            }),
          })
          const edit = await screen.findByRole('button', { name: 'Edit w1' })
          const line = edit.closest('li')!
          within(line).getByText(state.label)
          fireEvent.click(edit)
          const sheet = await screen.findByRole('dialog', {
            name: 'w1’s test devices',
          })
          const section = within(sheet).getByRole('region', {
            name: 'iPhone screen capture',
          })
          within(section).getByText('iPhone screen capture on w1')
          within(section).getByText(state.label)
          assert(
            (section.textContent ?? '').includes(state.sentence),
            section.textContent ?? '',
          )
          cleanup()
        }
        assert.equal(
          captureState(
            workerView({
              capture: { ...CAPTURE, state: 'unsupported' },
            }) as Parameters<typeof captureState>[0],
          ),
          null,
        )
      } finally {
        restoreClock()
      }
    })

    it('U22 shows no section and adds no poll for a node that reports no capture', async () => {
      const saved = { ...settling }
      settling.ms = 30
      settling.decidedMs = 30
      try {
        let reads = 0
        openNodes({
          '/api/v2/nodes/fp-w1/devices': () => {
            reads++
            return new Response(JSON.stringify(workerView()))
          },
        })
        fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
        const sheet = await screen.findByRole('dialog', {
          name: 'w1’s test devices',
        })
        assert.equal(
          within(sheet).queryByRole('region', {
            name: 'iPhone screen capture',
          }),
          null,
        )
        assert.doesNotMatch(document.body.textContent ?? '', /Screen capture/)
        const settled = reads
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(reads, settled)
      } finally {
        Object.assign(settling, saved)
      }
    })

    it('U22 polls every settling.ms while it is unknown or waits, and every settling.decidedMs once decided, and shows a grant and a revocation without a reload', async () => {
      // Each cadence is told from the other by reads only it could make. A
      // busy machine only slows the timers, so the checks wait for a lower
      // bound and cap an upper one; none counts reads in a fixed window.
      const saved = { ...settling }
      settling.ms = 20
      settling.decidedMs = 60_000
      try {
        let reads = 0
        let state = 'unknown'
        openNodes({
          '/api/v2/nodes/fp-w1/devices': () => {
            reads++
            return new Response(
              JSON.stringify(workerView({ capture: { ...CAPTURE, state } })),
            )
          },
        })
        fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
        const sheet = await screen.findByRole('dialog', {
          name: 'w1’s test devices',
        })
        const section = (): HTMLElement =>
          within(sheet).getByRole('region', { name: 'iPhone screen capture' })
        // Unknown until the engine's first answer: read again every settling.ms.
        await until(
          () => section().textContent?.includes('Mason is checking'),
          'the checking sentence',
          5000,
        )
        state = 'waiting'
        await until(
          () => section().textContent?.includes('Click Allow on that Mac'),
          'the accept sentence',
          5000,
        )
        // Waiting: read again every settling.ms. At settling.decidedMs (a
        // minute here) there would be no further read at all.
        const start = reads
        await until(() => reads - start >= 4, 'four reads while waiting', 5000)
        // Decided: read again every settling.decidedMs, not every settling.ms.
        settling.decidedMs = 300
        state = 'authorized'
        await until(
          () => section().textContent?.includes('Allowed.'),
          'the grant',
          5000,
        )
        await idle(50)
        const decided = reads
        await until(() => reads - decided >= 2, 'reads once decided', 5000)
        // The row and the sheet each read: in 600 ms at 300 ms that is about
        // four; at settling.ms it would be about sixty.
        const capped = reads
        await idle(600)
        assert(
          reads - capped <= 10,
          `${reads - capped} reads in 600 ms once decided`,
        )
        state = 'denied'
        await until(
          () => section().textContent?.includes('is off on w1'),
          'the revocation',
          5000,
        )
        state = 'authorized'
        await until(
          () => section().textContent?.includes('Allowed.'),
          'the grant again',
          5000,
        )
      } finally {
        Object.assign(settling, saved)
      }
    })

    it('U22 polls an unknown whose checks keep failing every settling.decidedMs, and says why', async () => {
      const saved = { ...settling }
      settling.ms = 20
      settling.decidedMs = 300
      try {
        let reads = 0
        let checkError: string | undefined = undefined
        openNodes({
          '/api/v2/nodes/fp-w1/devices': () => {
            reads++
            return new Response(
              JSON.stringify(
                workerView({
                  capture: { ...CAPTURE, state: 'unknown', checkError },
                }),
              ),
            )
          },
        })
        fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
        const sheet = await screen.findByRole('dialog', {
          name: 'w1’s test devices',
        })
        const section = (): HTMLElement =>
          within(sheet).getByRole('region', { name: 'iPhone screen capture' })
        await until(
          () => section().textContent?.includes('Mason is checking'),
          'the checking sentence',
          5000,
        )
        checkError = 'the helper did not connect'
        await until(
          () =>
            section().textContent?.includes(
              'Mason could not check w1’s camera access',
            ),
          'the failed check',
          5000,
        )
        within(section()).getByText('Screen capture: check failed')
        await idle(50)
        const failed = reads
        await until(() => reads - failed >= 2, 'reads once failed', 5000)
        // The row and the sheet each read: in 600 ms at 300 ms that is about
        // four; at settling.ms it would be about sixty.
        const capped = reads
        await idle(600)
        assert(
          reads - capped <= 10,
          `${reads - capped} reads in 600 ms while checks fail`,
        )
      } finally {
        Object.assign(settling, saved)
      }
    })
  })

  it('chooses a device’s traffic shaping: a paired UDM conditioner or none; an unpaired id must change before it saves', async () => {
    const puts: Array<{
      devices: Array<{ id: string; shaping?: unknown }>
    }> = []
    const stored = workerView({
      shared: [
        {
          id: 'a-1',
          name: 'Pixel 8',
          description: '',
          shaping: { conditioner: 9 },
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'u-1',
          name: 'iPhone',
          description: '',
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      deviceNotices: { 'a-1': 'conditioner 9 is not paired' },
    }) as {
      shared: Array<{ shaping?: unknown }>
      deviceNotices?: Record<string, string>
    }
    openNodes({
      '/api/v2/nodes/fp-w1/devices': stored,
      '/api/v2/conditioners': [
        {
          id: 7,
          name: 'UDM lab',
          host: '10.10.7.1',
          port: 10443,
          certHash: 'h',
          version: '2.0.0',
          interfaces: [],
          activeCount: 0,
          maxSlots: 32,
          addedAt: 1,
          lastSeen: 1,
          lastError: null,
        },
      ],
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        puts.push(JSON.parse(String(init.body)))
        // The master stores what was saved.
        for (const device of stored.shared) device.shaping = { conditioner: 7 }
        delete stored.deviceNotices
        return new Response(JSON.stringify(stored))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await choose(sheet, 'Pixel 8')
    const pixel = within(sheet).getByRole('group', { name: 'Pixel 8' })
    const kind = within(pixel).getByLabelText(/^Traffic shaping/)
    assert.equal((kind as HTMLSelectElement).value, 'conditioner')
    const picker = (
      await within(pixel).findByRole('option', {
        name: 'UDM lab (10.10.7.1)',
      })
    ).closest('select')!
    assert.equal(picker.value, '9')
    within(pixel).getByRole('option', { name: 'Conditioner 9 is not paired' })
    within(pixel).getByText(/Conditioner 9 is not paired; pick another/)
    within(pixel).getByText('conditioner 9 is not paired')
    // Save is grey until something differs.
    fireEvent.change(within(pixel).getByLabelText(/^Description/), {
      target: { value: 'Shelf' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(pixel).findByText(
      'Conditioner 9 is not paired; pick another, or None.',
    )
    assert.equal(puts.length, 0)
    fireEvent.change(picker, { target: { value: '7' } })
    await choose(sheet, 'iPhone')
    const iphone = within(sheet).getByRole('group', { name: 'iPhone' })
    const shaping = within(iphone).getByLabelText(
      /^Traffic shaping/,
    ) as HTMLSelectElement
    assert.equal(shaping.value, 'none')
    // A conditioner choice with none picked is refused.
    fireEvent.change(shaping, { target: { value: 'conditioner' } })
    within(iphone).getByRole('option', { name: 'Pick a conditioner' })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(iphone).findByText('Pick a paired conditioner.')
    assert.equal(puts.length, 0)
    fireEvent.change(within(iphone).getByLabelText(/^Conditioner/), {
      target: { value: '7' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 1, 'the PUT')
    assert.deepEqual(
      puts[0]!.devices.map((device) => device.shaping),
      [{ conditioner: 7 }, { conditioner: 7 }],
    )
    // None sends no shaping.
    fireEvent.change(shaping, { target: { value: 'none' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => puts.length === 2, 'the second PUT')
    assert.equal(puts[1]!.devices[1]!.shaping, undefined)
  })

  it('says no conditioner is paired when none is', async () => {
    openNodes({
      '/api/v2/nodes/fp-w1/devices': workerView({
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
      }),
      '/api/v2/conditioners': [],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await choose(sheet, 'Pixel 8')
    const pixel = within(sheet).getByRole('group', { name: 'Pixel 8' })
    fireEvent.change(within(pixel).getByLabelText(/^Traffic shaping/), {
      target: { value: 'conditioner' },
    })
    await within(pixel).findByText(/No conditioner is paired/)
  })

  it('shows the node’s error, and a save the master refuses', async () => {
    openNodes({
      '/api/v2/nodes/fp-w1/devices': workerView({
        applied: { revision: 2, at: 1, error: 'config.json is not writable' },
      }),
      'PUT /api/v2/nodes/fp-w1/devices': {
        status: 400,
        body: {
          error: 'Conditioner 4 is not paired; pick a paired conditioner',
        },
      },
    })
    await screen.findByText('config.json is not writable')
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    fireEvent.change(within(sheet).getByLabelText(/^adb path/), {
      target: { value: '/usr/bin/adb' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText(
      'Conditioner 4 is not paired; pick a paired conditioner',
    )
  })

  /** w1's editor with an iPhone and an Android that report their model and OS, a shared device not found now, and a capture permission. */
  const editorOf = async (
    fields: Record<string, unknown> = {},
    extra: Record<string, Reply> = {},
  ): Promise<HTMLElement> => {
    const view = workerView({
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
          id: 'gone-1',
          name: 'Old tablet',
          description: '',
          unshareAfterLease: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      discovered: [
        { id: 'a-1', name: 'Pixel 8', platform: 'android', shared: true },
        {
          id: '00008120-0014352A0182601E',
          name: 'iPhone 15 Black',
          platform: 'ios',
          kind: 'device',
          model: 'iPhone15,4',
          osVersion: '27.2.1',
          shared: false,
        },
        {
          id: 'R5CW10ABCDE',
          name: 'Galaxy S23',
          platform: 'android',
          kind: 'device',
          model: 'SM-S911U',
          osVersion: '16',
          shared: false,
        },
      ],
      capture: {
        app: 'MaestroDCapture',
        screenSharing: 'credentials-missing',
        checkedAt: '2026-12-07T08:00:00Z',
        state: 'authorized',
      },
      ...fields,
    })
    openNodes({ '/api/v2/nodes/fp-w1/devices': view, ...extra })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await within(sheet).findByRole('listbox')
    return sheet
  }
  /** The right column. */
  const detail = (sheet: HTMLElement): HTMLElement =>
    within(sheet).getByRole('region', { name: 'Device' })
  /** A row of the device list by its name. */
  const optionOf = (sheet: HTMLElement, name: string): HTMLElement =>
    within(within(sheet).getByRole('listbox'))
      .getAllByRole('option')
      .find((option) => option.querySelector('strong')?.textContent === name)!

  it('lays the left column out as Browsers, the screen with the adb path, iPhone screen capture, then the devices last', async () => {
    const sheet = await editorOf()
    const left = sheet.querySelector('.m-testdevices__editor > .m-stack')!
    assert.deepEqual(
      [...left.children].map((section) => section.getAttribute('aria-label')),
      [
        'Browsers',
        'This node’s screen',
        'iPhone screen capture',
        'Found devices',
      ],
    )
    assert.deepEqual(
      [...left.children].map(
        (section) => section.querySelector('h3')?.textContent,
      ),
      [
        'Browsers',
        'This node’s screen',
        'iPhone screen capture on w1',
        'Found on w1',
      ],
    )
    const screenSection = within(sheet).getByRole('region', {
      name: 'This node’s screen',
    })
    within(screenSection).getByRole('checkbox', {
      name: 'Share this node’s screen',
    })
    within(screenSection).getByLabelText(/^adb path/)
    // Found devices: every found device, then the shared one not found now.
    assert.deepEqual(
      within(within(sheet).getByRole('listbox'))
        .getAllByRole('option')
        .map((option) => [
          option.querySelector('strong')?.textContent,
          option
            .querySelector('.m-status')
            ?.textContent?.replace(/[-]/g, '')
            .trim() ?? null,
        ]),
      [
        ['Pixel 8', 'Shared'],
        ['iPhone 15 Black', null],
        ['Galaxy S23', null],
        ['Old tablet', 'Not found now'],
      ],
    )
    // The editor's columns, the devices' at most two fifths.
    assert.ok(
      sheet.querySelector(
        '.m-testdevices__editor > section.m-testdevices__detail',
      ),
    )
  })

  it('selects nothing on open: the right column shows the empty state with the mobile glyph and no heading', async () => {
    const sheet = await editorOf()
    const right = detail(sheet)
    const empty = right.querySelector('.m-empty')!
    assert.ok(empty.closest('.m-resize'))
    assert.equal(
      empty.textContent?.replace(/[-]/g, '').trim(),
      'Choose a device on the left to see and edit it.',
    )
    assert.equal(
      empty.querySelector('.m-empty__glyph .m-icon')?.textContent,
      glyph('mobile'),
    )
    assert.equal(empty.querySelector('h1, h2, h3'), null)
    assert.equal(within(sheet).queryByRole('group'), null)
    assert.ok(
      within(within(sheet).getByRole('listbox'))
        .getAllByRole('option')
        .every((option) => option.getAttribute('aria-selected') === 'false'),
    )
  })

  it('heads a chosen device with its name, model and OS, and id; an iPhone and an Android', async () => {
    const sheet = await editorOf()
    fireEvent.click(optionOf(sheet, 'iPhone 15 Black'))
    let head = detail(sheet).querySelector('.m-testdevices__head')!
    assert.deepEqual(
      [...head.children].map((part) => [
        part.tagName,
        part.className,
        part.textContent,
      ]),
      [
        ['STRONG', 'm-t-headline', 'iPhone 15 Black'],
        ['SPAN', 'm-secondary', 'iPhone15,4 · 27.2.1'],
        ['CODE', 'm-t-mono-sm m-tertiary', '00008120-0014352A0182601E'],
      ],
    )
    // The list's id beside it is the app's mono face too.
    assert.equal(
      optionOf(sheet, 'iPhone 15 Black').querySelector('code')?.className,
      'm-t-mono-sm m-secondary',
    )
    fireEvent.click(optionOf(sheet, 'Galaxy S23'))
    head = detail(sheet).querySelector('.m-testdevices__head')!
    assert.deepEqual(
      [...head.children].map((part) => part.textContent),
      ['Galaxy S23', 'SM-S911U · 16', 'R5CW10ABCDE'],
    )
    // Only that device: no other device's fields or head.
    assert.equal(
      detail(sheet).querySelectorAll('.m-testdevices__head').length,
      1,
    )
  })

  it('shows an unshared device as a sentence and a small tinted Share, which shares and keeps it selected; Unshare keeps the selection', async () => {
    const sheet = await editorOf()
    fireEvent.click(optionOf(sheet, 'Galaxy S23'))
    const right = detail(sheet)
    within(right).getByText('Not shared: the cluster cannot lease it.')
    const share = within(right).getByRole('button', {
      name: 'Share Galaxy S23',
    })
    assert.ok(share.matches('.m-btn--tinted.m-btn--sm'), share.className)
    fireEvent.click(share)
    const group = within(right).getByRole('group', { name: 'Galaxy S23' })
    assert.ok(group.querySelector('legend .m-testdevices__head strong'))
    assert.equal(
      optionOf(sheet, 'Galaxy S23').getAttribute('aria-selected'),
      'true',
    )
    within(optionOf(sheet, 'Galaxy S23')).getByText('Shared')
    fireEvent.click(
      within(right).getByRole('button', { name: 'Unshare Galaxy S23' }),
    )
    assert.equal(
      optionOf(sheet, 'Galaxy S23').getAttribute('aria-selected'),
      'true',
    )
    within(right).getByText('Not shared: the cluster cannot lease it.')
    // Share on a row selects that row's device.
    fireEvent.click(
      within(optionOf(sheet, 'iPhone 15 Black')).getByRole('button', {
        name: 'Share iPhone 15 Black',
      }),
    )
    assert.equal(
      optionOf(sheet, 'iPhone 15 Black').getAttribute('aria-selected'),
      'true',
    )
    within(right).getByRole('group', { name: 'iPhone 15 Black' })
  })

  it('selects by click, and by ↑/↓ then Enter or Space on the list', async () => {
    const sheet = await editorOf()
    const list = within(sheet).getByRole('listbox')
    assert.equal(list.getAttribute('tabindex'), '0')
    fireEvent.click(optionOf(sheet, 'Pixel 8'))
    within(detail(sheet)).getByRole('group', { name: 'Pixel 8' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    const active = document.getElementById(
      list.getAttribute('aria-activedescendant')!,
    )
    assert.equal(active, optionOf(sheet, 'iPhone 15 Black'))
    assert.ok(active!.hasAttribute('data-active'))
    // Moving is not choosing.
    assert.equal(
      optionOf(sheet, 'Pixel 8').getAttribute('aria-selected'),
      'true',
    )
    fireEvent.keyDown(list, { key: 'Enter' })
    assert.equal(
      optionOf(sheet, 'iPhone 15 Black').getAttribute('aria-selected'),
      'true',
    )
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: ' ' })
    assert.equal(
      optionOf(sheet, 'Old tablet').getAttribute('aria-selected'),
      'true',
    )
    within(detail(sheet)).getByRole('group', { name: 'Old tablet' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    fireEvent.keyDown(list, { key: 'Enter' })
    assert.equal(
      optionOf(sheet, 'Galaxy S23').getAttribute('aria-selected'),
      'true',
    )
    // A key from a row's own Share is the button's, not the list's.
    fireEvent.keyDown(
      within(optionOf(sheet, 'iPhone 15 Black')).getByRole('button'),
      { key: 'ArrowDown' },
    )
    assert.equal(
      optionOf(sheet, 'Galaxy S23').getAttribute('aria-selected'),
      'true',
    )
    // From nothing chosen, ↑ starts at the last row.
    cleanup()
    const again = await editorOf()
    const fresh = within(again).getByRole('listbox')
    fireEvent.keyDown(fresh, { key: 'ArrowUp' })
    fireEvent.keyDown(fresh, { key: 'Enter' })
    assert.equal(
      optionOf(again, 'Old tablet').getAttribute('aria-selected'),
      'true',
    )
  })

  it('marks an unselected device whose fields Save refuses, and selects it', async () => {
    const sheet = await editorOf({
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
    })
    fireEvent.click(optionOf(sheet, 'Pixel 8'))
    fireEvent.change(within(detail(sheet)).getByLabelText(/^Lease maximum/), {
      target: { value: 'soon' },
    })
    fireEvent.click(optionOf(sheet, 'Galaxy S23'))
    assert.equal(
      within(optionOf(sheet, 'Pixel 8')).queryByText('Check its fields'),
      null,
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    within(optionOf(sheet, 'Pixel 8')).getByText('Check its fields')
    assert.equal(
      optionOf(sheet, 'Pixel 8').getAttribute('aria-selected'),
      'true',
    )
    within(detail(sheet)).getByText('Enter whole minutes, 1 or more.')
  })

  it('keys the right column’s panel by device and by shared, inside a Resize, so a selection, Unshare and Share each swap it', async () => {
    const sheet = await editorOf()
    const panel = (): Element =>
      detail(sheet).querySelector('.m-resize > .m-testdevices__panel')!
    fireEvent.click(optionOf(sheet, 'Pixel 8'))
    const pixel = panel()
    assert.equal(pixel.getAttribute('data-device'), 'a-1')
    fireEvent.click(optionOf(sheet, 'Galaxy S23'))
    const galaxy = panel()
    assert.notEqual(galaxy, pixel)
    fireEvent.click(
      within(detail(sheet)).getByRole('button', { name: 'Share Galaxy S23' }),
    )
    const shared = panel()
    assert.notEqual(shared, galaxy)
    fireEvent.click(
      within(detail(sheet)).getByRole('button', { name: 'Unshare Galaxy S23' }),
    )
    assert.notEqual(panel(), shared)
    // A field change keeps the panel.
    fireEvent.click(optionOf(sheet, 'Pixel 8'))
    const kept = panel()
    fireEvent.change(within(detail(sheet)).getByLabelText(/^Description/), {
      target: { value: 'Bench' },
    })
    assert.equal(panel(), kept)
  })

  const MAY_RESTART = 'Mason may restart this phone'

  it('U13 turns Mason’s restarts of a phone off and on, saves only off, and loads it again', async () => {
    const puts: Array<{ devices: Array<Record<string, unknown>> }> = []
    let autoRestart: boolean | undefined
    const view = (): unknown =>
      workerView({
        shared: [
          {
            id: 'a-1',
            name: 'Pixel 8',
            description: '',
            ...(autoRestart == null ? {} : { autoRestart }),
            unshareAfterLease: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        discovered: [
          {
            id: 'a-1',
            name: 'Pixel 8',
            platform: 'android',
            kind: 'device',
            shared: true,
          },
        ],
      })
    openNodes({
      '/api/v2/nodes/fp-w1/devices': () => new Response(JSON.stringify(view())),
      'PUT /api/v2/nodes/fp-w1/devices': (_url: string, init: RequestInit) => {
        const put = JSON.parse(String(init.body))
        puts.push(put)
        autoRestart = put.devices[0].autoRestart
        return new Response(JSON.stringify(view()))
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    await choose(sheet, 'Pixel 8')
    const box = (): HTMLInputElement =>
      within(sheet).getByRole('checkbox', { name: MAY_RESTART })
    const save = (): HTMLButtonElement =>
      within(sheet).getByRole('button', { name: 'Save' })
    assert.equal(box().checked, true)
    assert.equal(
      document.getElementById(box().getAttribute('aria-describedby')!)
        ?.textContent,
      'Only when it has failed, nobody uses it and it has no passcode. Off: only a person restarts it.',
    )
    // After the lease maximum, before Unshare.
    const group = within(sheet).getByRole('group', { name: 'Pixel 8' })
    const at = (element: Element): number =>
      [...group.children].findIndex((child) => child.contains(element))
    assert.equal(
      at(box()),
      at(within(group).getByLabelText(/^Lease maximum/)) + 1,
    )
    assert.equal(
      at(within(group).getByRole('button', { name: 'Unshare Pixel 8' })),
      at(box()) + 1,
    )
    for (const [checked, sent] of [
      [false, { id: 'a-1', name: 'Pixel 8', autoRestart: false }],
      [true, { id: 'a-1', name: 'Pixel 8' }],
    ] as const) {
      fireEvent.click(box())
      assert.equal(box().checked, checked)
      assert.equal(save().disabled, false)
      const before = puts.length
      fireEvent.click(save())
      await until(() => puts.length === before + 1, 'the PUT')
      assert.deepEqual(puts.at(-1)!.devices, [sent])
      await until(
        () => save().disabled && save().getAttribute('aria-busy') == null,
        'the save read back',
      )
      assert.equal(box().checked, checked)
    }
  })

  it('U13 asks whether Mason may restart a device that is not found, and no longer once it is found as no phone', async () => {
    const saved = { ...settling }
    settling.ms = 30
    let kind: string | undefined
    try {
      openNodes({
        '/api/v2/nodes/fp-w1/devices': () =>
          new Response(
            JSON.stringify(
              workerView({
                discovered:
                  kind == null
                    ? []
                    : [{ id: 'a-1', platform: 'android', kind, shared: true }],
                pending: true,
              }),
            ),
          ),
      })
      fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
      const sheet = await screen.findByRole('dialog', {
        name: 'w1’s test devices',
      })
      await choose(sheet, 'Pixel 8')
      const box = (): HTMLElement | null =>
        within(sheet).queryByRole('checkbox', { name: MAY_RESTART })
      const reveal = revealOf(box()!)
      for (const [found, open] of [
        ['emulator', false],
        ['device', true],
        ['emulator', false],
        [undefined, true],
      ] as const) {
        kind = found
        await until(
          () => reveal.hasAttribute('data-open') === open,
          `${found ?? 'not found'}`,
        )
        await until(() => (box() != null) === open)
      }
    } finally {
      Object.assign(settling, saved)
    }
  })

  it('puts the conditioner in a Reveal as Traffic shaping changes', async () => {
    const sheet = await editorOf()
    fireEvent.click(optionOf(sheet, 'Pixel 8'))
    const group = within(detail(sheet)).getByRole('group', { name: 'Pixel 8' })
    const reveals = (): Element[] => [
      ...group.querySelectorAll(':scope > .m-grow'),
    ]
    // The conditioner's, then the one of whether Mason may restart a phone.
    assert.equal(reveals().length, 2)
    assert.ok(!reveals()[0]!.hasAttribute('data-open'))
    fireEvent.change(within(group).getByLabelText(/^Traffic shaping/), {
      target: { value: 'conditioner' },
    })
    const conditioner = within(group).getByLabelText(/^Conditioner/)
    assert.ok(conditioner.closest('.m-grow')!.hasAttribute('data-open'))
    assert.equal(conditioner.closest('.m-grow'), reveals()[0])
    fireEvent.change(within(group).getByLabelText(/^Traffic shaping/), {
      target: { value: 'none' },
    })
    assert.ok(!reveals()[0]!.hasAttribute('data-open'))
  })

  it('reads each line’s shared devices and browsers: 1 shared browser, 0 shared browsers, and the plural', async () => {
    openNodes({
      '/api/v2/nodes/master/devices': nodeView({ browsers: 1 }),
      '/api/v2/nodes/fp-w1/devices': workerView({
        shared: [
          ...(workerView() as { shared: unknown[] }).shared,
          {
            id: 'u-1',
            name: 'iPhone',
            description: '',
            unshareAfterLease: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        browsers: 3,
      }),
    })
    await screen.findByRole('button', { name: 'Edit w2' })
    const lines = [...document.querySelectorAll('.m-testdevices__line')].map(
      (line) => line.querySelector('.m-list__main > .m-secondary')?.textContent,
    )
    assert.deepEqual(lines, [
      '0 shared devices · 1 shared browser · mini',
      '2 shared devices · 3 shared browsers · w1',
      '1 shared device · 0 shared browsers',
    ])
    // The counts sit above the status pills.
    const main = document.querySelector('.m-testdevices__line .m-list__main')!
    assert.ok(
      main.querySelector('.m-secondary + .m-resize > .m-row .m-status'),
      'the pills below the counts',
    )
  })

  it('draws a line’s first load as “Loading…” inside a Resize that then holds the line', async () => {
    let answer = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      answer = resolve
    })
    openNodes({
      '/api/v2/nodes/fp-w1/devices': async () => {
        await gate
        return new Response(JSON.stringify(workerView()))
      },
    })
    await screen.findByRole('button', { name: 'Edit w2' })
    const rows = [...document.querySelectorAll('ul.m-list > li')]
    const loading = within(rows[1] as HTMLElement).getByText('Loading…')
    const resize = loading.closest('.m-resize')!
    assert.ok(rows[1]!.contains(resize))
    // It has a row's padding and height, and nothing to press yet.
    assert.ok(loading.parentElement!.matches('div.m-list__row'))
    assert.equal(within(rows[1] as HTMLElement).queryByRole('button'), null)
    answer()
    await screen.findByRole('button', { name: 'Edit w1' })
    assert.equal(rows[1]!.querySelector('.m-resize'), resize)
    assert.ok(resize.querySelector(':scope > button.m-list__row strong'))
    assert.equal(within(rows[1] as HTMLElement).queryByText('Loading…'), null)
  })

  it('closing the editor reads each line again in place: the same li, one read per line, its name and counts kept until the answer replaces them', async () => {
    let w1Reads = 0
    let release = (): void => undefined
    let gate: Promise<void> = Promise.resolve()
    const app = openNodes({
      '/api/v2/nodes/fp-w1/devices': async () => {
        w1Reads += 1
        const browsers = w1Reads <= 2 ? 1 : 2
        if (w1Reads > 2) await gate
        return new Response(JSON.stringify(workerView({ browsers })))
      },
    })
    await until(
      () => countsOf('w1') === '1 shared device · 1 shared browser · w1',
      'w1’s counts',
    )
    const before = [
      ...document.querySelectorAll<HTMLElement>('ul.m-list > li button'),
    ]
    assert.equal(before.length, 3)
    fireEvent.click(screen.getByRole('button', { name: 'Edit w1' }))
    const sheet = await screen.findByRole('dialog', {
      name: 'w1’s test devices',
    })
    // The editor's own read of w1.
    await until(() => w1Reads === 2, 'the editor’s read')
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const reads = (): number =>
      app.node.requests.filter((request) =>
        /^GET \/api\/v2\/nodes\/[^/]+\/devices$/.test(request),
      ).length
    const sent = reads()
    fireEvent.click(
      within(sheet.querySelector<HTMLElement>('footer')!).getByRole('button', {
        name: 'Close',
      }),
    )
    await until(() => reads() === sent + 3, 'one read per line')
    // While w1's read is out, every line keeps its content: no Loading….
    assert.equal(screen.queryByText('Loading…'), null)
    assert.equal(countsOf('w1'), '1 shared device · 1 shared browser · w1')
    const during = [
      ...document.querySelectorAll<HTMLElement>('ul.m-list > li button'),
    ]
    assert.deepEqual(during, before)
    assert.ok(before.every((line) => line.isConnected))
    release()
    await until(
      () => countsOf('w1') === '1 shared device · 2 shared browsers · w1',
      'the new count',
    )
    assert.ok(before[1]!.isConnected, 'the count changed in place')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(reads(), sent + 3, 'no second read')
  })

  it('U10 a node’s whole row is one button that opens its editor, described by what it shows, and focus returns to it on Close', async () => {
    openNodes()
    const w1 = (await rowOf('w1')) as HTMLButtonElement
    assert.ok(w1.matches('button.m-list__row[type="button"]'))
    assert.equal(w1.getAttribute('aria-haspopup'), 'dialog')
    assert.equal(w1.querySelector('button, a, input, [tabindex]'), null)
    const described = document.getElementById(
      w1.getAttribute('aria-describedby')!,
    )!
    assert.ok(w1.contains(described))
    assert.match(
      described.textContent ?? '',
      /^w1.*1 shared device · 0 shared browsers · w1.*Applied.*WebDriverAgent ready/,
    )
    assert.ok(w1.lastElementChild!.matches('.m-chev'))
    // A focus ring at its edge is not cut.
    assert.ok(revealOf(w1).matches('.m-grow--reach'))
    // Its name, a pill and its own empty space.
    for (const press of [
      w1.querySelector('strong')!,
      within(w1).getByText('WebDriverAgent ready'),
      w1,
    ]) {
      w1.focus()
      fireEvent.click(press)
      closeEditor(
        await screen.findByRole('dialog', { name: 'w1’s test devices' }),
      )
      await until(() => document.querySelector('dialog') == null, 'closed')
      assert.equal(document.activeElement, w1)
    }
    const user = userEvent.setup()
    for (const key of ['{Enter}', ' ']) {
      await user.keyboard(key)
      closeEditor(
        await screen.findByRole('dialog', { name: 'w1’s test devices' }),
      )
      await until(() => document.querySelector('dialog') == null, 'closed')
      assert.equal(document.activeElement, w1)
    }
  })

  it('U10 a node whose read failed says why in a row that is no button', async () => {
    openNodes({
      '/api/v2/nodes/fp-w1/devices': {
        status: 502,
        body: { error: 'w1 is unreachable' },
      },
    })
    await rowOf('w2')
    const failed = await screen.findByText('w1 is unreachable')
    assert.ok(failed.parentElement!.matches('div.m-list__row'))
    assert.equal(failed.closest('li')!.querySelector('button'), null)
    assert.equal(screen.queryByRole('button', { name: 'Edit w1' }), null)
  })

  it('U10 pills that change, come and go, and a changed count, keep the row and each other part of it', async () => {
    const was = { ...settling }
    settling.ms = 20
    try {
      let answer = workerView({ pending: true, wda: undefined })
      openNodes({
        '/api/v2/nodes/fp-w1/devices': () =>
          new Response(JSON.stringify(answer)),
      })
      const w1 = await rowOf('w1')
      const pills = (): HTMLElement => w1.querySelector('.m-row')!
      const counts = (): Element[] => [
        ...w1.querySelectorAll('.m-secondary .m-arrive'),
      ]
      assert.match(pills().textContent!, /Waiting for w1$/)
      const [devicesWere, , browsersWere] = counts()
      const waiting = pills()
      const resize = waiting.parentElement!
      assert.ok(resize.matches('.m-resize'))
      // A pill comes, and a count changes.
      answer = workerView({ pending: true, browsers: 2 })
      await until(
        () => /WebDriverAgent ready/.test(pills().textContent!),
        'WDA',
      )
      assert.notEqual(pills(), waiting)
      assert.equal(pills().parentElement, resize)
      assert.equal(counts()[0], devicesWere)
      assert.notEqual(counts()[2], browsersWere)
      assert.equal(countsOf('w1'), '1 shared device · 2 shared browsers · w1')
      // One changes and one goes.
      answer = workerView({ wda: undefined })
      await until(() => /Applied$/.test(pills().textContent!), 'applied')
      assert.equal(pills().parentElement, resize)
      assert.equal(await rowOf('w1'), w1)
      assert.ok(w1.isConnected)
    } finally {
      Object.assign(settling, was)
    }
  })

  it('U10 a node paired or removed when Close reads again joins or leaves in its own row, the others’ kept', async () => {
    let answer = nodes.slice(0, 2)
    openNodes({
      '/api/v2/nodes': () => new Response(JSON.stringify(answer)),
    })
    const w1 = await rowOf('w1')
    const mini = await rowOf('mini')
    assert.deepEqual(listed(), ['mini · master', 'w1'])
    const reopened = async (): Promise<void> => {
      fireEvent.click(w1)
      closeEditor(
        await screen.findByRole('dialog', { name: 'w1’s test devices' }),
      )
    }
    answer = nodes
    await reopened()
    const w2 = await rowOf('w2')
    await until(() => revealOf(w2).hasAttribute('data-open'), 'w2 grown in')
    assert.deepEqual(listed(), ['mini · master', 'w1', 'w2'])
    answer = nodes.slice(0, 2)
    revealOf(w2).style.transitionDuration = '220ms'
    await reopened()
    // It keeps what it showed until it has collapsed.
    await until(() => !revealOf(w2).hasAttribute('data-open'), 'w2 leaving')
    assert.ok(w2.isConnected)
    fireEvent.transitionEnd(revealOf(w2), {
      propertyName: 'grid-template-rows',
    })
    await until(() => !w2.isConnected, 'w2 gone')
    assert.equal(document.querySelectorAll('ul.m-nodes__rows > li').length, 2)
    assert.equal(await rowOf('w1'), w1)
    assert.equal(await rowOf('mini'), mini)
  })

  for (const late of ['the nodes', 'the master'] as const)
    it(`U10 the master’s in-process worker never gets a row, ${late} answering last`, async () => {
      let release = (): void => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const most = { rows: 0 }
      const watch = new MutationObserver(() => {
        most.rows = Math.max(
          most.rows,
          document.querySelectorAll('ul.m-nodes__rows > li').length,
        )
      })
      watch.observe(document.body, { childList: true, subtree: true })
      try {
        const lateReply = (body: unknown) => async (): Promise<Response> => {
          await gate
          return new Response(JSON.stringify(body))
        }
        openNodes({
          ...(late === 'the nodes'
            ? { '/api/v2/nodes': lateReply(nodes) }
            : { '/api/v2/nodes/master/devices': lateReply(nodeView()) }),
          '/api/v2/nodes/fp-master/devices': nodeView(),
        })
        await screen.findByRole('region', { name: 'Nodes' })
        await idle(60)
        assert.equal(most.rows, 1, 'the master’s row alone')
        release()
        await rowOf('w2')
        await rowOf('w1')
        assert.deepEqual(listed(), ['mini · master', 'w1', 'w2'])
        assert.equal(most.rows, 3)
      } finally {
        watch.disconnect()
      }
    })

  it('U10 a failed read of the nodes takes the list’s place', async () => {
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    openNodes({
      '/api/v2/nodes': async () => {
        await gate
        return new Response(JSON.stringify({ error: 'The disk is full' }), {
          status: 500,
        })
      },
    })
    const list = (await rowOf('mini')).closest('.m-swap')!
    const resize = list.parentElement!
    assert.ok(resize.matches('.m-resize'))
    release()
    await screen.findByText('The nodes did not load')
    screen.getByText('The disk is full')
    assert.equal(list.isConnected, false)
    assert.ok(resize.querySelector(':scope > .m-swap .m-empty'))
  })

  it('the editor’s body follows its height in a Resize, from “Loading the node…” to the editor', async () => {
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let w2Reads = 0
    openNodes({
      '/api/v2/nodes/fp-w2/devices': async () => {
        w2Reads += 1
        if (w2Reads > 1) await gate
        return new Response(
          JSON.stringify(
            workerView({
              node: {
                fingerprint: 'fp-w2',
                name: 'w2',
                role: 'worker',
                connected: true,
              },
            }),
          ),
        )
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w2' }))
    const sheet = await screen.findByRole('dialog', { name: 'Node' })
    const loading = within(sheet).getByText('Loading the node…')
    const resize = loading.parentElement!
    assert.ok(resize.matches('.m-resize'))
    release()
    await within(sheet).findByRole('region', { name: 'Browsers' })
    assert.ok(resize.isConnected)
    assert.ok(resize.querySelector(':scope > .m-stack .m-testdevices__editor'))
    assert.equal(within(sheet).queryByText('Loading the node…'), null)
  })

  it('Close sets the sheet closed while the editor stays mounted until its exit has played; Edit on another node meanwhile shows that one', async () => {
    openNodes()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit w1' }))
    let sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    // Make its surface animate, as the theme does: the exit then waits.
    const surface = (): HTMLElement =>
      document.querySelector<HTMLElement>('dialog .m-largesheet')!
    surface().style.animationDuration = '300ms'
    fireEvent.click(
      within(sheet.querySelector<HTMLElement>('footer')!).getByRole('button', {
        name: 'Close',
      }),
    )
    // Leaving: still drawn, its scrim marked leaving, not modal any more.
    await until(
      () => document.querySelector('.m-scrim[data-leaving]') != null,
      'the exit',
    )
    assert.ok(document.querySelector('dialog')?.hasAttribute('inert'))
    assert.ok(surface().textContent?.includes('w1’s test devices'))
    await act(async () => {
      fireEvent.animationEnd(surface())
    })
    await until(() => document.querySelector('dialog') == null, 'unmounted')
    // Again, and Edit on mini while w1's sheet leaves.
    fireEvent.click(screen.getByRole('button', { name: 'Edit w1' }))
    sheet = await screen.findByRole('dialog', { name: 'w1’s test devices' })
    surface().style.animationDuration = '300ms'
    fireEvent.click(
      within(sheet.querySelector<HTMLElement>('footer')!).getByRole('button', {
        name: 'Close',
      }),
    )
    await until(
      () => document.querySelector('.m-scrim[data-leaving]') != null,
      'the exit',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit mini' }))
    await screen.findByRole('dialog', { name: 'mini’s test devices' })
    assert.equal(document.querySelector('.m-scrim[data-leaving]'), null)
  })
})

describe('Test devices while the page is hidden', () => {
  const prep = { ...prepTiming }
  const settle = { ...settling }
  beforeEach(() => {
    Object.assign(prepTiming, { preparingMs: 30, preparedMs: 30 })
    Object.assign(settling, { ms: 30, decidedMs: 30 })
  })
  afterEach(async () => {
    await hidePage(false)
    Object.assign(prepTiming, prep)
    Object.assign(settling, settle)
  })

  const preparing = {
    ok: true,
    devices: [
      {
        id: 'ip@k',
        hub: 'k',
        platform: 'ios',
        kind: 'device',
        name: 'iPhone',
        ready: true,
        available: false,
        prep: { state: 'preparing', step: 'address' },
      },
    ],
  }
  const w1 = {
    id: 2,
    fingerprint: 'fp-w1',
    role: 'worker',
    host: '192.0.2.2',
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
  }
  const VIEW = '/api/v2/nodes/fp-w1/devices'
  const cases: Array<{
    name: string
    tab: string
    extra: Record<string, Reply>
    /** What it reads again and again while it shows, and at once on return. */
    polled: string[]
    /** What it reads once more on return. */
    once?: string
  }> = [
    {
      name: 'the devices while a phone prepares',
      tab: 'devices',
      extra: { [`${API}/devices`]: preparing },
      polled: [`GET ${API}/devices`],
      once: 'GET /api/v2/device-workers',
    },
    {
      name: 'the devices, their leases and the events while the stream is down',
      tab: 'devices',
      extra: { [`${API}/events`]: { status: 503, body: { error: 'away' } } },
      polled: [`GET ${API}/devices`, `GET ${API}/leases`, `GET ${API}/events`],
    },
    {
      name: 'a node that settles',
      tab: 'nodes',
      extra: { [VIEW]: workerView({ pending: true }) },
      polled: [`GET ${VIEW}`],
    },
    {
      name: 'a node whose capture permission is decided',
      tab: 'nodes',
      extra: {
        [VIEW]: workerView({
          capture: {
            app: 'MaestroDCapture',
            screenSharing: 'credentials-missing',
            checkedAt: '2026-12-07T08:00:00Z',
            state: 'authorized',
          },
        }),
      },
      polled: [`GET ${VIEW}`],
    },
  ]
  for (const { name, tab, extra, polled, once } of cases)
    it(`reads nothing, and at once when it shows again: ${name}`, async () => {
      const { node } = open(
        'manager',
        'master',
        { '/api/v2/nodes': [w1], [VIEW]: workerView(), ...extra },
        `/test-devices?tab=${tab}`,
      )
      const reads = (request: string): number =>
        node.requests.filter((made) => made === request).length
      await until(() => polled.every((path) => reads(path) >= 3), 'polling')
      await hidePage(true)
      // An answer under way may still land.
      await idle(50)
      const before = node.requests.length
      for (let i = 0; i < 20; i++) await idle(20)
      assert.deepEqual(node.requests.slice(before), [])
      // Long waits now: what is read next is read for the return alone.
      Object.assign(prepTiming, { preparingMs: 60_000, preparedMs: 60_000 })
      Object.assign(settling, { ms: 60_000, decidedMs: 60_000 })
      feedTiming.pollMs = 60_000
      await hidePage(false)
      const back = node.requests.slice(before)
      for (const path of once == null ? polled : [...polled, once])
        assert(back.includes(path), `${path} in ${back.join(', ')}`)
    })

  it('keeps its events stream, hears no event of it, and reads once when it shows again', async () => {
    let opened = 0
    let say: (node: string) => void = () => undefined
    const { node } = open('manager', 'master', {
      [`${API}/events`]: () => {
        opened += 1
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            say = (name): void =>
              controller.enqueue(
                new TextEncoder().encode(
                  `event: device.shared\ndata: {"device":"a-1@${name}"}\n\n`,
                ),
              )
          },
        })
        return new Response(body, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      },
    })
    const reads = (): number =>
      node.requests.filter((made) => made === `GET ${API}/devices`).length
    await table()
    await until(() => reads() === 2, 'the read as the stream opens')
    await idle(50)
    // One whose read is still to come as the page hides, and one after it.
    // Each is of a node not listed yet, for which the workers are read at once.
    feedTiming.settleMs = 100
    say('new')
    await idle(20)
    const before = node.requests.length
    await hidePage(true)
    say('other')
    await idle(200)
    assert.deepEqual(node.requests.slice(before), [])
    const was = reads()
    await hidePage(false)
    await idle(200)
    assert.equal(reads(), was + 1)
    assert.equal(opened, 1)
    say('other')
    await until(() => reads() === was + 2, 'a read after an event')
  })

  it('opened hidden, reads the devices once, and follows them from when it shows', async () => {
    await hidePage(true)
    const { node } = open('manager')
    const reads = (path: string): number =>
      node.requests.filter((made) => made === `GET ${API}/${path}`).length
    await table()
    await idle(200)
    assert.deepEqual([reads('devices'), reads('events')], [1, 0])
    await hidePage(false)
    await until(() => reads('events') === 1, 'the stream')
    assert(reads('devices') >= 2)
  })

  it('asks for a lost screen stream again only once the page shows', async () => {
    const retry = holdTimers(RECONNECT_MS)
    try {
      let asked = 0
      open('developer', 'master', {
        [`${API}/devices/m-1%40mini/stream?fps=15&audio=false`]: () => {
          asked += 1
          return new Response(JSON.stringify({ error: 'away' }), {
            status: 503,
          })
        },
      })
      await table()
      fireEvent.click(await screen.findByRole('button', { name: 'View m-1' }))
      await until(() => asked === 1, 'the first try')
      await idle(20)
      retry.fire()
      await until(() => asked === 2, 'a retry while it shows')
      await idle(20)
      await hidePage(true)
      retry.fire()
      await idle(100)
      assert.equal(asked, 2)
      await hidePage(false)
      await until(() => asked === 3, 'a retry as it shows again')
      // Closed while hidden, it never asks again.
      await idle(20)
      await hidePage(true)
      retry.fire()
      await idle(20)
      cleanup()
      await hidePage(false)
      await idle(50)
      assert.equal(asked, 3)
    } finally {
      retry.restore()
    }
  })

  it('shows a slow node’s answer after the page shows again, each read waiting for the last', async () => {
    let reads = 0
    let under = 0
    let most = 0
    let state = 'building'
    open(
      'manager',
      'master',
      {
        '/api/v2/nodes': [w1],
        [VIEW]: async (): Promise<Response> => {
          reads += 1
          under += 1
          most = Math.max(most, under)
          const body = JSON.stringify(
            workerView({ wda: { state, builds: [] } }),
          )
          await new Promise((resolve) => setTimeout(resolve, 120))
          under -= 1
          return new Response(body)
        },
      },
      '/test-devices?tab=nodes',
    )
    await screen.findByText('WebDriverAgent building')
    await hidePage(true)
    await until(() => under === 0, 'the read under way')
    const before = reads
    await idle(200)
    assert.equal(reads, before)
    most = 0
    await hidePage(false)
    await until(() => reads >= before + 2, 'the read after the first')
    state = 'ready'
    await until(
      () => screen.queryByText('WebDriverAgent building') == null,
      'the next answer',
    )
    assert.equal(most, 1)
  })

  it('does not read a node on return that it was not reading again', async () => {
    const { node } = open(
      'manager',
      'master',
      { '/api/v2/nodes': [w1], [VIEW]: workerView() },
      '/test-devices?tab=nodes',
    )
    await screen.findByText('WebDriverAgent ready')
    const reads = (): number =>
      node.requests.filter((made) => made === `GET ${VIEW}`).length
    assert.equal(reads(), 1)
    await hidePage(true)
    await hidePage(false)
    await idle(50)
    assert.equal(reads(), 1)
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
