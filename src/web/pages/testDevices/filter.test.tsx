import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type {
  EngineDevice,
  EngineLease,
} from '../../../shared/api/testDevices.js'
import type { Role } from '../../../shared/permissions.js'
import {
  matchMedia,
  narrow,
  nodeInfo,
  renderApp,
  shellReplies,
  until,
  where,
  type Harness,
  type Reply,
} from '../../test/render.js'
import { hasAddress, leaseClass, leaseState, nodeOf } from './device.js'
import { prepTiming, togetherTiming } from './DevicesTab.js'
import {
  activeCount,
  countMatches,
  filterDevices,
  filterKey,
  NO_FILTER,
  offerOptions,
  readFilter,
  writeFilter,
  type DeviceFilter,
} from './filter.js'
import { feedTiming } from './live.js'

const API = '/api/v2/test-devices'
const inAnHour = new Date(Date.now() + 3_630_000).toISOString()
const address = {
  ipv4: '10.10.5.23',
  source: 'adb',
  readAt: new Date().toISOString(),
}

const device = (
  id: string,
  name: string,
  more: Partial<EngineDevice> = {},
): EngineDevice => ({
  id,
  platform: 'android',
  kind: 'device',
  name,
  ready: true,
  ...more,
})

/** A device with a lease held by `holder`. */
const leasedTo = (
  holder: string,
  label = 'nightly',
): Partial<EngineDevice> => ({
  lease: { holder, label, expiresAt: inAnHour },
})

const leaseOf = (
  on: string,
  holder: string,
  more: Partial<EngineLease> = {},
): EngineLease => ({
  id: `L-${on}`,
  device: on,
  holder,
  label: 'nightly',
  expiresAt: inAnHour,
  state: 'active',
  ...more,
})

const withoutLease = (each: EngineDevice): EngineDevice => {
  const rest = { ...each }
  delete rest.lease
  return rest
}

/** One device of each lease state, with the class and the words its cell shows. */
const CASES: Array<{
  device: EngineDevice
  state: ReturnType<typeof leaseState>
  shows: string
}> = [
  { device: { id: 'bare@n', platform: 'mock' }, state: 'free', shows: 'Free' },
  {
    device: device('no-prep@n', 'no-prep', { available: true }),
    state: 'free',
    shows: 'Free',
  },
  {
    device: device('ready@n', 'ready', { prep: { state: 'ready' }, address }),
    state: 'free',
    shows: 'Free',
  },
  {
    device: device('no-address@n', 'no-address', { prep: { state: 'ready' } }),
    state: 'noAddress',
    shows: 'Unavailable',
  },
  {
    device: device('empty-address@n', 'empty-address', {
      prep: { state: 'ready' },
      address: { ...address, ipv4: '' },
    }),
    state: 'noAddress',
    shows: 'Unavailable',
  },
  {
    device: device('state-offline@n', 'state-offline', { state: 'offline' }),
    state: 'offline',
    shows: 'Offline',
  },
  {
    device: device('not-ready@n', 'not-ready', { ready: false }),
    state: 'offline',
    shows: 'Offline',
  },
  {
    device: device('preparing@n', 'preparing', {
      prep: { state: 'preparing' },
    }),
    state: 'preparing',
    shows: 'Preparing',
  },
  {
    device: device('failed@n', 'failed', { prep: { state: 'failed' } }),
    state: 'notReady',
    shows: 'Not ready',
  },
  {
    device: device('preparing-listed@n', 'preparing-listed', {
      ready: false,
      state: 'connected',
      prep: { state: 'preparing' },
    }),
    state: 'preparing',
    shows: 'Preparing',
  },
  {
    device: device('failed-listed@n', 'failed-listed', {
      ready: false,
      state: 'connected',
      prep: { state: 'failed' },
    }),
    state: 'notReady',
    shows: 'Not ready',
  },
  {
    device: device('failed-tv@n', 'failed-tv', {
      ready: false,
      state: 'paired',
      prep: { state: 'failed' },
    }),
    state: 'notReady',
    shows: 'Not ready',
  },
  {
    device: device('failed-tv-off@n', 'failed-tv-off', {
      ready: false,
      state: 'unavailable (off or out of reach)',
      prep: { state: 'failed' },
    }),
    state: 'offline',
    shows: 'Offline',
  },
  {
    device: device('failed-gone@n', 'failed-gone', {
      ready: false,
      prep: { state: 'failed' },
    }),
    state: 'offline',
    shows: 'Offline',
  },
  {
    device: device('busy@n', 'busy', { available: false }),
    state: 'busy',
    shows: 'Busy',
  },
  ...(
    [
      ['held', {}],
      ['held-offline', { ready: false, state: 'offline' }],
      ['held-failed', { prep: { state: 'failed' } }],
      ['held-no-address', { prep: { state: 'ready' } }],
      ['held-busy', { available: false }],
    ] as Array<[string, Partial<EngineDevice>]>
  ).map(([name, more]) => ({
    device: device(`${name}@n`, name, { ...more, ...leasedTo('key:9') }),
    state: 'taken' as const,
    shows: 'key:9',
  })),
]

const timing = { ...feedTiming }
const together = { ...togetherTiming }
const polling = { ...prepTiming }

beforeEach(() => {
  feedTiming.pollMs = 60_000
  feedTiming.settleMs = 5
})
afterEach(() => {
  cleanup()
  Object.assign(feedTiming, timing)
  Object.assign(togetherTiming, together)
  Object.assign(prepTiming, polling)
})

/** An engine a test changes: its listings, its events, and its answers held back. */
class Engine {
  devices: EngineDevice[]
  leases: EngineLease[]
  /** Answers held until `let(what)`, in the order they were asked for. */
  private held: Array<{ what: string; go: () => void }> = []
  private readonly holding = new Set<string>()
  private send: ((text: string) => void) | undefined
  /** Fails the next reads of the leases. */
  failLeases = false

  constructor(devices: EngineDevice[], leases: EngineLease[] = []) {
    this.devices = devices
    this.leases = leases
  }

  /** Holds the answers of `what` back from now on. */
  hold(...what: Array<'devices' | 'leases'>): void {
    for (const each of what) this.holding.add(each)
  }

  /** Lets the held answers of `what` go, as they were when asked for, and lands them. */
  async let(what: 'devices' | 'leases'): Promise<void> {
    this.holding.delete(what)
    const ready = this.held.filter((entry) => entry.what === what)
    assert(ready.length > 0, `no held ${what}`)
    this.held = this.held.filter((entry) => entry.what !== what)
    await act(async () => {
      for (const { go } of ready) go()
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }

  waiting(what: string): boolean {
    return this.held.some((entry) => entry.what === what)
  }

  /** Tells the page something changed, as the engine's stream does. */
  tell(): void {
    this.send?.('event: device.updated\ndata: {"device":"x"}\n\n')
  }

  private answer(what: 'devices' | 'leases'): () => Promise<Response> {
    return async () => {
      const failed = what === 'leases' && this.failLeases
      const text = JSON.stringify({ ok: true, [what]: this[what] })
      if (this.holding.has(what))
        await new Promise<void>((go) => this.held.push({ what, go }))
      return failed
        ? new Response('{"error":"away"}', { status: 503 })
        : new Response(text)
    }
  }

  replies(): Record<string, Reply> {
    return {
      [`${API}/devices`]: this.answer('devices'),
      [`${API}/leases`]: this.answer('leases'),
      [`${API}/events`]: (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller): void => {
              this.send = (text): void =>
                controller.enqueue(new TextEncoder().encode(text))
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      '/api/v2/device-workers': [],
      '/api/v2/nodes': [],
      '/api/v2/principals': { 'account:7': 'Devon Developer' },
    }
  }
}

async function open(
  engine: Engine,
  {
    role = 'manager',
    path = '/test-devices',
    extra = {},
  }: { role?: Role; path?: string; extra?: Record<string, Reply> } = {},
): Promise<Harness> {
  const harness = renderApp({
    node: nodeInfo('master'),
    path,
    replies: shellReplies(role, 'master', { ...engine.replies(), ...extra }),
  })
  await until(
    () =>
      document.querySelector('.m-testdevices__pill') != null ||
      engine.waiting('devices') ||
      engine.waiting('leases'),
    'the devices',
  )
  // The stream's own first refresh, once it is open.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  return harness
}

const row = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-device="${id}"]`)!
const rows = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('[data-device]')].map(
    (each) => each.dataset.device!,
  )
const pill = (): string | null | undefined =>
  document.querySelector('.m-testdevices__pill')?.textContent
const chips = (): string[] =>
  [...document.querySelectorAll('.m-testdevices__chips .m-chip > span')]
    .map((chip) =>
      chip.classList.contains('m-icon') ? '' : (chip.textContent ?? ''),
    )
    .filter((text) => text !== '')
/** A row's group of controls: its actions, or its preparation line. */
const group = (id: string, line = 'actions'): HTMLElement =>
  row(id).querySelector<HTMLElement>(`.m-testdevices__${line}`)!
const offered = (id: string, line = 'actions'): string =>
  [...group(id, line).querySelectorAll<HTMLElement>('[data-action]')]
    .map((control) => control.dataset.action)
    .join(' ')
const control = (id: string, action: string): HTMLElement =>
  row(id).querySelector<HTMLElement>(`[data-action="${action}"]`)!
const frame = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve))
  })
}
/** Compared as a boolean: a found element's inspection is huge. */
const focused = (element: Element | null): void =>
  assert.equal(
    document.activeElement === element && element != null,
    true,
    `focus is on ${document.activeElement?.outerHTML.slice(0, 120)}`,
  )

describe('A device’s lease state and class', () => {
  it('U2 puts a current lease first, then what keeps it from being leased, then free', () => {
    for (const { device, state } of CASES) {
      assert.equal(leaseState(device), state, device.id)
      assert.equal(
        leaseClass(device),
        state === 'taken' || state === 'free' ? state : 'unavailable',
        device.id,
      )
    }
    assert.equal(hasAddress({}), false)
    assert.equal(hasAddress({ address }), true)
  })

  it('U2 offers Lease exactly on a free device, and words each state', async () => {
    await open(new Engine(CASES.map((each) => each.device)))
    for (const { device, state, shows } of CASES) {
      assert.equal(
        offered(device.id).split(' ').includes('lease'),
        state === 'free',
        device.id,
      )
      const cell = row(device.id).querySelectorAll('td')[3]!
      assert.equal(cell.textContent!.includes(shows), true, device.id)
    }
    // The phone with no address keeps its own chip, and a manager's Retry.
    assert.match(group('no-address@n', 'prep').textContent!, /No address/)
    assert.equal(offered('no-address@n', 'prep'), 'retry')
    assert.equal(offered('held-no-address@n', 'prep'), '')
  })
})

describe('The devices filter', () => {
  const full: DeviceFilter = {
    lease: 'free',
    types: ['Android device', 'iOS device'],
    nodes: ['a', 'b & c'],
  }

  it('U3 goes through the address and back, touching no other name', () => {
    const before = new URLSearchParams(
      'tab=devices&device=x%40a&node=a&other=1&filterNode=old',
    )
    const params = writeFilter(before, full)
    assert.deepEqual(readFilter(params), full)
    assert.equal(before.get('filterNode'), 'old')
    for (const [name, value] of [
      ['tab', 'devices'],
      ['device', 'x@a'],
      ['node', 'a'],
      ['other', '1'],
    ] as const)
      assert.equal(params.get(name), value)
    assert.equal(
      writeFilter(params, NO_FILTER).toString(),
      'tab=devices&device=x%40a&node=a&other=1',
    )
    assert.deepEqual(readFilter(new URLSearchParams()), NO_FILTER)
  })

  it('U3 drops empty and repeated values and an unknown lease class, and keeps an unknown type or node', () => {
    assert.deepEqual(
      readFilter(
        new URLSearchParams(
          'filterLease=nonsense&filterType=&filterType=Fridge&filterType=Fridge&filterNode=gone&filterNode=',
        ),
      ),
      { lease: undefined, types: ['Fridge'], nodes: ['gone'] },
    )
    assert.equal(activeCount(NO_FILTER), 0)
    assert.equal(activeCount(full), 5)
    assert.notEqual(filterKey(full), filterKey({ ...full, lease: 'taken' }))
    assert.equal(filterKey(full), filterKey({ ...full }))
  })

  const listed = [
    device('1@a', 'one'),
    device('2@a', 'two', leasedTo('key:1')),
    device('3@b', 'three', { platform: 'ios' }),
    device('4@b', 'four', { ready: false }),
    device('5', 'five', { platform: '', kind: '' }),
  ]
  const ids = (filter: Partial<DeviceFilter>): string =>
    filterDevices(listed, { ...NO_FILTER, ...filter })
      .map((each) => each.id)
      .join(' ')

  it('U4 matches each group alone and all of them together', () => {
    assert.equal(ids({}), '1@a 2@a 3@b 4@b 5')
    assert.equal(ids({ lease: 'free' }), '1@a 3@b 5')
    assert.equal(ids({ lease: 'taken' }), '2@a')
    assert.equal(ids({ lease: 'unavailable' }), '4@b')
    assert.equal(ids({ types: ['iOS device'] }), '3@b')
    assert.equal(ids({ nodes: ['a', 'b'] }), '1@a 2@a 3@b 4@b')
    assert.equal(
      ids({ lease: 'free', types: ['Android device'], nodes: ['a', 'b'] }),
      '1@a',
    )
    assert.equal(ids({ nodes: ['gone'] }), '')
  })

  it('U4 counts each option as its group’s only choice, beside the other groups as chosen', () => {
    const filter: DeviceFilter = {
      lease: 'free',
      types: ['iOS device', 'Fridge'],
      nodes: ['b', 'gone'],
    }
    const counts = countMatches(listed, filter, offerOptions(listed, filter))
    assert.deepEqual(counts.lease, {
      all: 1,
      free: 1,
      taken: 0,
      unavailable: 0,
    })
    assert.deepEqual(
      [...counts.types],
      [
        ['Android device', 0],
        ['Fridge', 0],
        ['iOS device', 1],
      ],
    )
    assert.deepEqual(
      [...counts.nodes],
      [
        ['a', 0],
        ['b', 1],
        ['gone', 0],
      ],
    )
    assert.equal(counts.total, 1)
    const all = countMatches(listed, NO_FILTER, offerOptions(listed, NO_FILTER))
    assert.deepEqual(all.lease, { all: 5, free: 3, taken: 1, unavailable: 1 })
    assert.equal(all.types.get('Android device'), 3)
    assert.equal(all.total, 5)
    assert.equal(
      countMatches([], NO_FILTER, offerOptions([], NO_FILTER)).total,
      0,
    )
  })

  it('U4 offers every value sorted, then keeps each in its place and adds a new one last', () => {
    const drafted = { ...NO_FILTER, types: ['Fridge'], nodes: ['gone'] }
    const first = offerOptions(listed, drafted)
    // Device 5 has no node and an empty type: it adds neither.
    assert.deepEqual(first, {
      types: ['Android device', 'Fridge', 'iOS device'],
      nodes: ['a', 'b', 'gone'],
    })
    // Unticked, and nothing listed any more: the same offer.
    assert.equal(offerOptions([], NO_FILTER, first), first)
    const grown = offerOptions(
      [...listed, device('6@aa', 'six', { platform: 'web' })],
      NO_FILTER,
      first,
    )
    assert.deepEqual(grown.nodes, ['a', 'b', 'gone', 'aa'])
    assert.deepEqual(grown.types, [...first.types, 'Web device'])
    assert.deepEqual(offerOptions([], NO_FILTER), { types: [], nodes: [] })
  })
})

describe('The Devices tab, filtered', () => {
  /** Four devices on two nodes: two free, one leased to the viewer, one offline. */
  const four = (): Engine =>
    new Engine(
      [
        device('p1@a', 'Pixel 1'),
        device('p2@a', 'Pixel 2', leasedTo('account:1')),
        device('i1@b', 'iPhone 1', { platform: 'ios' }),
        device('i2@b', 'iPhone 2', { platform: 'ios', ready: false }),
      ],
      [leaseOf('p2@a', 'account:1')],
    )

  it('U5 draws only the address’s rows, on a table and on cards, with the count and the chips', async () => {
    const path =
      '/test-devices?filterLease=free&filterType=Android+device&filterType=iOS+device'
    for (const wide of [true, false]) {
      const restore = matchMedia((query) => !wide && narrow(query))
      try {
        await open(four(), { path })
        assert.deepEqual(rows(), ['p1@a', 'i1@b'])
        assert.equal(pill(), '2 of 4 devices')
        assert.equal(
          document.querySelector('.m-testdevices__pill.m-chip--accent') != null,
          true,
        )
        assert.deepEqual(chips(), ['Android device', 'iOS device', 'Free'])
        assert.equal(row('p1@a').tagName, wide ? 'TR' : 'LI')
      } finally {
        restore()
        cleanup()
      }
    }
  })

  it('U5 fixes the table’s columns, one per header', async () => {
    await open(four())
    const table = screen.getByRole('table', { name: 'Shared devices' })
    assert.equal(table.classList.contains('m-testdevices__table'), true)
    assert.deepEqual(
      [...table.querySelectorAll('colgroup > col')].map((col) => col.className),
      ['device', 'type', 'node', 'lease', 'upcoming', 'actions'].map(
        (column) => `m-testdevices__col-${column}`,
      ),
    )
    assert.equal(table.querySelectorAll('th').length, 6)
    assert.equal(pill(), '4 devices')
    assert.equal(row('p1@a').querySelectorAll('td').length, 6)
  })

  it('U5 removes a chip, resets from the row and from the empty state, and Back undoes it; device and node stay', async () => {
    const harness = await open(four(), {
      path: '/test-devices?device=p1%40a&node=a&filterLease=free&filterNode=a&filterNode=gone',
    })
    assert.deepEqual(chips(), ['a', 'gone', 'Free'])
    const requests = harness.node.requests.length
    const swapped = document.querySelector('.m-testdevices__chips .m-row')
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter gone' }))
    assert.equal(
      where.path,
      '/test-devices?device=p1%40a&node=a&filterLease=free&filterNode=a',
    )
    assert.deepEqual(chips(), ['a', 'Free'])
    assert.notEqual(
      document.querySelector('.m-testdevices__chips .m-row') === swapped,
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Free' }))
    assert.deepEqual(rows(), ['p1@a', 'p2@a'])
    fireEvent.click(screen.getByRole('button', { name: 'Show all devices' }))
    assert.equal(where.path, '/test-devices?device=p1%40a&node=a')
    assert.equal(rows().length, 4)
    assert.deepEqual(chips(), [])
    act(() => where.navigate(-1))
    assert.deepEqual(chips(), ['a'])
    assert.equal(pill(), '2 of 4 devices')
    assert.equal(
      harness.node.requests.length,
      requests,
      'filtering sends no request',
    )
    cleanup()
    await open(four(), { path: '/test-devices?filterNode=gone&node=a' })
    const empty = screen
      .getByText('No devices match')
      .closest<HTMLElement>('.m-empty')!
    assert.equal(pill(), '0 of 4 devices')
    fireEvent.click(
      within(empty).getByRole('button', { name: 'Show all devices' }),
    )
    assert.equal(where.path, '/test-devices?node=a')
    assert.equal(rows().length, 4)
  })

  it('U5 shows every device for an unknown lease class, and “No shared devices” whatever the filter', async () => {
    await open(four(), { path: '/test-devices?filterLease=nonsense' })
    assert.equal(rows().length, 4)
    assert.equal(pill(), '4 devices')
    cleanup()
    await open(new Engine([]), { path: '/test-devices?filterLease=free' })
    screen.getByText('No shared devices')
    assert.equal(screen.queryByText('No devices match') == null, true)
    cleanup()
    await open(new Engine([device('p1@a', 'Pixel 1')]))
    assert.equal(pill(), '1 device')
  })

  it('U5 drops the filter on the other tabs and on a row’s Commands, which read none', async () => {
    const reads: string[] = []
    await open(four(), {
      path: '/test-devices?filterLease=free&filterNode=a&node=a',
      extra: {
        '/api/v2/logs/device-commands': (url: string): Response => {
          reads.push(url)
          return new Response('{"records":[]}')
        },
      },
    })
    const tabs = screen.getByRole('navigation', { name: 'Test devices' })
    for (const link of [
      ...tabs.querySelectorAll('a'),
      control('p1@a', 'commands'),
    ])
      assert.doesNotMatch(link.getAttribute('href')!, /filter/)
    cleanup()
    await openCommands()
    assert.deepEqual(reads, ['/api/v2/logs/device-commands'])

    async function openCommands(): Promise<void> {
      renderApp({
        node: nodeInfo('master'),
        path: '/test-devices?tab=commands&filterNode=a&filterLease=free',
        replies: shellReplies('manager', 'master', {
          ...four().replies(),
          '/api/v2/logs/device-commands': (url: string): Response => {
            reads.push(url)
            return new Response('{"records":[]}')
          },
        }),
      })
      await until(() => reads.length > 0, 'the commands')
    }
  })

  it('U5 collapses a row that stops matching, and grows one that joins', async () => {
    const engine = four()
    await open(engine, { path: '/test-devices?filterLease=free' })
    assert.deepEqual(rows(), ['p1@a', 'i1@b'])
    const reveals = [
      ...row('p1@a').querySelectorAll<HTMLElement>('td > .m-grow'),
    ]
    assert.equal(reveals.length, 6)
    for (const reveal of reveals) reveal.style.transitionDuration = '220ms'
    engine.devices = engine.devices.map((each) =>
      each.id === 'p1@a' ? { ...each, ...leasedTo('account:7') } : each,
    )
    engine.leases = [...engine.leases, leaseOf('p1@a', 'account:7')]
    engine.tell()
    await until(() => pill() === '1 of 4 devices', 'one fewer')
    // Still drawn, closing, with what it last showed.
    assert.equal(row('p1@a').hasAttribute('data-open'), false)
    assert.match(row('p1@a').textContent!, /Free/)
    fireEvent.transitionEnd(reveals[0]!, { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['i1@b'])
    engine.devices = engine.devices.map((each) =>
      each.id === 'i2@b' ? { ...each, ready: true } : each,
    )
    engine.tell()
    await until(() => pill() === '2 of 4 devices', 'one more')
    await frame()
    assert.deepEqual(rows(), ['i1@b', 'i2@b'])
    assert.equal(row('i2@b').hasAttribute('data-open'), true)
  })
})

describe('The funnel and its sheet', () => {
  /** Six devices on two nodes: three free, two leased, one offline. */
  const six = (): Engine =>
    new Engine(
      [
        device('p1@a', 'Pixel 1'),
        device('p2@a', 'Pixel 2', leasedTo('account:1')),
        device('p3@b', 'Pixel 3'),
        device('i1@b', 'iPhone 1', { platform: 'ios' }),
        device('i2@b', 'iPhone 2', { platform: 'ios', ready: false }),
        device('t1@b', 'Apple TV', {
          platform: 'tvos',
          ...leasedTo('account:7'),
        }),
      ],
      [leaseOf('p2@a', 'account:1'), leaseOf('t1@b', 'account:7')],
    )
  const funnel = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-iconbadge--out')!
  const badge = (): Element =>
    funnel().querySelector('.m-badge .m-arrive:not([data-ghost])')!
  const dimmed = (element: HTMLElement): boolean =>
    element.getAttribute('aria-disabled') === 'true'
  const sheet = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('dialog[open] .m-formsheet')
  const openSheet = (): HTMLElement => {
    // A click focuses a button first, which is what the sheet gives focus back to.
    funnel().focus()
    fireEvent.click(funnel())
    return sheet()!
  }
  const inSheet = (name: string | RegExp): HTMLElement =>
    within(sheet()!).getByRole('button', { name })
  const pick = (name: string | RegExp): HTMLInputElement =>
    within(sheet()!).getByRole<HTMLInputElement>('checkbox', { name })
  /** What a group of the sheet offers, with its counts, the chosen ones starred. */
  const group = (legend: string): string[] => {
    const section = [...sheet()!.querySelectorAll('fieldset')].find(
      (each) => each.querySelector('legend')!.textContent === legend,
    )!
    return [
      ...section.querySelectorAll<HTMLElement>('.m-filter__opt, label'),
    ].map((option) => {
      const on =
        option.getAttribute('aria-pressed') === 'true' ||
        option.querySelector('input')?.checked === true
      return `${on ? '*' : ''}${option.textContent}`
    })
  }
  const primary = (): string | null =>
    sheet()!.querySelector('button[type="submit"]')!.textContent

  it('U7 names the funnel with its active filters, and keeps and swaps the badge’s number', async () => {
    await open(six())
    assert.equal(funnel().getAttribute('aria-label'), 'Filter devices')
    assert.equal(funnel().title, 'Filter devices')
    assert.equal(funnel().getAttribute('aria-haspopup'), 'dialog')
    assert.equal(funnel().hasAttribute('data-on'), false)
    assert.equal(funnel().classList.contains('m-btn--secondary'), true)
    assert.equal(dimmed(funnel()), false)
    act(() =>
      where.navigate(
        '/test-devices?filterLease=free&filterNode=a&filterNode=b',
      ),
    )
    assert.equal(
      funnel().getAttribute('aria-label'),
      'Filter devices, 3 active',
    )
    assert.equal(funnel().hasAttribute('data-on'), true)
    assert.equal(funnel().classList.contains('m-btn--tinted'), true)
    const three = badge()
    assert.equal(three.textContent, '3')
    act(() => where.navigate('/test-devices?filterNode=a&filterNode=b'))
    assert.equal(badge() === three, false)
    const two = badge()
    assert.equal(two.textContent, '2')
    act(() => where.navigate('/test-devices'))
    assert.equal(funnel().hasAttribute('data-on'), false)
    assert.equal(badge() === two, true, 'it leaves with its last number')
    assert.equal(two.textContent, '2')
  })

  it('U7 is inert until the devices load and with none shared, unless a filter is on', async () => {
    const engine = six()
    engine.hold('devices', 'leases')
    await open(engine)
    assert.equal(dimmed(funnel()), true)
    openSheet()
    assert.equal(sheet() == null, true)
    await engine.let('devices')
    await engine.let('leases')
    await until(() => !dimmed(funnel()), 'the funnel')
    cleanup()
    await open(new Engine([]))
    assert.equal(pill(), '0 devices')
    assert.equal(dimmed(funnel()), true)
    cleanup()
    await open(new Engine([]), { path: '/test-devices?filterNode=gone' })
    assert.equal(pill(), '0 of 0 devices')
    assert.equal(dimmed(funnel()), false)
    openSheet()
    assert.deepEqual(group('Node'), ['*gone 0'])
  })

  it('U7 takes the focus of a removed chip and of both “Show all devices”', async () => {
    await open(six(), { path: '/test-devices?filterLease=free&filterNode=a' })
    const press = (button: HTMLElement): void => {
      button.focus()
      fireEvent.click(button)
    }
    press(screen.getByRole('button', { name: 'Remove filter a' }))
    assert.deepEqual(chips(), ['Free'])
    focused(funnel())
    press(screen.getByRole('button', { name: 'Show all devices' }))
    assert.equal(where.path, '/test-devices')
    focused(funnel())
    act(() => where.navigate('/test-devices?filterNode=gone'))
    press(
      within(
        screen.getByText('No devices match').closest<HTMLElement>('.m-empty')!,
      ).getByRole('button', { name: 'Show all devices' }),
    )
    assert.equal(rows().length, 6)
    focused(funnel())
  })

  it('U8 opens on the address’s filter with focus on its lease pill, and counts each option as it drafts', async () => {
    await open(six(), {
      path: '/test-devices?filterLease=free&filterNode=b&node=a',
    })
    openSheet()
    assert.deepEqual(
      [...sheet()!.querySelectorAll('legend')].map((each) => [
        each.textContent,
        each.className,
      ]),
      ['Current lease', 'Type', 'Node'].map((name) => [name, 'm-t-headline']),
    )
    focused(inSheet(/^Free/))
    const reveals = [...sheet()!.querySelectorAll('.m-formsection .m-grow')]
    assert.equal(reveals.length, 5)
    for (const reveal of reveals) {
      assert.equal(reveal.classList.contains('m-grow--reach'), true)
      assert.equal(reveal.hasAttribute('data-open'), true)
    }
    assert.deepEqual(group('Current lease'), [
      'All 4',
      '*Free 2',
      'Taken 1',
      'Unavailable 1',
    ])
    const types = ['Android device 1', 'iOS device 1', 'tvOS device 0']
    assert.deepEqual(group('Type'), types)
    assert.deepEqual(group('Node'), ['a 1', '*b 2'])
    assert.equal(primary(), 'Show 2 devices')
    const table = screen.getByRole('table', { name: 'Shared devices' })
    const cells = [...table.querySelectorAll('td > .m-grow')]
    let changes = 0
    const observer = new MutationObserver((seen) => (changes += seen.length))
    observer.observe(table, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    fireEvent.click(pick(/^iOS device/))
    assert.deepEqual(group('Type'), [types[0], '*iOS device 1', types[2]])
    assert.deepEqual(group('Current lease'), [
      'All 2',
      '*Free 1',
      'Taken 0',
      'Unavailable 1',
    ])
    assert.deepEqual(group('Node'), ['a 0', '*b 1'])
    assert.equal(primary(), 'Show 1 device')
    fireEvent.click(inSheet(/^All/))
    assert.equal(primary(), 'Show 2 devices')
    await frame()
    observer.disconnect()
    assert.equal(changes, 0, 'the table does not change on a tick')
    assert.equal(
      cells.every((cell) => cell.isConnected),
      true,
    )
    fireEvent.submit(sheet()!.querySelector('form')!)
    assert.equal(sheet() == null, true)
    assert.equal(
      where.path,
      '/test-devices?node=a&filterType=iOS+device&filterNode=b',
    )
    assert.deepEqual(rows(), ['i1@b', 'i2@b'])
    focused(funnel())
  })

  it('U8 lists what is ticked in the order offered, and applies the same filter as no new page', async () => {
    await open(six())
    openSheet()
    fireEvent.click(pick(/^b/))
    fireEvent.click(pick(/^a/))
    fireEvent.click(pick(/^b/))
    fireEvent.click(pick(/^b/))
    fireEvent.submit(sheet()!.querySelector('form')!)
    assert.equal(where.path, '/test-devices?filterNode=a&filterNode=b')
    openSheet()
    fireEvent.submit(sheet()!.querySelector('form')!)
    act(() => where.navigate(-1))
    assert.equal(where.path, '/test-devices')
  })

  it('U8 changes nothing on Cancel, Close and Esc, asks nothing, and drafts from the address again', async () => {
    const path = '/test-devices?filterLease=taken'
    await open(six(), { path })
    for (const leave of [
      (): boolean => fireEvent.click(inSheet('Cancel')),
      (): boolean => fireEvent.click(inSheet('Close')),
      (): boolean =>
        fireEvent.keyDown(document.querySelector('dialog[open]')!, {
          key: 'Escape',
        }),
    ]) {
      openSheet()
      assert.deepEqual(group('Current lease'), [
        'All 6',
        'Free 3',
        '*Taken 2',
        'Unavailable 1',
      ])
      assert.equal(pick(/^a/).checked, false)
      fireEvent.click(pick(/^a/))
      fireEvent.click(inSheet(/^Free/))
      leave()
      assert.equal(document.querySelector('dialog') == null, true)
      assert.equal(where.path, path)
      focused(funnel())
    }
  })

  it('U8 resets the draft and stays open, dimmed with nothing to reset', async () => {
    const path = '/test-devices?filterLease=free&filterType=Fridge'
    await open(six(), { path })
    openSheet()
    const reset = inSheet('Reset')
    assert.equal(reset.classList.contains('m-formsheet__lead'), true)
    assert.equal(dimmed(reset), false)
    const fridge = pick(/^Fridge/)
    fridge.focus()
    fireEvent.click(fridge)
    assert.equal(fridge.isConnected, true)
    focused(fridge)
    assert.equal(pick(/^Fridge/).checked, false)
    fireEvent.click(fridge)
    reset.focus()
    fireEvent.click(reset)
    focused(reset)
    assert.equal(dimmed(reset), true)
    assert.deepEqual(group('Type'), [
      'Android device 3',
      'Fridge 0',
      'iOS device 2',
      'tvOS device 1',
    ])
    assert.equal(primary(), 'Show 6 devices')
    fireEvent.click(reset)
    assert.equal(where.path, path)
    fireEvent.submit(sheet()!.querySelector('form')!)
    assert.equal(where.path, '/test-devices')
    openSheet()
    assert.equal(group('Type').includes('Fridge 0'), false, 'sorted anew')
  })

  it('U8 follows the devices while it is open: counts, the draft kept, a new node last', async () => {
    const engine = six()
    await open(engine)
    openSheet()
    fireEvent.click(pick(/^b/))
    const kept = [...sheet()!.querySelectorAll('input')]
    engine.devices = [
      ...engine.devices.filter((each) => nodeOf(each) !== 'a'),
      device('w1@aa', 'Chrome', { platform: 'web', kind: 'browser' }),
    ]
    /** Whether the new node's option was open when it was first drawn. */
    let first: boolean | undefined
    const observer = new MutationObserver(() => {
      const joined = [
        ...document.querySelectorAll('dialog .m-formsection .m-grow'),
      ].at(-1)!
      if (first == null && joined.querySelectorAll('input').length === 0)
        first = joined.hasAttribute('data-open')
    })
    observer.observe(sheet()!, { subtree: true, childList: true })
    engine.tell()
    // The button said 4 before too: only the new option shows the refresh landed.
    await until(() => group('Node').includes('aa 1'), 'the new node, open')
    observer.disconnect()
    assert.equal(primary(), 'Show 4 devices')
    assert.equal(first, false, 'it mounts closed')
    assert.deepEqual(group('Node'), ['a 0', '*b 4', 'aa 1'])
    assert.deepEqual(group('Type').at(-1), 'Web browser 0')
    assert.equal(
      kept.every((input) => input.isConnected),
      true,
    )
    assert.equal(
      [...sheet()!.querySelectorAll('.m-formsection .m-grow')].every((each) =>
        each.hasAttribute('data-open'),
      ),
      true,
    )
  })
})

describe('A row that changes in place', () => {
  const free = (more: Partial<EngineDevice> = {}): Engine =>
    new Engine([device('p@a', 'Pixel', more), device('q@a', 'Quiet')])
  const lease = (engine: Engine, holder = 'account:1'): void => {
    engine.devices = engine.devices.map((each) =>
      each.id === 'p@a' ? { ...each, ...leasedTo(holder) } : each,
    )
    engine.leases = [leaseOf('p@a', holder)]
  }
  const end = (engine: Engine): void => {
    engine.devices = engine.devices.map(withoutLease)
    engine.leases = []
  }

  it('U5 swaps a leased device’s lease cell and actions inside their Resize, and keeps the focused control', async () => {
    const engine = free()
    await open(engine)
    const quiet = control('q@a', 'commands')
    const box = group('p@a').parentElement!
    assert.equal(box.classList.contains('m-resize'), true)
    const cell = row('p@a').querySelectorAll('td')[3]!
    const words = cell.querySelector('.m-swap')
    control('p@a', 'commands').focus()
    lease(engine)
    engine.tell()
    await until(
      () => offered('p@a') === 'view release restart commands',
      'leased',
    )
    assert.equal(group('p@a').parentElement === box, true)
    assert.equal(cell.querySelector('.m-swap') === words, false)
    assert.match(cell.textContent!, /nightly/)
    focused(control('p@a', 'commands'))
    // View and Release are items of the line of their own, as Restart is.
    assert.equal(group('p@a').children.length, 4)
    // A refresh that changes nothing keeps the very same controls.
    const kept = control('p@a', 'view')
    engine.tell()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    assert.equal(control('p@a', 'view') === kept, true)
    assert.equal(control('q@a', 'commands') === quiet, true)
    end(engine)
    engine.tell()
    await until(() => offered('p@a') === 'lease restart commands', 'free again')
    control('p@a', 'lease').focus()
    lease(engine)
    engine.tell()
    await until(() => offered('p@a').startsWith('view'), 'leased again')
    focused(control('p@a', 'view'))
  })

  for (const role of ['manager', 'developer'] as const)
    for (const [first, second] of [
      ['devices', 'leases'],
      ['leases', 'devices'],
    ] as const)
      it(`U5 changes a ${role}’s row once when the ${first} answer before the ${second}`, async () => {
        const [idle, own] =
          role === 'manager'
            ? ['lease restart commands', 'view release restart commands']
            : ['lease', 'view release restart']
        const engine = free()
        await open(engine, { role })
        for (const [change, before, after, from, to] of [
          [lease, idle, own, 'lease', 'view'],
          [end, own, idle, 'release', 'lease'],
        ] as const) {
          assert.equal(offered('p@a'), before)
          const old = group('p@a')
          control('p@a', from).focus()
          engine.hold('devices', 'leases')
          change(engine)
          engine.tell()
          await until(
            () => engine.waiting('devices') && engine.waiting('leases'),
            'both reads',
          )
          await engine.let(first)
          assert.equal(group('p@a') === old, true, 'nothing changes yet')
          await engine.let(second)
          assert.equal(offered('p@a'), after)
          focused(control('p@a', to))
        }
      })

  it('U5 shows the devices when the leases fail', async () => {
    const engine = free()
    await open(engine)
    engine.hold('devices', 'leases')
    engine.failLeases = true
    lease(engine)
    engine.tell()
    await until(() => engine.waiting('leases'), 'both reads')
    await engine.let('devices')
    assert.equal(offered('p@a'), 'lease restart commands')
    await engine.let('leases')
    // Leased, by a lease the page could not read: nothing to act on yet.
    assert.equal(offered('p@a'), 'commands')
    assert.match(row('p@a').textContent!, /nightly/)
  })

  it('U5 waits a bounded time for the leases; then each answer shows as it lands', async () => {
    togetherTiming.waitMs = 120
    prepTiming.preparingMs = 40
    const engine = new Engine([
      device('p@a', 'Pixel'),
      device('w@a', 'Waiting', { prep: { state: 'preparing', step: 'one' } }),
    ])
    await open(engine)
    engine.hold('leases')
    lease(engine)
    const at = Date.now()
    engine.tell()
    await until(() => row('p@a').textContent!.includes('nightly'), 'shown')
    assert(Date.now() - at >= 100, `after ${Date.now() - at} ms`)
    assert.equal(offered('p@a'), 'commands')
    // The devices' own poll shows at once now, the leases still out.
    engine.devices = engine.devices.map((each) =>
      each.id === 'w@a'
        ? { ...each, prep: { state: 'preparing', step: 'two' } }
        : each,
    )
    await until(() => row('w@a').textContent!.includes('two'), 'a poll')
    await engine.let('leases')
    assert.equal(offered('p@a'), 'view release restart commands')
    // With both done, a poll of the devices alone waits for nothing.
    togetherTiming.waitMs = 60_000
    engine.devices = engine.devices.map((each) =>
      each.id === 'w@a'
        ? { ...each, prep: { state: 'preparing', step: 'three' } }
        : each,
    )
    await until(() => row('w@a').textContent!.includes('three'), 'a poll alone')
  })

  it('U5 never offers to end a lease the device no longer has, by either way it shows', async () => {
    // Together, from an engine whose leases are behind.
    const engine = free()
    engine.leases = [leaseOf('p@a', 'account:1'), leaseOf('q@a', 'key:9')]
    await open(engine)
    assert.equal(offered('p@a'), 'lease restart commands')
    assert.equal(offered('q@a'), 'lease restart commands')
    // And alone, after the wait.
    togetherTiming.waitMs = 20
    lease(engine)
    engine.tell()
    await until(() => offered('p@a').startsWith('view'), 'leased')
    engine.hold('leases')
    end(engine)
    engine.tell()
    await until(
      () => offered('p@a') === 'lease restart commands',
      'free by devices',
    )
    await engine.let('leases')
    assert.equal(offered('p@a'), 'lease restart commands')
  })

  it('U5 matches a lease by its holder, never a reservation', async () => {
    const engine = free(leasedTo('account:1'))
    engine.leases = [
      leaseOf('p@a', 'account:1', { id: 'later', state: 'scheduled' }),
      leaseOf('p@a', 'key:9'),
    ]
    await open(engine)
    assert.equal(offered('p@a'), 'commands')
  })

  it('U5 keeps one actions child when nothing is offered', async () => {
    const engine = free({ prep: { state: 'ready' } })
    await open(engine, { role: 'developer' })
    const box = group('p@a').parentElement!
    const only = (): void => {
      assert.equal(box.children.length, 1)
      assert.equal(box.contains(group('p@a')), true)
    }
    const change = async (
      more: Partial<EngineDevice>,
      want: string,
    ): Promise<void> => {
      engine.devices = engine.devices.map((each) =>
        each.id === 'p@a' ? { ...each, ...more } : each,
      )
      engine.tell()
      await until(() => offered('p@a') === want, `"${want}"`)
      only()
      if (want === '') assert.equal(group('p@a').childNodes.length, 0)
    }
    assert.equal(offered('p@a'), '')
    only()
    await change({ address }, 'lease')
    await change({ ready: false }, '')
    await change({ ready: true }, 'lease')
  })

  it('U5 takes Retry off a leased phone’s line and brings it back, the chip shown throughout', async () => {
    for (const [state, chip] of [
      ['ready', /No address/],
      ['failed', /Not ready/],
    ] as const) {
      const engine = free({ prep: { state } })
      await open(engine)
      assert.equal(offered('p@a', 'prep'), 'retry')
      const line = group('p@a', 'prep')
      lease(engine, 'account:7')
      engine.tell()
      await until(() => offered('p@a', 'prep') === '', 'no Retry')
      assert.equal(group('p@a', 'prep') === line, false)
      assert.match(group('p@a', 'prep').textContent!, chip)
      end(engine)
      engine.tell()
      await until(() => offered('p@a', 'prep') === 'retry', 'Retry again')
      assert.match(group('p@a', 'prep').textContent!, chip)
      cleanup()
    }
  })

  it('U5 swaps “Not ready” for “Preparing” once, without Retry, and closes the line of a phone with none', async () => {
    const engine = free({ prep: { state: 'failed', reason: 'no USB' } })
    await open(engine)
    let swaps = 0
    const box = group('p@a', 'prep').parentElement!
    const seen = new MutationObserver((records) => {
      for (const record of records) swaps += record.addedNodes.length
    })
    seen.observe(box, { childList: true })
    engine.devices = [
      device('p@a', 'Pixel', { prep: { state: 'preparing', step: 'address' } }),
    ]
    engine.tell()
    await until(
      () => group('p@a', 'prep').textContent!.includes('Preparing — address'),
      'the next step',
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    seen.disconnect()
    assert.equal(swaps, 1)
    assert.equal(offered('p@a', 'prep'), '')
    engine.devices = [device('p@a', 'Pixel')]
    engine.tell()
    await until(() => group('p@a', 'prep') == null, 'no line')
  })

  it('U5 draws a card’s preparation and recovery lines as Reveals, closed when there is none', async () => {
    const restore = matchMedia(narrow)
    try {
      await open(free())
      const card = row('p@a').querySelector('.m-testdevices__card')!
      const [name, prep, recovery, details, actions] = card.children
      assert.equal(name!.className, 'm-testdevices__identity')
      assert.equal(prep!.className, 'm-grow m-grow--reach')
      assert.equal(recovery!.className, 'm-grow')
      for (const line of [prep!, recovery!]) {
        assert.equal(line.hasAttribute('data-open'), false)
        assert.equal(line.textContent, '')
      }
      assert.equal(details!.tagName, 'DL')
      assert.equal(actions!.className, 'm-resize m-resize--group')
      assert.equal(card.children.length, 5)
    } finally {
      restore()
    }
  })
})

describe('Ending a lease', () => {
  const held = (): Engine =>
    new Engine(
      [
        device('p@a', 'Pixel', leasedTo('account:1')),
        device('q@a', 'Quartz', leasedTo('account:7')),
      ],
      [leaseOf('p@a', 'account:1'), leaseOf('q@a', 'account:7')],
    )
  /** Ends a lease as the engine does, answering the ended lease. */
  const ending =
    (engine: Engine, id: string): Reply =>
    () => {
      const lease = engine.leases.find((entry) => entry.device === id)
      engine.leases = engine.leases.filter((entry) => entry !== lease)
      engine.devices = engine.devices.map((each) =>
        each.id === id ? withoutLease(each) : each,
      )
      return new Response(JSON.stringify({ ok: true, lease }))
    }

  it('U5 says a release and an end are done, reads both lists again and offers Lease', async () => {
    const engine = held()
    const harness = await open(engine, {
      extra: {
        [`DELETE ${API}/leases/L-p%40a`]: ending(engine, 'p@a'),
        [`DELETE ${API}/leases/L-q%40a`]: ending(engine, 'q@a'),
      },
    })
    const reads = (what: string): number =>
      harness.node.requests.filter((r) => r === `GET ${API}/${what}`).length
    let before = [reads('devices'), reads('leases')]
    fireEvent.click(control('p@a', 'release'))
    await screen.findByText('Released Pixel')
    await until(() => offered('p@a') === 'lease restart commands', 'free')
    assert.deepEqual(
      [reads('devices'), reads('leases')],
      before.map((n) => n + 1),
    )
    before = [reads('devices'), reads('leases')]
    fireEvent.click(control('q@a', 'end'))
    const alert = await screen.findByRole('alertdialog')
    fireEvent.click(within(alert).getByRole('button', { name: 'End lease' }))
    await screen.findByText('Ended the lease on Quartz')
    await until(() => offered('q@a') === 'lease restart commands', 'free')
    assert.equal(screen.queryByRole('alertdialog') == null, true)
    assert.deepEqual(
      [reads('devices'), reads('leases')],
      before.map((n) => n + 1),
    )
    assert.equal(document.querySelector('.m-toast--danger') == null, true)
  })

  it('U5 shows why an end was refused, and keeps the Alert', async () => {
    await open(held(), {
      extra: {
        [`DELETE ${API}/leases/L-q%40a`]: {
          status: 409,
          body: { ok: false, error: { code: 'BUSY', message: 'not now' } },
        },
      },
    })
    fireEvent.click(control('q@a', 'end'))
    const alert = await screen.findByRole('alertdialog')
    fireEvent.click(within(alert).getByRole('button', { name: 'End lease' }))
    await screen.findByText('not now')
    assert.equal(screen.queryByRole('alertdialog') != null, true)
    assert.equal(offered('q@a'), 'end commands')
    assert.equal(nodeOf({ id: 'q@a' }), 'a')
  })
})
