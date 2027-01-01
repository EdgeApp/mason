import assert from 'node:assert/strict'
import type { CloudBudget, Topology } from '../../../shared/api/index.js'
import type {
  EngineDevice,
  EngineHold,
} from '../../../shared/api/testDevices.js'
import {
  hostNode,
  linuxNode,
  nodeReading,
  NOW,
  workerNode,
} from '../../test/nodes.js'
import {
  browser,
  browserPool,
  buildPool,
  devices,
  lease,
  phone,
  topology,
  topologyMaster,
  topologyVm,
} from '../../test/topology.js'
import { mapObjects, type MapObject } from './model.js'
import {
  factsOf,
  holdsOf,
  isComingUp,
  loadPathOf,
  placeOf,
  subjectOf,
  titleOf,
  warningOf,
  type Subject,
} from './subject.js'

const now = new Date(NOW)
interface Reads {
  topology?: Topology
  devices?: EngineDevice[]
  budget?: CloudBudget
}

const subject = (id: string, reads: Reads = {}): Subject =>
  subjectOf(id, { topology: topology(), devices: devices(), ...reads })!

/** An object's facts as `term: value`, a mono one in backticks, a linked one with its object. */
function facts(id: string, reads: Reads = {}): string[] {
  const input = { topology: topology(), devices: devices(), ...reads }
  const objects = mapObjects(input)
  const object = objects.find((one) => one.id === id)!
  return factsOf({
    ...input,
    object,
    objects,
    subject: subjectOf(id, input)!,
    now,
  }).map(
    ({ term, value, mono, to }) =>
      `${term}: ${mono === true ? `\`${value}\`` : value}${to == null ? '' : ` -> ${to}`}`,
  )
}

describe('What the details say of an object', () => {
  it('U10 finds what stands behind each kind, and nothing for what is gone', () => {
    const input = { topology: topology(), devices: devices() }
    const kinds = mapObjects(input).map(
      ({ id, kind }) => `${kind} ${subjectOf(id, input)?.kind}`,
    )
    assert.deepEqual(
      [...new Set(kinds)].sort(),
      [
        'account account',
        'browser device',
        'browserPool pool',
        'browsers browsers',
        'device device',
        'host node',
        'machine machine',
        'master master',
        'node node',
        'vm vm',
        'vmPool pool',
      ].sort(),
    )
    for (const id of [
      'node:x',
      'account:x',
      'pool:x',
      'machine:9',
      'vm:x',
      'browsers:x',
      'browsers:fp-master',
      'device:x',
      'other',
    ])
      assert.equal(subjectOf(id, input), undefined, id)
    assert.equal(subjectOf('master', { topology: undefined }), undefined)
  })

  it('U10 lists the master’s facts, its own worker among them', () => {
    assert.deepEqual(
      facts('master', {
        topology: topology({
          master: topologyMaster({
            origin: 'https://builds.example.com',
            worker: linuxNode({ stage: 'ab12 build' }),
          }),
        }),
      }),
      [
        'Mason: `0.6.0`',
        'Platform: macOS 26.1 arm64',
        'Address: `https://builds.example.com`',
        'Workers: 1 of 1 idle',
        'Devices: 3',
        'Its own worker: Running ab12 build, 1 slot',
      ],
    )
    assert(
      facts('master', {
        topology: topology({ nodes: [], pools: [], vms: [] }),
        devices: [],
      }).includes('Workers: None yet'),
    )
  })

  it('U10 lists a node’s facts, and a host’s', () => {
    const host = `host:fp-mac`
    assert.deepEqual(
      facts('node:fp-mac', {
        topology: topology({
          pools: [buildPool({ account: host, provider: 'tart' })],
        }),
      }),
      [
        'Linked to: example-master -> master',
        'Now: Idle',
        'Kind: Worker',
        'Platform: macOS 15.1 arm64',
        'Mason: `0.6.0`',
        'Address: `192.168.1.20:9310`',
        'Slots: 2',
        'Labels: `setup, mac-signing`',
        'Free disk: 120.4 GB',
        'Xcode: `26.1, 16.4`',
        'Tools: `node 24.1 · java 21 · ruby 3.3 · cocoapods 1.16.2`',
        'Makes VMs with: Tart',
        'Fingerprint: `fp-mac`',
      ],
    )
    const off = facts('node:fp-mac', {
      topology: topology({
        nodes: [
          workerNode({
            fingerprint: 'fp-mac',
            status: 'offline',
            lastSeen: NOW - 3 * 3_600_000,
            inventory: undefined,
          }),
        ],
        pools: [
          buildPool({ account: host, provider: 'other' }),
          buildPool({ name: 'b', account: host, provider: undefined }),
        ],
      }),
    })
    assert(off.includes('Last seen: 3 h ago'))
    assert.equal(
      off.some((line) => /^(Platform|Xcode|Tools|Free disk)/.test(line)),
      false,
    )
    assert.deepEqual(
      facts('node:fp-host', {
        topology: topology({
          host: {
            origin: 'https://apps.example.com',
            region: 'sfo3',
            size: 's-1vcpu-1gb',
          },
        }),
      }),
      [
        'Linked to: example-master -> master',
        `Last seen: just now`,
        'Kind: Host',
        'Serves: https://apps.example.com',
        'Mason: `0.6.0`',
        'Address: `192.168.1.20:9310`',
        'Region: `sfo3`',
        'Size: `s-1vcpu-1gb`',
        'Fingerprint: `fp-host`',
      ],
    )
  })

  it('U10 lists an account’s facts, its spend once it is known', () => {
    assert.deepEqual(facts('account:example-cloud'), [
      'Provider: DigitalOcean',
      'Pools: 2',
    ])
    const share = { total: 61.8 } as NonNullable<
      CloudBudget['byAccount']
    >[string]
    const budget: CloudBudget = {
      monthly: 200,
      spent: 80,
      byAccount: { 'example-cloud': share },
    }
    assert.deepEqual(facts('account:example-cloud', { budget }), [
      'Provider: DigitalOcean',
      'Spent this month: $61.80',
      'Budget, all accounts: $200',
      'Pools: 2',
    ])
    assert(
      facts('account:example-farm', { budget }).includes(
        'Spent this month: $0.00',
      ),
    )
    assert.deepEqual(
      facts('account:a', {
        topology: topology({
          accounts: [{ id: 'a', name: 'A', provider: 'newer' }],
        }),
      }),
      ['Provider: newer', 'Pools: 0'],
    )
  })

  it('U10 lists a pool’s facts, browsers and both kinds of retirement', () => {
    assert.deepEqual(
      facts('pool:example-browsers', {
        topology: topology({
          pools: [
            browserPool({
              priceHourly: 0.76,
              browserProbe: {
                supported: ['generic'],
                browser: 'Chrome/143.0.1',
                at: NOW,
              },
            }),
          ],
        }),
      }),
      [
        'Account: Example cloud -> account:example-cloud',
        'Machines: 3 of at most 8',
        'Machine size: `s-2vcpu-4gb`',
        'Base image: ubuntu-24-04-x64',
        'Region: `sfo3`',
        'Labels: `setup`',
        'Generic: 2 browsers a machine',
        'Browser: Chrome 143.0.1',
        'Cost: $0.76 an hour each',
        'Retires after: 60 idle minutes or 24 hours',
      ],
    )
    const both = facts('pool:example-build', {
      topology: topology({
        pools: [
          buildPool({
            account: 'host:fp-mac',
            labels: ['builder', 'tester'],
            size: '',
            cpus: 4,
            memoryGb: 8,
            testerMaxHours: 8,
            testerIdleMinutes: 30,
          }),
        ],
      }),
    })
    assert.equal(both[0], 'Node: example-mac -> node:fp-mac')
    assert(both.includes('Machine size: `4 vCPU · 8 GB`'))
    assert.deepEqual(both.slice(-2), [
      'Builders retire after: 60 idle minutes or 24 hours',
      'Testers retire after: 30 idle minutes or 8 hours',
    ])
  })

  it('U10 lists a pool machine’s facts, and a VM’s', () => {
    const counts = { generic: 4, gpu: 0, videoDecode: 0, hevc: 0 }
    assert.deepEqual(
      facts('machine:21', {
        topology: topology({
          nodes: [
            linuxNode({ fingerprint: 'fp-browsers', stage: 'ab12 test' }),
          ],
          pools: [
            browserPool({
              machines: [
                {
                  id: 21,
                  state: 'ready',
                  name: 'example-vm-21',
                  fingerprint: 'fp-browsers',
                  browsers: {
                    offered: counts,
                    leased: { ...counts, generic: 1 },
                  },
                },
              ],
            }),
          ],
        }),
      }),
      [
        'Pool: example-browsers -> pool:example-browsers',
        'Runs: ab12 test',
        'Browsers: 1 of 4 in use',
        'Size: `s-2vcpu-4gb`',
        'VM ID: `example-vm-21`',
      ],
    )
    assert.deepEqual(facts('machine:22'), [
      'Pool: example-browsers -> pool:example-browsers',
      'Size: `s-2vcpu-4gb`',
    ])
    const vm = (fields: Parameters<typeof topologyVm>[0]): string[] =>
      facts('vm:tm-1', { topology: topology({ vms: [topologyVm(fields)] }) })
    assert.deepEqual(
      vm({ idleSince: NOW - 12 * 60_000, idleEndsAt: NOW + 18 * 60_000 }),
      [
        'Pool: example-build -> pool:example-build',
        'Size: `4 vCPU · 8 GB`',
        'Running: 1 m',
        'Ends in: 1 h',
        'Idle: 12 m of 30',
        'VM ID: `tm-1`',
      ],
    )
    // One whose pool is gone hangs from nothing it can name; one being removed has no end.
    assert.deepEqual(
      vm({ pool: 'gone', state: 'destroying', idleSince: NOW - 180_000 }),
      ['Size: `4 vCPU · 8 GB`', 'Running: 1 m', 'Idle: 3 m', 'VM ID: `tm-1`'],
    )
  })

  it('U10 lists a node’s browsers by set, one browser, and a device', () => {
    const list = [
      browser('web-1', 'mesh-mac', { lease: lease('sub-a') }),
      browser('web-2', 'mesh-mac', { features: ['gpu'] }),
      browser('web-3', 'mesh-mac', { features: ['gpu', 'videoDecode'] }),
      browser('web-4', 'mesh-master', { lease: lease() }),
      browser('web-5', 'mesh-gone', { lease: lease() }),
      phone({
        osVersion: '26.2',
        address: { ipv4: '198.51.100.20' } as EngineDevice['address'] & object,
      }),
    ]
    assert.deepEqual(facts('browsers:fp-mac', { devices: list }), [
      'Node: example-mac -> node:fp-mac',
      'In use: 1 of 3',
      'Generic: 1 browser',
      'GPU: 1 browser',
      'GPU + video decode: 1 browser',
    ])
    assert.deepEqual(facts('device:web-1@mesh-mac', { devices: list }), [
      'Pool: Browsers on example-mac -> browsers:fp-mac',
      'Runs on: example-mac',
      'Set: Generic',
      'Device ID: `web-1@mesh-mac`',
    ])
    assert(
      facts('device:web-4@mesh-master', { devices: list }).includes(
        'Runs on: example-master',
      ),
    )
    assert.equal(
      facts('device:web-5@mesh-gone', { devices: list })[0],
      'Runs on: mesh-gone',
    )
    assert.deepEqual(facts('device:phone-1@mesh-mac', { devices: list }), [
      'Node: example-mac -> node:fp-mac',
      'Type: iOS device',
      'Model: Example 15',
      'System: iOS 26.2',
      'Wi-Fi address: `198.51.100.20`',
      'Device ID: `phone-1@mesh-mac`',
    ])
  })

  it('U10 names a node’s browsers by the node', () => {
    const objects = mapObjects({ topology: topology(), devices: devices() })
    const of = (id: string): MapObject | undefined =>
      objects.find((one) => one.id === id)
    assert.equal(
      titleOf(of('browsers:fp-mac')!, of('node:fp-mac')),
      'Browsers on example-mac',
    )
    assert.equal(titleOf(of('node:fp-mac')!, of('master')), 'example-mac')
  })

  it('U10 warns of what a node has still to do, a phone’s preparation and a VM’s init script', () => {
    const device = (fields: Partial<EngineDevice>): string | undefined => {
      const warning = warningOf(
        subject('device:phone-1@mesh-mac', { devices: [phone(fields)] }),
        now,
      )
      return warning && `${warning.icon} ${warning.text}`
    }
    const prep = (fields: object): Partial<EngineDevice> => ({
      prep: fields as EngineDevice['prep'] & object,
    })
    assert.deepEqual(warningOf(subject('node:fp-mac'), now), {
      icon: 'warning',
      text: 'Still to do: Accept the Android SDK licences',
    })
    assert.equal(warningOf(subject('machine:21'), now), undefined)
    assert.equal(warningOf(subject('machine:22'), now), undefined)
    assert.equal(warningOf(subject('master'), now), undefined)
    assert.equal(device({}), undefined)
    assert.match(device(prep({ state: 'preparing' }))!, /^sync Preparing — /)
    assert.equal(
      device(prep({ state: 'failed', reason: 'the phone is locked' })),
      'warning Not ready: the phone is locked',
    )
    assert.match(device(prep({ state: 'ready' }))!, /^warning No address/)
    assert.equal(
      device({
        ...prep({ state: 'ready' }),
        address: { ipv4: '198.51.100.20' } as EngineDevice['address'] & object,
      }),
      undefined,
    )
    const vm = (initExit?: number): string | undefined =>
      warningOf(
        {
          kind: 'vm',
          vm: topologyVm(initExit == null ? {} : { initExit }),
        },
        now,
      )?.text
    assert.equal(vm(3), 'The init script ended with exit code 3.')
    assert.equal(vm(0), undefined)
    assert.equal(vm(), undefined)
  })

  it('U10 reads a load only of what has one', () => {
    const vm = (fields: Parameters<typeof topologyVm>[0]): Subject => ({
      kind: 'vm',
      vm: topologyVm(fields),
    })
    const macos = { os: 'macos', version: '26', arch: 'arm64' }
    const load = '/api/v2/topology/load?'
    for (const [one, path, coming] of [
      [subject('master'), `${load}master=1`, false],
      [subject('node:fp-mac'), `${load}node=fp-mac`, false],
      [subject('machine:21'), `${load}node=fp-browsers`, false],
      [subject('machine:22'), undefined, true],
      [vm({}), `${load}vm=tm-1`, false],
      [vm({ state: 'creating' }), undefined, true],
      [vm({ state: 'busy', monitor: nodeReading() }), `${load}vm=tm-1`, false],
      [vm({ platform: macos }), undefined, false],
      [subject('account:example-cloud'), undefined, false],
      [subject('pool:example-build'), undefined, false],
      [subject('browsers:fp-mac'), undefined, false],
      [subject('device:phone-1@mesh-mac'), undefined, false],
    ] as Array<[Subject, string | undefined, boolean]>) {
      assert.equal(loadPathOf(one), path, one.kind)
      assert.equal(isComingUp(one), coming, one.kind)
    }
    assert.equal(loadPathOf(undefined), undefined)
  })

  it('U10 leads each kind to its page, and another person’s VM to none', () => {
    const to = (id: string): string | undefined => placeOf(subject(id))?.to
    assert.equal(to('master'), '/settings')
    assert.equal(to('node:fp-mac'), '/nodes#node-1')
    assert.equal(to('node:fp-host'), '/nodes#node-3')
    assert.equal(to('machine:21'), '/nodes#node-2')
    assert.equal(to('machine:22'), '/cloud')
    assert.equal(
      placeOf({
        kind: 'node',
        node: workerNode({ managedBy: 'cloud' }),
      })?.to,
      '/cloud',
      'one that Cloud made',
    )
    assert.equal(to('account:example-cloud'), '/cloud')
    assert.equal(to('pool:example-build'), '/cloud')
    assert.equal(to('vm:tm-1'), '/test-devices?tab=vms')
    assert.equal(to('browsers:fp-mac'), '/test-devices')
    assert.equal(to('device:web-1@mesh-mac'), '/test-devices')
    assert.equal(
      placeOf({
        kind: 'vm',
        vm: topologyVm({ mine: false, purpose: undefined }),
      }),
      undefined,
    )
  })

  it('U10 takes the lease there is and the reservation that starts first', () => {
    const at = (hours: number): EngineHold => ({
      holder: `sub-${hours}`,
      startsAt: new Date(NOW + hours * 3_600_000).toISOString(),
      expiresAt: new Date(NOW + (hours + 1) * 3_600_000).toISOString(),
    })
    const { lease: held, next } = holdsOf({
      kind: 'device',
      device: phone({ lease: lease('sub-a'), reservations: [at(5), at(2)] }),
    })
    assert.equal(held?.holder, 'sub-a')
    assert.equal(next?.holder, 'sub-2')
    assert.deepEqual(holdsOf(subject('master')), {})
    assert.deepEqual(holdsOf(undefined), {})
  })

  it('U10 has a host’s facts without what the master does not say', () => {
    const list = facts('node:h', {
      topology: topology({ nodes: [hostNode({ fingerprint: 'h' })] }),
    })
    assert.equal(
      list.some((line) => /^(Serves|Region|Size)/.test(line)),
      false,
    )
  })
})
