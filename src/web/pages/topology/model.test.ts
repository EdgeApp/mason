import assert from 'node:assert/strict'
import type { CloudBudget, TopologyVm } from '../../../shared/api/index.js'
import type { EngineDevice } from '../../../shared/api/testDevices.js'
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
import { linuxNode, nodeReading, workerNode } from '../../test/nodes.js'
import {
  bareAddress,
  browserHolders,
  childrenOf,
  machineState,
  mapObjects,
  objectLabel,
  sameObject,
  type MapInput,
  type MapObject,
} from './model.js'

const byId = (input: MapInput): Map<string, MapObject> =>
  new Map(mapObjects(input).map((object) => [object.id, object]))
const whole = (): MapInput => ({ topology: topology(), devices: devices() })
/** One device's object. */
const deviceObject = (fields: Partial<EngineDevice>): MapObject =>
  mapObjects({ topology: topology(), devices: [phone(fields)] }).find(
    ({ kind }) => kind === 'device',
  )!

describe('The map’s objects', () => {
  it('U7 puts each kind under its parent, and a parent before what is under it', () => {
    const objects = mapObjects(whole())
    assert.deepEqual(
      objects.map(({ id, kind, parent, temporary, loose }) =>
        [
          id,
          kind,
          parent ?? '-',
          temporary ? 'temporary' : '',
          loose ? 'loose' : '',
        ]
          .join(' ')
          .trim(),
      ),
      [
        'master master -',
        'node:fp-mac node master',
        'node:fp-host host master',
        'account:example-cloud account master',
        'account:example-farm account master',
        'pool:example-build vmPool account:example-cloud',
        'machine:11 machine pool:example-build temporary',
        'pool:example-browsers browserPool account:example-cloud',
        'machine:21 machine pool:example-browsers temporary',
        'machine:22 machine pool:example-browsers temporary',
        'vm:tm-1 vm pool:example-build temporary',
        'browsers:fp-mac browsers node:fp-mac',
        'device:phone-1@mesh-mac device node:fp-mac',
        'device:tablet@mesh-master device master',
        'device:df-1@mesh-master device account:example-farm temporary',
        'device:web-1@mesh-mac browser browsers:fp-mac temporary',
        'device:web-3@mesh-browsers browser pool:example-browsers temporary',
      ],
    )
    const seen = new Set<string>()
    for (const { id, parent } of objects) {
      assert(parent == null || seen.has(parent), `${id} is after ${parent}`)
      seen.add(id)
    }
    assert.equal(seen.size, objects.length)
  })

  it('U7 hangs a pool from its account, its host, or the master', () => {
    const at = (account: string, fields = {}): string => {
      const { parent, loose } = byId({
        topology: topology({
          pools: [buildPool({ account })],
          vms: [],
          ...fields,
        }),
      }).get('pool:example-build')!
      return `${parent}${loose ? ' loose' : ''}`
    }
    assert.equal(at('example-cloud'), 'account:example-cloud')
    assert.equal(at('host:fp-mac'), 'node:fp-mac')
    // The master's own computer can host VMs, by its worker's fingerprint too.
    assert.equal(at('host:fp-master'), 'master')
    assert.equal(
      at('host:fp-inside', {
        master: topologyMaster({
          worker: workerNode({ fingerprint: 'fp-inside' }),
        }),
      }),
      'master',
    )
    assert.equal(at('host:fp-gone'), 'master loose')
    assert.equal(at('gone-account'), 'master loose')
  })

  it('U7 hangs what it cannot place from the master, loose', () => {
    const objects = byId({
      topology: topology({
        deviceFarmAccount: undefined,
        vms: [
          topologyVm({ pool: 'gone' }),
          topologyVm({ id: 'tm-2', pool: undefined }),
        ],
      }),
      devices: [
        phone({ id: 'lost@elsewhere' }),
        phone({ id: 'df-9@mesh-mac', localId: 'df-9' }),
        browser('web-9', 'elsewhere', { lease: lease() }),
        browser('web-10', 'elsewhere'),
      ],
    })
    for (const id of [
      'vm:tm-1',
      'vm:tm-2',
      'device:lost@elsewhere',
      'device:df-9@mesh-mac',
      'device:web-9@elsewhere',
    ]) {
      const object = objects.get(id)!
      assert.deepEqual([object.parent, object.loose], ['master', true], id)
    }
    assert(!objects.has('device:web-10@elsewhere'))
  })

  it('U7 keeps a pool machine’s id as its node pairs, and draws that node once', () => {
    const before = byId({
      topology: topology({
        pools: [
          browserPool({
            machines: [{ id: 21, state: 'pairing', name: 'example-vm' }],
          }),
        ],
        nodes: [],
      }),
    })
    assert.deepEqual(
      [before.get('machine:21')!.name, before.get('machine:21')!.state!.group],
      ['example-vm', 'changing'],
    )
    const after = byId(whole())
    const machine = after.get('machine:21')!
    assert.deepEqual(
      [machine.name, machine.state!.word, machine.cpu, machine.detail],
      [
        'example-browsers-21',
        machineState('busy').word,
        'CPU 42%',
        's-2vcpu-4gb',
      ],
    )
    assert(!after.has('node:fp-browsers'))
    // One with neither a node nor a name goes by its pool and number.
    assert.equal(after.get('machine:22')!.name, 'example-browsers 22')
  })

  it('U7 says a pool machine’s system in the words of its pool’s VMs, paired or not, and its node’s address', () => {
    const machines = (
      image: string,
      { os = 'linux', vms = [] as TopologyVm[] } = {},
    ): MapObject[] =>
      mapObjects({
        topology: topology({
          nodes: [
            linuxNode({
              fingerprint: 'fp-browsers',
              host: '192.0.2.21',
              port: 9310,
              inventory: { ...linuxNode().inventory!, os },
            }),
          ],
          pools: [browserPool({ image })],
          vms,
        }),
      }).filter(({ kind }) => kind === 'machine')
    for (const [image, words] of [
      ['ubuntu-24-04-x64', 'Ubuntu Linux'],
      ['centos-stream-9-x64', 'Centos stream Linux'],
      ['debian', 'Debian Linux'],
      ['macos-tahoe-base', 'macOS'],
      ['macos', 'macOS'],
      ['9000', 'Linux'],
    ] as const)
      assert.deepEqual(
        machines(image).map(({ platform }) => platform),
        [words, words],
        image,
      )
    // A template's number says nothing: a VM made from it does, else the node.
    const vms = [
      topologyVm({
        pool: 'example-browsers',
        platform: { os: 'debian', version: '13', arch: 'x64' },
      }),
    ]
    assert.deepEqual(
      machines('9000', { vms }).map(({ platform }) => platform),
      ['Debian Linux', 'Debian Linux'],
    )
    assert.deepEqual(
      machines('9000', { os: 'windows' }).map(({ platform }) => platform),
      ['Windows', 'Linux'],
    )
    const [paired, pairing] = machines('ubuntu-24-04-x64')
    assert.deepEqual(
      [paired!.address, pairing!.address],
      ['192.0.2.21', undefined],
    )
    assert.match(objectLabel(paired!, 0), /, Ubuntu Linux$/)
  })

  it('U7 makes the worker inside the master no object, and gives the master its state', () => {
    const plain = byId(whole())
    assert.equal(plain.get('master')!.state, undefined)
    const objects = byId({
      topology: topology({
        master: topologyMaster({
          worker: workerNode({ fingerprint: 'fp-master', status: 'busy' }),
          monitor: nodeReading({ cpuPercent: 7.5 }),
        }),
      }),
    })
    assert(!objects.has('node:fp-master'))
    const master = objects.get('master')!
    assert.deepEqual(
      [master.state!.group, master.detail, master.cpu, master.mark],
      ['use', 'macOS 26.1 arm64', 'CPU 8%', 'apple'],
    )
  })

  it('U7 counts the browsers a node offers and draws only those in use', () => {
    const objects = byId(whole())
    assert.equal(objects.get('browsers:fp-mac')!.detail, '1 of 2 in use')
    assert(!objects.has('browsers:fp-browsers'))
    assert(!objects.has('device:web-2@mesh-mac'))
    const onMaster = byId({
      topology: topology(),
      devices: [browser('web-5', 'mesh-master')],
    })
    assert.deepEqual(
      [
        onMaster.get('browsers:fp-master')!.parent,
        onMaster.get('browsers:fp-master')!.detail,
      ],
      ['master', '0 of 1 in use'],
    )
    assert.deepEqual(browserHolders(devices()), ['sub-a', 'sub-b'])
    assert.deepEqual(browserHolders(), [])
  })

  it('U7 says a line under each name, and none it does not know', () => {
    const lines = byId(whole())
    const line = (id: string): string | undefined => lines.get(id)!.detail
    assert.equal(line('node:fp-mac'), 'macOS 15.1 arm64')
    assert.equal(line('node:fp-host'), undefined)
    assert.equal(line('account:example-cloud'), undefined)
    assert.equal(line('pool:example-build'), '1 of 3 machines')
    // The test machines made in a pool count, as they do toward its limit.
    assert.equal(line('pool:example-browsers'), '3 of 8 machines')
    assert.equal(line('vm:tm-1'), '4 vCPU · 8 GB')
    assert.equal(line('device:phone-1@mesh-mac'), 'Example 15')
    assert.equal(line('device:web-1@mesh-mac'), undefined)
    assert.equal(lines.get('node:fp-mac')!.cpu, 'CPU 12%')
    assert.equal(lines.get('vm:tm-1')!.cpu, undefined)
    const known = byId({
      ...whole(),
      budget: {
        byAccount: { 'example-cloud': { total: 41.2 } },
      } as unknown as CloudBudget,
      names: { 'sub-a': 'Example Person' },
    })
    assert.equal(
      known.get('account:example-cloud')!.detail,
      '$41.20 this month',
    )
    assert.equal(known.get('account:example-farm')!.detail, '$0.00 this month')
    assert.equal(known.get('device:web-1@mesh-mac')!.detail, 'Example Person')
    assert.equal(known.get('device:web-3@mesh-browsers')!.detail, undefined)
    // An older master's budget does not say each account's.
    assert.equal(
      byId({ ...whole(), budget: {} as CloudBudget }).get(
        'account:example-cloud',
      )!.detail,
      undefined,
    )
    // Offline, a node's last reading is no news.
    const off = byId({
      topology: topology({
        nodes: [
          workerNode({
            fingerprint: 'fp-mac',
            status: 'offline',
            monitor: nodeReading(),
          }),
        ],
      }),
    })
    assert.equal(off.get('node:fp-mac')!.cpu, undefined)
    assert.equal(off.get('node:fp-mac')!.state!.group, 'offline')
  })

  it('U7 names a VM’s system in words, whatever its image calls it', () => {
    const named = (os: string): string | undefined =>
      byId({
        topology: topology({
          vms: [topologyVm({ platform: { os, version: '1', arch: 'x64' } })],
        }),
      }).get('vm:tm-1')!.platform
    assert.deepEqual(
      ['linux', 'macos', 'ubuntu', 'centos-stream', 'almalinux'].map(named),
      ['Linux', 'macOS', 'Ubuntu Linux', 'Centos stream Linux', 'Alma Linux'],
    )
  })

  it('U7 names another person’s VM only as a VM', () => {
    const objects = byId({
      topology: topology({
        vms: [
          topologyVm({ mine: false, purpose: undefined, size: 'example-size' }),
        ],
      }),
    })
    const vm = objects.get('vm:tm-1')!
    assert.deepEqual([vm.name, vm.detail], ['VM', 'example-size'])
  })

  it('U7 gives every state one of the five groups, and an unknown one its own word', () => {
    const groups: Record<string, string> = {
      idle: 'free',
      ready: 'free',
      busy: 'use',
      offline: 'offline',
      creating: 'changing',
      installing: 'changing',
      initializing: 'changing',
      pairing: 'changing',
      updating: 'changing',
      snapshotting: 'changing',
      restoring: 'changing',
      retiring: 'changing',
      removing: 'changing',
      destroying: 'changing',
      destroyed: 'changing',
      error: 'attention',
      'init-failed': 'attention',
      'something-new': 'changing',
      constructor: 'changing',
    }
    for (const [key, group] of Object.entries(groups)) {
      const state = machineState(key)
      assert.equal(state.group, group, key)
      assert(state.word !== '' && state.icon != null, key)
    }
    assert.match(machineState('something-new').word, /something.new/i)
    const states: Array<[Partial<EngineDevice>, string, string]> = [
      [{}, 'Free', 'free'],
      [{ lease: lease() }, 'Taken', 'use'],
      [{ available: false }, 'Busy', 'use'],
      [{ state: 'offline' }, 'Offline', 'offline'],
      [
        { prep: { state: 'preparing' } as EngineDevice['prep'] & object },
        'Preparing',
        'changing',
      ],
      [
        { prep: { state: 'failed' } as EngineDevice['prep'] & object },
        'Not ready',
        'attention',
      ],
      [
        { prep: { state: 'ready' } as EngineDevice['prep'] & object },
        'Unavailable',
        'attention',
      ],
    ]
    for (const [fields, word, group] of states) {
      const { state } = deviceObject(fields)
      assert.deepEqual([state!.word, state!.group], [word, group])
    }
  })

  it('U7 pictures each platform', () => {
    const pictures: Array<[Partial<EngineDevice>, string]> = [
      [{}, 'iphone'],
      [{ kind: 'simulator' }, 'simulator'],
      [{ platform: 'ipados' }, 'ipad'],
      [{ platform: 'ipados', kind: 'simulator' }, 'simulator'],
      [{ platform: 'android' }, 'android'],
      [{ platform: 'android', kind: 'emulator' }, 'emulator'],
      [{ platform: 'tvos' }, 'tv'],
      [{ platform: 'macos' }, 'macScreen'],
      [{ platform: 'mock' }, 'device'],
    ]
    for (const [fields, picture] of pictures)
      assert.equal(deviceObject(fields).picture, picture)
    const node = (os: string): MapObject => {
      const card = workerNode({ fingerprint: 'fp-mac' })
      return byId({
        topology: topology({
          nodes: [{ ...card, inventory: { ...card.inventory!, os } }],
        }),
      }).get('node:fp-mac')!
    }
    assert.equal(node('macos').picture, 'mac')
    assert.equal(node('windows').picture, 'windows')
    assert.equal(node('linux').picture, 'server')
  })

  it('U7 draws what the caller may not read as nothing', () => {
    const objects = mapObjects({
      topology: {
        master: topologyMaster({ meshName: undefined }),
        nodes: [],
        hidden: ['pools', 'vms', 'accounts'],
      },
    })
    assert.deepEqual(
      objects.map(({ id }) => id),
      ['master'],
    )
  })

  it('U7 tells a change from none, and names an object whole', () => {
    const first = mapObjects(whole())
    const again = mapObjects(whole())
    assert(first.every((object, n) => sameObject(object, again[n]!)))
    const free = deviceObject({})
    assert(!sameObject(free, deviceObject({ lease: lease() })))
    assert(!sameObject(free, { ...free, cpu: 'CPU 1%' }))
    const children = childrenOf(first)
    assert.deepEqual(
      children.get('pool:example-build')!.map(({ id }) => id),
      ['machine:11', 'vm:tm-1'],
    )
    assert.equal(objectLabel(free, 0), 'Device Example phone, Free, iOS device')
    assert.equal(
      objectLabel(first.find(({ id }) => id === 'pool:example-build')!, 2),
      'VM pool example-build, 2 under it',
    )
  })

  it('U11 says an address bare: no scheme, port or path', () => {
    for (const [said, bare] of [
      ['192.0.2.7:4000', '192.0.2.7'],
      ['https://example-master.test:8443/', 'example-master.test'],
      ['http://[2001:db8::1]:80', '[2001:db8::1]'],
      ['example-node', 'example-node'],
      ['', undefined],
      [undefined, undefined],
    ] as const)
      assert.equal(bareAddress(said), bare, String(said))
  })
})
