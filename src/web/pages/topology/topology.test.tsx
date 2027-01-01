import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach } from 'mocha'
import { NODE_PATH } from '../../../shared/api/node.js'
import {
  CLOUD_BUDGET_PATH,
  TOPOLOGY_PATH,
  type Topology,
  type TopologyLoad,
} from '../../../shared/api/index.js'
import {
  PRINCIPALS_PATH,
  TEST_DEVICES_API,
  type EngineDevice,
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
import { nodeHour, nodeReading, workerNode } from '../../test/nodes.js'
import { triggerResize } from '../../test/setup.js'
import {
  browser,
  devices,
  lease,
  phone,
  topology,
  topologyMaster,
  topologyVm,
} from '../../test/topology.js'
import { feedTiming } from '../testDevices/live.js'
import { MOVE_MS } from './move.js'
import { DIRECTION_KEY } from './Topology.js'
import { topologyTiming } from './useTopology.js'

const DEVICES = `${TEST_DEVICES_API}/devices`
const EVENTS = `${TEST_DEVICES_API}/events`
const timing = { ...topologyTiming }
const feed = { ...feedTiming }
const wait = async (ms: number): Promise<void> => {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, ms)))
}

/** Each test's own window size and clean page: called in a suite, as a hook outside one runs for every suite there is. */
function ownPage(): void {
  let restore: Array<() => void> = []
  beforeEach(() => {
    // jsdom lays nothing out: every element is a window's size.
    const proto = window.HTMLElement.prototype
    for (const [name, size] of [
      ['clientWidth', 1200],
      ['clientHeight', 800],
    ] as const) {
      Object.defineProperty(proto, name, {
        configurable: true,
        get: () => size,
      })
      restore.push(() => {
        delete (proto as unknown as Record<string, unknown>)[name]
      })
    }
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    Object.assign(topologyTiming, timing)
    Object.assign(feedTiming, feed)
    for (const undo of restore) undo()
    restore = []
  })
}

const hide = (hidden: boolean): void => {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  })
  act(() => {
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  if (!hidden) delete (document as unknown as { hidden?: boolean }).hidden
}

/** The engine's events, sent by the test. */
function events(): { reply: Reply; send: (type: string) => void } {
  let sink: ReadableStreamDefaultController<Uint8Array> | undefined
  return {
    reply: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller): void {
            sink = controller
          },
        }),
      ),
    send: (type) =>
      sink!.enqueue(new TextEncoder().encode(`event: ${type}\ndata: {}\n\n`)),
  }
}

function open(
  answer: Reply = topology(),
  list: Reply = { devices: devices() },
  extra: Record<string, Reply> = {},
  role: Role = 'admin',
): Harness & { send: (type: string) => void } {
  const stream = events()
  const app = renderApp({
    path: '/topology',
    replies: shellReplies(role, 'master', {
      [TOPOLOGY_PATH]: answer,
      [DEVICES]: list,
      [EVENTS]: stream.reply,
      [CLOUD_BUDGET_PATH]: { status: 500, body: { error: 'Locked' } },
      [PRINCIPALS_PATH]: { 'sub-a': 'Example Person' },
      ...extra,
    }),
  })
  return Object.assign(app, { send: stream.send })
}

const reads = (app: Harness, path: string): number =>
  app.node.requests.filter(
    (request) => request.replace(/\?.*$/, '') === `GET ${path}`,
  ).length
const objects = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-object]'),
]
const object = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-object="${id}"]`)!
const map = async (): Promise<HTMLElement> =>
  await screen.findByRole('group', { name: 'Topology map' })
const world = (): HTMLElement =>
  document.querySelector<HTMLElement>('.m-topology__world')!
/** The holder's name has come and the map has made room for it. */
const settled = async (): Promise<void> => {
  await within(object('device:web-1@mesh-mac')).findByText('Example Person')
  await wait(MOVE_MS + 100)
}
const press = (name: string): void => {
  fireEvent.click(screen.getByRole('button', { name }))
}
const banners = (): string[] =>
  [...document.querySelectorAll('.m-fill .m-banner__title')].map(
    (title) => title.textContent!,
  )

describe('The Topology page', () => {
  ownPage()

  it('U9 draws every object as a button in tree order, with its whole name', async () => {
    open()
    // The shapes of a map stand while the first read is under way.
    await screen.findByRole('status', { name: 'Loading the topology' })
    await map()
    const heading = screen.getByRole('heading', { level: 1, name: 'Topology' })
    assert(heading.classList.contains('m-vh'))
    assert.equal(document.querySelector('.m-crumbs'), null)
    const labels = objects().map((one) => one.getAttribute('aria-label')!)
    assert.equal(labels[0], 'Master example-master, macOS, 16 under it')
    assert(labels.includes('Node example-mac, Idle, macOS, 3 under it'))
    assert(labels.includes('Device Example phone, Free, iOS device'))
    assert(labels.includes('Browser in use web-1, Taken'))
    assert.equal(new Set(labels).size, labels.length)
    // Each object's fold button comes right after it.
    const mac = object('node:fp-mac')
    assert.equal(
      (mac.nextElementSibling as HTMLElement).dataset.fold,
      'node:fp-mac',
    )
    const order = objects().map((one) => one.dataset.object)
    assert(
      order.indexOf('node:fp-mac') < order.indexOf('device:phone-1@mesh-mac'),
    )
    // Lines and trays say nothing to assistive tech.
    assert.equal(
      screen.queryByText('2 machines')!.closest('[aria-hidden="true"]') != null,
      true,
    )
    assert.equal(document.title.startsWith('Topology'), true)
  })

  it('U9 takes the focus to the hidden title on a route change', async () => {
    open(topology(), { devices: [] }, { '/api/v2/groups': [] })
    await map()
    await act(async () => where.navigate('/groups'))
    await screen.findByRole('heading', { level: 1, name: 'Groups' })
    await act(async () => where.navigate('/topology'))
    const heading = await screen.findByRole('heading', {
      level: 1,
      name: 'Topology',
    })
    await until(() => document.activeElement === heading, 'the title focused')
  })

  it('U9 starts one read for twenty status frames, one more after it, and aborts none', async () => {
    topologyTiming.settleMs = 150
    let aborted = 0
    let answers: Array<() => void> = []
    let held = false
    const app = open((_url: string, init: RequestInit) => {
      let answered = false
      init.signal?.addEventListener('abort', () => {
        if (!answered) aborted += 1
      })
      const answer = (): Response => {
        answered = true
        return Response.json(topology())
      }
      return held
        ? new Promise<Response>((resolve) =>
            answers.push(() => resolve(answer())),
          )
        : answer()
    })
    await map()
    await wait(200)
    assert.equal(reads(app, TOPOLOGY_PATH), 1)
    held = true
    const frame = (): void => act(() => app.invalidations.invalidate('status'))
    for (let n = 0; n < 20; n++) frame()
    await wait(200)
    assert.equal(reads(app, TOPOLOGY_PATH), 2, 'one at once')
    held = false
    for (const answer of answers) answer()
    answers = []
    await until(() => reads(app, TOPOLOGY_PATH) === 3, 'one after it')
    await wait(400)
    assert.equal(reads(app, TOPOLOGY_PATH), 3)
    assert.equal(aborted, 0)
    // Two close together start two reads no closer than the settling time.
    frame()
    frame()
    await wait(60)
    assert.equal(reads(app, TOPOLOGY_PATH), 4)
    await until(() => reads(app, TOPOLOGY_PATH) === 5, 'the second')
  })

  it('U9 reads nothing while hidden, a device event included, and each once when shown', async () => {
    feedTiming.settleMs = 5
    topologyTiming.pollMs = 40
    topologyTiming.settleMs = 5
    const app = open()
    await map()
    await until(() => reads(app, TOPOLOGY_PATH) > 2, 'the map read again')
    // An event of the engine's reads its devices.
    const seen = reads(app, DEVICES)
    act(() => app.send('lease.granted'))
    await until(() => reads(app, DEVICES) > seen, 'the devices read again')
    hide(true)
    await wait(60)
    const before = [reads(app, TOPOLOGY_PATH), reads(app, DEVICES)]
    act(() => {
      app.send('device.updated')
      app.invalidations.invalidate('status')
    })
    await wait(150)
    assert.deepEqual([reads(app, TOPOLOGY_PATH), reads(app, DEVICES)], before)
    topologyTiming.pollMs = 60_000
    hide(false)
    await until(() => reads(app, DEVICES) > before[1]!, 'shown again')
    await wait(100)
    assert.deepEqual(
      [reads(app, TOPOLOGY_PATH), reads(app, DEVICES)],
      [before[0]! + 1, before[1]! + 1],
    )
  })

  it('U9 reads the budget only with an account on the map, and a holder’s name once', async () => {
    feedTiming.settleMs = 5
    topologyTiming.budgetMs = 40
    const none = open(topology({ accounts: [], pools: [], vms: [] }), {
      devices: [],
    })
    await map()
    await wait(100)
    assert.equal(reads(none, CLOUD_BUDGET_PATH), 0)
    assert.equal(reads(none, PRINCIPALS_PATH), 0)
    cleanup()
    const app = open()
    await map()
    await until(() => reads(app, CLOUD_BUDGET_PATH) > 2, 'the budget again')
    await within(object('device:web-1@mesh-mac')).findByText('Example Person')
    assert.equal(reads(app, PRINCIPALS_PATH), 1)
    // Only a holder it has not asked for: `sub-b`, who has no name, is not asked for again.
    app.node.set(DEVICES, {
      devices: [
        ...devices(),
        browser('web-7', 'mesh-mac', { lease: lease('sub-c') }),
      ],
    })
    act(() => app.send('lease.granted'))
    await until(() => reads(app, PRINCIPALS_PATH) === 2, 'the new one asked')
    assert(app.node.requests.includes(`GET ${PRINCIPALS_PATH}?sub=sub-c`))
    await wait(60)
    assert.equal(reads(app, PRINCIPALS_PATH), 2)
    within(object('device:web-1@mesh-mac')).getByText('Example Person')
  })

  it('U9 shows a phone that finishes preparing Free, with no event', async function () {
    this.timeout(12_000)
    const preparing = { state: 'preparing' } as EngineDevice['prep'] & object
    const app = open(topology(), { devices: [phone({ prep: preparing })] })
    await map()
    const id = 'device:phone-1@mesh-mac'
    assert.match(object(id).getAttribute('aria-label')!, /, Preparing,/)
    app.node.set(DEVICES, { devices: [phone()] })
    await until(
      () => object(id).getAttribute('aria-label')!.includes(', Free,'),
      'the phone Free',
      6000,
    )
  })

  it('U9 draws a changed state on that object alone', async () => {
    feedTiming.settleMs = 5
    const app = open()
    await map()
    await settled()
    const touched = new Set<string>()
    const watching = new window.MutationObserver((records) => {
      for (const { target } of records) {
        const element =
          target instanceof window.Element ? target : target.parentElement
        touched.add(
          element?.closest<HTMLElement>('[data-object]')?.dataset.object ??
            element?.className ??
            '',
        )
      }
    })
    watching.observe(world(), {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    app.node.set(DEVICES, {
      devices: devices().map((device) =>
        device.localId === 'phone-1' ? { ...device, lease: lease() } : device,
      ),
    })
    act(() => app.send('lease.granted'))
    const id = 'device:phone-1@mesh-mac'
    await until(() => object(id).dataset.state === 'use', 'the phone taken')
    await wait(60)
    watching.disconnect()
    assert.deepEqual([...touched], [id])
  })

  it('U9 draws a mark and a badge as they last were while they go, and a new picture in place of the old', async () => {
    topologyTiming.pollMs = 40
    const of = (worker: boolean, os?: string): Topology =>
      topology({
        master: topologyMaster(
          worker ? { worker: workerNode({ status: 'idle' }) } : {},
        ),
        nodes: topology().nodes.map((node) => ({
          ...node,
          inventory: { ...workerNode().inventory!, os },
        })) as Topology['nodes'],
      })
    const app = open(of(true, 'macos'))
    await map()
    const host = (): HTMLElement =>
      document.querySelector<HTMLElement>('[data-kind="host"]')!
    const mark = (): HTMLElement | null =>
      host().querySelector('.m-topology__system')
    const badge = (): HTMLElement | null =>
      object('master').querySelector('.m-topology__badge')
    const pictures = (): number =>
      object('node:fp-mac').querySelectorAll('.m-topology__picture').length
    assert.equal(mark()?.dataset.off, undefined)
    assert(mark()?.querySelector('svg') != null)
    assert.equal(badge()?.dataset.off, undefined)
    const glyph = badge()!.textContent
    const drawing = object('node:fp-mac').querySelector('svg')!.innerHTML

    app.node.set(TOPOLOGY_PATH, of(false))
    await until(() => badge()?.dataset.off === '', 'the badge going')
    assert.equal(badge()!.textContent, glyph)
    assert.equal(mark()?.dataset.off, '')
    assert(mark()?.querySelector('svg') != null)
    assert.equal(pictures(), 1)
    assert.notEqual(
      object('node:fp-mac').querySelector('svg')!.innerHTML,
      drawing,
    )

    app.node.set(TOPOLOGY_PATH, of(true, 'macos'))
    await until(() => badge()?.dataset.off == null, 'the badge back')
    assert.equal(mark()?.dataset.off, undefined)
  })

  it('U9 keeps the map when a later read fails, says so over it, and reads again on Retry', async () => {
    topologyTiming.pollMs = 30
    const app = open()
    await map()
    app.node.set(TOPOLOGY_PATH, { status: 500, body: { error: 'Locked' } })
    await until(
      () => banners().includes('The topology could not be read again.'),
      'the banner',
    )
    assert(objects().length > 10)
    assert(document.querySelector('.m-banners--overlay') != null)
    app.node.set(TOPOLOGY_PATH, topology())
    press('Retry')
    await until(() => banners().length === 0, 'the banner gone')
  })

  it('U9 leaves the devices out when the engine does not answer, with its note', async () => {
    const app = open(topology(), { status: 503, body: { error: 'No engine' } })
    await map()
    await until(() => banners().length > 0, 'the note')
    assert.deepEqual(banners(), ['Test devices could not be read.'])
    assert(!objects().some((one) => one.dataset.kind === 'device'))
    app.node.set(DEVICES, { devices: devices() })
    press('Retry')
    await until(() => object('device:phone-1@mesh-mac') != null, 'the phone')
    await until(() => banners().length === 0, 'the note gone')
  })

  it('U9 says a first read that failed in the middle, and reads again', async () => {
    const app = open({ status: 500, body: { error: 'Locked' } })
    const retry = await screen.findByRole('button', { name: /retry/i })
    screen.getByText(/The topology could not be read/i)
    assert.equal(screen.queryByRole('group', { name: 'Topology map' }), null)
    app.node.set(TOPOLOGY_PATH, topology())
    fireEvent.click(retry)
    await map()
    await until(() => screen.queryByText(/could not be read/i) == null)
  })

  it('U9 offers to pair a node while there is only a master', async () => {
    const lone: Topology = {
      master: topologyMaster(),
      nodes: [],
      accounts: [],
      pools: [],
      vms: [],
      hidden: [],
    }
    const app = open(
      lone,
      { devices: [] },
      {
        [NODE_PATH]: nodeInfo(),
        'POST /api/v2/nodes': workerNode(),
      },
    )
    await map()
    await screen.findByText('Only the master so far')
    assert.equal(objects().length, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    const type = (label: string, value: string): void => {
      fireEvent.change(within(sheet).getByLabelText(label), {
        target: { value },
      })
    }
    type('Address and port', '192.0.2.20:9310')
    type('Pairing key', 'mason1:example')
    // Paired, it is on the map at once and the note goes.
    app.node.set(TOPOLOGY_PATH, topology())
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pair node' }))
    await until(
      () => screen.queryByText('Only the master so far') == null,
      'the note gone',
      4000,
    )
    assert(objects().length > 1)
  })

  it('U9 keeps the sheet and what was typed when something joins the map meanwhile', async () => {
    const lone = topology({
      nodes: [],
      accounts: [],
      pools: [],
      vms: [],
      hidden: [],
    })
    const app = open(lone, { devices: [] }, { [NODE_PATH]: nodeInfo() })
    const canvas = await map()
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const field = within(
      await screen.findByRole('dialog', { name: 'Pair a node' }),
    ).getByLabelText<HTMLInputElement>('Address and port')
    fireEvent.change(field, { target: { value: '192.0.2.20:9310' } })
    app.node.set(DEVICES, { devices: devices() })
    act(() => app.send('device.added'))
    await until(
      () =>
        objects().length > 1 &&
        screen.queryByText('Only the master so far') == null,
      'the empty state gone',
      4000,
    )
    assert(field.isConnected)
    assert.equal(field.value, '192.0.2.20:9310')
    press('Cancel')
    press('Discard')
    await until(
      () => screen.queryByRole('dialog', { name: 'Pair a node' }) == null,
      'the sheet closed',
    )
    assert(document.activeElement === canvas, 'its button is gone')
  })

  it('U9 gives the map the focus once the node paired from its empty state is drawn', async () => {
    const lone = topology({
      nodes: [],
      accounts: [],
      pools: [],
      vms: [],
      hidden: [],
    })
    const app = open(
      lone,
      { devices: [] },
      {
        [NODE_PATH]: nodeInfo(),
        'POST /api/v2/nodes': { status: 201, body: { name: 'example-linux' } },
      },
    )
    const canvas = await map()
    const opener = await screen.findByRole('button', { name: 'Pair a node' })
    opener.focus()
    fireEvent.click(opener)
    const sheet = within(
      await screen.findByRole('dialog', { name: 'Pair a node' }),
    )
    const type = (label: string, value: string): boolean =>
      fireEvent.change(sheet.getByLabelText(label), { target: { value } })
    type('Address and port', '192.0.2.20:9310')
    type('Pairing key', 'mason1:abc')
    app.node.set(TOPOLOGY_PATH, topology())
    fireEvent.click(sheet.getByRole('button', { name: 'Pair node' }))
    await until(
      () => screen.queryByText('Only the master so far') == null,
      'the empty state gone',
      4000,
    )
    assert(objects().length > 1)
    assert(document.activeElement === canvas, 'its button is gone')
  })

  it('U9 folds a branch, counts what it hides, and follows what comes and goes', async () => {
    topologyTiming.pollMs = 30
    const app = open(topology(), { devices: [] })
    await map()
    const fold = (): HTMLElement =>
      document.querySelector<HTMLElement>('[data-fold="pool:example-build"]')!
    const face = (): string => fold().textContent!
    assert.deepEqual(
      [fold().getAttribute('aria-expanded'), face()],
      ['true', ''],
    )
    press('Hide what is under example-build')
    assert.deepEqual(
      [
        fold().getAttribute('aria-expanded'),
        face(),
        fold().getAttribute('aria-label'),
      ],
      ['false', '+2', 'Show the 2 under example-build'],
    )
    await until(() => object('vm:tm-1') == null, 'the VM gone into its pool')
    app.node.set(
      TOPOLOGY_PATH,
      topology({ vms: [topologyVm(), topologyVm({ id: 'tm-2' })] }),
    )
    await until(() => face().endsWith('+3'), 'one more counted')
    press('Show the 3 under example-build')
    await until(() => object('vm:tm-2') != null, 'the branch open')
    // The last one gone, there is nothing to fold.
    app.node.set(
      TOPOLOGY_PATH,
      topology({
        vms: [],
        pools: [{ ...topology().pools![0]!, machines: [] }],
      }),
    )
    await until(() => fold() == null, 'the button gone')
  })

  it('U9 hands on the focus of what leaves the map: a fold button’s to its object, an object’s to the map', async () => {
    topologyTiming.pollMs = 30
    const app = open(topology(), { devices: [] })
    const canvas = await map()
    const fold = (): HTMLElement | null =>
      document.querySelector<HTMLElement>('[data-fold="pool:example-build"]')
    object('vm:tm-1').focus()
    app.node.set(TOPOLOGY_PATH, topology({ vms: [] }))
    await until(() => object('vm:tm-1') == null, 'the VM gone')
    assert(document.activeElement === canvas)
    // Its object stays in the cluster, but folds away with the branch above it.
    const above = document.querySelector<HTMLElement>(
      '[data-fold="account:example-cloud"]',
    )!
    fold()!.focus()
    fireEvent.click(above)
    await until(() => fold() == null, 'the branch folded')
    assert(document.activeElement === canvas)
    fireEvent.click(above)
    await until(() => fold() != null, 'the branch open')
    fold()!.focus()
    app.node.set(
      TOPOLOGY_PATH,
      topology({
        vms: [],
        pools: [{ ...topology().pools![0]!, machines: [] }],
      }),
    )
    await until(() => fold() == null, 'the fold button gone')
    assert(document.activeElement === object('pool:example-build'))
  })

  it('U9 turns the map and keeps the choice', async () => {
    localStorage.setItem(DIRECTION_KEY, 'down')
    open()
    await map()
    const phoneAt = (): string =>
      object('device:phone-1@mesh-mac').style.transform
    const before = phoneAt()
    press('Turn the map left to right')
    assert.equal(localStorage.getItem(DIRECTION_KEY), 'across')
    const turn = screen.getByRole('button', {
      name: 'Turn the map top to bottom',
    })
    // Its glyph is turned by this, and the map's other buttons never are.
    assert.deepEqual(
      [...document.querySelectorAll('.m-topology__tools [data-across]')],
      [turn],
    )
    await until(() => phoneAt() !== before, 'the phone moved')
    cleanup()
    open()
    await map()
    screen.getByRole('button', { name: 'Turn the map top to bottom' })
  })

  it('U9 zooms by its buttons and keys to the limits, and fits', async () => {
    open()
    const canvas = await map()
    await settled()
    const scale = (): number =>
      Number(/scale\(([\d.]+)\)/.exec(world().style.transform)![1])
    press('Fit the whole map')
    await wait(MOVE_MS + 100)
    const fitted = world().style.transform
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
    for (let n = 0; n < 16; n++) fireEvent.click(zoomIn)
    await until(() => scale() === 2.5, 'the closest')
    await until(() => zoomIn.getAttribute('aria-disabled') === 'true')
    press('Fit the whole map')
    await until(() => world().style.transform === fitted, 'fitted')
    assert.equal(zoomIn.getAttribute('aria-disabled'), null)
    for (let n = 0; n < 16; n++) fireEvent.keyDown(canvas, { key: '-' })
    await until(() => scale() === 0.05, 'the furthest')
    assert(
      world().hasAttribute('data-far') && world().hasAttribute('data-farther'),
    )
    fireEvent.keyDown(canvas, { key: '0' })
    await until(() => world().style.transform === fitted, 'fitted by 0')
    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    await until(() => world().style.transform !== fitted, 'panned')
    fireEvent.wheel(canvas, { deltaY: 100, clientX: 10, clientY: 10 })
    fireEvent.doubleClick(canvas, { clientX: 10, clientY: 10 })
    press('Zoom out')
    await wait(400)
  })

  it('U9 selects an object and lights its way up; Escape and the map let it go', async () => {
    open()
    const canvas = await map()
    const id = 'device:phone-1@mesh-mac'
    const lit = (): string[] =>
      [...document.querySelectorAll<SVGElement>('[data-lit]')].map(
        (line) => line.dataset.line!,
      )
    fireEvent.click(object(id))
    assert.equal(object(id).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(lit(), [
      'line:node:fp-mac',
      'line:tray:node:fp-mac:device',
    ])
    fireEvent.keyDown(canvas, { key: 'Escape' })
    assert.deepEqual(lit(), [])
    assert.equal(document.activeElement, object(id))
    fireEvent.click(object(id))
    fireEvent.click(canvas)
    assert.equal(object(id).getAttribute('aria-pressed'), 'false')
    // The click that ends a drag selects nothing.
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      button: 0,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, {
      pointerId: 1,
      buttons: 1,
      clientX: 40,
      clientY: 0,
    })
    fireEvent.pointerUp(window, { pointerId: 1 })
    fireEvent.click(object(id), { detail: 1 })
    assert.equal(object(id).getAttribute('aria-pressed'), 'false')
  })

  it('U9 shows its title in a phone’s top bar from the start', async () => {
    const wide = matchMedia(narrow)
    try {
      open()
      await map()
      const bar = document.querySelector('.m-topbar')!
      await until(() => bar.hasAttribute('data-scrolled'), 'the title shown')
      assert.equal(
        bar.querySelector('.m-topbar__title')!.textContent,
        'Topology',
      )
    } finally {
      wide()
    }
  })

  const LOAD = `${TOPOLOGY_PATH}/load`
  const hour = (): TopologyLoad => ({
    monitor: nodeReading(),
    history: nodeHour(),
  })
  const loads = (app: Harness): string[] =>
    app.node.requests
      .filter((request) => request.startsWith(`GET ${LOAD}?`))
      .map((request) => request.slice(`GET ${LOAD}?`.length))
  const pane = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.m-sidepane--right')
  const choose = (id: string): void => void fireEvent.click(object(id))
  /** What the open details hold, a heading or a fact's name at a time. */
  const sections = (): string[] =>
    [
      ...pane()!.querySelectorAll(
        '.m-sidepane__body :is(.m-callout, h3, .m-load, a.m-btn)',
      ),
    ].map((one) =>
      one.classList.contains('m-load')
        ? 'graph'
        : one.classList.contains('m-callout')
          ? 'warning'
          : one.textContent!,
    )
  const title = (): string => pane()!.querySelector('h2')!.textContent!

  it('U10 opens a node’s details: its sections in order, its load and its link', async () => {
    const app = open(topology(), undefined, { [LOAD]: hour() })
    await map()
    await settled()
    choose('node:fp-mac')
    const region = screen.getByRole('region', { name: 'example-mac' })
    assert(document.activeElement === region.querySelector('h2'))
    within(region.querySelector<HTMLElement>('header')!).getByText('Node')
    within(region.querySelector<HTMLElement>('header')!).getByText('Idle')
    // Until the hour is read, its skeleton, and a dash for each figure.
    within(region).getByRole('status', { name: 'Loading the last hour' })
    assert.equal(within(region).getAllByText('—').length, 3)
    await within(region).findByRole('img', { name: /^CPU 12%/ })
    await until(() => sections().includes('graph'), 'the graph')
    within(region).getByRole('group', { name: 'Show in the graph' })
    within(region).getByText('Still to do: Accept the Android SDK licences')
    assert.deepEqual(sections(), [
      'warning',
      'graph',
      'Details',
      'Devices (1)',
      'Browser pools (1)',
      'Open in Nodes',
    ])
    assert.equal(
      within(region)
        .getByRole('link', { name: 'Open in Nodes' })
        .getAttribute('href'),
      '/nodes#node-1',
    )
    assert.deepEqual(loads(app), ['node=fp-mac'])
  })

  it('U10 closes by Escape, Close and a press on the map, and gives the object the focus', async () => {
    open(topology(), undefined, { [LOAD]: hour() })
    const canvas = await map()
    const id = 'node:fp-mac'
    const closings: Array<[string, () => void]> = [
      [
        'Escape in the details',
        (): void =>
          void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
      ],
      [
        'Escape on the map',
        (): void => {
          act(() => canvas.focus())
          fireEvent.keyDown(canvas, { key: 'Escape' })
        },
      ],
      ['Close', (): void => press('Close')],
      ['a press on the map', (): void => void fireEvent.click(canvas)],
    ]
    for (const [what, close] of closings) {
      choose(id)
      assert(pane() != null, what)
      close()
      assert.equal(pane(), null, what)
      assert.equal(object(id).getAttribute('aria-pressed'), 'false', what)
      assert(document.activeElement === object(id), what)
    }
    // From one of the map's buttons too, which keeps its focus.
    choose(id)
    const fit = screen.getByRole('button', { name: 'Fit the whole map' })
    act(() => fit.focus())
    fireEvent.keyDown(fit, { key: 'Escape' })
    assert.equal(pane(), null)
    assert(document.activeElement === fit)
  })

  it('U10 ends the reading of a point with the first Escape, and closes with the next', async () => {
    open(topology(), undefined, { [LOAD]: hour() })
    await map()
    choose('node:fp-mac')
    const plot = await until(
      () => pane()!.querySelector('.m-load__plot') != null,
      'the graph',
    ).then(() => pane()!.querySelector<HTMLElement>('.m-load__plot')!)
    act(() => plot.focus())
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    assert(pane()!.querySelector('.m-load__box') != null, 'a point is read')
    fireEvent.keyDown(plot, { key: 'Escape' })
    assert(pane() != null, 'the details stay')
    fireEvent.keyDown(plot, { key: 'Escape' })
    assert.equal(pane(), null)
  })

  it('U10 reads a load only of what has one, every half minute while it shows', async () => {
    topologyTiming.loadMs = 40
    const app = open(topology(), undefined, { [LOAD]: hour() })
    await map()
    for (const id of [
      'account:example-cloud',
      'pool:example-build',
      'browsers:fp-mac',
      'device:phone-1@mesh-mac',
      'machine:22',
    ])
      choose(id)
    within(pane()!).getByText('No load figures: the machine is not up yet.')
    await wait(60)
    assert.deepEqual(loads(app), [])
    choose('master')
    await until(() => loads(app).length > 2, 'read again')
    assert.deepEqual([...new Set(loads(app))], ['master=1'])
    hide(true)
    await wait(60)
    const before = loads(app).length
    await wait(100)
    assert.equal(loads(app).length, before, 'none while hidden')
    hide(false)
    await until(() => loads(app).length > before, 'and again once shown')
    press('Close')
    await wait(60)
    const last = loads(app).length
    await wait(100)
    assert.equal(loads(app).length, last, 'none once closed')
  })

  it('U10 shows no figures of a node that goes offline, before its load is read again', async () => {
    const app = open(topology(), undefined, { [LOAD]: hour() })
    await map()
    choose('node:fp-mac')
    await within(pane()!).findByRole('img', { name: /^CPU 12%/ })
    const offline = workerNode({
      fingerprint: 'fp-mac',
      name: 'example-mac',
      meshName: 'mesh-mac',
      status: 'offline',
    })
    app.node.set(TOPOLOGY_PATH, topology({ nodes: [offline] }))
    act(() => app.invalidations.invalidate('status'))
    const figures = pane()!.querySelector<HTMLElement>('.m-details__figures')!
    await until(
      () => within(figures).queryAllByText('—').length === 3,
      'a dash for each',
      4000,
    )
    within(pane()!).getByText('No readings while the node is offline.')
    assert.deepEqual(loads(app), ['node=fp-mac'], 'not read again')
  })

  it('U10 says a load that could not be read, and reads it again on Retry', async () => {
    const app = open(topology(), undefined, {
      [LOAD]: { status: 500, body: { error: 'Locked' } },
    })
    await map()
    choose('vm:tm-1')
    const alert = await within(pane()!).findByRole('alert')
    assert.match(alert.textContent!, /Locked/)
    assert.equal(within(pane()!).getAllByText('—').length, 3)
    app.node.set(LOAD, hour())
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await within(pane()!).findByRole('img', { name: /^CPU 12%/ })
    assert.deepEqual(loads(app), ['vm=tm-1', 'vm=tm-1'])
  })

  it('U10 shows a lease and the next reservation by their holders’ names, or why not', async () => {
    topologyTiming.loadMs = 40
    const start = new Date()
    start.setHours(start.getHours() + 2)
    const held = phone({
      lease: { ...lease('sub-x'), label: 'example flow' },
      reservations: [
        {
          holder: 'sub-nobody',
          startsAt: start.toISOString(),
          expiresAt: new Date(start.getTime() + 45 * 60_000).toISOString(),
        },
      ],
    })
    let answer = (): void => undefined
    let refused = true
    const app = open(
      topology(),
      { devices: [held] },
      {
        [PRINCIPALS_PATH]: () =>
          new Promise<Response>((resolve) => {
            answer = (): void =>
              resolve(
                refused
                  ? Response.json({ error: 'Locked' }, { status: 500 })
                  : Response.json({ 'sub-x': 'Example Holder' }),
              )
          }),
      },
    )
    await map()
    choose('device:phone-1@mesh-mac')
    const body = within(pane()!)
    assert.equal(
      (
        await body.findAllByRole('status', {
          name: 'Loading the holder’s name',
        })
      ).length,
      2,
    )
    body.getByText('example flow')
    body.getByText(/ left · until \d\d:\d\d$/)
    body.getByText(/ for 45 m$/)
    assert.deepEqual(sections(), [
      'Current lease',
      'Details',
      'Upcoming reservation',
      'Open in Test devices',
    ])
    answer()
    await until(
      () => body.queryAllByText('Could not be read').length === 2,
      'both unread',
    )
    // It is asked for again by itself; one with no name is called what it is.
    refused = false
    await until(() => reads(app, PRINCIPALS_PATH) > 1, 'asked again')
    answer()
    await body.findByText('Example Holder')
    body.getByText('sub-nobody')
  })

  it('U10 shows an account’s own spend over everyone’s, once it is read', async () => {
    let answer = (_reply: Response): void => undefined
    open(topology(), undefined, {
      [CLOUD_BUDGET_PATH]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve
        }),
    })
    await map()
    choose('account:example-cloud')
    const body = within(pane()!)
    body.getByRole('status', { name: 'Loading the month’s spend' })
    await act(async () =>
      answer(
        Response.json({
          monthly: 200,
          spent: 80,
          byAccount: {
            'example-cloud': { total: 61.8, categories: {} },
          },
        }),
      ),
    )
    await body.findByText('$61.80 spent here this month')
    body.getByRole('img', { name: '40% of the monthly budget spent' })
    assert.deepEqual(sections(), [
      'Budget',
      'Details',
      'Browser pools (1)',
      'VM pools (1)',
      'Open in Cloud',
    ])
    cleanup()
    // An older master's has neither; one that could not be read says so.
    open(topology(), undefined, { [CLOUD_BUDGET_PATH]: { monthly: 200 } })
    await map()
    choose('account:example-cloud')
    await within(pane()!).findByText('$200 a month for all accounts')
    assert.equal(pane()!.querySelector('.m-progress'), null)
    cleanup()
    open()
    await map()
    choose('account:example-cloud')
    await within(pane()!).findByText('Could not be read')
  })

  it('U10 goes from object to object by its rows and its parent, and opens what is folded over one', async () => {
    open(topology(), undefined, { [LOAD]: hour() })
    await map()
    await settled()
    choose('browsers:fp-mac')
    assert.equal(title(), 'Browsers on example-mac')
    press('Hide what is under example-mac')
    await until(() => object('browsers:fp-mac') == null, 'folded')
    assert.equal(title(), 'Browsers on example-mac', 'its details stay')
    fireEvent.click(
      within(pane()!).getByRole('button', { name: 'example-mac' }),
    )
    assert.equal(title(), 'example-mac')
    assert.equal(object('node:fp-mac').getAttribute('aria-pressed'), 'true')
    // Focus was on the row, which went: it is on the title.
    fireEvent.click(
      within(pane()!).getByRole('button', { name: /^Example phone/ }),
    )
    assert.equal(title(), 'Example phone')
    const id = 'device:phone-1@mesh-mac'
    assert(object(id) != null, 'unfolded')
    assert.equal(object(id).getAttribute('aria-pressed'), 'true')
    press('Close')
    assert(document.activeElement === object(id))
  })

  it('U10 says an object that goes while its details are open, which stay', async () => {
    topologyTiming.pollMs = 40
    const app = open(topology(), undefined, { [LOAD]: hour() })
    await map()
    choose('vm:tm-1')
    await within(pane()!).findByRole('img', { name: /^CPU 12%/ })
    app.node.set(TOPOLOGY_PATH, topology({ vms: [] }))
    await within(pane()!).findByText('This is no longer in the cluster.')
    assert.equal(title(), 'example tests')
    within(pane()!).getByText('tm-1')
    assert.deepEqual(sections(), ['warning', 'Details'])
    // Its state's place stays in the head, empty, for the pill to fade out over.
    const state = pane()!.querySelector(
      '.m-sidepane__head > .m-resize--width:not(:first-child)',
    )
    assert.equal(state?.querySelector('.m-arrive')?.textContent, '')
    const seen = loads(app).length
    await wait(100)
    assert.equal(loads(app).length, seen)
    assert(pane() != null)
    press('Close')
    assert.equal(pane(), null)
    assert(document.activeElement === (await map()))
  })

  it('U10 gives a manager no link to another person’s VM, and no word of what it is for', async () => {
    const other = topologyVm({ id: 'tm-2', mine: false, purpose: undefined })
    open(
      topology({ vms: [topologyVm(), other] }),
      undefined,
      { [LOAD]: hour() },
      'manager',
    )
    await map()
    choose('vm:tm-2')
    assert.equal(title(), 'VM')
    await within(pane()!).findByRole('img', { name: /^CPU 12%/ })
    assert.equal(pane()!.querySelector('a'), null)
    choose('vm:tm-1')
    assert.equal(title(), 'example tests')
    within(pane()!).getByRole('link', { name: 'Open in VMs' })
  })

  /** Gives the details that size, on a map 800 px high with buttons 150 px high. */
  const sized = (size: { width: number; height: number }): (() => void) => {
    const heights = { 'm-topology': 800, 'm-topology__tools': 150 }
    const proto = window.HTMLElement.prototype
    const was = ['offsetWidth', 'offsetHeight'].map(
      (name) => [name, Object.getOwnPropertyDescriptor(proto, name)] as const,
    )
    for (const [name, value] of [
      ['offsetWidth', size.width],
      ['offsetHeight', size.height],
    ] as const)
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: HTMLElement): number {
          if (this.classList.contains('m-sidepane--right')) return value
          if (this.classList.contains('m-sidepane--left'))
            return name === 'offsetWidth' ? 272 : 800
          return name === 'offsetWidth'
            ? 0
            : (heights[this.className as keyof typeof heights] ?? 0)
        },
      })
    return (): void => {
      // Another suite may have left the page without them.
      for (const [name, old] of was)
        if (old == null) Reflect.deleteProperty(proto, name)
        else Object.defineProperty(proto, name, old)
    }
  }
  /** Where an object's middle is drawn, by the camera and its own place. */
  const middle = (id: string): { x: number; y: number } => {
    const numbers = (element: HTMLElement): number[] =>
      (element.style.transform.match(/-?\d[\d.e-]*/g) ?? []).map(Number)
    const [x = NaN, y = NaN, k = NaN] = numbers(world())
    // jsdom writes a second length of 0 by leaving it out.
    const [left = NaN, top = 0] = numbers(object(id))
    return { x: x + left * k, y: y + top * k }
  }

  /** Banners that reach `px` down over the map. */
  const reach = (px: number): void => {
    const over = document.querySelector<HTMLElement>('.m-fill__over')!
    over.querySelector('.m-banners')?.remove()
    const banners = document.createElement('div')
    banners.className = 'm-banners'
    banners.getBoundingClientRect = (): DOMRect =>
      new window.DOMRect(0, 0, 1200, px)
    over.append(banners)
    act(() => triggerResize(over, px))
  }

  it('U10 keeps the object in view beside the details, and over them on a phone', async () => {
    const restore = sized({ width: 900, height: 600 })
    try {
      open(topology(), undefined, { [LOAD]: hour() })
      await map()
      await settled()
      const far = objects()
        .map((one) => one.dataset.object!)
        .reduce((a, b) => (middle(a).x > middle(b).x ? a : b))
      assert(middle(far).x > 300)
      press('Fit the whole map')
      await wait(MOVE_MS + 100)
      const whole = world().style.transform
      choose(far)
      await wait(MOVE_MS + 100)
      assert(middle(far).x < 300, String(middle(far).x))
      // Nobody has panned or zoomed: closing them shows all of it again.
      press('Close')
      await wait(MOVE_MS + 100)
      assert.equal(world().style.transform, whole)
      // A view of the viewer's own stays.
      choose(far)
      press('Zoom out')
      await wait(MOVE_MS + 100)
      const at = world().style.transform
      press('Close')
      await wait(MOVE_MS + 100)
      assert.equal(world().style.transform, at)
      cleanup()
      const media = matchMedia(narrow)
      try {
        open(topology(), undefined, { [LOAD]: hour() })
        await map()
        await settled()
        const low = objects()
          .map((one) => one.dataset.object!)
          .reduce((a, b) => (middle(a).y > middle(b).y ? a : b))
        assert(middle(low).y > 200)
        choose(low)
        const room = document.querySelector<HTMLElement>('.m-topology')!
        // The map's buttons stand over the sheet.
        assert.equal(room.style.getPropertyValue('--m-details-sheet'), '600px')
        await wait(MOVE_MS + 100)
        assert(middle(low).y < 200, String(middle(low).y))
        assert(!room.hasAttribute('data-tight'))
        // Nor is there room for them under a banner, which the next object keeps clear of.
        reach(80)
        assert(room.hasAttribute('data-tight'))
        choose('master')
        await wait(MOVE_MS + 100)
        const { y } = middle('master')
        assert(
          y > 80 && y < 200,
          `${y}: ${object('master').style.transform} in ${world().style.transform}`,
        )
        press('Close')
        assert.equal(room.style.getPropertyValue('--m-details-sheet'), '0px')
      } finally {
        media()
      }
    } finally {
      restore()
    }
  })

  it('U10 makes room for a banner that comes after the map, until the viewer has moved it', async () => {
    open(topology(), { devices: [] })
    await map()
    await wait(MOVE_MS + 100)
    const fitted = world().style.transform
    reach(120)
    // It eases there.
    assert.equal(world().style.transform, fitted)
    await wait(MOVE_MS + 100)
    const beside = world().style.transform
    assert.notEqual(beside, fitted)
    reach(0)
    await wait(MOVE_MS + 100)
    assert.equal(world().style.transform, fitted)
  })

  it('U10 leaves a map the viewer has moved where it is when a banner comes', async () => {
    const moves: Array<[string, () => void]> = [
      ['zoom', (): void => press('Zoom in')],
      ['Fit', (): void => press('Fit the whole map')],
      [
        'turn',
        (): void =>
          press(
            screen.queryByRole('button', {
              name: 'Turn the map left to right',
            }) == null
              ? 'Turn the map top to bottom'
              : 'Turn the map left to right',
          ),
      ],
      ['fold', (): void => press('Hide what is under example-mac')],
      ['a choice', (): void => choose('master')],
      [
        'pan',
        (): void =>
          void fireEvent.keyDown(
            document.querySelector('.m-topology__canvas')!,
            {
              key: 'ArrowLeft',
            },
          ),
      ],
    ]
    for (const [what, move] of moves) {
      open(topology(), undefined, { [LOAD]: hour() })
      await map()
      await settled()
      move()
      await wait(MOVE_MS + 100)
      const at = world().style.transform
      reach(120)
      await wait(MOVE_MS + 100)
      assert.equal(world().style.transform, at, what)
      cleanup()
      localStorage.clear()
    }
  }).timeout(20_000)

  it('U9 opens for managers, and for nobody else', async () => {
    open(topology(), { devices: [] }, {}, 'manager')
    await map()
    for (const role of ['developer', 'tester'] as const) {
      cleanup()
      const app = open(topology(), { devices: [] }, {}, role)
      await wait(50)
      assert.equal(screen.queryByRole('group', { name: 'Topology map' }), null)
      assert.equal(reads(app, TOPOLOGY_PATH), 0)
    }
    cleanup()
    const host = renderApp({
      node: nodeInfo('host'),
      path: '/topology',
      replies: shellReplies('admin', 'host'),
    })
    await wait(50)
    assert.equal(screen.queryByRole('group', { name: 'Topology map' }), null)
    assert.equal(reads(host, TOPOLOGY_PATH), 0)
  })

  /** A window this wide, and what makes it another width. */
  const windowOf = (
    px: number,
  ): { resize: (px: number) => void; restore: () => void } => {
    let now = px
    const original = window.matchMedia
    const listeners = new Set<() => void>()
    window.matchMedia = (media: string): MediaQueryList =>
      ({
        media,
        get matches(): boolean {
          if (media.startsWith('(max-width: 46.49em)')) return now < 744
          const [, most] = /^\(max-width: ([\d.]+)em\)$/.exec(media) ?? []
          if (most != null) return now <= Number(most) * 16
          const [, least, unit] =
            /^\(min-width: ([\d.]+)(px|em)\)$/.exec(media) ?? []
          return (
            least != null && now >= Number(least) * (unit === 'em' ? 16 : 1)
          )
        },
        addEventListener: (_type: string, listener: () => void) =>
          listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) =>
          listeners.delete(listener),
      }) as unknown as MediaQueryList
    return {
      resize: (next): void =>
        act(() => {
          now = next
          for (const listener of [...listeners]) listener()
        }),
      restore: (): void => {
        window.matchMedia = original
      },
    }
  }
  /** Runs at a window width, and puts the window back. */
  const at = async (
    px: number,
    run: (size: ReturnType<typeof windowOf>) => Promise<void>,
  ): Promise<void> => {
    const size = windowOf(px)
    try {
      await run(size)
    } finally {
      cleanup()
      size.restore()
    }
  }
  const filters = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.m-sidepane--left')
  const opener = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.m-topology__open')
  const form = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-filters')!
  /** A group's choices, or a slider's, by its name. */
  const group = (name: string): HTMLElement =>
    within(form()).getByRole('group', { name })
  const tick = (name: RegExp | string, within_ = form()): void =>
    void fireEvent.click(within(within_).getByRole('checkbox', { name }))
  const flip = (name: string): void =>
    void fireEvent.click(within(form()).getByRole('switch', { name }))
  const note = (): string | undefined =>
    document.querySelector('.m-topology__note [role=status]')?.textContent ??
    undefined
  const drawn = (): string[] =>
    objects()
      .filter((one) => !one.inert)
      .map((one) => one.dataset.object!)
      .sort()
  const USED = [
    'account:example-cloud',
    'browsers:fp-mac',
    'device:web-1@mesh-mac',
    'device:web-3@mesh-browsers',
    'machine:21',
    'master',
    'node:fp-mac',
    'pool:example-browsers',
  ]

  it('U11 opens the filters with the page where there is room, leaving the focus, and shows their button only while they are closed', async () => {
    await at(1440, async () => {
      open()
      await map()
      assert(filters() != null)
      assert.equal(opener(), null)
      assert(!filters()!.contains(document.activeElement))
      within(filters()!).getByRole('heading', { name: 'Filters' })
      tick(/^In use/)
      tick(/^Offline/)
      press('Hide the filters')
      assert.equal(filters(), null)
      assert.equal(opener()!.textContent!.includes('Filters'), true)
      assert.equal(opener()!.getAttribute('aria-label'), 'Filters, 2 active')
      assert.equal(opener()!.hasAttribute('aria-haspopup'), false)
      assert(document.activeElement === opener(), 'the focus goes to it')
      fireEvent.click(opener()!)
      assert.equal(opener(), null)
      assert(document.activeElement === filters()!.querySelector('h2'))
      // What was asked for is still there.
      assert.equal(
        within(group('State')).getAllByRole('checkbox', { checked: true })
          .length,
        2,
      )
    })
    await at(999, async () => {
      open()
      await map()
      assert.equal(filters(), null)
      assert.equal(opener()!.getAttribute('aria-label'), 'Filters')
    })
  })

  it('U11 draws what matches with its parents, counts it over the map, and clears', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      const all = drawn()
      assert.equal(note(), undefined)
      tick(/^In use/)
      await until(() => drawn().length === USED.length, 'the rest leave')
      assert.deepEqual(drawn(), USED)
      assert.equal(note(), '3 of 16')
      press('Clear')
      assert(document.activeElement === (await map()), 'it has the focus')
      await until(() => drawn().length === all.length, 'all back')
      assert.equal(note(), undefined)
      // Nothing matching is said under the master, with a way back.
      const find = within(form()).getByRole('searchbox', {
        name: 'Find an object',
      })
      fireEvent.change(find, { target: { value: 'nothing like this' } })
      screen.getByRole('heading', { name: 'Nothing matches' })
      assert.equal(note(), undefined)
      await until(() => drawn().length === 1, 'the master alone')
      press('Clear filters')
      assert.equal((find as HTMLInputElement).value, '')
      assert.equal(screen.queryByText('Nothing matches'), null)
    })
  })

  it('U11 gives the map the focus when the last match leaves the cluster, and the note with it', async () => {
    topologyTiming.pollMs = 30
    await at(1440, async () => {
      const app = open(
        topology({ vms: [topologyVm({ purpose: 'a lone example' })] }),
      )
      const canvas = await map()
      fireEvent.change(
        within(form()).getByRole('searchbox', { name: 'Find an object' }),
        { target: { value: 'a lone example' } },
      )
      await until(() => note()?.startsWith('1 of') === true, 'the match')
      screen.getByRole('button', { name: 'Clear' }).focus()
      app.node.set(TOPOLOGY_PATH, topology({ vms: [] }))
      await screen.findByRole('heading', { name: 'Nothing matches' })
      assert(document.activeElement === canvas)
    })
  })

  it('U11 shows a typed letter before the map follows, with the note that counts it', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      const leaving = (): number =>
        document.querySelectorAll('[data-object][inert]').length
      const find = within(form()).getByRole<HTMLInputElement>('searchbox', {
        name: 'Find an object',
      })
      // As in the browser, where no test waits for all that an event leads to.
      const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      scope.IS_REACT_ACT_ENVIRONMENT = false
      try {
        Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value',
        )!.set!.call(find, 'web-1')
        find.dispatchEvent(new window.Event('input', { bubbles: true }))
        await Promise.resolve()
        assert.equal(find.value, 'web-1')
        assert.equal(leaving(), 0)
        assert.equal(note(), undefined)
        for (let n = 0; n < 100 && note() == null; n++)
          await new Promise((resolve) => setTimeout(resolve, 10))
      } finally {
        scope.IS_REACT_ACT_ENVIRONMENT = true
      }
      assert.equal(note(), '1 of 16')
      assert(leaving() > 0)
    })
  })

  it('U11 counts nothing until the cluster is read', async () => {
    await at(1440, async () => {
      let answer = (): void => undefined
      const first = new Promise<Response>((resolve) => {
        answer = (): void => resolve(Response.json(topology()))
      })
      open(async () => await first)
      await screen.findByRole('status', { name: 'Loading the topology' })
      const counts = (): string[] =>
        [
          ...group('Show only').querySelectorAll(
            '.m-count .m-arrive:not([data-ghost])',
          ),
        ].map((one) => one.textContent!)
      assert.deepEqual([...new Set(counts())], [''])
      assert.equal(form().querySelector('[data-none]'), null, 'nor is any dim')
      answer()
      await until(() => counts()[0] === '1', 'the nodes counted')
      assert(form().querySelector('[data-none]') != null)
    })
  })

  it('U11 opens a folded branch down to a match while the filter is on, and folds it again after', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      const MAC = 'node:fp-mac'
      const PHONE = 'device:phone-1@mesh-mac'
      const button = (): HTMLElement =>
        document.querySelector<HTMLElement>(`[data-fold="${MAC}"]`)!
      const expanded = (): string | null =>
        button().getAttribute('aria-expanded')
      const search = (value: string): void =>
        void fireEvent.change(
          within(form()).getByRole('searchbox', { name: 'Find an object' }),
          { target: { value } },
        )
      const gone = async (): Promise<void> =>
        await until(() => !drawn().includes(PHONE), 'folded')
      fireEvent.click(button())
      await gone()
      search('example phone')
      assert.deepEqual(
        drawn().filter((id) => id === PHONE || id === MAC),
        [PHONE, MAC],
      )
      assert.equal(expanded(), 'true')
      assert.equal(note(), '1 of 16')
      // Its button still folds it, until something else is asked for.
      fireEvent.click(button())
      assert.equal(expanded(), 'false')
      await gone()
      search('example phon')
      assert(drawn().includes(PHONE))
      press('Clear')
      assert.equal(expanded(), 'false')
      await gone()
      // Kept faint, the rest of the branch shows too.
      flip('Keep the rest, faint')
      search('example phone')
      assert(drawn().includes(PHONE))
      assert.equal(expanded(), 'true')
    })
  })

  it('U11 keeps the rest faint, and spotlights the selection’s family, moving nothing', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      const faint = (): string[] =>
        drawn().filter((id) => object(id).hasAttribute('data-faint'))
      const places = (): string[] => objects().map((one) => one.style.transform)
      const all = drawn()
      const before = places()
      flip('Keep the rest, faint')
      assert.deepEqual(faint(), [])
      tick(/^In use/)
      assert.deepEqual(
        faint(),
        all.filter((id) => !USED.includes(id)),
      )
      const tray = document.querySelector(
        '[data-tray="tray:node:fp-mac:device"]',
      )!
      assert(tray.hasAttribute('data-faint'), 'a tray of faint ones too')
      const line = document.querySelector('[data-line="line:node:fp-host"]')!
      assert(line.hasAttribute('data-faint'), 'and a line to one')
      await wait(MOVE_MS + 100)
      assert.deepEqual(places(), before)
      // A search for nothing leaves the count to say so.
      tick(/^In use/)
      const find = within(form()).getByRole('searchbox', {
        name: 'Find an object',
      })
      fireEvent.change(find, { target: { value: 'nothing like this' } })
      assert.equal(note(), '0 of 16')
      assert.equal(screen.queryByText('Nothing matches'), null)
      fireEvent.change(find, { target: { value: '' } })
      flip('Keep the rest, faint')
      flip('Spotlight the selection')
      assert.deepEqual(faint(), [], 'nothing is selected')
      choose('node:fp-mac')
      assert.deepEqual(
        drawn().filter((id) => !faint().includes(id)),
        [
          'browsers:fp-mac',
          'device:phone-1@mesh-mac',
          'device:web-1@mesh-mac',
          'master',
          'node:fp-mac',
        ],
      )
      press('Close')
      assert.deepEqual(faint(), [])
    })
  })

  it('U11 writes under an object the lines that are on, each under the one before', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      const lines = (id = 'node:fp-mac'): Array<[string, string]> =>
        [...object(id).querySelectorAll<HTMLElement>('.m-topology__line')].map(
          (line): [string, string] => [line.style.transform, line.textContent!],
        )
      assert.deepEqual(lines(), [
        ['translateY(0px)', 'macOS 15.1 arm64'],
        ['translateY(16px)', 'CPU 12%'],
      ])
      press('Labels')
      tick('State in words', group('Labels'))
      tick('Address', group('Labels'))
      assert.deepEqual(lines(), [
        ['translateY(0px)', 'Idle'],
        ['translateY(16px)', 'macOS 15.1 arm64'],
        ['translateY(32px)', 'CPU 12%'],
        ['translateY(48px)', '192.168.1.20'],
      ])
      tick('System, model or count', group('Labels'))
      tick('CPU load', group('Labels'))
      assert.deepEqual(
        lines().map(([, text]) => text),
        ['Idle', '192.168.1.20'],
      )
    })
  })

  it('U11 offers each group’s choices with their counts, a search and all or none for the long ones', async () => {
    topologyTiming.pollMs = 40
    await at(1440, async () => {
      const app = open()
      await map()
      await settled()
      const head = (name: string): HTMLElement =>
        within(form()).getByRole('button', { name })
      const opened = [
        'Show only',
        'State',
        'Device type',
        'Node',
        'Node platform',
        'Pools run on',
        'Labels',
      ].filter((name) => head(name).getAttribute('aria-expanded') === 'true')
      assert.deepEqual(opened, ['Show only', 'State', 'Device type'])
      press('Node')
      const names = (name: string): string[] =>
        within(group(name))
          .queryAllByRole('checkbox')
          .map((box) => box.closest('label')!.textContent!)
      assert.deepEqual(names('Node'), [
        'example-host 1',
        'example-mac 4',
        'example-master 1',
      ])
      const search = within(form()).getByRole('searchbox', {
        name: 'Search node',
      })
      fireEvent.change(search, { target: { value: 'MAC' } })
      await until(() => names('Node').length === 1, 'the rest collapse')
      // All of those found, then none of any.
      press('Select all: node')
      await until(() => note() === '4 of 16', 'one node')
      fireEvent.change(search, { target: { value: '' } })
      await until(() => names('Node').length === 3, 'all offered')
      press('Select none: node')
      assert.equal(note(), undefined)
      // What another group leaves none of stays, dimmed.
      tick(/^Offline/)
      const phones = within(group('Device type'))
        .getByRole('checkbox', { name: /^iOS device/ })
        .closest('.m-filters__option')!
      assert(phones.hasAttribute('data-none'))
      tick(/^Offline/)
      assert(!phones.hasAttribute('data-none'))
      // One that leaves the cluster leaves its group, and a group with none the form.
      app.node.set(TOPOLOGY_PATH, topology({ pools: [], vms: [], nodes: [] }))
      app.node.set(DEVICES, { devices: [] })
      await until(
        () =>
          within(form()).queryByRole('button', { name: 'Node platform' }) ==
          null,
        'no platforms left',
      )
    })
  })

  it('U11 hides what is not there for good, and counts without it', async () => {
    await at(1440, async () => {
      open()
      await map()
      await settled()
      flip('Temporary VMs and browsers')
      await until(() => object('vm:tm-1') == null, 'gone')
      assert(object('pool:example-build') != null)
      tick(/^Devices/)
      assert.match(note()!, /^2 of 9$/)
    })
  })

  it('U11 keeps Layout and the map’s own button one setting, and turns the wheel with Scrolling', async () => {
    await at(1440, async () => {
      open()
      const canvas = await map()
      await settled()
      const pressed = (name: string): string =>
        within(group(name)).getByRole('button', { pressed: true }).textContent!
      const choice = (name: string, of: string): void =>
        void fireEvent.click(within(group(of)).getByRole('button', { name }))
      choice('Top to bottom', 'Layout')
      assert.equal(pressed('Layout'), 'Top to bottom')
      assert.equal(localStorage.getItem(DIRECTION_KEY), 'down')
      press('Turn the map left to right')
      assert.equal(pressed('Layout'), 'Left to right')
      assert.equal(localStorage.getItem(DIRECTION_KEY), 'across')
      await wait(MOVE_MS + 100)
      assert.equal(pressed('Scrolling'), 'Auto')
      const zooms = async (): Promise<boolean> => {
        const scale = (): string =>
          /scale\((.+)\)/.exec(world().style.transform)![1]!
        const was = scale()
        fireEvent.wheel(canvas, { deltaY: -100, clientX: 600, clientY: 400 })
        await wait(60)
        return scale() !== was
      }
      assert.equal(await zooms(), true)
      choice('Pans', 'Scrolling')
      assert.equal(await zooms(), false)
      choice('Zooms', 'Scrolling')
      assert.equal(await zooms(), true)
    })
  })

  it('U11 keeps one pane where there is no room for two, and both where there is', async () => {
    await at(999, async () => {
      open(topology(), undefined, { [LOAD]: hour() })
      await map()
      fireEvent.click(opener()!)
      assert(filters() != null)
      choose('node:fp-mac')
      assert.equal(filters(), null, 'the details close the filters')
      assert(pane() != null)
      assert(document.activeElement === pane()!.querySelector('h2'))
      fireEvent.click(opener()!)
      assert(filters() != null)
      assert.equal(pane(), null, 'and these the details')
      assert(document.activeElement === filters()!.querySelector('h2'))
    })
    await at(1000, async (size) => {
      open(topology(), undefined, { [LOAD]: hour() })
      await map()
      choose('node:fp-mac')
      assert(filters() != null && pane() != null)
      // Narrower than both need, the details stay.
      size.resize(999)
      assert.equal(filters(), null)
      assert(pane() != null)
      size.resize(1440)
      assert.equal(filters(), null, 'they do not come back by themselves')
    })
  })

  it('U11 fits the map beside the pane that takes the other’s place', async () => {
    await at(999, async () => {
      const restore = sized({ width: 368, height: 800 })
      try {
        open(topology(), undefined, { [LOAD]: hour() })
        await map()
        await settled()
        const xs = (): number[] => drawn().map((id) => middle(id).x)
        fireEvent.click(opener()!)
        await wait(MOVE_MS + 100)
        const beside = world().style.transform
        assert(Math.min(...xs()) > 272)
        choose('device:phone-1@mesh-mac')
        await wait(MOVE_MS + 100)
        assert(Math.max(...xs()) < 1200 - 368, 'all of it beside the details')
        fireEvent.click(opener()!)
        await wait(MOVE_MS + 100)
        assert.equal(world().style.transform, beside)
      } finally {
        restore()
      }
    })
  })

  it('U11 never turns the pane into a sheet nobody opened', async () => {
    await at(1440, async (size) => {
      open()
      await map()
      size.resize(900)
      assert(filters() != null, 'alone, they stay')
      size.resize(390)
      assert.equal(filters(), null)
      assert.equal(screen.queryByRole('dialog'), null)
      size.resize(1440)
      assert.equal(filters(), null)
    })
  })

  it('U11 is a sheet on a phone, which says how many it shows and clears', async () => {
    await at(390, async () => {
      open()
      await map()
      await settled()
      assert.equal(opener()!.getAttribute('aria-haspopup'), 'dialog')
      assert(!opener()!.textContent!.includes('Filters'), 'the icon alone')
      act(() => opener()!.focus())
      fireEvent.click(opener()!)
      const sheet = screen.getByRole('dialog', { name: 'Filters' })
      // No field takes the focus, which would bring the keyboard up.
      assert(
        document.activeElement ===
          within(group('Layout')).getByRole('button', { pressed: true }),
      )
      const button = (name: string): HTMLElement =>
        within(sheet).getByRole('button', { name })
      button('Show 16')
      assert.equal(
        button('Clear filters').getAttribute('aria-disabled'),
        'true',
      )
      fireEvent.click(button('Clear filters'))
      tick(/^In use/)
      await until(
        () => within(sheet).queryByRole('button', { name: 'Show 3' }) != null,
        'how many',
      )
      fireEvent.click(button('Clear filters'))
      assert.equal(note(), undefined)
      tick(/^In use/)
      fireEvent.click(
        await within(sheet).findByRole('button', { name: 'Show 3' }),
      )
      assert.equal(screen.queryByRole('dialog'), null)
      assert(document.activeElement === opener())
      assert.equal(note(), '3 of 16')
    })
  })

  it('U11 fits the map beside filters that opened with it, and again under a banner that comes after', async () => {
    await at(1440, async () => {
      const restore = sized({ width: 368, height: 800 })
      try {
        open()
        await map()
        await settled()
        /** The camera: where the map's corner is, and its zoom. */
        const camera = (): number[] =>
          (world().style.transform.match(/-?\d[\d.e-]*/g) ?? []).map(Number)
        const leftmost = (): number =>
          Math.min(...drawn().map((id) => middle(id).x))
        const fitted = camera()
        assert(leftmost() > 272, `${leftmost()} is beside the filters`)
        reach(300)
        await wait(MOVE_MS + 100)
        const under = camera()
        assert.notDeepEqual(under, fitted, 'nobody has moved it: it makes room')
        assert(leftmost() > 272, `${leftmost()} is still beside them`)
        assert(
          drawn().every((id) => middle(id).y > 300),
          'all of it is under the banner',
        )
        // Once the viewer has moved it, the next moves nothing.
        press('Zoom out')
        await wait(MOVE_MS + 100)
        const theirs = camera()
        reach(100)
        await wait(MOVE_MS + 100)
        assert.deepEqual(camera(), theirs)
      } finally {
        restore()
      }
    })
  })
})
