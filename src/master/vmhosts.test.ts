import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer, type AddressInfo, type Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'mocha'
import { Link, type MethodTable } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import type { TartFacts, VmHostFacts } from '../shared/api/vmHosts.js'
import { FakeTart } from '../test/fakeTart.js'
import { VmHost, type VmCreate, type VmState } from '../vmhost/host.js'
import { ProxmoxHost } from '../vmhost/proxmox.js'
import { vmHostMethods } from '../worker/vmhost.js'
import {
  RemoteVmHost,
  StoredVmHostFacts,
  VmHostCapacity,
  VmHosts,
  VmHostUnavailable,
} from './vmhosts.js'
import { SchedulerHarness } from '../test/schedulerHarness.js'

const resources = {
  cores: 10,
  memoryMb: 64 * 1024,
  diskGb: 994,
  freeDiskGb: 290,
}

function linkPair(worker: MethodTable): [Link, Link] {
  const [a, b] = memoryPair()
  return [
    new Link(a, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {},
    }),
    new Link(b, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: worker,
    }),
  ]
}

/** A worker's VM host over FakeTart, reached through a real link. */
function node(options: { hosts?: boolean } = {}): {
  tart: FakeTart
  host: VmHost
  master: Link
  worker: Link
  changes: number[]
  installs: number[]
} {
  const tart = new FakeTart()
  const host = new VmHost({
    dir: mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'vmhosts-'),
    ),
    tart: tart.cli(),
    resources: (): typeof resources => resources,
    brew: (): boolean => true,
    sleep: async (): Promise<void> => undefined,
  })
  const changes: number[] = []
  const installs: number[] = []
  const [master, worker] = linkPair(
    vmHostMethods({
      host: () => (options.hosts === false ? undefined : host),
      proxmoxSetup: async () => ({ ok: false, steps: [] }),
      proxmoxTemplate: async () => ({ ok: false, steps: [] }),
      proxmoxWan: async () => ({ ok: false, steps: [] }),
      installTart: async () => {
        installs.push(1)
        return {
          ok: true,
          log: 'Installed Tart 2.43.0\n',
          facts: await host.facts(),
        }
      },
      changed: async () => {
        changes.push(1)
        return await host.facts()
      },
    }),
  )
  return { tart, host, master, worker, changes, installs }
}

const facts = (extra: Partial<TartFacts> = {}): TartFacts => ({
  backend: 'tart',
  tartVersion: '2.43.0',
  brew: true,
  cores: 10,
  freeCores: 10,
  memoryGb: 64,
  subscribableGb: 58,
  freeMemoryGb: 58,
  keptGb: 6,
  diskGb: 994,
  freeDiskGb: 290,
  macosGuests: 0,
  maxMacosGuests: 2,
  vms: [],
  images: [],
  ...extra,
})

describe('Stored VM host facts', () => {
  it('reads a node’s facts once, and again only after its inventory is stored', () => {
    const facts = new Map<string, VmHostFacts>()
    const reads: string[] = []
    const stored = new StoredVmHostFacts((fingerprint) => {
      reads.push(fingerprint)
      return facts.get(fingerprint)
    })
    const h = new SchedulerHarness({
      inventoryStored: (fingerprint): void => {
        stored.forget(fingerprint)
      },
    })
    // A host that has reported none is not read again on each lookup.
    for (let i = 0; i < 5; i++) assert.equal(stored.get('fp-pve'), undefined)
    assert.deepEqual(reads, ['fp-pve'])
    const proxmox = {
      backend: 'proxmox',
      arch: 'arm64',
    } as unknown as VmHostFacts
    facts.set('fp-pve', proxmox)
    assert.equal(stored.get('fp-pve'), undefined)
    // Storing the node's inventory makes the next lookup read it.
    h.worker({ name: 'pve' })
    assert.equal(stored.get('fp-pve'), proxmox)
    assert.equal(stored.get('fp-pve'), proxmox)
    assert.deepEqual(reads, ['fp-pve', 'fp-pve'])
  })
})

describe('VM hosts on the master', () => {
  const servers: Server[] = []
  after(() => {
    for (const server of servers) server.close()
  })

  it('U3.1 lists the workers that report a VM host, an online one fresh and an offline one as last reported', async () => {
    const online = node()
    online.tart.foreign('dev', { os: 'darwin', cpus: 4, memoryMb: 8192 })
    const stored = new Map<string, { vmHost?: TartFacts }>([
      ['fp-macmini', { vmHost: facts({ freeCores: 9 }) }],
      ['fp-away', { vmHost: facts({ tartVersion: null }) }],
      ['fp-linux', {}],
    ])
    stored.set('fp-pool', { vmHost: facts() })
    const records = [
      { fingerprint: 'fp-macmini', name: 'macmini', role: 'worker' },
      { fingerprint: 'fp-away', name: 'away', role: 'worker' },
      { fingerprint: 'fp-linux', name: 'linux', role: 'worker' },
      { fingerprint: 'fp-new', name: 'new', role: 'worker' },
      { fingerprint: 'fp-host', name: 'host', role: 'host' },
      // A pool machine of this master's, a rented Mac, never hosts VMs.
      { fingerprint: 'fp-pool', name: 'rented', role: 'worker' },
    ]
    const hosts = new VmHosts({
      nodes: {
        list: (): Array<{
          fingerprint: string
          name: string
          role: string
        }> => records,
        get: (
          fingerprint,
        ): { fingerprint: string; name: string; role: string } | undefined =>
          records.find((record) => record.fingerprint === fingerprint),
        link: (fingerprint): Link | undefined =>
          fingerprint === 'fp-macmini' ? online.master : undefined,
      },
      vmHost: (fingerprint): VmHostFacts | undefined =>
        stored.get(fingerprint)?.vmHost,
      excluded: (fingerprint): boolean => fingerprint === 'fp-pool',
    })
    const views = await hosts.list()
    assert.deepEqual(
      views.map((view) => [
        view.name,
        view.online,
        view.facts.freeCores,
        (view.facts as TartFacts).tartVersion,
      ]),
      [
        ['macmini', true, 6, '2.43.0'],
        ['away', false, 10, null],
      ],
    )
    assert.equal((hosts.facts('fp-away') as TartFacts).tartVersion, null)
    assert.equal(hosts.get('fp-linux'), undefined)
    assert.equal(hosts.get('fp-host'), undefined)
    assert.equal(hosts.get('fp-pool'), undefined)
    assert.equal(hosts.named('fp-pool'), undefined)
    assert(hosts.get('fp-macmini') instanceof RemoteVmHost)
    await assert.rejects(hosts.get('fp-away')!.facts(), VmHostUnavailable)
    assert.throws(
      () => hosts.get('fp-away')!.tunnel('mason-x', 22),
      VmHostUnavailable,
    )
    // A host that does not answer in time is listed with what it reported.
    const silent = new VmHosts({
      nodes: {
        list: (): Array<{
          fingerprint: string
          name: string
          role: string
        }> => [{ fingerprint: 'fp-macmini', name: 'macmini', role: 'worker' }],
        get: ():
          | { fingerprint: string; name: string; role: string }
          | undefined => ({
          fingerprint: 'fp-macmini',
          name: 'macmini',
          role: 'worker',
        }),
        link: (): Link => node({ hosts: false }).master,
      },
      vmHost: (fingerprint): VmHostFacts | undefined =>
        stored.get(fingerprint)?.vmHost,
      factsTimeoutMs: 1000,
    })
    assert.equal((await silent.list())[0]!.facts.freeCores, 9)
  })

  it('waits a short while for a slow host’s facts, lists the ones it last reported meanwhile, and asks it once at a time', async () => {
    let answer: (facts: VmHostFacts) => void = () => undefined
    let asked = 0
    const slow = {
      request: async (): Promise<unknown> => {
        asked++
        return await new Promise((resolve) => (answer = resolve))
      },
    } as unknown as Link
    const record = { fingerprint: 'fp-slow', name: 'slow', role: 'worker' }
    let reported = facts({ freeCores: 9 })
    const hosts = new VmHosts({
      nodes: {
        list: (): Array<typeof record> => [record],
        get: (): typeof record => record,
        link: (): Link => slow,
      },
      vmHost: (): VmHostFacts => reported,
      factsWaitMs: 50,
    })
    const started = Date.now()
    const [first, second] = await Promise.all([hosts.list(), hosts.list()])
    assert(Date.now() - started < 1000)
    assert.deepEqual(
      [first[0]!.facts.freeCores, second[0]!.facts.freeCores],
      [9, 9],
    )
    assert.equal(asked, 1)
    answer(facts({ freeCores: 3 }))
    await new Promise((resolve) => setImmediate(resolve))
    // A late answer serves no later listing: the facts the worker reported
    // since (after a setup or a new VM, say) may be newer.
    reported = facts({ freeCores: 4 })
    assert.equal((await hosts.list())[0]!.facts.freeCores, 4)
    assert.equal(asked, 2)
  })

  it('U11 counts a node’s VM work while it runs, reads aside, and starts none while the node is held', async () => {
    let held = false
    const ends: Array<(error?: Error) => void> = []
    const hosts = new VmHosts({
      nodes: {
        list: (): never[] => [],
        get: (): never =>
          ({ fingerprint: 'fp', name: 'n', role: 'worker' }) as never,
        link: (): never =>
          ({
            request: async (): Promise<unknown> =>
              await new Promise((resolve, reject) => {
                ends.push((error) => {
                  if (error == null) resolve({})
                  else reject(error)
                })
              }),
          }) as never,
      },
      vmHost: (): VmHostFacts => facts({}),
      held: (): boolean => held,
    })
    const remote = hosts.get('fp')!
    const reading = remote.list('mason-')
    assert(!hosts.busy('fp'))
    ends.pop()!()
    await reading
    const making = remote.destroy('a')
    const failing = remote.stop('b')
    assert(hosts.busy('fp'))
    assert(!hosts.busy('other'))
    ends.shift()!()
    await making
    assert(hosts.busy('fp'), 'the other goes on')
    held = true
    await assert.rejects(remote.destroy('c'), /about to restart for an update/)
    ends.shift()!(new Error('Tart failed'))
    await assert.rejects(failing, /Tart failed/)
    assert(!hosts.busy('fp'))
    const read = remote.get('a')
    ends.pop()!()
    await read
  })

  it('U3.2 makes, provisions, snapshots and destroys a VM through the worker, and reads a refusal as capacity', async () => {
    const { tart, master, changes, installs } = node()
    const remote = new RemoteVmHost('fp', () => master)
    assert.equal((await remote.facts()).cores, 10)
    assert.equal(
      (await remote.pull('ubuntu')).images.find(
        (image) => image.id === 'ubuntu',
      )?.pulled,
      true,
    )
    const made = await remote.create({
      name: 'mason-a-1',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
    })
    assert.deepEqual(made, {
      name: 'mason-a-1',
      state: 'running',
      os: 'linux',
      ip: '192.168.64.2',
    })
    assert.deepEqual(await remote.get('mason-a-1'), made)
    assert.deepEqual(
      (await remote.list('mason-a-')).map((vm) => vm.name),
      ['mason-a-1'],
    )
    assert.deepEqual(await remote.vnc('mason-a-1'), {
      port: 5900,
      password: 'pw-mason-a-1',
    })
    await assert.rejects(
      remote.create({
        name: 'mason-big',
        image: 'ubuntu',
        cpus: 9,
        memoryGb: 1,
        diskGb: 20,
      }),
      (error: Error) =>
        error instanceof VmHostCapacity &&
        /9 vCPUs do not fit/.test(error.message),
    )
    await assert.rejects(
      remote.create({
        name: 'Bad',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      (error: Error) =>
        !(error instanceof VmHostCapacity) &&
        /not a Mason VM name/.test(error.message),
    )
    await assert.rejects(
      remote.create({
        name: 'mason-c',
        image: 'ubuntu',
        cpus: 1.5,
        memoryGb: 1,
        diskGb: 20,
      }),
      /cpus must be a whole number from 1 to 1024/,
    )
    assert.deepEqual(await remote.snapshot('mason-a-1', 'mason-a-snap'), {
      name: 'mason-a-snap',
      diskGb: 20,
    })
    assert.equal(await remote.hasSnapshot('mason-a-snap'), true)
    assert.deepEqual(
      (await remote.snapshots('mason-a-')).map((entry) => entry.name),
      ['mason-a-snap'],
    )
    await remote.stop('mason-a-1')
    await remote.destroy('mason-a-1')
    const next = await remote.create({
      name: 'mason-a-2',
      from: 'mason-a-snap',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    assert.equal(next.os, 'linux')
    await remote.deleteSnapshot('mason-a-snap')
    assert.equal(await remote.hasSnapshot('mason-a-snap'), false)
    assert(!tart.vms.has('mason-a-1'))
    // Each VM made, stopped, destroyed or snapshotted told the master.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(changes.length, 6)
    assert.deepEqual(await remote.installTart(), {
      ok: true,
      log: 'Installed Tart 2.43.0\n',
      facts: await remote.facts(),
    })
    assert.equal(installs.length, 1)
    await assert.rejects(
      remote.provision('mason-a-2', ''),
      /script must be a string/,
    )
    await assert.rejects(remote.get(''), /name must be a string/)
  })

  it('U2.7 passes a create’s and a restore’s public address to a Proxmox host, refusing a bad one first and never taking a MAC', async () => {
    const made: VmCreate[] = []
    const restored: unknown[][] = []
    const proxmox = new ProxmoxHost({
      dir: mkdtempSync(
        path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'vmhosts-pve-'),
      ),
      helper: async (): Promise<never> => {
        throw new Error('no node here')
      },
    })
    proxmox.create = async (spec): Promise<VmState> => {
      made.push(spec)
      return { name: spec.name, state: 'running', os: 'linux' }
    }
    proxmox.restore = async (...args): Promise<VmState> => {
      restored.push(args)
      return { name: args[0], state: 'running', os: 'linux' }
    }
    const tart = node()
    const [master] = linkPair(
      vmHostMethods({
        host: () => proxmox,
        proxmoxSetup: async () => ({ ok: false, steps: [] }),
        proxmoxTemplate: async () => ({ ok: false, steps: [] }),
        proxmoxWan: async () => ({ ok: false, steps: [] }),
        installTart: async () => ({ ok: false, log: '' }),
        changed: async () => undefined,
      }),
    )
    const spec = {
      name: 'mason-tm-a',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    }
    await master.request('vmhost.create', {
      ...spec,
      wan: { ip: '198.51.100.136', inbound: 'pool', mac: '02:00:00:00:00:01' },
    })
    assert.deepEqual(made, [
      { ...spec, wan: { ip: '198.51.100.136', inbound: 'pool' } },
    ])
    await new RemoteVmHost('fp', () => master).restore(
      'mason-tm-a',
      'mason-tm-a-s1',
      { wan: { ip: '198.51.100.135', inbound: 'open' } },
    )
    await master.request('vmhost.restore', {
      name: 'mason-tm-a',
      snapshot: 'mason-tm-a-s1',
    })
    assert.deepEqual(restored, [
      [
        'mason-tm-a',
        'mason-tm-a-s1',
        { wan: { ip: '198.51.100.135', inbound: 'open' } },
      ],
      ['mason-tm-a', 'mason-tm-a-s1', {}],
    ])
    for (const [wan, message] of [
      [
        { ip: '2a01:4f9::2', inbound: 'open' },
        /wan.ip must be an IPv4 address/,
      ],
      [{ ip: '198.51.100.300', inbound: 'open' }, /wan.ip must be an IPv4/],
      [{ inbound: 'open' }, /wan.ip must be an IPv4 address/],
      [
        { ip: '198.51.100.136', inbound: 'all' },
        /wan.inbound must be open or pool/,
      ],
      [{ ip: '198.51.100.136' }, /wan.inbound must be open or pool/],
      ['198.51.100.136', /wan must be an object/],
    ] as const) {
      await assert.rejects(
        master.request('vmhost.create', { ...spec, wan }),
        message,
      )
      await assert.rejects(
        master.request('vmhost.restore', {
          name: 'mason-tm-a',
          snapshot: 'mason-tm-a-s1',
          wan,
        }),
        message,
      )
    }
    assert.equal(made.length, 1)
    assert.equal(restored.length, 2)
    // A Mac has no public addresses to give.
    const wan = { ip: '198.51.100.136', inbound: 'open' }
    await assert.rejects(
      tart.master.request('vmhost.create', {
        name: 'mason-a-1',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
        wan,
      }),
      /not a Proxmox node/,
    )
    await assert.rejects(
      tart.master.request('vmhost.restore', {
        name: 'mason-a-1',
        snapshot: 'mason-a-s1',
        wan,
      }),
      /not a Proxmox node/,
    )
  })

  it('U3.3 a node that hosts no VMs refuses every request', async () => {
    const { master } = node({ hosts: false })
    const remote = new RemoteVmHost('fp', () => master)
    await assert.rejects(remote.facts(), /This node does not host VMs/)
    await assert.rejects(remote.installTart(), /This node does not host VMs/)
    // A node that hosts no VMs is not short of room.
    await assert.rejects(
      remote.create({
        name: 'mason-a-1',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      (error: Error) =>
        !(error instanceof VmHostCapacity) &&
        /This node does not host VMs/.test(error.message),
    )
    await assert.rejects(
      remote.start('mason-a-1'),
      (error: Error) => !(error instanceof VmHostCapacity),
    )
    const stream = remote.tunnel('mason-x', 22)
    await new Promise<void>((resolve) => {
      stream.once('error', (error) => {
        assert.match(error.message, /This node does not host VMs/)
        resolve()
      })
      stream.once('close', () => resolve())
      stream.resume()
    })
  })

  it('U3.4 tunnels bytes to a VM’s port and its VNC server, and refuses a VM that is not Mason’s', async () => {
    const { tart, master } = node()
    const echo = createServer((socket) => socket.pipe(socket))
    servers.push(echo)
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const port = (echo.address() as AddressInfo).port
    tart.vncPort = port
    const remote = new RemoteVmHost('fp', () => master)
    await remote.create({
      name: 'mason-t',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    tart.vms.get('mason-t')!.ip = '127.0.0.1'
    for (const vnc of [false, true]) {
      const stream = remote.tunnel('mason-t', vnc ? 0 : port, vnc)
      const answer = new Promise<string>((resolve) =>
        stream.once('data', (chunk: Buffer) => resolve(chunk.toString())),
      )
      stream.write(`hello ${String(vnc)}`)
      assert.equal(await answer, `hello ${String(vnc)}`)
      stream.destroy()
    }
    tart.foreign('dev', { os: 'linux', ip: '127.0.0.1' })
    const refused = remote.tunnel('dev', port)
    const error = await new Promise<Error | undefined>((resolve) => {
      refused.once('error', resolve)
      refused.once('close', () => resolve(undefined))
      refused.resume()
    })
    assert.match(error?.message ?? 'closed', /not a Mason VM|closed/)
  })
})
