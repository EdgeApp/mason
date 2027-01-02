import assert from 'node:assert/strict'
import { afterEach } from 'mocha'
import {
  followGestures,
  keyGesture,
  Pointers,
  wheeled,
  wheelGesture,
  type Scrolling,
  type Wheeled,
  type WheelInput,
} from './gestures.js'

const wheel = (fields: Partial<WheelInput>): WheelInput => ({
  deltaX: 0,
  deltaY: 0,
  deltaMode: 0,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...fields,
})

describe('The map’s gestures', () => {
  afterEach(() => document.body.replaceChildren())

  it('U8 zooms by a mouse’s wheel and pans by a trackpad, unless the setting says', () => {
    const kind = (
      fields: Partial<WheelInput>,
      scrolling: Scrolling = 'auto',
    ): string => wheelGesture(wheel(fields), scrolling).kind
    assert.equal(kind({ deltaY: 100 }), 'zoom')
    assert.equal(kind({ deltaY: 3, deltaMode: 1 }), 'zoom')
    assert.equal(kind({ deltaY: 1, deltaMode: 2 }), 'zoom')
    assert.equal(kind({ deltaY: 7 }), 'pan')
    assert.equal(kind({ deltaY: 100.5 }), 'pan')
    assert.equal(kind({ deltaX: 2, deltaY: 120 }), 'pan')
    assert.equal(kind({ deltaY: 100 }, 'pan'), 'pan')
    assert.equal(kind({ deltaY: 7 }, 'zoom'), 'zoom')
    // A pinch, and Control or Command with any wheel, always zooms.
    assert.equal(kind({ deltaY: 2, ctrlKey: true }, 'pan'), 'zoom')
    assert.equal(kind({ deltaY: 100, metaKey: true }, 'pan'), 'zoom')
    const up = wheelGesture(wheel({ deltaY: -100 }), 'auto')
    const down = wheelGesture(wheel({ deltaY: 100 }), 'auto')
    assert(up.kind === 'zoom' && down.kind === 'zoom')
    assert(up.factor > 1 && Math.abs(up.factor * down.factor - 1) < 1e-9)
    assert.deepEqual(wheelGesture(wheel({ deltaX: 3, deltaY: 4 }), 'auto'), {
      kind: 'pan',
      dx: -3,
      dy: -4,
    })
    assert.deepEqual(
      wheelGesture(wheel({ deltaY: 9, shiftKey: true }), 'auto'),
      { kind: 'pan', dx: -9, dy: 0 },
    )
  })

  it('U8 keeps a run of wheel events what its first was, and judges the next run anew', () => {
    let last: Wheeled | undefined
    const run = (from: number, steps: number[]): string => {
      const kinds = steps.map((deltaY, n) => {
        const event = wheel({ deltaY })
        last = wheeled(event, from + n * 16, last)
        return wheelGesture(event, 'auto', last.mouse).kind
      })
      return [...new Set(kinds)].join()
    }
    // A flick grows past a mouse wheel's step and slows down again.
    assert.equal(run(1000, [4, 31, 100, 180, 240, 120, 60, 9, 1]), 'pan')
    assert.equal(run(2000, [100, 200, 300, 100]), 'zoom')
    assert.equal(run(2200, [120]), 'zoom', 'the next step of the wheel')
    assert.equal(run(3000, [7]), 'pan')
  })

  it('U8 pans by the arrows, zooms by + and −, and fits by 0', () => {
    const key = (name: string, fields = {}): ReturnType<typeof keyGesture> =>
      keyGesture({
        key: name,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        ...fields,
      })
    for (const [name, dx, dy] of [
      ['ArrowLeft', 80, 0],
      ['ArrowRight', -80, 0],
      ['ArrowUp', 0, 80],
      ['ArrowDown', 0, -80],
    ] as const)
      assert.deepEqual(key(name), { kind: 'pan', dx, dy })
    assert.deepEqual(
      [key('+'), key('=')],
      [
        { kind: 'zoom', factor: 1.3 },
        { kind: 'zoom', factor: 1.3 },
      ],
    )
    assert.deepEqual(key('-'), { kind: 'zoom', factor: 1 / 1.3 })
    assert.equal(key('0'), 'fit')
    assert.equal(key('a'), undefined)
    // The browser's own zoom stays the browser's.
    assert.equal(key('+', { metaKey: true }), undefined)
  })

  it('U8 tells a press from a drag at 4 px, and pinches about the middle of two fingers', () => {
    const pointers = new Pointers()
    assert.equal(pointers.move(1, 5, 5), undefined)
    pointers.down(1, 100, 100)
    assert.equal(pointers.move(1, 102, 102), undefined)
    assert.equal(pointers.moved, false)
    assert.deepEqual(pointers.move(1, 110, 100), {
      dx: 10,
      dy: 0,
      factor: 1,
      x: 110,
      y: 100,
    })
    assert.equal(pointers.moved, true)
    pointers.down(2, 210, 100)
    assert.deepEqual(pointers.move(2, 310, 100), {
      dx: 50,
      dy: 0,
      factor: 2,
      x: 210,
      y: 100,
    })
    pointers.up(2)
    // The finger that stays drags on with no jump.
    assert.deepEqual(pointers.move(1, 111, 100), {
      dx: 1,
      dy: 0,
      factor: 1,
      x: 111,
      y: 100,
    })
    pointers.up(1)
    assert.equal(pointers.size, 0)
    pointers.down(1, 0, 0)
    pointers.down(2, 0, 0)
    assert.equal(pointers.move(2, 10, 0)!.factor, 1)
  })

  it('U8 follows the events on the map until it is told to stop', () => {
    const map = document.createElement('div')
    map.append(document.createElement('button'))
    document.body.append(map)
    const said: string[] = []
    const { stop, dragged } = followGestures(map, {
      pan: (dx, dy) => said.push(`pan ${dx} ${dy}`),
      zoom: (factor, x, y) =>
        said.push(`zoom ${factor.toFixed(2)} at ${x} ${y}`),
      hold: () => said.push('hold'),
      step: (x, y) => said.push(`step at ${x} ${y}`),
      scrolling: () => 'auto',
    })
    const send = (on: EventTarget, type: string, fields: object): Event => {
      const event = Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        fields,
      )
      on.dispatchEvent(event)
      return event
    }
    const heard = (): string[] => said.splice(0)
    const mouse = { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 }
    send(map, 'pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 2,
      clientX: 0,
      clientY: 0,
    })
    assert.deepEqual(heard(), [])
    send(map, 'pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 0,
      clientY: 0,
    })
    send(window, 'pointermove', {
      pointerId: 1,
      buttons: 1,
      clientX: 30,
      clientY: 0,
    })
    assert.deepEqual(heard(), ['hold', 'pan 30 0'])
    assert('dragging' in map.dataset && dragged())
    send(map, 'pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 130,
      clientY: 0,
    })
    send(window, 'pointermove', {
      pointerId: 2,
      buttons: 1,
      clientX: 230,
      clientY: 0,
    })
    assert.deepEqual(heard(), ['hold', 'pan 50 0', 'zoom 2.00 at 130 0'])
    // On a touch screen Safari's own pinch says it a second time.
    send(map, 'gesturechange', { scale: 3, clientX: 1, clientY: 1 })
    assert.deepEqual(heard(), [])
    send(window, 'pointerup', { pointerId: 1 })
    send(window, 'pointercancel', { pointerId: 2 })
    assert(!('dragging' in map.dataset))
    // A Control-click on a Mac opens a menu, which hears its release: it is no drag.
    send(map, 'pointerdown', { ...mouse, button: 0, ctrlKey: true })
    assert.equal(dragged(), false)
    send(window, 'pointermove', { ...mouse, buttons: 0, clientX: 40 })
    send(window, 'pointermove', { ...mouse, buttons: 1, clientX: 80 })
    assert.deepEqual(heard(), [])
    // Nor does a press go on whose release was not heard.
    send(map, 'pointerdown', { ...mouse, button: 0 })
    send(window, 'pointermove', { ...mouse, buttons: 1, clientX: 40 })
    assert.deepEqual(heard(), ['hold', 'pan 40 0'])
    send(window, 'pointermove', { ...mouse, buttons: 0, clientX: 80 })
    assert(!('dragging' in map.dataset))
    send(window, 'pointermove', { ...mouse, buttons: 1, clientX: 120 })
    assert.deepEqual(heard(), [])
    send(map, 'gesturestart', {})
    send(map, 'gesturechange', { scale: 2, clientX: 9, clientY: 9 })
    send(map, 'gesturechange', { scale: 3, clientX: 9, clientY: 9 })
    assert.deepEqual(heard(), ['zoom 2.00 at 9 9', 'zoom 1.50 at 9 9'])
    assert(
      send(map, 'wheel', { ...wheel({ deltaY: 5 }), clientX: 1, clientY: 2 })
        .defaultPrevented,
    )
    const whole = { ...wheel({ deltaY: -100 }), clientX: 1, clientY: 2 }
    send(map, 'wheel', whole)
    assert.deepEqual(heard(), ['pan 0 -5', 'pan 0 100'], 'one flick')
    const next = new window.Event('wheel', { bubbles: true, cancelable: true })
    Object.defineProperty(next, 'timeStamp', {
      value: next.timeStamp + 1000,
    })
    map.dispatchEvent(Object.assign(next, whole))
    assert.deepEqual(heard(), ['zoom 1.17 at 1 2'])
    send(map, 'dblclick', { clientX: 4, clientY: 5 })
    send(map.firstChild!, 'dblclick', { clientX: 4, clientY: 5 })
    assert.deepEqual(heard(), ['step at 4 5'])
    assert(send(map, 'dragstart', {}).defaultPrevented)
    stop()
    send(map, 'wheel', wheel({ deltaY: 5 }))
    assert.deepEqual(heard(), [])
  })
})
