import assert from 'node:assert/strict'
import type { Box } from './layout.js'
import { ease, Glide, LEAVE_MS, MOVE_MS, Movement } from './move.js'

const box = (x: number, y = 0): Box => ({ x, y, w: 40, h: 40 })
const homeOf = (id: string): string | undefined =>
  id === 'root' ? undefined : id === 'grandchild' ? 'child' : 'root'

describe('The map’s movement', () => {
  it('U8 eases from one place to the next, always on and never past it', () => {
    const map = new Movement()
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf, instant: true }, 0)
    assert.equal(map.moving, false)
    map.aim({ boxes: new Map([['root', box(100)]]), homeOf }, 0)
    let last = 0
    for (let now = 20; now < MOVE_MS; now += 20) {
      assert.deepEqual(map.step(now), { moved: ['root'], gone: [] })
      const { x } = map.places.get('root')!
      assert(x > last && x < 100)
      last = x
    }
    map.step(MOVE_MS)
    assert.equal(map.places.get('root')!.x, 100)
    assert.equal(map.moving, false)
    assert.deepEqual(map.step(MOVE_MS + 20), { moved: [], gone: [] })
    assert.deepEqual([ease(-1), ease(0), ease(1), ease(2)], [0, 0, 1, 1])
  })

  it('U8 starts from where it is when it is interrupted, and lets the same aim run on', () => {
    const map = new Movement()
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf, instant: true }, 0)
    map.aim({ boxes: new Map([['root', box(100)]]), homeOf }, 0)
    map.step(100)
    const { x } = map.places.get('root')!
    map.aim({ boxes: new Map([['root', box(100)]]), homeOf }, 100)
    map.step(MOVE_MS)
    assert.equal(map.places.get('root')!.x, 100, 'the first move went on')
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf }, 400)
    map.step(500)
    const back = map.places.get('root')!.x
    map.aim({ boxes: new Map([['root', box(200)]]), homeOf }, 500)
    map.step(500)
    assert.equal(map.places.get('root')!.x, back)
    assert(x > 0 && back < 100)
    map.aim(
      { boxes: new Map([['root', box(200)]]), homeOf, together: true },
      600,
    )
    map.step(500 + MOVE_MS)
    assert(map.places.get('root')!.x < 200, 'started over with the camera')
    map.step(600 + MOVE_MS)
    assert.equal(map.places.get('root')!.x, 200)
  })

  it('U8 grows what comes from its parent’s place, and takes what leaves there by 200 ms', () => {
    const map = new Movement()
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf, instant: true }, 0)
    const open = new Map([
      ['root', box(0)],
      ['child', box(200)],
      ['grandchild', box(400)],
    ])
    map.aim({ boxes: open, homeOf }, 0)
    map.step(0)
    for (const id of ['child', 'grandchild']) {
      const { x, opacity, scale } = map.places.get(id)!
      assert.deepEqual([x, opacity], [0, 0])
      assert(scale < 1)
    }
    map.step(MOVE_MS)
    assert.deepEqual(map.places.get('grandchild'), {
      ...box(400),
      scale: 1,
      opacity: 1,
    })
    // Folded into the root, which moves meanwhile.
    map.aim({ boxes: new Map([['root', box(50)]]), homeOf }, 1000)
    map.step(1000 + LEAVE_MS - 1)
    assert(map.places.get('grandchild')!.x < 52)
    assert.deepEqual(map.step(1000 + LEAVE_MS).gone, ['child', 'grandchild'])
    assert.deepEqual([...map.places.keys()], ['root'])
    assert.equal(map.moving, true)
    // One that comes back half way out returns from there.
    map.aim({ boxes: open, homeOf, instant: true }, 2000)
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf }, 2000)
    map.step(2100)
    map.aim({ boxes: new Map([['root', box(0)]]), homeOf }, 2100)
    const { x } = map.places.get('child')!
    map.aim({ boxes: open, homeOf }, 2100)
    map.step(2100)
    assert.equal(map.places.get('child')!.x, x)
    assert.deepEqual(map.step(2100 + MOVE_MS).gone, [])
    map.aim({ boxes: new Map(), homeOf, instant: true }, 3000)
    assert.equal(map.places.size, 0)
  })

  it('U8 glides the camera, from wherever it is, and stops under a hand', () => {
    const glide = new Glide({ x: 0, y: 0, k: 1 })
    glide.step(5)
    glide.to({ x: 100, y: 0, k: 2 }, 0)
    glide.step(100)
    const { x } = glide.camera
    assert(x > 0 && x < 100 && glide.moving && glide.end.x === 100)
    glide.to({ x: 0, y: 0, k: 1 }, 100)
    glide.step(100)
    assert.equal(glide.camera.x, x)
    glide.stop()
    assert.deepEqual([glide.moving, glide.end.x], [false, x])
    glide.to({ x: 7, y: 7, k: 1 }, 200)
    glide.step(200 + MOVE_MS)
    assert.deepEqual(
      [glide.camera, glide.moving],
      [{ x: 7, y: 7, k: 1 }, false],
    )
  })
})
