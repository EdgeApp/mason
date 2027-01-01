import assert from 'node:assert/strict'
import { afterEach, beforeEach } from 'mocha'
import { matchMedia } from '../../test/render.js'
import { buildPool, devices, topology } from '../../test/topology.js'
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

  /** A stage in a window of 1200 by 800, showing those objects. */
  function staged(first: MapObject[]): {
    stage: Stage
    world: HTMLElement
    show: (next: MapObject[], direction?: Direction) => void
    element: (id: string) => HTMLElement
  } {
    const canvas = document.createElement('div')
    for (const [name, size] of [
      ['clientWidth', 1200],
      ['clientHeight', 800],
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
