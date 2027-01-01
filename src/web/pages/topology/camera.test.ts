import assert from 'node:assert/strict'
import {
  between,
  clampZoom,
  fitted,
  inView,
  onScreen,
  panned,
  revealing,
  roomier,
  zoomed,
  type Camera,
} from './camera.js'

const room = { x: 0, y: 0, w: 1000, h: 600 }
const camera: Camera = { x: 40, y: -30, k: 0.8 }

describe('The map’s camera', () => {
  it('U8 keeps the world’s point under the pointer as it zooms, to its limits', () => {
    for (const factor of [1.3, 0.4, 100, 0.0001]) {
      const next = zoomed(camera, factor, 320, 210)
      const world = (c: Camera): number[] => [
        (320 - c.x) / c.k,
        (210 - c.y) / c.k,
      ]
      world(camera).forEach((value, n) =>
        assert(Math.abs(value - world(next)[n]!) < 1e-9),
      )
    }
    assert.equal(zoomed(camera, 100, 0, 0).k, 2.5)
    assert.equal(zoomed(camera, 0.0001, 0, 0).k, 0.05)
    assert.equal(clampZoom(1), 1)
    assert.deepEqual(panned(camera, 5, -6), { x: 45, y: -36, k: 0.8 })
  })

  it('U8 fits everything in the middle, at most at 1.15', () => {
    const large = { x: -200, y: 50, w: 4000, h: 900 }
    const all = fitted(large, room, 30)
    assert(inView(large, all, room))
    const { x, w, y, h } = onScreen(large, all)
    assert(
      Math.abs(x - (1000 - x - w)) < 1e-6 && Math.abs(y - (600 - y - h)) < 1e-6,
    )
    assert.equal(fitted({ x: 0, y: 0, w: 10, h: 10 }, room, 30).k, 1.15)
    assert(!inView(large, camera, room))
  })

  it('U8 moves no further than brings a thing into view', () => {
    const at = { x: 0, y: 0, k: 1 }
    assert.equal(revealing({ x: 100, y: 100, w: 50, h: 50 }, at, room), at)
    assert.deepEqual(revealing({ x: 990, y: 100, w: 50, h: 50 }, at, room), {
      x: -68,
      y: 0,
      k: 1,
    })
    assert.deepEqual(revealing({ x: -20, y: 700, w: 50, h: 50 }, at, room), {
      x: 48,
      y: -178,
      k: 1,
    })
    // One larger than the room shows its start, at the room's own.
    assert.equal(revealing({ x: 5, y: 100, w: 5000, h: 50 }, at, room).x, -5)
  })

  it('U8 puts a thing in the middle of a strip with little to spare, and leaves it there', () => {
    const strip = { x: 0, y: 282, w: 390, h: 33 }
    const box = { x: 100, y: 700, w: 60, h: 30 }
    const there = revealing(box, { x: 0, y: 0, k: 1 }, strip)
    assert.equal(onScreen(box, there).y, 283.5)
    assert.equal(there.x, 0)
    assert(inView(box, there, strip))
    for (const h of [30.1, 31.7, 33]) {
      const tight = { ...strip, h }
      const put = revealing(box, { x: 0.1, y: 0.2, k: 1 }, tight)
      assert.equal(revealing(box, put, tight), put, `${h}`)
    }
  })

  it('U8 goes part of the way, and picks the direction that shows a map larger', () => {
    assert.deepEqual(
      between({ x: 0, y: 0, k: 1 }, { x: 10, y: 20, k: 2 }, 0.5),
      { x: 5, y: 10, k: 1.5 },
    )
    const wide = { x: 0, y: 0, w: 3000, h: 600 }
    const tall = { x: 0, y: 0, w: 600, h: 3000 }
    assert.equal(roomier(wide, tall, { w: 1400, h: 800 }), 'down')
    assert.equal(roomier(wide, tall, { w: 390, h: 800 }), 'across')
  })
})
