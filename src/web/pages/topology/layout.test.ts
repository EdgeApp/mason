import assert from 'node:assert/strict'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
import { devices, lease, phone, topology } from '../../test/topology.js'
import { workerNode } from '../../test/nodes.js'
import { FIRST_LABELS } from './filter.js'
import {
  boundsOf,
  CROWDED,
  layOut,
  LINE,
  linePath,
  type Box,
  type Direction,
  type Layout,
} from './layout.js'
import { mapObjects, type MapObject } from './model.js'

const DIRECTIONS: Direction[] = ['down', 'across']
const none = new Set<string>()

const small = (): MapObject[] =>
  mapObjects({ topology: topology(), devices: devices() })
const alone = (): MapObject[] =>
  mapObjects({
    topology: topology({ nodes: [], accounts: [], pools: [], vms: [] }),
  })

/** Three hundred objects: twenty nodes, some with a phone or two and some with thirty. */
function crowd(): MapObject[] {
  const nodes = Array.from({ length: 20 }, (_, n) =>
    workerNode({
      fingerprint: `fp-${n}`,
      name: `node-${n}`,
      meshName: `mesh-${n}`,
      ...(n === 3 ? { status: 'offline' } : {}),
    }),
  )
  const phones: EngineDevice[] = Array.from({ length: 280 }, (_, n) =>
    phone({
      id: `p-${n}@mesh-${n % 7 === 0 ? n % 20 : n % 9}`,
      localId: `p-${n}`,
      ...(n % 3 === 0 ? { lease: lease() } : {}),
    }),
  )
  return mapObjects({
    topology: topology({
      nodes,
      accounts: [],
      pools: [],
      vms: [],
      deviceFarmAccount: undefined,
    }),
    devices: phones,
  })
}

const crosses = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w - 0.01 &&
  b.x < a.x + a.w - 0.01 &&
  a.y < b.y + b.h - 0.01 &&
  b.y < a.y + a.h - 0.01

/** Nothing lies over anything else, but a leaf in its own tray. */
function apart({ objects, trays, boxes, folds }: Layout): void {
  const trayOf = new Map(
    trays.flatMap(({ id, leaves }) =>
      leaves.map((leaf) => [leaf, id] as const),
    ),
  )
  const ids = [
    ...objects.map(({ id }) => id),
    ...trays.map(({ id }) => id),
    ...[...folds.values()].map(({ id }) => id),
  ]
  for (const [n, a] of ids.entries())
    for (const b of ids.slice(n + 1)) {
      const [one, two] = [boxes.get(a)!, boxes.get(b)!]
      if (trayOf.get(a) === b || trayOf.get(b) === a) {
        const [leaf, tray] = trayOf.get(a) === b ? [one, two] : [two, one]
        assert(
          leaf.x >= tray.x &&
            leaf.y >= tray.y &&
            leaf.x + leaf.w <= tray.x + tray.w &&
            leaf.y + leaf.h <= tray.y + tray.h,
          `${a} is inside ${b}`,
        )
      } else assert(!crosses(one, two), `${a} is clear of ${b}`)
    }
}

describe('The map’s layout', () => {
  for (const direction of DIRECTIONS)
    it(`U8 overlaps nothing, ${direction}: only a master, a small cluster and 300 objects, folded or not`, () => {
      for (const objects of [alone(), small(), crowd()]) {
        apart(layOut(objects, none, direction))
        apart(
          layOut(
            objects,
            new Set(['node:fp-1', 'account:example-cloud', 'node:fp-mac']),
            direction,
          ),
        )
      }
      assert(crowd().length > 300)
    })

  it('U8 answers the same for the same, and bounds that hold everything', () => {
    for (const direction of DIRECTIONS) {
      const layout = layOut(crowd(), none, direction)
      assert.deepEqual(layout, layOut(crowd(), none, direction))
      const { bounds } = layout
      for (const { x, y, w, h } of layout.boxes.values())
        assert(
          x >= bounds.x &&
            y >= bounds.y &&
            x + w <= bounds.x + bounds.w + 0.01 &&
            y + h <= bounds.y + bounds.h + 0.01,
        )
    }
    assert.deepEqual(boundsOf([]), { x: 0, y: 0, w: 0, h: 0 })
    assert.deepEqual(layOut([], none, 'down').objects, [])
  })

  it('U8 gathers leaves of one kind in a titled tray, and keeps tree order', () => {
    const layout = layOut(small(), none, 'down')
    assert.deepEqual(
      layout.trays.map(({ id, title, temporary }) => [id, title, temporary]),
      [
        ['tray:master:device', '1 device', false],
        ['tray:node:fp-mac:device', '1 device', false],
        ['tray:browsers:fp-mac:browser:temporary', '1 browser in use', true],
        ['tray:pool:example-build:machine:temporary', '1 machine', true],
        ['tray:pool:example-build:vm:temporary', '1 VM', true],
        ['tray:pool:example-browsers:machine:temporary', '2 machines', true],
        [
          'tray:pool:example-browsers:browser:temporary',
          '1 browser in use',
          true,
        ],
        ['tray:account:example-farm:device:temporary', '1 device', true],
      ],
    )
    // Everything under an object follows it before its next sibling comes.
    const order = layout.objects.map(({ id }) => id)
    assert.equal(order[0], 'master')
    assert.equal(order.length, small().length)
    const at = (id: string): number => order.indexOf(id)
    assert(at('node:fp-mac') < at('device:phone-1@mesh-mac'))
    assert(at('device:phone-1@mesh-mac') < at('node:fp-host'))
  })

  it('U8 makes the trays four or two wide, and seven or one in a crowd', () => {
    const wide = (
      objects: MapObject[],
      direction: Direction,
      id: string,
    ): number => {
      const { boxes, trays } = layOut(objects, none, direction)
      const tray = trays.find((one) => one.id === id)!
      return new Set(tray.leaves.map((leaf) => boxes.get(leaf)!.x)).size
    }
    const phones = (count: number): MapObject[] =>
      mapObjects({
        topology: topology({ accounts: [], pools: [], vms: [] }),
        devices: Array.from({ length: count }, (_, n) =>
          phone({ id: `p-${n}@mesh-mac` }),
        ),
      })
    const id = 'tray:node:fp-mac:device'
    assert.equal(wide(phones(12), 'across', id), 4)
    assert.equal(wide(phones(12), 'down', id), 2)
    assert(phones(40).length > CROWDED)
    assert.equal(wide(phones(40), 'across', id), 7)
    assert.equal(wide(phones(40), 'down', id), 1)
  })

  it('U8 folds a branch away and counts everything under it', () => {
    const open = layOut(small(), none, 'across')
    const folded = layOut(small(), new Set(['account:example-cloud']), 'across')
    const under = open.folds.get('account:example-cloud')!
    assert.deepEqual([under.under, under.folded], [7, false])
    assert.deepEqual(
      [
        folded.folds.get('account:example-cloud')!.under,
        folded.folds.get('account:example-cloud')!.folded,
      ],
      [7, true],
    )
    assert.equal(folded.objects.length, open.objects.length - 7)
    assert(!folded.boxes.has('pool:example-build'))
    assert(!open.folds.has('node:fp-host'))
  })

  it('U8 dashes a line to what is offline or loose', () => {
    const dashed = (objects: MapObject[]): string[] =>
      layOut(objects, none, 'down')
        .lines.filter((line) => line.dashed)
        .map(({ id }) => id)
    assert.deepEqual(dashed(small()), ['line:node:fp-host'])
    assert.deepEqual(
      dashed(
        mapObjects({
          topology: topology({ nodes: [], pools: [], vms: [] }),
          devices: [phone(), phone({ id: 'tablet@mesh-master' })],
        }),
      ),
      ['line:tray:master:device:loose'],
    )
    // Under an offline node, its devices' line too.
    assert(dashed(crowd()).includes('line:tray:node:fp-3:device'))
  })

  it('U8 stands a machine with devices of its own as a branch', () => {
    const objects = mapObjects({
      topology: topology(),
      devices: [phone({ id: 'a@mesh-browsers' })],
    })
    const { lines, trays } = layOut(objects, none, 'down')
    assert(lines.some(({ id }) => id === 'line:machine:21'))
    assert(
      trays.some(
        ({ id, leaves }) =>
          id === 'tray:pool:example-browsers:machine:temporary' &&
          leaves.length === 1,
      ),
    )
    apart(layOut(objects, none, 'down'))
    apart(layOut(objects, none, 'across'))
  })

  it('U8 draws a line straight when it can and as an elbow when not', () => {
    const from = { x: 0, y: 0, w: 100, h: 100 }
    assert.equal(
      linePath(from, 60, { x: 0, y: 200, w: 100, h: 50 }, undefined, 'down'),
      'M50 102V200',
    )
    assert.match(
      linePath(from, 60, { x: 300, y: 200, w: 100, h: 50 }, 40, 'down'),
      /^M50 102V[\d.]+Q.+H[\d.]+Q.+V196$/,
    )
    assert.equal(
      linePath(from, 60, { x: 200, y: 0, w: 100, h: 60 }, undefined, 'across'),
      'M84 30H200',
    )
    assert.match(
      linePath(from, 60, { x: 200, y: 300, w: 100, h: 60 }, 40, 'across'),
      /^M84 30H[\d.]+Q.+V[\d.]+Q.+H225$/,
    )
  })

  for (const direction of DIRECTIONS)
    it(`U11 makes room for the lines that are on, and no more, ${direction}`, () => {
      const objects = small()
      const all = { detail: true, cpu: true, state: true, address: true }
      const off = { detail: false, cpu: false, state: false, address: false }
      const height = (labels: typeof all): number =>
        layOut(objects, none, direction, labels).boxes.get('node:fp-mac')!.h
      assert.equal(height(all) - height(off), 4 * LINE)
      assert.equal(height(FIRST_LABELS) - height(off), 2 * LINE)
      for (const labels of [all, off])
        apart(layOut(objects, none, direction, labels))
    })
})
