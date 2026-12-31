import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { PassThrough, type Duplex } from 'node:stream'
import { describe, it } from 'mocha'
import { Link, LinkError } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import type { TartFacts } from '../shared/api/vmHosts.js'
import type { SystemRun } from './system/index.js'
import { FakeTart } from '../test/fakeTart.js'
import { VmHost } from '../vmhost/host.js'
import { imageById } from '../vmhost/images.js'
import { ProxmoxHost } from '../vmhost/proxmox.js'
import { WorkerRuntime } from './stage.js'
import { vmHostMethods } from './vmhost.js'

const root = (): string =>
  mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'worker-vmhost-'),
  )

/** A worker with a VM host over FakeTart, its helper faked, linked to a master. */
function worker(
  options: {
    helper?: boolean
    hosts?: boolean
    inMaster?: boolean
    installFails?: string
    proxmox?: (dir: string) => ProxmoxHost
    helperFails?: string
    log?: (line: string) => void
    installProblem?: () => { problem: string; renewable: boolean } | undefined
  } = {},
): {
  runtime: WorkerRuntime
  tart: FakeTart
  master: Link
  inventories: Array<{ vmHost?: TartFacts }>
  helperOps: string[]
  helperArgs: unknown[]
} {
  const dir = root()
  const tart = new FakeTart()
  tart.installed = false
  const socket = path.join(dir, 'helper.sock')
  if (options.helper !== false) writeFileSync(socket, '')
  const helperOps: string[] = []
  const helperArgs: unknown[] = []
  const inventories: Array<{ vmHost?: TartFacts }> = []
  const [a, b] = memoryPair()
  const master = new Link(a, {
    localRole: 'master',
    peerRole: 'worker',
    dialer: true,
    methods: {
      events: {
        'node.inventory': (params): void => {
          inventories.push(
            (params as { inventory: { vmHost?: TartFacts } }).inventory,
          )
        },
      },
    },
  })
  // The worker's link to its master, once made.
  const held: { link?: Link } = {}
  const runtime: WorkerRuntime = new WorkerRuntime({
    dir,
    db: new DatabaseSync(path.join(dir, 'worker.sqlite')),
    version: '2.5.0',
    link: () => held.link,
    assignment: () => undefined,
    helperSocket: socket,
    ...(options.inMaster == null ? {} : { inMaster: options.inMaster }),
    ...(options.log == null ? {} : { log: options.log }),
    ...(options.installProblem == null
      ? {}
      : { installProblem: options.installProblem }),
    helperWatchMs: 60_000,
    systemRun: async () => ({ code: 1, stdout: '', stderr: 'not here' }),
    helper: async (op, args): Promise<unknown> => {
      helperOps.push(op)
      helperArgs.push(args)
      if (options.helperFails != null) throw new Error(options.helperFails)
      if (op === 'proxmox.setup') return { steps: ['Added the user mason@pve'] }
      if (op === 'proxmox.wan')
        return { steps: [`Changed ${(args as { ip: string }).ip}`] }
      if (op !== 'tart.install') return null
      if (options.installFails != null) throw new Error(options.installFails)
      tart.installed = true
      return {
        tartVersion: '2.43.0',
        homebrew: '7.0.20',
        homebrewInstalled: true,
        steps: ['Trusted openai/tools/softnet', 'Installed openai/tools/tart'],
      }
    },
    ...(options.hosts === false
      ? {}
      : options.proxmox != null
        ? { vmHost: options.proxmox(path.join(dir, 'vmhost')) }
        : {
            vmHost: new VmHost({
              dir: path.join(dir, 'vmhost'),
              tart: tart.cli(),
              resources: () => ({
                cores: 10,
                memoryMb: 65536,
                diskGb: 994,
                freeDiskGb: 290,
              }),
              sleep: async () => undefined,
            }),
          }),
  })
  held.link = new Link(b, {
    localRole: 'worker',
    peerRole: 'master',
    dialer: false,
    methods: runtime.methods(),
  })
  return { runtime, tart, master, inventories, helperOps, helperArgs }
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 500) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("a worker's stop", () => {
  it('closes its VM host', async () => {
    const close = mock.method(VmHost.prototype, 'close')
    try {
      await worker().runtime.stop()
      assert.equal(close.mock.callCount(), 1)
    } finally {
      close.mock.restore()
    }
  })
})

describe('a tunnel whose link closes while its VM is dialled', () => {
  it('ends the dial, and a socket that comes after all', async () => {
    const { runtime, master } = worker()
    let signal: AbortSignal | undefined
    let connect!: (socket: Duplex) => void
    const tunnel = mock.method(
      VmHost.prototype,
      'tunnel',
      async (
        _name: string,
        _port: number,
        _vnc?: boolean,
        given?: AbortSignal,
      ): Promise<Duplex> => {
        signal = given
        return await new Promise<Duplex>((resolve) => (connect = resolve))
      },
    )
    try {
      const stream = master.openStream('vmhost.tunnel', {
        name: 'mason-t',
        port: 22,
      })
      stream.on('abort', () => undefined)
      await until(() => signal != null)
      assert.equal(signal!.aborted, false)
      stream.abort('Stream closed')
      await until(() => signal!.aborted)
      const socket = new PassThrough()
      connect(socket)
      await until(() => socket.destroyed)
    } finally {
      tunnel.mock.restore()
      await runtime.stop()
    }
  })
})

describe('vmhost requests in flight', () => {
  it('are counted once however often the worker hands out its methods', async () => {
    // The node serves requests and streams from separate methods() calls;
    // update.install's busy check must read the count the requests move.
    const { runtime } = worker()
    const requests = runtime.methods().requests
    const streams = runtime.methods().streams
    assert.equal(typeof requests?.['vmhost.create'], 'function')
    assert.equal(
      runtime.methods().requests?.['vmhost.create'],
      requests?.['vmhost.create'],
    )
    assert.equal(
      runtime.methods().streams?.['vmhost.tunnel'],
      streams?.['vmhost.tunnel'],
    )
    await runtime.stop()
  })

  it('count as busy for an update while a VM is made, and reads do not', async () => {
    let release = (): void => undefined
    const made = new Promise<void>((resolve) => (release = resolve))
    const host = Object.create(ProxmoxHost.prototype) as ProxmoxHost
    host.create = async (spec): Promise<never> => {
      await made
      return { name: spec.name, state: 'running' } as never
    }
    let listed = (): void => undefined
    const listing = new Promise<void>((resolve) => (listed = resolve))
    host.list = async (): Promise<never> => {
      await listing
      return [] as never
    }
    const methods = vmHostMethods({
      host: () => host,
      installTart: async () => await Promise.reject(new Error('no')),
      proxmoxSetup: async () => await Promise.reject(new Error('no')),
      proxmoxTemplate: async () => await Promise.reject(new Error('no')),
      proxmoxWan: async () => await Promise.reject(new Error('no')),
      changed: async () => await Promise.resolve(undefined),
    })
    const link = { closed: false } as Link
    const list = methods.requests['vmhost.list']!({ prefix: 'mason-' }, link)
    assert.equal(methods.busy(), false)
    const create = methods.requests['vmhost.create']!(
      {
        name: 'mason-pool-p-1',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      },
      link,
    )
    assert.equal(methods.busy(), true)
    release()
    await create
    assert.equal(methods.busy(), false)
    // One that fails is done, too.
    const failed = methods.requests['vmhost.destroy']!({ name: '' }, link)
    await assert.rejects(Promise.resolve(failed))
    assert.equal(methods.busy(), false)
    listed()
    await list
  })
})

describe('a worker as a VM host', () => {
  it('U6.10 starts, copies and restores a test machine’s VM over the link; a start that does not fit is refused', async () => {
    const mac = worker()
    mac.tart.installed = true
    const create = async (name: string, cpus: number): Promise<void> => {
      await mac.master.request('vmhost.create', {
        name,
        image: 'ubuntu',
        cpus,
        memoryGb: 2,
        diskGb: 20,
      })
    }
    await create('mason-m0-tm-a', 4)
    await mac.master.request('vmhost.stop', { name: 'mason-m0-tm-a' })
    await mac.master.request('vmhost.snapshot', {
      name: 'mason-m0-tm-a',
      snapshot: 'mason-tm-m0-s1',
      keep: true,
    })
    await create('mason-m0-tm-b', 8)
    await assert.rejects(
      mac.master.request('vmhost.start', { name: 'mason-m0-tm-a' }),
      (error: unknown) =>
        error instanceof LinkError &&
        error.code === 'capacity' &&
        /vCPUs do not fit/.test(error.message),
    )
    // Nor restored: refused for room before the VM is deleted.
    await assert.rejects(
      mac.master.request('vmhost.restore', {
        name: 'mason-m0-tm-a',
        snapshot: 'mason-tm-m0-s1',
      }),
      (error: unknown) =>
        error instanceof LinkError && error.code === 'capacity',
    )
    await mac.master.request('vmhost.destroy', { name: 'mason-m0-tm-b' })
    const started = (await mac.master.request('vmhost.start', {
      name: 'mason-m0-tm-a',
    })) as { state: string }
    assert.equal(started.state, 'running')
    const restored = (await mac.master.request('vmhost.restore', {
      name: 'mason-m0-tm-a',
      snapshot: 'mason-tm-m0-s1',
    })) as { name: string; state: string }
    assert.deepEqual(
      [restored.name, restored.state],
      ['mason-m0-tm-a', 'running'],
    )
    assert.equal(mac.tart.vms.get('mason-m0-tm-a')!.source, 'mason-tm-m0-s1')
    await assert.rejects(
      mac.master.request('vmhost.restore', {
        name: 'mason-m0-tm-a',
        snapshot: 'mason-tm-m0-none',
      }),
      /did not make mason-tm-m0-none/,
    )
    await mac.runtime.stop()
  })

  it('U3.18 on a Mac, node.inventory drops a destroyed VM and a snapshot’s stopped VM after the answers', async () => {
    const mac = worker()
    mac.tart.installed = true
    for (const name of ['mason-m0-tm-a', 'mason-m0-tm-b'])
      await mac.master.request('vmhost.create', {
        name,
        image: 'ubuntu',
        cpus: 2,
        memoryGb: 2,
        diskGb: 20,
      })
    const names = (): string[] =>
      (mac.inventories.at(-1)?.vmHost?.vms ?? []).map((vm) => vm.name)
    await until(() => names().includes('mason-m0-tm-b'))
    // A Mac has no public addresses, so no answer waits for the facts
    // (on a Proxmox node they do: "vmhost answers on a Proxmox node").
    await mac.master.request('vmhost.destroy', { name: 'mason-m0-tm-a' })
    await until(() => !names().includes('mason-m0-tm-a'))
    assert.deepEqual(names(), ['mason-m0-tm-b'])
    await mac.master.request('vmhost.stop', { name: 'mason-m0-tm-b' })
    await mac.master.request('vmhost.snapshot', {
      name: 'mason-m0-tm-b',
      snapshot: 'mason-tm-m0-s1',
    })
    await until(
      () =>
        mac.inventories
          .at(-1)
          ?.vmHost?.vms.find((vm) => vm.name === 'mason-m0-tm-b')?.running ===
        false,
    )
    await mac.runtime.stop()
  })

  it('U6.25 removes a VM whose destroy came, or whose link closed, while it was made, and answers that destroy only once it is gone', async () => {
    const mac = worker()
    mac.tart.installed = true
    const image = 'ubuntu'
    const slowPull = (): (() => void) => {
      let release!: () => void
      mac.tart.pullWaits = new Promise((resolve) => (release = resolve))
      return release
    }
    const create = (link: Link, name: string): Promise<unknown> =>
      link.request('vmhost.create', {
        name,
        image,
        cpus: 2,
        memoryGb: 2,
        diskGb: 20,
      })
    // A destroy while the image is still pulling: the VM goes once made.
    let release = slowPull()
    const made = create(mac.master, 'mason-m0-pool-a')
    await until(() => mac.tart.lines().some((line) => line.startsWith('pull')))
    // The destroy is not answered done while the VM is still being made:
    // the master asks again, and only then frees its address.
    await assert.rejects(
      mac.master.request('vmhost.destroy', { name: 'mason-m0-pool-a' }),
      /mason-m0-pool-a is still being made; it is removed once it is, so ask again/,
    )
    release()
    await assert.rejects(made, /gave up on it/)
    assert(mac.tart.lines().includes('delete mason-m0-pool-a'))
    assert.equal(mac.tart.vms.has('mason-m0-pool-a'), false)
    // Asked again, the host no longer has it, which the master reads as gone.
    await assert.rejects(
      mac.master.request('vmhost.destroy', { name: 'mason-m0-pool-a' }),
      /did not make mason-m0-pool-a/,
    )
    // The master's link drops mid-create: its VM goes too.
    mac.tart.pulledImages.delete(imageById(image)!.ref)
    release = slowPull()
    const [a, b] = memoryPair()
    const second = new Link(a, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {},
    })
    const workerSide = new Link(b, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: mac.runtime.methods(),
    })
    const orphan = create(second, 'mason-m0-pool-b').catch(() => undefined)
    const pulls = mac.tart.lines().filter((line) => line.startsWith('pull'))
    await until(
      () =>
        mac.tart.lines().filter((line) => line.startsWith('pull')).length >
        pulls.length,
    )
    second.close()
    await until(() => workerSide.closed)
    release()
    await orphan
    await until(() => mac.tart.lines().includes('delete mason-m0-pool-b'))
    assert.equal(mac.tart.vms.has('mason-m0-pool-b'), false)
    // A create no one gave up on stays.
    await create(mac.master, 'mason-m0-pool-c')
    assert.equal(mac.tart.vms.has('mason-m0-pool-c'), true)
    await mac.runtime.stop()
  })

  it('U3.5 reports its VM host in its inventory, Tart missing until installed, and installs Tart through the helper', async () => {
    const { runtime, master, inventories, helperOps } = worker()
    await runtime.refreshSystem()
    assert.equal(
      (runtime.inventory().vmHost as TartFacts | undefined)?.tartVersion,
      null,
    )
    await until(() => inventories.length > 0)
    assert.equal(inventories.at(-1)?.vmHost?.cores, 10)
    const result = (await master.request('vmhost.installTart', {})) as {
      ok: boolean
      log: string
      facts: TartFacts
    }
    assert.equal(result.ok, true)
    assert.equal(
      result.log,
      'Installed Homebrew 7.0.20\nTrusted openai/tools/softnet\nInstalled openai/tools/tart\nInstalled Tart 2.43.0\n',
    )
    assert.equal(result.facts.tartVersion, '2.43.0')
    assert.deepEqual(helperOps, ['tart.install'])
    assert.equal(
      (runtime.inventory().vmHost as TartFacts | undefined)?.tartVersion,
      '2.43.0',
    )
    await until(
      () =>
        (inventories.at(-1)?.vmHost as TartFacts | undefined)?.tartVersion ===
        '2.43.0',
    )
    // A VM made through the worker is in the facts the master is told of next.
    await master.request('vmhost.create', {
      name: 'mason-w-1',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
    })
    await until(() => inventories.at(-1)?.vmHost?.vms.length === 1)
    assert.deepEqual(
      inventories.at(-1)?.vmHost?.vms.map((vm) => [vm.name, vm.cpus]),
      [['mason-w-1', 2]],
    )
    await runtime.stop()
  })

  it('U16 tells the master that root should not run its helper from the installed files, until they are root’s', async () => {
    const lines: string[] = []
    let wrong: { problem: string; renewable: boolean } | undefined = {
      problem: 'user 501 can change them. Run sudo mason update on it',
      renewable: true,
    }
    const { runtime, inventories } = worker({
      hosts: false,
      log: (line) => lines.push(line),
      installProblem: () => wrong,
    })
    await runtime.start()
    assert.deepEqual(runtime.inventory().files, wrong)
    // The master sends no release to a system install without its helper.
    assert.equal(runtime.inventory().install, 'checkout')
    assert.match(lines.join('\n'), /Notice: user 501 can change them\./)
    runtime.watchHelper()
    assert.equal(lines.length, 1, 'said once')
    wrong = undefined
    runtime.watchHelper()
    assert.equal(runtime.inventory().files, undefined)
    assert.match(lines.at(-1)!, /are root’s now/)
    await until(
      () =>
        inventories.length > 0 && !('files' in (inventories.at(-1) as object)),
    )
    await runtime.stop()
    // Without a helper it runs, and says what it does not do. A master's own
    // worker is installed again with the master.
    for (const [inMaster, says] of [
      [
        false,
        /no privileged helper: it installs no Xcode, .* Run sudo masond worker --install to add it, with the options the worker was/,
      ],
      [
        true,
        / Run sudo masond master --install --worker to add it, with the options the master was/,
      ],
    ] as const) {
      const bare: string[] = []
      const without = worker({
        hosts: false,
        helper: false,
        inMaster,
        log: (line) => bare.push(line),
      })
      await without.runtime.start()
      without.runtime.watchHelper()
      without.runtime.watchHelper()
      assert.equal(bare.length, 1)
      assert.match(bare[0]!, says)
      await without.runtime.stop()
    }
  })

  it('U3.7 reads a Proxmox host’s facts again on the helper watch until one read succeeds', async () => {
    let reads = 0
    let helperUp = false
    const proxmox = {
      facts: async (): Promise<unknown> => {
        reads++
        if (!helperUp)
          throw new Error('The helper is restarting into a new release')
        return { backend: 'proxmox', cores: 32 }
      },
    } as unknown as ProxmoxHost
    const { runtime, inventories } = worker({ proxmox: () => proxmox })
    await runtime.refreshSystem()
    // The first watch notes the helper it finds; its reads fail too.
    runtime.watchHelper()
    await runtime.refreshSystem()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(runtime.inventory().vmHost, undefined)
    // The helper is back, its socket unchanged: the next watch reads again.
    helperUp = true
    runtime.watchHelper()
    await until(() => inventories.at(-1)?.vmHost != null)
    assert.equal(runtime.inventory().vmHost?.backend, 'proxmox')
    // Once read, the watch reads no more.
    const settled = reads
    runtime.watchHelper()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(reads, settled)
    await runtime.stop()
  })

  it('U3.6 refuses to install Tart without the helper, reports a failed install, and a worker that hosts no VMs reports none', async () => {
    const bare = worker({ helper: false })
    const refused = (await bare.master.request('vmhost.installTart', {})) as {
      ok: boolean
      error: string
    }
    assert.deepEqual(
      [refused.ok, refused.error],
      [false, 'The helper is not installed: run sudo mason worker --install'],
    )
    assert.deepEqual(bare.helperOps, [])
    await bare.runtime.stop()
    const failing = worker({ installFails: 'brew: Error: no bottle' })
    const failed = (await failing.master.request('vmhost.installTart', {})) as {
      ok: boolean
      error: string
      facts: TartFacts
    }
    assert.deepEqual(
      [failed.ok, failed.error, failed.facts.tartVersion],
      [false, 'brew: Error: no bottle', null],
    )
    await failing.runtime.stop()
    const none = worker({ hosts: false })
    await none.runtime.refreshSystem()
    assert.equal(none.runtime.inventory().vmHost, undefined)
    await assert.rejects(
      none.master.request('vmhost.facts', {}),
      /does not host VMs/,
    )
    await none.runtime.stop()
  })

  it('U5.25 takes Proxmox steps only on a Proxmox node, through the helper, and Tart only on a Mac', async () => {
    const mac = worker()
    for (const [method, params] of [
      ['vmhost.proxmoxSetup', { storage: 'local-zfs', bridge: 'vmbr0' }],
      ['vmhost.proxmoxTemplate', { distro: 'ubuntu-24.04' }],
    ] as const)
      await assert.rejects(
        mac.master.request(method, params),
        /This node is not a Proxmox node/,
      )
    await mac.runtime.stop()

    let made: ProxmoxHost | undefined
    const proxmox = (dir: string): ProxmoxHost => {
      mkdirSync(dir, { recursive: true })
      made = new ProxmoxHost({
        dir,
        helper: async (): Promise<never> => {
          throw new Error('no node here')
        },
      })
      return made
    }
    const node = worker({ proxmox })
    await assert.rejects(
      node.master.request('vmhost.installTart', {}),
      /A Proxmox node runs no Tart/,
    )
    const setup = (await node.master.request('vmhost.proxmoxSetup', {
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })) as { ok: boolean; steps: string[] }
    assert.deepEqual(
      [setup.ok, setup.steps],
      [true, ['Added the user mason@pve']],
    )
    assert.deepEqual(node.helperArgs[0], {
      storage: 'local-zfs',
      bridge: 'vmbr0',
      dir: made!.dir,
    })
    const early = (await node.master.request('vmhost.proxmoxTemplate', {
      distro: 'ubuntu-24.04',
    })) as { ok: boolean; error: string }
    assert.deepEqual(
      [early.ok, early.error],
      [false, 'Set up Proxmox first: Mason has no token yet'],
    )
    writeFileSync(
      path.join(made!.dir, 'proxmox-token'),
      JSON.stringify({
        node: 'lanpve2',
        tokenId: 'mason@pve!lanpve2',
        secret: 's',
        pin: 'sha256//x',
        storage: 'local-zfs',
        bridge: 'vmbr0',
      }),
    )
    await node.master.request('vmhost.proxmoxTemplate', {
      distro: 'ubuntu-24.04',
    })
    assert.deepEqual(node.helperArgs[1], {
      distro: 'ubuntu-24.04',
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })
    await node.runtime.stop()

    const failing = worker({ proxmox, helperFails: 'pveum: no such user' })
    const failed = (await failing.master.request('vmhost.proxmoxSetup', {
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })) as { ok: boolean; error: string }
    assert.deepEqual([failed.ok, failed.error], [false, 'pveum: no such user'])
    await failing.runtime.stop()
    const bare = worker({ proxmox, helper: false })
    const refused = (await bare.master.request('vmhost.proxmoxSetup', {
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })) as { ok: boolean; error: string }
    assert.deepEqual(
      [refused.ok, refused.error],
      [false, 'The helper is not installed: run sudo mason worker --install'],
    )
    assert.deepEqual(bare.helperOps, [])
    await bare.runtime.stop()
  })

  it('U2.6 changes a public address through the helper under the host’s check, answering a refusal with ok: false', async () => {
    const mac = worker()
    await assert.rejects(
      mac.master.request('vmhost.setWan', { ip: '198.51.100.136', mac: null }),
      /This node is not a Proxmox node/,
    )
    await mac.runtime.stop()

    let made: ProxmoxHost | undefined
    const proxmox = (dir: string): ProxmoxHost => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, 'proxmox-token'),
        JSON.stringify({
          node: 'vmh4',
          tokenId: 'mason@pve!vmh4',
          secret: 's',
          pin: 'sha256//x',
          storage: 'local',
          bridge: 'vmnet',
          wan: {
            bridge: 'vmbr0',
            addresses: [{ ip: '198.51.100.136', mac: '02:50:56:00:a1:36' }],
          },
        }),
      )
      made = new ProxmoxHost({
        dir,
        helper: async (op): Promise<unknown> => {
          if (op !== 'proxmox.capacity') throw new Error('no node here')
          // Another node's VM holds the address by its MAC.
          return {
            vms: [
              {
                vmid: 150,
                name: 'outsider',
                status: 'running',
                template: false,
                cpus: 1,
                maxmem: 0,
                maxdisk: 0,
                tags: '',
                nets: [{ bridge: 'vmbr0', mac: '02:50:56:00:a1:36', ip: null }],
              },
            ],
            storages: [],
          }
        },
      })
      return made
    }
    const node = worker({ proxmox })
    const added = (await node.master.request('vmhost.setWan', {
      ip: '198.51.100.135',
      mac: '02:50:56:00:a1:35',
    })) as { ok: boolean; steps: string[] }
    assert.deepEqual(
      [added.ok, added.steps],
      [true, ['Changed 198.51.100.135']],
    )
    assert.deepEqual(node.helperOps, ['proxmox.wan'])
    assert.deepEqual(node.helperArgs[0], {
      dir: made!.dir,
      ip: '198.51.100.135',
      mac: '02:50:56:00:a1:35',
    })
    for (const change of [null, '02:50:56:00:b1:36']) {
      const held = (await node.master.request('vmhost.setWan', {
        ip: '198.51.100.136',
        mac: change,
      })) as { ok: boolean; error: string; steps: string[] }
      assert.deepEqual(
        [held.ok, held.error, held.steps],
        [false, '198.51.100.136 is held by VM 150 on vmh4', []],
      )
    }
    assert.deepEqual(node.helperOps, ['proxmox.wan'])
    await assert.rejects(
      node.master.request('vmhost.setWan', { ip: '198.51.100.136', mac: 7 }),
      /mac must be a string or null/,
    )
    await assert.rejects(
      node.master.request('vmhost.setWan', { mac: null }),
      /ip must be a string/,
    )
    await node.runtime.stop()

    const failing = worker({
      proxmox,
      helperFails: '198.51.100.200 is not an address for VMs in vmbr0',
    })
    const refused = (await failing.master.request('vmhost.setWan', {
      ip: '198.51.100.200',
      mac: '02:50:56:00:a1:99',
    })) as { ok: boolean; error: string }
    assert.deepEqual(
      [refused.ok, refused.error],
      [false, '198.51.100.200 is not an address for VMs in vmbr0'],
    )
    await failing.runtime.stop()
  })
})

describe('vmhost.create on a Proxmox node', () => {
  it("U2.1 passes a pool's link and mesh ports to the host, and refuses them for a test machine or out of range", async () => {
    const asked: unknown[] = []
    const host = Object.create(ProxmoxHost.prototype) as ProxmoxHost
    host.create = async (spec): Promise<never> => {
      asked.push(spec.wan)
      return await Promise.resolve({
        name: spec.name,
        state: 'running',
      } as never)
    }
    const { requests } = vmHostMethods({
      host: () => host,
      installTart: async () => await Promise.reject(new Error('no')),
      proxmoxSetup: async () => await Promise.reject(new Error('no')),
      proxmoxTemplate: async () => await Promise.reject(new Error('no')),
      proxmoxWan: async () => await Promise.reject(new Error('no')),
      changed: async () => await Promise.resolve(undefined),
    })
    const link = { closed: false } as Link
    const create = async (wan: unknown): Promise<unknown> =>
      await requests['vmhost.create']!(
        {
          name: 'mason-pool-p-1',
          image: '9000',
          cpus: 2,
          memoryGb: 4,
          diskGb: 20,
          wan,
        },
        link,
      )
    await create({
      ip: '198.51.100.135',
      inbound: 'pool',
      ports: { link: 19310, mesh: 19330 },
    })
    await create({ ip: '198.51.100.135', inbound: 'pool' })
    assert.deepEqual(asked, [
      {
        ip: '198.51.100.135',
        inbound: 'pool',
        ports: { link: 19310, mesh: 19330 },
      },
      { ip: '198.51.100.135', inbound: 'pool' },
    ])
    await assert.rejects(
      create({
        ip: '198.51.100.135',
        inbound: 'open',
        ports: { link: 19310, mesh: 19330 },
      }),
      /wan.ports are only a pool's/,
    )
    await assert.rejects(
      create({
        ip: '198.51.100.135',
        inbound: 'pool',
        ports: { link: 70_000, mesh: 19330 },
      }),
      /link must be a whole number from 1 to 65535/,
    )
    assert.equal(asked.length, 2)
  })
})

describe('vmhost answers on a Proxmox node', () => {
  /** A Proxmox node whose VMs in `held` hold one of its public addresses. */
  const node = (held: Set<string>): ProxmoxHost => {
    const host = Object.create(ProxmoxHost.prototype) as ProxmoxHost
    host.destroy = async (name): Promise<boolean> =>
      await Promise.resolve(held.delete(name))
    host.snapshot = async (
      name,
      snapshot,
      options = {},
    ): Promise<{ name: string; diskGb: number; released?: true }> =>
      await Promise.resolve(
        options.keep !== true && held.delete(name)
          ? { name: snapshot, diskGb: 4, released: true }
          : { name: snapshot, diskGb: 4 },
      )
    return host
  }
  const methods = (
    host: ProxmoxHost,
    changed: () => Promise<undefined>,
  ): ReturnType<typeof vmHostMethods> =>
    vmHostMethods({
      host: () => host,
      installTart: async () => await Promise.reject(new Error('no')),
      proxmoxSetup: async () => await Promise.reject(new Error('no')),
      proxmoxTemplate: async () => await Promise.reject(new Error('no')),
      proxmoxWan: async () => await Promise.reject(new Error('no')),
      changed,
    })

  it('U3.18 waits for the facts only when a VM gave up a public address: a destroy that removed one and a snapshot without keep', async () => {
    const host = node(new Set(['mason-m0-tm-a', 'mason-pool-p-1']))
    let reads = 0
    let release = (): void => undefined
    // A ledger read that takes as long as the test says.
    const { requests } = methods(host, async () => {
      reads++
      await new Promise<void>((resolve) => (release = resolve))
      return undefined
    })
    const link = { closed: false } as Link
    const answered = async (
      method: string,
      params: Record<string, unknown>,
    ): Promise<boolean> => {
      let done = false
      const answer = Promise.resolve(requests[method]!(params, link)).then(
        () => (done = true),
      )
      await new Promise((resolve) => setTimeout(resolve, 10))
      const before = done
      release()
      await answer
      return before
    }
    // No VM by that name (a pool machine's snapshot took it): no wait.
    assert.equal(await answered('vmhost.destroy', { name: 'mason-m0-x' }), true)
    // A test machine's snapshot keeps its VM: no wait.
    assert.equal(
      await answered('vmhost.snapshot', {
        name: 'mason-m0-tm-a',
        snapshot: 'mason-tm-m0-s1',
        keep: true,
      }),
      true,
    )
    // A VM that gave up its address holds up the answer until the facts
    // are read.
    assert.equal(
      await answered('vmhost.destroy', { name: 'mason-m0-tm-a' }),
      false,
    )
    let done = false
    const snapshotted = Promise.resolve(
      requests['vmhost.snapshot']!(
        { name: 'mason-pool-p-1', snapshot: 'mason-pool-p-s1' },
        link,
      ),
    ).finally(() => (done = true))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(done, false)
    release()
    // The master gets the snapshot, not the node's own note.
    assert.deepEqual(await snapshotted, { name: 'mason-pool-p-s1', diskGb: 4 })
    assert.equal(reads, 4)
  })

  it('U3.18 a VM that held no public address never waits for the facts: a NAT test machine or a pool machine without publicIp', async () => {
    const host = node(new Set())
    let reads = 0
    // A ledger read that never ends: an answer that waits for it hangs.
    const { requests } = methods(host, async () => {
      reads++
      await new Promise<void>(() => undefined)
      return undefined
    })
    const link = { closed: false } as Link
    assert.equal(
      await requests['vmhost.destroy']!({ name: 'mason-m0-tm-nat' }, link),
      null,
    )
    assert.deepEqual(
      await requests['vmhost.snapshot']!(
        { name: 'mason-pool-q-1', snapshot: 'mason-pool-q-s1' },
        link,
      ),
      { name: 'mason-pool-q-s1', diskGb: 4 },
    )
    assert.equal(reads, 2)
  })
})

describe('vmhost answers on a Mac', () => {
  it('U3.18 never waits for the facts: a Tart host has no public addresses', async () => {
    const host = Object.create(VmHost.prototype) as VmHost
    host.destroy = async (): Promise<void> => await Promise.resolve()
    host.snapshot = async (
      _name,
      snapshot,
    ): Promise<{ name: string; diskGb: number }> =>
      await Promise.resolve({ name: snapshot, diskGb: 4 })
    let reads = 0
    const { requests } = vmHostMethods({
      host: () => host,
      installTart: async () => await Promise.reject(new Error('no')),
      proxmoxSetup: async () => await Promise.reject(new Error('no')),
      proxmoxTemplate: async () => await Promise.reject(new Error('no')),
      proxmoxWan: async () => await Promise.reject(new Error('no')),
      // A ledger read that never ends: an answer that waits for it hangs.
      changed: async () => {
        reads++
        await new Promise<void>(() => undefined)
        return undefined
      },
    })
    const link = { closed: false } as Link
    await requests['vmhost.destroy']!({ name: 'mason-m0-a' }, link)
    await requests['vmhost.snapshot']!(
      { name: 'mason-m0-a', snapshot: 'mason-m0-s1' },
      link,
    )
    assert.equal(reads, 2)
  })
})

/**
 * A worker with no VM host, its system scan run by `run`, and its link to a
 * master made only when the test opens it, as `serve` does.
 */
function scanner(options: {
  run: SystemRun
  assignment?: () =>
    | { name: string; type: string; labels: string[] }
    | undefined
}): {
  runtime: WorkerRuntime
  logs: string[]
  inventories: Array<{ system?: unknown }>
  open: () => void
} {
  const dir = root()
  const applications = path.join(dir, 'Applications')
  mkdirSync(applications)
  const logs: string[] = []
  const inventories: Array<{ system?: unknown }> = []
  const held: { link?: Link } = {}
  const runtime: WorkerRuntime = new WorkerRuntime({
    dir,
    db: new DatabaseSync(path.join(dir, 'worker.sqlite')),
    version: '2.8.0',
    link: () => held.link,
    assignment: options.assignment ?? ((): undefined => undefined),
    applications,
    helperSocket: path.join(dir, 'helper.sock'),
    helperWatchMs: 3_600_000,
    systemRun: options.run,
    helper: async (): Promise<unknown> => await Promise.resolve(null),
    log: (line) => logs.push(line),
  })
  const open = (): void => {
    const [a, b] = memoryPair()
    // The master's end of the link.
    void new Link(a, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {
        events: {
          'node.inventory': (params): void => {
            inventories.push(
              (params as { inventory: { system?: unknown } }).inventory,
            )
          },
        },
      },
    })
    held.link = new Link(b, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: runtime.methods(),
    })
  }
  return { runtime, logs, inventories, open }
}

/** A Linux node's answers: dpkg lists two packages, nothing else is there. */
function linuxRun(calls: string[]): SystemRun {
  return async (command) => {
    calls.push(command)
    return await Promise.resolve(
      command === 'dpkg-query'
        ? { code: 0, stdout: 'git\ncurl\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'not here' },
    )
  }
}

describe('a worker’s system scan', () => {
  it('U1.1 a scan that fails at start is logged, and runs again when the link opens', async () => {
    const calls: string[] = []
    let asked = 0
    const node = scanner({
      run: linuxRun(calls),
      // Like serve's assignment before its variable was declared.
      assignment: () => {
        if (asked++ === 0)
          throw new ReferenceError(
            "Cannot access 'localAssignment' before initialization",
          )
        return undefined
      },
    })
    await node.runtime.start()
    await until(() => node.logs.length > 0)
    assert.deepEqual(node.logs, [
      "System scan failed: Cannot access 'localAssignment' before initialization",
    ])
    assert.equal(calls.length, 0)
    assert.equal(node.runtime.inventory().system, undefined)
    node.open()
    node.runtime.linkOpened()
    await until(() => node.inventories.length > 0)
    assert.notEqual(node.inventories[0]!.system, undefined)
    assert.notEqual(node.runtime.inventory().system, undefined)
    assert.equal(node.logs.length, 1)
    await node.runtime.stop()
  })

  it('U1.3 a scan that succeeded at start is not repeated when the link opens', async () => {
    const calls: string[] = []
    const node = scanner({ run: linuxRun(calls) })
    await node.runtime.start()
    await until(() => node.runtime.inventory().system != null)
    const scanned = calls.length
    assert(scanned > 0)
    node.open()
    node.runtime.linkOpened()
    node.runtime.linkOpened()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(calls.length, scanned)
    assert.equal(node.inventories.length, 0)
    // A refresh asked for directly still scans and sends.
    await node.runtime.refreshSystem()
    await until(() => node.inventories.length === 1)
    assert.equal(calls.length, scanned * 2)
    assert.deepEqual(node.logs, [])
    await node.runtime.stop()
  })

  it('U1.4 a scan that keeps failing is retried and logged once per link open, never by the flush timer', async () => {
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      let scans = 0
      const node = scanner({
        run: async (): Promise<never> => {
          scans++
          return await Promise.reject(new Error('dpkg-query hung up'))
        },
      })
      await node.runtime.start()
      await until(() => node.logs.length === 1)
      node.open()
      node.runtime.linkOpened()
      await until(() => node.logs.length === 2)
      assert.deepEqual(node.logs, [
        'System scan failed: dpkg-query hung up',
        'System scan failed: dpkg-query hung up',
      ])
      const tried = scans
      assert(tried > 0)
      assert.equal(node.runtime.inventory().system, undefined)
      // Many flush ticks, and a flush asked for directly.
      mock.timers.tick(250 * 40)
      node.runtime.flushSoon()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(node.logs.length, 2)
      assert.equal(scans, tried)
      assert.equal(node.inventories.length, 0)
      await node.runtime.stop()
    } finally {
      mock.timers.reset()
    }
  })

  it('stopping the worker kills a scan in progress and logs no failure', async () => {
    const signals: AbortSignal[] = []
    let commands = 0
    const node = scanner({
      // dpkg-query hangs until its signal kills it, as execFile's does.
      run: async (_command, _args, options): ReturnType<SystemRun> => {
        commands++
        const signal = options?.signal
        assert(signal != null)
        signals.push(signal)
        return await new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            resolve({ code: 143, stdout: '', stderr: '' }),
          )
        })
      },
    })
    await node.runtime.start()
    await until(() => signals.length > 0)
    const started = commands
    await node.runtime.stop()
    assert(signals.every((signal) => signal.aborted))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The scan ran no further command, kept no facts and logged nothing.
    assert.equal(commands, started)
    assert.equal(node.runtime.inventory().system, undefined)
    assert.deepEqual(node.logs, [])
  })
})
