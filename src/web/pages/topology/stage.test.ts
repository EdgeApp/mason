import assert from 'node:assert/strict'
import { afterEach, beforeEach } from 'mocha'
import { matchMedia } from '../../test/render.js'
import { buildPool, devices, topology } from '../../test/topology.js'
import { onScreen } from './camera.js'
import { layOut, type Direction } from './layout.js'
import { mapObjects, type MapObject } from './model.js'
import { MOVE_MS } from './move.js'
import { Stage } from './stage.js'

const objects = (fields: Parameters<typeof topology>[0] = {}): MapObject[] =>
  mapObjects({ topology: topology(fields), devices: devices() })

describe('The map’s stage', () => {
  let restore: Array<() => void> = []
  let now = 0
  /** Draws the frame asked for, if any, at that time. */
  let frame: (at: number) => void = () => undefined
  beforeEach(() => {
    now = 0
    let asked: FrameRequestCallback | undefined
    const real = Object.getOwnPropertyDescriptor(
      globalThis,
      'requestAnimationFrame',
    )!
    const clock = performance.now
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      value: (callback: FrameRequestCallback): number => {
        asked = callback
        return 1
      },
    })
    performance.now = (): number => now
    frame = (at): void => {
      now = at
      const draw = asked
      asked = undefined
      draw?.(at)
    }
    restore.push(() => {
      Object.defineProperty(globalThis, 'requestAnimationFrame', real)
      performance.now = clock
    })
  })
  afterEach(() => {
    for (const undo of restore) undo()
    restore = []
  })

  /** A stage in a window of 1200 by 800, or another size, showing those objects. */
  function staged(
    first: MapObject[],
    [width, height]: [number, number] = [1200, 800],
  ): {
    stage: Stage
    world: HTMLElement
    show: (next: MapObject[], direction?: Direction) => void
    element: (id: string) => HTMLElement
  } {
    const canvas = document.createElement('div')
    for (const [name, size] of [
      ['clientWidth', width],
      ['clientHeight', height],
    ] as const)
      Object.defineProperty(canvas, name, { value: size })
    const world = document.createElement('div')
    const dots = document.createElement('div')
    canvas.append(dots, world)
    document.body.append(canvas)
    const stage = new Stage()
    const unmount = stage.mount({ canvas, world, dots })
    restore.push(() => {
      unmount()
      canvas.remove()
    })
    const held = new Map<string, HTMLElement>()
    const show = (next: MapObject[], direction: Direction = 'down'): void => {
      const layout = layOut(next, new Set(), direction)
      for (const id of layout.boxes.keys()) {
        if (held.has(id)) continue
        const element = document.createElement('div')
        element.dataset.object = id
        world.append(element)
        held.set(id, element)
        stage.hold(id, element)
      }
      stage.show(layout, { instant: now === 0 })
    }
    show(first)
    stage.fit({ instant: true })
    frame(1)
    return { stage, world, show, element: (id) => held.get(id)! }
  }

  /** Less motion asked for, and the page's own animations counted. */
  function calmed(): Array<{ element: Element; done: () => void }> {
    restore.push(matchMedia((query) => query.includes('reduced-motion')))
    const proto = window.HTMLElement.prototype
    const faded: Array<{ element: Element; done: () => void }> = []
    Object.assign(proto, {
      animate(this: Element): Animation {
        const animation = { onfinish: null as (() => void) | null }
        faded.push({ element: this, done: () => animation.onfinish?.() })
        return animation as unknown as Animation
      },
      getAnimations: (): Animation[] => [],
    })
    restore.push(() => {
      for (const name of ['animate', 'getAnimations'])
        delete (proto as unknown as Record<string, unknown>)[name]
    })
    return faded
  }

  it('U9 starts the camera with the objects, however long the page took between', () => {
    const { stage, world, show } = staged(objects())
    show(objects({ nodes: [], vms: [] }))
    now += 60
    stage.fit()
    frame(1 + MOVE_MS)
    const there = world.style.transform
    frame(1 + 3 * MOVE_MS)
    assert.equal(world.style.transform, there)
  })

  it('U9 fades a line whose object stays, out as it moves into a tray and in as it leaves it', () => {
    const own = 'machine:21'
    const lone = objects().filter(({ parent }) => parent !== own)
    const device = objects().find(({ kind }) => kind === 'device')!
    const busy = [...lone, { ...device, id: 'device:own', parent: own }]
    const { stage, show } = staged(busy)
    const line = document.createElement('div')
    const id = `line:${own}`
    stage.hold(id, line)
    show(busy)
    const gone: string[] = []
    stage.onGone = (ids): void => {
      gone.push(...ids)
    }
    const at = (ms: number): number => {
      frame(ms)
      return Number(line.style.opacity)
    }
    frame(1000)
    show(lone)
    const leaving = [at(1100), at(1200)]
    assert(leaving[0]! < 1 && leaving[1]! < leaving[0]! && leaving[1]! > 0)
    // Its device back before it has gone, it comes back from there.
    show(busy)
    assert(at(1210) >= leaving[1]!)
    assert.equal(at(1200 + 2 * MOVE_MS), 1)
    assert(!gone.includes(id))
    now = 3000
    show(lone)
    at(3000 + MOVE_MS)
    at(3001 + MOVE_MS)
    assert(gone.includes(id))
    now = 5000
    show(busy)
    assert(at(5001) < 0.1, 'it fades in')
    assert.equal(at(5000 + 2 * MOVE_MS), 1)
  })

  it('U9 eases how far a large name may grow', () => {
    const near = buildPool({ name: 'pool' })
    const { stage, show } = staged(
      objects({ pools: [near, buildPool({ name: 'example-long-name' })] }),
    )
    const name = document.createElement('span')
    stage.holdName('pool:pool', name)
    const drawn = (): number =>
      Number(/scale\(([\d.]+)\)/.exec(name.style.transform)?.[1] ?? 1)
    stage.zoom(0.05 / stage.camera.k)
    stage.fit()
    frame(1000)
    stage.zoom(0.4 / stage.camera.k)
    frame(1001)
    const before = drawn()
    assert(before > 1)
    // The long name gone, the short one has more room: it takes it in steps.
    show(objects({ pools: [near] }))
    const sizes = [before]
    for (let at = 1001; at <= 1020 + MOVE_MS; at += 10) {
      frame(at)
      sizes.push(drawn())
    }
    assert(sizes.at(-1)! > before * 1.3)
    for (const [n, size] of sizes.slice(1).entries()) {
      assert(size >= sizes[n]!)
      assert(size - sizes[n]! < 0.15, `${sizes[n]} to ${size}`)
    }
  })

  /** What the map's objects take of the window, once it is at rest. */
  const extent = (
    stage: Stage,
    shown: MapObject[],
    direction: Direction = 'down',
  ): { left: number; top: number; right: number; bottom: number } => {
    frame(now + 1)
    frame(now + 2 * MOVE_MS)
    const { bounds } = layOut(shown, new Set(), direction)
    const { x, y, w, h } = onScreen(bounds, stage.camera)
    return { left: x, top: y, right: x + w, bottom: y + h }
  }

  it('U10 fits the map under the banners while they leave it a usable height, and behind them when not', () => {
    const shown = objects()
    const phone = staged(shown, [390, 720])
    phone.stage.bannersReach = (): number => 400
    phone.stage.fit()
    assert(extent(phone.stage, shown).top >= 400, 'more than half, and room')
    phone.stage.bannersReach = (): number => 500
    phone.stage.fit()
    assert(extent(phone.stage, shown).top < 400, 'no room under them')
    const sideways = staged(shown, [800, 280])
    sideways.stage.bannersReach = (): number => 130
    sideways.stage.fit()
    assert(extent(sideways.stage, shown).top >= 130)
    sideways.stage.bannersReach = (): number => 150
    sideways.stage.fit()
    assert(extent(sideways.stage, shown).top < 130)
  })

  it('U9 stands a narrow map beside the floating buttons only where it would lie under them', () => {
    const shown = objects()
    const { stage } = staged(shown, [390, 720])
    stage.toolsCorner = (): { w: number; h: number } => ({ w: 56, h: 0 })
    stage.fit()
    const free = extent(stage, shown)
    assert(free.left < 56)
    stage.toolsCorner = (): { w: number; h: number } => ({ w: 56, h: 700 })
    stage.fit()
    const beside = extent(stage, shown)
    assert(beside.left >= 56, `${beside.left}`)
    assert(beside.right <= 390)
  })

  it('U10 fits the map beside what is open as a pane closes or gives way, until the viewer pans or zooms', () => {
    const shown = objects()
    const filters = { top: 0, right: 0, bottom: 0, left: 272 }
    const details = { top: 0, right: 368, bottom: 0, left: 0 }
    const neither = { top: 0, right: 0, bottom: 0, left: 0 }
    const { stage } = staged(shown, [768, 900])
    const whole = (insets: typeof filters, what: string): void => {
      const { left, top, right, bottom } = extent(stage, shown)
      assert(left >= insets.left && right <= 768 - insets.right, what)
      assert(top >= 0 && bottom <= 900, what)
    }
    const id = 'vm:tm-1'
    stage.cover(filters)
    whole(filters, 'the filters open')
    stage.cover(details, id)
    stage.choose(id)
    whole(details, 'the details in their place')
    stage.cover(filters)
    whole(filters, 'the filters in theirs')
    stage.cover(neither)
    whole(neither, 'neither')
    // Opened alone, the details move the map no further than the object needs.
    const { k } = stage.camera
    stage.cover(details, id)
    stage.choose(id)
    extent(stage, shown)
    assert.equal(stage.camera.k, k)
    stage.cover(neither)
    whole(neither, 'and closed')
    // The viewer's own view stays, until the map is fitted again.
    for (const move of [
      (): void => stage.pan(-40, 10),
      (): void => stage.zoom(1.3),
    ]) {
      move()
      extent(stage, shown)
      const at = { ...stage.camera }
      stage.cover(filters)
      extent(stage, shown)
      stage.cover(neither)
      extent(stage, shown)
      assert.deepEqual(stage.camera, at)
      stage.fit()
      stage.cover(filters)
      whole(filters, 'fitted again')
      stage.cover(neither)
    }
  })

  it('U10 follows the banners that go along with a pane, and no others once an object was chosen', () => {
    const shown = objects()
    const { stage } = staged(shown, [768, 900])
    stage.cover({ top: 0, right: 0, bottom: 0, left: 272 })
    stage.cover({ top: 0, right: 368, bottom: 0, left: 0 }, 'master')
    stage.choose('master')
    stage.bannersReach = (): number => 500
    frame(now + 50)
    stage.bannersMoved()
    assert(extent(stage, shown).top >= 500)
    // A page that stood still draws the end of their way late.
    frame(now + 2000)
    stage.bannersReach = (): number => 600
    stage.bannersMoved()
    assert(extent(stage, shown).top >= 600)
    for (let n = 0; n < 60; n++) frame(now + 16)
    const at = { ...stage.camera }
    stage.bannersReach = (): number => 300
    stage.bannersMoved()
    extent(stage, shown)
    assert.deepEqual(stage.camera, at)
  })

  it('U10 puts a chosen object in the strip between the banners and the sheet, at its top when it does not fit, and keeps it there', () => {
    const shown = objects()
    const boxes = layOut(shown, new Set(), 'down').boxes
    const SHEET = 400
    const id = 'vm:tm-1'
    /** Where the object stands on a phone whose banners reach so far down, its sheet open. */
    const at = (stage: Stage): { top: number; bottom: number } => {
      extent(stage, shown)
      const { y, h } = onScreen(boxes.get(id)!, stage.camera)
      return { top: y, bottom: y + h }
    }
    const opened = (reach: number): Stage => {
      const { stage } = staged(shown, [390, 720])
      stage.bannersReach = (): number => reach
      // No buttons under them.
      stage.besideButtons = (): {
        top: number
        left: number
        right: number
      } => ({
        top: stage.bannersReach(),
        left: 0,
        right: 0,
      })
      stage.fit()
      stage.cover({ top: 0, right: 0, bottom: SHEET, left: 0 }, id)
      stage.choose(id)
      return stage
    }
    const { h } = onScreen(boxes.get(id)!, opened(0).camera)
    // Two pixels to spare, where the map itself has the banners' share too.
    const strip = 720 - SHEET - h - 2
    const snug = at(opened(strip))
    assert(snug.top >= strip, `${snug.top} is under ${strip}`)
    assert(snug.bottom <= 720 - SHEET, `${snug.bottom}`)
    // One too tall for it stands at its top, its lower end under the sheet.
    const tall = opened(strip + 4)
    const large = at(tall)
    assert(Math.abs(large.top - strip - 4) < 0.02, `${large.top}`)
    assert(large.bottom > 720 - SHEET)
    // It is left there.
    const there = { ...tall.camera }
    tall.bannersMoved()
    tall.choose(id)
    at(tall)
    assert.deepEqual(tall.camera, there)
    // Where next to nothing of it would show it is in view behind the banners.
    const low = at(opened(720 - SHEET - 10))
    assert(low.top < 720 - SHEET - 10 && low.bottom <= 720 - SHEET)

    // The buttons under the banners leave it the place between them.
    const { w } = onScreen(boxes.get(id)!, opened(0).camera)
    const { stage: beside } = staged(shown, [390, 720])
    beside.bannersReach = (): number => strip + 44
    const between = { top: strip, left: 56, right: 390 - 56 - w - 2 }
    beside.besideButtons = (): typeof between => between
    beside.fit()
    beside.cover({ top: 0, right: 0, bottom: SHEET, left: 0 }, id)
    beside.choose(id)
    const put = at(beside)
    assert(put.top >= strip && put.bottom <= 720 - SHEET)
    const { x } = onScreen(boxes.get(id)!, beside.camera)
    assert(x >= 56 && x + w <= 390 - between.right, `${x}`)
    // So they do to one too tall for it, which has none under them.
    between.top += 4
    beside.choose(id)
    const higher = at(beside)
    assert(Math.abs(higher.top - strip - 4) < 0.02, `${higher.top}`)

    // Banners that come while it is open move it only as far as that takes.
    const stage = opened(0)
    at(stage)
    stage.bannersReach = (): number => strip
    stage.bannersMoved()
    const kept = at(stage)
    assert(kept.top >= strip && kept.bottom <= 720 - SHEET)
    stage.bannersReach = (): number => 0
    const held = { ...stage.camera }
    stage.bannersMoved()
    at(stage)
    assert.deepEqual(stage.camera, held, 'and none that go')
    // Nor any once the viewer has moved the map, or closed the details.
    for (const leave of [
      (): void => stage.pan(0, -5),
      (): void => stage.cover({ top: 0, right: 0, bottom: SHEET + 1, left: 0 }),
    ]) {
      stage.choose(id)
      leave()
      at(stage)
      const left = { ...stage.camera }
      stage.bannersReach = (): number => strip
      stage.bannersMoved()
      at(stage)
      assert.deepEqual(stage.camera, left)
      stage.bannersReach = (): number => 0
    }
  })

  it('U9 cross-fades a turn for less motion, and a picture of the old map is all that fades out', () => {
    const faded = calmed()
    const { stage, world, show, element } = staged(objects({ vms: [] }))
    const id = 'device:phone-1@mesh-mac'
    const at = element(id).style.transform
    const from = world.style.transform
    show(objects(), 'across')
    stage.fit()
    const [was, ...more] =
      document.querySelectorAll<HTMLElement>('.m-topology__was')
    assert.equal(more.length, 0, 'one picture for both')
    assert.equal(was!.getAttribute('aria-hidden'), 'true')
    assert.equal(was!.inert, true)
    const pictured = (one: string): HTMLElement =>
      was!.querySelector<HTMLElement>(`[data-object="${one}"]`)!
    assert.equal(was!.style.transform, from)
    assert.equal(pictured(id).style.transform, at)
    assert.equal(pictured('vm:tm-1').style.opacity, '0', 'not there before')
    // All of it is where it goes from the first frame on.
    frame(2)
    const turned = element(id).style.transform
    assert.notEqual(turned, at)
    assert.equal(element('vm:tm-1').style.opacity, '1')
    frame(2 + MOVE_MS)
    assert.equal(element(id).style.transform, turned)
    assert.deepEqual(
      faded.map((one) => one.element),
      [was, world],
    )
    for (const { done } of faded) done()
    assert.equal(document.querySelector('.m-topology__was'), null)
  })

  it('U9 keeps one picture while a key is held for less motion, of what the window shows, and none where nothing moves', () => {
    const faded = calmed()
    const { stage, world } = staged(objects())
    const pictures = (): HTMLElement[] => [
      ...document.querySelectorAll<HTMLElement>('.m-topology__was'),
    ]
    const shown = world.children.length
    const hold = (factor: number, times: number): void => {
      for (let n = 0; n < times; n++) {
        stage.zoom(factor, { eased: true })
        frame(now + 33)
        assert(pictures().length <= 1)
      }
    }
    hold(1.3, 6)
    assert.equal(pictures().length, 1)
    assert.equal(pictures()[0]!.children.length, shown, 'all was in view')
    for (const { done } of faded.splice(0)) done()
    assert.equal(pictures().length, 0)
    hold(1.3, 20)
    for (const { done } of faded.splice(0)) done()
    // At the end of the zoom another press changes nothing.
    hold(1.3, 3)
    assert.equal(pictures().length, 0)
    stage.pan(300, 0)
    frame(now + 33)
    stage.zoom(1 / 1.3, { eased: true })
    assert(pictures()[0]!.children.length < shown, 'only what is near')
  })

  it('U9 leaves what was fading as far as it was in the picture', () => {
    calmed()
    const { stage, world, element } = staged(objects())
    const target = element('master')
    target.style.opacity = '0.4'
    target.style.color = 'rgb(1, 2, 3)'
    world.getAnimations = (): Animation[] =>
      [
        { effect: { target, pseudoElement: null } },
        {
          effect: { target, pseudoElement: null },
          transitionProperty: 'color',
        },
        { effect: { target, pseudoElement: '::before' } },
        { effect: { target: document.body, pseudoElement: null } },
      ] as unknown as Animation[]
    stage.zoom(2, { eased: true })
    const copy = document.querySelector<HTMLElement>(
      '.m-topology__was [data-object="master"]',
    )!
    assert.equal(copy.style.color, 'rgb(1, 2, 3)')
    assert(copy.style.opacity !== '')
  })
})
