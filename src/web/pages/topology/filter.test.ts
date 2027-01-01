import assert from 'node:assert/strict'
import { linuxNode, workerNode } from '../../test/nodes.js'
import {
  devices,
  phone,
  topology,
  topologyMaster,
  topologyVm,
} from '../../test/topology.js'
import {
  activeCount,
  familyOf,
  filterObjects,
  NO_FILTER,
  type Filter,
  type Filtered,
  type Group,
  type Offer,
  type View,
} from './filter.js'
import { mapObjects, type MapObject } from './model.js'

const whole = (): MapObject[] =>
  mapObjects({ topology: topology(), devices: devices() })
const filterBy = (
  filter: Partial<Filter>,
  view: Partial<View> = {},
  objects = whole(),
  before?: Offer,
): Filtered =>
  filterObjects(
    objects,
    {
      filter: { ...NO_FILTER, ...filter },
      temporary: true,
      faint: false,
      ...view,
    },
    before,
  )
const ids = ({ objects }: Pick<Filtered, 'objects'>): string[] =>
  objects.map(({ id }) => id).sort()
const counts = (filtered: Filtered, group: Group): Record<string, number> =>
  Object.fromEntries(filtered.counts[group])
const labels = (filtered: Filtered, group: Group): string[] =>
  filtered.offer[group].map(({ label }) => label)

const BROWSERS = ['browsers:fp-mac', 'device:web-1@mesh-mac', 'node:fp-mac']

describe('The map’s filters', () => {
  it('U11 draws everything while nothing is asked for, and counts all but the master', () => {
    const objects = whole()
    const none = filterBy({}, {}, objects)
    assert.equal(none.objects, objects)
    assert.deepEqual([none.matched, none.total, none.faint.size], [16, 16, 0])
    assert.equal(activeCount(NO_FILTER), 0)
    assert.equal(
      activeCount({ ...NO_FILTER, text: ' a ', state: ['use', 'free'] }),
      3,
    )
    assert.equal(activeCount({ ...NO_FILTER, text: '  ' }), 0, 'only spaces')
  })

  it('U11 keeps the parents of what matches, and counts only what does', () => {
    const used = filterBy({ state: ['use'] })
    assert.deepEqual(
      ids(used),
      [
        ...BROWSERS,
        'account:example-cloud',
        'device:web-3@mesh-browsers',
        // Its node runs a stage.
        'machine:21',
        'master',
        'pool:example-browsers',
      ].sort(),
    )
    assert.equal(used.matched, 3)
    // Each still comes after its parent.
    for (const [at, { parent }] of used.objects.entries())
      assert(
        parent == null ||
          used.objects.slice(0, at).some(({ id }) => id === parent),
      )
    const nothing = filterBy({ text: 'nothing like this' })
    assert.deepEqual(ids(nothing), ['master'])
    assert.equal(nothing.matched, 0)
  })

  it('U11 takes a group’s choices as "or", and the groups and the search as "and"', () => {
    assert.equal(filterBy({ state: ['use'] }).matched, 3)
    assert.equal(filterBy({ state: ['use', 'offline'] }).matched, 4)
    const both = filterBy({ state: ['use'], node: ['node:fp-mac'] })
    assert.deepEqual(ids(both), [...BROWSERS, 'master'].sort())
    assert.equal(
      filterBy({ state: ['use'], node: ['node:fp-mac'], text: 'web-3' })
        .matched,
      0,
    )
    // What has no state passes none.
    assert.equal(filterBy({ kind: ['account'], state: ['free'] }).matched, 0)
  })

  it('U11 puts each object in its place in every group', () => {
    const all = filterBy({})
    // What is under a pool counts as its kind, but the pool as one.
    assert.deepEqual(counts(all, 'kind'), {
      host: 1,
      node: 1,
      account: 2,
      vmPool: 1,
      browserPool: 2,
      device: 3,
    })
    assert.equal(filterBy({ kind: ['vmPool'] }).matched, 3)
    assert.deepEqual(labels(all, 'type'), [
      'Android device',
      'iOS device',
      'Web browser',
    ])
    assert.deepEqual(counts(all, 'type'), {
      'Android device': 1,
      'iOS device': 2,
      'Web browser': 2,
    })
    // By the computer each is on, the master for what hangs from it; none for a cloud's.
    assert.deepEqual(labels(all, 'node'), [
      'example-host',
      'example-mac',
      'example-master',
    ])
    assert.deepEqual(counts(all, 'node'), {
      'node:fp-host': 1,
      'node:fp-mac': 4,
      master: 1,
    })
    assert.deepEqual(labels(all, 'os'), ['macOS'])
    assert.deepEqual(counts(all, 'provider'), {
      DigitalOcean: 7,
      'On the node': 2,
    })
    const own = filterBy(
      {},
      {},
      mapObjects({
        topology: topology({
          pools: topology().pools!.map((pool) => ({
            ...pool,
            account: 'host:fp-mac',
          })),
          // One with no pool belongs to no computer.
          vms: [topologyVm(), topologyVm({ id: 'tm-2', pool: 'gone' })],
        }),
      }),
    )
    assert.deepEqual(counts(own, 'provider'), { 'VM host': 6 })
    assert.equal(counts(own, 'node')['node:fp-mac'], 7)
    assert.equal(counts(own, 'node').master, undefined)
  })

  it('U11 counts each choice with the other groups’ filters on, and not its own', () => {
    const used = filterBy({ state: ['use'] })
    assert.deepEqual(counts(used, 'state'), counts(filterBy({}), 'state'))
    assert.deepEqual(counts(used, 'type'), { 'Web browser': 2 })
    // A choice with nothing to show stays, at none.
    assert(labels(used, 'type').includes('iOS device'))
  })

  it('U11 keeps offering a choice that is on when its last object goes', () => {
    const before = filterBy({ node: ['node:fp-mac'] })
    const gone = mapObjects({ topology: topology({ nodes: [] }) })
    const after = filterBy({ node: ['node:fp-mac'] }, {}, gone, before.offer)
    assert.deepEqual(labels(after, 'node'), ['example-mac'])
    assert.deepEqual(
      labels(filterBy({}, {}, gone, before.offer), 'node'),
      [],
      'not one that is off',
    )
  })

  it('U11 hides what is not there for good, with what is on it', () => {
    const lasting = filterBy({}, { temporary: false })
    assert.deepEqual(
      ids(lasting),
      whole()
        .filter(({ temporary }) => !temporary)
        .map(({ id }) => id)
        .sort(),
    )
    assert.equal(lasting.total, lasting.objects.length - 1)
    const onMachine = mapObjects({
      topology: topology(),
      devices: [phone({ id: 'phone-9@mesh-browsers', localId: 'phone-9' })],
    })
    assert(onMachine.some(({ id }) => id === 'device:phone-9@mesh-browsers'))
    assert(
      !ids(filterBy({}, { temporary: false }, onMachine)).includes(
        'device:phone-9@mesh-browsers',
      ),
    )
  })

  it('U11 keeps the rest faint when asked, but not the parents of what matches', () => {
    const objects = whole()
    const faint = filterBy({ state: ['use'] }, { faint: true }, objects)
    assert.equal(faint.objects, objects)
    assert.deepEqual(
      [...faint.faint].sort(),
      ids({ objects }).filter(
        (id) => !ids(filterBy({ state: ['use'] })).includes(id),
      ),
    )
    assert.equal(filterBy({}, { faint: true }).faint.size, 0)
  })

  it('U11 searches the name, the model, the system, the address and the state', () => {
    const objects = mapObjects({
      topology: topology({
        master: topologyMaster({ origin: 'https://master.example.test:8443' }),
        nodes: [
          workerNode({ fingerprint: 'fp-a', name: 'first', host: '192.0.2.7' }),
          linuxNode({
            fingerprint: 'fp-b',
            name: 'second',
            host: '2001:db8::7',
          }),
          linuxNode({
            fingerprint: 'fp-c',
            name: 'third',
            host: 'machine:5',
          }),
        ],
        pools: [],
        vms: [],
      }),
      devices: [
        phone({
          address: {
            ipv4: '198.51.100.9',
            source: 'adb',
            readAt: new Date(0).toISOString(),
          },
        }),
      ],
    })
    const finds = (text: string): string[] =>
      filterBy({ text }, {}, objects)
        .objects.filter(({ id }) => id !== 'master')
        .map(({ name }) => name)
    assert.deepEqual(finds(' FIRST '), ['first'])
    assert.deepEqual(finds('macos 15.1'), ['first'])
    assert.deepEqual(finds('192.0.2.7'), ['first'])
    assert.deepEqual(finds('2001:db8'), ['second'])
    assert.deepEqual(finds('198.51.100'), ['Example phone'])
    assert.deepEqual(finds('example 15'), ['Example phone'])
    assert.deepEqual(finds('free'), ['Example phone'])
    // Ports say nothing of where a thing is, and a stand-in for an address is none.
    assert.deepEqual(finds('9310'), [])
    assert.deepEqual(finds('machine:5'), [])
    assert.equal(objects[0]!.address, 'master.example.test')
  })

  it('U11 finds a VM by its system and by its image’s name for it', () => {
    const objects = mapObjects({
      topology: topology({
        vms: [
          topologyVm({
            platform: { os: 'ubuntu', version: '24.04', arch: 'x64' },
          }),
        ],
      }),
      devices: [],
    })
    for (const text of ['linux', 'Ubuntu'])
      assert(ids(filterBy({ text }, {}, objects)).includes('vm:tm-1'), text)
  })

  it('U11 names the branches a match lies in, and none while nothing is asked for', () => {
    const over = (filter: Partial<Filter>, faint = false): string[] =>
      [...filterBy(filter, { faint }).over].sort()
    assert.deepEqual(over({}), [])
    assert.deepEqual(over({ text: 'web-1' }), [
      'browsers:fp-mac',
      'master',
      'node:fp-mac',
    ])
    assert.deepEqual(over({ text: 'web-1' }, true), over({ text: 'web-1' }))
    // One that matches itself is no branch of its own.
    assert.deepEqual(over({ text: 'example-mac' }), ['master'])
    assert.deepEqual(over({ text: 'nothing like this' }), [])
  })

  it('U11 finds nothing of what another person’s VM is for', () => {
    const objects = mapObjects({
      topology: topology({
        vms: [topologyVm({ id: 'tm-2', mine: false, purpose: undefined })],
      }),
    })
    assert.equal(filterBy({ text: 'example tests' }, {}, objects).matched, 0)
    assert.equal(filterBy({ text: 'tm-2' }, {}, objects).matched, 0)
    const found = filterBy({ text: 'vm' }, {}, objects)
    assert(ids(found).includes('vm:tm-2'), 'it is called a VM')
  })

  it('U11 knows an object’s family: what it is under, and what is under it', () => {
    assert.deepEqual(
      [...familyOf('node:fp-mac', whole())].sort(),
      [...BROWSERS, 'device:phone-1@mesh-mac', 'master'].sort(),
    )
    assert.deepEqual([...familyOf('device:web-1@mesh-mac', whole())].sort(), [
      ...BROWSERS.slice(0, 2),
      'master',
      'node:fp-mac',
    ])
    assert.equal(familyOf('master', whole()).size, 17)
  })
})
