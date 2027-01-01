import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach } from 'mocha'
import { NODE_PATH } from '../../../shared/api/node.js'
import {
  CLOUD_BUDGET_PATH,
  TOPOLOGY_PATH,
  type Topology,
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
import { workerNode } from '../../test/nodes.js'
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
})
